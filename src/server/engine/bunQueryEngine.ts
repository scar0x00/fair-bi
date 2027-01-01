import crypto from "node:crypto";
import { getQuickJS } from "quickjs-emscripten";
import { z } from "zod";
import { FairBIDatabase, escapeSqlLiteral, quoteIdent, sanitizeIdentifier, MAX_DATA_ROWS } from "../db/duckdb";
import { outboundUrl, originList, safeFetch } from "./safeFetch";
import type { QueryExecutionResult, TableColumn } from "@shared/types";

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const transpiler = new Bun.Transpiler({ loader: "ts", target: "browser" });
const sandboxModules = Promise.all(["querySdk", "workerHarness"].map(async (name) =>
  transpiler.transformSync(await Bun.file(`${import.meta.dir}/${name}.ts`).text())
));
const sandboxOutput = z.object({
  rows: z.array(z.record(z.string(), z.unknown())).max(MAX_DATA_ROWS),
  logs: z.array(z.string().max(1024)).max(100),
});

type QueryOptions = {
  code: string;
  targetTable: string;
  queryId?: string;
  displayName?: string;
  params?: Record<string, unknown>;
  persist?: boolean;
};

export class BunQueryEngine {
  private running = 0;
  private readonly active = new Set<AbortController>();

  constructor(private db: FairBIDatabase, private readonly timeoutMs = 15_000) {}

  private async runSandbox(code: string, params: Record<string, unknown>, signal: AbortSignal) {
    const deadline = performance.now() + this.timeoutMs;
    const [quickjs, [sdk, harness]] = await Promise.all([getQuickJS(), sandboxModules]);
    const runtime = quickjs.newRuntime();
    runtime.setMemoryLimit(64 * 1024 * 1024);
    runtime.setMaxStackSize(512 * 1024);
    runtime.setInterruptHandler(() => performance.now() >= deadline || signal.aborted);
    const modules = new Map([
      ["fair-bi/query", sdk],
      ["fair-bi/harness", harness],
      ["fair-bi/user", transpiler.transformSync(code)],
    ]);
    runtime.setModuleLoader((name) => {
      const source = modules.get(name);
      if (source === undefined) throw new Error("Module is outside the query SDK.");
      return source;
    });
    const vm = runtime.newContext();
    const tasks = new Set<Promise<void>>();
    let calls = 0;
    try {
      vm.newString(JSON.stringify(params)).consume((handle) => vm.setProp(vm.global, "fairBiParams", handle));
      vm.newFunction("fairBiCall", (action, input) => {
        const name = vm.typeof(action) === "string" ? vm.getString(action) : "";
        const value = vm.typeof(input) === "string" ? vm.getString(input) : "";
        if (++calls > 32 || value.length > 16_384 || signal.aborted) {
          return { error: vm.newError("Query callback limit reached.") };
        }
        const deferred = vm.newPromise();
        const task = this.callSandbox(name, value, signal).then((result) => {
          const json = JSON.stringify(result);
          if (Buffer.byteLength(json) > MAX_OUTPUT_BYTES) throw new Error("Callback response too large.");
          if (!signal.aborted) vm.newString(json).consume((resultHandle) => deferred.resolve(resultHandle));
        }).catch(() => {
          if (!signal.aborted) vm.newError("Query data request failed.").consume((error) => deferred.reject(error));
        }).finally(() => {
          if (deferred.alive) deferred.dispose();
          tasks.delete(task);
        });
        tasks.add(task);
        return deferred.handle.dup();
      }).consume((handle) => vm.setProp(vm.global, "fairBiCall", handle));

      const result = vm.unwrapResult(vm.evalCode(
        'import("fair-bi/harness").then((harness) => harness.run(() => import("fair-bi/user")))'
      ));
      try {
        while (!signal.aborted && performance.now() < deadline) {
          vm.unwrapResult(runtime.executePendingJobs(256));
          const state = vm.getPromiseState(result);
          if (state.type === "fulfilled") {
            return state.value.consume((value) => {
              const output = vm.getString(value);
              if (Buffer.byteLength(output) > MAX_OUTPUT_BYTES) throw new Error("Query output too large.");
              return sandboxOutput.parse(JSON.parse(output));
            });
          }
          if (state.type === "rejected") {
            state.error.dispose();
            throw new Error("Query failed in the sandbox.");
          }
          if (!runtime.hasPendingJob()) {
            if (!tasks.size) throw new Error("Query did not return a result.");
            await Promise.race(tasks);
          }
        }
        throw new Error("Query execution timed out.");
      } finally {
        result.dispose();
      }
    } finally {
      // Callbacks may still be returning from bounded SQL or HTTP I/O.
      await Promise.allSettled(tasks);
      vm.dispose();
      runtime.dispose();
    }
  }

  private async callSandbox(name: string, value: string, signal: AbortSignal) {
    if (name === "tables") return this.db.listUserTables();
    if (name === "table") {
      return this.db.readOnlySql(`SELECT * FROM ${quoteIdent(sanitizeIdentifier(value))}`, MAX_DATA_ROWS);
    }
    if (name === "sql") return this.db.readOnlySql(value, MAX_DATA_ROWS);
    if (name === "fetchJson") {
      const url = outboundUrl(value);
      if (!originList(process.env.FAIR_BI_TS_FETCH_ORIGINS).has(url.origin)) throw new Error("Query origin is not approved.");
      const response = await safeFetch(url.href, { signal });
      if (!response.ok) throw new Error("Query HTTP request failed.");
      return response.json();
    }
    throw new Error("Unknown query callback.");
  }

  async execute(options: QueryOptions): Promise<QueryExecutionResult> {
    const start = performance.now();
    const targetTable = sanitizeIdentifier(options.targetTable || "query_result");
    const duration = () => Math.round((performance.now() - start) * 10) / 10;
    const failure = (error: string): QueryExecutionResult => ({
      queryId: options.queryId, targetTable, status: "error", durationMs: duration(),
      rowCount: 0, columns: [], previewRows: [], logs: [], error,
    });
    if (this.running >= 2) return failure("Query concurrency limit reached.");
    if (Buffer.byteLength(options.code) > 128 * 1024) return failure("Query source exceeds the size limit.");

    this.running++;
    const controller = new AbortController();
    this.active.add(controller);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(this.timeoutMs)]);
    try {
      const { rows, logs } = await this.runSandbox(options.code, options.params ?? {}, signal);
      let columns: TableColumn[] = [];
      if (options.persist !== false) {
        const persisted = await this.db.persistRowsToTable(targetTable, rows, {
          displayName: options.displayName, sourceType: "query", queryId: options.queryId ?? null,
        });
        columns = persisted.columns;
      } else if (rows.length > 0) {
        columns = Object.keys(rows[0]).map((name) => ({
          name, type: typeof rows[0][name] === "number" ? "DOUBLE" : typeof rows[0][name] === "boolean" ? "BOOLEAN" : "VARCHAR",
        }));
      }
      await this.recordRun(options.queryId, targetTable, "success", duration(), rows.length, logs, null);
      return {
        queryId: options.queryId, targetTable, status: "success", durationMs: duration(),
        rowCount: rows.length, columns, previewRows: rows.slice(0, 100), logs,
      };
    } catch {
      const result = failure(signal.aborted ? "Query execution timed out." : "Sandboxed query could not be executed.");
      await this.recordRun(options.queryId, targetTable, "error", result.durationMs, 0, [], result.error ?? null);
      return result;
    } finally {
      this.active.delete(controller);
      this.running--;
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
    await this.db.metadataExec(`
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
    await this.db.metadataExec(`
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
    for (const controller of this.active) controller.abort();
  }
}
