import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { FairBIDatabase } from "../db/duckdb";
import { createFairBIServer } from "../index";
import {
  BunQueryEngine,
  MAX_SANDBOX_ERROR_LENGTH,
  formatTranspileError,
  sanitizeSandboxErrorMessage,
} from "./bunQueryEngine";

describe("BunQueryEngine safe sandbox diagnostics and pre-error logs (issue #21)", () => {
  let db: FairBIDatabase;
  let engine: BunQueryEngine;

  beforeAll(async () => {
    db = new FairBIDatabase(":memory:");
    await db.init();
    await db.persistRowsToTable(
      "sales_fixture",
      [
        { region: "EU", revenue: 120 },
        { region: "US", revenue: 240 },
      ],
      { sourceType: "seed" }
    );
    engine = new BunQueryEngine(db, 3_000);
  });

  afterAll(() => {
    engine.stop();
    db.close();
  });

  test("returns user-thrown Error message and preserves prior console.log entries", async () => {
    const res = await engine.execute({
      targetTable: "err_missing_col",
      persist: false,
      code: `
        export default async function query(ctx) {
          console.log("step 1: loading rows");
          const rows = await ctx.table("sales_fixture");
          console.warn("step 2: row count", rows.length);
          throw new Error("missing column");
        }
      `,
    });

    expect(res.status).toBe("error");
    expect(res.error).toBe("Error: missing column");
    expect(res.logs).toEqual(["step 1: loading rows", "step 2: row count 2"]);
  });

  test("returns TypeError diagnostic when calling .filter() on a DataFrame and preserves logs", async () => {
    const res = await engine.execute({
      targetTable: "err_df_filter",
      persist: false,
      code: `
        export default async function query(ctx) {
          const df = await ctx.df("sales_fixture");
          console.log("loaded dataframe count:", df.count());
          return (df as any).filter((r: any) => r.revenue > 100);
        }
      `,
    });

    expect(res.status).toBe("error");
    expect(res.error).toContain("TypeError:");
    expect(res.error).toContain("not a function");
    expect(res.logs).toEqual(["loaded dataframe count: 2"]);
  });

  test("returns ReferenceError diagnostic and preserves prior console.log entries", async () => {
    const res = await engine.execute({
      targetTable: "err_ref",
      persist: false,
      code: `
        export default async function query() {
          console.log("checking reference");
          // @ts-expect-error intentional undefined identifier
          return nonexistentVariable;
        }
      `,
    });

    expect(res.status).toBe("error");
    expect(res.error).toContain("ReferenceError:");
    expect(res.error).toContain("nonexistentVariable");
    expect(res.logs).toEqual(["checking reference"]);
  });

  test("returns safe SyntaxError with line/column for TypeScript transpile failures without host paths", async () => {
    const singleErr = await engine.execute({
      targetTable: "err_syntax_single",
      persist: false,
      code: `export default async function query() {\n  const broken = ;\n  return [];\n}`,
    });

    expect(singleErr.status).toBe("error");
    expect(singleErr.error).toMatch(/^SyntaxError \(line 2, column \d+\):/);
    expect(singleErr.error).not.toContain("/home/");
    expect(singleErr.error).not.toContain("/tmp/");
    expect(singleErr.error).not.toContain("input.ts");
    expect(singleErr.logs).toEqual([]);

    const multiErr = await engine.execute({
      targetTable: "err_syntax_multi",
      persist: false,
      code: `import { from "fair-bi/query";\nexport default () => [];`,
    });
    expect(multiErr.status).toBe("error");
    expect(multiErr.error).toMatch(/^SyntaxError \(line 1, column \d+\):/);
    expect(multiErr.error).not.toContain("input.ts");
  });

  test("truncates huge user error messages safely to MAX_SANDBOX_ERROR_LENGTH", async () => {
    const res = await engine.execute({
      targetTable: "err_huge",
      persist: false,
      code: `
        export default async function query() {
          console.log("about to throw huge error");
          throw new Error("A".repeat(3000));
        }
      `,
    });

    expect(res.status).toBe("error");
    expect(res.error).toBeDefined();
    expect(res.error!.length).toBeLessThanOrEqual(MAX_SANDBOX_ERROR_LENGTH);
    expect(res.error!.endsWith("…")).toBe(true);
    expect(res.logs).toEqual(["about to throw huge error"]);
  });

  test("sanitizes host paths, file URLs, stack traces, and secrets in sandbox and transpile errors", async () => {
    const secretToken = "supersecretvalue987654321";
    const res = await engine.execute({
      targetTable: "err_sanitize",
      persist: false,
      code: `
        export default async function query() {
          throw new Error(
            "Failed /var/lib/fair-bi/prod.duckdb file:///app/src/server/index.ts " +
            "C:\\\\Users\\\\alice\\\\data.duckdb FAIR_BI_API_TOKEN=${secretToken} " +
            "Bearer ${secretToken} enc:v1:abc123def456 " +
            "at internalFn (/home/dev/fair-bi/src/server/index.ts:99:12)"
          );
        }
      `,
    });

    expect(res.status).toBe("error");
    expect(res.error).toBeDefined();
    expect(res.error).not.toContain("/var/lib/fair-bi/prod.duckdb");
    expect(res.error).not.toContain("file:///app/src/server/index.ts");
    expect(res.error).not.toContain("C:\\Users\\alice\\data.duckdb");
    expect(res.error).not.toContain("/home/dev/fair-bi");
    expect(res.error).not.toContain(secretToken);
    expect(res.error).not.toContain("enc:v1:abc123def456");

    // Benign diagnostic text with slashes stays intact
    expect(sanitizeSandboxErrorMessage("Error: ratio 10/20 for US/EU")).toBe("Error: ratio 10/20 for US/EU");

    // Transpile error helper strips any leaked path from synthetic error messages
    const sanitizedTranspile = formatTranspileError({
      message: "Cannot read /tmp/fair-bi-tmp/secret.ts with api_key=secretkey123456",
      position: { line: 4, column: 8, file: "/tmp/fair-bi-tmp/input.ts" },
    });
    expect(sanitizedTranspile).toContain("SyntaxError (line 4, column 8):");
    expect(sanitizedTranspile).not.toContain("/tmp/fair-bi-tmp");
    expect(sanitizedTranspile).not.toContain("secretkey123456");
  });

  test("redacts credential URLs, file:// hosts, and long hex keys in sandbox diagnostics", () => {
    const cleaned = sanitizeSandboxErrorMessage(
      "connect postgres://admin:hunter2pass@db.internal:5432/app failed; " +
        "file://localhost/etc/passwd; key 0123456789abcdef0123456789abcdef0123456789abcdef"
    );
    expect(cleaned).not.toContain("hunter2pass");
    expect(cleaned).not.toContain("db.internal");
    expect(cleaned).not.toContain("/etc/passwd");
    expect(cleaned).not.toContain("0123456789abcdef0123456789abcdef");
    expect(sanitizeSandboxErrorMessage("see https://example.com/docs@v2 for details")).toBe(
      "see https://example.com/docs@v2 for details"
    );
  });

  test("sanitizer stays linear-time on adversarial multi-megabyte messages (ReDoS guard)", () => {
    const inputs = [
      " ".repeat(2_000_000) + "x",
      "\t ".repeat(1_000_000) + "x",
      " at x (".repeat(300_000),
      "-/".repeat(1_000_000),
      "a://".repeat(500_000),
    ];
    const start = performance.now();
    for (const input of inputs) {
      expect(sanitizeSandboxErrorMessage(input).length).toBeLessThanOrEqual(MAX_SANDBOX_ERROR_LENGTH);
    }
    expect(performance.now() - start).toBeLessThan(500);
  });

  test("huge whitespace-padded user error does not stall the host", async () => {
    const start = performance.now();
    const res = await engine.execute({
      targetTable: "err_redos",
      persist: false,
      code: `export default async () => { throw new Error(" ".repeat(3_000_000) + "boom"); }`,
    });
    expect(res.status).toBe("error");
    expect(res.error).toBe("Error: boom");
    expect(performance.now() - start).toBeLessThan(2_500);
  });

  test("does not leak internal DB exceptions outside the sandbox while keeping user logs", async () => {
    const fakeDb = {
      listUserTables: () => db.listUserTables(),
      readOnlySql: (sql: string, limit?: number) => db.readOnlySql(sql, limit),
      metadataExec: () => Promise.resolve(),
      persistRowsToTable: async () => {
        throw new Error("IO Error: Cannot open /srv/internal/fair-bi.duckdb FAIR_BI_DATA_KEY=deadbeef12345678");
      },
    } as unknown as FairBIDatabase;

    const isolatedEngine = new BunQueryEngine(fakeDb, 3_000);
    try {
      const res = await isolatedEngine.execute({
        targetTable: "db_fail_target",
        persist: true,
        code: `
          export default async function query() {
            console.log("computed rows cleanly");
            return [{ region: "EU", total: 100 }];
          }
        `,
      });

      expect(res.status).toBe("error");
      expect(res.error).toBe("Sandboxed query could not be executed.");
      expect(res.error).not.toContain("/srv/internal/fair-bi.duckdb");
      expect(res.error).not.toContain("deadbeef12345678");
      expect(res.logs).toEqual(["computed rows cleanly"]);
    } finally {
      isolatedEngine.stop();
    }
  });

  test("does not leak DuckDB internal metadata errors from ctx.sql and preserves prior logs", async () => {
    const res = await engine.execute({
      targetTable: "err_sql_internal",
      persist: false,
      code: `
        export default async function query(ctx) {
          console.log("attempting forbidden table read");
          return await ctx.sql("SELECT * FROM _bi_settings");
        }
      `,
    });

    expect(res.status).toBe("error");
    expect(res.error).toBe("Error: Query data request failed.");
    expect(res.error).not.toContain("_bi_settings");
    expect(res.logs).toEqual(["attempting forbidden table read"]);
  });

  test("handles non-Error, null, empty, and adversarial getter throws safely", async () => {
    const nullThrow = await engine.execute({
      targetTable: "err_null",
      persist: false,
      code: `export default async function() { console.log("before null"); throw null; }`,
    });
    expect(nullThrow.status).toBe("error");
    expect(nullThrow.error).toBe("Query failed in the sandbox.");
    expect(nullThrow.logs).toEqual(["before null"]);

    const stringThrow = await engine.execute({
      targetTable: "err_str",
      persist: false,
      code: `export default async function() { console.log("before string"); throw "custom failure"; }`,
    });
    expect(stringThrow.status).toBe("error");
    expect(stringThrow.error).toBe("custom failure");
    expect(stringThrow.logs).toEqual(["before string"]);

    const throwingGetter = await engine.execute({
      targetTable: "err_getter_throw",
      persist: false,
      code: `export default async function() { throw { get message() { throw new Error("trap"); } }; }`,
    });
    expect(throwingGetter.status).toBe("error");
    expect(throwingGetter.error).toBe("Query failed in the sandbox.");

    const fastEngine = new BunQueryEngine(db, 250);
    try {
      const hangingGetter = await fastEngine.execute({
        targetTable: "err_getter_loop",
        persist: false,
        code: `
          export default async function() {
            console.log("before hanging getter");
            throw { get message() { while (true) {} } };
          }
        `,
      });
      expect(hangingGetter.status).toBe("error");
      expect(hangingGetter.error).toBe("Query execution timed out.");
      expect(hangingGetter.logs).toEqual(["before hanging getter"]);
    } finally {
      fastEngine.stop();
    }
  });

  test("preserves logs on timeout, output-limit, memory-limit, and enforces log bounds", async () => {
    // 1. Timeout preserves logs
    const shortEngine = new BunQueryEngine(db, 250);
    try {
      const timedOut = await shortEngine.execute({
        targetTable: "err_timeout",
        persist: false,
        code: `
          export default async function() {
            console.log("entered loop");
            while (true) {}
          }
        `,
      });
      expect(timedOut.status).toBe("error");
      expect(timedOut.error).toBe("Query execution timed out.");
      expect(timedOut.logs).toEqual(["entered loop"]);
    } finally {
      shortEngine.stop();
    }

    // 2. Output row limit preserves logs
    const tooManyRows = await engine.execute({
      targetTable: "err_too_many_rows",
      persist: false,
      code: `
        export default async function() {
          console.log("generating excess rows");
          const rows = [];
          for (let i = 0; i < 50_001; i++) rows.push({ i });
          return rows;
        }
      `,
    });
    expect(tooManyRows.status).toBe("error");
    expect(tooManyRows.error).toBe("Error: Too many output rows.");
    expect(tooManyRows.logs).toEqual(["generating excess rows"]);

    // 3. Log count & line length bounds remain enforced on failure
    const boundedLogs = await engine.execute({
      targetTable: "err_log_bounds",
      persist: false,
      code: `
        export default async function() {
          for (let i = 0; i < 150; i++) {
            console.log("L" + i + ":" + "x".repeat(2000));
          }
          throw new Error("after flooding logs");
        }
      `,
    });
    expect(boundedLogs.status).toBe("error");
    expect(boundedLogs.error).toBe("Error: after flooding logs");
    expect(boundedLogs.logs.length).toBe(100);
    expect(boundedLogs.logs.every((line) => line.length <= 1024)).toBe(true);

    // 4. Memory limit fails cleanly, preserves pre-OOM logs, and leaves runtime healthy
    const oom = await engine.execute({
      targetTable: "err_oom",
      persist: false,
      code: `
        export default async function() {
          console.log("before memory spike");
          const huge = new Uint8Array(70 * 1024 * 1024);
          return [{ len: huge.length }];
        }
      `,
    });
    expect(oom.status).toBe("error");
    expect(oom.error).toBe("Query exceeded sandbox memory limit.");
    expect(oom.logs).toEqual(["before memory spike"]);

    // 5. Stack overflow fails cleanly and preserves logs
    const stackOverflow = await engine.execute({
      targetTable: "err_stack",
      persist: false,
      code: `
        export default async function() {
          console.log("before recursion");
          function recurse(): number { return 1 + recurse(); }
          return [{ depth: recurse() }];
        }
      `,
    });
    expect(stackOverflow.status).toBe("error");
    expect(stackOverflow.error).toBe("InternalError: stack overflow");
    expect(stackOverflow.logs).toEqual(["before recursion"]);

    // Verify subsequent queries continue to succeed cleanly after OOM & stack overflow
    const followUp = await engine.execute({
      targetTable: "post_oom_ok",
      persist: false,
      code: `export default async function() { console.log("healthy"); return [{ ok: true }]; }`,
    });
    expect(followUp.status).toBe("success");
    expect(followUp.previewRows).toEqual([{ ok: true }]);
    expect(followUp.logs).toEqual(["healthy"]);
  }, 15_000);

  test("enforces concurrency limit cleanly", async () => {
    const slowEngine = new BunQueryEngine(db, 600);
    try {
      const slowCode = `export default async function() { while (true) {} }`;
      const p1 = slowEngine.execute({ targetTable: "c1", persist: false, code: slowCode });
      const p2 = slowEngine.execute({ targetTable: "c2", persist: false, code: slowCode });
      const p3 = slowEngine.execute({ targetTable: "c3", persist: false, code: `export default () => [{ ok: 1 }];` });

      const r3 = await p3;
      expect(r3.status).toBe("error");
      expect(r3.error).toBe("Query concurrency limit reached.");
      expect(r3.logs).toEqual([]);

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.error).toBe("Query execution timed out.");
      expect(r2.error).toBe("Query execution timed out.");
    } finally {
      slowEngine.stop();
    }
  });
});

describe("TS Query Studio API error diagnostics & run history persistence", () => {
  let app: Awaited<ReturnType<typeof createFairBIServer>>;
  let baseUrl = "";
  const previousDataKey = process.env.FAIR_BI_DATA_KEY;

  beforeAll(async () => {
    process.env.FAIR_BI_DATA_KEY = randomBytes(32).toString("hex");
    app = await createFairBIServer({ dbPath: ":memory:", port: 0, seed: false, startScheduler: false });
    baseUrl = `http://127.0.0.1:${app.server.port}`;
  });

  afterAll(() => {
    app?.stop();
    if (previousDataKey === undefined) delete process.env.FAIR_BI_DATA_KEY;
    else process.env.FAIR_BI_DATA_KEY = previousDataKey;
  });

  test("persists safe sandbox error diagnostics and pre-error logs in /api/queries/:id/run and /runs", async () => {
    const created = await fetch(`${baseUrl}/api/queries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Failing Diagnostic Query",
        targetTable: "failing_diag_tbl",
        code: `
          export default async function query() {
            console.log("starting query");
            throw new Error("missing column");
          }
        `,
      }),
    });
    expect(created.status).toBe(201);
    const { query } = (await created.json()) as { query: { id: string } };

    const runRes = await fetch(`${baseUrl}/api/queries/${query.id}/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ persist: true }),
    });
    expect(runRes.status).toBe(422);
    const runBody = (await runRes.json()) as {
      result: { status: string; error: string; logs: string[] };
    };
    expect(runBody.result.status).toBe("error");
    expect(runBody.result.error).toBe("Error: missing column");
    expect(runBody.result.logs).toEqual(["starting query"]);

    const historyRes = await fetch(`${baseUrl}/api/queries/${query.id}/runs`);
    expect(historyRes.status).toBe(200);
    const historyBody = (await historyRes.json()) as {
      runs: { status: string; error: string | null; logs: string[] }[];
    };
    expect(historyBody.runs.length).toBe(1);
    expect(historyBody.runs[0].status).toBe("error");
    expect(historyBody.runs[0].error).toBe("Error: missing column");
    expect(historyBody.runs[0].logs).toEqual(["starting query"]);
  });
});
