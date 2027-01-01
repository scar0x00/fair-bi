import { DataFrame, dateHelpers, mathHelpers, parseCsvText, type QueryContext, type RowRecord } from "fair-bi/query";

// These globals are supplied only inside the QuickJS runtime.
declare const fairBiCall: (action: string, input: string) => Promise<string>;
declare const fairBiLog: ((line: string) => void) | undefined;
declare const fairBiParams: string;

const MAX_LOG_ENTRIES = 100;
const MAX_LOG_LINE_LENGTH = 1024;

function formatLogArg(value: unknown): string {
  try {
    return String(value);
  } catch {
    return "[unprintable]";
  }
}

export async function run(load: () => Promise<{ default?: unknown; query?: unknown }>) {
  const emitLog = typeof fairBiLog === "function" ? fairBiLog : null;
  try {
    delete (globalThis as Record<string, unknown>).fairBiLog;
  } catch {
    // Ignore if global property is non-configurable.
  }

  const logs: string[] = [];
  const log = (...args: unknown[]) => {
    if (logs.length >= MAX_LOG_ENTRIES) return;
    const line = args.map(formatLogArg).join(" ").slice(0, MAX_LOG_LINE_LENGTH);
    logs.push(line);
    if (emitLog) emitLog(line);
  };
  globalThis.console = { log, warn: log, error: log } as Console;

  async function call<T>(action: string, input = ""): Promise<T> {
    return JSON.parse(await fairBiCall(action, input)) as T;
  }

  const ctx: QueryContext = {
    table: (tableName) => call("table", tableName),
    async df(tableName) {
      return new DataFrame(await call("table", tableName));
    },
    from: (rows) => new DataFrame(rows),
    tables: () => call("tables"),
    sql: (sql) => call("sql", sql),
    fetchJson: (url, init) => {
      if (init && Object.keys(init).length) throw new Error("Sandboxed fetchJson only supports GET.");
      return call("fetchJson", url);
    },
    parseCsv: parseCsvText,
    params: JSON.parse(fairBiParams),
    math: mathHelpers,
    date: dateHelpers,
  };

  const mod = await load();
  const entry = mod.default ?? mod.query;
  const output = typeof entry === "function" ? await entry(ctx) : await entry;
  const rows: RowRecord[] = output instanceof DataFrame ? output.toArray()
    : Array.isArray(output) ? output.map((item, index) =>
      item !== null && typeof item === "object" && !Array.isArray(item) ? item : { index, value: item })
    : output !== null && typeof output === "object" ? [output as RowRecord] : [];
  if (rows.length > 50_000) throw new Error("Too many output rows.");
  return JSON.stringify({ rows, logs });
}
