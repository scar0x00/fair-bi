import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { MAX_DATA_ROWS, FairBIDatabase, escapeSqlLiteral, quoteIdent, sanitizeIdentifier } from "./db/duckdb";
import { BunQueryEngine } from "./engine/bunQueryEngine";
import { VisualQueryEngine } from "./engine/visualQueryEngine";
import { AutomationEngine } from "./engine/automation";
import { ConnectorEngine } from "./engine/connectors";
import { SecurityEngine } from "./engine/security";
import { AskDataEngine, AI_PROVIDER_PRESETS } from "./engine/askDataEngine";
import { buildLineageGraph, sortQueriesTopologically } from "./engine/lineage";
import { datasetSearch } from "./db/search";
import { handleMcpHttpRequest, initializeMcpAudit, listMcpAuditLogs, MCP_TOOL_CATALOG } from "./mcp/mcpServer";
import { seedDemoWorkspaceIfEmpty } from "./seed";
import { AccessControl, canUseApi, hasWorkspaceAdmin, secureResponse, securityConfig, type Principal } from "./access";
import { HttpError } from "./httpError";
import { importRows, parseInput, requestJson, schemas } from "./schemas";
import { outboundUrl } from "./engine/safeFetch";
import { validateMeasure } from "./engine/measureExpression";
import { csvCell } from "@shared/csv";
import type {
  Bookmark, DataAlert, DatasetTable, Measure, QueryRunLog,
  QuerySchedule, Relationship, Report, RlsRule, TsQuery,
} from "@shared/types";

export type FairBITlsConfig = {
  cert: string | Buffer | ReturnType<typeof Bun.file>;
  key: string | Buffer | ReturnType<typeof Bun.file>;
  ca?: string | Buffer | ReturnType<typeof Bun.file>;
  passphrase?: string;
};

function assertReadableTlsFile(filePath: string, envName: string) {
  try {
    if (!fs.statSync(filePath).isFile()) throw new Error("not a file");
    fs.accessSync(filePath, fs.constants.R_OK);
  } catch {
    throw new Error(`${envName} must point to a readable file.`);
  }
}

export function resolveTlsConfig(override?: FairBITlsConfig): FairBITlsConfig | undefined {
  if (override) return override;
  const certPath = process.env.FAIR_BI_TLS_CERT_FILE?.trim();
  const keyPath = process.env.FAIR_BI_TLS_KEY_FILE?.trim();
  const caPath = process.env.FAIR_BI_TLS_CA_FILE?.trim();
  if (!certPath && !keyPath) {
    if (caPath) {
      throw new Error("FAIR_BI_TLS_CA_FILE requires FAIR_BI_TLS_CERT_FILE and FAIR_BI_TLS_KEY_FILE.");
    }
    return undefined;
  }
  if (!certPath || !keyPath) {
    throw new Error("Both FAIR_BI_TLS_CERT_FILE and FAIR_BI_TLS_KEY_FILE must be set to enable TLS.");
  }
  assertReadableTlsFile(certPath, "FAIR_BI_TLS_CERT_FILE");
  assertReadableTlsFile(keyPath, "FAIR_BI_TLS_KEY_FILE");
  if (caPath) assertReadableTlsFile(caPath, "FAIR_BI_TLS_CA_FILE");
  return {
    cert: Bun.file(certPath),
    key: Bun.file(keyPath),
    ...(caPath ? { ca: Bun.file(caPath) } : {}),
  };
}

export async function createFairBIServer(options?: {
  dbPath?: string;
  port?: number;
  hostname?: string;
  seed?: boolean;
  startScheduler?: boolean;
  tls?: FairBITlsConfig;
}) {
  const port = options?.port ?? Number(process.env.PORT ?? 3000);
  const hostname = options?.hostname ?? process.env.HOST ?? "127.0.0.1";
  const config = securityConfig(hostname);
  const tls = resolveTlsConfig(options?.tls);
  const db = new FairBIDatabase(options?.dbPath);
  await db.init();
  const queryEngine = new BunQueryEngine(db);
  const visualEngine = new VisualQueryEngine(db);
  const automation = new AutomationEngine(db, queryEngine, visualEngine);
  const connectors = new ConnectorEngine(db);
  const security = new SecurityEngine(db, config.secrets.embed);
  const access = new AccessControl(config, security);
  const askData = new AskDataEngine(db, visualEngine);
  try {
    await connectors.migrateSecrets();
    await askData.migrateSecrets();
    await security.revokeLegacyEmbeds();
    await initializeMcpAudit(db);
    await db.metadataExec(
      "UPDATE _bi_measures SET expression = ? WHERE id = 'msr_target_attainment' AND expression = ?",
      ['(sum("revenue") / 520000) * 100 > 125 ? 125 : (sum("revenue") / 520000) * 100',
       'Math.min(125, (sum("revenue") / 520000) * 100)']
    );
    if (options?.seed !== false) {
      await seedDemoWorkspaceIfEmpty(db, queryEngine);
      await automation.evaluateAllAlerts();
    }
  } catch (error) {
    queryEngine.stop();
    db.close();
    throw error;
  }

  const webDistDir = path.resolve(process.cwd(), "dist", "web");

  const json = (data: unknown, status = 200) => Response.json(data, { status });
  const deps = { db, queryEngine, visualEngine, automation, connectors, security, askData };

  async function getReport(id: string): Promise<Report> {
    const row = await db.metadataOne<{ definition_json: string }>("SELECT definition_json FROM _bi_reports WHERE id = ?", [id]);
    if (!row) throw new HttpError(404, "Report not found.");
    return JSON.parse(row.definition_json) as Report;
  }

  async function getRules(principal: Principal, previewId?: string | null): Promise<RlsRule[] | undefined> {
    if (principal.role) return principal.role.rules;
    if (!previewId) return undefined;
    const role = await security.getRole(previewId);
    if (!role) throw new HttpError(403, "Row policy is unavailable.");
    return role.rules;
  }

  function requestError(req: Request, error: unknown): Response {
    if (error instanceof HttpError) {
      const headers = error.status === 426 ? { upgrade: "TLS/1.2" } : undefined;
      return Response.json({ error: error.message }, { status: error.status, headers });
    }
    const requestId = crypto.randomUUID();
    console.error("[fair-bi] Request failed", { requestId, method: req.method, errorType: error instanceof Error ? error.name : "unknown" });
    return json({ error: "Internal server error.", requestId }, 500);
  }

  async function handleApi(req: Request, url: URL, principal: Principal | null, address: string): Promise<Response> {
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
          tableCount: tables.length,
          timestamp: new Date().toISOString(),
        });
      }

      // --- MCP Hub Info & Browser Tool Tester ---
      if (pathname === "/api/mcp/info" && req.method === "GET") {
        const logs = await listMcpAuditLogs(db, 40);
        return json({
          endpoint: `${access.publicOrigin(req, url, address)}/mcp`,
          transport: "Streamable HTTP (Web Standards) + stdio CLI",
          authRequired: !config.localMcp,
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
        const body = parseInput(schemas.toolTest, await requestJson(req));
        const rpcReq = new Request(`${url.origin}/mcp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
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
        const mcpRes = await handleMcpHttpRequest(rpcReq, deps, principal!);
        const text = await mcpRes.text();
        try {
          return json({ ok: mcpRes.ok, response: JSON.parse(text) });
        } catch {
          return json({ ok: mcpRes.ok, response: text });
        }
      }

      // --- Ad-hoc Read-Only SQL Scratchpad ---
      if (pathname === "/api/sql" && req.method === "POST") {
        const body = parseInput(schemas.sql, await requestJson(req));
        const start = performance.now();
        const rows = await db.readOnlySql(body.sql, body.limit ?? 200);
        const durationMs = Math.round((performance.now() - start) * 10) / 10;
        return json({
          columns: Object.keys(rows[0] ?? {}),
          rows,
          totalRows: rows.length,
          durationMs,
        });
      }

      // --- Data Lineage Graph ---
      if (pathname === "/api/lineage" && req.method === "GET") {
        const [dsRows, qRows, mRows, rRows] = await Promise.all([
          db.metadataQuery<{
            name: string;
            display_name: string;
            source_type: "query" | "upload" | "seed";
            query_id: string | null;
            row_count: number;
            columns_json: string;
            updated_at: string;
          }>(`SELECT * FROM _bi_datasets ORDER BY name ASC`),
          db.metadataQuery<{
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
          db.metadataQuery<{
            id: string;
            name: string;
            table_name: string;
            kind: "ts" | "duckdb";
            expression: string;
            format: Measure["format"];
            description: string;
            created_at: string;
          }>(`SELECT * FROM _bi_measures ORDER BY created_at ASC`),
          db.metadataQuery<{ definition_json: string }>(`SELECT definition_json FROM _bi_reports ORDER BY updated_at DESC`),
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
        const rows = await db.metadataQuery<{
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
        const body = parseInput(schemas.ingest, await requestJson(req));
        if (!body.name) return json({ error: "Table name is required" }, 400);

        if (body.format === "csv") {
          if (typeof body.content !== "string") return json({ error: "CSV content must be a string" }, 400);
          const result = await db.persistCsvToTable(body.name, body.content, {
            displayName: body.displayName,
            sourceType: "upload",
          });
          return json({ ok: true, ...result }, 201);
        }

        const rows = importRows(body.content);
        const result = await db.persistRowsToTable(body.name, rows, {
          displayName: body.displayName,
          sourceType: "upload",
        });
        return json({ ok: true, ...result }, 201);
      }

      const datasetRowsMatch = pathname.match(/^\/api\/datasets\/([a-zA-Z0-9_]+)\/rows$/);
      if (datasetRowsMatch && req.method === "GET") {
        const tableName = sanitizeIdentifier(datasetRowsMatch[1]);
        const limit = Number(url.searchParams.get("limit") ?? 100);
        const offset = Number(url.searchParams.get("offset") ?? 0);
        const search = url.searchParams.get("search") ?? "";
        if (!Number.isInteger(limit) || limit < 1 || limit > 500 ||
            !Number.isInteger(offset) || offset < 0 || offset > 1_000_000 || search.length > 200) {
          throw new HttpError(400, "Invalid pagination or search.");
        }
        const sortBy = url.searchParams.get("sortBy") ?? "";
        const sortDir = url.searchParams.get("sortDir") === "desc" ? "DESC" : "ASC";

        const cols = await db.describeTable(tableName);
        const qTable = quoteIdent(tableName);
        const { whereSql, params } = datasetSearch(cols, search);
        const orderSql =
          sortBy && cols.some((c) => c.name === sortBy) ? `ORDER BY ${quoteIdent(sortBy)} ${sortDir}` : "";

        const rows = await db.query(`SELECT * FROM ${qTable} ${whereSql} ${orderSql} LIMIT ${limit} OFFSET ${offset}`, params);
        const cntRow = await db.queryOne<{ cnt: number }>(`SELECT COUNT(*)::BIGINT AS cnt FROM ${qTable} ${whereSql}`, params);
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
        if (format !== "json" && format !== "csv") throw new HttpError(400, "Unknown export format.");
        const result = await db.datasetExport(tableName);
        const chunks = result.rows;
        const encoded = new TextEncoder();
        const jsonFormat = format === "json";
        const columns = result.columns;
        let first = true;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoded.encode(jsonFormat ? "[" : columns.map(csvCell).join(",") + "\r\n"));
          },
          async pull(controller) {
            try {
              const chunk = await chunks.next();
              if (chunk.done) {
                if (jsonFormat) controller.enqueue(encoded.encode("]"));
                controller.close();
                return;
              }
              for (const row of chunk.value) {
                const value = jsonFormat ? (first ? "" : ",") + JSON.stringify(row)
                  : columns.map((column) => csvCell(row[column])).join(",") + "\r\n";
                controller.enqueue(encoded.encode(value));
                first = false;
              }
            } catch (err) {
              controller.error(err);
            }
          },
          async cancel() { await chunks.return(undefined); },
        });
        return new Response(stream, { headers: {
          "content-type": jsonFormat ? "application/json" : "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="${tableName}.${format}"`,
          "x-fair-bi-export-row-limit": String(MAX_DATA_ROWS),
        } });
      }

      const datasetDelMatch = pathname.match(/^\/api\/datasets\/([a-zA-Z0-9_]+)$/);
      if (datasetDelMatch && req.method === "DELETE") {
        const tableName = sanitizeIdentifier(datasetDelMatch[1]);
        await db.dropDataset(tableName);
        return json({ ok: true });
      }

      // --- TypeScript Queries ---
      if (pathname === "/api/queries" && req.method === "GET") {
        const rows = await db.metadataQuery<{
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
        const body = parseInput(schemas.createQuery, await requestJson(req));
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
        await db.metadataExec(`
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
        const body = parseInput(schemas.adhoc, await requestJson(req));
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
        const rows = await db.metadataQuery<{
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
        const body = parseInput(schemas.runQuery, await requestJson(req, true));
        const existing = await db.metadataOne<{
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

        await db.metadataExec(`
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
        const rows = await db.metadataQuery<{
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
        const body = parseInput(schemas.updateQuery, await requestJson(req));
        const now = new Date().toISOString();
        const targetTable = body.targetTable ? sanitizeIdentifier(body.targetTable) : undefined;

        const updates: string[] = [`updated_at = ${escapeSqlLiteral(now)}`];
        if (body.name !== undefined) updates.push(`name = ${escapeSqlLiteral(body.name)}`);
        if (body.description !== undefined) updates.push(`description = ${escapeSqlLiteral(body.description)}`);
        if (targetTable !== undefined) updates.push(`target_table = ${escapeSqlLiteral(targetTable)}`);
        if (body.code !== undefined) updates.push(`code = ${escapeSqlLiteral(body.code)}`);
        if (body.paramsJson !== undefined) updates.push(`params_json = ${escapeSqlLiteral(body.paramsJson)}`);

        await db.metadataExec(`UPDATE _bi_queries SET ${updates.join(", ")} WHERE id = ${escapeSqlLiteral(id)}`);
        return json({ ok: true });
      }

      if (queryIdMatch && req.method === "DELETE") {
        const id = queryIdMatch[1];
        await db.metadataExec(`DELETE FROM _bi_queries WHERE id = ${escapeSqlLiteral(id)}`);
        await db.metadataExec(`DELETE FROM _bi_query_runs WHERE query_id = ${escapeSqlLiteral(id)}`);
        return json({ ok: true });
      }

      // --- Semantic Relationships ---
      if (pathname === "/api/relationships" && req.method === "GET") {
        const rows = await db.metadataQuery<{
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
        const body = parseInput(schemas.relationship, await requestJson(req));
        const id = `rel_${crypto.randomUUID().slice(0, 8)}`;
        await db.metadataExec(`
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
        await db.metadataExec(`DELETE FROM _bi_relationships WHERE id = ${escapeSqlLiteral(relDelMatch[1])}`);
        return json({ ok: true });
      }

      // --- Semantic Measures ---
      if (pathname === "/api/measures" && req.method === "GET") {
        const rows = await db.metadataQuery<{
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
        const body = parseInput(schemas.measure, await requestJson(req));
        validateMeasure(body.kind, body.expression);
        const id = `msr_${crypto.randomUUID().slice(0, 8)}`;
        const now = new Date().toISOString();
        await db.metadataExec(`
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
        await db.metadataExec(`DELETE FROM _bi_measures WHERE id = ${escapeSqlLiteral(msrDelMatch[1])}`);
        return json({ ok: true });
      }

      // --- Bookmarks ---
      if (pathname === "/api/bookmarks" && req.method === "GET") {
        const reportId = url.searchParams.get("reportId");
        const bookmarkRole = principal?.role?.id ?? null;
        const rows = await db.metadataQuery<{
          id: string;
          report_id: string;
          page_id: string;
          name: string;
          filters_json: string;
          created_at: string;
        }>("SELECT * FROM _bi_bookmarks WHERE role_id IS NOT DISTINCT FROM ? AND (?::VARCHAR IS NULL OR report_id = ?) ORDER BY created_at DESC", [bookmarkRole, reportId, reportId]);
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
        const body = parseInput(schemas.bookmark, await requestJson(req));
        const id = `bmk_${crypto.randomUUID().slice(0, 8)}`;
        const now = new Date().toISOString();
        const report = await getReport(body.reportId);
        if (!report.pages.some((page) => page.id === body.pageId)) throw new HttpError(400, "Page not found.");
        await db.metadataExec(
          "INSERT INTO _bi_bookmarks (id, report_id, page_id, name, filters_json, created_at, role_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
          [id, body.reportId, body.pageId, body.name, JSON.stringify(body.filters), now, principal?.role?.id ?? null]
        );
        return json({ bookmark: { id, ...body, createdAt: now } satisfies Bookmark }, 201);
      }

      const bmkDelMatch = pathname.match(/^\/api\/bookmarks\/([a-zA-Z0-9_-]+)$/);
      if (bmkDelMatch && req.method === "DELETE") {
        await db.metadataExec("DELETE FROM _bi_bookmarks WHERE id = ? AND role_id IS NOT DISTINCT FROM ?", [bmkDelMatch[1], principal?.role?.id ?? null]);
        return json({ ok: true });
      }

      // --- Schedules ---
      if (pathname === "/api/schedules" && req.method === "GET") {
        const schedules = await automation.listSchedules();
        return json({ schedules });
      }

      if (pathname === "/api/schedules" && req.method === "POST") {
        const body = parseInput(schemas.schedule, await requestJson(req));
        const id = `sch_${crypto.randomUUID().slice(0, 8)}`;
        const now = new Date().toISOString();
        const interval = Math.max(1, Number(body.intervalMinutes || 60));
        const nextRun = new Date(Date.now() + interval * 60_000).toISOString();
        await db.metadataExec(`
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
        const body = parseInput(schemas.schedulePatch, await requestJson(req));
        const sets: string[] = [];
        if (body.enabled !== undefined) sets.push(`enabled = ${body.enabled ? "TRUE" : "FALSE"}`);
        if (body.intervalMinutes !== undefined) sets.push(`interval_minutes = ${Math.max(1, Number(body.intervalMinutes))}`);
        if (sets.length > 0) {
          await db.metadataExec(`UPDATE _bi_schedules SET ${sets.join(", ")} WHERE id = ${escapeSqlLiteral(schMatch[1])}`);
        }
        return json({ ok: true });
      }

      if (schMatch && req.method === "DELETE") {
        await db.metadataExec(`DELETE FROM _bi_schedules WHERE id = ${escapeSqlLiteral(schMatch[1])}`);
        return json({ ok: true });
      }

      // --- Data Threshold Alerts ---
      if (pathname === "/api/alerts" && req.method === "GET") {
        const alerts = await automation.listAlerts();
        return json({ alerts });
      }

      if (pathname === "/api/alerts" && req.method === "POST") {
        const body = parseInput(schemas.alert, await requestJson(req));
        if (body.webhookUrl) outboundUrl(body.webhookUrl);
        const id = `alt_${crypto.randomUUID().slice(0, 8)}`;
        const now = new Date().toISOString();
        const safeTable = sanitizeIdentifier(body.tableName);
        await db.metadataExec(`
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
        await db.metadataExec(`DELETE FROM _bi_alerts WHERE id = ${escapeSqlLiteral(altDelMatch[1])}`);
        return json({ ok: true });
      }

      // --- Reports ---
      if (pathname === "/api/reports" && req.method === "GET") {
        const rows = await db.metadataQuery<{ definition_json: string }>(
          `SELECT definition_json FROM _bi_reports ORDER BY created_at ASC`
        );
        const reports: Report[] = rows.map((r) => JSON.parse(r.definition_json));
        return json({ reports });
      }

      if (pathname === "/api/reports" && req.method === "POST") {
        const body = parseInput(schemas.createReport, await requestJson(req));
        const now = new Date().toISOString();
        const id = body.id || `rpt_${crypto.randomUUID().slice(0, 8)}`;
        const instanceId = crypto.randomUUID();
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
        await db.metadataTransaction(async (tx) => {
          const existing = await tx.one<{ id: string }>("SELECT id FROM _bi_reports WHERE id = ?", [report.id]);
          await security.revokeEmbedsForReport(report.id, tx);
          if (existing) {
            await tx.exec(
              `UPDATE _bi_reports
               SET name = ?, description = ?, definition_json = ?, created_at = ?, updated_at = ?, instance_id = ?
               WHERE id = ?`,
              [report.name, report.description, JSON.stringify(report), now, now, instanceId, report.id]
            );
          } else {
            await tx.exec(
              `INSERT INTO _bi_reports (id, name, description, definition_json, created_at, updated_at, instance_id)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
              [report.id, report.name, report.description, JSON.stringify(report), now, now, instanceId]
            );
          }
        });
        return json({ report }, 201);
      }

      const reportIdMatch = pathname.match(/^\/api\/reports\/([a-zA-Z0-9_-]+)$/);
      if (reportIdMatch && req.method === "PUT") {
        const id = reportIdMatch[1];
        const { replace: replaceBody, ...report } = parseInput(schemas.updateReport, await requestJson(req));
        const replace = replaceBody === true || url.searchParams.get("replace") === "true";
        const now = new Date().toISOString();
        const updated = await db.metadataTransaction(async (tx) => {
          const existing = await tx.one<{ created_at: string; instance_id: string | null }>(
            "SELECT created_at, instance_id FROM _bi_reports WHERE id = ?",
            [id]
          );
          const existingInstanceId = existing?.instance_id?.trim() || null;
          const rotateInstance = replace || !existing || !existingInstanceId;
          const instanceId = rotateInstance ? crypto.randomUUID() : existingInstanceId;
          const createdAt = rotateInstance
            ? (report.createdAt ?? now)
            : (report.createdAt ?? existing.created_at ?? now);
          const nextReport: Report = { ...report, id, createdAt, updatedAt: now };
          if (rotateInstance) {
            await security.revokeEmbedsForReport(id, tx);
          }
          if (existing) {
            await tx.exec(
              `UPDATE _bi_reports
               SET name = ?, description = ?, definition_json = ?, created_at = ?, updated_at = ?, instance_id = ?
               WHERE id = ?`,
              [nextReport.name, nextReport.description ?? "", JSON.stringify(nextReport), nextReport.createdAt, now, instanceId, id]
            );
          } else {
            await tx.exec(
              `INSERT INTO _bi_reports (id, name, description, definition_json, created_at, updated_at, instance_id)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
              [id, nextReport.name, nextReport.description ?? "", JSON.stringify(nextReport), nextReport.createdAt, now, instanceId]
            );
          }
          return nextReport;
        });
        return json({ report: updated });
      }

      if (reportIdMatch && req.method === "DELETE") {
        const id = reportIdMatch[1];
        const deleted = await db.metadataTransaction(async (tx) => {
          const existing = await tx.one<{ id: string }>("SELECT id FROM _bi_reports WHERE id = ?", [id]);
          if (!existing) return false;
          await security.revokeEmbedsForReport(id, tx);
          await tx.exec("DELETE FROM _bi_bookmarks WHERE report_id = ?", [id]);
          await tx.exec("DELETE FROM _bi_reports WHERE id = ?", [id]);
          return true;
        });
        if (!deleted) throw new HttpError(404, "Report not found.");
        return json({ ok: true });
      }

      if (pathname === "/api/visuals/query" && req.method === "POST") {
        const input = await requestJson(req);
        if (input && typeof input === "object" && "embedToken" in input && input.embedToken != null) {
          const body = parseInput(schemas.embedVisual, input);
          const verified = await security.verifyEmbedToken(body.embedToken);
          if (!verified) throw new HttpError(403, "Invalid or expired embed token.");
          const report = verified.report;
          const page = report.pages.find((item) => item.visuals.some((v) => v.id === body.visualId));
          const visual = page?.visuals.find((v) => v.id === body.visualId);
          if (!page || !visual) throw new HttpError(403, "Visual is outside this embed.");
          const filters = body.filters ?? [];
          if (!verified.embed.allowFilters && filters.length) throw new HttpError(403, "This embed does not allow filters.");
          for (const filter of filters) {
            const declared = filter.sourceVisualId
              ? page.visuals.some((v) => v.id === filter.sourceVisualId && v.tableName === filter.tableName &&
                  (v.xField === filter.column || v.legendField === filter.column))
              : page.slicers.some((s) => s.tableName === filter.tableName && s.column === filter.column);
            if (!declared) throw new HttpError(403, "Filter is outside this embed.");
          }
          return json(await visualEngine.runVisualQuery(visual, filters, verified.role?.rules));
        }
        if (!principal) throw new HttpError(401, "Authentication required.");
        const body = parseInput(schemas.visual, input);
        return json(await visualEngine.runVisualQuery(body.visual, body.filters ?? [], await getRules(principal, body.roleId)));
      }

      if (pathname === "/api/slicers/values" && req.method === "POST") {
        const input = await requestJson(req);
        if (input && typeof input === "object" && "embedToken" in input && input.embedToken != null) {
          const body = parseInput(schemas.embedSlicer, input);
          const verified = await security.verifyEmbedToken(body.embedToken);
          if (!verified?.embed.allowFilters) throw new HttpError(403, "Slicer is unavailable for this embed.");
          const report = verified.report;
          const slicer = report.pages.flatMap((page) => page.slicers).find((item) => item.id === body.slicerId);
          if (!slicer) throw new HttpError(403, "Slicer is outside this embed.");
          return json({ values: await visualEngine.getSlicerValues(slicer.tableName, slicer.column, verified.role?.rules) });
        }
        if (!principal) throw new HttpError(401, "Authentication required.");
        const body = parseInput(schemas.slicer, input);
        const values = await visualEngine.getSlicerValues(body.tableName, body.column, await getRules(principal, body.roleId));
        return json({ values });
      }

      // --- External Data Connectors ---
      if (pathname === "/api/connectors" && req.method === "GET") {
        return json({ connectors: await connectors.listConnectors() });
      }
      if (pathname === "/api/connectors" && req.method === "POST") {
        const body = parseInput(schemas.connector, await requestJson(req));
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
        const body = parseInput(schemas.role, await requestJson(req));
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
        const body = parseInput(schemas.embed, await requestJson(req));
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
        const report = verified.report;
        const visualTables = new Set(report.pages.flatMap((page) => page.visuals.map((v) => v.tableName)));
        const mRows = await db.metadataQuery<{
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
          report,
          measures: mRows.filter((r) => visualTables.has(r.table_name)).map((r) => ({
            id: r.id,
            name: r.name,
            tableName: r.table_name,
            kind: r.kind,
            expression: "",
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
        const body = parseInput(schemas.ai, await requestJson(req));
        const settings = await askData.saveSettings(body);
        return json({ settings });
      }
      if (pathname === "/api/ai/ask" && req.method === "POST") {
        const body = parseInput(schemas.ask, await requestJson(req));
        if (!body.question?.trim()) return json({ error: "question is required" }, 400);
        const rules = await getRules(principal!, body.roleId);
        const response = await askData.ask(body.question.trim(), {
          pageId: body.pageId,
          rlsRules: rules,
        });
        return json(response);
      }

      return json({ error: "Not found." }, 404);
    } catch (error) {
      return requestError(req, error);
    }
  }

  const server = Bun.serve({
    port,
    hostname,
    ...(tls ? { tls } : {}),
    maxRequestBodySize: 16 * 1024 * 1024,
    async fetch(req, server) {
      const url = new URL(req.url);
      const address = server.requestIP(req)?.address ?? "";
      const pathname = url.pathname;
      const api = pathname.startsWith("/api/");
      const mcp = pathname === "/mcp";
      const session = pathname === "/session";
      const embed = /^\/+embed(?:\/|$)/i.test(pathname);
      const isHealth = pathname === "/api/health" && req.method === "GET";
      const respond = (res: Response) => secureResponse(res, req, url, address, access);
      try {
        if (!isHealth && (api || mcp || session || embed || access.hasCredentials(req))) {
          access.requireTransport(req, url, address);
        }
        if (api || mcp || session) {
          if (!access.originAllowed(req, url, address)) throw new HttpError(403, "Origin is not allowed.");
          if (req.method === "OPTIONS") return respond(new Response(null, { status: 204 }));
          if (!isHealth) access.rateLimit(address, session && req.method === "POST");
          if (session && req.method === "POST") return respond(await access.login(req, url, address));
          if (session && req.method === "DELETE") return respond(access.logout(req, url, address));
          const embedResolve = req.method === "GET" && /^\/api\/embed\/[a-zA-Z0-9_-]+$/.test(pathname);
          const embedQuery = req.method === "POST" && ["/api/visuals/query", "/api/slicers/values"].includes(pathname);
          const principal = isHealth || embedResolve ? null : await access.authenticate(req, url, address, mcp);
          if (!principal && !isHealth && !embedResolve && !embedQuery) {
            throw new HttpError(401, "Authentication required.");
          }
          if (session) {
            if (req.method !== "GET") throw new HttpError(405, "Method not allowed.");
            return respond(json({ permission: principal!.permission, restricted: !hasWorkspaceAdmin(principal), canSignOut: !config.localApi }));
          }
          if (mcp) {
            return respond(await handleMcpHttpRequest(req, deps, principal!));
          }
          if (principal && !canUseApi(principal, pathname, req.method)) throw new HttpError(403, "Permission denied.");
          return respond(await handleApi(req, url, principal, address));
        }
        return respond(serveWeb(url));
      } catch (error) {
        return respond(requestError(req, error));
      }
    },
  });

  if (options?.startScheduler !== false) automation.start(30_000);

  function serveWeb(url: URL): Response {
    // Serve built web assets
    if (fs.existsSync(webDistDir)) {
      const relPath = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
      const candidate = path.resolve(webDistDir, relPath);
      if ((candidate === webDistDir || candidate.startsWith(webDistDir + path.sep)) && fs.existsSync(candidate) &&
          fs.realpathSync(candidate).startsWith(fs.realpathSync(webDistDir) + path.sep) && fs.statSync(candidate).isFile()) {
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
  }

  return {
    server,
    db,
    queryEngine,
    visualEngine,
    automation,
    tlsEnabled: Boolean(tls),
    stop() {
      automation.stop();
      server.stop(true);
      queryEngine.stop();
      db.close();
    },
  };
}

if (import.meta.main) {
  process.umask(0o077);
  const app = await createFairBIServer();
  process.once("SIGTERM", app.stop);
  process.once("SIGINT", app.stop);
  const host = app.server.hostname;
  const port = app.server.port;
  const scheme = app.tlsEnabled ? "https" : "http";
  console.log(`[fair-bi] Web Studio:   ${scheme}://${host}:${port}`);
  console.log(`[fair-bi] MCP Endpoint: ${scheme}://${host}:${port}/mcp`);
}
