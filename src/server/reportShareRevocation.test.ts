import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DuckDBInstance } from "@duckdb/node-api";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFairBIServer } from "./index";
import type { EmbedLink, Report, VisualConfig } from "@shared/types";

const randomToken = () => randomBytes(32).toString("hex");

function makeReport(id: string, name: string, visualId: string, slicerId: string): Report {
  const now = new Date().toISOString();
  const pageId = `pg_${id}`;
  const visual: VisualConfig = {
    id: visualId,
    pageId,
    title: `${name} Table`,
    type: "table",
    tableName: "quarters",
    yFields: [],
    x: 0,
    y: 0,
    w: 6,
    h: 4,
  };
  return {
    id,
    name,
    description: "",
    createdAt: now,
    updatedAt: now,
    pages: [
      {
        id: pageId,
        reportId: id,
        name: "Overview",
        orderIndex: 0,
        visuals: [visual],
        slicers: [
          {
            id: slicerId,
            pageId,
            tableName: "quarters",
            column: "region",
            label: "Region",
            mode: "chips",
          },
        ],
      },
    ],
  };
}

describe("Report share link revocation and lifecycle binding (issue #8)", () => {
  let app: Awaited<ReturnType<typeof createFairBIServer>>;
  let base: string;
  const apiToken = randomToken();
  const mcpToken = randomToken();
  const embedSecret = randomToken();
  const roleId = "role_eu_share";
  const config = {
    FAIR_BI_API_TOKEN: apiToken,
    FAIR_BI_MCP_TOKEN: mcpToken,
    FAIR_BI_EMBED_SECRET: embedSecret,
    FAIR_BI_DATA_KEY: randomToken(),
  };
  const previous = new Map(Object.keys(config).map((key) => [key, process.env[key]]));

  function fetchPath(route: string, init: RequestInit = {}, token?: string) {
    const headers = new Headers(init.headers);
    if (init.body !== undefined) headers.set("content-type", "application/json");
    if (token) headers.set("authorization", `Bearer ${token}`);
    return fetch(base + route, { ...init, headers });
  }

  const post = (route: string, input: unknown, token?: string) =>
    fetchPath(route, { method: "POST", body: JSON.stringify(input) }, token);

  const put = (route: string, input: unknown, token?: string) =>
    fetchPath(route, { method: "PUT", body: JSON.stringify(input) }, token);

  const del = (route: string, token?: string) =>
    fetchPath(route, { method: "DELETE" }, token);

  beforeAll(async () => {
    Object.assign(process.env, config);
    app = await createFairBIServer({ dbPath: ":memory:", port: 0, seed: false, startScheduler: false });
    base = `http://127.0.0.1:${app.server.port}`;
    await app.db.persistRowsToTable(
      "quarters",
      [
        { region: "EU", revenue: 120 },
        { region: "US", revenue: 300 },
      ],
      { sourceType: "seed" }
    );
    await app.db.metadataExec(
      "INSERT INTO _bi_rls_roles (id, name, rules_json, created_at) VALUES (?, ?, ?, ?)",
      [
        roleId,
        "EU Share Role",
        JSON.stringify([{ tableName: "quarters", column: "region", operator: "eq", values: ["EU"] }]),
        new Date().toISOString(),
      ]
    );
  });

  afterAll(() => {
    app?.stop();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test("deleting a report revokes all its active share links immediately without affecting other reports", async () => {
    const reportA = makeReport("rpt_del_a", "Report A", "vis_del_a", "slc_del_a");
    const reportB = makeReport("rpt_del_b", "Report B", "vis_del_b", "slc_del_b");

    expect((await post("/api/reports", reportA, apiToken)).status).toBe(201);
    expect((await post("/api/reports", reportB, apiToken)).status).toBe(201);

    const bookmarkRes = await post(
      "/api/bookmarks",
      { reportId: reportA.id, pageId: reportA.pages[0].id, name: "EU Only", filters: [] },
      apiToken
    );
    expect(bookmarkRes.status).toBe(201);

    const embA1 = ((await (await post(
      "/api/security/embeds",
      { name: "Share A1", reportId: reportA.id, roleId, allowFilters: true },
      apiToken
    )).json()) as { embed: EmbedLink }).embed;
    const embA2 = ((await (await post(
      "/api/security/embeds",
      { name: "Share A2", reportId: reportA.id, allowFilters: true },
      apiToken
    )).json()) as { embed: EmbedLink }).embed;
    const embB = ((await (await post(
      "/api/security/embeds",
      { name: "Share B", reportId: reportB.id, roleId, allowFilters: true },
      apiToken
    )).json()) as { embed: EmbedLink }).embed;

    // Sanity check: all shares resolve before deletion
    expect((await fetchPath(`/api/embed/${embA1.token}`)).status).toBe(200);
    expect((await fetchPath(`/api/embed/${embA2.token}`)).status).toBe(200);
    expect((await fetchPath(`/api/embed/${embB.token}`)).status).toBe(200);

    // Delete Report A
    const delRes = await del(`/api/reports/${reportA.id}`, apiToken);
    expect(delRes.status).toBe(200);

    // Deleting an already-missing report returns clean 404
    expect((await del(`/api/reports/${reportA.id}`, apiToken)).status).toBe(404);
    expect((await del("/api/reports/rpt_never_existed", apiToken)).status).toBe(404);

    // All share links for Report A are immediately rejected across all embed endpoints
    for (const token of [embA1.token, embA2.token]) {
      expect((await fetchPath(`/api/embed/${token}`)).status).toBe(404);
      expect((await post("/api/visuals/query", { visualId: "vis_del_a", embedToken: token })).status).toBe(403);
      expect((await post("/api/slicers/values", { slicerId: "slc_del_a", embedToken: token })).status).toBe(403);
    }

    // Metadata state has no active embeds or bookmarks left for Report A
    const dbEmbedsA = await app.db.metadataQuery("SELECT * FROM _bi_embeds WHERE report_id = ?", [reportA.id]);
    expect(dbEmbedsA).toEqual([]);
    const dbBookmarksA = await app.db.metadataQuery("SELECT * FROM _bi_bookmarks WHERE report_id = ?", [reportA.id]);
    expect(dbBookmarksA).toEqual([]);

    // API embed list excludes Report A's embeds and retains Report B's embed
    const listed = ((await (await fetchPath("/api/security/embeds", {}, apiToken)).json()) as { embeds: EmbedLink[] }).embeds;
    expect(listed.some((e) => e.reportId === reportA.id)).toBe(false);
    expect(listed.some((e) => e.id === embB.id)).toBe(true);

    // Report B's embed still works cleanly
    expect((await fetchPath(`/api/embed/${embB.token}`)).status).toBe(200);
    const visB = await post("/api/visuals/query", { visualId: "vis_del_b", embedToken: embB.token });
    expect(visB.status).toBe(200);
    expect((await visB.json()).rows).toEqual([{ region: "EU", revenue: "120" }]);

    // Clean up Report B
    expect((await del(`/api/reports/${reportB.id}`, apiToken)).status).toBe(200);
  });

  test("deleting a report with no share links works cleanly", async () => {
    const report = makeReport("rpt_no_shares", "Unshared Report", "vis_unshared", "slc_unshared");
    expect((await post("/api/reports", report, apiToken)).status).toBe(201);
    expect((await del(`/api/reports/${report.id}`, apiToken)).status).toBe(200);
    const row = await app.db.metadataOne("SELECT id FROM _bi_reports WHERE id = ?", [report.id]);
    expect(row).toBeNull();
  });

  test("re-creating or restoring a report with the same id after deletion never resurrects old share links", async () => {
    const report = makeReport("rpt_recreate", "Sensitive v1", "vis_rec", "slc_rec");
    expect((await post("/api/reports", report, apiToken)).status).toBe(201);

    const originalInstance = await app.db.metadataOne<{ instance_id: string }>(
      "SELECT instance_id FROM _bi_reports WHERE id = ?",
      [report.id]
    );
    expect(originalInstance?.instance_id).toBeTruthy();

    const emb = ((await (await post(
      "/api/security/embeds",
      { name: "Old Share", reportId: report.id, allowFilters: true },
      apiToken
    )).json()) as { embed: EmbedLink }).embed;

    // Capture the exact stored embed row before deletion to simulate a stale metadata restore later
    const storedRow = await app.db.metadataOne<{
      id: string;
      token: string;
      name: string;
      report_id: string;
      report_instance_id: string;
      role_id: string | null;
      allow_filters: boolean;
      expires_at: string | null;
      created_at: string;
    }>("SELECT * FROM _bi_embeds WHERE id = ?", [emb.id]);
    expect(storedRow?.report_instance_id).toBe(originalInstance!.instance_id);

    // Delete report
    expect((await del(`/api/reports/${report.id}`, apiToken)).status).toBe(200);

    // 1. Re-create with exact same id via POST /api/reports
    expect((await post("/api/reports", { ...report, name: "Recreated v2" }, apiToken)).status).toBe(201);
    const recreatedInstance = await app.db.metadataOne<{ instance_id: string }>(
      "SELECT instance_id FROM _bi_reports WHERE id = ?",
      [report.id]
    );
    expect(recreatedInstance?.instance_id).toBeTruthy();
    expect(recreatedInstance!.instance_id).not.toBe(originalInstance!.instance_id);

    // Old share link remains dead
    expect((await fetchPath(`/api/embed/${emb.token}`)).status).toBe(404);
    expect((await post("/api/visuals/query", { visualId: "vis_rec", embedToken: emb.token })).status).toBe(403);

    // Even if the old _bi_embeds row is somehow restored into metadata, instance binding blocks revival
    await app.db.metadataExec(
      `INSERT INTO _bi_embeds (id, token, name, report_id, report_instance_id, role_id, allow_filters, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        storedRow!.id,
        storedRow!.token,
        storedRow!.name,
        storedRow!.report_id,
        storedRow!.report_instance_id,
        storedRow!.role_id,
        storedRow!.allow_filters,
        storedRow!.expires_at,
        storedRow!.created_at,
      ]
    );
    expect((await fetchPath(`/api/embed/${emb.token}`)).status).toBe(404);
    expect((await post("/api/visuals/query", { visualId: "vis_rec", embedToken: emb.token })).status).toBe(403);
    expect((await post("/api/slicers/values", { slicerId: "slc_rec", embedToken: emb.token })).status).toBe(403);
    const listedAfterStaleRestore = ((await (await fetchPath("/api/security/embeds", {}, apiToken)).json()) as {
      embeds: EmbedLink[];
    }).embeds;
    expect(listedAfterStaleRestore.some((e) => e.id === emb.id)).toBe(false);

    // Even if someone rewrites report_instance_id in _bi_embeds to the new instance_id, HMAC fails
    await app.db.metadataExec("UPDATE _bi_embeds SET report_instance_id = ? WHERE id = ?", [
      recreatedInstance!.instance_id,
      storedRow!.id,
    ]);
    expect((await fetchPath(`/api/embed/${emb.token}`)).status).toBe(404);
    expect((await post("/api/visuals/query", { visualId: "vis_rec", embedToken: emb.token })).status).toBe(403);

    // Delete again and restore via PUT /api/reports/:id (without replace flag)
    expect((await del(`/api/reports/${report.id}`, apiToken)).status).toBe(200);
    expect((await put(`/api/reports/${report.id}`, { ...report, name: "Restored via PUT" }, apiToken)).status).toBe(200);
    const putRestoredInstance = await app.db.metadataOne<{ instance_id: string }>(
      "SELECT instance_id FROM _bi_reports WHERE id = ?",
      [report.id]
    );
    expect(putRestoredInstance?.instance_id).toBeTruthy();
    expect(putRestoredInstance!.instance_id).not.toBe(originalInstance!.instance_id);
    expect(putRestoredInstance!.instance_id).not.toBe(recreatedInstance!.instance_id);
    expect((await fetchPath(`/api/embed/${emb.token}`)).status).toBe(404);

    expect((await del(`/api/reports/${report.id}`, apiToken)).status).toBe(200);
  });

  test("replacing a report via import or POST rotates instance_id and revokes prior share links", async () => {
    const report = makeReport("rpt_replace", "Original Content", "vis_rep", "slc_rep");
    expect((await post("/api/reports", report, apiToken)).status).toBe(201);

    const instance1 = (await app.db.metadataOne<{ instance_id: string }>(
      "SELECT instance_id FROM _bi_reports WHERE id = ?",
      [report.id]
    ))!.instance_id;

    const emb1 = ((await (await post(
      "/api/security/embeds",
      { name: "Share Before Import", reportId: report.id, allowFilters: true },
      apiToken
    )).json()) as { embed: EmbedLink }).embed;
    expect((await fetchPath(`/api/embed/${emb1.token}`)).status).toBe(200);

    // 1. Replace via PUT /api/reports/:id?replace=true (JSON import workflow)
    const replacedViaQuery = await put(
      `/api/reports/${report.id}?replace=true`,
      { ...report, name: "Imported Content v2" },
      apiToken
    );
    expect(replacedViaQuery.status).toBe(200);
    const instance2 = (await app.db.metadataOne<{ instance_id: string }>(
      "SELECT instance_id FROM _bi_reports WHERE id = ?",
      [report.id]
    ))!.instance_id;
    expect(instance2).not.toBe(instance1);
    expect((await fetchPath(`/api/embed/${emb1.token}`)).status).toBe(404);
    expect((await post("/api/visuals/query", { visualId: "vis_rep", embedToken: emb1.token })).status).toBe(403);
    expect(await app.db.metadataQuery("SELECT * FROM _bi_embeds WHERE report_id = ?", [report.id])).toEqual([]);

    // 2. Create a new share on the replaced report, then replace via body { replace: true }
    const emb2 = ((await (await post(
      "/api/security/embeds",
      { name: "Share v2", reportId: report.id, allowFilters: true },
      apiToken
    )).json()) as { embed: EmbedLink }).embed;
    expect((await fetchPath(`/api/embed/${emb2.token}`)).status).toBe(200);

    const replacedViaBody = await put(
      `/api/reports/${report.id}`,
      { ...report, name: "Imported Content v3", replace: true },
      apiToken
    );
    expect(replacedViaBody.status).toBe(200);
    const savedBody = (await replacedViaBody.json()).report as Record<string, unknown>;
    expect("replace" in savedBody).toBe(false);
    const instance3 = (await app.db.metadataOne<{ instance_id: string }>(
      "SELECT instance_id FROM _bi_reports WHERE id = ?",
      [report.id]
    ))!.instance_id;
    expect(instance3).not.toBe(instance2);
    expect((await fetchPath(`/api/embed/${emb2.token}`)).status).toBe(404);

    // 3. Create a new share, then overwrite via POST /api/reports with same id
    const emb3 = ((await (await post(
      "/api/security/embeds",
      { name: "Share v3", reportId: report.id, allowFilters: true },
      apiToken
    )).json()) as { embed: EmbedLink }).embed;
    expect((await fetchPath(`/api/embed/${emb3.token}`)).status).toBe(200);

    expect((await post("/api/reports", { ...report, name: "Overwritten via POST" }, apiToken)).status).toBe(201);
    const instance4 = (await app.db.metadataOne<{ instance_id: string }>(
      "SELECT instance_id FROM _bi_reports WHERE id = ?",
      [report.id]
    ))!.instance_id;
    expect(instance4).not.toBe(instance3);
    expect((await fetchPath(`/api/embed/${emb3.token}`)).status).toBe(404);
    expect(await app.db.metadataQuery("SELECT * FROM _bi_embeds WHERE report_id = ?", [report.id])).toEqual([]);

    expect((await del(`/api/reports/${report.id}`, apiToken)).status).toBe(200);
  });

  test("normal in-place edits preserve instance_id and keep active share links valid", async () => {
    const report = makeReport("rpt_inplace", "Live Report v1", "vis_live", "slc_live");
    expect((await post("/api/reports", report, apiToken)).status).toBe(201);

    const instanceBefore = (await app.db.metadataOne<{ instance_id: string }>(
      "SELECT instance_id FROM _bi_reports WHERE id = ?",
      [report.id]
    ))!.instance_id;

    const emb = ((await (await post(
      "/api/security/embeds",
      { name: "Active Share", reportId: report.id, roleId, allowFilters: true },
      apiToken
    )).json()) as { embed: EmbedLink }).embed;

    // Normal in-place PUT edit
    const edited = { ...report, name: "Live Report v1 (Updated Title)" };
    const putRes = await put(`/api/reports/${report.id}`, edited, apiToken);
    expect(putRes.status).toBe(200);

    const instanceAfter = (await app.db.metadataOne<{ instance_id: string }>(
      "SELECT instance_id FROM _bi_reports WHERE id = ?",
      [report.id]
    ))!.instance_id;
    expect(instanceAfter).toBe(instanceBefore);

    const resolved = await fetchPath(`/api/embed/${emb.token}`);
    expect(resolved.status).toBe(200);
    expect((await resolved.json()).report.name).toBe("Live Report v1 (Updated Title)");

    const visRes = await post("/api/visuals/query", { visualId: "vis_live", embedToken: emb.token });
    expect(visRes.status).toBe(200);
    expect((await visRes.json()).rows).toEqual([{ region: "EU", revenue: "120" }]);

    // MCP in-place edit (add_or_update_visual) also preserves active share link
    const mcpRes = await fetchPath(
      "/mcp",
      {
        method: "POST",
        headers: { accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "add_or_update_visual",
            arguments: {
              reportId: report.id,
              visualId: "vis_live_kpi",
              title: "EU Revenue",
              type: "kpi",
              tableName: "quarters",
              yField: "revenue",
              agg: "sum",
            },
          },
        }),
      },
      mcpToken
    );
    expect(mcpRes.status).toBe(200);
    const resolvedAfterMcp = await fetchPath(`/api/embed/${emb.token}`);
    expect(resolvedAfterMcp.status).toBe(200);
    const kpiRes = await post("/api/visuals/query", { visualId: "vis_live_kpi", embedToken: emb.token });
    expect(kpiRes.status).toBe(200);
    expect((await kpiRes.json()).rows).toEqual([{ y_0: 120 }]);

    expect((await del(`/api/reports/${report.id}`, apiToken)).status).toBe(200);
  });

  test("MCP create_report assigns a durable instance_id and supports share links and revocation on delete", async () => {
    const mcpCreate = await fetchPath(
      "/mcp",
      {
        method: "POST",
        headers: { accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "create_report",
            arguments: { name: "MCP Created Report" },
          },
        }),
      },
      mcpToken
    );
    expect(mcpCreate.status).toBe(200);
    const createdPayload = JSON.parse((await mcpCreate.json()).result.content[0].text) as { report: Report };
    const reportId = createdPayload.report.id;

    const row = await app.db.metadataOne<{ instance_id: string | null }>(
      "SELECT instance_id FROM _bi_reports WHERE id = ?",
      [reportId]
    );
    expect(row?.instance_id).toBeTruthy();

    const embRes = await post("/api/security/embeds", { name: "MCP Report Share", reportId }, apiToken);
    expect(embRes.status).toBe(201);
    const { embed } = (await embRes.json()) as { embed: EmbedLink };
    expect((await fetchPath(`/api/embed/${embed.token}`)).status).toBe(200);

    expect((await del(`/api/reports/${reportId}`, apiToken)).status).toBe(200);
    expect((await fetchPath(`/api/embed/${embed.token}`)).status).toBe(404);
  });

  test("metadataTransaction rolls back atomically on failure and keeps metadata connection healthy", async () => {
    const report = makeReport("rpt_tx_rollback", "Atomic Report", "vis_tx", "slc_tx");
    expect((await post("/api/reports", report, apiToken)).status).toBe(201);

    const emb = ((await (await post(
      "/api/security/embeds",
      { name: "Atomic Share", reportId: report.id, allowFilters: true },
      apiToken
    )).json()) as { embed: EmbedLink }).embed;

    // 1. JS exception thrown mid-transaction after deleting embed
    await expect(
      app.db.metadataTransaction(async (tx) => {
        await tx.exec("DELETE FROM _bi_embeds WHERE report_id = ?", [report.id]);
        throw new Error("Simulated mid-transaction failure");
      })
    ).rejects.toThrow("Simulated mid-transaction failure");

    // Both embed and report remain intact
    expect((await fetchPath(`/api/embed/${emb.token}`)).status).toBe(200);
    expect(await app.db.metadataOne("SELECT id FROM _bi_embeds WHERE id = ?", [emb.id])).toEqual({ id: emb.id });
    expect(await app.db.metadataOne("SELECT id FROM _bi_reports WHERE id = ?", [report.id])).toEqual({ id: report.id });

    // 2. DuckDB SQL error mid-transaction after deleting embed
    await expect(
      app.db.metadataTransaction(async (tx) => {
        await tx.exec("DELETE FROM _bi_embeds WHERE report_id = ?", [report.id]);
        await tx.exec("DELETE FROM _bi_table_that_does_not_exist WHERE id = ?", [report.id]);
      })
    ).rejects.toThrow();

    // Both embed and report remain intact and subsequent operations work cleanly
    expect((await fetchPath(`/api/embed/${emb.token}`)).status).toBe(200);
    expect((await del(`/api/reports/${report.id}`, apiToken)).status).toBe(200);
    expect((await fetchPath(`/api/embed/${emb.token}`)).status).toBe(404);
  });
});

describe("Legacy metadata schema migration for report instance binding (issue #8)", () => {
  test("migrates legacy single-file and split metadata databases without instance_id columns cleanly", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "fair-bi-issue8-migration-"));
    const dbFile = path.join(dir, "workspace.duckdb");
    const metadataFile = `${dbFile}.metadata.duckdb`;
    const secret = randomToken();
    const apiToken = randomToken();
    const prevEmbed = process.env.FAIR_BI_EMBED_SECRET;
    const prevApi = process.env.FAIR_BI_API_TOKEN;
    const prevMcp = process.env.FAIR_BI_MCP_TOKEN;
    const prevData = process.env.FAIR_BI_DATA_KEY;

    const now = new Date().toISOString();
    const legacyReport = makeReport("rpt_legacy", "Legacy Report", "vis_leg", "slc_leg");
    const legacyEmbedId = `emb_${randomBytes(16).toString("hex")}`;
    const legacySig = createHmac("sha256", secret)
      .update(`${legacyEmbedId}:${legacyReport.id}:::1`)
      .digest()
      .toString("base64url");
    const legacyToken = `fbi_${legacyEmbedId.slice(4)}_${legacySig}`;

    const orphanEmbedId = `emb_${randomBytes(16).toString("hex")}`;
    const orphanSig = createHmac("sha256", secret)
      .update(`${orphanEmbedId}:rpt_deleted_long_ago:::1`)
      .digest()
      .toString("base64url");
    const orphanToken = `fbi_${orphanEmbedId.slice(4)}_${orphanSig}`;

    // Build a pre-#8 split metadata database lacking instance_id and report_instance_id
    const metaInst = await DuckDBInstance.create(metadataFile);
    const metaConn = await metaInst.connect();
    await metaConn.run(`
      CREATE TABLE _bi_reports (
        id VARCHAR PRIMARY KEY,
        name VARCHAR NOT NULL,
        description VARCHAR DEFAULT '',
        definition_json VARCHAR NOT NULL,
        created_at VARCHAR NOT NULL,
        updated_at VARCHAR NOT NULL
      );
      CREATE TABLE _bi_embeds (
        id VARCHAR PRIMARY KEY,
        token VARCHAR NOT NULL UNIQUE,
        name VARCHAR NOT NULL,
        report_id VARCHAR NOT NULL,
        role_id VARCHAR,
        allow_filters BOOLEAN DEFAULT TRUE,
        expires_at VARCHAR,
        created_at VARCHAR NOT NULL
      );
    `);
    await metaConn.run(
      "INSERT INTO _bi_reports (id, name, description, definition_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      [legacyReport.id, legacyReport.name, "", JSON.stringify(legacyReport), now, now]
    );
    await metaConn.run(
      "INSERT INTO _bi_embeds (id, token, name, report_id, role_id, allow_filters, expires_at, created_at) VALUES (?, ?, ?, ?, NULL, TRUE, NULL, ?)",
      [legacyEmbedId, legacyToken, "Legacy Unbound Share", legacyReport.id, now]
    );
    await metaConn.run(
      "INSERT INTO _bi_embeds (id, token, name, report_id, role_id, allow_filters, expires_at, created_at) VALUES (?, ?, ?, ?, NULL, TRUE, NULL, ?)",
      [orphanEmbedId, orphanToken, "Orphaned Share", "rpt_deleted_long_ago", now]
    );
    metaConn.closeSync();
    metaInst.closeSync();

    let app: Awaited<ReturnType<typeof createFairBIServer>> | undefined;
    try {
      process.env.FAIR_BI_EMBED_SECRET = secret;
      process.env.FAIR_BI_API_TOKEN = apiToken;
      process.env.FAIR_BI_MCP_TOKEN = randomToken();
      process.env.FAIR_BI_DATA_KEY = randomToken();

      app = await createFairBIServer({ dbPath: dbFile, port: 0, seed: false, startScheduler: false });
      const base = `http://127.0.0.1:${app.server.port}`;

      // Legacy report migrated cleanly and received a durable instance_id
      const migratedReport = await app.db.metadataOne<{ id: string; instance_id: string | null }>(
        "SELECT id, instance_id FROM _bi_reports WHERE id = ?",
        [legacyReport.id]
      );
      expect(migratedReport?.id).toBe(legacyReport.id);
      expect(migratedReport?.instance_id).toBeTruthy();

      // Legacy unbound and orphaned embeds were revoked on startup and fail resolution
      expect(await app.db.metadataQuery("SELECT * FROM _bi_embeds")).toEqual([]);
      expect((await fetch(`${base}/api/embed/${legacyToken}`)).status).toBe(404);
      expect((await fetch(`${base}/api/embed/${orphanToken}`)).status).toBe(404);

      // Creating a fresh share link for the migrated report works cleanly
      const freshRes = await fetch(`${base}/api/security/embeds`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiToken}` },
        body: JSON.stringify({ name: "Fresh Share", reportId: legacyReport.id }),
      });
      expect(freshRes.status).toBe(201);
      const { embed } = (await freshRes.json()) as { embed: EmbedLink };
      expect((await fetch(`${base}/api/embed/${embed.token}`)).status).toBe(200);
    } finally {
      app?.stop();
      if (prevEmbed === undefined) delete process.env.FAIR_BI_EMBED_SECRET;
      else process.env.FAIR_BI_EMBED_SECRET = prevEmbed;
      if (prevApi === undefined) delete process.env.FAIR_BI_API_TOKEN;
      else process.env.FAIR_BI_API_TOKEN = prevApi;
      if (prevMcp === undefined) delete process.env.FAIR_BI_MCP_TOKEN;
      else process.env.FAIR_BI_MCP_TOKEN = prevMcp;
      if (prevData === undefined) delete process.env.FAIR_BI_DATA_KEY;
      else process.env.FAIR_BI_DATA_KEY = prevData;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("migrates a legacy single-file DuckDB database with _bi_reports lacking instance_id cleanly", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "fair-bi-issue8-singlefile-"));
    const dbFile = path.join(dir, "legacy.duckdb");
    const secret = randomToken();
    const apiToken = randomToken();
    const prevEmbed = process.env.FAIR_BI_EMBED_SECRET;
    const prevApi = process.env.FAIR_BI_API_TOKEN;
    const prevMcp = process.env.FAIR_BI_MCP_TOKEN;
    const prevData = process.env.FAIR_BI_DATA_KEY;

    const now = new Date().toISOString();
    const legacyReport = makeReport("rpt_single_legacy", "Single File Legacy", "vis_sf", "slc_sf");

    const legacyInst = await DuckDBInstance.create(dbFile);
    const legacyConn = await legacyInst.connect();
    await legacyConn.run(`
      CREATE TABLE _bi_reports (
        id VARCHAR PRIMARY KEY,
        name VARCHAR NOT NULL,
        description VARCHAR DEFAULT '',
        definition_json VARCHAR NOT NULL,
        created_at VARCHAR NOT NULL,
        updated_at VARCHAR NOT NULL
      );
    `);
    await legacyConn.run(
      "INSERT INTO _bi_reports (id, name, description, definition_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      [legacyReport.id, legacyReport.name, "", JSON.stringify(legacyReport), now, now]
    );
    legacyConn.closeSync();
    legacyInst.closeSync();

    let app: Awaited<ReturnType<typeof createFairBIServer>> | undefined;
    try {
      process.env.FAIR_BI_EMBED_SECRET = secret;
      process.env.FAIR_BI_API_TOKEN = apiToken;
      process.env.FAIR_BI_MCP_TOKEN = randomToken();
      process.env.FAIR_BI_DATA_KEY = randomToken();

      app = await createFairBIServer({ dbPath: dbFile, port: 0, seed: false, startScheduler: false });
      const base = `http://127.0.0.1:${app.server.port}`;

      const migrated = await app.db.metadataOne<{ id: string; instance_id: string | null }>(
        "SELECT id, instance_id FROM _bi_reports WHERE id = ?",
        [legacyReport.id]
      );
      expect(migrated?.id).toBe(legacyReport.id);
      expect(migrated?.instance_id).toBeTruthy();

      const freshRes = await fetch(`${base}/api/security/embeds`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiToken}` },
        body: JSON.stringify({ name: "Post-Migration Share", reportId: legacyReport.id }),
      });
      expect(freshRes.status).toBe(201);
      const { embed } = (await freshRes.json()) as { embed: EmbedLink };
      expect((await fetch(`${base}/api/embed/${embed.token}`)).status).toBe(200);
    } finally {
      app?.stop();
      if (prevEmbed === undefined) delete process.env.FAIR_BI_EMBED_SECRET;
      else process.env.FAIR_BI_EMBED_SECRET = prevEmbed;
      if (prevApi === undefined) delete process.env.FAIR_BI_API_TOKEN;
      else process.env.FAIR_BI_API_TOKEN = prevApi;
      if (prevMcp === undefined) delete process.env.FAIR_BI_MCP_TOKEN;
      else process.env.FAIR_BI_MCP_TOKEN = prevMcp;
      if (prevData === undefined) delete process.env.FAIR_BI_DATA_KEY;
      else process.env.FAIR_BI_DATA_KEY = prevData;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
