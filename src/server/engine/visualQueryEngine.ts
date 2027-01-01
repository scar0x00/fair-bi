import { FairBIDatabase, MAX_DATA_ROWS, checkQueryAbort, escapeSqlLiteral, jsonBytes, quoteDuckDbIdentifier, quoteIdent } from "../db/duckdb";
import { compileDuckDbMeasure, compileTsMeasure } from "./measureExpression";
import {
  buildPolicyGraph,
  canonicalTableName,
  composeRowPolicyClause,
  getValidatedTableColumns,
  isPolicyIdentifier,
  resolveDirectRelationship,
} from "./rowPolicy";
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

export interface VisualQueryLimits {
  maxConcurrent: number;
  maxQueue: number;
  queueTimeoutMs: number;
  maxTsInputRows: number;
  maxTsInputBytes: number;
  maxTsGroups: number;
  maxOutputBytes: number;
  maxSlicerOutputBytes: number;
}

export interface VisualQueryOptions {
  signal?: AbortSignal;
}

export const DEFAULT_VISUAL_QUERY_LIMITS: VisualQueryLimits = {
  maxConcurrent: 4,
  maxQueue: 32,
  queueTimeoutMs: 10_000,
  maxTsInputRows: MAX_DATA_ROWS,
  maxTsInputBytes: 8 * 1024 * 1024,
  maxTsGroups: 10_000,
  maxOutputBytes: 2 * 1024 * 1024,
  maxSlicerOutputBytes: 256 * 1024,
};

const MAX_SLICER_VALUES = 80;
const OUTPUT_LIMIT_MESSAGE = "Visual query result exceeds the output size limit.";

interface QueueWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

class VisualQueryLimiter {
  private inFlight = 0;
  private queue: QueueWaiter[] = [];

  constructor(
    private readonly maxConcurrent: number,
    private readonly maxQueue: number,
    private readonly queueTimeoutMs: number
  ) {}

  private acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new HttpError(503, "Visual query was cancelled."));
    }
    if (this.inFlight < this.maxConcurrent) {
      this.inFlight += 1;
      return Promise.resolve();
    }
    if (this.queue.length >= this.maxQueue) {
      return Promise.reject(
        new HttpError(503, "Visual query queue is full. Please retry shortly.", {
          "Retry-After": "1",
        })
      );
    }

    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(waiter.timer);
        if (waiter.signal && waiter.onAbort) {
          waiter.signal.removeEventListener("abort", waiter.onAbort);
        }
      };

      const removeFromQueue = () => {
        const idx = this.queue.indexOf(waiter);
        if (idx >= 0) this.queue.splice(idx, 1);
      };

      const waiter: QueueWaiter = {
        resolve: () => {
          cleanup();
          resolve();
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        timer: setTimeout(() => {
          removeFromQueue();
          waiter.reject(
            new HttpError(503, "Visual query timed out waiting for execution capacity.", {
              "Retry-After": "1",
            })
          );
        }, this.queueTimeoutMs),
        signal,
      };

      if (signal) {
        waiter.onAbort = () => {
          removeFromQueue();
          waiter.reject(new HttpError(503, "Visual query was cancelled."));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }

      this.queue.push(waiter);
    });
  }

  private release(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    while (this.inFlight < this.maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.signal?.aborted) {
        next.reject(new HttpError(503, "Visual query was cancelled."));
        continue;
      }
      this.inFlight += 1;
      next.resolve();
    }
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.acquire(signal);
    try {
      checkQueryAbort(signal);
      const value = await fn();
      checkQueryAbort(signal);
      return value;
    } finally {
      this.release();
    }
  }
}

function assertJsonByteBudget(value: unknown, maxBytes: number, message: string): void {
  if (jsonBytes(value, maxBytes) > maxBytes) {
    throw new HttpError(413, message);
  }
}

function aggSql(agg: AggregationType, field: string, measures: Map<string, Measure>): string {
  if (agg === "measure") {
    const m = measures.get(field);
    if (!m) throw new HttpError(400, "Measure is unavailable on this table.");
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
  private readonly limits: VisualQueryLimits;
  private readonly limiter: VisualQueryLimiter;

  constructor(private db: FairBIDatabase, limits?: Partial<VisualQueryLimits>) {
    this.limits = { ...DEFAULT_VISUAL_QUERY_LIMITS, ...limits };
    this.limiter = new VisualQueryLimiter(
      this.limits.maxConcurrent,
      this.limits.maxQueue,
      this.limits.queueTimeoutMs
    );
  }

  /**
   * Runs an analytical task under the shared visual query concurrency and queue cap.
   */
  runWithLimit<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.limiter.run(fn, signal);
  }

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
  ): Promise<{ whereSql: string; applied: ActiveFilter[]; targetCols: Map<string, string> }> {
    const colsCache = new Map<string, Map<string, string>>();
    const targetKey = canonicalTableName(targetTable);
    const targetCols = rlsRules
      ? await getValidatedTableColumns(this.db, targetTable, colsCache, 403)
      : await getValidatedTableColumns(this.db, targetTable, colsCache, 400);

    const policyGraph = buildPolicyGraph(relationships);
    const clauses: string[] = [];
    const applied: ActiveFilter[] = [];
    const qTarget = quoteIdent(targetTable);

    if (rlsRules) {
      const policyClause = await composeRowPolicyClause(this.db, targetTable, policyGraph, rlsRules, colsCache);
      clauses.push(`(${policyClause})`);
    }

    for (const f of filters) {
      if (!f.values || f.values.length === 0) continue;
      if (excludeVisualId && f.sourceVisualId === excludeVisualId) continue;

      const literals = f.values.map((v) => escapeSqlLiteral(String(v))).join(", ");

      // 1. Direct filter on same table
      if (canonicalTableName(f.tableName) === targetKey && targetCols.has(f.column)) {
        clauses.push(`CAST(${qTarget}.${quoteIdent(f.column)} AS VARCHAR) IN (${literals})`);
        applied.push(f);
        continue;
      }

      // 2. Relationship propagation (Power BI cross-filtering across model!)
      const rel = resolveDirectRelationship(policyGraph, targetTable, f.tableName, rlsRules ? 403 : 400);
      if (rel) {
        const fromIsTarget = canonicalTableName(rel.fromTable) === targetKey;
        const localCol = fromIsTarget ? rel.fromColumn : rel.toColumn;
        const foreignCol = fromIsTarget ? rel.toColumn : rel.fromColumn;
        const foreignCols = await getValidatedTableColumns(
          this.db,
          f.tableName,
          colsCache,
          rlsRules ? 403 : 400
        );
        if (!targetCols.has(localCol) || !foreignCols.has(foreignCol) || !foreignCols.has(f.column)) {
          throw new HttpError(rlsRules ? 403 : 400, "Ambiguous or invalid relationship mapping.");
        }
        const qForeign = quoteIdent(f.tableName);
        const filterPred = `CAST(${qForeign}.${quoteIdent(f.column)} AS VARCHAR) IN (${literals})`;
        const sourceWhere = rlsRules
          ? `WHERE (${await composeRowPolicyClause(this.db, f.tableName, policyGraph, rlsRules, colsCache)}) AND ${filterPred}`
          : `WHERE ${filterPred}`;
        clauses.push(
          `${qTarget}.${quoteIdent(localCol)} IN (SELECT ${qForeign}.${quoteIdent(foreignCol)} FROM ${qForeign} ${sourceWhere})`
        );
        applied.push(f);
        continue;
      }

      // 3. Shared dimension column fallback (e.g. `month`, `region`, `category` present on both tables)
      if (targetCols.has(f.column)) {
        clauses.push(`CAST(${qTarget}.${quoteIdent(f.column)} AS VARCHAR) IN (${literals})`);
        applied.push(f);
      }
    }

    return {
      whereSql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
      applied,
      targetCols,
    };
  }

  private assertColumn(targetCols: Map<string, string>, column: string, rlsRules?: RlsRule[]): void {
    if (!targetCols.has(column)) {
      throw new HttpError(rlsRules ? 403 : 400, "Invalid visual column.");
    }
  }

  async runVisualQuery(
    visual: VisualConfig,
    filters: ActiveFilter[],
    rlsRules?: RlsRule[],
    options?: VisualQueryOptions
  ): Promise<VisualQueryResponse> {
    return this.limiter.run(async () => {
      try {
        const result = await this.executeVisualQuery(visual, filters, rlsRules, options);
        assertJsonByteBudget(result, this.limits.maxOutputBytes, OUTPUT_LIMIT_MESSAGE);
        return result;
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(400, "Visual query could not be executed.");
      }
    }, options?.signal);
  }

  private async executeVisualQuery(
    visual: VisualConfig,
    filters: ActiveFilter[],
    rlsRules?: RlsRule[],
    options?: VisualQueryOptions
  ): Promise<VisualQueryResponse> {
    const start = performance.now();
    const signal = options?.signal;
    const limit = visual.limit;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 1000)) {
      throw new HttpError(400, "Visual limit must be between 1 and 1000.");
    }
    const { relationships, measures } = await this.loadModelContext();
    const { whereSql, applied, targetCols } = await this.buildWhereClause(
      visual.tableName,
      filters,
      relationships,
      visual.id,
      rlsRules
    );

    const qTable = quoteIdent(visual.tableName);
    const inputRowLimitMsg = "Visual query exceeds the host row budget for a TypeScript measure.";
    const inputByteLimitMsg = "Visual query exceeds the host memory budget for a TypeScript measure.";

    // Table visual returns raw rows with explicit column projection
    if (visual.type === "table") {
      const tableLimit = limit ?? 200;
      if (visual.xField) {
        this.assertColumn(targetCols, visual.xField, rlsRules);
      }
      const columns = [...targetCols.keys()];
      const selectList = columns.map(quoteDuckDbIdentifier).join(", ");
      const orderSql = visual.xField
        ? `ORDER BY ${quoteIdent(visual.xField)} ${visual.sortBy === "x_desc" ? "DESC" : "ASC"}`
        : "";
      const tableSql = `SELECT ${selectList} FROM ${qTable} ${whereSql} ${orderSql} LIMIT ${tableLimit}`;
      const rows = await this.db.queryBounded(tableSql, {
        maxRows: tableLimit,
        maxBytes: this.limits.maxOutputBytes,
        rowLimitMessage: "Visual query result exceeds the row limit.",
        byteLimitMessage: OUTPUT_LIMIT_MESSAGE,
        signal,
      });
      const countRows = await this.db.queryBounded<{ cnt: number }>(
        `SELECT COUNT(*)::BIGINT AS cnt FROM ${qTable} ${whereSql}`,
        { maxRows: 1, maxBytes: 4096, signal }
      );
      return {
        visualId: visual.id,
        rows,
        columns,
        totalRows: Number(countRows[0]?.cnt ?? rows.length),
        durationMs: Math.round((performance.now() - start) * 10) / 10,
        appliedFilters: applied,
      };
    }

    // Scatter plot returns unaggregated points with explicit column projection
    if (visual.type === "scatter" && visual.xField && visual.yFields.length >= 1) {
      this.assertColumn(targetCols, visual.xField, rlsRules);
      this.assertColumn(targetCols, visual.yFields[0].field, rlsRules);
      const xCol = quoteIdent(visual.xField);
      const yCol = quoteIdent(visual.yFields[0].field);
      const selectParts = [
        `${xCol} AS "x"`,
        `TRY_CAST(${yCol} AS DOUBLE) AS "y"`,
      ];
      if (visual.sizeField) {
        this.assertColumn(targetCols, visual.sizeField, rlsRules);
        selectParts.push(`TRY_CAST(${quoteIdent(visual.sizeField)} AS DOUBLE) AS "size"`);
      }
      if (visual.legendField) {
        this.assertColumn(targetCols, visual.legendField, rlsRules);
        selectParts.push(`CAST(${quoteIdent(visual.legendField)} AS VARCHAR) AS "series"`);
      }
      const pointLimit = limit ?? 300;
      const scatterSql = `SELECT ${selectParts.join(", ")} FROM ${qTable} ${whereSql} LIMIT ${pointLimit}`;
      const rows = await this.db.queryBounded(scatterSql, {
        maxRows: pointLimit,
        maxBytes: this.limits.maxOutputBytes,
        rowLimitMessage: "Visual query result exceeds the row limit.",
        byteLimitMessage: OUTPUT_LIMIT_MESSAGE,
        signal,
      });
      return {
        visualId: visual.id,
        rows,
        columns: Object.keys(rows[0] ?? { x: 0, y: 0 }),
        totalRows: rows.length,
        durationMs: Math.round((performance.now() - start) * 10) / 10,
        appliedFilters: applied,
      };
    }

    // Validate measure ownership
    for (const field of visual.yFields) {
      if (field.agg === "measure" && measures.get(field.field)?.tableName !== visual.tableName) {
        throw new HttpError(400, "Measure is unavailable on this table.");
      }
    }
    const usesTsMeasure = visual.yFields.some(
      (yf) => yf.agg === "measure" && measures.get(yf.field)?.kind === "ts"
    );

    const isScalarVisual = visual.type === "kpi" || visual.type === "gauge";

    if (usesTsMeasure) {
      if (visual.yFields.some((field) => field.agg === "measure" && measures.get(field.field)?.kind === "duckdb")) {
        throw new HttpError(400, "Use one measure language per visual.");
      }
      const groupKeys = isScalarVisual ? [] : [visual.xField, visual.legendField].filter((key) => key !== undefined);
      const requiredCols = new Set<string>();
      const metricCols = new Set<string>();
      for (const gk of groupKeys) {
        this.assertColumn(targetCols, gk, rlsRules);
        requiredCols.add(gk);
      }
      const evaluators = visual.yFields.map((yf) => {
        if (yf.agg === "measure") {
          const measure = compileTsMeasure(measures.get(yf.field)!.expression);
          for (const col of measure.columns) {
            this.assertColumn(targetCols, col, rlsRules);
            requiredCols.add(col);
            metricCols.add(col);
          }
          return measure.evaluate;
        }
        if (yf.field !== "*") {
          this.assertColumn(targetCols, yf.field, rlsRules);
          requiredCols.add(yf.field);
          metricCols.add(yf.field);
        }
        return undefined;
      });

      const outRows: Record<string, unknown>[] = [];

      // Fast path: when TS measures reference no data columns (e.g. count() or literals),
      // aggregate counts directly in DuckDB without materializing individual rows on the host.
      if (metricCols.size === 0) {
        if (groupKeys.length === 0) {
          const countRows = await this.db.queryBounded<{ cnt: number }>(
            `SELECT COUNT(*)::BIGINT AS cnt FROM ${qTable} ${whereSql}`,
            { maxRows: 1, maxBytes: 4096, signal }
          );
          const cnt = Number(countRows[0]?.cnt ?? 0);
          const rec: Record<string, unknown> = {};
          evaluators.forEach((evaluate, idx) => {
            rec[`y_${idx}`] = evaluate ? evaluate([], cnt) : cnt;
          });
          outRows.push(rec);
        } else {
          const groupCols = groupKeys.map(quoteIdent);
          const groupSelects = groupCols.map((col, index) => `${col} AS "group_${index}"`);
          const countSql = `SELECT ${groupSelects.join(", ")}, COUNT(*)::BIGINT AS "__cnt" FROM ${qTable} ${whereSql} GROUP BY ${groupCols.join(", ")} LIMIT ${this.limits.maxTsGroups + 1}`;
          const groupedRows = await this.db.queryBounded<Record<string, unknown>>(countSql, {
            maxRows: this.limits.maxTsGroups,
            maxBytes: this.limits.maxTsInputBytes,
            rowLimitMessage: "Visual query exceeds the group limit for a TypeScript measure.",
            byteLimitMessage: inputByteLimitMsg,
            signal,
          });
          for (const g of groupedRows) {
            const cnt = Number(g.__cnt ?? 0);
            const rec: Record<string, unknown> = {};
            if (visual.xField) rec.x = g.group_0;
            if (visual.legendField) rec.series = g[visual.xField ? "group_1" : "group_0"];
            evaluators.forEach((evaluate, idx) => {
              rec[`y_${idx}`] = evaluate ? evaluate([], cnt) : cnt;
            });
            outRows.push(rec);
          }
        }
      } else {
        // Project only the columns required by the measure and group keys.
        const selectSql = [...requiredCols].map(quoteIdent).join(", ");
        const tsSql = `SELECT ${selectSql} FROM ${qTable} ${whereSql} LIMIT ${this.limits.maxTsInputRows + 1}`;

        const buckets = new Map<string, { meta: Record<string, unknown>; items: Record<string, unknown>[] }>();
        if (groupKeys.length === 0) buckets.set("__all__", { meta: {}, items: [] });

        await this.db.streamBounded<Record<string, unknown>>(
          tsSql,
          {
            maxRows: this.limits.maxTsInputRows,
            maxBytes: this.limits.maxTsInputBytes,
            rowLimitMessage: inputRowLimitMsg,
            byteLimitMessage: inputByteLimitMsg,
            signal,
          },
          (r) => {
            if (groupKeys.length === 0) {
              buckets.get("__all__")!.items.push(r);
              return;
            }
            const values = groupKeys.map((key) => r[key]);
            const sig = JSON.stringify(values);
            const b = buckets.get(sig);
            if (b) {
              b.items.push(r);
            } else {
              if (buckets.size >= this.limits.maxTsGroups) {
                throw new HttpError(413, "Visual query exceeds the group limit for a TypeScript measure.");
              }
              const meta: Record<string, unknown> = Object.create(null);
              groupKeys.forEach((key, index) => { meta[key] = values[index]; });
              buckets.set(sig, { meta, items: [r] });
            }
          }
        );

        for (const { meta, items } of buckets.values()) {
          const rec: Record<string, unknown> = {};
          if (!isScalarVisual && visual.xField) {
            rec.x = meta[visual.xField];
          }
          if (!isScalarVisual && visual.legendField) {
            rec.series = meta[visual.legendField];
          }
          visual.yFields.forEach((yf, idx) => {
            const alias = `y_${idx}`;
            const evaluate = evaluators[idx];
            if (evaluate) {
              rec[alias] = evaluate(items);
            } else if (yf.field === "*") {
              rec[alias] = items.length;
            } else {
              const values = items.map((r) => r[yf.field]).filter((v) => v != null);
              const nums = values.map(Number).filter((n) => Number.isFinite(n));
              if (yf.agg === "sum") rec[alias] = nums.reduce((a, b) => a + b, 0);
              else if (yf.agg === "avg") rec[alias] = nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : 0;
              else if (yf.agg === "min") rec[alias] = nums.length ? nums.reduce((a, b) => Math.min(a, b)) : 0;
              else if (yf.agg === "max") rec[alias] = nums.length ? nums.reduce((a, b) => Math.max(a, b)) : 0;
              else if (yf.agg === "count_distinct") rec[alias] = new Set(values).size;
              else rec[alias] = values.length;
            }
          });
          outRows.push(rec);
        }
      }

      if (!isScalarVisual && visual.xField) {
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

      const finalRows = outRows.slice(0, visual.limit ?? 100);

      return {
        visualId: visual.id,
        rows: finalRows,
        columns: Object.keys(outRows[0] ?? {}),
        totalRows: outRows.length,
        durationMs: Math.round((performance.now() - start) * 10) / 10,
        appliedFilters: applied,
      };
    }

    // Standard high-speed DuckDB aggregation query
    const groupCols: string[] = [];
    const selectParts: string[] = [];

    if (!isScalarVisual && visual.xField) {
      this.assertColumn(targetCols, visual.xField, rlsRules);
      const qx = quoteIdent(visual.xField);
      selectParts.push(`${qx} AS "x"`);
      groupCols.push(qx);
    }

    if (!isScalarVisual && visual.legendField) {
      this.assertColumn(targetCols, visual.legendField, rlsRules);
      const ql = quoteIdent(visual.legendField);
      selectParts.push(`CAST(${ql} AS VARCHAR) AS "series"`);
      groupCols.push(ql);
    }

    const effectiveYFields = visual.yFields.length > 0 ? visual.yFields : [{ field: "*", agg: "count" as AggregationType }];
    effectiveYFields.forEach((yf, idx) => {
      if (yf.field === "*") {
        selectParts.push(`COUNT(*)::DOUBLE AS "y_${idx}"`);
      } else {
        if (yf.agg !== "measure") {
          this.assertColumn(targetCols, yf.field, rlsRules);
        }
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

    const maxAggRows = groupCols.length > 0 ? (limit ?? 120) : 1;
    const limitSql = groupCols.length > 0 ? `LIMIT ${maxAggRows}` : "";

    const sql = `SELECT ${selectParts.join(", ")} FROM ${qTable} ${whereSql} ${groupSql} ${orderSql} ${limitSql}`;
    const rows = await this.db.queryBounded(sql, {
      maxRows: maxAggRows,
      maxBytes: this.limits.maxOutputBytes,
      rowLimitMessage: "Visual query result exceeds the row limit.",
      byteLimitMessage: OUTPUT_LIMIT_MESSAGE,
      signal,
    });

    return {
      visualId: visual.id,
      rows,
      columns: Object.keys(rows[0] ?? {}),
      totalRows: rows.length,
      durationMs: Math.round((performance.now() - start) * 10) / 10,
      appliedFilters: applied,
    };
  }

  async getSlicerValues(
    tableName: string,
    column: string,
    rlsRules?: RlsRule[],
    options?: VisualQueryOptions
  ): Promise<(string | number)[]> {
    return this.limiter.run(async () => {
      try {
        return await this.executeSlicerValues(tableName, column, rlsRules, options);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(400, "Slicer query could not be executed.");
      }
    }, options?.signal);
  }

  private async executeSlicerValues(
    tableName: string,
    column: string,
    rlsRules?: RlsRule[],
    options?: VisualQueryOptions
  ): Promise<(string | number)[]> {
    if (rlsRules && (!isPolicyIdentifier(tableName) || !isPolicyIdentifier(column))) {
      throw new HttpError(403, "No row policy covers this table.");
    }
    const qTable = quoteIdent(tableName);
    const qCol = quoteIdent(column);
    const { relationships } = await this.loadModelContext();
    const { whereSql, targetCols } = await this.buildWhereClause(tableName, [], relationships, undefined, rlsRules);
    this.assertColumn(targetCols, column, rlsRules);
    const colExpr = `${qTable}.${qCol}`;
    const extraWhere = whereSql ? `${whereSql} AND ${colExpr} IS NOT NULL` : `WHERE ${colExpr} IS NOT NULL`;
    const slicerSql = `SELECT DISTINCT ${colExpr} AS "val" FROM ${qTable} ${extraWhere} ORDER BY "val" ASC LIMIT ${MAX_SLICER_VALUES}`;
    const slicerBudgetMsg = "Slicer values exceed the output size limit.";
    // The reader counts the per-row object wrappers. The API returns the values.
    const objectOverhead = MAX_SLICER_VALUES * '{"val":}'.length;
    const rows = await this.db.queryBounded<{ val: string | number }>(slicerSql, {
      maxRows: MAX_SLICER_VALUES,
      maxBytes: this.limits.maxSlicerOutputBytes + objectOverhead,
      rowLimitMessage: "Slicer values exceed the row limit.",
      byteLimitMessage: slicerBudgetMsg,
      signal: options?.signal,
    });
    const values = rows.map((r) => r.val);
    assertJsonByteBudget(values, this.limits.maxSlicerOutputBytes, slicerBudgetMsg);
    return values;
  }
}
