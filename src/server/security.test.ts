import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DuckDBInstance } from "@duckdb/node-api";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { securityConfig } from "./access";
import { createFairBIServer } from "./index";
import { FairBIDatabase } from "./db/duckdb";
import { compileDuckDbMeasure, evalTsMeasure } from "./engine/measureExpression";
import { extractJsonPath } from "./engine/connectors";
import { publicAddress, safeFetch } from "./engine/safeFetch";
import { csvCell } from "@shared/csv";
import { buildEChartsOption } from "../web/lib/echartsBuilder";
import type { Report, VisualConfig } from "@shared/types";

const randomToken = () => randomBytes(32).toString("hex");

describe("Authenticated workspace", () => {
  let app: Awaited<ReturnType<typeof createFairBIServer>>;
  let base: string;
  const apiToken = randomToken();
  const mcpToken = randomToken();
  const viewer = randomToken();
  const roleId = "role_test_viewer";
  const config = {
    FAIR_BI_API_TOKEN: apiToken, FAIR_BI_MCP_TOKEN: mcpToken, FAIR_BI_EMBED_SECRET: randomToken(),
    FAIR_BI_DATA_KEY: randomToken(), FAIR_BI_ROLE_TOKENS: JSON.stringify({ [roleId]: viewer }),
    FAIR_BI_ALLOWED_ORIGINS: "https://studio.example.test",
    FAIR_BI_EMBED_FRAME_ORIGINS: "https://portal.example.test",
  };
  const previous = new Map(Object.keys(config).map((key) => [key, process.env[key]]));
  const visual: VisualConfig = {
    id: "vis_quarters", pageId: "page_overview", title: "Quarters", type: "table",
    tableName: "quarters", yFields: [], x: 0, y: 0, w: 6, h: 4,
  };
  const now = new Date().toISOString();
  const report: Report = {
    id: "report_quarters", name: "Quarterly report", description: "", createdAt: now, updatedAt: now,
    pages: [{
      id: visual.pageId, reportId: "report_quarters", name: "Overview", orderIndex: 0,
      visuals: [visual], slicers: [{ id: "slicer_region", pageId: visual.pageId, tableName: "quarters", column: "region", label: "Region", mode: "chips" }],
    }],
  };

  function fetchPath(route: string, init: RequestInit = {}, token?: string) {
    const headers = new Headers(init.headers);
    if (init.body !== undefined) headers.set("content-type", "application/json");
    if (token) headers.set("authorization", `Bearer ${token}`);
    return fetch(base + route, { ...init, headers });
  }

  const post = (route: string, input: unknown, token?: string) =>
    fetchPath(route, { method: "POST", body: JSON.stringify(input) }, token);
  const rpc = (name: string, args: object, token?: string, origin?: string) =>
    fetchPath("/mcp", {
      method: "POST",
      headers: { accept: "application/json, text/event-stream", ...(origin ? { origin } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }, token);

  beforeAll(async () => {
    Object.assign(process.env, config);
    app = await createFairBIServer({ dbPath: ":memory:", port: 0, seed: false, startScheduler: false });
    base = `http://127.0.0.1:${app.server.port}`;
    await app.db.persistRowsToTable("quarters", [{ region: "EU", revenue: 12 }, { region: "US", revenue: 30 }], { sourceType: "seed" });
    await app.db.persistRowsToTable("other", [{ region: "EU", revenue: 55 }], { sourceType: "seed" });
    await app.db.metadataExec(
      "INSERT INTO _bi_rls_roles (id, name, rules_json, created_at) VALUES (?, ?, ?, ?)",
      [roleId, "Quarter viewer", JSON.stringify([{ tableName: "quarters", column: "region", operator: "eq", values: ["EU"] }]), now]
    );
    const created = await post("/api/reports", report, apiToken);
    expect(created.status).toBe(201);
  });

  afterAll(() => {
    app?.stop();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test("guards protected API and MCP and authenticates a scoped browser session", async () => {
    expect((await fetchPath("/api/health")).status).toBe(200);
    expect((await fetchPath("/api/reports")).status).toBe(401);
    expect((await post("/api/visuals/query", { visual })).status).toBe(401);
    expect((await post("/api/mcp/test-tool", { toolName: "list_reports" })).status).toBe(401);
    expect((await rpc("list_reports", {})).status).toBe(401);
    expect((await rpc("list_reports", {}, apiToken)).status).toBe(401);
    expect((await rpc("list_reports", {}, mcpToken)).status).toBe(200);
    const testTool = await post("/api/mcp/test-tool", { toolName: "list_reports" }, apiToken);
    expect((await testTool.json()).ok).toBe(true);

    const session = await fetchPath("/session", { method: "POST" }, viewer);
    expect(session.status).toBe(200);
    const cookie = session.headers.get("set-cookie")!;
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    const headers = { cookie: cookie.split(";")[0] };
    expect(await (await fetchPath("/session", { headers })).json()).toMatchObject({ permission: "viewer", restricted: true });
    expect((await fetchPath("/api/datasets", { headers })).status).toBe(403);
    expect((await fetchPath("/session", { headers, method: "DELETE" })).status).toBe(204);
    expect((await fetchPath("/session", { headers })).status).toBe(401);
  });

  test("checks request origin and applies security headers", async () => {
    const disallowed = "https://unapproved.example.test";
    expect((await rpc("list_reports", {}, mcpToken, disallowed)).status).toBe(403);
    expect((await fetchPath("/api/reports", {
      method: "POST", headers: { origin: disallowed }, body: JSON.stringify({ name: "New report" }),
    }, apiToken)).status).toBe(403);
    const allowed = await fetchPath("/api/reports", { headers: { origin: "https://studio.example.test" } }, apiToken);
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://studio.example.test");
    const web = await fetchPath("/");
    expect(web.headers.get("referrer-policy")).toBe("no-referrer");
    expect(web.headers.get("x-content-type-options")).toBe("nosniff");
    expect(web.headers.get("x-frame-options")).toBe("DENY");
    expect(web.headers.get("content-security-policy")).toContain("script-src 'self'");
  });

  test("scopes visual and MCP reads to authenticated role rules", async () => {
    const res = await post("/api/visuals/query", { visual }, viewer);
    expect(res.status).toBe(200);
    expect((await res.json()).rows).toEqual([{ region: "EU", revenue: "12" }]);
    expect((await post("/api/visuals/query", { visual: { ...visual, tableName: "other" } }, viewer)).status).toBe(403);
    expect((await post("/api/sql", { sql: "SELECT 1" }, viewer)).status).toBe(403);
    expect((await post("/api/bookmarks", { reportId: report.id, pageId: visual.pageId, name: "EU", filters: [] }, viewer)).status).toBe(403);
    const tool = await rpc("query_visual_data", { tableName: "quarters", agg: "sum", type: "kpi", yField: "revenue" }, viewer);
    const result = await tool.json();
    expect(JSON.parse(result.result.content[0].text).rows).toEqual([{ y_0: 12 }]);
    const sql = await rpc("run_sql", { sql: "SELECT 1" }, viewer);
    expect((await sql.json()).result.isError).toBe(true);

    await app.db.metadataExec("UPDATE _bi_rls_roles SET rules_json = ? WHERE id = ?", [
      JSON.stringify([{ tableName: "quarters", column: "region", operator: "in", values: [] }]), roleId,
    ]);
    try {
      const empty = await post("/api/visuals/query", { visual }, viewer);
      expect(empty.status).toBe(200);
      expect((await empty.json()).rows).toEqual([]);
    } finally {
      await app.db.metadataExec("UPDATE _bi_rls_roles SET rules_json = ? WHERE id = ?", [
        JSON.stringify([{ tableName: "quarters", column: "region", operator: "eq", values: ["EU"] }]), roleId,
      ]);
    }
  });

  test("binds embedded visual and slicer IDs and verifies stored signature claims", async () => {
    const res = await post("/api/security/embeds", { name: "Quarter share", reportId: report.id, roleId, allowFilters: false }, apiToken);
    expect(res.status).toBe(201);
    const embed = (await res.json()).embed;
    const result = await post("/api/visuals/query", { visualId: visual.id, embedToken: embed.token });
    expect((await result.json()).rows).toEqual([{ region: "EU", revenue: "12" }]);
    expect((await post("/api/visuals/query", { visualId: "another_report_visual", embedToken: embed.token })).status).toBe(403);
    expect((await post("/api/visuals/query", { visualId: visual.id, embedToken: embed.token,
      filters: [{ tableName: "quarters", column: "region", values: ["EU"] }] })).status).toBe(403);
    expect((await post("/api/slicers/values", { slicerId: "slicer_region", embedToken: embed.token })).status).toBe(403);
    expect((await fetchPath(`/embed/${embed.token}`)).headers.get("content-security-policy")).toContain("https://portal.example.test");

    const second = (await (await post("/api/security/embeds", { name: "Interactive share", reportId: report.id, roleId }, apiToken)).json()).embed;
    const scoped = await post("/api/slicers/values", { slicerId: "slicer_region", embedToken: second.token });
    expect(await scoped.json()).toEqual({ values: ["EU"] });
    expect((await post("/api/slicers/values", { slicerId: "another_report_slicer", embedToken: second.token })).status).toBe(403);

    // The token is still the same, but the persisted claims no longer match the HMAC.
    await app.db.metadataExec("UPDATE _bi_embeds SET expires_at = ? WHERE id = ?", [new Date(Date.now() + 86_400_000).toISOString(), embed.id]);
    expect((await fetchPath(`/api/embed/${embed.token}`)).status).toBe(404);
  });

  test("validates analytical queries, measure input and visual limits", async () => {
    const select = await post("/api/sql", { sql: "WITH q AS (SELECT 'a;b' AS label) SELECT * FROM q" }, apiToken);
    expect((await select.json()).rows).toEqual([{ label: "a;b" }]);
    expect((await post("/api/sql", { sql: "SELECT 1; SELECT 2" }, apiToken)).status).toBe(400);
    expect((await post("/api/sql", { sql: "SELECT * FROM _bi_settings" }, apiToken)).status).toBe(400);
    expect((await post("/api/sql", { sql: "SELECT current_setting('secret_directory')" }, apiToken)).status).toBe(400);
    expect((await post("/api/visuals/query", { visual: { ...visual, limit: 0 } }, apiToken)).status).toBe(400);
    expect((await post("/api/measures", { name: "Rows", tableName: "quarters", kind: "ts", expression: "rows.length" }, apiToken)).status).toBe(400);
    expect((await post("/api/datasets/import", { name: "invalid", format: "json", content: [1] }, apiToken)).status).toBe(400);

    await app.db.persistRowsToTable("search_labels", [{ label: "with_underscore" }, { label: "without" }], { sourceType: "seed" });
    const response = await fetchPath("/api/datasets/search_labels/rows?search=_", {}, apiToken);
    expect((await response.json()).rows).toEqual([{ label: "with_underscore" }]);
  });

  test("streams validated exports and neutralizes spreadsheet formulas", async () => {
    await app.db.persistRowsToTable("sheet_export", [{ "=header": "+item", description: "one, two" }], { sourceType: "seed" });
    const csv = await fetchPath("/api/datasets/sheet_export/export", {}, apiToken);
    expect(csv.status).toBe(200);
    expect(await csv.text()).toBe("'=header,description\r\n'+item,\"one, two\"\r\n");
    const json = await fetchPath("/api/datasets/sheet_export/export?format=json", {}, apiToken);
    expect(await json.json()).toEqual([{ "=header": "+item", description: "one, two" }]);
  });

  test("encrypts credentials, redacts API and MCP reads, and clears a key when AI destination changes", async () => {
    const secret = randomToken();
    const setting = (data: unknown) => fetchPath("/api/ai/settings", { method: "PUT", body: JSON.stringify(data) }, apiToken);
    expect((await setting({ provider: "openai", baseUrl: "https://ai.example.test/v1", apiKey: secret })).status).toBe(200);
    const raw = await app.db.metadataOne<{ value_json: string }>("SELECT value_json FROM _bi_settings WHERE key = 'ai_config'");
    expect(raw?.value_json.includes(secret)).toBe(false);
    expect((await setting({ baseUrl: "http://unapproved.example.test/v1" })).status).toBe(400);
    const changed = await setting({ baseUrl: "https://other-ai.example.test/v1" });
    expect((await changed.json()).settings.hasApiKey).toBe(false);
    expect((await setting({ apiKey: secret })).status).toBe(200);
    const provider = await setting({ provider: "openrouter" });
    expect((await provider.json()).settings.hasApiKey).toBe(false);

    const connector = await post("/api/connectors", {
      name: "Example feed", type: "http_json", targetTable: "feed",
      config: { url: "https://data.example.test/api", authHeader: `Bearer ${secret}` },
    }, apiToken);
    expect(connector.status).toBe(201);
    expect((await connector.json()).connector.config).toEqual({ url: "https://data.example.test", hasSecret: true });
    const configs = await app.db.metadataQuery<{ config_json: string }>("SELECT config_json FROM _bi_connectors");
    expect(configs[0].config_json.startsWith("enc:v1:")).toBe(true);
    expect(configs[0].config_json.includes(secret)).toBe(false);
    const listed = await rpc("list_connectors", {}, mcpToken);
    expect((await listed.text()).includes(secret)).toBe(false);
  });

  test("runs the query SDK with bounded analytical access and no host globals", async () => {
    const result = await post("/api/queries/run-adhoc", {
      targetTable: "runtime_features", persist: false,
      code: `export default async (ctx) => [{ supported: (await ctx.sql("SELECT 1 AS value"))[0].value, bun: typeof Bun, process: typeof process, fetch: typeof fetch }]`,
    }, apiToken);
    expect(result.status).toBe(200);
    expect((await result.json()).result.previewRows).toEqual([{ supported: 1, bun: "undefined", process: "undefined", fetch: "undefined" }]);
  });
});

test("requires all credentials for non-loopback operation", () => {
  const keep = process.env.FAIR_BI_MCP_TOKEN;
  try {
    delete process.env.FAIR_BI_MCP_TOKEN;
    expect(() => securityConfig("0.0.0.0")).toThrow("FAIR_BI_");
    process.env.FAIR_BI_MCP_TOKEN = "short";
    expect(() => securityConfig("127.0.0.1")).toThrow("FAIR_BI_MCP_TOKEN");
  } finally {
    if (keep === undefined) delete process.env.FAIR_BI_MCP_TOKEN;
    else process.env.FAIR_BI_MCP_TOKEN = keep;
  }
});

test("migrates a legacy file into independent catalogs and locks analytical configuration", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fair-bi-migration-"));
  const file = path.join(dir, "legacy.duckdb");
  const legacy = await DuckDBInstance.create(file);
  const conn = await legacy.connect();
  await conn.run("CREATE TABLE quarters AS SELECT 'EU' AS region; CREATE TABLE _bi_settings (key VARCHAR PRIMARY KEY, value_json VARCHAR, updated_at VARCHAR); INSERT INTO _bi_settings VALUES ('example', '{}', '2026-12-31')");
  conn.closeSync();
  legacy.closeSync();
  const db = new FairBIDatabase(file);
  try {
    await db.init();
    expect(await db.listUserTables()).toEqual(["quarters"]);
    expect(await db.metadataOne("SELECT key FROM _bi_settings")).toEqual({ key: "example" });
    expect(await db.readOnlySql("SELECT * FROM quarters")).toEqual([{ region: "EU" }]);
    expect((await db.query("SELECT value FROM duckdb_settings() WHERE name = 'enable_external_access'"))[0]).toEqual({ value: "false" });
    expect((await db.query("SELECT value FROM duckdb_settings() WHERE name = 'lock_configuration'"))[0]).toEqual({ value: "true" });
    const extensions = await db.query("SELECT name, value FROM duckdb_settings() WHERE name IN ('autoinstall_known_extensions', 'autoload_known_extensions', 'allow_unsigned_extensions', 'allow_community_extensions')");
    expect(extensions).toHaveLength(4);
    expect(extensions.every((setting) => setting.value === "false")).toBe(true);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("uses bounded measures and escapes CSV and tooltip text", () => {
  expect(evalTsMeasure('count() > 0 ? sum("revenue") / count() : 0', [{ revenue: 5 }, { revenue: 9 }])).toBe(7);
  expect(compileDuckDbMeasure("SUM(revenue) / NULLIF(COUNT(*), 0)")).toContain('SUM("revenue")');
  expect(() => evalTsMeasure("rows.length", [])).toThrow();
  expect(csvCell('=metric,"note"')).toBe('"\'=metric,""note"""');
  expect(csvCell("plain\rcell")).toBe('"plain\rcell"');
  const visual: VisualConfig = {
    id: "pie", pageId: "page", title: "Data", type: "pie", tableName: "numbers",
    x: 0, y: 0, w: 4, h: 4, yFields: [],
  };
  const option = buildEChartsOption(visual, [{ x: "A & B < C", y_0: 1 }], []);
  const tooltip = option.tooltip as { formatter: (input: unknown) => string };
  expect(tooltip.formatter({ name: "A & B < C", value: 1, percent: 100 })).toContain("A &amp; B &lt; C");

  const treemap = buildEChartsOption({ ...visual, id: "treemap", type: "treemap" }, [{ x: "R&D <1>", y_0: 1 }], []);
  const treemapSeries = (treemap.series as { label: { formatter: (input: unknown) => string } }[])[0];
  expect(treemapSeries.label.formatter({ name: "R&D <1>", value: 1 })).toBe("R&D <1>\n1");
  expect((treemap.tooltip as { formatter: (input: unknown) => string }).formatter({ name: "R&D <1>", value: 1 })).toContain("R&amp;D &lt;1&gt;");

  const funnel = buildEChartsOption({ ...visual, id: "funnel", type: "funnel" }, [{ x: "R&D <1>", y_0: 1 }], []);
  const funnelSeries = (funnel.series as { label: { formatter: (input: unknown) => string } }[])[0];
  expect(funnelSeries.label.formatter({ name: "R&D <1>", value: 1 })).toBe("R&D <1> · 1");
  expect((funnel.tooltip as { formatter: (input: unknown) => string }).formatter({ name: "R&D <1>", value: 1 })).toContain("R&amp;D &lt;1&gt;");
});

test("imports a Parquet connector through a bounded outbound request and private ingest", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fair-bi-parquet-"));
  const file = path.join(dir, "fixture.parquet");
  const source = await DuckDBInstance.create(":memory:");
  const conn = await source.connect();
  await conn.run("COPY (SELECT 'EU' AS region) TO '" + file.replaceAll("'", "''") + "' (FORMAT PARQUET)");
  conn.closeSync();
  source.closeSync();

  const mock = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(Bun.file(file)) });
  const origin = `http://127.0.0.1:${mock.port}`;
  const previous = process.env.FAIR_BI_OUTBOUND_PRIVATE_ORIGINS;
  const previousKey = process.env.FAIR_BI_DATA_KEY;
  process.env.FAIR_BI_DATA_KEY = randomToken();
  const app = await createFairBIServer({ dbPath: ":memory:", port: 0, seed: false, startScheduler: false });
  try {
    process.env.FAIR_BI_OUTBOUND_PRIVATE_ORIGINS = origin;
    const base = `http://127.0.0.1:${app.server.port}`;
    const created = await fetch(`${base}/api/connectors`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Parquet fixture", type: "parquet_url", targetTable: "parquet_regions", config: { url: origin + "/fixture" },
      }),
    });
    expect(created.status).toBe(201);
    const { connector } = await created.json();
    const response = await fetch(`${base}/api/connectors/${connector.id}/sync`, { method: "POST" });
    expect(response.status).toBe(200);
    expect(await app.db.readOnlySql("SELECT * FROM parquet_regions")).toEqual([{ region: "EU" }]);
  } finally {
    app.stop();
    if (previous === undefined) delete process.env.FAIR_BI_OUTBOUND_PRIVATE_ORIGINS;
    else process.env.FAIR_BI_OUTBOUND_PRIVATE_ORIGINS = previous;
    if (previousKey === undefined) delete process.env.FAIR_BI_DATA_KEY;
    else process.env.FAIR_BI_DATA_KEY = previousKey;
    mock.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});

test("outbound policy blocks private addresses and bounds approved local requests", async () => {
  expect(publicAddress("100.64.0.1")).toBe(false);
  expect(publicAddress("169.254.1.1")).toBe(false);
  expect(publicAddress("::ffff:127.0.0.1")).toBe(false);
  expect(publicAddress("fe80::1")).toBe(false);
  expect(extractJsonPath({ value: [42] }, "value.0")).toBe(42);
  expect(extractJsonPath({}, "constructor.name")).toBeUndefined();

  const mock = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    return new URL(req.url).pathname === "/redirect" ? Response.redirect(new URL("/", req.url)) : new Response("local response");
  } });
  const origin = `http://127.0.0.1:${mock.port}`;
  const previous = process.env.FAIR_BI_OUTBOUND_PRIVATE_ORIGINS;
  try {
    delete process.env.FAIR_BI_OUTBOUND_PRIVATE_ORIGINS;
    await expect(safeFetch(origin)).rejects.toThrow();
    process.env.FAIR_BI_OUTBOUND_PRIVATE_ORIGINS = origin;
    expect(await (await safeFetch(origin)).text()).toBe("local response");
    await expect(safeFetch(`${origin}/redirect`)).rejects.toThrow("redirects");
    await expect(safeFetch(origin, {}, 3)).rejects.toThrow("size limit");
  } finally {
    if (previous === undefined) delete process.env.FAIR_BI_OUTBOUND_PRIVATE_ORIGINS;
    else process.env.FAIR_BI_OUTBOUND_PRIVATE_ORIGINS = previous;
    mock.stop(true);
  }
});
