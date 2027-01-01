import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { FairBIDatabase, escapeSqlLiteral, quoteIdent, sanitizeIdentifier } from "../db/duckdb";
import type { QueryExecutionResult, TableColumn } from "@shared/types";

interface RpcSession {
  token: string;
}

export class BunQueryEngine {
  private db: FairBIDatabase;
  private rpcServer: ReturnType<typeof Bun.serve> | null = null;
  private rpcPort = 0;
  private activeTokens = new Set<string>();
  private readonly timeoutMs: number;

  constructor(db: FairBIDatabase, timeoutMs = 20_000) {
    this.db = db;
    this.timeoutMs = timeoutMs;
  }

  private ensureRpcBridge(): void {
    if (this.rpcServer) return;

    this.rpcServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const token = req.headers.get("x-fair-bi-token");
        if (!token || !this.activeTokens.has(token)) {
          return Response.json({ ok: false, error: "Unauthorized RPC token" }, { status: 401 });
        }

        try {
          const body = (await req.json()) as { action: string; tableName?: string; query?: string };
          if (body.action === "tables") {
            const tables = await this.db.listUserTables();
            return Response.json({ ok: true, data: tables });
          }

          if (body.action === "table") {
            const safeName = sanitizeIdentifier(body.tableName ?? "");
            const qTable = quoteIdent(safeName);
            const rows = await this.db.query(`SELECT * FROM ${qTable}`);
            return Response.json({ ok: true, data: rows });
          }

          if (body.action === "sql") {
            const sql = (body.query ?? "").trim();
            if (!/^(SELECT|WITH|DESCRIBE|SHOW|SUMMARIZE)\b/i.test(sql)) {
              return Response.json(
                { ok: false, error: "ctx.sql() only permits read-only SELECT/WITH/DESCRIBE/SUMMARIZE queries." },
                { status: 400 }
              );
            }
            const rows = await this.db.query(sql);
            return Response.json({ ok: true, data: rows });
          }

          return Response.json({ ok: false, error: `Unknown RPC action: ${body.action}` }, { status: 400 });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return Response.json({ ok: false, error: msg }, { status: 500 });
        }
      },
    });

    this.rpcPort = this.rpcServer.port ?? 0;
  }

  /**
   * Executes a TypeScript query inside an isolated Bun subprocess,
   * optionally materializes its output directly into a DuckDB table,
   * and records run telemetry in `_bi_query_runs`.
   */
  async execute(options: {
    code: string;
    targetTable: string;
    queryId?: string;
    displayName?: string;
    params?: Record<string, unknown>;
    persist?: boolean;
  }): Promise<QueryExecutionResult> {
    this.ensureRpcBridge();

    const start = performance.now();
    const targetTable = sanitizeIdentifier(options.targetTable || "query_result");
    const runId = crypto.randomUUID();
    const token = crypto.randomBytes(24).toString("hex");
    this.activeTokens.add(token);

    const runDir = path.resolve(process.cwd(), "data", ".tmp", `run_${runId}`);
    fs.mkdirSync(runDir, { recursive: true });
    const userModulePath = path.join(runDir, "query.ts");
    const outputFilePath = path.join(runDir, "output.json");
    const harnessPath = path.resolve(import.meta.dir, "workerHarness.ts");

    // Rewrite optional virtual import `fair-bi/query` to our real SDK module so users get ergonomic types
    const sdkImportPath = path.resolve(import.meta.dir, "querySdk.ts");
    const transformedCode = options.code.replace(
      /from\s+["']fair-bi\/query["']/g,
      `from ${JSON.stringify(sdkImportPath)}`
    );

    await Bun.write(userModulePath, transformedCode);

    let stderrText = "";
    let timedOut = false;

    try {
      const bunBin = process.execPath || "bun";
      const proc = Bun.spawn([bunBin, "run", harnessPath], {
        cwd: runDir,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "/tmp",
          FAIR_BI_RPC_URL: `http://127.0.0.1:${this.rpcPort}/rpc`,
          FAIR_BI_RPC_TOKEN: token,
          FAIR_BI_USER_MODULE: userModulePath,
          FAIR_BI_OUTPUT_FILE: outputFilePath,
          FAIR_BI_PARAMS_JSON: JSON.stringify(options.params ?? {}),
        },
        stdout: "pipe",
        stderr: "pipe",
      });

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          proc.kill();
        } catch {
          // ignore
        }
      }, this.timeoutMs);

      const exitCode = await proc.exited;
      clearTimeout(timer);
      stderrText = await new Response(proc.stderr).text();

      const durationMs = Math.round((performance.now() - start) * 10) / 10;

      if (timedOut) {
        const error = `Query timed out after ${this.timeoutMs / 1000}s`;
        await this.recordRun(options.queryId, targetTable, "error", durationMs, 0, [], error);
        return {
          queryId: options.queryId,
          targetTable,
          status: "error",
          durationMs,
          rowCount: 0,
          columns: [],
          previewRows: [],
          logs: [],
          error,
        };
      }

      if (!fs.existsSync(outputFilePath)) {
        const error = stderrText.trim() || `Bun runtime exited with code ${exitCode}`;
        await this.recordRun(options.queryId, targetTable, "error", durationMs, 0, [], error);
        return {
          queryId: options.queryId,
          targetTable,
          status: "error",
          durationMs,
          rowCount: 0,
          columns: [],
          previewRows: [],
          logs: [],
          error,
        };
      }

      const payload = JSON.parse(await Bun.file(outputFilePath).text()) as {
        ok: boolean;
        rows?: Record<string, unknown>[];
        logs?: string[];
        error?: string;
      };

      const logs = payload.logs ?? [];

      if (!payload.ok || !payload.rows) {
        const error = payload.error || stderrText.trim() || "Unknown query error";
        await this.recordRun(options.queryId, targetTable, "error", durationMs, 0, logs, error);
        return {
          queryId: options.queryId,
          targetTable,
          status: "error",
          durationMs,
          rowCount: 0,
          columns: [],
          previewRows: [],
          logs,
          error,
        };
      }

      const rows = payload.rows;
      let columns: TableColumn[] = [];
      let rowCount = rows.length;

      if (options.persist !== false) {
        const persisted = await this.db.persistRowsToTable(targetTable, rows, {
          displayName: options.displayName,
          sourceType: "query",
          queryId: options.queryId ?? null,
        });
        columns = persisted.columns;
        rowCount = persisted.rowCount;
      } else if (rows.length > 0) {
        columns = Object.keys(rows[0]).map((k) => ({
          name: k,
          type: typeof rows[0][k] === "number" ? "DOUBLE" : typeof rows[0][k] === "boolean" ? "BOOLEAN" : "VARCHAR",
        }));
      }

      const totalDurationMs = Math.round((performance.now() - start) * 10) / 10;
      await this.recordRun(options.queryId, targetTable, "success", totalDurationMs, rowCount, logs, null);

      return {
        queryId: options.queryId,
        targetTable,
        status: "success",
        durationMs: totalDurationMs,
        rowCount,
        columns,
        previewRows: rows.slice(0, 100),
        logs,
      };
    } finally {
      this.activeTokens.delete(token);
      try {
        fs.rmSync(runDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  }

  private async recordRun(
    queryId: string | undefined,
    targetTable: string,
    status: "success" | "error",
    durationMs: number,
    rowCount: number,
    logs: string[],
    error: string | null
  ): Promise<void> {
    if (!queryId) return;
    const now = new Date().toISOString();
    const runId = crypto.randomUUID();
    await this.db.exec(`
      INSERT INTO _bi_query_runs (id, query_id, target_table, status, duration_ms, row_count, logs_json, error, executed_at)
      VALUES (
        ${escapeSqlLiteral(runId)},
        ${escapeSqlLiteral(queryId)},
        ${escapeSqlLiteral(targetTable)},
        ${escapeSqlLiteral(status)},
        ${durationMs},
        ${rowCount},
        ${escapeSqlLiteral(JSON.stringify(logs))},
        ${escapeSqlLiteral(error)},
        ${escapeSqlLiteral(now)}
      )
    `);
    await this.db.exec(`
      UPDATE _bi_queries
      SET last_run_at = ${escapeSqlLiteral(now)},
          last_duration_ms = ${durationMs},
          last_row_count = ${rowCount},
          last_status = ${escapeSqlLiteral(status)},
          last_error = ${escapeSqlLiteral(error)},
          updated_at = ${escapeSqlLiteral(now)}
      WHERE id = ${escapeSqlLiteral(queryId)}
    `);
  }

  stop(): void {
    this.rpcServer?.stop(true);
    this.rpcServer = null;
  }
}
