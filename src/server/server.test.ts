import { describe, expect, test, afterAll } from "bun:test";
import { randomBytes } from "node:crypto";
import { createFairBIServer } from "./index";

describe("Fair BI backend (DuckDB + Bun TS Query Engine)", () => {
  let app: Awaited<ReturnType<typeof createFairBIServer>>;
  let baseUrl = "";
  const previousDataKey = process.env.FAIR_BI_DATA_KEY;

  afterAll(() => {
    app?.stop();
    if (previousDataKey === undefined) delete process.env.FAIR_BI_DATA_KEY;
    else process.env.FAIR_BI_DATA_KEY = previousDataKey;
  });

  test("boots with DuckDB, seeds demo workspace, and runs TS queries in Bun", async () => {
    process.env.FAIR_BI_DATA_KEY = randomBytes(32).toString("hex");
    app = await createFairBIServer({ dbPath: ":memory:", port: 0, seed: true });
    baseUrl = `http://127.0.0.1:${app.server.port}`;

    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { status: string; tableCount: number };
    expect(health.status).toBe("ok");
    expect(health.tableCount).toBeGreaterThanOrEqual(7); // 3 raw + 4 persisted TS queries

    const dsRes = await fetch(`${baseUrl}/api/datasets`);
    const dsData = (await dsRes.json()) as { datasets: { name: string; rowCount: number }[] };
    const sales = dsData.datasets.find((d) => d.name === "sales_enriched");
    expect(sales).toBeDefined();
    expect(sales!.rowCount).toBeGreaterThan(300);
  }, 20_000);

  test("executes a custom TypeScript query in Bun and persists results to DuckDB", async () => {
    const res = await fetch(`${baseUrl}/api/queries/run-adhoc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        targetTable: "regional_summary_test",
        persist: true,
        code: `
          import type { QueryContext } from "fair-bi/query";
          export default async function query(ctx: QueryContext) {
            const df = await ctx.df("sales_enriched");
            console.log("Loaded rows:", df.count());
            return df.groupBy("region", (rows) => ({
              orders: rows.length,
              total_rev: ctx.math.round(ctx.math.sum(rows.map((r) => Number(r.revenue))), 2),
            })).sortBy("total_rev", "desc");
          }
        `,
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { status: string; rowCount: number; targetTable: string; logs: string[]; previewRows: Record<string, unknown>[] };
    };
    expect(body.result.status).toBe("success");
    expect(body.result.rowCount).toBe(4);
    expect(body.result.targetTable).toBe("regional_summary_test");
    expect(body.result.logs.some((l) => l.includes("Loaded rows:"))).toBe(true);

    // Verify persisted table is queryable via dataset rows endpoint
    const rowsRes = await fetch(`${baseUrl}/api/datasets/regional_summary_test/rows`);
    const rowsBody = (await rowsRes.json()) as { rows: Record<string, unknown>[] };
    expect(rowsBody.rows.length).toBe(4);
  });

  test("runs visual queries with TypeScript measures and cross-filtering", async () => {
    const resAll = await fetch(`${baseUrl}/api/visuals/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        visual: {
          id: "vis_test_kpi",
          pageId: "pg_1",
          title: "Margin",
          type: "kpi",
          tableName: "sales_enriched",
          x: 0,
          y: 0,
          w: 3,
          h: 2,
          yFields: [{ field: "msr_gross_margin_pct", agg: "measure" }],
        },
        filters: [],
      }),
    });
    expect(resAll.status).toBe(200);
    const allData = (await resAll.json()) as { rows: { y_0: number }[] };
    expect(allData.rows[0].y_0).toBeGreaterThan(30);
    expect(allData.rows[0].y_0).toBeLessThan(80);

    // Filtered by region
    const resFiltered = await fetch(`${baseUrl}/api/visuals/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        visual: {
          id: "vis_test_bar",
          pageId: "pg_1",
          title: "By Category",
          type: "bar",
          tableName: "sales_enriched",
          x: 0,
          y: 0,
          w: 6,
          h: 4,
          xField: "category",
          yFields: [{ field: "revenue", agg: "sum" }],
        },
        filters: [{ tableName: "sales_enriched", column: "region", values: ["Europe"] }],
      }),
    });
    expect(resFiltered.status).toBe(200);
    const filteredData = (await resFiltered.json()) as { rows: { x: string; y_0: number }[]; appliedFilters: unknown[] };
    expect(filteredData.rows.length).toBeGreaterThan(0);
    expect(filteredData.appliedFilters.length).toBe(1);
  });

  test("imports CSV into DuckDB and profiles columns", async () => {
    const csv = `city,visitors,conversion_rate\nLondon,1200,0.042\nBerlin,950,0.051\nTokyo,1540,0.039`;
    const imp = await fetch(`${baseUrl}/api/datasets/import`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "web_traffic_csv", format: "csv", content: csv }),
    });
    expect(imp.status).toBe(201);

    const prof = await fetch(`${baseUrl}/api/datasets/web_traffic_csv/profile`);
    const profBody = (await prof.json()) as { profile: { name: string; distinctCount: number }[] };
    expect(profBody.profile.length).toBe(3);
    expect(profBody.profile.find((p) => p.name === "city")?.distinctCount).toBe(3);
  });

  test("serves full Model Context Protocol over Streamable HTTP (/mcp)", async () => {
    const mcpPost = async (method: string, params: Record<string, unknown> = {}) => {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { result?: Record<string, unknown>; error?: unknown };
    };

    const listRes = await mcpPost("tools/list");
    const tools = (listRes.result?.tools ?? []) as { name: string }[];
    expect(tools.length).toBeGreaterThanOrEqual(18);
    expect(tools.some((t) => t.name === "run_ts_query")).toBe(true);
    expect(tools.some((t) => t.name === "add_or_update_visual")).toBe(true);

    const callRes = await mcpPost("tools/call", {
      name: "run_sql",
      arguments: { sql: "SELECT region, COUNT(*) AS cnt FROM sales_enriched GROUP BY region" },
    });
    const content = (callRes.result?.content ?? []) as { text: string }[];
    const parsed = JSON.parse(content[0].text) as { rows: unknown[] };
    expect(parsed.rows.length).toBe(4);

    // Check lineage & alerts & bookmarks endpoints
    const lineageRes = await fetch(`${baseUrl}/api/lineage`);
    const lineageBody = (await lineageRes.json()) as { lineage: { nodes: unknown[]; edges: unknown[] } };
    expect(lineageBody.lineage.nodes.length).toBeGreaterThan(10);
    expect(lineageBody.lineage.edges.length).toBeGreaterThan(10);

    const rptsRes = await fetch(`${baseUrl}/api/reports`);
    const rptsBody = (await rptsRes.json()) as { reports: unknown[] };
    expect(rptsBody.reports.length).toBe(3);

    const mcpInfoRes = await fetch(`${baseUrl}/api/mcp/info`);
    const mcpInfo = (await mcpInfoRes.json()) as { logs: unknown[] };
    expect(mcpInfo.logs.length).toBeGreaterThanOrEqual(1);
  });

  test("enforces RLS roles, signed embed links, Ask Data NL, and external connectors", async () => {
    // 1. RLS Role enforcement (Europe Regional Lead)
    const unrestricted = (await (
      await fetch(`${baseUrl}/api/visuals/query`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          visual: {
            id: "v1",
            pageId: "p1",
            title: "Rev",
            type: "kpi",
            tableName: "sales_enriched",
            x: 0,
            y: 0,
            w: 3,
            h: 2,
            yFields: [{ field: "revenue", agg: "sum" }],
          },
          filters: [],
        }),
      })
    ).json()) as { rows: { y_0: number }[] };

    const euOnly = (await (
      await fetch(`${baseUrl}/api/visuals/query`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          visual: {
            id: "v1",
            pageId: "p1",
            title: "Rev",
            type: "kpi",
            tableName: "sales_enriched",
            x: 0,
            y: 0,
            w: 3,
            h: 2,
            yFields: [{ field: "revenue", agg: "sum" }],
          },
          filters: [],
          roleId: "role_eu_lead",
        }),
      })
    ).json()) as { rows: { y_0: number }[] };

    expect(euOnly.rows[0].y_0).toBeGreaterThan(0);
    expect(euOnly.rows[0].y_0).toBeLessThan(unrestricted.rows[0].y_0);

    // Slicer values under RLS should only return Europe
    const slicerRes = (await (
      await fetch(`${baseUrl}/api/slicers/values`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tableName: "sales_enriched", column: "region", roleId: "role_eu_lead" }),
      })
    ).json()) as { values: string[] };
    expect(slicerRes.values).toEqual(["Europe"]);

    // 2. Signed Embed Link locked to RLS role
    const embCreate = (await (
      await fetch(`${baseUrl}/api/security/embeds`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "EU Board Share", reportId: "rpt_verdant_exec", roleId: "role_eu_lead" }),
      })
    ).json()) as { embed: { token: string } };
    expect(embCreate.embed.token).toStartWith("fbi_");

    const embResolved = (await (await fetch(`${baseUrl}/api/embed/${embCreate.embed.token}`)).json()) as {
      report: { id: string };
      role: { id: string };
    };
    expect(embResolved.report.id).toBe("rpt_verdant_exec");
    expect(embResolved.role.id).toBe("role_eu_lead");

    // 3. Ask Data NL engine + LiteLLM settings save
    const askRes = (await (
      await fetch(`${baseUrl}/api/ai/ask`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "Show monthly revenue trend" }),
      })
    ).json()) as { mode: string; visual: { type: string }; data: { rows: unknown[] } };
    expect(askRes.mode).toBe("local");
    expect(askRes.visual.type).toBe("line");
    expect(askRes.data.rows.length).toBe(12);

    const cfgRes = (await (
      await fetch(`${baseUrl}/api/ai/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "litellm", baseUrl: "https://gateway.example.test/v1", model: "claude-3-7-sonnet" }),
      })
    ).json()) as { settings: { provider: string; model: string } };
    expect(cfgRes.settings.provider).toBe("litellm");
    expect(cfgRes.settings.model).toBe("claude-3-7-sonnet");

    // 4. External Connectors CRUD
    const conRes = (await (
      await fetch(`${baseUrl}/api/connectors`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Test rates",
          type: "http_json",
          targetTable: "test_rates",
          config: { url: "https://rates.example.test/rates", jsonPath: "results" },
        }),
      })
    ).json()) as { connector: { id: string; type: string } };
    expect(conRes.connector.type).toBe("http_json");
  });
});
