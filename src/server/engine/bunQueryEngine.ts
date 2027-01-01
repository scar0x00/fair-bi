import crypto from "node:crypto";
import { getQuickJS, type QuickJSContext, type QuickJSHandle } from "quickjs-emscripten";
import { z } from "zod";
import { FairBIDatabase, escapeSqlLiteral, quoteIdent, sanitizeIdentifier, MAX_DATA_ROWS } from "../db/duckdb";
import { outboundUrl, originList, safeFetch } from "./safeFetch";
import type { QueryExecutionResult, TableColumn } from "@shared/types";

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_LOG_ENTRIES = 100;
const MAX_LOG_LINE_LENGTH = 1024;
export const MAX_SANDBOX_ERROR_LENGTH = 500;
// Raw messages are user-controlled and can be megabytes; clamp before any regex work
// so redaction stays linear-time regardless of input shape.
const MAX_SANDBOX_ERROR_INPUT_LENGTH = 2048;
const DEFAULT_SANDBOX_ERROR = "Query failed in the sandbox.";
const DEFAULT_TRANSPILE_ERROR = "SyntaxError: TypeScript query could not be compiled.";

const transpiler = new Bun.Transpiler({ loader: "ts", target: "browser" });
const sandboxModules = Promise.all(["querySdk", "workerHarness"].map(async (name) =>
  transpiler.transformSync(await Bun.file(`${import.meta.dir}/${name}.ts`).text())
));
const sandboxOutput = z.object({
  rows: z.array(z.record(z.string(), z.unknown())).max(MAX_DATA_ROWS),
  logs: z.array(z.string().max(MAX_LOG_LINE_LENGTH)).max(MAX_LOG_ENTRIES),
});

class SandboxQueryError extends Error {
  constructor(message: string, readonly logs: string[]) {
    super(message);
    this.name = "SandboxQueryError";
  }
}

export function sanitizeSandboxErrorMessage(
  raw: string,
  fallback = DEFAULT_SANDBOX_ERROR
): string {
  let cleaned = raw
    .slice(0, MAX_SANDBOX_ERROR_INPUT_LENGTH)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\bat\s+\S+\s*\([^)]*\)/g, "")
    .replace(/\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/@'"`]*@[^\s'"`)\],;]*/g, "[redacted-url]")
    .replace(/\bfile:\/\/[^\s'"`)\],;]*/gi, "[redacted-path]")
    .replace(/\b[A-Za-z]:\\[^\s'"`)\],;]+/g, "[redacted-path]")
    .replace(/\\\\[^\s'"`)\],;]+/g, "[redacted-path]")
    .replace(
      /(?<![A-Za-z0-9:/])\/(?:home|Users|tmp|var|etc|opt|root|app|data|usr|private|proc|sys|srv|mnt|run|dev|Volumes|workspace|workspaces)\/[^\s'"`)\],;]+/g,
      "[redacted-path]"
    )
    .replace(/(?<![A-Za-z0-9:/])(?:\/[A-Za-z0-9._@-]+){3,}(?::\d+(?::\d+)?)?/g, "[redacted-path]")
    .replace(
      /(?<![A-Za-z0-9:/])\/[^\s'"`)\],;]+\.(?:duckdb|db|sqlite|sqlite3|ts|tsx|js|mjs|cjs|json|env|pem|key|crt|log)\b(?::\d+(?::\d+)?)?/gi,
      "[redacted-path]"
    )
    .replace(/\bFAIR_BI_[A-Z0-9_]+\s*[:=]\s*['"]?[^\s'"]+['"]?/g, "[redacted-secret]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/\b(?=[A-Fa-f]*\d)[A-Fa-f0-9]{32,}\b/g, "[redacted-secret]")
    .replace(/\benc:v1:[A-Za-z0-9+/=._:-]+/g, "[redacted-secret]")
    .replace(
      /\b(?:api[_-]?key|secret|token|password|passwd|auth(?:orization)?)\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{8,}['"]?/gi,
      "[redacted-secret]"
    )
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return fallback;
  if (cleaned.length > MAX_SANDBOX_ERROR_LENGTH) {
    cleaned = `${cleaned.slice(0, MAX_SANDBOX_ERROR_LENGTH - 1).trimEnd()}…`;
  }
  return cleaned;
}

export function formatTranspileError(err: unknown): string {
  const first =
    err instanceof AggregateError && Array.isArray(err.errors) && err.errors.length > 0
      ? err.errors[0]
      : err;

  const record = first && typeof first === "object" ? (first as Record<string, unknown>) : null;
  const rawMessage = typeof record?.message === "string" ? record.message.trim() : "";
  const pos = record?.position && typeof record.position === "object"
    ? (record.position as Record<string, unknown>)
    : null;
  const line = typeof pos?.line === "number" && Number.isFinite(pos.line) && pos.line > 0
    ? Math.trunc(pos.line)
    : null;
  const column = typeof pos?.column === "number" && Number.isFinite(pos.column) && pos.column > 0
    ? Math.trunc(pos.column)
    : null;

  const location = line !== null
    ? column !== null
      ? ` (line ${line}, column ${column})`
      : ` (line ${line})`
    : "";

  const combined = rawMessage
    ? `SyntaxError${location}: ${rawMessage}`
    : location
      ? `SyntaxError${location}: TypeScript query could not be compiled.`
      : DEFAULT_TRANSPILE_ERROR;

  return sanitizeSandboxErrorMessage(combined, DEFAULT_TRANSPILE_ERROR);
}

function readErrorStringProp(vm: QuickJSContext, handle: QuickJSHandle, key: string): string {
  const prop = vm.getProp(handle, key);
  try {
    return vm.typeof(prop) === "string" ? vm.getString(prop) : "";
  } finally {
    prop.dispose();
  }
}

function extractQuickJSError(vm: QuickJSContext, errHandle: QuickJSHandle, isTimedOut: () => boolean): string {
  try {
    if (isTimedOut()) return "Query execution timed out.";
    const kind = vm.typeof(errHandle);
    if (kind === "string") {
      return sanitizeSandboxErrorMessage(vm.getString(errHandle), DEFAULT_SANDBOX_ERROR);
    }
    if ((kind === "object" || kind === "function") && errHandle !== vm.null) {
      const name = readErrorStringProp(vm, errHandle, "name").trim();
      const message = readErrorStringProp(vm, errHandle, "message").trim();
      if (isTimedOut() && !name && !message) return "Query execution timed out.";
      if (name === "InternalError") {
        const lower = message.toLowerCase();
        if (lower.includes("interrupted")) return "Query execution timed out.";
        if (lower.includes("out of memory")) return "Query exceeded sandbox memory limit.";
      }
      const combined = name && message ? `${name}: ${message}` : message || name;
      return sanitizeSandboxErrorMessage(combined, DEFAULT_SANDBOX_ERROR);
    }
    return DEFAULT_SANDBOX_ERROR;
  } catch {
    return isTimedOut() ? "Query execution timed out." : DEFAULT_SANDBOX_ERROR;
  } finally {
    if (errHandle.alive) errHandle.dispose();
  }
}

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

  private async runSandbox(
    code: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
    logs: string[]
  ) {
    let userSource: string;
    try {
      userSource = transpiler.transformSync(code);
    } catch (err) {
      throw new SandboxQueryError(formatTranspileError(err), []);
    }

    const deadline = performance.now() + this.timeoutMs;
    const [quickjs, [sdk, harness]] = await Promise.all([getQuickJS(), sandboxModules]);
    const runtime = quickjs.newRuntime();
    runtime.setMemoryLimit(64 * 1024 * 1024);
    runtime.setMaxStackSize(512 * 1024);
    runtime.setInterruptHandler(() => performance.now() >= deadline || signal.aborted);
    const modules = new Map([
      ["fair-bi/query", sdk],
      ["fair-bi/harness", harness],
      ["fair-bi/user", userSource],
    ]);
    runtime.setModuleLoader((name) => {
      const source = modules.get(name);
      if (source === undefined) throw new Error("Module is outside the query SDK.");
      return source;
    });
    const vm = runtime.newContext();
    const tasks = new Set<Promise<void>>();
    const sandboxAbort = new AbortController();
    const callbackSignal = AbortSignal.any([signal, sandboxAbort.signal]);
    let calls = 0;
    try {
      vm.newString(JSON.stringify(params)).consume((handle) => vm.setProp(vm.global, "fairBiParams", handle));
      vm.newFunction("fairBiLog", (entry) => {
        if (logs.length >= MAX_LOG_ENTRIES || callbackSignal.aborted) return;
        if (vm.typeof(entry) !== "string") return;
        logs.push(vm.getString(entry).slice(0, MAX_LOG_LINE_LENGTH));
      }).consume((handle) => vm.setProp(vm.global, "fairBiLog", handle));
      vm.newFunction("fairBiCall", (action, input) => {
        const name = vm.typeof(action) === "string" ? vm.getString(action) : "";
        const value = vm.typeof(input) === "string" ? vm.getString(input) : "";
        if (++calls > 32 || value.length > 16_384 || callbackSignal.aborted) {
          return { error: vm.newError("Query callback limit reached.") };
        }
        const deferred = vm.newPromise();
        const task = this.callSandbox(name, value, callbackSignal).then((result) => {
          const json = JSON.stringify(result);
          if (Buffer.byteLength(json) > MAX_OUTPUT_BYTES) throw new Error("Callback response too large.");
          if (!callbackSignal.aborted) vm.newString(json).consume((resultHandle) => deferred.resolve(resultHandle));
        }).catch(() => {
          if (!callbackSignal.aborted) vm.newError("Query data request failed.").consume((error) => deferred.reject(error));
        }).finally(() => {
          if (deferred.alive) deferred.dispose();
          tasks.delete(task);
        });
        tasks.add(task);
        return deferred.handle.dup();
      }).consume((handle) => vm.setProp(vm.global, "fairBiCall", handle));

      const isTimedOut = () => signal.aborted || performance.now() >= deadline;
      const evalRes = vm.evalCode(
        'import("fair-bi/harness").then((harness) => harness.run(() => import("fair-bi/user")))'
      );
      if (evalRes.error) {
        const message = extractQuickJSError(vm, evalRes.error, isTimedOut);
        throw new SandboxQueryError(message, [...logs]);
      }
      const result = evalRes.value;
      try {
        while (!isTimedOut()) {
          const pending = runtime.executePendingJobs(256);
          if (pending.error) {
            const message = extractQuickJSError(vm, pending.error, isTimedOut);
            throw new SandboxQueryError(message, [...logs]);
          }
          const state = vm.getPromiseState(result);
          if (state.type === "fulfilled") {
            return state.value.consume((value) => {
              const output = vm.getString(value);
              if (Buffer.byteLength(output) > MAX_OUTPUT_BYTES) {
                throw new SandboxQueryError("Query output too large.", [...logs]);
              }
              try {
                return sandboxOutput.parse(JSON.parse(output));
              } catch {
                throw new SandboxQueryError("Query output exceeded limits or had an invalid shape.", [...logs]);
              }
            });
          }
          if (state.type === "rejected") {
            const message = extractQuickJSError(vm, state.error, isTimedOut);
            throw new SandboxQueryError(message, [...logs]);
          }
          if (!runtime.hasPendingJob()) {
            if (!tasks.size) throw new SandboxQueryError("Query did not return a result.", [...logs]);
            await Promise.race(tasks);
          }
        }
        throw new SandboxQueryError("Query execution timed out.", [...logs]);
      } finally {
        if (result.alive) result.dispose();
      }
    } finally {
      sandboxAbort.abort();
      // Callbacks may still be returning from bounded SQL or HTTP I/O.
      await Promise.allSettled(tasks);
      runtime.removeInterruptHandler();
      runtime.setMemoryLimit(-1);
      try {
        vm.dispose();
      } catch {
        // Ignore teardown failures after OOM so the sandbox error is preserved.
      }
      try {
        runtime.dispose();
      } catch {
        // Ignore QuickJS GC assertions during OOM teardown so the sandbox error is preserved.
      }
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
    const failure = (error: string, logs: string[] = []): QueryExecutionResult => ({
      queryId: options.queryId, targetTable, status: "error", durationMs: duration(),
      rowCount: 0, columns: [], previewRows: [], logs, error,
    });
    if (this.running >= 2) return failure("Query concurrency limit reached.");
    if (Buffer.byteLength(options.code) > 128 * 1024) return failure("Query source exceeds the size limit.");

    this.running++;
    const controller = new AbortController();
    this.active.add(controller);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(this.timeoutMs)]);
    const capturedLogs: string[] = [];
    try {
      const { rows, logs } = await this.runSandbox(options.code, options.params ?? {}, signal, capturedLogs);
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
    } catch (err) {
      const message = signal.aborted
        ? "Query execution timed out."
        : err instanceof SandboxQueryError
          ? err.message
          : "Sandboxed query could not be executed.";
      const logs = err instanceof SandboxQueryError ? err.logs : [...capturedLogs];
      const result = failure(message, logs);
      await this.recordRun(options.queryId, targetTable, "error", result.durationMs, 0, result.logs, result.error ?? null);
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
