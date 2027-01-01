import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { FairBIDatabase } from "./db/duckdb";
import { AskDataEngine } from "./engine/askDataEngine";
import { DEFAULT_VISUAL_QUERY_LIMITS, VisualQueryEngine } from "./engine/visualQueryEngine";
import { compileTsMeasure } from "./engine/measureExpression";
import { HttpError } from "./httpError";
import { createFairBIServer } from "./index";
import type { Measure, RlsRule, VisualConfig } from "@shared/types";

const randomToken = () => randomBytes(32).toString("hex");

function makeVisual(overrides: Partial<VisualConfig>): VisualConfig {
  return {
    id: "vis_bounds",
    pageId: "pg_bounds",
    title: "Bounds Test",
    type: "kpi",
    tableName: "wide_orders",
    x: 0,
    y: 0,
    w: 4,
    h: 2,
    yFields: [{ field: "revenue", agg: "sum" }],
    ...overrides,
  };
}

describe("Visual query bounds & concurrency limits (issue #12)", () => {
  let db: FairBIDatabase;
  const now = new Date().toISOString();

  beforeAll(async () => {
    db = new FairBIDatabase(":memory:");
    await db.init();

    // Create table with a wide unreferenced payload column (10 rows x 100KB = 1MB)
    await db.exec(`
      CREATE TABLE wide_orders AS
      SELECT
        'O' || i AS order_id,
        CASE WHEN i % 2 = 0 THEN 'EU' ELSE 'US' END AS region,
        (i * 100)::DOUBLE AS revenue,
        (i * 40)::DOUBLE AS profit,
        repeat('W', 100000) AS wide_payload
      FROM range(1, 11) t(i)
    `);

    // Table with quotes so JSON escaping doubles byte length beyond raw strlen
    await db.exec(`
      CREATE TABLE quote_heavy AS
      SELECT
        'Q' || i AS id,
        repeat('"', 15000) AS quoted_text,
        i::DOUBLE AS val
      FROM range(1, 5) t(i)
    `);

    // Table for RLS-scoped byte budget test: US rows have huge text, EU rows are tiny
    await db.exec(`
      CREATE TABLE rls_budget AS
      SELECT
        'R' || i AS id,
        CASE WHEN i <= 2 THEN 'EU' ELSE 'US' END AS region,
        CASE WHEN i <= 2 THEN 'ok' ELSE repeat('X', 50000) END AS note,
        10::DOUBLE AS amount
      FROM range(1, 11) t(i)
    `);

    // Table for slicer output byte budget test
    await db.exec(`
      CREATE TABLE big_slicers AS
      SELECT 'cat_' || i || '_' || repeat('S', 2000) AS big_label
      FROM range(1, 20) t(i)
    `);

    // Seed measures
    const measures: Measure[] = [
      {
        id: "msr_b_rev",
        name: "Revenue Sum TS",
        tableName: "wide_orders",
        kind: "ts",
        expression: 'sum("revenue")',
        format: "currency",
        description: "",
        createdAt: now,
      },
      {
        id: "msr_b_margin",
        name: "Margin TS",
        tableName: "wide_orders",
        kind: "ts",
        expression: 'sum("revenue") > 0 ? (sum("profit") / sum("revenue")) * 100 : 0',
        format: "percent",
        description: "",
        createdAt: now,
      },
      {
        id: "msr_b_count",
        name: "Count Only TS",
        tableName: "wide_orders",
        kind: "ts",
        expression: "count()",
        format: "integer",
        description: "",
        createdAt: now,
      },
      {
        id: "msr_b_wide",
        name: "Wide Payload Distinct TS",
        tableName: "wide_orders",
        kind: "ts",
        expression: 'countDistinct("wide_payload")',
        format: "integer",
        description: "",
        createdAt: now,
      },
      {
        id: "msr_b_quote",
        name: "Quoted Text Distinct TS",
        tableName: "quote_heavy",
        kind: "ts",
        expression: 'countDistinct("quoted_text")',
        format: "integer",
        description: "",
        createdAt: now,
      },
      {
        id: "msr_b_rls_note",
        name: "RLS Note Distinct TS",
        tableName: "rls_budget",
        kind: "ts",
        expression: 'countDistinct("note")',
        format: "integer",
        description: "",
        createdAt: now,
      },
    ];

    for (const m of measures) {
      await db.metadataExec(
        "INSERT INTO _bi_measures (id, name, table_name, kind, expression, format, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [m.id, m.name, m.tableName, m.kind, m.expression, m.format, m.description, m.createdAt]
      );
    }
  });

  afterAll(() => {
    db?.close();
  });

  test("counts exact UTF-8 JSON bytes for escaped strings and DuckDB's rich values", async () => {
    const sql = `
      SELECT 'é😀' || chr(34) || chr(92) || chr(10) || chr(0) AS text,
        NULL AS missing, true AS flag, 1.5::DOUBLE AS number,
        9007199254740993::BIGINT AS wide, DATE '2026-01-01' AS date,
        [1, NULL] AS items, {'days': 2, 'multibyte': '雪'} AS details
    `;
    const expected = [{
      text: 'é😀"\\\n\0', missing: null, flag: true, number: 1.5, wide: "9007199254740993",
      date: "2026-01-01", items: [1, null], details: { days: 2, multibyte: "雪" },
    }];
    const maxBytes = Buffer.byteLength(JSON.stringify(expected));
    const rows: unknown[] = [];
    const size = await db.streamBounded(sql, { maxRows: 1, maxBytes }, (row) => rows.push(row));
    expect(rows).toEqual(expected);
    expect(size).toEqual({ rowCount: 1, bytes: maxBytes });
    await expect(db.queryBounded(sql, { maxRows: 1, maxBytes: maxBytes - 1 })).rejects.toMatchObject({ status: 413 });
  });

  test("checks wide typed values before decoding them and leaves the connection usable", async () => {
    const onRow = (_row: unknown) => { throw new Error("Should not decode a row that exceeds the budget"); };
    await expect(db.streamBounded(
      "SELECT [repeat('雪', 1024)] AS items",
      { maxRows: 1, maxBytes: 128 },
      onRow
    )).rejects.toMatchObject({ status: 413 });
    await expect(db.streamBounded("SELECT 1 AS value", { maxRows: 1, maxBytes: 128 }, () => {
      throw new Error("consumer failed");
    })).rejects.toThrow("consumer failed");
    await expect(db.queryOne("SELECT 17 AS value")).resolves.toEqual({ value: 17 });

    const options = { maxRows: 2, maxBytes: 128 };
    await expect(db.readOnlySqlBounded("SELECT i FROM range(4) t(i) ORDER BY i DESC; -- comment", options))
      .resolves.toEqual([{ i: "3" }, { i: "2" }]);
    await expect(db.readOnlySqlBounded("SELECT repeat('é', 128) AS text", options))
      .rejects.toMatchObject({ status: 413 });
  });

  test("bounds SQL tool results and releases the slot before Ask Data runs the final visual", async () => {
    let providerCalls = 0;
    const provider = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        providerCalls += 1;
        const { messages } = await req.json() as { messages: { role: string; content: string }[] };
        const question = messages[1]?.content;
        const message = messages.some((entry) => entry.role === "tool")
          ? { content: JSON.stringify({
            answer: "Total revenue is 5500.",
            visual: { title: "Revenue", type: "kpi", tableName: "wide_orders", yField: "revenue", agg: "sum" },
          }) }
          : { tool_calls: [{
            id: "sql_1", type: "function", function: {
              name: "run_sql",
              arguments: JSON.stringify({
                sql: question === "Show the notes" ? "SELECT wide_payload FROM wide_orders" : "SELECT SUM(revenue) FROM wide_orders",
              }),
            },
          }] };
        return Response.json({ choices: [{ message }] });
      },
    });
    const origin = `http://127.0.0.1:${provider.port}`;
    const env = {
      FAIR_BI_AI_PROVIDER: "ollama",
      FAIR_BI_AI_BASE_URL: origin,
      FAIR_BI_OUTBOUND_PRIVATE_ORIGINS: origin,
    };
    const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
    Object.assign(process.env, env);
    try {
      await db.metadataExec(
        "INSERT INTO _bi_datasets (name, display_name, source_type, updated_at) VALUES ('wide_orders', 'Orders', 'seed', ?)",
        [now]
      );
      const engine = new VisualQueryEngine(db, { maxConcurrent: 1, maxQueue: 0 });
      const ask = new AskDataEngine(db, engine);
      await expect(ask.ask("Show the notes")).rejects.toMatchObject({ status: 413 });
      expect(providerCalls).toBe(1);
      const success = await ask.ask("Show the revenue");
      expect(success.mode).toBe("llm");
      expect(success.data.rows).toEqual([{ y_0: 5500 }]);
      expect(providerCalls).toBe(3);
    } finally {
      provider.stop(true);
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("cancels a running read without interrupting the next operation or leaking listeners", async () => {
    const engine = new VisualQueryEngine(db, { maxConcurrent: 1 });
    const controller = new AbortController();
    const add = spyOn(controller.signal, "addEventListener");
    const remove = spyOn(controller.signal, "removeEventListener");
    let next: Promise<unknown> | undefined;
    try {
      const reading = engine.runWithLimit(() => db.streamBounded(
        "SELECT i FROM range(4096) t(i)", { maxRows: 4096, maxBytes: 128 * 1024, signal: controller.signal },
        () => {
          next = db.queryOne("SELECT 9 AS value");
          controller.abort();
        }
      ), controller.signal);
      await expect(reading).rejects.toMatchObject({ status: 503 });
      await expect(next!).resolves.toEqual({ value: 9 });
      expect(add).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0]![1]);
      await expect(engine.runWithLimit(() => { throw new Error("sync failure"); })).rejects.toThrow("sync failure");
      await expect(engine.runWithLimit(async () => "ready")).resolves.toBe("ready");
    } finally {
      add.mockRestore();
      remove.mockRestore();
    }
  });

  test("projects every aggregate reference and preserves count and grouping semantics", async () => {
    const expression = 'count() > 0 ? count("amount") + countDistinct("amount") : -sum("other")';
    expect([...compileTsMeasure(expression).columns]).toEqual(["amount", "other"]);
    expect(() => compileTsMeasure('count(["amount"][0])')).toThrow("Invalid measure expression");
    await db.exec(`
      CREATE TABLE group_counts AS SELECT * FROM (VALUES (10, 2, 'EU'), (10, NULL, 'EU'), (20, 3, 'US'))
        AS t(__cnt, amount, region)
    `);
    for (const [id, source] of [["group_count", "count()"], ["group_nonnull", 'count() > 0 ? count("amount") : 0']]) {
      await db.metadataExec(
        "INSERT INTO _bi_measures (id, name, table_name, kind, expression, created_at) VALUES (?, ?, 'group_counts', 'ts', ?, ?)",
        [id, id, source, now]
      );
    }
    const engine = new VisualQueryEngine(db, { maxTsInputRows: 2 });
    const rules: RlsRule[] = [{ tableName: "group_counts", column: "region", operator: "eq", values: ["EU"] }];
    const base = { tableName: "group_counts", xField: "__cnt", legendField: "__cnt" };
    const grouped = await engine.runVisualQuery(makeVisual({
      ...base, type: "bar", yFields: [{ field: "group_count", agg: "measure" }],
    }), [], rules);
    expect(grouped.rows).toEqual([{ x: 10, series: 10, y_0: 2 }]);
    const gauge = await engine.runVisualQuery(makeVisual({
      ...base, type: "gauge", yFields: [{ field: "group_count", agg: "measure" }, { field: "group_nonnull", agg: "measure" }],
    }), [], rules);
    expect(gauge.rows).toEqual([{ y_0: 2, y_1: 1 }]);
  });

  test("quotes stored column names when projecting a filtered table visual", async () => {
    await db.exec(`CREATE TABLE quoted_columns AS SELECT 1 AS id, 'label' AS "Quoted ""Name"""`);
    const engine = new VisualQueryEngine(db);
    const result = await engine.runVisualQuery(makeVisual({ tableName: "quoted_columns", type: "table" }), [], [
      { tableName: "quoted_columns", column: "id", operator: "eq", values: [1] },
    ]);
    expect(result.rows).toEqual([{ id: 1, 'Quoted "Name"': "label" }]);
  });

  test("concurrency cap rejects queue overflow with 503 + Retry-After and releases slots after errors", async () => {
    const engine = new VisualQueryEngine(db, {
      maxConcurrent: 1,
      maxQueue: 1,
      queueTimeoutMs: 2_000,
    });

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });

    // #1 holds the single concurrency slot and will throw
    const first = engine.runWithLimit(async () => {
      firstStarted();
      await firstGate;
      throw new Error("boom");
    });

    await startedPromise;

    // #2 fills the single queue slot and should succeed after #1 fails
    const second = engine.runWithLimit(async () => "recovered");

    // #3 overflows the queue and must reject immediately with 503 + Retry-After
    let overflowErr: unknown;
    try {
      await engine.runWithLimit(async () => "overflow");
    } catch (err) {
      overflowErr = err;
    }
    expect(overflowErr).toBeInstanceOf(HttpError);
    expect((overflowErr as HttpError).status).toBe(503);
    expect(new Headers((overflowErr as HttpError).headers).get("Retry-After")).toBe("1");

    // Release #1 so it throws; #2 must still run and slot must be released
    releaseFirst();
    await expect(first).rejects.toThrow("boom");
    await expect(second).resolves.toBe("recovered");

    // #4 proves there is no permanent deadlock after errors and overflow
    const fourth = await engine.runVisualQuery(
      makeVisual({ type: "kpi", yFields: [{ field: "msr_b_rev", agg: "measure" }] }),
      []
    );
    expect(fourth.rows).toEqual([{ y_0: 5500 }]);
  });

  test("queue timeout and AbortSignal remove waiters cleanly without deadlocking", async () => {
    const engine = new VisualQueryEngine(db, {
      maxConcurrent: 1,
      maxQueue: 2,
      queueTimeoutMs: 50,
    });

    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = engine.runWithLimit(async () => {
      await gate;
      return "first";
    });

    // Pre-aborted signal rejects immediately
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(engine.runWithLimit(async () => "never", preAborted.signal)).rejects.toMatchObject({
      status: 503,
    });

    // Queued waiter cancelled via AbortSignal
    const waiterController = new AbortController();
    const cancelledWaiter = engine.runWithLimit(async () => "cancelled", waiterController.signal);
    waiterController.abort();
    await expect(cancelledWaiter).rejects.toMatchObject({ status: 503 });

    // Queued waiter that hits queueTimeoutMs
    const timedOutWaiter = engine.runWithLimit(async () => "timed_out");
    let timeoutErr: unknown;
    try {
      await timedOutWaiter;
    } catch (err) {
      timeoutErr = err;
    }
    expect(timeoutErr).toBeInstanceOf(HttpError);
    expect((timeoutErr as HttpError).status).toBe(503);
    expect(new Headers((timeoutErr as HttpError).headers).get("Retry-After")).toBe("1");

    releaseFirst();
    await expect(first).resolves.toBe("first");

    // Engine remains healthy after cancellations and timeouts
    await expect(engine.runWithLimit(async () => "healthy")).resolves.toBe("healthy");

    const granted = new AbortController();
    const pending = engine.runWithLimit(() => {
      throw new Error("Cancelled before the callback started");
    }, granted.signal);
    granted.abort();
    await expect(pending).rejects.toMatchObject({ status: 503 });
    await expect(engine.runWithLimit(async () => "healthy")).resolves.toBe("healthy");
  });

  test("projects only required columns on TS measure, scatter, and table paths", async () => {
    const engine = new VisualQueryEngine(db, {
      maxTsInputBytes: 64 * 1024, // Much smaller than 1MB wide_payload column!
    });

    const streamSpy = spyOn(db, "streamBounded");
    try {
      // KPI TS measure referencing only revenue & profit MUST succeed despite 1MB unreferenced wide_payload
      const kpi = await engine.runVisualQuery(
        makeVisual({
          type: "kpi",
          xField: "order_id",
          legendField: "region",
          yFields: [{ field: "msr_b_margin", agg: "measure" }],
        }),
        []
      );
      expect(kpi.rows).toEqual([{ y_0: 40 }]);
      expect(streamSpy.mock.calls.length).toBeGreaterThan(0);
      for (const [sql] of streamSpy.mock.calls) {
        expect(sql).not.toMatch(/SELECT\s+\*/i);
        expect(sql).not.toContain("wide_payload");
      }

      // Grouped bar chart with TS measure also omits wide_payload
      streamSpy.mockClear();
      const bar = await engine.runVisualQuery(
        makeVisual({
          type: "bar",
          xField: "region",
          sortBy: "x_asc",
          yFields: [{ field: "msr_b_rev", agg: "measure" }],
        }),
        []
      );
      expect(bar.rows).toEqual([
        { x: "EU", y_0: 3000 },
        { x: "US", y_0: 2500 },
      ]);
      for (const [sql] of streamSpy.mock.calls) {
        expect(sql).not.toMatch(/SELECT\s+\*/i);
        expect(sql).not.toContain("wide_payload");
      }

      // Zero-column TS measure (count()) uses DuckDB COUNT(*) fast path without streaming rows
      streamSpy.mockClear();
      const countKpi = await engine.runVisualQuery(
        makeVisual({ type: "kpi", yFields: [{ field: "msr_b_count", agg: "measure" }] }),
        []
      );
      expect(countKpi.rows).toEqual([{ y_0: 10 }]);
      for (const [sql] of streamSpy.mock.calls) {
        expect(sql).toMatch(/COUNT\(\*\)/i);
        expect(sql).not.toContain("wide_payload");
      }

      streamSpy.mockClear();
      const countBar = await engine.runVisualQuery(
        makeVisual({
          type: "bar",
          xField: "region",
          sortBy: "x_asc",
          yFields: [{ field: "msr_b_count", agg: "measure" }],
        }),
        []
      );
      expect(countBar.rows).toEqual([
        { x: "EU", y_0: 5 },
        { x: "US", y_0: 5 },
      ]);
      for (const [sql] of streamSpy.mock.calls) {
        expect(sql).toMatch(/COUNT\(\*\)/i);
        expect(sql).not.toContain("wide_payload");
      }

      // Scatter visual projects only x, y (never wide_payload)
      streamSpy.mockClear();
      const scatter = await engine.runVisualQuery(
        makeVisual({
          type: "scatter",
          xField: "revenue",
          yFields: [{ field: "profit", agg: "sum" }],
        }),
        []
      );
      expect(scatter.rows).toHaveLength(10);
      for (const [sql] of streamSpy.mock.calls) {
        expect(sql).not.toMatch(/SELECT\s+\*/i);
        expect(sql).not.toContain("wide_payload");
      }

      // Table visual uses explicit column projection (never SELECT *)
      streamSpy.mockClear();
      const tbl = await engine.runVisualQuery(
        makeVisual({
          type: "table",
          tableName: "rls_budget",
          limit: 2,
          xField: "id",
        }),
        [{ tableName: "rls_budget", column: "region", values: ["EU"] }]
      );
      expect(tbl.rows).toHaveLength(2);
      for (const [sql] of streamSpy.mock.calls) {
        expect(sql).not.toMatch(/SELECT\s+\*/i);
      }
    } finally {
      streamSpy.mockRestore();
    }
  });

  test("enforces input byte, row, and group budgets on TS measure path without leaking internals", async () => {
    const engine = new VisualQueryEngine(db, {
      maxTsInputBytes: 80 * 1024, // Preflight catches 1MB wide_payload; JSON-escape catches 4x15KB quotes (60KB raw -> 120KB JSON)
      maxTsInputRows: 50,
      maxTsGroups: 3,
      maxOutputBytes: 64 * 1024,
    });

      // 1. Referenced wide column rejected by the native size check with 413
    let err1: unknown;
    try {
      await engine.runVisualQuery(
        makeVisual({ type: "kpi", yFields: [{ field: "msr_b_wide", agg: "measure" }] }),
        []
      );
    } catch (err) {
      err1 = err;
    }
    expect(err1).toBeInstanceOf(HttpError);
    expect((err1 as HttpError).status).toBe(413);
    expect((err1 as HttpError).message).not.toMatch(/SELECT|FROM|wide_payload|duckdb/i);

    // 2. JSON escaping amplification (raw strlen=60KB <= 80KB, JSON bytes=120KB > 80KB) caught during streaming!
    let err2: unknown;
    try {
      await engine.runVisualQuery(
        makeVisual({
          type: "kpi",
          tableName: "quote_heavy",
          yFields: [{ field: "msr_b_quote", agg: "measure" }],
        }),
        []
      );
    } catch (err) {
      err2 = err;
    }
    expect(err2).toBeInstanceOf(HttpError);
    expect((err2 as HttpError).status).toBe(413);

    // 3. Group limit enforced on TS measure path (order_id has 10 groups > maxTsGroups=3)
    await expect(
      engine.runVisualQuery(
        makeVisual({
          type: "bar",
          xField: "order_id",
          yFields: [{ field: "msr_b_rev", agg: "measure" }],
        }),
        []
      )
    ).rejects.toMatchObject({ status: 413 });

    // 4. Group limit enforced on zero-column count() fast path too
    await expect(
      engine.runVisualQuery(
        makeVisual({
          type: "bar",
          xField: "order_id",
          yFields: [{ field: "msr_b_count", agg: "measure" }],
        }),
        []
      )
    ).rejects.toMatchObject({ status: 413 });

    // 5. Row limit enforced on TS measure path
    const tightRowEngine = new VisualQueryEngine(db, { maxTsInputRows: 5 });
    await expect(
      tightRowEngine.runVisualQuery(
        makeVisual({ type: "kpi", yFields: [{ field: "msr_b_rev", agg: "measure" }] }),
        []
      )
    ).rejects.toMatchObject({ status: 413 });

    // 6. RLS scoping: EU user sees only tiny notes (succeeds), US user hits 413
    const euRules: RlsRule[] = [{ tableName: "rls_budget", column: "region", operator: "eq", values: ["EU"] }];
    const usRules: RlsRule[] = [{ tableName: "rls_budget", column: "region", operator: "eq", values: ["US"] }];
    const euRes = await engine.runVisualQuery(
      makeVisual({
        type: "kpi",
        tableName: "rls_budget",
        yFields: [{ field: "msr_b_rls_note", agg: "measure" }],
      }),
      [],
      euRules
    );
    expect(euRes.rows).toEqual([{ y_0: 1 }]);
    await expect(
      engine.runVisualQuery(
        makeVisual({
          type: "kpi",
          tableName: "rls_budget",
          yFields: [{ field: "msr_b_rls_note", agg: "measure" }],
        }),
        [],
        usRules
      )
    ).rejects.toMatchObject({ status: 413 });
  });

  test("enforces output byte budget on table, scatter, aggregation, TS measure, and slicer queries", async () => {
    const engine = new VisualQueryEngine(db, {
      maxOutputBytes: 16 * 1024,
      maxSlicerOutputBytes: 8 * 1024,
      maxTsInputBytes: 256 * 1024,
    });

    // Table visual exceeding output byte budget -> 413
    await expect(
      engine.runVisualQuery(makeVisual({ type: "table", tableName: "wide_orders", limit: 2 }), [])
    ).rejects.toMatchObject({ status: 413 });

    // Scatter visual exceeding output byte budget -> 413
    await expect(
      engine.runVisualQuery(
        makeVisual({
          type: "scatter",
          tableName: "quote_heavy",
          xField: "quoted_text",
          yFields: [{ field: "val", agg: "sum" }],
          limit: 4,
        }),
        []
      )
    ).rejects.toMatchObject({ status: 413 });

    // DuckDB aggregation visual exceeding output byte budget -> 413
    await expect(
      engine.runVisualQuery(
        makeVisual({
          type: "bar",
          tableName: "quote_heavy",
          xField: "quoted_text",
          yFields: [{ field: "val", agg: "sum" }],
        }),
        []
      )
    ).rejects.toMatchObject({ status: 413 });

    // TS measure visual where input fits maxTsInputBytes (256KB) but output exceeds maxOutputBytes (16KB) -> 413
    await expect(
      engine.runVisualQuery(
        makeVisual({
          type: "bar",
          tableName: "wide_orders",
          xField: "wide_payload",
          yFields: [{ field: "msr_b_count", agg: "measure" }],
        }),
        []
      )
    ).rejects.toMatchObject({ status: 413 });

    // Slicer values exceeding output byte budget -> 413
    await expect(engine.getSlicerValues("big_slicers", "big_label")).rejects.toMatchObject({ status: 413 });

    // Invalid column returns clean HttpError without leaking SQL
    let invalidColErr: unknown;
    try {
      await engine.runVisualQuery(
        makeVisual({ type: "bar", xField: "nonexistent_col", yFields: [{ field: "revenue", agg: "sum" }] }),
        []
      );
    } catch (err) {
      invalidColErr = err;
    }
    expect(invalidColErr).toBeInstanceOf(HttpError);
    expect((invalidColErr as HttpError).status).toBe(400);
    expect((invalidColErr as HttpError).message).not.toMatch(/SELECT|FROM|Binder|nonexistent_col/i);
  });

  test("handles 50,000-row dataset TS measure within default memory budgets", async () => {
    await db.exec(`
      CREATE TABLE orders_50k AS
      SELECT
        CASE WHEN i % 4 = 0 THEN 'North' WHEN i % 4 = 1 THEN 'South' WHEN i % 4 = 2 THEN 'East' ELSE 'West' END AS region,
        10.0::DOUBLE AS revenue,
        4.0::DOUBLE AS profit
      FROM range(1, 50001) t(i)
    `);
    await db.metadataExec(
      "INSERT INTO _bi_measures (id, name, table_name, kind, expression, format, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [
        "msr_50k_margin",
        "50k Margin",
        "orders_50k",
        "ts",
        'sum("revenue") > 0 ? (sum("profit") / sum("revenue")) * 100 : 0',
        "percent",
        "",
        now,
      ]
    );
    const defaultEngine = new VisualQueryEngine(db);
    const res = await defaultEngine.runVisualQuery(
      makeVisual({
        type: "kpi",
        tableName: "orders_50k",
        yFields: [{ field: "msr_50k_margin", agg: "measure" }],
      }),
      []
    );
    expect(res.rows).toEqual([{ y_0: 40 }]);
    expect(res.totalRows).toBe(1);
  });

  test("propagates 503 and 413 cleanly across REST, embed, Ask Data, and MCP entry points", async () => {
    const apiToken = randomToken();
    const mcpToken = randomToken();
    const envBackup = new Map(
      ["FAIR_BI_API_TOKEN", "FAIR_BI_MCP_TOKEN", "FAIR_BI_EMBED_SECRET", "FAIR_BI_DATA_KEY"].map((k) => [
        k,
        process.env[k],
      ])
    );
    Object.assign(process.env, {
      FAIR_BI_API_TOKEN: apiToken,
      FAIR_BI_MCP_TOKEN: mcpToken,
      FAIR_BI_EMBED_SECRET: randomToken(),
      FAIR_BI_DATA_KEY: randomToken(),
    });

    const app = await createFairBIServer({ dbPath: ":memory:", port: 0, seed: true, startScheduler: false });
    const base = `http://127.0.0.1:${app.server.port}`;

    try {
      // Seeded workspace queries (KPI, table, slicer, Ask Data) all pass within default budgets
      const post = (route: string, body: unknown, token = apiToken) =>
        fetch(base + route, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        });

      const askRes = await post("/api/ai/ask", { question: "Show total revenue" });
      expect(askRes.status).toBe(200);
      const askJson = await askRes.json();
      expect(askJson.data.rows.length).toBe(1);

      const slicerRes = await post("/api/slicers/values", { tableName: "sales_enriched", column: "region" });
      expect(slicerRes.status).toBe(200);

      // Add an oversized table and verify 413 propagates cleanly through REST, embed, and MCP
      await app.db.exec(`
        CREATE TABLE huge_table AS
        SELECT 'H' || i AS id, repeat('Z', 3000000) AS blob_col FROM range(1, 3) t(i)
      `);
      await app.db.metadataExec(
        "INSERT INTO _bi_datasets (name, display_name, source_type, query_id, row_count, columns_json, updated_at) VALUES (?, ?, 'seed', NULL, 2, ?, ?)",
        ["huge_table", "Huge Table", JSON.stringify([{ name: "id", type: "VARCHAR", nullable: true }, { name: "blob_col", type: "VARCHAR", nullable: true }]), now]
      );

      const hugeVisual: VisualConfig = {
        id: "vis_huge",
        pageId: "pg_huge",
        title: "Huge Table",
        type: "table",
        tableName: "huge_table",
        x: 0,
        y: 0,
        w: 6,
        h: 4,
        yFields: [{ field: "id", agg: "count" }],
        limit: 10,
      };
      const restHuge = await post("/api/visuals/query", { visual: hugeVisual, filters: [] });
      expect(restHuge.status).toBe(413);

      const hugeSlicer = await post("/api/slicers/values", { tableName: "huge_table", column: "blob_col" });
      expect(hugeSlicer.status).toBe(413);

      // Embed token path returns 413 for oversized visual and slicer
      const rptRes = await post("/api/reports", {
        name: "Huge Embed Report",
        pages: [
          {
            id: "pg_huge",
            reportId: "rpt_huge",
            name: "Main",
            orderIndex: 0,
            slicers: [{ id: "slc_huge", pageId: "pg_huge", label: "Blob", tableName: "huge_table", column: "blob_col", mode: "dropdown" }],
            visuals: [hugeVisual],
          },
        ],
      });
      const { report } = await rptRes.json();
      const embedRes = await post("/api/security/embeds", {
        name: "Huge Embed",
        reportId: report.id,
        allowFilters: true,
      });
      const { embed } = await embedRes.json();

      const embedVis = await fetch(base + "/api/visuals/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ visualId: hugeVisual.id, embedToken: embed.token, filters: [] }),
      });
      expect(embedVis.status).toBe(413);

      const embedSlc = await fetch(base + "/api/slicers/values", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ slicerId: "slc_huge", embedToken: embed.token }),
      });
      expect(embedSlc.status).toBe(413);

      // MCP query_visual_data returns clean isError for 413
      const mcpHuge = await fetch(base + "/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${mcpToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "query_visual_data",
            arguments: { tableName: "huge_table", type: "table", yField: "id", agg: "count" },
          },
        }),
      });
      const mcpJson = await mcpHuge.json();
      expect(mcpJson.result.isError).toBe(true);
      expect(mcpJson.result.content[0].text).toContain("exceeds");
      expect(mcpJson.result.structuredContent).toEqual({ status: 413 });

      const { maxConcurrent, maxQueue } = DEFAULT_VISUAL_QUERY_LIMITS;
      const gate = Promise.withResolvers<void>();
      const pending = Promise.allSettled(Array.from({ length: maxConcurrent + maxQueue }, () =>
        app.visualEngine.runWithLimit(() => gate.promise)
      ));
      try {
        const restBusy = await post("/api/visuals/query", { visual: hugeVisual, filters: [] });
        expect(restBusy.status).toBe(503);
        expect(restBusy.headers.get("Retry-After")).toBe("1");

        const slicerBusy = await post("/api/slicers/values", { tableName: "sales_enriched", column: "region" });
        expect(slicerBusy.status).toBe(503);
        expect(slicerBusy.headers.get("Retry-After")).toBe("1");

        const askBusy = await post("/api/ai/ask", { question: "Show revenue by region" });
        expect(askBusy.status).toBe(503);
        expect(askBusy.headers.get("Retry-After")).toBe("1");

        const embedMetadata = await fetch(base + "/api/embed/" + embed.token);
        expect(embedMetadata.status).toBe(200);
        const embedBusy = await fetch(base + "/api/visuals/query", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ visualId: hugeVisual.id, embedToken: embed.token }),
        });
        expect(embedBusy.status).toBe(503);
        expect(embedBusy.headers.get("Retry-After")).toBe("1");
        const embedSlicerBusy = await fetch(base + "/api/slicers/values", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ slicerId: "slc_huge", embedToken: embed.token }),
        });
        expect(embedSlicerBusy.status).toBe(503);
        expect(embedSlicerBusy.headers.get("Retry-After")).toBe("1");

        const alertBusy = await post("/api/alerts/evaluate", {});
        expect(alertBusy.status).toBe(503);
        expect(alertBusy.headers.get("Retry-After")).toBe("1");

        const mcpAskBusy = await fetch(base + "/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${mcpToken}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "ask_data", arguments: { question: "Show revenue by region" } },
          }),
        });
        const mcpAskJson = await mcpAskBusy.json();
        expect(mcpAskJson.result.isError).toBe(true);
        expect(mcpAskJson.result.content[0].text).toContain("queue is full");
        expect(mcpAskJson.result.structuredContent).toEqual({ status: 503, retryAfter: 1 });

        const mcpVisBusy = await fetch(base + "/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${mcpToken}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "query_visual_data",
              arguments: { tableName: "sales_enriched", type: "bar", xField: "region", yField: "revenue", agg: "sum" },
            },
          }),
        });
        const mcpVisJson = await mcpVisBusy.json();
        expect(mcpVisJson.result.isError).toBe(true);
        expect(mcpVisJson.result.content[0].text).toContain("queue is full");
        expect(mcpVisJson.result.structuredContent).toEqual({ status: 503, retryAfter: 1 });
      } finally {
        gate.resolve();
        await pending;
      }
    } finally {
      app.stop();
      for (const [k, v] of envBackup) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
