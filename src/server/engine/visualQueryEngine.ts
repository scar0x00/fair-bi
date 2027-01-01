import { FairBIDatabase, escapeSqlLiteral, quoteIdent } from "../db/duckdb";
import { compileDuckDbMeasure, evalTsMeasure } from "./measureExpression";
import { HttpError } from "../httpError";
import type {
  ActiveFilter,
  AggregationType,
  Measure,
  Relationship,
  RlsRule,
  VisualConfig,
  VisualQueryResponse,
} from "@shared/types";

function aggSql(agg: AggregationType, field: string, measures: Map<string, Measure>): string {
  if (agg === "measure") {
    const m = measures.get(field);
    if (!m) throw new Error(`Measure not found: ${field}`);
    if (m.kind === "duckdb") {
      return compileDuckDbMeasure(m.expression);
    }
    // Safe fallback if a TS measure wasn't evaluated in JS path
    return `COUNT(*)`;
  }

  const col = quoteIdent(field);
  switch (agg) {
    case "sum":
      return `SUM(TRY_CAST(${col} AS DOUBLE))`;
    case "avg":
      return `AVG(TRY_CAST(${col} AS DOUBLE))`;
    case "count":
      return `COUNT(${col})`;
    case "count_distinct":
      return `COUNT(DISTINCT ${col})`;
    case "min":
      return `MIN(${col})`;
    case "max":
      return `MAX(${col})`;
    default:
      return `SUM(TRY_CAST(${col} AS DOUBLE))`;
  }
}

export class VisualQueryEngine {
  constructor(private db: FairBIDatabase) {}

  private async loadModelContext(): Promise<{
    relationships: Relationship[];
    measures: Map<string, Measure>;
  }> {
    const relRows = await this.db.metadataQuery<{
      id: string;
      from_table: string;
      from_column: string;
      to_table: string;
      to_column: string;
      cardinality: Relationship["cardinality"];
      active: boolean;
    }>(`SELECT * FROM _bi_relationships WHERE active = TRUE`);

    const relationships: Relationship[] = relRows.map((r) => ({
      id: r.id,
      fromTable: r.from_table,
      fromColumn: r.from_column,
      toTable: r.to_table,
      toColumn: r.to_column,
      cardinality: r.cardinality,
      active: Boolean(r.active),
    }));

    const measureRows = await this.db.metadataQuery<{
      id: string;
      name: string;
      table_name: string;
      kind: "ts" | "duckdb";
      expression: string;
      format: Measure["format"];
      description: string;
      created_at: string;
    }>(`SELECT * FROM _bi_measures`);

    const measures = new Map<string, Measure>();
    for (const m of measureRows) {
      measures.set(m.id, {
        id: m.id,
        name: m.name,
        tableName: m.table_name,
        kind: m.kind,
        expression: m.expression,
        format: m.format,
        description: m.description,
        createdAt: m.created_at,
      });
    }

    return { relationships, measures };
  }

  /**
   * Builds a WHERE clause for `targetTable` applying direct filters AND
   * propagating cross-filters across related tables using the semantic model.
   */
  private async buildWhereClause(
    targetTable: string,
    filters: ActiveFilter[],
    relationships: Relationship[],
    excludeVisualId?: string,
    rlsRules?: RlsRule[]
  ): Promise<{ whereSql: string; applied: ActiveFilter[] }> {
    const columns = await this.db.describeTable(targetTable).catch((error) => {
      if (rlsRules) throw new HttpError(403, "No row policy covers this table.");
      throw error;
    });
    const targetCols = new Set(columns.map((column) => column.name));
    const clauses: string[] = [];
    const applied: ActiveFilter[] = [];

    if (rlsRules) {
      if (!rlsRules.length) throw new HttpError(403, "No row policy covers this table.");
      for (const rule of rlsRules) {
        if (rule.tableName === targetTable && targetCols.has(rule.column)) {
          clauses.push(this.rulePredicate(rule));
          continue;
        }
        const rel = relationships.find((r) =>
          (r.fromTable === targetTable && r.toTable === rule.tableName) ||
          (r.toTable === targetTable && r.fromTable === rule.tableName));
        if (!rel) throw new HttpError(403, "No row policy covers this table.");
        const localCol = rel.fromTable === targetTable ? rel.fromColumn : rel.toColumn;
        const foreignCol = rel.fromTable === targetTable ? rel.toColumn : rel.fromColumn;
        const foreign = await this.db.describeTable(rule.tableName).catch(() => []);
        if (!targetCols.has(localCol) || !foreign.some((col) => col.name === foreignCol) ||
            !foreign.some((col) => col.name === rule.column)) {
          throw new HttpError(403, "No row policy covers this table.");
        }
        clauses.push(
          `${quoteIdent(localCol)} IN (SELECT ${quoteIdent(foreignCol)} FROM ${quoteIdent(rule.tableName)} WHERE ${this.rulePredicate(rule)})`
        );
      }
    }

    for (const f of filters) {
      if (!f.values || f.values.length === 0) continue;
      if (excludeVisualId && f.sourceVisualId === excludeVisualId) continue;

      const valueList = f.values.map(escapeSqlLiteral).join(", ");

      // 1. Direct filter on same table
      if (f.tableName === targetTable && targetCols.has(f.column)) {
        clauses.push(`CAST(${quoteIdent(f.column)} AS VARCHAR) IN (${f.values.map((v) => escapeSqlLiteral(String(v))).join(", ")})`);
        applied.push(f);
        continue;
      }

      // 2. Relationship propagation (Power BI cross-filtering across model!)
      const rel = relationships.find(
        (r) =>
          (r.fromTable === targetTable && r.toTable === f.tableName) ||
          (r.toTable === targetTable && r.fromTable === f.tableName)
      );
      if (rel) {
        const localCol = rel.fromTable === targetTable ? rel.fromColumn : rel.toColumn;
        const foreignCol = rel.fromTable === targetTable ? rel.toColumn : rel.fromColumn;
        const sourceWhere = rlsRules
          ? (await this.buildWhereClause(f.tableName, [], relationships, undefined, rlsRules)).whereSql + " AND"
          : "WHERE";
        clauses.push(
          `${quoteIdent(localCol)} IN (SELECT ${quoteIdent(foreignCol)} FROM ${quoteIdent(f.tableName)} ${sourceWhere} CAST(${quoteIdent(f.column)} AS VARCHAR) IN (${f.values.map((v) => escapeSqlLiteral(String(v))).join(", ")}))`
        );
        applied.push(f);
        continue;
      }

      // 3. Shared dimension column fallback (e.g. `month`, `region`, `category` present on both tables)
      if (targetCols.has(f.column)) {
        clauses.push(`CAST(${quoteIdent(f.column)} AS VARCHAR) IN (${valueList.includes("'") ? valueList : f.values.map((v) => escapeSqlLiteral(String(v))).join(", ")})`);
        applied.push(f);
      }
    }

    return {
      whereSql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
      applied,
    };
  }

  private rulePredicate(rule: RlsRule) {
    if (!rule.values?.length) return "1 = 0";
    if (!["eq", "in", "neq"].includes(rule.operator)) throw new HttpError(403, "Invalid row policy.");
    const values = rule.values.map((value) => escapeSqlLiteral(String(value))).join(", ");
    return `CAST(${quoteIdent(rule.column)} AS VARCHAR) ${rule.operator === "neq" ? "NOT IN" : "IN"} (${values})`;
  }

  async runVisualQuery(
    visual: VisualConfig,
    filters: ActiveFilter[],
    rlsRules?: RlsRule[]
  ): Promise<VisualQueryResponse> {
    const start = performance.now();
    const limit = visual.limit;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 1000)) {
      throw new HttpError(400, "Visual limit must be between 1 and 1000.");
    }
    const { relationships, measures } = await this.loadModelContext();
    const { whereSql, applied } = await this.buildWhereClause(
      visual.tableName,
      filters,
      relationships,
      visual.id,
      rlsRules
    );

    const qTable = quoteIdent(visual.tableName);

    // Table visual returns raw or grouped rows cleanly
    if (visual.type === "table") {
      const tableLimit = limit ?? 200;
      const orderSql = visual.xField
        ? `ORDER BY ${quoteIdent(visual.xField)} ${visual.sortBy === "x_desc" ? "DESC" : "ASC"}`
        : "";
      const rows = await this.db.query(`SELECT * FROM ${qTable} ${whereSql} ${orderSql} LIMIT ${tableLimit}`);
      const countRow = await this.db.queryOne<{ cnt: number }>(
        `SELECT COUNT(*)::BIGINT AS cnt FROM ${qTable} ${whereSql}`
      );
      const columns = rows.length > 0 ? Object.keys(rows[0]) : (await this.db.describeTable(visual.tableName)).map((c) => c.name);
      return {
        visualId: visual.id,
        rows,
        columns,
        totalRows: Number(countRow?.cnt ?? rows.length),
        durationMs: Math.round((performance.now() - start) * 10) / 10,
        appliedFilters: applied,
      };
    }

    // Scatter plot returns unaggregated or grouped points
    if (visual.type === "scatter" && visual.xField && visual.yFields.length >= 1) {
      const xCol = quoteIdent(visual.xField);
      const yCol = quoteIdent(visual.yFields[0].field);
      const selectParts = [
        `${xCol} AS "x"`,
        `TRY_CAST(${yCol} AS DOUBLE) AS "y"`,
      ];
      if (visual.sizeField) {
        selectParts.push(`TRY_CAST(${quoteIdent(visual.sizeField)} AS DOUBLE) AS "size"`);
      }
      if (visual.legendField) {
        selectParts.push(`CAST(${quoteIdent(visual.legendField)} AS VARCHAR) AS "series"`);
      }
      const pointLimit = limit ?? 300;
      const rows = await this.db.query(`SELECT ${selectParts.join(", ")} FROM ${qTable} ${whereSql} LIMIT ${pointLimit}`);
      return {
        visualId: visual.id,
        rows,
        columns: Object.keys(rows[0] ?? { x: 0, y: 0 }),
        totalRows: rows.length,
        durationMs: Math.round((performance.now() - start) * 10) / 10,
        appliedFilters: applied,
      };
    }

    // Check if any yField uses a custom TypeScript measure
    for (const field of visual.yFields) {
      if (field.agg === "measure" && measures.get(field.field)?.tableName !== visual.tableName) {
        throw new HttpError(400, "Measure is unavailable on this table.");
      }
    }
    const usesTsMeasure = visual.yFields.some(
      (yf) => yf.agg === "measure" && measures.get(yf.field)?.kind === "ts"
    );

    if (usesTsMeasure) {
      if (visual.yFields.some((field) => field.agg === "measure" && measures.get(field.field)?.kind === "duckdb")) {
        throw new HttpError(400, "Use one measure language per visual.");
      }
      const rawRows = await this.db.query(`SELECT * FROM ${qTable} ${whereSql}`);
      const groupKeys = [visual.xField, visual.legendField].filter(Boolean) as string[];
      const buckets = new Map<string, { meta: Record<string, unknown>; items: Record<string, unknown>[] }>();

      if (groupKeys.length === 0) {
        buckets.set("__all__", { meta: {}, items: rawRows });
      } else {
        for (const r of rawRows) {
          const meta: Record<string, unknown> = {};
          const sig = groupKeys
            .map((k) => {
              meta[k] = r[k];
              return String(r[k] ?? "");
            })
            .join("\u0001");
          const b = buckets.get(sig);
          if (b) b.items.push(r);
          else buckets.set(sig, { meta, items: [r] });
        }
      }

      const outRows: Record<string, unknown>[] = [];
      for (const { meta, items } of buckets.values()) {
        const rec: Record<string, unknown> = {};
        if (visual.xField && visual.type !== "kpi" && visual.type !== "gauge") {
          rec.x = meta[visual.xField];
        }
        if (visual.legendField && visual.type !== "kpi" && visual.type !== "gauge") {
          rec.series = meta[visual.legendField];
        }
        visual.yFields.forEach((yf, idx) => {
          const alias = `y_${idx}`;
          if (yf.agg === "measure") {
            const m = measures.get(yf.field);
            rec[alias] = m ? evalTsMeasure(m.expression, items) : 0;
          } else {
            const nums = items.map((r) => Number(r[yf.field])).filter((n) => Number.isFinite(n));
            if (yf.agg === "sum") rec[alias] = nums.reduce((a, b) => a + b, 0);
            else if (yf.agg === "avg") rec[alias] = nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : 0;
            else if (yf.agg === "min") rec[alias] = nums.length ? Math.min(...nums) : 0;
            else if (yf.agg === "max") rec[alias] = nums.length ? Math.max(...nums) : 0;
            else if (yf.agg === "count_distinct") rec[alias] = new Set(items.map((r) => r[yf.field])).size;
            else rec[alias] = items.length;
          }
        });
        outRows.push(rec);
      }

      if (visual.xField && visual.type !== "kpi" && visual.type !== "gauge") {
        const sortBy = visual.sortBy ?? (visual.type === "line" || visual.type === "area" || visual.type === "combo" ? "x_asc" : "y_desc");
        outRows.sort((a, b) => {
          if (sortBy === "x_asc" || sortBy === "x_desc") {
            const cmp = String(a.x ?? "").localeCompare(String(b.x ?? ""));
            return sortBy === "x_asc" ? cmp : -cmp;
          }
          const cmp = Number(a.y_0 ?? 0) - Number(b.y_0 ?? 0);
          return sortBy === "y_asc" ? cmp : -cmp;
        });
      }

      return {
        visualId: visual.id,
        rows: outRows.slice(0, visual.limit ?? 100),
        columns: Object.keys(outRows[0] ?? {}),
        totalRows: outRows.length,
        durationMs: Math.round((performance.now() - start) * 10) / 10,
        appliedFilters: applied,
      };
    }

    // Standard high-speed DuckDB aggregation query
    const groupCols: string[] = [];
    const selectParts: string[] = [];

    if (visual.type !== "kpi" && visual.type !== "gauge" && visual.xField) {
      const qx = quoteIdent(visual.xField);
      selectParts.push(`${qx} AS "x"`);
      groupCols.push(qx);
    }

    if (visual.legendField && visual.type !== "kpi" && visual.type !== "gauge") {
      const ql = quoteIdent(visual.legendField);
      selectParts.push(`CAST(${ql} AS VARCHAR) AS "series"`);
      groupCols.push(ql);
    }

    const effectiveYFields = visual.yFields.length > 0 ? visual.yFields : [{ field: "*", agg: "count" as AggregationType }];
    effectiveYFields.forEach((yf, idx) => {
      if (yf.field === "*") {
        selectParts.push(`COUNT(*)::DOUBLE AS "y_${idx}"`);
      } else {
        selectParts.push(`COALESCE(${aggSql(yf.agg, yf.field, measures)}, 0)::DOUBLE AS "y_${idx}"`);
      }
    });

    const groupSql = groupCols.length > 0 ? `GROUP BY ${groupCols.join(", ")}` : "";
    let orderSql = "";
    if (groupCols.length > 0) {
      switch (visual.sortBy) {
        case "x_asc":
          orderSql = `ORDER BY "x" ASC`;
          break;
        case "x_desc":
          orderSql = `ORDER BY "x" DESC`;
          break;
        case "y_asc":
          orderSql = `ORDER BY "y_0" ASC`;
          break;
        case "y_desc":
          orderSql = `ORDER BY "y_0" DESC`;
          break;
        default:
          orderSql = visual.type === "line" || visual.type === "area" || visual.type === "combo"
            ? `ORDER BY "x" ASC`
            : `ORDER BY "y_0" DESC`;
      }
    }

    const limitSql = groupCols.length > 0 ? `LIMIT ${limit ?? 120}` : "";

    const sql = `SELECT ${selectParts.join(", ")} FROM ${qTable} ${whereSql} ${groupSql} ${orderSql} ${limitSql}`;
    const rows = await this.db.query(sql);

    return {
      visualId: visual.id,
      rows,
      columns: Object.keys(rows[0] ?? {}),
      totalRows: rows.length,
      durationMs: Math.round((performance.now() - start) * 10) / 10,
      appliedFilters: applied,
    };
  }

  async getSlicerValues(tableName: string, column: string, rlsRules?: RlsRule[]): Promise<(string | number)[]> {
    const qTable = quoteIdent(tableName);
    const qCol = quoteIdent(column);
    const { relationships } = await this.loadModelContext();
    const { whereSql } = await this.buildWhereClause(tableName, [], relationships, undefined, rlsRules);
    const extraWhere = whereSql ? `${whereSql} AND ${qCol} IS NOT NULL` : `WHERE ${qCol} IS NOT NULL`;
    const rows = await this.db.query<{ val: string | number }>(
      `SELECT DISTINCT ${qCol} AS val FROM ${qTable} ${extraWhere} ORDER BY val ASC LIMIT 80`
    );
    return rows.map((r) => r.val);
  }
}
