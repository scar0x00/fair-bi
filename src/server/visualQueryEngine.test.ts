import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { createFairBIServer } from "./index";
import { buildEChartsOption } from "../web/lib/echartsBuilder";
import type { Measure, RlsRule, VisualConfig } from "@shared/types";

const randomToken = () => randomBytes(32).toString("hex");

describe("KPI & Gauge visuals with TypeScript measures (issue #15)", () => {
  let app: Awaited<ReturnType<typeof createFairBIServer>>;
  let base: string;
  const apiToken = randomToken();
  const mcpToken = randomToken();
  const euToken = randomToken();
  const emptyScopeToken = randomToken();
  const roleEu = "role_issue15_eu";
  const roleNone = "role_issue15_none";
  const config = {
    FAIR_BI_API_TOKEN: apiToken,
    FAIR_BI_MCP_TOKEN: mcpToken,
    FAIR_BI_EMBED_SECRET: randomToken(),
    FAIR_BI_DATA_KEY: randomToken(),
    FAIR_BI_ROLE_TOKENS: JSON.stringify({
      [roleEu]: euToken,
      [roleNone]: emptyScopeToken,
    }),
  };
  const previous = new Map(Object.keys(config).map((key) => [key, process.env[key]]));
  const now = new Date().toISOString();

  // Fixture data designed so row 0 (revenue=100, profit=20 => 20% margin) is distinct from
  // every group and from the full aggregate:
  //   Total:      revenue=1000, profit=450 => margin = 45%
  //   EU:         revenue=400,  profit=140 => margin = 35%  (O1: 100/20, O2: 300/120)
  //   US:         revenue=600,  profit=310 => margin = 51.6667% (O3: 200/70, O4: 400/240)
  //   Hardware:   revenue=300,  profit=90  => margin = 30%  (O1: 100/20, O3: 200/70)
  //   Software:   revenue=700,  profit=360 => margin = 51.4286% (O2: 300/120, O4: 400/240)
  const fixtureRows = [
    { order_id: "O1", region: "EU", category: "Hardware", revenue: 100, profit: 20, rating: 4 },
    { order_id: "O2", region: "EU", category: "Software", revenue: 300, profit: 120, rating: null },
    { order_id: "O3", region: "US", category: "Hardware", revenue: 200, profit: 70, rating: 2 },
    { order_id: "O4", region: "US", category: "Software", revenue: 400, profit: 240, rating: 5 },
  ];

  const measures: Measure[] = [
    {
      id: "msr_i15_ts_rev",
      name: "Total Revenue (TS)",
      tableName: "kpi_orders",
      kind: "ts",
      expression: 'sum("revenue")',
      format: "currency",
      description: "",
      createdAt: now,
    },
    {
      id: "msr_i15_ts_margin",
      name: "Gross Margin % (TS)",
      tableName: "kpi_orders",
      kind: "ts",
      expression: 'sum("revenue") > 0 ? (sum("profit") / sum("revenue")) * 100 : 0',
      format: "percent",
      description: "",
      createdAt: now,
    },
    {
      id: "msr_i15_duck_rev",
      name: "Total Revenue (DuckDB)",
      tableName: "kpi_orders",
      kind: "duckdb",
      expression: "SUM(revenue)",
      format: "currency",
      description: "",
      createdAt: now,
    },
    {
      id: "msr_i15_duck_margin",
      name: "Gross Margin % (DuckDB)",
      tableName: "kpi_orders",
      kind: "duckdb",
      expression: "(SUM(profit) / NULLIF(SUM(revenue), 0)) * 100",
      format: "percent",
      description: "",
      createdAt: now,
    },
  ];

  function post(route: string, body: unknown, token?: string) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    return fetch(base + route, { method: "POST", headers, body: JSON.stringify(body) });
  }

  function mcpCall(name: string, args: object, token: string) {
    return fetch(base + "/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
  }

  function makeVisual(overrides: Partial<VisualConfig>): VisualConfig {
    return {
      id: "vis_i15",
      pageId: "pg_i15",
      title: "Test Visual",
      type: "kpi",
      tableName: "kpi_orders",
      x: 0,
      y: 0,
      w: 4,
      h: 2,
      yFields: [{ field: "msr_i15_ts_rev", agg: "measure" }],
      ...overrides,
    };
  }

  beforeAll(async () => {
    Object.assign(process.env, config);
    app = await createFairBIServer({ dbPath: ":memory:", port: 0, seed: false, startScheduler: false });
    base = `http://127.0.0.1:${app.server.port}`;

    await app.db.persistRowsToTable("kpi_orders", fixtureRows, { sourceType: "seed" });

    for (const m of measures) {
      await app.db.metadataExec(
        "INSERT INTO _bi_measures (id, name, table_name, kind, expression, format, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [m.id, m.name, m.tableName, m.kind, m.expression, m.format, m.description, m.createdAt]
      );
    }

    const euRules: RlsRule[] = [{ tableName: "kpi_orders", column: "region", operator: "eq", values: ["EU"] }];
    const noneRules: RlsRule[] = [{ tableName: "kpi_orders", column: "region", operator: "eq", values: ["ANTARCTICA"] }];

    await app.db.metadataExec(
      "INSERT INTO _bi_rls_roles (id, name, rules_json, created_at) VALUES (?, ?, ?, ?)",
      [roleEu, "EU Only", JSON.stringify(euRules), now]
    );
    await app.db.metadataExec(
      "INSERT INTO _bi_rls_roles (id, name, rules_json, created_at) VALUES (?, ?, ?, ?)",
      [roleNone, "No Matching Rows", JSON.stringify(noneRules), now]
    );
  });

  afterAll(() => {
    app?.stop();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test("KPI Card with TS measure aggregates ALL rows even when xField and legendField are set", async () => {
    const kpiNoX = await (
      await post("/api/visuals/query", { visual: makeVisual({ type: "kpi" }), filters: [] }, apiToken)
    ).json();
    const kpiWithX = await (
      await post(
        "/api/visuals/query",
        { visual: makeVisual({ type: "kpi", xField: "order_id" }), filters: [] },
        apiToken
      )
    ).json();
    const kpiWithXAndLegend = await (
      await post(
        "/api/visuals/query",
        { visual: makeVisual({ type: "kpi", xField: "region", legendField: "category" }), filters: [] },
        apiToken
      )
    ).json();
    const kpiDuck = await (
      await post(
        "/api/visuals/query",
        {
          visual: makeVisual({
            type: "kpi",
            xField: "order_id",
            legendField: "category",
            yFields: [{ field: "msr_i15_duck_rev", agg: "measure" }],
          }),
          filters: [],
        },
        apiToken
      )
    ).json();

    // Must return total 1000 across all 4 rows — NEVER row 0's 100!
    expect(kpiNoX.rows).toEqual([{ y_0: 1000 }]);
    expect(kpiWithX.rows).toEqual([{ y_0: 1000 }]);
    expect(kpiWithX.totalRows).toBe(1);
    expect(kpiWithX.columns).toEqual(["y_0"]);
    expect(kpiWithXAndLegend.rows).toEqual([{ y_0: 1000 }]);
    expect(kpiWithXAndLegend.totalRows).toBe(1);
    expect(kpiWithXAndLegend.columns).toEqual(["y_0"]);
    expect(kpiDuck.rows).toEqual(kpiWithX.rows);

    // Ratio TS measure: (450 / 1000) * 100 = 45, NOT row 0's 20%
    const marginTs = await (
      await post(
        "/api/visuals/query",
        {
          visual: makeVisual({
            type: "kpi",
            xField: "order_id",
            legendField: "region",
            yFields: [{ field: "msr_i15_ts_margin", agg: "measure" }],
          }),
          filters: [],
        },
        apiToken
      )
    ).json();
    const marginDuck = await (
      await post(
        "/api/visuals/query",
        {
          visual: makeVisual({
            type: "kpi",
            xField: "order_id",
            yFields: [{ field: "msr_i15_duck_margin", agg: "measure" }],
          }),
          filters: [],
        },
        apiToken
      )
    ).json();
    expect(marginTs.rows).toEqual([{ y_0: 45 }]);
    expect(marginDuck.rows).toEqual([{ y_0: 45 }]);
  });

  test("Gauge with TS measure aggregates ALL rows even when xField and legendField are set", async () => {
    const gaugeVisual = makeVisual({
      type: "gauge",
      xField: "order_id",
      legendField: "category",
      yFields: [{ field: "msr_i15_ts_margin", agg: "measure" }],
      kpiTarget: 100,
    });
    const res = await (await post("/api/visuals/query", { visual: gaugeVisual, filters: [] }, apiToken)).json();
    expect(res.rows).toEqual([{ y_0: 45 }]);
    expect(res.totalRows).toBe(1);
    expect(res.columns).toEqual(["y_0"]);

    // Verify ECharts gauge option receives the full aggregate value (45), not row 0 (20)
    const option = buildEChartsOption(gaugeVisual, res.rows, measures);
    const gaugeSeries = (option.series as { data: { value: number }[] }[])[0];
    expect(gaugeSeries.data[0].value).toBe(45);
  });

  test("KPI and Gauge with TS measure + xField aggregate only matching rows under active filters", async () => {
    const filter = [{ tableName: "kpi_orders", column: "category", values: ["Software"] }];
    // Software rows: O2 (300/120) + O4 (400/240) => sum revenue = 700, margin = (360/700)*100 = 51.4286
    const kpiFiltered = await (
      await post(
        "/api/visuals/query",
        {
          visual: makeVisual({
            type: "kpi",
            xField: "order_id",
            legendField: "region",
            yFields: [{ field: "msr_i15_ts_rev", agg: "measure" }],
          }),
          filters: filter,
        },
        apiToken
      )
    ).json();
    expect(kpiFiltered.rows).toEqual([{ y_0: 700 }]);
    expect(kpiFiltered.totalRows).toBe(1);
    expect(kpiFiltered.appliedFilters).toHaveLength(1);

    const gaugeFiltered = await (
      await post(
        "/api/visuals/query",
        {
          visual: makeVisual({
            type: "gauge",
            xField: "region",
            yFields: [{ field: "msr_i15_ts_margin", agg: "measure" }],
          }),
          filters: filter,
        },
        apiToken
      )
    ).json();
    expect(gaugeFiltered.rows).toEqual([{ y_0: 51.4286 }]);
    expect(gaugeFiltered.totalRows).toBe(1);
  });

  test("KPI and Gauge with TS measure + xField enforce RLS and aggregate only authorized rows", async () => {
    // EU role sees O1 (100/20) + O2 (300/120) => revenue = 400, margin = 35%
    const kpiRls = await (
      await post(
        "/api/visuals/query",
        {
          visual: makeVisual({
            type: "kpi",
            xField: "order_id",
            legendField: "category",
            yFields: [{ field: "msr_i15_ts_rev", agg: "measure" }],
          }),
          filters: [],
        },
        euToken
      )
    ).json();
    expect(kpiRls.rows).toEqual([{ y_0: 400 }]);
    expect(kpiRls.totalRows).toBe(1);

    const gaugeRls = await (
      await post(
        "/api/visuals/query",
        {
          visual: makeVisual({
            type: "gauge",
            xField: "category",
            yFields: [{ field: "msr_i15_ts_margin", agg: "measure" }],
          }),
          filters: [],
        },
        euToken
      )
    ).json();
    expect(gaugeRls.rows).toEqual([{ y_0: 35 }]);
    expect(gaugeRls.totalRows).toBe(1);

    // RLS role matching 0 rows returns clean single zero row, matching DuckDB semantics
    const kpiEmptyRls = await (
      await post(
        "/api/visuals/query",
        {
          visual: makeVisual({
            type: "kpi",
            xField: "order_id",
            yFields: [{ field: "msr_i15_ts_margin", agg: "measure" }],
          }),
          filters: [],
        },
        emptyScopeToken
      )
    ).json();
    expect(kpiEmptyRls.rows).toEqual([{ y_0: 0 }]);
    expect(kpiEmptyRls.totalRows).toBe(1);
  });

  test("KPI and Gauge with TS measure handle empty filtered result sets cleanly", async () => {
    const emptyFilter = [{ tableName: "kpi_orders", column: "region", values: ["NO_SUCH_REGION"] }];

    for (const type of ["kpi", "gauge"] as const) {
      const tsRes = await (
        await post(
          "/api/visuals/query",
          {
            visual: makeVisual({
              type,
              xField: "order_id",
              legendField: "category",
              yFields: [{ field: "msr_i15_ts_margin", agg: "measure" }],
            }),
            filters: emptyFilter,
          },
          apiToken
        )
      ).json();
      const duckRes = await (
        await post(
          "/api/visuals/query",
          {
            visual: makeVisual({
              type,
              xField: "order_id",
              yFields: [{ field: "msr_i15_duck_margin", agg: "measure" }],
            }),
            filters: emptyFilter,
          },
          apiToken
        )
      ).json();

      expect(tsRes.rows).toEqual([{ y_0: 0 }]);
      expect(tsRes.totalRows).toBe(1);
      expect(tsRes.columns).toEqual(["y_0"]);
      expect(tsRes.rows).toEqual(duckRes.rows);
    }
  });

  test("handles mixed TS measure + regular aggregate fields and rejects mixing TS + DuckDB measures", async () => {
    // Rejects mixing TS measure and DuckDB measure
    const mixedLang = await post(
      "/api/visuals/query",
      {
        visual: makeVisual({
          type: "kpi",
          xField: "region",
          yFields: [
            { field: "msr_i15_ts_rev", agg: "measure" },
            { field: "msr_i15_duck_rev", agg: "measure" },
          ],
        }),
        filters: [],
      },
      apiToken
    );
    expect(mixedLang.status).toBe(400);

    // TS measure + regular column aggregations aggregate all rows into one single row (skipping nulls)
    // rating values are [4, null, 2, 5] => avg = 11/3, min = 2, max = 5, count = 3, count_distinct = 3
    const mixedRegular = await (
      await post(
        "/api/visuals/query",
        {
          visual: makeVisual({
            type: "kpi",
            xField: "order_id",
            yFields: [
              { field: "msr_i15_ts_rev", agg: "measure" },
              { field: "rating", agg: "min" },
              { field: "rating", agg: "max" },
              { field: "rating", agg: "count" },
              { field: "rating", agg: "count_distinct" },
            ],
          }),
          filters: [],
        },
        apiToken
      )
    ).json();
    expect(mixedRegular.rows).toEqual([{ y_0: 1000, y_1: 2, y_2: 5, y_3: 3, y_4: 3 }]);
    expect(mixedRegular.totalRows).toBe(1);
  });

  test("non-KPI/Gauge visuals (bar, column, line) with TS measure and xField still group normally", async () => {
    for (const type of ["bar", "column", "line"] as const) {
      const grouped = await (
        await post(
          "/api/visuals/query",
          {
            visual: makeVisual({
              type,
              xField: "region",
              sortBy: "x_asc",
              yFields: [{ field: "msr_i15_ts_rev", agg: "measure" }],
            }),
            filters: [],
          },
          apiToken
        )
      ).json();
      expect(grouped.rows).toEqual([
        { x: "EU", y_0: 400 },
        { x: "US", y_0: 600 },
      ]);
      expect(grouped.totalRows).toBe(2);
    }

    // Grouped visual with legendField splits by both xField and legendField
    const split = await (
      await post(
        "/api/visuals/query",
        {
          visual: makeVisual({
            type: "column",
            xField: "region",
            legendField: "category",
            sortBy: "y_desc",
            yFields: [{ field: "msr_i15_ts_rev", agg: "measure" }],
          }),
          filters: [],
        },
        apiToken
      )
    ).json();
    expect(split.rows).toEqual([
      { x: "US", series: "Software", y_0: 400 },
      { x: "EU", series: "Software", y_0: 300 },
      { x: "US", series: "Hardware", y_0: 200 },
      { x: "EU", series: "Hardware", y_0: 100 },
    ]);

    // Grouped visual with empty filter returns 0 rows
    const emptyGrouped = await (
      await post(
        "/api/visuals/query",
        {
          visual: makeVisual({
            type: "bar",
            xField: "region",
            yFields: [{ field: "msr_i15_ts_rev", agg: "measure" }],
          }),
          filters: [{ tableName: "kpi_orders", column: "region", values: ["MISSING"] }],
        },
        apiToken
      )
    ).json();
    expect(emptyGrouped.rows).toEqual([]);
    expect(emptyGrouped.totalRows).toBe(0);
  });

  test("MCP query_visual_data and add_or_update_visual handle KPI and Gauge visuals cleanly", async () => {
    // MCP query_visual_data with KPI & Gauge + TS measure + stale xField/legendField
    for (const type of ["kpi", "gauge"] as const) {
      const mcpRes = await (
        await mcpCall(
          "query_visual_data",
          {
            tableName: "kpi_orders",
            type,
            xField: "order_id",
            legendField: "category",
            yField: "msr_i15_ts_rev",
            agg: "measure",
          },
          mcpToken
        )
      ).json();
      const parsed = JSON.parse(mcpRes.result.content[0].text);
      expect(parsed.rows).toEqual([{ y_0: 1000 }]);
      expect(parsed.totalRows).toBe(1);
    }

    // MCP add_or_update_visual clears xField & legendField for KPI/Gauge
    const createdRpt = await (
      await post("/api/reports", { name: "MCP Scalar Test" }, apiToken)
    ).json();
    const addRes = await (
      await mcpCall(
        "add_or_update_visual",
        {
          reportId: createdRpt.report.id,
          title: "Total Revenue KPI",
          type: "kpi",
          tableName: "kpi_orders",
          xField: "order_id",
          legendField: "region",
          yField: "msr_i15_ts_rev",
          agg: "measure",
        },
        mcpToken
      )
    ).json();
    const savedVisual = JSON.parse(addRes.result.content[0].text).visual as VisualConfig;
    expect(savedVisual.xField).toBeUndefined();
    expect(savedVisual.legendField).toBeUndefined();
  });
});
