import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { createFairBIServer } from "./index";
import {
  buildPolicyGraph,
  compileRulePredicate,
  composeRowPolicyClause,
  isPolicyIdentifier,
  resolveDirectRelationship,
} from "./engine/rowPolicy";
import type { Report, RlsRule, VisualConfig } from "@shared/types";

const randomToken = () => randomBytes(32).toString("hex");

describe("Conjunctive RLS across semantic relationships", () => {
  let app: Awaited<ReturnType<typeof createFairBIServer>>;
  let base: string;
  const apiToken = randomToken();
  const mcpToken = randomToken();
  const relViewerToken = randomToken();
  const chainViewerToken = randomToken();
  const emptyRulesToken = randomToken();
  const roleRel = "role_rel_conj";
  const roleChain = "role_chain_conj";
  const roleEmpty = "role_empty_rules";
  const config = {
    FAIR_BI_API_TOKEN: apiToken,
    FAIR_BI_MCP_TOKEN: mcpToken,
    FAIR_BI_EMBED_SECRET: randomToken(),
    FAIR_BI_DATA_KEY: randomToken(),
    FAIR_BI_ROLE_TOKENS: JSON.stringify({
      [roleRel]: relViewerToken,
      [roleChain]: chainViewerToken,
      [roleEmpty]: emptyRulesToken,
    }),
  };
  const previous = new Map(Object.keys(config).map((key) => [key, process.env[key]]));
  const now = new Date().toISOString();

  const relRules: RlsRule[] = [
    { tableName: "item_grants", column: "region", operator: "eq", values: ["EU"] },
    { tableName: "item_grants", column: "segment", operator: "eq", values: ["Enterprise"] },
  ];

  const chainRules: RlsRule[] = [
    { tableName: "account_assignments", column: "active", operator: "eq", values: ["yes"] },
    { tableName: "teams", column: "visibility", operator: "eq", values: ["public"] },
    { tableName: "teams", column: "region", operator: "eq", values: ["EU"] },
  ];

  const itemsTableVisual: VisualConfig = {
    id: "vis_items_table",
    pageId: "pg_rel",
    title: "Catalog Items",
    type: "table",
    tableName: "catalog_items",
    xField: "item_id",
    sortBy: "x_asc",
    yFields: [],
    x: 0,
    y: 0,
    w: 6,
    h: 4,
  };

  const itemsSumVisual: VisualConfig = {
    id: "vis_items_sum",
    pageId: "pg_rel",
    title: "Catalog Total",
    type: "kpi",
    tableName: "catalog_items",
    yFields: [{ field: "amount", agg: "sum" }],
    x: 0,
    y: 0,
    w: 3,
    h: 2,
  };

  const itemsTsMeasureVisual: VisualConfig = {
    id: "vis_items_ts_sum",
    pageId: "pg_rel",
    title: "Catalog TS Measure",
    type: "kpi",
    tableName: "catalog_items",
    yFields: [{ field: "msr_item_amount", agg: "measure" }],
    x: 0,
    y: 0,
    w: 3,
    h: 2,
  };

  const accountsTableVisual: VisualConfig = {
    id: "vis_accounts_table",
    pageId: "pg_chain",
    title: "Accounts",
    type: "table",
    tableName: "accounts",
    xField: "account_id",
    sortBy: "x_asc",
    yFields: [],
    x: 0,
    y: 0,
    w: 6,
    h: 4,
  };

  const accountsSumVisual: VisualConfig = {
    id: "vis_accounts_sum",
    pageId: "pg_chain",
    title: "Accounts Total",
    type: "kpi",
    tableName: "accounts",
    yFields: [{ field: "value", agg: "sum" }],
    x: 0,
    y: 0,
    w: 3,
    h: 2,
  };

  const accountsTsMeasureVisual: VisualConfig = {
    id: "vis_accounts_ts_sum",
    pageId: "pg_chain",
    title: "Accounts TS Measure",
    type: "kpi",
    tableName: "accounts",
    yFields: [{ field: "msr_account_value", agg: "measure" }],
    x: 0,
    y: 0,
    w: 3,
    h: 2,
  };

  const report: Report = {
    id: "report_rls_rel",
    name: "RLS Relationship Report",
    description: "",
    createdAt: now,
    updatedAt: now,
    pages: [
      {
        id: "pg_rel",
        reportId: "report_rls_rel",
        name: "Direct",
        orderIndex: 0,
        visuals: [itemsTableVisual, itemsSumVisual, itemsTsMeasureVisual],
        slicers: [
          {
            id: "sl_item_name",
            pageId: "pg_rel",
            tableName: "catalog_items",
            column: "name",
            label: "Item Name",
            mode: "chips",
          },
          {
            id: "sl_grant_region",
            pageId: "pg_rel",
            tableName: "item_grants",
            column: "region",
            label: "Grant Region",
            mode: "chips",
          },
        ],
      },
      {
        id: "pg_chain",
        reportId: "report_rls_rel",
        name: "Chained",
        orderIndex: 1,
        visuals: [accountsTableVisual, accountsSumVisual, accountsTsMeasureVisual],
        slicers: [
          {
            id: "sl_account_label",
            pageId: "pg_chain",
            tableName: "accounts",
            column: "label",
            label: "Account",
            mode: "chips",
          },
        ],
      },
    ],
  };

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

  async function resetRelationships() {
    await app.db.metadataExec("DELETE FROM _bi_relationships");
    const baseRels = [
      ["rel_items_grants", "catalog_items", "item_id", "item_grants", "item_id", "many-to-one", true],
      ["rel_acc_assign", "accounts", "account_id", "account_assignments", "account_id", "one-to-many", true],
      ["rel_assign_teams", "account_assignments", "team_id", "teams", "team_id", "many-to-one", true],
    ] as const;
    for (const [id, ft, fc, tt, tc, card, active] of baseRels) {
      await app.db.metadataExec(
        "INSERT INTO _bi_relationships (id, from_table, from_column, to_table, to_column, cardinality, active) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [id, ft, fc, tt, tc, card, active]
      );
    }
  }

  beforeAll(async () => {
    Object.assign(process.env, config);
    app = await createFairBIServer({ dbPath: ":memory:", port: 0, seed: false, startScheduler: false });
    base = `http://127.0.0.1:${app.server.port}`;

    await app.db.persistRowsToTable(
      "catalog_items",
      [
        { item_id: "I1", name: "Leaked Combo", amount: 100 },
        { item_id: "I2", name: "Authorized Combo", amount: 25 },
        { item_id: "I3", name: "Null Segment", amount: 40 },
        { item_id: "I4", name: "Unlinked Item", amount: 75 },
      ],
      { sourceType: "seed" }
    );
    await app.db.persistRowsToTable(
      "item_grants",
      [
        // I1 satisfies each rule on DIFFERENT rows — must NOT be admitted!
        { item_id: "I1", region: "EU", segment: "SMB" },
        { item_id: "I1", region: "US", segment: "Enterprise" },
        // I2 satisfies BOTH rules on the SAME row — MUST be admitted!
        { item_id: "I2", region: "EU", segment: "Enterprise" },
        // I3 has NULL segment — must NOT be admitted!
        { item_id: "I3", region: "EU", segment: null },
      ],
      { sourceType: "seed" }
    );
    await app.db.persistRowsToTable(
      "accounts",
      [
        { account_id: "A1", label: "Split Account", value: 900 },
        { account_id: "A2", label: "Valid Account", value: 40 },
        { account_id: "A3", label: "Wrong Region Account", value: 200 },
      ],
      { sourceType: "seed" }
    );
    await app.db.persistRowsToTable(
      "account_assignments",
      [
        // A1 matches active=yes on a private team, and public team on active=no — must NOT be admitted!
        { account_id: "A1", team_id: "T_SECRET", active: "yes" },
        { account_id: "A1", team_id: "T_PUBLIC_EU", active: "no" },
        // A2 matches active=yes AND public EU team on the SAME row — MUST be admitted!
        { account_id: "A2", team_id: "T_PUBLIC_EU", active: "yes" },
        // A3 matches active=yes and public team, but wrong region (US) — must NOT be admitted!
        { account_id: "A3", team_id: "T_PUBLIC_US", active: "yes" },
      ],
      { sourceType: "seed" }
    );
    await app.db.persistRowsToTable(
      "teams",
      [
        { team_id: "T_SECRET", visibility: "private", region: "EU" },
        { team_id: "T_PUBLIC_EU", visibility: "public", region: "EU" },
        { team_id: "T_PUBLIC_US", visibility: "public", region: "US" },
      ],
      { sourceType: "seed" }
    );
    await app.db.persistRowsToTable(
      "unlinked_table",
      [{ id: "U1", value: 999 }],
      { sourceType: "seed" }
    );

    await app.db.metadataExec(
      "INSERT INTO _bi_measures (id, name, table_name, kind, expression, format, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ["msr_item_amount", "Item Amount", "catalog_items", "ts", 'sum("amount")', "number", "", now]
    );
    await app.db.metadataExec(
      "INSERT INTO _bi_measures (id, name, table_name, kind, expression, format, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ["msr_account_value", "Account Value", "accounts", "ts", 'sum("value")', "number", "", now]
    );

    await app.db.metadataExec(
      "INSERT INTO _bi_rls_roles (id, name, rules_json, created_at) VALUES (?, ?, ?, ?)",
      [roleRel, "Related Conjunctive", JSON.stringify(relRules), now]
    );
    await app.db.metadataExec(
      "INSERT INTO _bi_rls_roles (id, name, rules_json, created_at) VALUES (?, ?, ?, ?)",
      [roleChain, "Chained Conjunctive", JSON.stringify(chainRules), now]
    );
    await app.db.metadataExec(
      "INSERT INTO _bi_rls_roles (id, name, rules_json, created_at) VALUES (?, ?, ?, ?)",
      [roleEmpty, "Empty Rules", JSON.stringify([]), now]
    );

    const created = await post("/api/reports", report, apiToken);
    expect(created.status).toBe(201);
  });

  beforeEach(async () => {
    await resetRelationships();
    await app.db.metadataExec("UPDATE _bi_rls_roles SET rules_json = ? WHERE id = ?", [JSON.stringify(relRules), roleRel]);
    await app.db.metadataExec("UPDATE _bi_rls_roles SET rules_json = ? WHERE id = ?", [JSON.stringify(chainRules), roleChain]);
  });

  afterAll(() => {
    app?.stop();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test("applies full conjunction on related rows across visual (DuckDB & TS), slicer, embed, Ask Data, and MCP", async () => {
    // REST table visual
    const tblRes = await post("/api/visuals/query", { visual: itemsTableVisual }, relViewerToken);
    expect(tblRes.status).toBe(200);
    const tblBody = await tblRes.json();
    expect(tblBody.rows).toEqual([{ item_id: "I2", name: "Authorized Combo", amount: "25" }]);
    expect(tblBody.totalRows).toBe(1);

    // REST DuckDB aggregate visual
    const sumRes = await post("/api/visuals/query", { visual: itemsSumVisual }, relViewerToken);
    expect(sumRes.status).toBe(200);
    expect((await sumRes.json()).rows).toEqual([{ y_0: 25 }]);

    // REST TypeScript measure visual
    const tsRes = await post("/api/visuals/query", { visual: itemsTsMeasureVisual }, relViewerToken);
    expect(tsRes.status).toBe(200);
    expect((await tsRes.json()).rows).toEqual([{ y_0: 25 }]);

    // REST slicer values on related table (catalog_items) and policy table (item_grants)
    const slicerRes = await post("/api/slicers/values", { tableName: "catalog_items", column: "name" }, relViewerToken);
    expect(slicerRes.status).toBe(200);
    expect(await slicerRes.json()).toEqual({ values: ["Authorized Combo"] });

    const grantSlicerRes = await post("/api/slicers/values", { tableName: "item_grants", column: "segment" }, relViewerToken);
    expect(grantSlicerRes.status).toBe(200);
    expect(await grantSlicerRes.json()).toEqual({ values: ["Enterprise"] });

    // Cross-filter from item_grants onto catalog_items stays strictly scoped
    const crossFiltered = await post(
      "/api/visuals/query",
      {
        visual: itemsTableVisual,
        filters: [{ tableName: "item_grants", column: "region", values: ["EU", "US"] }],
      },
      relViewerToken
    );
    expect(crossFiltered.status).toBe(200);
    expect((await crossFiltered.json()).rows).toEqual([{ item_id: "I2", name: "Authorized Combo", amount: "25" }]);

    // Interactive embed (allowFilters: true)
    const embRes = await post("/api/security/embeds", { name: "Rel Interactive", reportId: report.id, roleId: roleRel, allowFilters: true }, apiToken);
    expect(embRes.status).toBe(201);
    const interactive = (await embRes.json()).embed;
    expect((await (await post("/api/visuals/query", { visualId: itemsTableVisual.id, embedToken: interactive.token })).json()).rows)
      .toEqual([{ item_id: "I2", name: "Authorized Combo", amount: "25" }]);
    expect((await (await post("/api/visuals/query", { visualId: itemsSumVisual.id, embedToken: interactive.token })).json()).rows)
      .toEqual([{ y_0: 25 }]);
    expect((await (await post("/api/visuals/query", { visualId: itemsTsMeasureVisual.id, embedToken: interactive.token })).json()).rows)
      .toEqual([{ y_0: 25 }]);
    expect(await (await post("/api/slicers/values", { slicerId: "sl_item_name", embedToken: interactive.token })).json())
      .toEqual({ values: ["Authorized Combo"] });
    expect((await (await post("/api/visuals/query", {
      visualId: itemsTableVisual.id,
      embedToken: interactive.token,
      filters: [{ tableName: "item_grants", column: "region", values: ["EU", "US"] }],
    })).json()).rows).toEqual([{ item_id: "I2", name: "Authorized Combo", amount: "25" }]);

    // Non-interactive embed (allowFilters: false)
    const lockedRes = await post("/api/security/embeds", { name: "Rel Locked", reportId: report.id, roleId: roleRel, allowFilters: false }, apiToken);
    const locked = (await lockedRes.json()).embed;
    expect((await (await post("/api/visuals/query", { visualId: itemsTableVisual.id, embedToken: locked.token })).json()).rows)
      .toEqual([{ item_id: "I2", name: "Authorized Combo", amount: "25" }]);
    expect((await post("/api/slicers/values", { slicerId: "sl_item_name", embedToken: locked.token })).status).toBe(403);
    expect((await post("/api/visuals/query", {
      visualId: itemsTableVisual.id,
      embedToken: locked.token,
      filters: [{ tableName: "item_grants", column: "region", values: ["EU"] }],
    })).status).toBe(403);

    // MCP query_visual_data
    const mcpTbl = await (await mcpCall("query_visual_data", {
      tableName: "catalog_items",
      type: "table",
      yField: "amount",
      agg: "sum",
    }, relViewerToken)).json();
    expect(JSON.parse(mcpTbl.result.content[0].text).rows).toEqual([{ item_id: "I2", name: "Authorized Combo", amount: "25" }]);

    const mcpSum = await (await mcpCall("query_visual_data", {
      tableName: "catalog_items",
      type: "kpi",
      yField: "amount",
      agg: "sum",
    }, relViewerToken)).json();
    expect(JSON.parse(mcpSum.result.content[0].text).rows).toEqual([{ y_0: 25 }]);

    const mcpTs = await (await mcpCall("query_visual_data", {
      tableName: "catalog_items",
      type: "kpi",
      yField: "msr_item_amount",
      agg: "measure",
    }, relViewerToken)).json();
    expect(JSON.parse(mcpTs.result.content[0].text).rows).toEqual([{ y_0: 25 }]);

    // REST Ask Data and MCP ask_data
    const askRes = await post("/api/ai/ask", { question: "list catalog_items" }, relViewerToken);
    expect(askRes.status).toBe(200);
    expect((await askRes.json()).data.rows).toEqual([{ item_id: "I2", name: "Authorized Combo", amount: "25" }]);

    const mcpAsk = await (await mcpCall("ask_data", { question: "list catalog_items" }, relViewerToken)).json();
    expect(JSON.parse(mcpAsk.result.content[0].text).data.rows).toEqual([{ item_id: "I2", name: "Authorized Combo", amount: "25" }]);
  });

  test("enforces tree-conjunctive RLS across chained multi-hop relationships", async () => {
    // REST visual (table, DuckDB agg, TS measure)
    const tblRes = await post("/api/visuals/query", { visual: accountsTableVisual }, chainViewerToken);
    expect(tblRes.status).toBe(200);
    expect((await tblRes.json()).rows).toEqual([{ account_id: "A2", label: "Valid Account", value: "40" }]);

    const sumRes = await post("/api/visuals/query", { visual: accountsSumVisual }, chainViewerToken);
    expect(sumRes.status).toBe(200);
    expect((await sumRes.json()).rows).toEqual([{ y_0: 40 }]);

    const tsRes = await post("/api/visuals/query", { visual: accountsTsMeasureVisual }, chainViewerToken);
    expect(tsRes.status).toBe(200);
    expect((await tsRes.json()).rows).toEqual([{ y_0: 40 }]);

    // REST slicer
    expect(await (await post("/api/slicers/values", { tableName: "accounts", column: "label" }, chainViewerToken)).json())
      .toEqual({ values: ["Valid Account"] });

    // Embed visual + slicer
    const emb = (await (await post("/api/security/embeds", { name: "Chain Share", reportId: report.id, roleId: roleChain }, apiToken)).json()).embed;
    expect((await (await post("/api/visuals/query", { visualId: accountsTableVisual.id, embedToken: emb.token })).json()).rows)
      .toEqual([{ account_id: "A2", label: "Valid Account", value: "40" }]);
    expect((await (await post("/api/visuals/query", { visualId: accountsSumVisual.id, embedToken: emb.token })).json()).rows)
      .toEqual([{ y_0: 40 }]);
    expect(await (await post("/api/slicers/values", { slicerId: "sl_account_label", embedToken: emb.token })).json())
      .toEqual({ values: ["Valid Account"] });

    // MCP visual
    const mcpSum = await (await mcpCall("query_visual_data", {
      tableName: "accounts",
      type: "kpi",
      yField: "value",
      agg: "sum",
    }, chainViewerToken)).json();
    expect(JSON.parse(mcpSum.result.content[0].text).rows).toEqual([{ y_0: 40 }]);
  });

  test("enforces neq, conflicting rules, empty rule values, empty role rules, and unreachable tables", async () => {
    // Empty rules list fails closed with 403 on all consumers
    expect((await post("/api/visuals/query", { visual: itemsTableVisual }, emptyRulesToken)).status).toBe(403);
    expect((await post("/api/slicers/values", { tableName: "catalog_items", column: "name" }, emptyRulesToken)).status).toBe(403);
    const emptyEmbed = (await (await post("/api/security/embeds", { name: "Empty Role", reportId: report.id, roleId: roleEmpty }, apiToken)).json()).embed;
    expect((await post("/api/visuals/query", { visualId: itemsTableVisual.id, embedToken: emptyEmbed.token })).status).toBe(403);
    const mcpEmpty = await (await mcpCall("query_visual_data", { tableName: "catalog_items", type: "kpi", yField: "amount", agg: "sum" }, emptyRulesToken)).json();
    expect(mcpEmpty.result.isError).toBe(true);

    // Unrelated table without relationship path fails closed
    expect((await post("/api/visuals/query", { visual: { ...itemsTableVisual, tableName: "unlinked_table" } }, relViewerToken)).status).toBe(403);
    expect((await post("/api/slicers/values", { tableName: "unlinked_table", column: "id" }, relViewerToken)).status).toBe(403);

    // Conflicting rules on related table return 0 rows
    await app.db.metadataExec("UPDATE _bi_rls_roles SET rules_json = ? WHERE id = ?", [
      JSON.stringify([
        { tableName: "item_grants", column: "region", operator: "eq", values: ["EU"] },
        { tableName: "item_grants", column: "region", operator: "neq", values: ["EU"] },
      ]),
      roleRel,
    ]);
    expect((await (await post("/api/visuals/query", { visual: itemsTableVisual }, relViewerToken)).json()).rows).toEqual([]);
    expect((await (await post("/api/slicers/values", { tableName: "catalog_items", column: "name" }, relViewerToken)).json()).values).toEqual([]);

    // Empty neq values on related table fail closed (0 rows, never admits all)
    await app.db.metadataExec("UPDATE _bi_rls_roles SET rules_json = ? WHERE id = ?", [
      JSON.stringify([{ tableName: "item_grants", column: "region", operator: "neq", values: [] }]),
      roleRel,
    ]);
    expect((await (await post("/api/visuals/query", { visual: itemsTableVisual }, relViewerToken)).json()).rows).toEqual([]);

    // Rule referencing missing column on target table fails closed
    await app.db.metadataExec("UPDATE _bi_rls_roles SET rules_json = ? WHERE id = ?", [
      JSON.stringify([{ tableName: "catalog_items", column: "missing_col", operator: "eq", values: ["x"] }]),
      roleRel,
    ]);
    expect((await post("/api/visuals/query", { visual: itemsTableVisual }, relViewerToken)).status).toBe(403);
  });

  test("fails closed on ambiguous, reversed-duplicate, cyclic, self-referencing, and invalid relationships", async () => {
    const emb = (await (await post("/api/security/embeds", { name: "Amb Check", reportId: report.id, roleId: roleRel }, apiToken)).json()).embed;

    const assertAllBlocked = async () => {
      expect((await post("/api/visuals/query", { visual: itemsTableVisual }, relViewerToken)).status).toBe(403);
      expect((await post("/api/slicers/values", { tableName: "catalog_items", column: "name" }, relViewerToken)).status).toBe(403);
      expect((await post("/api/visuals/query", { visualId: itemsTableVisual.id, embedToken: emb.token })).status).toBe(403);
      expect((await post("/api/slicers/values", { slicerId: "sl_item_name", embedToken: emb.token })).status).toBe(403);
      const mcp = await (await mcpCall("query_visual_data", { tableName: "catalog_items", type: "table", yField: "amount", agg: "sum" }, relViewerToken)).json();
      expect(mcp.result.isError).toBe(true);
    };

    // 1. Duplicate active relationship between same tables (same direction)
    await resetRelationships();
    await app.db.metadataExec(
      "INSERT INTO _bi_relationships VALUES ('rel_dup_same', 'catalog_items', 'name', 'item_grants', 'region', 'many-to-one', TRUE)"
    );
    await assertAllBlocked();

    // 2. Duplicate active relationship in reverse direction
    await resetRelationships();
    await app.db.metadataExec(
      "INSERT INTO _bi_relationships VALUES ('rel_dup_rev', 'item_grants', 'item_id', 'catalog_items', 'item_id', 'one-to-many', TRUE)"
    );
    await assertAllBlocked();

    // 3. Inactive duplicate should NOT block valid single active relationship
    await resetRelationships();
    await app.db.metadataExec(
      "INSERT INTO _bi_relationships VALUES ('rel_dup_inactive', 'item_grants', 'item_id', 'catalog_items', 'item_id', 'one-to-many', FALSE)"
    );
    expect((await post("/api/visuals/query", { visual: itemsTableVisual }, relViewerToken)).status).toBe(200);

    // 4. Cyclic relationship graph (catalog_items - item_grants - teams - catalog_items)
    await resetRelationships();
    await app.db.metadataExec(
      "INSERT INTO _bi_relationships VALUES ('rel_cycle_1', 'item_grants', 'region', 'teams', 'region', 'many-to-one', TRUE)"
    );
    await app.db.metadataExec(
      "INSERT INTO _bi_relationships VALUES ('rel_cycle_2', 'teams', 'team_id', 'catalog_items', 'item_id', 'one-to-many', TRUE)"
    );
    await assertAllBlocked();

    // 5. Self-referencing relationship
    await resetRelationships();
    await app.db.metadataExec(
      "INSERT INTO _bi_relationships VALUES ('rel_self', 'catalog_items', 'item_id', 'catalog_items', 'item_id', 'one-to-one', TRUE)"
    );
    await assertAllBlocked();

    // 6. Invalid relationship cardinality
    await resetRelationships();
    await app.db.metadataExec(
      "INSERT INTO _bi_relationships VALUES ('rel_bad_card', 'catalog_items', 'item_id', 'unlinked_table', 'id', 'many-to-many', TRUE)"
    );
    await assertAllBlocked();

    // 7. Relationship referencing internal _bi_ table
    await resetRelationships();
    await app.db.metadataExec(
      "INSERT INTO _bi_relationships VALUES ('rel_internal', 'catalog_items', 'item_id', '_bi_settings', 'key', 'many-to-one', TRUE)"
    );
    await assertAllBlocked();

    // 8. Missing column on relationship endpoint
    await resetRelationships();
    await app.db.metadataExec(
      "UPDATE _bi_relationships SET to_column = 'nonexistent_col' WHERE id = 'rel_items_grants'"
    );
    await assertAllBlocked();

    // 9. Chained cycle (accounts - account_assignments - teams - accounts)
    await resetRelationships();
    await app.db.metadataExec(
      "INSERT INTO _bi_relationships VALUES ('rel_chain_cycle', 'teams', 'team_id', 'accounts', 'account_id', 'many-to-one', TRUE)"
    );
    expect((await post("/api/visuals/query", { visual: accountsTableVisual }, chainViewerToken)).status).toBe(403);
    expect((await post("/api/slicers/values", { tableName: "accounts", column: "label" }, chainViewerToken)).status).toBe(403);

    // 10. Case-variant duplicate relationship must NOT allow split-row bypass
    await resetRelationships();
    await app.db.metadataExec(
      "INSERT INTO _bi_relationships VALUES ('rel_case_dup', 'catalog_items', 'item_id', 'ITEM_GRANTS', 'item_id', 'many-to-one', TRUE)"
    );
    await app.db.metadataExec("UPDATE _bi_rls_roles SET rules_json = ? WHERE id = ?", [
      JSON.stringify([
        { tableName: "item_grants", column: "region", operator: "eq", values: ["EU"] },
        { tableName: "ITEM_GRANTS", column: "segment", operator: "eq", values: ["Enterprise"] },
      ]),
      roleRel,
    ]);
    await assertAllBlocked();

    // 11. Case-variant rules with a single valid relationship combine conjunctively on the same row
    await resetRelationships();
    const caseConjRes = await post("/api/visuals/query", { visual: itemsTableVisual }, relViewerToken);
    expect(caseConjRes.status).toBe(200);
    expect((await caseConjRes.json()).rows).toEqual([{ item_id: "I2", name: "Authorized Combo", amount: "25" }]);
    await app.db.metadataExec("UPDATE _bi_rls_roles SET rules_json = ? WHERE id = ?", [JSON.stringify(relRules), roleRel]);

    // 12. Case-variant self-referencing relationship
    await resetRelationships();
    await app.db.metadataExec(
      "INSERT INTO _bi_relationships VALUES ('rel_case_self', 'catalog_items', 'item_id', 'CATALOG_ITEMS', 'item_id', 'one-to-one', TRUE)"
    );
    await assertAllBlocked();

    // 13. Case-variant cycle
    await resetRelationships();
    await app.db.metadataExec(
      "INSERT INTO _bi_relationships VALUES ('rel_case_cycle', 'item_grants', 'item_id', 'CATALOG_ITEMS', 'item_id', 'one-to-many', TRUE)"
    );
    await assertAllBlocked();

    // 14. Diamond graph fails closed, while cycle in an unrelated disconnected component does not block valid component
    await resetRelationships();
    await app.db.metadataExec(
      "INSERT INTO _bi_relationships VALUES ('rel_disconn_1', 'unlinked_table', 'id', 'unlinked_b', 'id', 'many-to-one', TRUE)"
    );
    await app.db.metadataExec(
      "INSERT INTO _bi_relationships VALUES ('rel_disconn_2', 'unlinked_b', 'id', 'unlinked_c', 'id', 'many-to-one', TRUE)"
    );
    await app.db.metadataExec(
      "INSERT INTO _bi_relationships VALUES ('rel_disconn_3', 'unlinked_c', 'id', 'unlinked_table', 'id', 'many-to-one', TRUE)"
    );
    expect((await post("/api/visuals/query", { visual: itemsTableVisual }, relViewerToken)).status).toBe(200);

    await app.db.metadataExec(
      "INSERT INTO _bi_relationships VALUES ('rel_diamond_1', 'catalog_items', 'item_id', 'unlinked_table', 'id', 'many-to-one', TRUE)"
    );
    await app.db.metadataExec(
      "INSERT INTO _bi_relationships VALUES ('rel_diamond_2', 'unlinked_table', 'id', 'item_grants', 'item_id', 'many-to-one', TRUE)"
    );
    await assertAllBlocked();
  });

  test("enforces typed neq/eq semantics for DOUBLE, DECIMAL, BOOLEAN, NULL join keys, and invalid cross-filter edges", async () => {
    // Create tables with DOUBLE (including NULL/NaN/Infinity), DECIMAL, BOOLEAN, and NULL join keys
    await app.db.query(`
      CREATE OR REPLACE TABLE typed_metrics (
        metric_id VARCHAR,
        score DOUBLE,
        budget DECIMAL(18, 2),
        active BOOLEAN
      );
      INSERT INTO typed_metrics VALUES
        ('M1', 10.0, 100.00, TRUE),
        ('M2', 20.5, 250.50, FALSE),
        ('M3', NULL, NULL, NULL),
        ('M4', CAST('NaN' AS DOUBLE), 300.00, TRUE),
        ('M5', CAST('Infinity' AS DOUBLE), 400.00, FALSE);

      CREATE OR REPLACE TABLE null_key_parent (
        parent_id VARCHAR,
        label VARCHAR
      );
      INSERT INTO null_key_parent VALUES
        ('K1', 'Allowed Parent'),
        ('K2', 'Denied Parent'),
        (NULL, 'Null Key Parent');

      CREATE OR REPLACE TABLE null_key_grants (
        parent_id VARCHAR,
        status VARCHAR
      );
      INSERT INTO null_key_grants VALUES
        ('K1', 'open'),
        ('K2', 'blocked'),
        (NULL, 'open');
    `);

    const metricsVisual: VisualConfig = {
      id: "vis_metrics_table",
      pageId: "pg_rel",
      title: "Typed Metrics",
      type: "table",
      tableName: "typed_metrics",
      xField: "metric_id",
      sortBy: "x_asc",
      yFields: [],
      x: 0,
      y: 0,
      w: 6,
      h: 4,
    };

    // DOUBLE neq:[10] must exclude 10.0, NULL, NaN, and Infinity (no '10.0' != '10' bypass!)
    await app.db.metadataExec("UPDATE _bi_rls_roles SET rules_json = ? WHERE id = ?", [
      JSON.stringify([{ tableName: "typed_metrics", column: "score", operator: "neq", values: [10] }]),
      roleRel,
    ]);
    const dblNeq = await post("/api/visuals/query", { visual: metricsVisual }, relViewerToken);
    expect(dblNeq.status).toBe(200);
    expect((await dblNeq.json()).rows.map((r: Record<string, unknown>) => r.metric_id)).toEqual(["M2"]);

    // DOUBLE eq:[10] must match 10.0 (not drop authorized rows)
    await app.db.metadataExec("UPDATE _bi_rls_roles SET rules_json = ? WHERE id = ?", [
      JSON.stringify([{ tableName: "typed_metrics", column: "score", operator: "eq", values: [10] }]),
      roleRel,
    ]);
    const dblEq = await post("/api/visuals/query", { visual: metricsVisual }, relViewerToken);
    expect(dblEq.status).toBe(200);
    expect((await dblEq.json()).rows.map((r: Record<string, unknown>) => r.metric_id)).toEqual(["M1"]);

    // DECIMAL neq:["100"] must exclude 100.00 and NULL
    await app.db.metadataExec("UPDATE _bi_rls_roles SET rules_json = ? WHERE id = ?", [
      JSON.stringify([{ tableName: "typed_metrics", column: "budget", operator: "neq", values: ["100"] }]),
      roleRel,
    ]);
    const decNeq = await post("/api/visuals/query", { visual: metricsVisual }, relViewerToken);
    expect(decNeq.status).toBe(200);
    expect((await decNeq.json()).rows.map((r: Record<string, unknown>) => r.metric_id)).toEqual(["M2", "M4", "M5"]);

    // BOOLEAN neq:["TRUE"] (case-insensitive) must exclude TRUE and NULL
    await app.db.metadataExec("UPDATE _bi_rls_roles SET rules_json = ? WHERE id = ?", [
      JSON.stringify([{ tableName: "typed_metrics", column: "active", operator: "neq", values: ["TRUE"] }]),
      roleRel,
    ]);
    const boolNeq = await post("/api/visuals/query", { visual: metricsVisual }, relViewerToken);
    expect(boolNeq.status).toBe(200);
    expect((await boolNeq.json()).rows.map((r: Record<string, unknown>) => r.metric_id)).toEqual(["M2", "M5"]);

    // Invalid non-numeric neq literal on numeric column fails closed with 403
    await app.db.metadataExec("UPDATE _bi_rls_roles SET rules_json = ? WHERE id = ?", [
      JSON.stringify([{ tableName: "typed_metrics", column: "score", operator: "neq", values: ["10,000"] }]),
      roleRel,
    ]);
    expect((await post("/api/visuals/query", { visual: metricsVisual }, relViewerToken)).status).toBe(403);

    // NULL join keys under related neq rule must never leak NULL-key rows
    await app.db.metadataExec(
      "INSERT INTO _bi_relationships VALUES ('rel_null_keys', 'null_key_parent', 'parent_id', 'null_key_grants', 'parent_id', 'many-to-one', TRUE)"
    );
    await app.db.metadataExec("UPDATE _bi_rls_roles SET rules_json = ? WHERE id = ?", [
      JSON.stringify([{ tableName: "null_key_grants", column: "status", operator: "neq", values: ["blocked"] }]),
      roleRel,
    ]);
    const nullKeyRes = await post(
      "/api/visuals/query",
      { visual: { ...metricsVisual, tableName: "null_key_parent", xField: "label" } },
      relViewerToken
    );
    expect(nullKeyRes.status).toBe(200);
    expect((await nullKeyRes.json()).rows).toEqual([{ parent_id: "K1", label: "Allowed Parent" }]);

    // Cross-filter over an invalid-only active relationship fails closed instead of falling through
    await resetRelationships();
    await app.db.metadataExec("DELETE FROM _bi_relationships WHERE id = 'rel_items_grants'");
    await app.db.metadataExec(
      "INSERT INTO _bi_relationships VALUES ('rel_invalid_only', 'catalog_items', 'item_id', 'item_grants', 'item_id', 'many-to-many', TRUE)"
    );
    await app.db.metadataExec("UPDATE _bi_rls_roles SET rules_json = ? WHERE id = ?", [
      JSON.stringify([{ tableName: "catalog_items", column: "item_id", operator: "eq", values: ["I2"] }]),
      roleRel,
    ]);
    const badCrossRls = await post(
      "/api/visuals/query",
      {
        visual: itemsTableVisual,
        filters: [{ tableName: "item_grants", column: "region", values: ["EU"] }],
      },
      relViewerToken
    );
    expect(badCrossRls.status).toBe(403);
    const badCrossAdmin = await post(
      "/api/visuals/query",
      {
        visual: itemsTableVisual,
        filters: [{ tableName: "item_grants", column: "region", values: ["EU"] }],
      },
      apiToken
    );
    expect(badCrossAdmin.status).toBe(400);

    // Invalid slicer column returns 403 under RLS / 400 for admin instead of 500
    expect((await post("/api/slicers/values", { tableName: "catalog_items", column: "no_such_col" }, relViewerToken)).status).toBe(403);
    expect((await post("/api/slicers/values", { tableName: "catalog_items", column: "no_such_col" }, apiToken)).status).toBe(400);
  });

  test("scopes multi-component rules per component while failing closed on unruled components, local cycles/invalid edges, and malformed disconnected rules", async () => {
    // Give roleRel rules covering TWO disconnected components:
    // Component 1: catalog_items - item_grants (conjunctive rules on item_grants)
    // Component 2: accounts - account_assignments - teams (chained conjunctive rules)
    // Component 3: unlinked_table (NO rule — must fail closed!)
    await app.db.metadataExec("UPDATE _bi_rls_roles SET rules_json = ? WHERE id = ?", [
      JSON.stringify([...relRules, ...chainRules]),
      roleRel,
    ]);

    const emb = (await (await post("/api/security/embeds", { name: "Multi Comp", reportId: report.id, roleId: roleRel }, apiToken)).json()).embed;

    // Component 1 enforces full item_grants conjunction (only I2).
    const comp1Res = await post("/api/visuals/query", { visual: itemsTableVisual }, relViewerToken);
    expect(comp1Res.status).toBe(200);
    expect((await comp1Res.json()).rows).toEqual([{ item_id: "I2", name: "Authorized Combo", amount: "25" }]);

    // Component 2 enforces full chained conjunction across account_assignments + teams (only A2).
    const comp2Res = await post("/api/visuals/query", { visual: accountsTableVisual }, relViewerToken);
    expect(comp2Res.status).toBe(200);
    expect((await comp2Res.json()).rows).toEqual([{ account_id: "A2", label: "Valid Account", value: "40" }]);

    // Component 3 (unruled disconnected table) MUST fail closed with 403 across visual, slicer, and MCP.
    expect((await post("/api/visuals/query", { visual: { ...itemsTableVisual, tableName: "unlinked_table" } }, relViewerToken)).status).toBe(403);
    expect((await post("/api/slicers/values", { tableName: "unlinked_table", column: "id" }, relViewerToken)).status).toBe(403);
    const mcpUnlinked = await (await mcpCall("query_visual_data", {
      tableName: "unlinked_table",
      type: "kpi",
      yField: "value",
      agg: "sum",
    }, relViewerToken)).json();
    expect(mcpUnlinked.result.isError).toBe(true);

    // Invalid edge inside Component 1 fails closed on Component 1 (even with a direct rule on catalog_items),
    // while Component 2 remains scoped and unaffected.
    await app.db.metadataExec("UPDATE _bi_rls_roles SET rules_json = ? WHERE id = ?", [
      JSON.stringify([
        { tableName: "catalog_items", column: "item_id", operator: "eq", values: ["I2"] },
        ...chainRules,
      ]),
      roleRel,
    ]);
    await app.db.metadataExec(
      "INSERT INTO _bi_relationships VALUES ('rel_comp1_invalid', 'catalog_items', 'item_id', 'item_grants', 'item_id', 'many-to-many', TRUE)"
    );
    expect((await post("/api/visuals/query", { visual: itemsTableVisual }, relViewerToken)).status).toBe(403);
    expect((await post("/api/visuals/query", { visualId: itemsTableVisual.id, embedToken: emb.token })).status).toBe(403);
    const comp2StillValid = await post("/api/visuals/query", { visual: accountsTableVisual }, relViewerToken);
    expect(comp2StillValid.status).toBe(200);
    expect((await comp2StillValid.json()).rows).toEqual([{ account_id: "A2", label: "Valid Account", value: "40" }]);

    // Cycle in Component 2 fails closed on Component 2 while Component 1 (once clean) stays scoped.
    await resetRelationships();
    await app.db.metadataExec(
      "INSERT INTO _bi_relationships VALUES ('rel_comp2_cycle', 'teams', 'team_id', 'accounts', 'account_id', 'many-to-one', TRUE)"
    );
    expect((await post("/api/visuals/query", { visual: accountsTableVisual }, relViewerToken)).status).toBe(403);
    expect((await post("/api/visuals/query", { visualId: accountsTableVisual.id, embedToken: emb.token })).status).toBe(403);
    const comp1Clean = await post("/api/visuals/query", { visual: itemsTableVisual }, relViewerToken);
    expect(comp1Clean.status).toBe(200);
    expect((await comp1Clean.json()).rows).toEqual([{ item_id: "I2", name: "Authorized Combo", amount: "25" }]);

    // Cross-filter referencing a disconnected ruled table over an invalid edge fails closed with 403.
    await resetRelationships();
    await app.db.metadataExec(
      "INSERT INTO _bi_relationships VALUES ('rel_bad_cross_comp', 'catalog_items', 'item_id', 'accounts', 'account_id', 'many-to-many', TRUE)"
    );
    expect((await post(
      "/api/visuals/query",
      {
        visual: itemsTableVisual,
        filters: [{ tableName: "accounts", column: "account_id", values: ["A2"] }],
      },
      relViewerToken
    )).status).toBe(403);

    // Structurally malformed rules on a disconnected table must NEVER be silently skipped by per-component scoping.
    await resetRelationships();
    const emptyGraph = buildPolicyGraph([]);
    const validCatalogRule: RlsRule = { tableName: "catalog_items", column: "item_id", operator: "eq", values: ["I2"] };
    await expect(
      composeRowPolicyClause(app.db, "catalog_items", emptyGraph, [
        validCatalogRule,
        { tableName: "accounts", column: "account_id", operator: "like" as "eq", values: ["A2"] },
      ])
    ).rejects.toThrow("Invalid row policy.");
    await expect(
      composeRowPolicyClause(app.db, "catalog_items", emptyGraph, [
        validCatalogRule,
        { tableName: "accounts", column: "account_id", operator: "eq", values: [Number.NaN] },
      ])
    ).rejects.toThrow("Invalid row policy.");
    await expect(
      composeRowPolicyClause(app.db, "catalog_items", emptyGraph, [
        validCatalogRule,
        { tableName: "accounts", column: "account_id", operator: "eq", values: [null as unknown as string] },
      ])
    ).rejects.toThrow("Invalid row policy.");
    await expect(
      composeRowPolicyClause(app.db, "catalog_items", emptyGraph, [
        validCatalogRule,
        { tableName: "accounts", column: "account_id", operator: "eq", values: "A2" as unknown as string[] },
      ])
    ).rejects.toThrow("Invalid row policy.");
  });
});

test("row policy identifier and predicate helpers fail closed on invalid inputs", () => {
  expect(isPolicyIdentifier("sales_enriched")).toBe(true);
  expect(isPolicyIdentifier("_bi_settings")).toBe(false);
  expect(isPolicyIdentifier("items; DROP TABLE x")).toBe(false);
  expect(isPolicyIdentifier("")).toBe(false);

  expect(compileRulePredicate({ tableName: "t", column: "c", operator: "eq", values: ["a'b"] }, "t"))
    .toBe(`CAST("t"."c" AS VARCHAR) IN ('a''b')`);
  expect(compileRulePredicate({ tableName: "t", column: "c", operator: "neq", values: [] }, "t"))
    .toBe("1 = 0");
  expect(compileRulePredicate({ tableName: "t", column: "n", operator: "neq", values: [10] }, "t", "DOUBLE"))
    .toBe(`("t"."n" IS NOT NULL AND NOT isnan("t"."n") AND NOT isinf("t"."n") AND "t"."n" NOT IN (10))`);
  expect(compileRulePredicate({ tableName: "t", column: "b", operator: "neq", values: ["TRUE"] }, "t", "BOOLEAN"))
    .toBe(`("t"."b" IS NOT NULL AND "t"."b" NOT IN (TRUE))`);
  expect(() => compileRulePredicate({ tableName: "t", column: "n", operator: "neq", values: ["bad"] }, "t", "DOUBLE")).toThrow();
  expect(() => compileRulePredicate({ tableName: "t", column: "b", operator: "neq", values: ["yes"] }, "t", "BOOLEAN")).toThrow();
  expect(() => compileRulePredicate({ tableName: "_bi_rls_roles", column: "c", operator: "eq", values: ["x"] })).toThrow();
  expect(() => compileRulePredicate({ tableName: "t", column: "c", operator: "like" as "eq", values: ["x"] })).toThrow();
  expect(() => compileRulePredicate({ tableName: "t", column: "c", operator: "eq", values: [Number.NaN] })).toThrow();
  expect(() => compileRulePredicate({ tableName: "t", column: "c", operator: "eq", values: [null as unknown as string] })).toThrow();

  const invalidOnlyGraph = buildPolicyGraph([
    {
      id: "rel_bad",
      fromTable: "catalog_items",
      fromColumn: "item_id",
      toTable: "item_grants",
      toColumn: "item_id",
      cardinality: "many-to-many" as "many-to-one",
      active: true,
    },
  ]);
  expect(() => resolveDirectRelationship(invalidOnlyGraph, "catalog_items", "ITEM_GRANTS", 403)).toThrow();
});
