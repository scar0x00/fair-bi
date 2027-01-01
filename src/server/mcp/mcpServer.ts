import crypto from "node:crypto";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { FairBIDatabase, escapeSqlLiteral, quoteIdent, sanitizeIdentifier } from "../db/duckdb";
import { BunQueryEngine } from "../engine/bunQueryEngine";
import { VisualQueryEngine } from "../engine/visualQueryEngine";
import { AutomationEngine } from "../engine/automation";
import { ConnectorEngine } from "../engine/connectors";
import { SecurityEngine } from "../engine/security";
import { AskDataEngine } from "../engine/askDataEngine";
import { buildLineageGraph, sortQueriesTopologically } from "../engine/lineage";
import { hasWorkspaceAdmin, type Principal } from "../access";
import { HttpError } from "../httpError";
import { activeFilter, importRows, reportPages, requestJson } from "../schemas";
import { validateMeasure } from "../engine/measureExpression";
import { datasetSearch } from "../db/search";
import type {
  DatasetTable,
  Measure,
  McpAuditEntry,
  Report,
  TsQuery,
  VisualConfig,
} from "@shared/types";

export interface FairBIMcpDeps {
  db: FairBIDatabase;
  queryEngine: BunQueryEngine;
  visualEngine: VisualQueryEngine;
  automation: AutomationEngine;
  connectors: ConnectorEngine;
  security: SecurityEngine;
  askData: AskDataEngine;
}

export interface McpToolDoc {
  name: string;
  category: "Data" | "TS Queries" | "Semantic Model" | "Reports & Visuals" | "Automation";
  description: string;
  sampleArgs: Record<string, unknown>;
}

export const MCP_TOOL_CATALOG: McpToolDoc[] = [
  {
    name: "list_datasets",
    category: "Data",
    description: "List all DuckDB persisted datasets with row counts, source types, and columns.",
    sampleArgs: {},
  },
  {
    name: "describe_dataset",
    category: "Data",
    description: "Inspect schema and live DuckDB column profile (distincts, nulls, min/max/avg) for a table.",
    sampleArgs: { tableName: "sales_enriched" },
  },
  {
    name: "preview_dataset",
    category: "Data",
    description: "Preview, search, and sort rows from any persisted DuckDB table.",
    sampleArgs: { tableName: "sales_enriched", limit: 10 },
  },
  {
    name: "run_sql",
    category: "Data",
    description: "Run read-only analytical SQL (SELECT / WITH / SUMMARIZE) directly against DuckDB.",
    sampleArgs: { sql: "SELECT region, ROUND(SUM(revenue), 2) AS revenue FROM sales_enriched GROUP BY region ORDER BY revenue DESC" },
  },
  {
    name: "import_dataset",
    category: "Data",
    description: "Ingest CSV or JSON rows into a new or replaced typed DuckDB table.",
    sampleArgs: { name: "agent_sample", format: "json", content: [{ city: "London", score: 94 }] },
  },
  {
    name: "list_queries",
    category: "TS Queries",
    description: "List all saved TypeScript queries, target DuckDB tables, and execution status.",
    sampleArgs: {},
  },
  {
    name: "create_or_update_query",
    category: "TS Queries",
    description: "Save a TypeScript query module (using ctx.table / ctx.df / ctx.math / ctx.date).",
    sampleArgs: {
      name: "Top Regions TS",
      targetTable: "top_regions_ts",
      code: 'export default async function query(ctx) { const df = await ctx.df("sales_enriched"); return df.groupBy("region", (r) => ({ revenue: ctx.math.round(ctx.math.sum(r.map(x => Number(x.revenue))), 2) })); }',
    },
  },
  {
    name: "run_ts_query",
    category: "TS Queries",
    description: "Execute a saved or ad-hoc TypeScript query in the Bun runtime and persist results to DuckDB.",
    sampleArgs: {
      targetTable: "agent_ts_preview",
      persist: false,
      code: 'export default async function query(ctx) { const rows = await ctx.table("channel_roi"); return rows.slice(0, 5); }',
    },
  },
  {
    name: "refresh_all_queries",
    category: "TS Queries",
    description: "Re-execute all saved TS queries in topological dependency order in Bun and refresh DuckDB.",
    sampleArgs: {},
  },
  {
    name: "get_lineage",
    category: "Semantic Model",
    description: "Return the full Data Lineage DAG connecting sources, TS queries, DuckDB tables, measures, and reports.",
    sampleArgs: {},
  },
  {
    name: "list_measures",
    category: "Semantic Model",
    description: "List all reusable TypeScript and DuckDB calculated measures.",
    sampleArgs: {},
  },
  {
    name: "create_measure",
    category: "Semantic Model",
    description: "Create a reusable TypeScript or DuckDB calculated measure for reports.",
    sampleArgs: {
      name: "Profit per Order",
      tableName: "sales_enriched",
      kind: "ts",
      expression: 'count() > 0 ? sum("profit") / count() : 0',
      format: "currency",
    },
  },
  {
    name: "create_relationship",
    category: "Semantic Model",
    description: "Link two DuckDB tables (N:1, 1:N, 1:1) to enable model-wide cross-filtering.",
    sampleArgs: {
      fromTable: "sales_enriched",
      fromColumn: "product_id",
      toTable: "raw_products",
      toColumn: "product_id",
      cardinality: "many-to-one",
    },
  },
  {
    name: "list_reports",
    category: "Reports & Visuals",
    description: "List all reports, pages, slicers, and visual definitions.",
    sampleArgs: {},
  },
  {
    name: "create_report",
    category: "Reports & Visuals",
    description: "Create a new multi-page BI report with pill slicers and ECharts visuals.",
    sampleArgs: { name: "Agent Executive Brief", description: "Generated via MCP" },
  },
  {
    name: "add_or_update_visual",
    category: "Reports & Visuals",
    description: "Add or update an Apache ECharts visual or KPI card on a report page.",
    sampleArgs: {
      reportId: "rpt_verdant_exec",
      pageId: "pg_overview",
      title: "Orders by Channel",
      type: "column",
      tableName: "sales_enriched",
      xField: "channel",
      yField: "revenue",
      agg: "sum",
    },
  },
  {
    name: "query_visual_data",
    category: "Reports & Visuals",
    description: "Run a visual aggregation or measure query against DuckDB with optional filters.",
    sampleArgs: {
      tableName: "sales_enriched",
      type: "bar",
      xField: "category",
      yField: "revenue",
      agg: "sum",
    },
  },
  {
    name: "manage_alerts_and_schedules",
    category: "Automation",
    description: "Inspect or trigger data threshold alerts and scheduled TS query refreshes.",
    sampleArgs: { action: "list" },
  },
  {
    name: "list_connectors",
    category: "Data",
    description: "List all configured external data connectors (Postgres, MySQL, S3/Parquet, REST JSON, CSV).",
    sampleArgs: {},
  },
  {
    name: "sync_connector",
    category: "Data",
    description: "Sync an external data connector immediately into its target DuckDB table.",
    sampleArgs: { connectorId: "con_sample_fx" },
  },
  {
    name: "list_rls_roles_and_embeds",
    category: "Automation",
    description: "Inspect configured Row-Level Security (RLS) roles and active signed embed links.",
    sampleArgs: {},
  },
  {
    name: "ask_data",
    category: "Reports & Visuals",
    description: "Ask a natural-language question and receive computed numbers plus a ready-to-pin ECharts visual.",
    sampleArgs: { question: "Show monthly revenue trend" },
  },
];

async function retainMcpLogs(db: FairBIDatabase) {
  await db.metadataExec(
    "DELETE FROM _bi_mcp_logs WHERE executed_at < ? OR id IN (SELECT id FROM _bi_mcp_logs ORDER BY executed_at DESC, id DESC OFFSET 1000)",
    [new Date(Date.now() - 30 * 86_400_000).toISOString()]
  );
}

export async function initializeMcpAudit(db: FairBIDatabase) {
  // Earlier versions wrote unredacted arguments and results.
  await db.metadataExec("UPDATE _bi_mcp_logs SET args_json = '{}', summary = 'Legacy tool call' WHERE summary <> 'Tool completed' AND summary <> 'Tool failed'");
  await retainMcpLogs(db);
}

async function logMcpCall(
  db: FairBIDatabase,
  toolName: string,
  args: unknown,
  status: "success" | "error",
  durationMs: number
): Promise<void> {
  try {
    const appendix = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    const sample = MCP_TOOL_CATALOG.find((item) => item.name === toolName)?.sampleArgs ?? {};
    const fields = Object.fromEntries(Object.keys(sample).filter((key) => Object.hasOwn(appendix, key))
      .map((key) => [key, /secret|token|password|key|auth|connection/i.test(key) ? "[redacted]" : "[provided]"]));
    await db.metadataExec(
      "INSERT INTO _bi_mcp_logs (id, tool_name, args_json, status, duration_ms, summary, executed_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [crypto.randomUUID(), toolName, JSON.stringify(fields), status, durationMs,
        status === "success" ? "Tool completed" : "Tool failed", new Date().toISOString()]
    );
    await retainMcpLogs(db);
  } catch {
    console.error("[fair-bi] MCP audit recording failed.");
  }
}

export async function listMcpAuditLogs(db: FairBIDatabase, limit = 40): Promise<McpAuditEntry[]> {
  await retainMcpLogs(db);
  const rows = await db.metadataQuery<{
    id: string;
    tool_name: string;
    args_json: string;
    status: "success" | "error";
    duration_ms: number;
    summary: string;
    executed_at: string;
  }>(`SELECT * FROM _bi_mcp_logs ORDER BY executed_at DESC LIMIT ${Math.min(200, Math.max(1, limit))}`);

  return rows.map((r) => ({
    id: r.id,
    toolName: r.tool_name,
    argsJson: r.args_json,
    status: r.status,
    durationMs: Number(r.duration_ms),
    summary: r.summary,
    executedAt: r.executed_at,
  }));
}

async function loadWorkspaceSnapshot(db: FairBIDatabase) {
  const dsRows = await db.metadataQuery<{
    name: string;
    display_name: string;
    source_type: "query" | "upload" | "seed";
    query_id: string | null;
    row_count: number;
    columns_json: string;
    updated_at: string;
  }>(`SELECT * FROM _bi_datasets ORDER BY name ASC`);
  const datasets: DatasetTable[] = dsRows.map((r) => ({
    name: r.name,
    displayName: r.display_name,
    sourceType: r.source_type,
    queryId: r.query_id,
    rowCount: Number(r.row_count),
    columns: JSON.parse(r.columns_json || "[]"),
    updatedAt: r.updated_at,
  }));

  const qRows = await db.metadataQuery<{
    id: string;
    name: string;
    description: string;
    target_table: string;
    code: string;
    params_json: string;
    last_run_at: string | null;
    last_duration_ms: number | null;
    last_row_count: number | null;
    last_status: "idle" | "success" | "error";
    last_error: string | null;
    created_at: string;
    updated_at: string;
  }>(`SELECT * FROM _bi_queries ORDER BY created_at ASC`);
  const queries: TsQuery[] = qRows.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description ?? "",
    targetTable: r.target_table,
    code: r.code,
    paramsJson: r.params_json ?? "{}",
    lastRunAt: r.last_run_at,
    lastDurationMs: r.last_duration_ms != null ? Number(r.last_duration_ms) : null,
    lastRowCount: r.last_row_count != null ? Number(r.last_row_count) : null,
    lastStatus: r.last_status ?? "idle",
    lastError: r.last_error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));

  const mRows = await db.metadataQuery<{
    id: string;
    name: string;
    table_name: string;
    kind: "ts" | "duckdb";
    expression: string;
    format: Measure["format"];
    description: string;
    created_at: string;
  }>(`SELECT * FROM _bi_measures ORDER BY created_at ASC`);
  const measures: Measure[] = mRows.map((r) => ({
    id: r.id,
    name: r.name,
    tableName: r.table_name,
    kind: r.kind,
    expression: r.expression,
    format: r.format,
    description: r.description ?? "",
    createdAt: r.created_at,
  }));

  const rRows = await db.metadataQuery<{ definition_json: string }>(`SELECT definition_json FROM _bi_reports ORDER BY updated_at DESC`);
  const reports: Report[] = rRows.map((r) => JSON.parse(r.definition_json));

  return { datasets, queries, measures, reports };
}

export function createFairBIMcpServer(
  deps: FairBIMcpDeps, principal: Principal = { permission: "admin", role: null }, requestSignal?: AbortSignal
): McpServer {
  const scopedTools = new Set(["list_reports", "query_visual_data", "ask_data"]);
  const workspaceAdmin = hasWorkspaceAdmin(principal);
  const { db, queryEngine, visualEngine, automation, connectors, security, askData } = deps;

  const server = new McpServer({
    name: "fair-bi",
    version: "1.1.0",
  });

  function wrapTool<TArgs>(
    toolName: string,
    fn: (args: TArgs, signal: AbortSignal) => Promise<{ data: unknown; summary: string }>
  ) {
    return async (args: TArgs, { signal }: { signal: AbortSignal }) => {
      const start = performance.now();
      try {
        if (!workspaceAdmin && !scopedTools.has(toolName)) throw new HttpError(403, "Permission denied.");
        const { data } = await fn(args, requestSignal ? AbortSignal.any([requestSignal, signal]) : signal);
        await logMcpCall(db, toolName, args, "success", performance.now() - start);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
        };
      } catch (err) {
        const requestId = crypto.randomUUID();
        const msg = err instanceof HttpError ? err.message : `Tool failed. Reference ${requestId}.`;
        const retryAfter = err instanceof HttpError && new Headers(err.headers).get("Retry-After");
        if (!(err instanceof HttpError)) console.error("[fair-bi] MCP tool failed", { requestId, toolName });
        await logMcpCall(db, toolName, args, "error", performance.now() - start);
        return {
          isError: true,
          content: [{ type: "text" as const, text: `Error in ${toolName}: ${msg}` }],
          ...(err instanceof HttpError ? {
            structuredContent: { status: err.status, ...(retryAfter ? { retryAfter: Number(retryAfter) } : {}) },
          } : {}),
        };
      }
    };
  }

  // --- 1. list_datasets ---
  server.tool(
    "list_datasets",
    "List all persisted DuckDB tables and materialized TypeScript query datasets with row counts and columns.",
    {},
    wrapTool("list_datasets", async () => {
      const { datasets } = await loadWorkspaceSnapshot(db);
      return { data: { datasets }, summary: `Listed ${datasets.length} datasets` };
    })
  );

  // --- 2. describe_dataset ---
  server.tool(
    "describe_dataset",
    "Describe a DuckDB table with column types, distinct counts, null counts, and numeric min/max/avg statistics.",
    { tableName: z.string().describe("DuckDB table name (e.g. sales_enriched)") },
    wrapTool("describe_dataset", async ({ tableName }) => {
      const safe = sanitizeIdentifier(tableName);
      const profile = await db.profileTable(safe);
      const cnt = await db.queryOne<{ cnt: number }>(`SELECT COUNT(*)::BIGINT AS cnt FROM ${quoteIdent(safe)}`);
      return {
        data: { tableName: safe, rowCount: Number(cnt?.cnt ?? 0), profile },
        summary: `Profiled ${safe} (${profile.length} cols)`,
      };
    })
  );

  // --- 3. preview_dataset ---
  server.tool(
    "preview_dataset",
    "Preview rows from a persisted DuckDB table with optional search, sorting, and row limit.",
    {
      tableName: z.string(),
      limit: z.number().int().min(1).max(200).optional(),
      search: z.string().optional(),
      sortBy: z.string().optional(),
      sortDir: z.enum(["asc", "desc"]).optional(),
    },
    wrapTool("preview_dataset", async ({ tableName, limit = 25, search, sortBy, sortDir = "asc" }) => {
      const safe = sanitizeIdentifier(tableName);
      const cols = await db.describeTable(safe);
      const qTable = quoteIdent(safe);
      const { whereSql, params } = datasetSearch(cols, search ?? "");
      const orderSql =
        sortBy && cols.some((c) => c.name === sortBy)
          ? `ORDER BY ${quoteIdent(sortBy)} ${sortDir === "desc" ? "DESC" : "ASC"}`
          : "";
      const rows = await db.query(`SELECT * FROM ${qTable} ${whereSql} ${orderSql} LIMIT ${limit}`, params);
      return { data: { tableName: safe, rowCount: rows.length, rows }, summary: `Previewed ${rows.length} rows of ${safe}` };
    })
  );

  // --- 4. run_sql ---
  server.tool(
    "run_sql",
    "Execute a read-only analytical DuckDB SQL query (SELECT, WITH, DESCRIBE, SHOW, SUMMARIZE).",
    {
      sql: z.string().describe("Read-only DuckDB SQL query"),
      limit: z.number().int().min(1).max(500).optional(),
    },
    wrapTool("run_sql", async ({ sql, limit = 100 }) => {
      const rows = await db.readOnlySql(sql, limit);
      return {
        data: { totalReturned: rows.length, rows: rows.slice(0, limit) },
        summary: `Executed SQL (${rows.length} rows)`,
      };
    })
  );

  // --- 5. import_dataset ---
  server.tool(
    "import_dataset",
    "Import CSV text or a JSON array of objects directly into a typed DuckDB table.",
    {
      name: z.string().describe("Target DuckDB table name"),
      displayName: z.string().optional(),
      format: z.enum(["csv", "json"]),
      content: z.union([z.string(), z.array(z.record(z.string(), z.unknown()))]),
    },
    wrapTool("import_dataset", async ({ name, displayName, format, content }) => {
      if (format === "csv") {
        if (typeof content !== "string") throw new Error("CSV format requires string content.");
        const res = await db.persistCsvToTable(name, content, { displayName, sourceType: "upload" });
        return { data: res, summary: `Imported CSV into ${res.tableName} (${res.rowCount} rows)` };
      }
      const rows = importRows(content);
      const res = await db.persistRowsToTable(name, rows, { displayName, sourceType: "upload" });
      return { data: res, summary: `Imported JSON into ${res.tableName} (${res.rowCount} rows)` };
    })
  );

  // --- 6. list_queries ---
  server.tool(
    "list_queries",
    "List all saved TypeScript queries with their code, target DuckDB table, and last execution stats.",
    {},
    wrapTool("list_queries", async () => {
      const { queries } = await loadWorkspaceSnapshot(db);
      return { data: { queries }, summary: `Listed ${queries.length} TS queries` };
    })
  );

  // --- 7. create_or_update_query ---
  server.tool(
    "create_or_update_query",
    "Create or update a saved TypeScript query module (export default async function query(ctx) { ... }).",
    {
      id: z.string().optional(),
      name: z.string(),
      description: z.string().optional(),
      targetTable: z.string(),
      code: z.string(),
      paramsJson: z.string().optional(),
    },
    wrapTool("create_or_update_query", async (input) => {
      const id = input.id || `qry_${crypto.randomUUID().slice(0, 8)}`;
      const safeTarget = sanitizeIdentifier(input.targetTable);
      const now = new Date().toISOString();
      await db.metadataExec(`
        INSERT OR REPLACE INTO _bi_queries (id, name, description, target_table, code, params_json, last_status, created_at, updated_at)
        VALUES (
          ${escapeSqlLiteral(id)},
          ${escapeSqlLiteral(input.name)},
          ${escapeSqlLiteral(input.description ?? "")},
          ${escapeSqlLiteral(safeTarget)},
          ${escapeSqlLiteral(input.code)},
          ${escapeSqlLiteral(input.paramsJson ?? "{}")},
          'idle',
          ${escapeSqlLiteral(now)},
          ${escapeSqlLiteral(now)}
        )
      `);
      return { data: { id, name: input.name, targetTable: safeTarget }, summary: `Saved TS query ${id} -> ${safeTarget}` };
    })
  );

  // --- 8. run_ts_query ---
  server.tool(
    "run_ts_query",
    "Execute a saved queryId OR ad-hoc TypeScript code in the Bun runtime and optionally persist its output table into DuckDB.",
    {
      queryId: z.string().optional().describe("Existing query ID to run"),
      code: z.string().optional().describe("TypeScript code exporting default async function query(ctx)"),
      targetTable: z.string().optional().describe("DuckDB table to materialize"),
      displayName: z.string().optional(),
      persist: z.boolean().optional().describe("Persist output to DuckDB (default true)"),
      params: z.record(z.string(), z.unknown()).optional(),
    },
    wrapTool("run_ts_query", async (input) => {
      let code = input.code;
      let targetTable = input.targetTable;
      let displayName = input.displayName;
      let params = input.params ?? {};

      if (input.queryId) {
        const q = await db.metadataOne<{ name: string; target_table: string; code: string; params_json: string }>(
          `SELECT name, target_table, code, params_json FROM _bi_queries WHERE id = ${escapeSqlLiteral(input.queryId)}`
        );
        if (!q) throw new Error(`Query not found: ${input.queryId}`);
        code = code ?? q.code;
        targetTable = targetTable ?? q.target_table;
        displayName = displayName ?? q.name;
        if (!input.params) {
          try {
            params = JSON.parse(q.params_json || "{}");
          } catch {
            params = {};
          }
        }
      }

      if (!code) throw new Error("Provide either queryId or TypeScript code.");
      const result = await queryEngine.execute({
        queryId: input.queryId,
        code,
        targetTable: targetTable || "agent_query_result",
        displayName,
        params,
        persist: input.persist ?? true,
      });

      if (result.status === "success" && input.persist !== false) {
        await automation.evaluateAllAlerts();
      }
      return {
        data: result,
        summary:
          result.status === "success"
            ? `Executed in Bun (${result.durationMs}ms, ${result.rowCount} rows -> ${result.targetTable})`
            : `Failed: ${result.error}`,
      };
    })
  );

  // --- 9. refresh_all_queries ---
  server.tool(
    "refresh_all_queries",
    "Re-run every saved TypeScript query in topological dependency order inside Bun and refresh DuckDB tables.",
    {},
    wrapTool("refresh_all_queries", async () => {
      const { queries } = await loadWorkspaceSnapshot(db);
      const ordered = sortQueriesTopologically(queries);
      const results = [];
      for (const q of ordered) {
        let params: Record<string, unknown> = {};
        try {
          params = JSON.parse(q.paramsJson || "{}");
        } catch {
          params = {};
        }
        results.push(
          await queryEngine.execute({
            queryId: q.id,
            code: q.code,
            targetTable: q.targetTable,
            displayName: q.name,
            params,
            persist: true,
          })
        );
      }
      const alerts = await automation.evaluateAllAlerts();
      return {
        data: { refreshed: results.length, order: ordered.map((q) => q.targetTable), results, alertsEvaluated: alerts.length },
        summary: `Refreshed ${results.length} TS queries topologically`,
      };
    })
  );

  // --- 10. get_lineage ---
  server.tool(
    "get_lineage",
    "Return the end-to-end Data Lineage DAG (raw sources -> Bun TS queries -> DuckDB tables -> measures -> reports).",
    {},
    wrapTool("get_lineage", async () => {
      const snap = await loadWorkspaceSnapshot(db);
      const graph = buildLineageGraph(snap);
      return {
        data: graph,
        summary: `Lineage graph: ${graph.nodes.length} nodes, ${graph.edges.length} edges`,
      };
    })
  );

  // --- 11. list_measures ---
  server.tool(
    "list_measures",
    "List all reusable TypeScript and DuckDB calculated measures in the semantic model.",
    {},
    wrapTool("list_measures", async () => {
      const { measures } = await loadWorkspaceSnapshot(db);
      return { data: { measures }, summary: `Listed ${measures.length} measures` };
    })
  );

  // --- 12. create_measure ---
  server.tool(
    "create_measure",
    "Create a reusable TypeScript or DuckDB calculated measure for use across reports.",
    {
      name: z.string(),
      tableName: z.string(),
      kind: z.enum(["ts", "duckdb"]).default("ts"),
      expression: z.string(),
      format: z.enum(["number", "currency", "percent", "compact", "integer"]).default("number"),
      description: z.string().optional(),
    },
    wrapTool("create_measure", async (input) => {
      validateMeasure(input.kind, input.expression);
      const id = `msr_${crypto.randomUUID().slice(0, 8)}`;
      const now = new Date().toISOString();
      const safeTable = sanitizeIdentifier(input.tableName);
      await db.metadataExec(`
        INSERT INTO _bi_measures (id, name, table_name, kind, expression, format, description, created_at)
        VALUES (
          ${escapeSqlLiteral(id)},
          ${escapeSqlLiteral(input.name)},
          ${escapeSqlLiteral(safeTable)},
          ${escapeSqlLiteral(input.kind)},
          ${escapeSqlLiteral(input.expression)},
          ${escapeSqlLiteral(input.format)},
          ${escapeSqlLiteral(input.description ?? "")},
          ${escapeSqlLiteral(now)}
        )
      `);
      return { data: { id, ...input, tableName: safeTable }, summary: `Created measure "${input.name}" on ${safeTable}` };
    })
  );

  // --- 13. create_relationship ---
  server.tool(
    "create_relationship",
    "Create a semantic relationship between two DuckDB tables to enable automatic cross-filtering.",
    {
      fromTable: z.string(),
      fromColumn: z.string(),
      toTable: z.string(),
      toColumn: z.string(),
      cardinality: z.enum(["many-to-one", "one-to-many", "one-to-one"]).default("many-to-one"),
    },
    wrapTool("create_relationship", async (input) => {
      const id = `rel_${crypto.randomUUID().slice(0, 8)}`;
      await db.metadataExec(`
        INSERT INTO _bi_relationships (id, from_table, from_column, to_table, to_column, cardinality, active)
        VALUES (
          ${escapeSqlLiteral(id)},
          ${escapeSqlLiteral(sanitizeIdentifier(input.fromTable))},
          ${escapeSqlLiteral(input.fromColumn)},
          ${escapeSqlLiteral(sanitizeIdentifier(input.toTable))},
          ${escapeSqlLiteral(input.toColumn)},
          ${escapeSqlLiteral(input.cardinality)},
          TRUE
        )
      `);
      return { data: { id, ...input }, summary: `Linked ${input.fromTable}.${input.fromColumn} -> ${input.toTable}.${input.toColumn}` };
    })
  );

  // --- 14. list_reports ---
  server.tool(
    "list_reports",
    "List all BI reports with their pages, slicers, and visual configurations.",
    {},
    wrapTool("list_reports", async () => {
      const { reports } = await loadWorkspaceSnapshot(db);
      return { data: { reports }, summary: `Listed ${reports.length} reports` };
    })
  );

  // --- 15. create_report ---
  server.tool(
    "create_report",
    "Create a new BI report (optionally with initial pages, slicers, and ECharts visuals).",
    {
      name: z.string(),
      description: z.string().optional(),
      pages: reportPages.optional(),
    },
    wrapTool("create_report", async (input) => {
      const now = new Date().toISOString();
      const id = `rpt_${crypto.randomUUID().slice(0, 8)}`;
      const report: Report = {
        id,
        name: input.name,
        description: input.description ?? "",
        createdAt: now,
        updatedAt: now,
        pages:
          input.pages && input.pages.length > 0
            ? (input.pages as Report["pages"])
            : [
                {
                  id: `pg_${crypto.randomUUID().slice(0, 8)}`,
                  reportId: id,
                  name: "Overview",
                  orderIndex: 0,
                  slicers: [],
                  visuals: [],
                },
              ],
      };
      const instanceId = crypto.randomUUID();
      await db.metadataExec(
        `INSERT INTO _bi_reports (id, name, description, definition_json, created_at, updated_at, instance_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [report.id, report.name, report.description, JSON.stringify(report), now, now, instanceId]
      );
      return { data: { report }, summary: `Created report "${report.name}" (${report.id})` };
    })
  );

  // --- 16. add_or_update_visual ---
  server.tool(
    "add_or_update_visual",
    "Add a new Apache ECharts visual or KPI card to a report page, or update an existing visual by visualId.",
    {
      reportId: z.string(),
      pageId: z.string().optional(),
      visualId: z.string().optional(),
      title: z.string(),
      subtitle: z.string().optional(),
      type: z.enum([
        "kpi",
        "line",
        "area",
        "column",
        "bar",
        "stacked_bar",
        "combo",
        "pie",
        "donut",
        "scatter",
        "treemap",
        "funnel",
        "gauge",
        "heatmap",
        "table",
      ]),
      tableName: z.string(),
      xField: z.string().optional(),
      yField: z.string(),
      agg: z.enum(["sum", "avg", "count", "count_distinct", "min", "max", "measure"]).default("sum"),
      legendField: z.string().optional(),
      numberFormat: z.enum(["number", "currency", "percent", "compact", "integer"]).default("number"),
      kpiTint: z.enum(["none", "mint", "butter", "sky", "blush"]).optional(),
      w: z.number().int().min(2).max(12).default(6),
      h: z.number().int().min(2).max(8).default(4),
    },
    wrapTool("add_or_update_visual", (input) => db.metadataTransaction(async (tx) => {
      const row = await tx.one<{ definition_json: string }>(
        "SELECT definition_json FROM _bi_reports WHERE id = ?",
        [input.reportId]
      );
      if (!row) throw new Error(`Report not found: ${input.reportId}`);
      const report = JSON.parse(row.definition_json) as Report;
      const targetPage =
        (input.pageId ? report.pages.find((p) => p.id === input.pageId) : report.pages[0]) ?? report.pages[0];
      if (!targetPage) throw new Error("Report has no pages.");

      const visId = input.visualId || `vis_${crypto.randomUUID().slice(0, 8)}`;
      const isScalar = input.type === "kpi" || input.type === "gauge";
      const visual: VisualConfig = {
        id: visId,
        pageId: targetPage.id,
        title: input.title,
        subtitle: input.subtitle,
        type: input.type,
        tableName: sanitizeIdentifier(input.tableName),
        x: 0,
        y: 99,
        w: input.w,
        h: input.h,
        xField: isScalar ? undefined : input.xField,
        yFields: [{ field: input.yField, agg: input.agg, format: input.numberFormat }],
        legendField: isScalar ? undefined : input.legendField,
        numberFormat: input.numberFormat,
        kpiTint: input.kpiTint,
        palette: "forest",
        showGrid: true,
        smooth: true,
      };

      const existingIdx = targetPage.visuals.findIndex((v) => v.id === visId);
      if (existingIdx >= 0) {
        targetPage.visuals[existingIdx] = visual;
      } else {
        targetPage.visuals.push(visual);
      }

      const now = new Date().toISOString();
      report.updatedAt = now;
      await tx.exec(
        "UPDATE _bi_reports SET definition_json = ?, updated_at = ? WHERE id = ?",
        [JSON.stringify(report), now, input.reportId]
      );

      return {
        data: { reportId: report.id, pageId: targetPage.id, visual },
        summary: `Upserted ${visual.type} visual "${visual.title}" on ${report.name}`,
      };
    }))
  );

  // --- 17. query_visual_data ---
  server.tool(
    "query_visual_data",
    "Run a visual aggregation or TypeScript measure query directly against DuckDB with optional filters.",
    {
      tableName: z.string(),
      type: z.enum(["kpi", "gauge", "line", "bar", "column", "donut", "table", "heatmap"]).default("bar"),
      xField: z.string().optional(),
      yField: z.string(),
      agg: z.enum(["sum", "avg", "count", "count_distinct", "min", "max", "measure"]).default("sum"),
      legendField: z.string().optional(),
      filters: z.array(activeFilter).max(32).optional(),
    },
    wrapTool("query_visual_data", async (input, signal) => {
      const res = await visualEngine.runVisualQuery(
        {
          id: "mcp_adhoc",
          pageId: "mcp",
          title: "MCP Query",
          type: input.type,
          tableName: sanitizeIdentifier(input.tableName),
          x: 0,
          y: 0,
          w: 6,
          h: 4,
          xField: input.xField,
          yFields: [{ field: input.yField, agg: input.agg }],
          legendField: input.legendField,
        },
        input.filters ?? [],
        principal.role?.rules,
        { signal }
      );
      return { data: res, summary: `Queried ${input.tableName} (${res.rows.length} groups in ${res.durationMs}ms)` };
    })
  );

  // --- 18. manage_alerts_and_schedules ---
  server.tool(
    "manage_alerts_and_schedules",
    "List schedules and data threshold alerts, or evaluate all threshold alerts immediately.",
    {
      action: z.enum(["list", "evaluate_alerts"]).default("list"),
    },
    wrapTool("manage_alerts_and_schedules", async ({ action }, signal) => {
      if (action === "evaluate_alerts") {
        const alerts = await automation.evaluateAllAlerts({ signal, reportLimits: true });
        return { data: { alerts }, summary: `Evaluated ${alerts.length} data alerts` };
      }
      const [schedules, alerts] = await Promise.all([automation.listSchedules(), automation.listAlerts()]);
      return {
        data: { schedules, alerts },
        summary: `Listed ${schedules.length} schedules and ${alerts.length} alerts`,
      };
    })
  );

  // --- 19. list_connectors ---
  server.tool(
    "list_connectors",
    "List all configured external data connectors (PostgreSQL, MySQL, S3/R2 Parquet, REST JSON, CSV).",
    {},
    wrapTool("list_connectors", async () => {
      const list = await connectors.listConnectors();
      return { data: { connectors: list }, summary: `Listed ${list.length} connectors` };
    })
  );

  // --- 20. sync_connector ---
  server.tool(
    "sync_connector",
    "Trigger an immediate sync for a configured external data connector into DuckDB.",
    { connectorId: z.string() },
    wrapTool("sync_connector", async ({ connectorId }) => {
      const res = await connectors.syncConnector(connectorId);
      return {
        data: res,
        summary: `Synced ${res.connector.name} -> ${res.connector.targetTable} (${res.rowCount} rows in ${res.durationMs}ms)`,
      };
    })
  );

  // --- 21. list_rls_roles_and_embeds ---
  server.tool(
    "list_rls_roles_and_embeds",
    "List all RBAC / Row-Level Security (RLS) roles and active signed embed links.",
    {},
    wrapTool("list_rls_roles_and_embeds", async () => {
      const [roles, embeds] = await Promise.all([security.listRoles(), security.listEmbeds()]);
      return {
        data: { roles, embeds },
        summary: `Listed ${roles.length} RLS roles and ${embeds.length} signed embeds`,
      };
    })
  );

  // --- 22. ask_data ---
  server.tool(
    "ask_data",
    "Answer a natural-language analytics question against DuckDB and return an executive takeaway + Apache ECharts visual config.",
    {
      question: z.string().trim().min(1).max(4000),
    },
    wrapTool("ask_data", async ({ question }, signal) => {
      const res = await askData.ask(question, { rlsRules: principal.role?.rules, signal });
      return {
        data: res,
        summary: `Ask Data (${res.mode}): ${res.visual.type} on ${res.visual.tableName}`,
      };
    })
  );

  if (!workspaceAdmin) return server;

  // === MCP RESOURCES ===
  server.registerResource(
    "workspace_overview",
    "fairbi://workspace/overview",
    {
      title: "Fair BI Workspace Overview",
      description: "Live summary of all DuckDB tables, TypeScript queries, semantic measures, and reports.",
      mimeType: "application/json",
    },
    async () => {
      const snap = await loadWorkspaceSnapshot(db);
      return {
        contents: [
          {
            uri: "fairbi://workspace/overview",
            mimeType: "application/json",
            text: JSON.stringify(
              {
                datasets: snap.datasets.map((d) => ({ name: d.name, rowCount: d.rowCount, columns: d.columns.length })),
                queries: snap.queries.map((q) => ({ id: q.id, name: q.name, targetTable: q.targetTable, lastStatus: q.lastStatus })),
                measures: snap.measures.map((m) => ({ id: m.id, name: m.name, tableName: m.tableName, kind: m.kind })),
                reports: snap.reports.map((r) => ({ id: r.id, name: r.name, pages: r.pages.map((p) => ({ id: p.id, name: p.name })) })),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerResource(
    "dataset_schema",
    new ResourceTemplate("fairbi://datasets/{tableName}/schema", { list: undefined }),
    {
      title: "DuckDB Dataset Schema & Profile",
      description: "Schema and live column profile for a specific DuckDB table.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const tableName = sanitizeIdentifier(String(variables.tableName ?? ""));
      const profile = await db.profileTable(tableName);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify({ tableName, profile }, null, 2),
          },
        ],
      };
    }
  );

  server.registerResource(
    "report_definition",
    new ResourceTemplate("fairbi://reports/{reportId}", { list: undefined }),
    {
      title: "BI Report Definition",
      description: "Complete JSON specification of a multi-page Fair BI report.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const id = String(variables.reportId ?? "");
      const row = await db.metadataOne<{ definition_json: string }>(
        `SELECT definition_json FROM _bi_reports WHERE id = ${escapeSqlLiteral(id)}`
      );
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: row?.definition_json ?? JSON.stringify({ error: "Report not found" }),
          },
        ],
      };
    }
  );

  // === MCP PROMPTS ===
  server.registerPrompt(
    "build_dashboard_from_dataset",
    {
      title: "Build a Complete Dashboard from a Dataset",
      description: "Step-by-step playbook for an AI agent to profile a dataset, write enriching TypeScript queries, create measures, and assemble an executive report.",
      argsSchema: {
        tableName: z.string().describe("DuckDB table name to analyze"),
        audience: z.string().optional().describe("Target audience (e.g. Executive, Growth, Ops)"),
      },
    },
    ({ tableName, audience }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Analyze DuckDB table "${tableName}" for a ${audience ?? "Executive"} audience in Fair BI:
1. Call describe_dataset("${tableName}") and preview_dataset("${tableName}") to understand grain, dimensions, and numeric metrics.
2. Author at least one enriching TypeScript query via create_or_update_query + run_ts_query to materialize clean summary tables in DuckDB.
3. Define 2 reusable TypeScript measures via create_measure (e.g., margin %, growth, or conversion rate).
4. Create a multi-visual report via create_report and add_or_update_visual combining KPI tiles, a trend line chart, category breakdown, and a detail table.`,
          },
        },
      ],
    })
  );

  server.registerPrompt(
    "investigate_metric_anomaly",
    {
      title: "Investigate a Metric Anomaly",
      description: "Playbook to slice a KPI across dimensions using DuckDB SQL and explain what drove a change.",
      argsSchema: {
        tableName: z.string(),
        metricColumn: z.string(),
        dimensionColumn: z.string().optional(),
      },
    },
    ({ tableName, metricColumn, dimensionColumn }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Investigate anomalies in "${metricColumn}" on table "${tableName}"${dimensionColumn ? ` broken down by "${dimensionColumn}"` : ""}.
Use describe_dataset and run_sql to compare time periods and segment contributions, identify the top positive and negative drivers, and propose a threshold alert via Fair BI.`,
          },
        },
      ],
    })
  );

  return server;
}

export async function handleMcpHttpRequest(req: Request, deps: FairBIMcpDeps, principal: Principal): Promise<Response> {
  const parsedBody = req.method === "POST" ? await requestJson(req, false, 256 * 1024) : undefined;
  const server = createFairBIMcpServer(deps, principal, req.signal);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless mode: every agent & container client works seamlessly
    enableJsonResponse: true,
  });

  await server.connect(transport);
  try {
    return await transport.handleRequest(req, { parsedBody });
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
}
