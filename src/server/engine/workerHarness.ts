import { DataFrame, dateHelpers, mathHelpers, parseCsvText, type QueryContext, type RowRecord } from "fair-bi/query";

// These globals are supplied only inside the QuickJS runtime.
declare const fairBiCall: (action: string, input: string) => Promise<string>;
declare const fairBiParams: string;

export async function run(load: () => Promise<{ default?: unknown; query?: unknown }>) {
  const logs: string[] = [];
  const log = (...args: unknown[]) => {
    if (logs.length < 100) logs.push(args.map((value) => String(value)).join(" ").slice(0, 1024));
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
