import { DataFrame, dateHelpers, mathHelpers, parseCsvText, type QueryContext, type RowRecord } from "./querySdk";

const rpcUrl = process.env.FAIR_BI_RPC_URL;
const rpcToken = process.env.FAIR_BI_RPC_TOKEN;
const userModulePath = process.env.FAIR_BI_USER_MODULE;
const outputFilePath = process.env.FAIR_BI_OUTPUT_FILE;
const paramsJson = process.env.FAIR_BI_PARAMS_JSON ?? "{}";

if (!rpcUrl || !rpcToken || !userModulePath || !outputFilePath) {
  console.error("Missing required Fair BI worker environment variables.");
  process.exit(2);
}

const capturedLogs: string[] = [];
const originalLog = console.log;
const originalWarn = console.warn;

function formatArgs(args: unknown[]): string {
  return args
    .map((a) => {
      if (typeof a === "string") return a;
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    })
    .join(" ");
}

console.log = (...args: unknown[]) => {
  if (capturedLogs.length < 200) {
    capturedLogs.push(formatArgs(args));
  }
};
console.warn = (...args: unknown[]) => {
  if (capturedLogs.length < 200) {
    capturedLogs.push(`[warn] ${formatArgs(args)}`);
  }
};

async function callRpc<T>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(rpcUrl!, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-fair-bi-token": rpcToken!,
    },
    body: JSON.stringify({ action, ...payload }),
  });

  const data = (await res.json()) as { ok: boolean; data?: T; error?: string };
  if (!res.ok || !data.ok) {
    throw new Error(data.error ?? `RPC error (${res.status})`);
  }
  return data.data as T;
}

let parsedParams: Record<string, unknown> = {};
try {
  parsedParams = JSON.parse(paramsJson);
} catch {
  parsedParams = {};
}

const ctx: QueryContext = {
  async table<T extends RowRecord = RowRecord>(tableName: string): Promise<T[]> {
    return callRpc<T[]>("table", { tableName });
  },
  async df<T extends RowRecord = RowRecord>(tableName: string): Promise<DataFrame<T>> {
    const rows = await callRpc<T[]>("table", { tableName });
    return new DataFrame(rows);
  },
  from<T extends RowRecord = RowRecord>(rows: T[]): DataFrame<T> {
    return new DataFrame(rows);
  },
  async tables(): Promise<string[]> {
    return callRpc<string[]>("tables");
  },
  async sql<T extends RowRecord = RowRecord>(query: string): Promise<T[]> {
    return callRpc<T[]>("sql", { query });
  },
  async fetchJson<T = unknown>(url: string, init?: RequestInit): Promise<T> {
    const res = await fetch(url, init);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching ${url}`);
    }
    return (await res.json()) as T;
  },
  parseCsv: parseCsvText,
  params: parsedParams,
  math: mathHelpers,
  date: dateHelpers,
};

async function run() {
  try {
    const mod = await import(userModulePath!);
    let rawOutput: unknown;

    if (typeof mod.default === "function") {
      rawOutput = await mod.default(ctx);
    } else if (typeof mod.query === "function") {
      rawOutput = await mod.query(ctx);
    } else if (mod.default !== undefined) {
      rawOutput = await Promise.resolve(mod.default);
    } else {
      throw new Error(
        "TypeScript query must export a default function: `export default async function query(ctx) { ... }`"
      );
    }

    let rows: RowRecord[];
    if (rawOutput instanceof DataFrame) {
      rows = rawOutput.toArray();
    } else if (Array.isArray(rawOutput)) {
      rows = rawOutput.map((item, idx) => {
        if (item !== null && typeof item === "object" && !Array.isArray(item)) {
          return item as RowRecord;
        }
        return { index: idx, value: item };
      });
    } else if (rawOutput !== null && typeof rawOutput === "object") {
      rows = [rawOutput as RowRecord];
    } else {
      throw new Error("Query must return an array of objects (rows) or a DataFrame.");
    }

    await Bun.write(
      outputFilePath!,
      JSON.stringify({
        ok: true,
        rows,
        logs: capturedLogs,
      })
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await Bun.write(
      outputFilePath!,
      JSON.stringify({
        ok: false,
        error: message,
        logs: capturedLogs,
      })
    );
    process.exitCode = 1;
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
  }
}

await run();
