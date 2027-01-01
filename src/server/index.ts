import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { FairBIDatabase, escapeSqlLiteral, quoteIdent, sanitizeIdentifier } from "./db/duckdb";
import { BunQueryEngine } from "./engine/bunQueryEngine";
import { VisualQueryEngine } from "./engine/visualQueryEngine";
import { AutomationEngine } from "./engine/automation";
import { ConnectorEngine } from "./engine/connectors";
import { SecurityEngine } from "./engine/security";
import { AskDataEngine, AI_PROVIDER_PRESETS } from "./engine/askDataEngine";
import { buildLineageGraph, sortQueriesTopologically } from "./engine/lineage";
import { handleMcpHttpRequest, listMcpAuditLogs, MCP_TOOL_CATALOG } from "./mcp/mcpServer";
import { seedDemoWorkspaceIfEmpty } from "./seed";
import type {
  ActiveFilter,
  AiProviderKind,
  AlertOperator,
  Bookmark,
  ConnectorType,
  DataAlert,
  DatasetTable,
  Measure,
  QueryRunLog,
  QuerySchedule,
  Relationship,
  Report,
  RlsRule,
  TsQuery,
  VisualConfig,
} from "@shared/types";

export async function createFairBIServer(options?: {
  dbPath?: string;
  port?: number;
  hostname?: string;
  seed?: boolean;
  startScheduler?: boolean;
}) {
  const db = new FairBIDatabase(options?.dbPath);
  await db.init();
  const queryEngine = new BunQueryEngine(db);
  const visualEngine = new VisualQueryEngine(db);
  const automation = new AutomationEngine(db, queryEngine, visualEngine);
  const connectors = new ConnectorEngine(db);
  const security = new SecurityEngine(db);
  const askData = new AskDataEngine(db, visualEngine);

  if (options?.seed !== false) {
    await seedDemoWorkspaceIfEmpty(db, queryEngine);
    await automation.evaluateAllAlerts();
  }

  if (options?.startScheduler !== false) {
    automation.start(30_000);
  }

  const webDistDir = path.resolve(process.cwd(), "dist", "web");

  function json(data: unknown, status = 200): Response {
    return Response.json(data, {
      status,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
        "access-control-allow-headers": "content-type,authorization,mcp-session-id,accept",
      },
    });
  }

  async function handleApi(req: Request, url: URL): Promise<Response> {
    if (req.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
          "access-control-allow-headers": "content-type,authorization,mcp-session-id,accept",
        },
      });
    }

    const pathname = url.pathname;

    try {
      // --- Health ---
      if (pathname === "/api/health" && req.method === "GET") {
        const tables = await db.listUserTables();
        return json({
          status: "ok",
          runtime: `Bun ${Bun.version}`,
          engine: "DuckDB + TypeScript (Bun)",
          mcpEndpoint: "/mcp",
          mcpTools: MCP_TOOL_CATALOG.length,
          dbPath: db.getDbPath(),
          tableCount: tables.length,
          timestamp: new Date().toISOString(),
        });
      }

      // --- MCP Hub Info & Browser Tool Tester ---
      if (pathname === "/api/mcp/info" && req.method === "GET") {
        const logs = await listMcpAuditLogs(db, 40);
        return json({
          endpoint: `${url.origin}/mcp`,
          transport: "Streamable HTTP (Web Standards) + stdio CLI",
          authRequired: Boolean(process.env.FAIR_BI_MCP_TOKEN),
          tools: MCP_TOOL_CATALOG,
          resources: [
            { uri: "fairbi://workspace/overview", description: "Workspace tables, queries, measures, and reports overview" },
            { uri: "fairbi://datasets/{tableName}/schema", description: "DuckDB schema and column statistics for any table" },
            { uri: "fairbi://reports/{reportId}", description: "Complete JSON specification of any multi-page report" },
          ],
          prompts: [
            { name: "build_dashboard_from_dataset", description: "End-to-end playbook to profile data, author TS queries, and build a report" },
            { name: "investigate_metric_anomaly", description: "Root-cause dimension slicing playbook for metric anomalies" },
          ],
          logs,
        });
      }

      if (pathname === "/api/mcp/test-tool" && req.method === "POST") {
        const body = (await req.json()) as { toolName: string; args?: Record<string, unknown> };
        const rpcReq = new Request(`${url.origin}/mcp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...(process.env.FAIR_BI_MCP_TOKEN ? { authorization: `Bearer ${process.env.FAIR_BI_MCP_TOKEN}` } : {}),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: Date.now(),
            method: "tools/call",
            params: {
              name: body.toolName,
              arguments: body.args ?? {},
            },
          }),
        });
        const mcpRes = await handleMcpHttpRequest(rpcReq, {
          db,
          queryEngine,
          visualEngine,
          automation,
          connectors,
          security,
          askData,
        });
        const text = await mcpRes.text();
        try {
          return json({ ok: mcpRes.ok, response: JSON.parse(text) });
        } catch {
          return json({ ok: mcpRes.ok, response: text });
        }
      }

      // --- Ad-hoc Read-Only SQL Scratchpad ---
      if (pathname === "/api/sql" && req.method === "POST") {
        const body = (await req.json()) as { sql: string; limit?: number };
        const sql = (body.sql ?? "").trim();
        if (!/^(SELECT|WITH|DESCRIBE|SHOW|SUMMARIZE)\b/i.test(sql)) {
          return json({ error: "SQL scratchpad only permits read-only SELECT / WITH / DESCRIBE / SHOW / SUMMARIZE." }, 400);
        }
        const start = performance.now();
        const rows = await db.query(sql);
        const durationMs = Math.round((performance.now() - start) * 10) / 10;
        const limit = Math.min(500, Math.max(1, body.limit ?? 200));
        return json({
          columns: Object.keys(rows[0] ?? {}),
          rows: rows.slice(0, limit),
          totalRows: rows.length,
          durationMs,
        });
      }

      // --- Data Lineage Graph ---
      if (pathname === "/api/lineage" && req.method === "GET") {
        const [dsRows, qRows, mRows, rRows] = await Promise.all([
          db.query<{
            name: string;
            display_name: string;
            source_type: "query" | "upload" | "seed";
            query_id: string | null;
            row_count: number;
            columns_json: string;
            updated_at: string;
          }>(`SELECT * FROM _bi_datasets ORDER BY name ASC`),
          db.query<{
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
          }>(`SELECT * FROM _bi_queries ORDER BY created_at ASC`),
          db.query<{
            id: string;
            name: string;
            table_name: string;
            kind: "ts" | "duckdb";
            expression: string;
            format: Measure["format"];
            description: string;
            created_at: string;
          }>(`SELECT * FROM _bi_measures ORDER BY created_at ASC`),
          db.query<{ definition_json: string }>(`SELECT definition_json FROM _bi_reports ORDER BY updated_at DESC`),
        ]);

        const lineage = buildLineageGraph({
          datasets: dsRows.map((r) => ({
            name: r.name,
            displayName: r.display_name,
            sourceType: r.source_type,
            queryId: r.query_id,
            rowCount: Number(r.row_count),
            columns: JSON.parse(r.columns_json || "[]"),
            updatedAt: r.updated_at,
          })),
          queries: qRows.map((r) => ({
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
          })),
          measures: mRows.map((r) => ({
            id: r.id,
            name: r.name,
            tableName: r.table_name,
            kind: r.kind,
            expression: r.expression,
            format: r.format,
            description: r.description ?? "",
            createdAt: r.created_at,
          })),
          reports: rRows.map((r) => JSON.parse(r.definition_json) as Report),
        });
        return json({ lineage });
      }

      // --- Datasets ---
      if (pathname === "/api/datasets" && req.method === "GET") {
        const rows = await db.query<{
          name: string;
          display_name: string;
          source_type: "query" | "upload" | "seed";
          query_id: string | null;
          row_count: number;
          columns_json: string;
          updated_at: string;
        }>(`SELECT * FROM _bi_datasets ORDER BY updated_at DESC, name ASC`);

        const datasets: DatasetTable[] = rows.map((r) => ({
          name: r.name,
          displayName: r.display_name,
          sourceType: r.source_type,
          queryId: r.query_id,
          rowCount: Number(r.row_count),
          columns: JSON.parse(r.columns_json || "[]"),
          updatedAt: r.updated_at,
        }));
        return json({ datasets });
      }

      if (pathname === "/api/datasets/import" && req.method === "POST") {
        const body = (await req.json()) as {
          name: string;
          displayName?: string;
          format: "csv" | "json";
          content: string | Record<string, unknown>[];
        };
        if (!body.name) return json({ error: "Table name is required" }, 400);

        if (body.format === "csv") {
          if (typeof body.content !== "string") return json({ error: "CSV content must be a string" }, 400);
          const result = await db.persistCsvToTable(body.name, body.content, {
            displayName: body.displayName,
            sourceType: "upload",
          });
          return json({ ok: true, ...result }, 201);
        }

        const rows =
          typeof body.content === "string"
            ? (JSON.parse(body.content) as Record<string, unknown>[])
            : body.content;
        if (!Array.isArray(rows)) return json({ error: "JSON content must be an array of objects" }, 400);
        const result = await db.persistRowsToTable(body.name, rows, {
          displayName: body.displayName,
          sourceType: "upload",
        });
        return json({ ok: true, ...result }, 201);
      }

      const datasetRowsMatch = pathname.match(/^\/api\/datasets\/([a-zA-Z0-9_]+)\/rows$/);
      if (datasetRowsMatch && req.method === "GET") {
        const tableName = sanitizeIdentifier(datasetRowsMatch[1]);
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") ?? 100)));
        const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0));
        const search = (url.searchParams.get("search") ?? "").trim();
        const sortBy = url.searchParams.get("sortBy") ?? "";
        const sortDir = url.searchParams.get("sortDir") === "desc" ? "DESC" : "ASC";

        const cols = await db.describeTable(tableName);
        const qTable = quoteIdent(tableName);
        let whereSql = "";
        if (search && cols.length > 0) {
          const escaped = search.replace(/'/g, "''").toLowerCase();
          const likes = cols.map((c) => `LOWER(CAST(${quoteIdent(c.name)} AS VARCHAR)) LIKE '%${escaped}%'`);
          whereSql = `WHERE (${likes.join(" OR ")})`;
        }

        const orderSql =
          sortBy && cols.some((c) => c.name === sortBy) ? `ORDER BY ${quoteIdent(sortBy)} ${sortDir}` : "";

        const rows = await db.query(`SELECT * FROM ${qTable} ${whereSql} ${orderSql} LIMIT ${limit} OFFSET ${offset}`);
        const cntRow = await db.queryOne<{ cnt: number }>(`SELECT COUNT(*)::BIGINT AS cnt FROM ${qTable} ${whereSql}`);
        return json({
          tableName,
          columns: cols,
          rows,
          totalRows: Number(cntRow?.cnt ?? 0),
          limit,
          offset,
        });
      }

      const datasetProfileMatch = pathname.match(/^\/api\/datasets\/([a-zA-Z0-9_]+)\/profile$/);
      if (datasetProfileMatch && req.method === "GET") {
        const tableName = sanitizeIdentifier(datasetProfileMatch[1]);
        const profile = await db.profileTable(tableName);
        return json({ tableName, profile });
      }

      const datasetExportMatch = pathname.match(/^\/api\/datasets\/([a-zA-Z0-9_]+)\/export$/);
      if (datasetExportMatch && req.method === "GET") {
        const tableName = sanitizeIdentifier(datasetExportMatch[1]);
        const format = url.searchParams.get("format") ?? "csv";
        const rows = await db.query(`SELECT * FROM ${quoteIdent(tableName)}`);
        if (format === "json") {
          return new Response(JSON.stringify(rows, null, 2), {
            headers: {
              "content-type": "application/json",
              "content-disposition": `attachment; filename="${tableName}.json"`,
            },
          });
        }
        const headers = rows.length > 0 ? Object.keys(rows[0]) : [];
        const csvLines = [
          headers.join(","),
          ...rows.map((r) =>
            headers
              .map((h) => {
                const v = r[h];
                if (v == null) return "";
                const s = String(v);
                return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
              })
              .join(",")
          ),
        ];
        return new Response(csvLines.join("\n"), {
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": `attachment; filename="${tableName}.csv"`,
          },
        });
      }

      const datasetDelMatch = pathname.match(/^\/api\/datasets\/([a-zA-Z0-9_]+)$/);
      if (datasetDelMatch && req.method === "DELETE") {
        const tableName = sanitizeIdentifier(datasetDelMatch[1]);
        await db.dropDataset(tableName);
        return json({ ok: true });
      }

      // --- TypeScript Queries ---
      if (pathname === "/api/queries" && req.method === "GET") {
        const rows = await db.query<{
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

        const queries: TsQuery[] = rows.map((r) => ({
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
        return json({ queries });
      }

      if (pathname === "/api/queries" && req.method === "POST") {
        const body = (await req.json()) as Partial<TsQuery>;
        const id = body.id || `qry_${crypto.randomUUID().slice(0, 8)}`;
        const name = (body.name || "Untitled TypeScript Query").trim();
        const targetTable = sanitizeIdentifier(body.targetTable || name);
        const now = new Date().toISOString();
        const defaultCode = `import type { QueryContext } from "fair-bi/query";

export default async function query(ctx: QueryContext) {
  const rows = await ctx.table("sales_enriched");
  return rows.slice(0, 50);
}
`;
        const code = body.code ?? defaultCode;
        await db.exec(`
          INSERT INTO _bi_queries (id, name, description, target_table, code, params_json, last_status, created_at, updated_at)
          VALUES (
            ${escapeSqlLiteral(id)},
            ${escapeSqlLiteral(name)},
            ${escapeSqlLiteral(body.description ?? "")},
            ${escapeSqlLiteral(targetTable)},
            ${escapeSqlLiteral(code)},
            ${escapeSqlLiteral(body.paramsJson ?? "{}")},
            'idle',
            ${escapeSqlLiteral(now)},
            ${escapeSqlLiteral(now)}
          )
        `);
        return json(
          {
            query: {
              id,
              name,
              description: body.description ?? "",
              targetTable,
              code,
              paramsJson: body.paramsJson ?? "{}",
              lastRunAt: null,
              lastDurationMs: null,
              lastRowCount: null,
              lastStatus: "idle",
              lastError: null,
              createdAt: now,
              updatedAt: now,
            } satisfies TsQuery,
          },
          201
        );
      }

      if (pathname === "/api/queries/run-adhoc" && req.method === "POST") {
        const body = (await req.json()) as {
          code: string;
          targetTable: string;
          queryId?: string;
          displayName?: string;
          params?: Record<string, unknown>;
          persist?: boolean;
        };
        const result = await queryEngine.execute({
          code: body.code,
          targetTable: body.targetTable || "adhoc_result",
          queryId: body.queryId,
          displayName: body.displayName,
          params: body.params,
          persist: body.persist ?? true,
        });
        return json({ result }, result.status === "success" ? 200 : 422);
      }

      if (pathname === "/api/queries/refresh-all" && req.method === "POST") {
        const rows = await db.query<{
          id: string;
          name: string;
          target_table: string;
          code: string;
          params_json: string;
        }>(`SELECT id, name, target_table, code, params_json FROM _bi_queries ORDER BY created_at ASC`);

        const ordered = sortQueriesTopologically(
          rows.map((r) => ({
            id: r.id,
            name: r.name,
            targetTable: r.target_table,
            code: r.code,
            paramsJson: r.params_json,
          }))
        );

        const results = [];
        for (const q of ordered) {
          let params: Record<string, unknown> = {};
          try {
            params = JSON.parse(q.paramsJson || "{}");
          } catch {
            params = {};
          }
          const res = await queryEngine.execute({
            queryId: q.id,
            code: q.code,
            targetTable: q.targetTable,
            displayName: q.name,
            params,
            persist: true,
          });
          results.push(res);
        }
        await automation.evaluateAllAlerts();
        return json({ refreshed: results.length, executionOrder: ordered.map((q) => q.targetTable), results });
      }

      const queryRunMatch = pathname.match(/^\/api\/queries\/([a-zA-Z0-9_-]+)\/run$/);
      if (queryRunMatch && req.method === "POST") {
        const id = queryRunMatch[1];
        const body = (await req.json().catch(() => ({}))) as {
          code?: string;
          targetTable?: string;
          name?: string;
          paramsJson?: string;
          persist?: boolean;
        };
        const existing = await db.queryOne<{
          id: string;
          name: string;
          target_table: string;
          code: string;
          params_json: string;
        }>(`SELECT * FROM _bi_queries WHERE id = ${escapeSqlLiteral(id)}`);
        if (!existing) return json({ error: "Query not found" }, 404);

        const code = body.code ?? existing.code;
        const targetTable = sanitizeIdentifier(body.targetTable ?? existing.target_table);
        const name = body.name ?? existing.name;
        const paramsJson = body.paramsJson ?? existing.params_json ?? "{}";
        const now = new Date().toISOString();

        await db.exec(`
          UPDATE _bi_queries
          SET name = ${escapeSqlLiteral(name)},
              target_table = ${escapeSqlLiteral(targetTable)},
              code = ${escapeSqlLiteral(code)},
              params_json = ${escapeSqlLiteral(paramsJson)},
              updated_at = ${escapeSqlLiteral(now)}
          WHERE id = ${escapeSqlLiteral(id)}
        `);

        let params: Record<string, unknown> = {};
        try {
          params = JSON.parse(paramsJson);
        } catch {
          params = {};
        }

        const result = await queryEngine.execute({
          queryId: id,
          code,
          targetTable,
          displayName: name,
          params,
          persist: body.persist ?? true,
        });
        if (result.status === "success" && body.persist !== false) {
          await automation.evaluateAllAlerts();
        }
        return json({ result }, result.status === "success" ? 200 : 422);
      }

      const queryRunsHistoryMatch = pathname.match(/^\/api\/queries\/([a-zA-Z0-9_-]+)\/runs$/);
      if (queryRunsHistoryMatch && req.method === "GET") {
        const id = queryRunsHistoryMatch[1];
        const rows = await db.query<{
          id: string;
          query_id: string;
          target_table: string;
          status: "success" | "error";
          duration_ms: number;
          row_count: number;
          logs_json: string;
          error: string | null;
          executed_at: string;
        }>(
          `SELECT * FROM _bi_query_runs WHERE query_id = ${escapeSqlLiteral(id)} ORDER BY executed_at DESC LIMIT 20`
        );
        const runs: QueryRunLog[] = rows.map((r) => ({
          id: r.id,
          queryId: r.query_id,
          targetTable: r.target_table,
          status: r.status,
          durationMs: Number(r.duration_ms),
          rowCount: Number(r.row_count),
          logs: JSON.parse(r.logs_json || "[]"),
          error: r.error,
          executedAt: r.executed_at,
        }));
        return json({ runs });
      }

      const queryIdMatch = pathname.match(/^\/api\/queries\/([a-zA-Z0-9_-]+)$/);
      if (queryIdMatch && req.method === "PUT") {
        const id = queryIdMatch[1];
        const body = (await req.json()) as Partial<TsQuery>;
        const now = new Date().toISOString();
        const targetTable = body.targetTable ? sanitizeIdentifier(body.targetTable) : undefined;

        const updates: string[] = [`updated_at = ${escapeSqlLiteral(now)}`];
        if (body.name !== undefined) updates.push(`name = ${escapeSqlLiteral(body.name)}`);
        if (body.description !== undefined) updates.push(`description = ${escapeSqlLiteral(body.description)}`);
        if (targetTable !== undefined) updates.push(`target_table = ${escapeSqlLiteral(targetTable)}`);
        if (body.code !== undefined) updates.push(`code = ${escapeSqlLiteral(body.code)}`);
        if (body.paramsJson !== undefined) updates.push(`params_json = ${escapeSqlLiteral(body.paramsJson)}`);

        await db.exec(`UPDATE _bi_queries SET ${updates.join(", ")} WHERE id = ${escapeSqlLiteral(id)}`);
        return json({ ok: true });
      }

      if (queryIdMatch && req.method === "DELETE") {
        const id = queryIdMatch[1];
        await db.exec(`DELETE FROM _bi_queries WHERE id = ${escapeSqlLiteral(id)}`);
        await db.exec(`DELETE FROM _bi_query_runs WHERE query_id = ${escapeSqlLiteral(id)}`);
        return json({ ok: true });
      }

      // --- Semantic Relationships ---
      if (pathname === "/api/relationships" && req.method === "GET") {
        const rows = await db.query<{
          id: string;
          from_table: string;
          from_column: string;
          to_table: string;
          to_column: string;
          cardinality: Relationship["cardinality"];
          active: boolean;
        }>(`SELECT * FROM _bi_relationships`);
        const relationships: Relationship[] = rows.map((r) => ({
          id: r.id,
          fromTable: r.from_table,
          fromColumn: r.from_column,
          toTable: r.to_table,
          toColumn: r.to_column,
          cardinality: r.cardinality,
          active: Boolean(r.active),
        }));
        return json({ relationships });
      }

      if (pathname === "/api/relationships" && req.method === "POST") {
        const body = (await req.json()) as Omit<Relationship, "id">;
        const id = `rel_${crypto.randomUUID().slice(0, 8)}`;
        await db.exec(`
          INSERT INTO _bi_relationships (id, from_table, from_column, to_table, to_column, cardinality, active)
          VALUES (
            ${escapeSqlLiteral(id)},
            ${escapeSqlLiteral(sanitizeIdentifier(body.fromTable))},
            ${escapeSqlLiteral(body.fromColumn)},
            ${escapeSqlLiteral(sanitizeIdentifier(body.toTable))},
            ${escapeSqlLiteral(body.toColumn)},
            ${escapeSqlLiteral(body.cardinality || "many-to-one")},
            ${body.active !== false ? "TRUE" : "FALSE"}
          )
        `);
        return json({ relationship: { id, ...body, active: body.active !== false } }, 201);
      }

      const relDelMatch = pathname.match(/^\/api\/relationships\/([a-zA-Z0-9_-]+)$/);
      if (relDelMatch && req.method === "DELETE") {
        await db.exec(`DELETE FROM _bi_relationships WHERE id = ${escapeSqlLiteral(relDelMatch[1])}`);
        return json({ ok: true });
      }

      // --- Semantic Measures ---
      if (pathname === "/api/measures" && req.method === "GET") {
        const rows = await db.query<{
          id: string;
          name: string;
          table_name: string;
          kind: "ts" | "duckdb";
          expression: string;
          format: Measure["format"];
          description: string;
          created_at: string;
        }>(`SELECT * FROM _bi_measures ORDER BY created_at ASC`);
        const measures: Measure[] = rows.map((r) => ({
          id: r.id,
          name: r.name,
          tableName: r.table_name,
          kind: r.kind,
          expression: r.expression,
          format: r.format,
          description: r.description ?? "",
          createdAt: r.created_at,
        }));
        return json({ measures });
      }

      if (pathname === "/api/measures" && req.method === "POST") {
        const body = (await req.json()) as Partial<Measure>;
        if (!body.name || !body.tableName || !body.expression) {
          return json({ error: "name, tableName, and expression are required" }, 400);
        }
        const id = `msr_${crypto.randomUUID().slice(0, 8)}`;
        const now = new Date().toISOString();
        await db.exec(`
          INSERT INTO _bi_measures (id, name, table_name, kind, expression, format, description, created_at)
          VALUES (
            ${escapeSqlLiteral(id)},
            ${escapeSqlLiteral(body.name)},
            ${escapeSqlLiteral(sanitizeIdentifier(body.tableName))},
            ${escapeSqlLiteral(body.kind ?? "ts")},
            ${escapeSqlLiteral(body.expression)},
            ${escapeSqlLiteral(body.format ?? "number")},
            ${escapeSqlLiteral(body.description ?? "")},
            ${escapeSqlLiteral(now)}
          )
        `);
        return json(
          {
            measure: {
              id,
              name: body.name,
              tableName: sanitizeIdentifier(body.tableName),
              kind: body.kind ?? "ts",
              expression: body.expression,
              format: body.format ?? "number",
              description: body.description ?? "",
              createdAt: now,
            } satisfies Measure,
          },
          201
        );
      }

      const msrDelMatch = pathname.match(/^\/api\/measures\/([a-zA-Z0-9_-]+)$/);
      if (msrDelMatch && req.method === "DELETE") {
        await db.exec(`DELETE FROM _bi_measures WHERE id = ${escapeSqlLiteral(msrDelMatch[1])}`);
        return json({ ok: true });
      }

      // --- Bookmarks ---
      if (pathname === "/api/bookmarks" && req.method === "GET") {
        const reportId = url.searchParams.get("reportId");
        const whereSql = reportId ? `WHERE report_id = ${escapeSqlLiteral(reportId)}` : "";
        const rows = await db.query<{
          id: string;
          report_id: string;
          page_id: string;
          name: string;
          filters_json: string;
          created_at: string;
        }>(`SELECT * FROM _bi_bookmarks ${whereSql} ORDER BY created_at DESC`);
        const bookmarks: Bookmark[] = rows.map((r) => ({
          id: r.id,
          reportId: r.report_id,
          pageId: r.page_id,
          name: r.name,
          filters: JSON.parse(r.filters_json || "[]"),
          createdAt: r.created_at,
        }));
        return json({ bookmarks });
      }

      if (pathname === "/api/bookmarks" && req.method === "POST") {
        const body = (await req.json()) as Omit<Bookmark, "id" | "createdAt">;
        const id = `bmk_${crypto.randomUUID().slice(0, 8)}`;
        const now = new Date().toISOString();
        await db.exec(`
          INSERT INTO _bi_bookmarks (id, report_id, page_id, name, filters_json, created_at)
          VALUES (
            ${escapeSqlLiteral(id)},
            ${escapeSqlLiteral(body.reportId)},
            ${escapeSqlLiteral(body.pageId)},
            ${escapeSqlLiteral(body.name)},
            ${escapeSqlLiteral(JSON.stringify(body.filters ?? []))},
            ${escapeSqlLiteral(now)}
          )
        `);
        return json({ bookmark: { id, ...body, createdAt: now } satisfies Bookmark }, 201);
      }

      const bmkDelMatch = pathname.match(/^\/api\/bookmarks\/([a-zA-Z0-9_-]+)$/);
      if (bmkDelMatch && req.method === "DELETE") {
        await db.exec(`DELETE FROM _bi_bookmarks WHERE id = ${escapeSqlLiteral(bmkDelMatch[1])}`);
        return json({ ok: true });
      }

      // --- Schedules ---
      if (pathname === "/api/schedules" && req.method === "GET") {
        const schedules = await automation.listSchedules();
        return json({ schedules });
      }

      if (pathname === "/api/schedules" && req.method === "POST") {
        const body = (await req.json()) as { queryId: string; name: string; intervalMinutes: number; enabled?: boolean };
        const id = `sch_${crypto.randomUUID().slice(0, 8)}`;
        const now = new Date().toISOString();
        const interval = Math.max(1, Number(body.intervalMinutes || 60));
        const nextRun = new Date(Date.now() + interval * 60_000).toISOString();
        await db.exec(`
          INSERT INTO _bi_schedules (id, query_id, name, interval_minutes, enabled, next_run_at, last_status, created_at)
          VALUES (
            ${escapeSqlLiteral(id)},
            ${escapeSqlLiteral(body.queryId)},
            ${escapeSqlLiteral(body.name || "Scheduled Refresh")},
            ${interval},
            ${body.enabled !== false ? "TRUE" : "FALSE"},
            ${escapeSqlLiteral(nextRun)},
            'idle',
            ${escapeSqlLiteral(now)}
          )
        `);
        const schedule: QuerySchedule = {
          id,
          queryId: body.queryId,
          name: body.name || "Scheduled Refresh",
          intervalMinutes: interval,
          enabled: body.enabled !== false,
          lastRunAt: null,
          nextRunAt: nextRun,
          lastStatus: "idle",
          createdAt: now,
        };
        return json({ schedule }, 201);
      }

      const schMatch = pathname.match(/^\/api\/schedules\/([a-zA-Z0-9_-]+)$/);
      if (schMatch && req.method === "PATCH") {
        const body = (await req.json()) as { enabled?: boolean; intervalMinutes?: number };
        const sets: string[] = [];
        if (body.enabled !== undefined) sets.push(`enabled = ${body.enabled ? "TRUE" : "FALSE"}`);
        if (body.intervalMinutes !== undefined) sets.push(`interval_minutes = ${Math.max(1, Number(body.intervalMinutes))}`);
        if (sets.length > 0) {
          await db.exec(`UPDATE _bi_schedules SET ${sets.join(", ")} WHERE id = ${escapeSqlLiteral(schMatch[1])}`);
        }
        return json({ ok: true });
      }

      if (schMatch && req.method === "DELETE") {
        await db.exec(`DELETE FROM _bi_schedules WHERE id = ${escapeSqlLiteral(schMatch[1])}`);
        return json({ ok: true });
      }

      // --- Data Threshold Alerts ---
      if (pathname === "/api/alerts" && req.method === "GET") {
        const alerts = await automation.listAlerts();
        return json({ alerts });
      }

      if (pathname === "/api/alerts" && req.method === "POST") {
        const body = (await req.json()) as {
          name: string;
          tableName: string;
          field: string;
          agg: DataAlert["agg"];
          operator: AlertOperator;
          threshold: number;
          webhookUrl?: string;
        };
        const id = `alt_${crypto.randomUUID().slice(0, 8)}`;
        const now = new Date().toISOString();
        const safeTable = sanitizeIdentifier(body.tableName);
        await db.exec(`
          INSERT INTO _bi_alerts (id, name, table_name, field, agg, operator, threshold, webhook_url, enabled, last_status, created_at)
          VALUES (
            ${escapeSqlLiteral(id)},
            ${escapeSqlLiteral(body.name)},
            ${escapeSqlLiteral(safeTable)},
            ${escapeSqlLiteral(body.field)},
            ${escapeSqlLiteral(body.agg || "sum")},
            ${escapeSqlLiteral(body.operator || "lt")},
            ${Number(body.threshold)},
            ${escapeSqlLiteral(body.webhookUrl ?? "")},
            TRUE,
            'idle',
            ${escapeSqlLiteral(now)}
          )
        `);
        const evaluated = await automation.evaluateAlert({
          id,
          name: body.name,
          tableName: safeTable,
          field: body.field,
          agg: body.agg || "sum",
          operator: body.operator || "lt",
          threshold: Number(body.threshold),
          webhookUrl: body.webhookUrl ?? "",
          enabled: true,
          lastValue: null,
          lastStatus: "idle",
          lastCheckedAt: null,
          lastTriggeredAt: null,
          createdAt: now,
        });
        return json({ alert: evaluated }, 201);
      }

      if (pathname === "/api/alerts/evaluate" && req.method === "POST") {
        const alerts = await automation.evaluateAllAlerts();
        return json({ alerts });
      }

      const altDelMatch = pathname.match(/^\/api\/alerts\/([a-zA-Z0-9_-]+)$/);
      if (altDelMatch && req.method === "DELETE") {
        await db.exec(`DELETE FROM _bi_alerts WHERE id = ${escapeSqlLiteral(altDelMatch[1])}`);
        return json({ ok: true });
      }

      // --- Reports ---
      if (pathname === "/api/reports" && req.method === "GET") {
        const rows = await db.query<{ definition_json: string }>(
          `SELECT definition_json FROM _bi_reports ORDER BY created_at ASC`
        );
        const reports: Report[] = rows.map((r) => JSON.parse(r.definition_json));
        return json({ reports });
      }

      if (pathname === "/api/reports" && req.method === "POST") {
        const body = (await req.json()) as Partial<Report>;
        const now = new Date().toISOString();
        const id = body.id || `rpt_${crypto.randomUUID().slice(0, 8)}`;
        const report: Report = {
          id,
          name: body.name || "Untitled Report",
          description: body.description ?? "",
          createdAt: now,
          updatedAt: now,
          pages: body.pages ?? [
            {
              id: `pg_${crypto.randomUUID().slice(0, 8)}`,
              reportId: id,
              name: "Page 1",
              orderIndex: 0,
              slicers: [],
              visuals: [],
            },
          ],
        };
        await db.exec(`
          INSERT OR REPLACE INTO _bi_reports (id, name, description, definition_json, created_at, updated_at)
          VALUES (
            ${escapeSqlLiteral(report.id)},
            ${escapeSqlLiteral(report.name)},
            ${escapeSqlLiteral(report.description)},
            ${escapeSqlLiteral(JSON.stringify(report))},
            ${escapeSqlLiteral(now)},
            ${escapeSqlLiteral(now)}
          )
        `);
        return json({ report }, 201);
      }

      const reportIdMatch = pathname.match(/^\/api\/reports\/([a-zA-Z0-9_-]+)$/);
      if (reportIdMatch && req.method === "PUT") {
        const id = reportIdMatch[1];
        const report = (await req.json()) as Report;
        const now = new Date().toISOString();
        const updated: Report = { ...report, id, updatedAt: now };
        await db.exec(`
          INSERT OR REPLACE INTO _bi_reports (id, name, description, definition_json, created_at, updated_at)
          VALUES (
            ${escapeSqlLiteral(id)},
            ${escapeSqlLiteral(updated.name)},
            ${escapeSqlLiteral(updated.description ?? "")},
            ${escapeSqlLiteral(JSON.stringify(updated))},
            ${escapeSqlLiteral(updated.createdAt || now)},
            ${escapeSqlLiteral(now)}
          )
        `);
        return json({ report: updated });
      }

      if (reportIdMatch && req.method === "DELETE") {
        await db.exec(`DELETE FROM _bi_reports WHERE id = ${escapeSqlLiteral(reportIdMatch[1])}`);
        await db.exec(`DELETE FROM _bi_bookmarks WHERE report_id = ${escapeSqlLiteral(reportIdMatch[1])}`);
        return json({ ok: true });
      }

      // --- Visual Query & Slicers (with RLS Role or Signed Embed Token enforcement) ---
      if (pathname === "/api/visuals/query" && req.method === "POST") {
        const body = (await req.json()) as {
          visual: VisualConfig;
          filters?: ActiveFilter[];
          roleId?: string | null;
          embedToken?: string | null;
        };
        let rlsRules: RlsRule[] | undefined;
        if (body.embedToken) {
          const verified = await security.verifyEmbedToken(body.embedToken);
          if (!verified) return json({ error: "Invalid or expired embed token" }, 403);
          rlsRules = verified.role?.rules;
        } else if (body.roleId) {
          const role = await security.getRole(body.roleId);
          rlsRules = role?.rules;
        }
        const data = await visualEngine.runVisualQuery(body.visual, body.filters ?? [], rlsRules);
        return json(data);
      }

      if (pathname === "/api/slicers/values" && req.method === "POST") {
        const body = (await req.json()) as {
          tableName: string;
          column: string;
          roleId?: string | null;
          embedToken?: string | null;
        };
        let rlsRules: RlsRule[] | undefined;
        if (body.embedToken) {
          const verified = await security.verifyEmbedToken(body.embedToken);
          if (!verified) return json({ error: "Invalid or expired embed token" }, 403);
          rlsRules = verified.role?.rules;
        } else if (body.roleId) {
          const role = await security.getRole(body.roleId);
          rlsRules = role?.rules;
        }
        const values = await visualEngine.getSlicerValues(sanitizeIdentifier(body.tableName), body.column, rlsRules);
        return json({ values });
      }

      // --- External Data Connectors ---
      if (pathname === "/api/connectors" && req.method === "GET") {
        return json({ connectors: await connectors.listConnectors() });
      }
      if (pathname === "/api/connectors" && req.method === "POST") {
        const body = (await req.json()) as {
          name: string;
          type: ConnectorType;
          targetTable: string;
          config: Record<string, unknown>;
        };
        if (!body.name || !body.type) return json({ error: "name and type are required" }, 400);
        const connector = await connectors.createConnector(body);
        return json({ connector }, 201);
      }
      const connSyncMatch = pathname.match(/^\/api\/connectors\/([a-zA-Z0-9_-]+)\/sync$/);
      if (connSyncMatch && req.method === "POST") {
        const result = await connectors.syncConnector(connSyncMatch[1]);
        return json({ ok: true, ...result });
      }
      const connDelMatch = pathname.match(/^\/api\/connectors\/([a-zA-Z0-9_-]+)$/);
      if (connDelMatch && req.method === "DELETE") {
        await connectors.deleteConnector(connDelMatch[1]);
        return json({ ok: true });
      }

      // --- RBAC & Row-Level Security (RLS) Roles ---
      if (pathname === "/api/security/roles" && req.method === "GET") {
        return json({ roles: await security.listRoles() });
      }
      if (pathname === "/api/security/roles" && req.method === "POST") {
        const body = (await req.json()) as {
          name: string;
          description?: string;
          permission?: "admin" | "editor" | "viewer";
          rules: RlsRule[];
        };
        if (!body.name) return json({ error: "Role name is required" }, 400);
        const role = await security.createRole(body);
        return json({ role }, 201);
      }
      const roleDelMatch = pathname.match(/^\/api\/security\/roles\/([a-zA-Z0-9_-]+)$/);
      if (roleDelMatch && req.method === "DELETE") {
        await security.deleteRole(roleDelMatch[1]);
        return json({ ok: true });
      }

      // --- Signed Embed Links ---
      if (pathname === "/api/security/embeds" && req.method === "GET") {
        return json({ embeds: await security.listEmbeds() });
      }
      if (pathname === "/api/security/embeds" && req.method === "POST") {
        const body = (await req.json()) as {
          name: string;
          reportId: string;
          roleId?: string | null;
          allowFilters?: boolean;
          expiresInDays?: number | null;
        };
        if (!body.reportId) return json({ error: "reportId is required" }, 400);
        const embed = await security.createEmbed(body);
        return json({ embed }, 201);
      }
      const embedDelMatch = pathname.match(/^\/api\/security\/embeds\/([a-zA-Z0-9_-]+)$/);
      if (embedDelMatch && req.method === "DELETE") {
        await security.deleteEmbed(embedDelMatch[1]);
        return json({ ok: true });
      }
      const embedResolveMatch = pathname.match(/^\/api\/embed\/([a-zA-Z0-9_-]+)$/);
      if (embedResolveMatch && req.method === "GET") {
        const verified = await security.verifyEmbedToken(embedResolveMatch[1]);
        if (!verified) return json({ error: "Invalid or expired embed link" }, 404);
        const row = await db.queryOne<{ definition_json: string }>(
          `SELECT definition_json FROM _bi_reports WHERE id = ${escapeSqlLiteral(verified.embed.reportId)}`
        );
        if (!row) return json({ error: "Embedded report no longer exists" }, 404);
        const mRows = await db.query<{
          id: string;
          name: string;
          table_name: string;
          kind: "ts" | "duckdb";
          expression: string;
          format: Measure["format"];
          description: string;
          created_at: string;
        }>(`SELECT * FROM _bi_measures`);
        return json({
          embed: verified.embed,
          role: verified.role ? { id: verified.role.id, name: verified.role.name, permission: verified.role.permission } : null,
          report: JSON.parse(row.definition_json),
          measures: mRows.map((r) => ({
            id: r.id,
            name: r.name,
            tableName: r.table_name,
            kind: r.kind,
            expression: r.expression,
            format: r.format,
            description: r.description ?? "",
            createdAt: r.created_at,
          })),
        });
      }

      // --- Ask Data (NL-to-Visuals via LiteLLM / Multi-Provider / Local Fallback) ---
      if (pathname === "/api/ai/settings" && req.method === "GET") {
        return json({
          settings: await askData.getPublicSettings(),
          presets: AI_PROVIDER_PRESETS,
        });
      }
      if (pathname === "/api/ai/settings" && req.method === "PUT") {
        const body = (await req.json()) as {
          provider?: AiProviderKind;
          baseUrl?: string;
          model?: string;
          apiKey?: string;
        };
        const settings = await askData.saveSettings(body);
        return json({ settings });
      }
      if (pathname === "/api/ai/ask" && req.method === "POST") {
        const body = (await req.json()) as { question: string; pageId?: string; roleId?: string | null };
        if (!body.question?.trim()) return json({ error: "question is required" }, 400);
        const role = body.roleId ? await security.getRole(body.roleId) : null;
        const response = await askData.ask(body.question.trim(), {
          pageId: body.pageId,
          rlsRules: role?.rules,
        });
        return json(response);
      }

      return json({ error: `Not found: ${req.method} ${pathname}` }, 404);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[fair-bi] API error on ${req.method} ${pathname}:`, message);
      return json({ error: message }, 500);
    }
  }

  const port = options?.port ?? Number(process.env.PORT ?? 3000);
  const hostname = options?.hostname ?? process.env.HOST ?? "0.0.0.0";

  const server = Bun.serve({
    port,
    hostname,
    async fetch(req) {
      const url = new URL(req.url);

      // Streamable HTTP MCP Endpoint for AI Agents
      if (url.pathname === "/mcp") {
        if (req.method === "OPTIONS") {
          return new Response(null, {
            status: 204,
            headers: {
              "access-control-allow-origin": "*",
              "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
              "access-control-allow-headers": "content-type,authorization,mcp-session-id,accept",
            },
          });
        }
        const mcpRes = await handleMcpHttpRequest(req, {
          db,
          queryEngine,
          visualEngine,
          automation,
          connectors,
          security,
          askData,
        });
        const headers = new Headers(mcpRes.headers);
        headers.set("access-control-allow-origin", "*");
        return new Response(mcpRes.body, { status: mcpRes.status, headers });
      }

      if (url.pathname.startsWith("/api/")) {
        return handleApi(req, url);
      }

      // Serve built web assets
      if (fs.existsSync(webDistDir)) {
        const relPath = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
        const candidate = path.resolve(webDistDir, relPath);
        if (candidate.startsWith(webDistDir) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return new Response(Bun.file(candidate));
        }
        const indexPath = path.join(webDistDir, "index.html");
        if (fs.existsSync(indexPath)) {
          return new Response(Bun.file(indexPath), {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
      }

      return new Response(
        `<!doctype html><html><body style="font-family:sans-serif;padding:40px"><h1>Fair BI API & MCP Server</h1><p>MCP Endpoint: <code>/mcp</code></p><p>Frontend bundle not built yet. Run <code>bun run build</code> or start Vite via <code>bun run dev</code>.</p></body></html>`,
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }
      );
    },
  });

  return {
    server,
    db,
    queryEngine,
    visualEngine,
    automation,
    stop() {
      automation.stop();
      server.stop(true);
      queryEngine.stop();
      db.close();
    },
  };
}

if (import.meta.main) {
  const app = await createFairBIServer();
  const host = app.server.hostname;
  const port = app.server.port;
  console.log(`[fair-bi] Web Studio:   http://${host}:${port}`);
  console.log(`[fair-bi] MCP Endpoint: http://${host}:${port}/mcp`);
  console.log(`[fair-bi] DuckDB File:  ${app.db.getDbPath()}`);
}
