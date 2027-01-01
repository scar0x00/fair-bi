import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { createFairBIServer } from "./index";
import type { Report, RlsRule, VisualConfig } from "@shared/types";

const randomToken = () => randomBytes(32).toString("hex");

describe("RLS role editing and embed filter persistence (issue #24)", () => {
  let app: Awaited<ReturnType<typeof createFairBIServer>>;
  let base: string;
  const apiToken = randomToken();
  const mcpToken = randomToken();
  const viewerToken = randomToken();
  const roleAdminToken = randomToken();
  const roleLive = "role_live_edit";
  const roleAdminPerm = "role_admin_perm";
  const config = {
    FAIR_BI_API_TOKEN: apiToken,
    FAIR_BI_MCP_TOKEN: mcpToken,
    FAIR_BI_EMBED_SECRET: randomToken(),
    FAIR_BI_DATA_KEY: randomToken(),
    FAIR_BI_ROLE_TOKENS: JSON.stringify({
      [roleLive]: viewerToken,
      [roleAdminPerm]: roleAdminToken,
    }),
  };
  const previous = new Map(Object.keys(config).map((key) => [key, process.env[key]]));
  const now = new Date().toISOString();
  const reportId = "report_live_edit";

  const quartersVisual: VisualConfig = {
    id: "vis_live_quarters",
    pageId: "page_live_edit",
    title: "Quarters",
    type: "table",
    tableName: "quarters",
    xField: "region",
    sortBy: "x_asc",
    yFields: [],
    x: 0,
    y: 0,
    w: 6,
    h: 4,
  };
  const otherVisual: VisualConfig = {
    id: "vis_live_other",
    pageId: "page_live_edit",
    title: "Other",
    type: "table",
    tableName: "other",
    xField: "region",
    sortBy: "x_asc",
    yFields: [],
    x: 0,
    y: 6,
    w: 6,
    h: 4,
  };
  const report: Report = {
    id: reportId,
    name: "Live editing report",
    description: "",
    createdAt: now,
    updatedAt: now,
    pages: [
      {
        id: "page_live_edit",
        reportId,
        name: "Overview",
        orderIndex: 0,
        visuals: [quartersVisual, otherVisual],
        slicers: [
          {
            id: "slicer_live_region",
            pageId: "page_live_edit",
            tableName: "quarters",
            column: "region",
            label: "Region",
            mode: "chips",
          },
        ],
      },
    ],
  };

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

  const liveRules: RlsRule[] = [
    { tableName: "quarters", column: "region", operator: "eq", values: ["EU"] },
  ];

  beforeAll(async () => {
    Object.assign(process.env, config);
    app = await createFairBIServer({ dbPath: ":memory:", port: 0, seed: false, startScheduler: false });
    base = `http://127.0.0.1:${app.server.port}`;
    await app.db.persistRowsToTable(
      "quarters",
      [
        { region: "EU", revenue: 12 },
        { region: "US", revenue: 30 },
      ],
      { sourceType: "seed" }
    );
    await app.db.persistRowsToTable(
      "other",
      [
        { region: "EU", revenue: 55 },
        { region: "US", revenue: 7 },
      ],
      { sourceType: "seed" }
    );
    await app.db.metadataExec(
      "INSERT INTO _bi_rls_roles (id, name, description, permission, rules_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      [roleLive, "Live role", "initial", "viewer", JSON.stringify(liveRules), now]
    );
    await app.db.metadataExec(
      "INSERT INTO _bi_rls_roles (id, name, description, permission, rules_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      [roleAdminPerm, "Scoped admin role", "non-workspace admin", "admin", JSON.stringify(liveRules), now]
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

  test("creates, lists, validates, and authorizes multi-rule roles", async () => {
    const created = await post(
      "/api/security/roles",
      {
        name: "Multi Rule APAC",
        description: "Two tables",
        permission: "editor",
        rules: [
          { tableName: "quarters", column: "region", operator: "eq", values: ["EU"] },
          { tableName: "other", column: "region", operator: "neq", values: ["US", "APAC"] },
        ],
      },
      apiToken
    );
    expect(created.status).toBe(201);
    const role = (await created.json()).role;
    expect(role.id).toStartWith("role_");
    expect(role).toMatchObject({
      name: "Multi Rule APAC",
      description: "Two tables",
      permission: "editor",
    });
    expect(role.rules).toEqual([
      { tableName: "quarters", column: "region", operator: "eq", values: ["EU"] },
      { tableName: "other", column: "region", operator: "neq", values: ["US", "APAC"] },
    ]);

    const listed = await (await fetchPath("/api/security/roles", {}, apiToken)).json();
    expect(listed.roles.some((entry: { id: string; rules: RlsRule[] }) =>
      entry.id === role.id && entry.rules.length === 2
    )).toBe(true);

    // Validation and authorization on create/update.
    expect((await post("/api/security/roles", { name: "Bad", rules: [{ tableName: "quarters", column: "region", operator: "gt", values: ["x"] }] }, apiToken)).status).toBe(400);
    expect((await put(`/api/security/roles/${role.id}`, { name: "  ", rules: [] }, apiToken)).status).toBe(400);
    expect((await put(`/api/security/roles/${role.id}`, { name: "Internal table", rules: [{ tableName: "_bi_rls_roles", column: "id", operator: "eq", values: ["x"] }] }, apiToken)).status).toBe(400);
    expect((await put(`/api/security/roles/${role.id}`, { name: "Too many rules", rules: Array.from({ length: 33 }, () => ({ tableName: "quarters", column: "region", operator: "eq", values: ["EU"] })) }, apiToken)).status).toBe(400);
    expect((await put(`/api/security/roles/${role.id}`, { name: "Too many values", rules: [{ tableName: "quarters", column: "region", operator: "in", values: Array.from({ length: 201 }, (_, i) => `v${i}`) }] }, apiToken)).status).toBe(400);
    expect((await put("/api/security/roles/role_missing", { name: "Missing", rules: [] }, apiToken)).status).toBe(404);
    expect((await put(`/api/security/roles/${role.id}`, { name: "Nope", rules: [] })).status).toBe(401);
    expect((await put(`/api/security/roles/${role.id}`, { name: "Nope", rules: [] }, viewerToken)).status).toBe(403);
    // Even a role-scoped token whose permission is "admin" cannot mutate roles (workspace-admin only).
    expect((await put(`/api/security/roles/${role.id}`, { name: "Nope", rules: [] }, roleAdminToken)).status).toBe(403);
    expect((await post("/api/security/roles", { name: "Nope", rules: [] }, roleAdminToken)).status).toBe(403);

    // An embed token cannot authenticate to PUT /api/security/roles/:id.
    const embedForAuth = (await (await post("/api/security/embeds", { name: "Auth check", reportId, roleId: roleLive }, apiToken)).json()).embed;
    expect((await put(`/api/security/roles/${role.id}`, { name: "Nope", rules: [] }, embedForAuth.token)).status).toBe(401);
  });

  test("edits an existing role and applies multi-table rules live to roles and embeds", async () => {
    const roleEmbedRes = await post(
      "/api/security/embeds",
      { name: "Live embed", reportId, roleId: roleLive, allowFilters: true },
      apiToken
    );
    expect(roleEmbedRes.status).toBe(201);
    const roleEmbed = (await roleEmbedRes.json()).embed;

    // Initially only quarters is ruled; other fails closed for both the role and its embed.
    expect((await post("/api/visuals/query", { visual: quartersVisual }, viewerToken)).status).toBe(200);
    expect((await post("/api/visuals/query", { visual: otherVisual }, viewerToken)).status).toBe(403);
    expect((await post("/api/visuals/query", { visualId: otherVisual.id, embedToken: roleEmbed.token })).status).toBe(403);

    // Add a second table rule and rename the role via PUT.
    const updated = await put(
      `/api/security/roles/${roleLive}`,
      {
        name: "Live role renamed",
        description: "Now covers both tables",
        permission: "viewer",
        rules: [
          { tableName: "quarters", column: "region", operator: "eq", values: ["EU"] },
          { tableName: "other", column: "region", operator: "eq", values: ["US"] },
        ],
      },
      apiToken
    );
    expect(updated.status).toBe(200);
    const updatedRole = (await updated.json()).role;
    expect(updatedRole).toMatchObject({
      id: roleLive,
      name: "Live role renamed",
      description: "Now covers both tables",
      permission: "viewer",
      createdAt: now,
    });
    expect(updatedRole.rules).toHaveLength(2);

    const otherRows = await post("/api/visuals/query", { visual: otherVisual }, viewerToken);
    expect(otherRows.status).toBe(200);
    expect((await otherRows.json()).rows).toEqual([{ region: "US", revenue: "7" }]);
    const embedRows = await post("/api/visuals/query", { visualId: otherVisual.id, embedToken: roleEmbed.token });
    expect(embedRows.status).toBe(200);
    expect((await embedRows.json()).rows).toEqual([{ region: "US", revenue: "7" }]);
    const resolved = await (await fetchPath(`/api/embed/${roleEmbed.token}`)).json();
    expect(resolved.role.name).toBe("Live role renamed");

    // Removing the second table rule fails closed again immediately.
    const narrowed = await put(
      `/api/security/roles/${roleLive}`,
      {
        name: "Live role renamed",
        description: "Quarters only",
        permission: "viewer",
        rules: [{ tableName: "quarters", column: "region", operator: "eq", values: ["EU"] }],
      },
      apiToken
    );
    expect(narrowed.status).toBe(200);
    expect((await post("/api/visuals/query", { visual: otherVisual }, viewerToken)).status).toBe(403);
    expect((await post("/api/visuals/query", { visualId: otherVisual.id, embedToken: roleEmbed.token })).status).toBe(403);
    const quartersRows = await post("/api/visuals/query", { visualId: quartersVisual.id, embedToken: roleEmbed.token });
    expect(quartersRows.status).toBe(200);
    expect((await quartersRows.json()).rows).toEqual([{ region: "EU", revenue: "12" }]);

    // Empty values array (including neq) fails closed (0 rows) immediately for role token and embed.
    for (const operator of ["eq", "neq"] as const) {
      const emptyVals = await put(
        `/api/security/roles/${roleLive}`,
        {
          name: "Live role renamed",
          description: "Empty values fail closed",
          permission: "viewer",
          rules: [{ tableName: "quarters", column: "region", operator, values: [] }],
        },
        apiToken
      );
      expect(emptyVals.status).toBe(200);
      expect((await (await post("/api/visuals/query", { visual: quartersVisual }, viewerToken)).json()).rows).toEqual([]);
      expect((await (await post("/api/visuals/query", { visualId: quartersVisual.id, embedToken: roleEmbed.token })).json()).rows).toEqual([]);
    }

    // Empty rules array fails closed with 403 immediately for role token and embed.
    const emptyRules = await put(
      `/api/security/roles/${roleLive}`,
      {
        name: "Live role renamed",
        description: "No rules fail closed",
        permission: "viewer",
        rules: [],
      },
      apiToken
    );
    expect(emptyRules.status).toBe(200);
    expect((await post("/api/visuals/query", { visual: quartersVisual }, viewerToken)).status).toBe(403);
    expect((await post("/api/visuals/query", { visualId: quartersVisual.id, embedToken: roleEmbed.token })).status).toBe(403);

    // Restore initial rule for subsequent tests in this suite.
    const restored = await put(
      `/api/security/roles/${roleLive}`,
      {
        name: "Live role",
        description: "initial",
        permission: "viewer",
        rules: liveRules,
      },
      apiToken
    );
    expect(restored.status).toBe(200);
  });

  test("persists allowFilters for locked and interactive embeds in listEmbeds", async () => {
    const locked = await post(
      "/api/security/embeds",
      { name: "Locked filters", reportId, roleId: roleLive, allowFilters: false },
      apiToken
    );
    expect(locked.status).toBe(201);
    const lockedEmbed = (await locked.json()).embed;
    expect(lockedEmbed.allowFilters).toBe(false);

    const allowed = await post(
      "/api/security/embeds",
      { name: "Allowed filters", reportId, roleId: roleLive, allowFilters: true },
      apiToken
    );
    expect(allowed.status).toBe(201);
    const allowedEmbed = (await allowed.json()).embed;
    expect(allowedEmbed.allowFilters).toBe(true);

    const defaulted = await post(
      "/api/security/embeds",
      { name: "Default filters", reportId, roleId: roleLive },
      apiToken
    );
    expect(defaulted.status).toBe(201);
    const defaultEmbed = (await defaulted.json()).embed;
    expect(defaultEmbed.allowFilters).toBe(true);

    const listed = await (await fetchPath("/api/security/embeds", {}, apiToken)).json();
    const byId = new Map(listed.embeds.map((embed: { id: string; allowFilters: boolean }) => [embed.id, embed.allowFilters]));
    expect(byId.get(lockedEmbed.id)).toBe(false);
    expect(byId.get(allowedEmbed.id)).toBe(true);
    expect(byId.get(defaultEmbed.id)).toBe(true);

    const filterPayload = {
      visualId: quartersVisual.id,
      embedToken: lockedEmbed.token,
      filters: [{ tableName: "quarters", column: "region", values: ["EU"] }],
    };
    expect((await post("/api/visuals/query", filterPayload)).status).toBe(403);
    expect((await post("/api/visuals/query", { ...filterPayload, embedToken: allowedEmbed.token })).status).toBe(200);
  });
});
