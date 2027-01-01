import { FairBIDatabase, MAX_DATA_ROWS, escapeSqlLiteral, quoteIdent } from "../db/duckdb";
import { compileDuckDbMeasure, evalTsMeasure, getTsMeasureColumns } from "./measureExpression";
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
const FIXED_SCALAR_TYPE_RE =
  /^(?:BOOL|BOOLEAN|TINYINT|SMALLINT|INTEGER|INT|INT1|INT2|INT4|INT8|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|DOUBLE|FLOAT|REAL|FLOAT4|FLOAT8|DECIMAL|NUMERIC|DATE|TIME|TIMESTAMP|UUID|ENUM)/i;
const BINARY_TYPE_RE = /^(?:BLOB|BYTEA|VARBINARY|BINARY|BIT)/i;
const TEXT_TYPE_RE = /^(?:VARCHAR|TEXT|STRING|CHAR)/i;
const SAFE_MAX_SUM = "9007199254740991::HUGEINT";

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
      return await fn();
    } finally {
      this.release();
    }
  }
}

function columnByteExpr(colSql: string, colType?: string): string {
  const t = (colType ?? "").trim();
  if (FIXED_SCALAR_TYPE_RE.test(t)) return "48::BIGINT";
  if (BINARY_TYPE_RE.test(t)) return `COALESCE(octet_length(${colSql})::BIGINT, 4::BIGINT)`;
  if (TEXT_TYPE_RE.test(t)) return `COALESCE(strlen(${colSql})::BIGINT, 4::BIGINT)`;
  return `COALESCE(strlen(CAST(${colSql} AS VARCHAR))::BIGINT, 4::BIGINT)`;
}

function buildRowByteExpr(columns: { name: string; type?: string }[], includeObjectKeys = true): string {
  if (columns.length === 0) return "2::BIGINT";
  const parts = columns.map((col) => {
    const valExpr = columnByteExpr(quoteIdent(col.name), col.type);
    if (!includeObjectKeys) return valExpr;
    const keyOverhead = Buffer.byteLength(JSON.stringify(col.name)) + 2; // ":" and ","
    return `(${valExpr} + ${keyOverhead}::BIGINT)`;
  });
  return `(${parts.join(" + ")} + ${includeObjectKeys ? 3 : 1}::BIGINT)`; // "{}" + "," or value + ","
}

function assertJsonByteBudget(value: unknown, maxBytes: number, message: string): void {
  const bytes = Buffer.byteLength(JSON.stringify(value));
  if (bytes > maxBytes) {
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

  /**
   * Computes row count and estimated UTF-8 payload bytes inside DuckDB before
   * streaming rows into Bun, rejecting oversized payloads before host allocation.
   */
  private async preflightBudget(
    subquerySql: string,
    columns: { name: string; type?: string }[],
    maxRows: number,
    maxBytes: number,
    rowLimitMessage: string,
    byteLimitMessage: string,
    options?: { includeObjectKeys?: boolean; signal?: AbortSignal }
  ): Promise<void> {
    if (columns.length === 0) return;
    const rowBytesSql = buildRowByteExpr(columns, options?.includeObjectKeys ?? true);
    const checkSql = `SELECT COUNT(*)::BIGINT AS cnt, LEAST(COALESCE(SUM(${rowBytesSql}), 0), ${SAFE_MAX_SUM})::BIGINT AS est_bytes FROM (${subquerySql}) AS "_fair_bi_budget"`;
    const rows = await this.db.queryBounded<{ cnt: number; est_bytes: number }>(checkSql, {
      maxRows: 1,
      maxBytes: 4096,
      signal: options?.signal,
    });
    const stats = rows[0];
    if (!stats) return;
    if (Number(stats.cnt) > maxRows) {
      throw new HttpError(413, rowLimitMessage);
    }
    if (Number(stats.est_bytes) > maxBytes) {
      throw new HttpError(413, byteLimitMessage);
    }
  }

  private assertColumn(targetCols: Map<string, string>, column: string, rlsRules?: RlsRule[]): string {
    const colType = targetCols.get(column);
    if (colType === undefined) {
      throw new HttpError(rlsRules ? 403 : 400, "Invalid visual column.");
    }
    return colType;
  }

  async runVisualQuery(
    visual: VisualConfig,
    filters: ActiveFilter[],
    rlsRules?: RlsRule[],
    options?: VisualQueryOptions
  ): Promise<VisualQueryResponse> {
    return this.limiter.run(async () => {
      try {
        return await this.executeVisualQuery(visual, filters, rlsRules, options);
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
    const outputByteLimitMsg = "Visual query result exceeds the output size limit.";
    const inputRowLimitMsg = "Visual query exceeds the host row budget for a TypeScript measure.";
    const inputByteLimitMsg = "Visual query exceeds the host memory budget for a TypeScript measure.";

    // Table visual returns raw rows with explicit column projection
    if (visual.type === "table") {
      const tableLimit = limit ?? 200;
      if (visual.xField) {
        this.assertColumn(targetCols, visual.xField, rlsRules);
      }
      const projectedCols = [...targetCols.entries()].map(([name, type]) => ({ name, type }));
      const selectList = projectedCols.map((c) => quoteIdent(c.name)).join(", ");
      const orderSql = visual.xField
        ? `ORDER BY ${quoteIdent(visual.xField)} ${visual.sortBy === "x_desc" ? "DESC" : "ASC"}`
        : "";
      const tableSql = `SELECT ${selectList} FROM ${qTable} ${whereSql} ${orderSql} LIMIT ${tableLimit}`;
      await this.preflightBudget(
        tableSql,
        projectedCols,
        tableLimit,
        this.limits.maxOutputBytes,
        "Visual query result exceeds the row limit.",
        outputByteLimitMsg,
        { signal }
      );
      const rows = await this.db.queryBounded(tableSql, {
        maxRows: tableLimit,
        maxBytes: this.limits.maxOutputBytes,
        rowLimitMessage: "Visual query result exceeds the row limit.",
        byteLimitMessage: outputByteLimitMsg,
        signal,
      });
      const countRows = await this.db.queryBounded<{ cnt: number }>(
        `SELECT COUNT(*)::BIGINT AS cnt FROM ${qTable} ${whereSql}`,
        { maxRows: 1, maxBytes: 4096, signal }
      );
      const columns = projectedCols.map((c) => c.name);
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
      const xType = this.assertColumn(targetCols, visual.xField, rlsRules);
      this.assertColumn(targetCols, visual.yFields[0].field, rlsRules);
      const xCol = quoteIdent(visual.xField);
      const yCol = quoteIdent(visual.yFields[0].field);
      const selectParts = [
        `${xCol} AS "x"`,
        `TRY_CAST(${yCol} AS DOUBLE) AS "y"`,
      ];
      const budgetCols: { name: string; type?: string }[] = [
        { name: "x", type: xType },
        { name: "y", type: "DOUBLE" },
      ];
      if (visual.sizeField) {
        this.assertColumn(targetCols, visual.sizeField, rlsRules);
        selectParts.push(`TRY_CAST(${quoteIdent(visual.sizeField)} AS DOUBLE) AS "size"`);
        budgetCols.push({ name: "size", type: "DOUBLE" });
      }
      if (visual.legendField) {
        this.assertColumn(targetCols, visual.legendField, rlsRules);
        selectParts.push(`CAST(${quoteIdent(visual.legendField)} AS VARCHAR) AS "series"`);
        budgetCols.push({ name: "series", type: "VARCHAR" });
      }
      const pointLimit = limit ?? 300;
      const scatterSql = `SELECT ${selectParts.join(", ")} FROM ${qTable} ${whereSql} LIMIT ${pointLimit}`;
      await this.preflightBudget(
        scatterSql,
        budgetCols,
        pointLimit,
        this.limits.maxOutputBytes,
        "Visual query result exceeds the row limit.",
        outputByteLimitMsg,
        { signal }
      );
      const rows = await this.db.queryBounded(scatterSql, {
        maxRows: pointLimit,
        maxBytes: this.limits.maxOutputBytes,
        rowLimitMessage: "Visual query result exceeds the row limit.",
        byteLimitMessage: outputByteLimitMsg,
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
      const groupKeys = isScalarVisual ? [] : ([visual.xField, visual.legendField].filter(Boolean) as string[]);
      const requiredCols = new Set<string>();
      const metricCols = new Set<string>();
      for (const gk of groupKeys) {
        this.assertColumn(targetCols, gk, rlsRules);
        requiredCols.add(gk);
      }
      for (const yf of visual.yFields) {
        if (yf.agg === "measure") {
          const m = measures.get(yf.field)!;
          for (const col of getTsMeasureColumns(m.expression)) {
            this.assertColumn(targetCols, col, rlsRules);
            requiredCols.add(col);
            metricCols.add(col);
          }
        } else if (yf.field !== "*") {
          this.assertColumn(targetCols, yf.field, rlsRules);
          requiredCols.add(yf.field);
          metricCols.add(yf.field);
        }
      }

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
          visual.yFields.forEach((yf, idx) => {
            const alias = `y_${idx}`;
            if (yf.agg === "measure") {
              const m = measures.get(yf.field);
              rec[alias] = m ? evalTsMeasure(m.expression, [], cnt) : 0;
            } else {
              rec[alias] = cnt;
            }
          });
          outRows.push(rec);
        } else {
          const groupSelects = groupKeys.map((gk) => quoteIdent(gk));
          const groupCols = groupKeys.map((gk) => quoteIdent(gk));
          const groupBudgetCols = groupKeys.map((gk) => ({ name: gk, type: targetCols.get(gk) }));
          groupBudgetCols.push({ name: "__cnt", type: "BIGINT" });
          const countSql = `SELECT ${groupSelects.join(", ")}, COUNT(*)::BIGINT AS "__cnt" FROM ${qTable} ${whereSql} GROUP BY ${groupCols.join(", ")} LIMIT ${this.limits.maxTsGroups + 1}`;
          await this.preflightBudget(
            countSql,
            groupBudgetCols,
            this.limits.maxTsGroups,
            this.limits.maxTsInputBytes,
            "Visual query exceeds the group limit for a TypeScript measure.",
            inputByteLimitMsg,
            { signal }
          );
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
            if (visual.xField) rec.x = g[visual.xField];
            if (visual.legendField) rec.series = g[visual.legendField];
            visual.yFields.forEach((yf, idx) => {
              const alias = `y_${idx}`;
              if (yf.agg === "measure") {
                const m = measures.get(yf.field);
                rec[alias] = m ? evalTsMeasure(m.expression, [], cnt) : 0;
              } else {
                rec[alias] = cnt;
              }
            });
            outRows.push(rec);
          }
        }
      } else {
        // Project only the columns required by the measure and group keys.
        const projectedCols = [...requiredCols].map((name) => ({ name, type: targetCols.get(name) }));
        const selectSql = projectedCols.map((c) => quoteIdent(c.name)).join(", ");
        const tsSql = `SELECT ${selectSql} FROM ${qTable} ${whereSql}`;

        await this.preflightBudget(
          tsSql,
          projectedCols,
          this.limits.maxTsInputRows,
          this.limits.maxTsInputBytes,
          inputRowLimitMsg,
          inputByteLimitMsg,
          { signal }
        );

        const buckets = new Map<string, { meta: Record<string, unknown>; items: Record<string, unknown>[] }>();
        let streamedRows = 0;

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
            streamedRows += 1;
            if (groupKeys.length === 0) {
              let b = buckets.get("__all__");
              if (!b) {
                b = { meta: {}, items: [] };
                buckets.set("__all__", b);
              }
              b.items.push(r);
              return;
            }
            const meta: Record<string, unknown> = {};
            const sig = groupKeys
              .map((k) => {
                meta[k] = r[k];
                return String(r[k] ?? "");
              })
              .join("\u0001");
            const b = buckets.get(sig);
            if (b) {
              b.items.push(r);
            } else {
              if (buckets.size >= this.limits.maxTsGroups) {
                throw new HttpError(413, "Visual query exceeds the group limit for a TypeScript measure.");
              }
              buckets.set(sig, { meta, items: [r] });
            }
          }
        );

        if (groupKeys.length === 0 && streamedRows === 0) {
          buckets.set("__all__", { meta: {}, items: [] });
        }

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
            if (yf.agg === "measure") {
              const m = measures.get(yf.field);
              rec[alias] = m ? evalTsMeasure(m.expression, items) : 0;
            } else {
              const values = items.map((r) => r[yf.field]).filter((v) => v != null);
              const nums = values.map(Number).filter((n) => Number.isFinite(n));
              if (yf.agg === "sum") rec[alias] = nums.reduce((a, b) => a + b, 0);
              else if (yf.agg === "avg") rec[alias] = nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : 0;
              else if (yf.agg === "min") rec[alias] = nums.length ? nums.reduce((a, b) => Math.min(a, b)) : 0;
              else if (yf.agg === "max") rec[alias] = nums.length ? nums.reduce((a, b) => Math.max(a, b)) : 0;
              else if (yf.agg === "count_distinct") rec[alias] = new Set(values).size;
              else rec[alias] = yf.field === "*" ? items.length : values.length;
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
      assertJsonByteBudget(finalRows, this.limits.maxOutputBytes, outputByteLimitMsg);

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
    const budgetCols: { name: string; type?: string }[] = [];

    if (!isScalarVisual && visual.xField) {
      const xType = this.assertColumn(targetCols, visual.xField, rlsRules);
      const qx = quoteIdent(visual.xField);
      selectParts.push(`${qx} AS "x"`);
      groupCols.push(qx);
      budgetCols.push({ name: "x", type: xType });
    }

    if (!isScalarVisual && visual.legendField) {
      this.assertColumn(targetCols, visual.legendField, rlsRules);
      const ql = quoteIdent(visual.legendField);
      selectParts.push(`CAST(${ql} AS VARCHAR) AS "series"`);
      groupCols.push(ql);
      budgetCols.push({ name: "series", type: "VARCHAR" });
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
      budgetCols.push({ name: `y_${idx}`, type: "DOUBLE" });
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
    await this.preflightBudget(
      sql,
      budgetCols,
      maxAggRows,
      this.limits.maxOutputBytes,
      "Visual query result exceeds the row limit.",
      outputByteLimitMsg,
      { signal }
    );
    const rows = await this.db.queryBounded(sql, {
      maxRows: maxAggRows,
      maxBytes: this.limits.maxOutputBytes,
      rowLimitMessage: "Visual query result exceeds the row limit.",
      byteLimitMessage: outputByteLimitMsg,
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
    const colType = targetCols.get(column);
    if (colType === undefined) {
      throw new HttpError(rlsRules ? 403 : 400, "Invalid slicer column.");
    }
    const colExpr = `${qTable}.${qCol}`;
    const extraWhere = whereSql ? `${whereSql} AND ${colExpr} IS NOT NULL` : `WHERE ${colExpr} IS NOT NULL`;
    const slicerSql = `SELECT DISTINCT ${colExpr} AS "val" FROM ${qTable} ${extraWhere} ORDER BY "val" ASC LIMIT ${MAX_SLICER_VALUES}`;
    const slicerBudgetMsg = "Slicer values exceed the output size limit.";
    await this.preflightBudget(
      slicerSql,
      [{ name: "val", type: colType }],
      MAX_SLICER_VALUES,
      this.limits.maxSlicerOutputBytes,
      "Slicer values exceed the row limit.",
      slicerBudgetMsg,
      { includeObjectKeys: false, signal: options?.signal }
    );
    const rows = await this.db.queryBounded<{ val: string | number }>(slicerSql, {
      maxRows: MAX_SLICER_VALUES,
      maxBytes: this.limits.maxSlicerOutputBytes,
      rowLimitMessage: "Slicer values exceed the row limit.",
      byteLimitMessage: slicerBudgetMsg,
      signal: options?.signal,
    });
    const values = rows.map((r) => r.val);
    assertJsonByteBudget(values, this.limits.maxSlicerOutputBytes, slicerBudgetMsg);
    return values;
  }
}