import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DuckDBInstance } from "@duckdb/node-api";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readRemoteDatabase, readS3Parquet } from "./engine/connectorSources";
import { redactOutboundUrl, safeFetch } from "./engine/safeFetch";
import { SecretStorage } from "./engine/secretStorage";
import { createFairBIServer } from "./index";
import type { FairBIDatabase } from "./db/duckdb";

const randomKey = () => randomBytes(32).toString("hex");

function withEnv(vars: Record<string, string | undefined>) {
  const previous = new Map(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of previous) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

describe("redactOutboundUrl", () => {
  test("strips userinfo, path secrets, query tokens, and fragments", () => {
    expect(
      redactOutboundUrl("https://hooks.slack.com/services/T000/B000/SECRET_TOKEN?sig=abc123#frag")
    ).toBe("https://hooks.slack.com");
    expect(
      redactOutboundUrl("https://user:s3cr3t@api.example.com:8443/v1/feed/tok?key=xyz#top")
    ).toBe("https://api.example.com:8443");
    expect(
      redactOutboundUrl("https://hooks.example.com:443/services/secret")
    ).toBe("https://hooks.example.com");
    expect(
      redactOutboundUrl("http://[::1]:8080/webhook/secret?token=1#frag")
    ).toBe("http://[::1]:8080");
    expect(
      redactOutboundUrl("https://[2001:db8::1]:8443/feed/secret?sig=1")
    ).toBe("https://[2001:db8::1]:8443");
    expect(
      redactOutboundUrl("postgres://admin:superpass@db.example.com:5432/analytics?sslmode=verify-full")
    ).toBe("postgres://db.example.com:5432");
    expect(
      redactOutboundUrl("mysql://reader:pw@[2001:db8::2]:3306/prod")
    ).toBe("mysql://[2001:db8::2]:3306");
    expect(
      redactOutboundUrl("s3://my-private-bucket/prefix/secret/*.parquet")
    ).toBe("s3://my-private-bucket");
  });

  test("handles schemeless endpoints strictly and never leaks invalid strings", () => {
    expect(redactOutboundUrl("minio.example.com:9000/bucket", { allowSchemelessHost: true })).toBe(
      "https://minio.example.com:9000"
    );
    expect(redactOutboundUrl("minio.example.com:9000")).toBeNull();
    expect(redactOutboundUrl("my-secret-api-key", { allowSchemelessHost: true })).toBeNull();
    expect(redactOutboundUrl("user:pass@example.com", { allowSchemelessHost: true })).toBeNull();
    expect(redactOutboundUrl("host=127.0.0.1 user=root password=secret", { allowSchemelessHost: true })).toBeNull();
    expect(redactOutboundUrl("not a url secret-token-123")).toBeNull();
    expect(redactOutboundUrl("javascript:alert(1)")).toBeNull();
    expect(redactOutboundUrl("file:///etc/passwd")).toBeNull();
    expect(redactOutboundUrl("https://user:pass@")).toBeNull();
    expect(redactOutboundUrl("")).toBeNull();
  });
});

describe("SecretStorage encryption & AAD binding", () => {
  test("binds ciphertext to its context and rejects unconfigured sealing", () => {
    const storage = new SecretStorage(randomKey());
    const secret = "https://hooks.slack.com/services/T1/B1/TOPSECRET";
    const sealed = storage.seal(secret, "alert:alt_1:webhook_url");
    expect(storage.encrypted(sealed)).toBe(true);
    expect(sealed).not.toContain("TOPSECRET");
    expect(storage.open(sealed, "alert:alt_1:webhook_url")).toBe(secret);
    expect(() => storage.open(sealed, "alert:alt_2:webhook_url")).toThrow();
    expect(() => storage.open(sealed, "connector:alt_1")).toThrow();

    const unconfigured = new SecretStorage(undefined);
    expect(unconfigured.isConfigured).toBe(false);
    expect(() => unconfigured.seal(secret, "alert:alt_1:webhook_url")).toThrow("FAIR_BI_DATA_KEY");
  });
});

describe("Connector and alert URL protection at rest and in responses (issue #10)", () => {
  let app: Awaited<ReturnType<typeof createFairBIServer>>;
  let base: string;
  let mockServer: ReturnType<typeof Bun.serve>;
  let mockOrigin: string;
  let restoreEnv: () => void;
  const receivedPaths: string[] = [];
  const receivedWebhookPayloads: unknown[] = [];

  const apiToken = randomKey();
  const mcpToken = randomKey();
  const dataKey = randomKey();

  const authFetch = (route: string, init: RequestInit = {}, token = apiToken) => {
    const headers = new Headers(init.headers);
    if (init.body !== undefined) headers.set("content-type", "application/json");
    headers.set("authorization", `Bearer ${token}`);
    return fetch(base + route, { ...init, headers });
  };

  const rpc = (name: string, args: object = {}) =>
    authFetch(
      "/mcp",
      {
        method: "POST",
        headers: { accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      },
      mcpToken
    );

  beforeAll(async () => {
    mockServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        receivedPaths.push(url.pathname + url.search);
        if (req.method === "POST" && url.pathname.startsWith("/hooks/")) {
          receivedWebhookPayloads.push(await req.json());
          return new Response("ok", { status: 200 });
        }
        if (url.pathname.startsWith("/feed/")) {
          return Response.json([{ region: "EU", revenue: 42 }]);
        }
        return new Response("not found", { status: 404 });
      },
    });
    mockOrigin = `http://127.0.0.1:${mockServer.port}`;
    restoreEnv = withEnv({
      FAIR_BI_API_TOKEN: apiToken,
      FAIR_BI_MCP_TOKEN: mcpToken,
      FAIR_BI_EMBED_SECRET: randomKey(),
      FAIR_BI_DATA_KEY: dataKey,
      FAIR_BI_OUTBOUND_PRIVATE_ORIGINS: mockOrigin,
    });
    app = await createFairBIServer({ dbPath: ":memory:", port: 0, seed: false, startScheduler: false });
    base = `http://127.0.0.1:${app.server.port}`;
    await app.db.persistRowsToTable("metrics", [{ region: "EU", revenue: 100 }], { sourceType: "seed" });
  });

  afterAll(() => {
    app?.stop();
    mockServer?.stop(true);
    restoreEnv?.();
  });

  test("encrypts all connector URL types at rest, redacts REST/MCP responses, and decrypts for sync", async () => {
    const feedPathToken = "FEED_PATH_SECRET_987";
    const feedQueryToken = "FEED_QUERY_SECRET_654";
    const feedUrl = `${mockOrigin}/feed/${feedPathToken}?sig=${feedQueryToken}`;
    const csvSecret = "CSV_PATH_SECRET_321";
    const s3EndpointSecret = "S3_KEY_SECRET_111";
    const pgPassword = "PG_PASSWORD_SECRET_222";
    const mysqlPassword = "MYSQL_PASSWORD_SECRET_333";

    const specs = [
      { name: "JSON Feed", type: "http_json", targetTable: "t_json_feed", config: { url: feedUrl, jsonPath: "" } },
      { name: "CSV Feed", type: "http_csv", targetTable: "t_csv_feed", config: { url: `https://files.example.test/${csvSecret}/data.csv?token=abc` } },
      {
        name: "S3 Parquet",
        type: "s3_parquet",
        targetTable: "t_s3_feed",
        config: {
          s3Uri: "s3://private-bucket/secret-dir/*.parquet",
          region: "us-east-1",
          endpoint: "minio.example.test:9000",
          accessKeyId: "AKIA_TEST",
          secretAccessKey: s3EndpointSecret,
        },
      },
      {
        name: "Postgres",
        type: "postgres",
        targetTable: "t_pg_feed",
        config: { connectionString: `postgres://svc_ro:${pgPassword}@pg.example.test:5432/prod?sslmode=verify-full`, query: "SELECT 1" },
      },
      {
        name: "MySQL",
        type: "mysql",
        targetTable: "t_mysql_feed",
        config: { connectionString: `mysql://svc_ro:${mysqlPassword}@mysql.example.test:3306/prod?sslmode=verify-full`, query: "SELECT 1" },
      },
    ];

    const createdIds = new Map<string, string>();
    for (const spec of specs) {
      const res = await authFetch("/api/connectors", { method: "POST", body: JSON.stringify(spec) });
      expect(res.status).toBe(201);
      const bodyText = await res.text();
      for (const secret of [feedPathToken, feedQueryToken, csvSecret, s3EndpointSecret, pgPassword, mysqlPassword, "AKIA_TEST", "secret-dir", "svc_ro"]) {
        expect(bodyText).not.toContain(secret);
      }
      const parsed = JSON.parse(bodyText);
      expect(parsed.connector.config.hasSecret).toBe(true);
      createdIds.set(spec.name, parsed.connector.id);
    }

    // Verify raw metadata DB rows are encrypted with AES-256-GCM
    const rawRows = await app.db.metadataQuery<{ id: string; config_json: string }>("SELECT id, config_json FROM _bi_connectors");
    expect(rawRows.length).toBe(specs.length);
    for (const row of rawRows) {
      expect(row.config_json.startsWith("enc:v1:")).toBe(true);
      for (const secret of [feedPathToken, feedQueryToken, csvSecret, s3EndpointSecret, pgPassword, mysqlPassword, "open.er-api.com", "private-bucket", "pg.example.test", "mysql.example.test"]) {
        expect(row.config_json).not.toContain(secret);
      }
    }

    // Verify Postgres/MySQL/S3 redacted summaries
    const listText = await (await authFetch("/api/connectors")).text();
    const listData = JSON.parse(listText);
    const pg = listData.connectors.find((c: { name: string }) => c.name === "Postgres");
    expect(pg.config).toEqual({ hasSecret: true, connectionOrigin: "postgres://pg.example.test:5432" });
    const s3 = listData.connectors.find((c: { name: string }) => c.name === "S3 Parquet");
    expect(s3.config).toEqual({ hasSecret: true, s3Uri: "s3://private-bucket", region: "us-east-1", endpoint: "https://minio.example.test:9000" });

    // Verify MCP list_connectors also redacts everything
    const mcpListText = await (await rpc("list_connectors")).text();
    for (const secret of [feedPathToken, feedQueryToken, csvSecret, s3EndpointSecret, pgPassword, mysqlPassword, "AKIA_TEST", "secret-dir", "svc_ro"]) {
      expect(mcpListText).not.toContain(secret);
    }

    // Verify runtime sync decrypts and hits the real secret path + query token
    const jsonId = createdIds.get("JSON Feed")!;
    const syncRes = await authFetch(`/api/connectors/${jsonId}/sync`, { method: "POST" });
    expect(syncRes.status).toBe(200);
    const syncText = await syncRes.text();
    expect(syncText).not.toContain(feedPathToken);
    expect(syncText).not.toContain(feedQueryToken);
    expect(receivedPaths).toContain(`/feed/${feedPathToken}?sig=${feedQueryToken}`);
    expect(await app.db.readOnlySql("SELECT * FROM t_json_feed")).toEqual([{ region: "EU", revenue: "42" }]);
  });

  test("encrypts alert webhook URLs at rest, redacts REST/MCP responses, dispatches decrypted URL, and supports safe PATCH", async () => {
    const hookSecret = "SLACK_HOOK_SECRET_XYZ999";
    const hookQuery = "WH_SIG_TOKEN_888";
    const webhookUrl = `${mockOrigin}/hooks/${hookSecret}?sig=${hookQuery}`;
    const rotatedSecret = "ROTATED_HOOK_SECRET_777";
    const rotatedUrl = `${mockOrigin}/hooks/${rotatedSecret}`;

    const createdRes = await authFetch("/api/alerts", {
      method: "POST",
      body: JSON.stringify({
        name: "Revenue check",
        tableName: "metrics",
        field: "revenue",
        agg: "sum",
        operator: "gt",
        threshold: 50,
        webhookUrl,
      }),
    });
    expect(createdRes.status).toBe(201);
    const createdText = await createdRes.text();
    expect(createdText).not.toContain(hookSecret);
    expect(createdText).not.toContain(hookQuery);
    expect(createdText).not.toContain("webhookUrl");
    const created = JSON.parse(createdText).alert;
    expect(created.hasWebhookUrl).toBe(true);
    expect(created.webhookOrigin).toBe(mockOrigin);
    expect(created.lastStatus).toBe("triggered");
    expect(receivedPaths).toContain(`/hooks/${hookSecret}?sig=${hookQuery}`);
    expect(receivedWebhookPayloads.length).toBe(1);

    // Raw DB inspection
    const rawAlert = await app.db.metadataOne<{ webhook_url: string }>("SELECT webhook_url FROM _bi_alerts WHERE id = ?", [created.id]);
    expect(rawAlert?.webhook_url.startsWith("enc:v1:")).toBe(true);
    expect(rawAlert?.webhook_url).not.toContain(hookSecret);
    expect(rawAlert?.webhook_url).not.toContain(hookQuery);

    // REST list and evaluate redact webhook URL
    const listText = await (await authFetch("/api/alerts")).text();
    expect(listText).not.toContain(hookSecret);
    expect(listText).not.toContain(hookQuery);
    const evalText = await (await authFetch("/api/alerts/evaluate", { method: "POST" })).text();
    expect(evalText).not.toContain(hookSecret);
    expect(evalText).not.toContain(hookQuery);

    // MCP manage_alerts_and_schedules redacts webhook URL
    const mcpListText = await (await rpc("manage_alerts_and_schedules", { action: "list" })).text();
    expect(mcpListText).not.toContain(hookSecret);
    expect(mcpListText).not.toContain(hookQuery);
    const mcpEvalText = await (await rpc("manage_alerts_and_schedules", { action: "evaluate_alerts" })).text();
    expect(mcpEvalText).not.toContain(hookSecret);
    expect(mcpEvalText).not.toContain(hookQuery);

    // PATCH without webhookUrl preserves existing secret
    const patchMeta = await authFetch(`/api/alerts/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "Revenue check v2" }),
    });
    expect(patchMeta.status).toBe(200);
    const metaBody = await patchMeta.json();
    expect(metaBody.alert.name).toBe("Revenue check v2");
    expect(metaBody.alert.hasWebhookUrl).toBe(true);
    expect(metaBody.alert.webhookOrigin).toBe(mockOrigin);
    const afterMeta = await app.db.metadataOne<{ webhook_url: string }>("SELECT webhook_url FROM _bi_alerts WHERE id = ?", [created.id]);
    expect(afterMeta?.webhook_url).toBe(rawAlert?.webhook_url);

    // PATCH with redacted placeholder is rejected and preserves secret
    const patchPlaceholder = await authFetch(`/api/alerts/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ webhookUrl: `${mockOrigin}/•••` }),
    });
    expect(patchPlaceholder.status).toBe(400);
    const afterPlaceholder = await app.db.metadataOne<{ webhook_url: string }>("SELECT webhook_url FROM _bi_alerts WHERE id = ?", [created.id]);
    expect(afterPlaceholder?.webhook_url).toBe(rawAlert?.webhook_url);

    // PATCH with new webhook URL rotates secret
    const patchRotate = await authFetch(`/api/alerts/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ webhookUrl: rotatedUrl }),
    });
    expect(patchRotate.status).toBe(200);
    const rotateText = await patchRotate.text();
    expect(rotateText).not.toContain(rotatedSecret);
    await authFetch("/api/alerts/evaluate", { method: "POST" });
    expect(receivedPaths).toContain(`/hooks/${rotatedSecret}`);

    // PATCH with empty string clears webhook URL
    const patchClear = await authFetch(`/api/alerts/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ webhookUrl: "" }),
    });
    expect(patchClear.status).toBe(200);
    expect((await patchClear.json()).alert.hasWebhookUrl).toBe(false);
    const afterClear = await app.db.metadataOne<{ webhook_url: string }>("SELECT webhook_url FROM _bi_alerts WHERE id = ?", [created.id]);
    expect(afterClear?.webhook_url).toBe("");
  });

  test("error messages from invalid or unreachable URLs never leak secret paths, query params, or userinfo", async () => {
    const secretPath = "ERR_PATH_SECRET_123";
    const secretQuery = "ERR_QUERY_SECRET_456";
    const secretUser = "ERR_USER_789";
    const secretPass = "ERR_PASS_000";

    const assertions: Array<() => Promise<unknown>> = [
      () => safeFetch(`https://${secretUser}:${secretPass}@nonexistent.invalid/${secretPath}?sig=${secretQuery}`),
      () => safeFetch(`https://nonexistent.invalid/${secretPath}?sig=${secretQuery}`),
      () => safeFetch(`${mockOrigin}/${secretPath}?sig=${secretQuery}`, { method: "GET" }),
      () => readS3Parquet({ s3Uri: `not-a-uri-${secretPath}?sig=${secretQuery}` }),
      () => readRemoteDatabase("postgres", `postgres://${secretUser}:${secretPass}@nonexistent.invalid:5432/db?sslmode=verify-full`, "SELECT 1", app.db as FairBIDatabase),
    ];

    for (const run of assertions) {
      let caught = "";
      try {
        await run();
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }
      for (const secret of [secretPath, secretQuery, secretUser, secretPass]) {
        expect(caught).not.toContain(secret);
      }
    }

    // Closed-port loopback connector sync failure
    const closedPortServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const closedOrigin = `http://127.0.0.1:${closedPortServer.port}`;
    closedPortServer.stop(true);
    const restorePrivate = withEnv({ FAIR_BI_OUTBOUND_PRIVATE_ORIGINS: `${mockOrigin},${closedOrigin}` });
    try {
      const created = await (await authFetch("/api/connectors", {
        method: "POST",
        body: JSON.stringify({
          name: "Unreachable",
          type: "http_json",
          targetTable: "t_unreachable",
          config: { url: `${closedOrigin}/secret/${secretPath}?token=${secretQuery}` },
        }),
      })).json();
      const sync = await authFetch(`/api/connectors/${created.connector.id}/sync`, { method: "POST" });
      expect(sync.status).toBe(502);
      const syncText = await sync.text();
      expect(syncText).not.toContain(secretPath);
      expect(syncText).not.toContain(secretQuery);
    } finally {
      restorePrivate();
    }
  });
});

describe("Missing FAIR_BI_DATA_KEY fail-closed behavior", () => {
  test("rejects storing connector or alert webhook URLs without FAIR_BI_DATA_KEY and allows webhook-free alerts and seeded restarts", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "fair-bi-nokey-"));
    const dbPath = path.join(dir, "workspace.duckdb");
    const restore = withEnv({
      FAIR_BI_DATA_KEY: undefined,
      FAIR_BI_API_TOKEN: undefined,
      FAIR_BI_MCP_TOKEN: undefined,
      FAIR_BI_EMBED_SECRET: undefined,
    });
    let app: Awaited<ReturnType<typeof createFairBIServer>> | undefined;
    try {
      app = await createFairBIServer({ dbPath, port: 0, seed: true, startScheduler: false });
      const base = `http://127.0.0.1:${app.server.port}`;

      const conRes = await fetch(`${base}/api/connectors`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Needs Key",
          type: "http_json",
          targetTable: "needs_key",
          config: { url: "https://api.example.test/services/SECRET_PATH" },
        }),
      });
      expect(conRes.status).toBe(503);

      const alertRes = await fetch(`${base}/api/alerts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Webhook Alert",
          tableName: "sales_enriched",
          field: "revenue",
          agg: "sum",
          operator: "gt",
          threshold: 0,
          webhookUrl: "https://hooks.slack.com/services/T1/B1/SECRET",
        }),
      });
      expect(alertRes.status).toBe(503);

      const noHookRes = await fetch(`${base}/api/alerts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Local Only Alert",
          tableName: "sales_enriched",
          field: "revenue",
          agg: "sum",
          operator: "gt",
          threshold: 0,
        }),
      });
      expect(noHookRes.status).toBe(201);
      expect((await noHookRes.json()).alert.hasWebhookUrl).toBe(false);

      // Restarting without FAIR_BI_DATA_KEY still succeeds with seeded con_sample_fx
      app.stop();
      app = await createFairBIServer({ dbPath, port: 0, seed: true, startScheduler: false });
      expect((await app.db.metadataQuery("SELECT id FROM _bi_connectors WHERE id = 'con_sample_fx'")).length).toBe(1);

      // Restarting WITH FAIR_BI_DATA_KEY seals con_sample_fx
      app.stop();
      process.env.FAIR_BI_DATA_KEY = randomKey();
      app = await createFairBIServer({ dbPath, port: 0, seed: false, startScheduler: false });
      const row = await app.db.metadataOne<{ config_json: string }>("SELECT config_json FROM _bi_connectors WHERE id = 'con_sample_fx'");
      expect(row?.config_json.startsWith("enc:v1:")).toBe(true);
    } finally {
      app?.stop();
      restore();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Plaintext migration & metadata compaction (issue #10)", () => {
  test("fails closed without key, then migrates plaintext connector & alert URLs, scrubs freed pages, preserves other tables, and is idempotent", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "fair-bi-migrate-urls-"));
    const dbPath = path.join(dir, "workspace.duckdb");
    const metadataPath = `${dbPath}.metadata.duckdb`;

    const legacyConnectorSecret = "LEGACY_CONN_PATH_SECRET_AAA111";
    const legacyErrorSecret = "LEGACY_ERROR_LEAK_BBB222";
    const legacyAlertSecret = "LEGACY_ALERT_HOOK_CCC333";
    const legacyAlertQuery = "LEGACY_ALERT_SIG_DDD444";

    // Create a legacy metadata DB with plaintext connector URL, leaking last_error, plaintext alert webhook, and unrelated tables
    const seedInstance = await DuckDBInstance.create(metadataPath);
    const seedConn = await seedInstance.connect();
    await seedConn.run(`
      CREATE TABLE _bi_connectors (
        id VARCHAR PRIMARY KEY, name VARCHAR NOT NULL, type VARCHAR NOT NULL, target_table VARCHAR NOT NULL,
        config_json VARCHAR DEFAULT '{}', last_sync_at VARCHAR, last_row_count BIGINT,
        last_status VARCHAR DEFAULT 'idle', last_error VARCHAR, created_at VARCHAR NOT NULL
      );
      CREATE TABLE _bi_alerts (
        id VARCHAR PRIMARY KEY, name VARCHAR NOT NULL, table_name VARCHAR NOT NULL, field VARCHAR NOT NULL,
        agg VARCHAR NOT NULL, operator VARCHAR NOT NULL, threshold DOUBLE NOT NULL, webhook_url VARCHAR DEFAULT '',
        enabled BOOLEAN DEFAULT TRUE, last_value DOUBLE, last_status VARCHAR DEFAULT 'idle',
        last_checked_at VARCHAR, last_triggered_at VARCHAR, created_at VARCHAR NOT NULL
      );
      CREATE TABLE _bi_settings (key VARCHAR PRIMARY KEY, value_json VARCHAR NOT NULL, updated_at VARCHAR NOT NULL);
      INSERT INTO _bi_connectors VALUES (
        'con_legacy_1', 'Legacy Feed', 'http_json', 'legacy_feed',
        '{"url":"https://api.example.test/secret/${legacyConnectorSecret}"}',
        NULL, NULL, 'error', 'Failed fetching https://api.example.test/${legacyErrorSecret}', '2026-01-01T00:00:00.000Z'
      );
      INSERT INTO _bi_alerts VALUES (
        'alt_legacy_1', 'Legacy Alert', 'sales_enriched', 'revenue', 'sum', 'gt', 100,
        'https://hooks.slack.com/services/T0/B0/${legacyAlertSecret}?sig=${legacyAlertQuery}',
        TRUE, NULL, 'idle', NULL, NULL, '2026-01-01T00:00:00.000Z'
      );
      INSERT INTO _bi_settings VALUES ('keep_me', '{"ok":true}', '2026-01-01T00:00:00.000Z');
    `);
    seedConn.closeSync();
    seedInstance.closeSync();

    const restore = withEnv({
      FAIR_BI_DATA_KEY: undefined,
      FAIR_BI_API_TOKEN: undefined,
      FAIR_BI_MCP_TOKEN: undefined,
      FAIR_BI_EMBED_SECRET: undefined,
    });
    let app: Awaited<ReturnType<typeof createFairBIServer>> | undefined;
    try {
      // Without FAIR_BI_DATA_KEY, upgrading plaintext URLs must fail closed
      await expect(
        createFairBIServer({ dbPath, port: 0, seed: false, startScheduler: false })
      ).rejects.toThrow("FAIR_BI_DATA_KEY");

      // With FAIR_BI_DATA_KEY, migration encrypts, scrubs errors, and compacts metadata file
      const dataKey = randomKey();
      process.env.FAIR_BI_DATA_KEY = dataKey;
      app = await createFairBIServer({ dbPath, port: 0, seed: false, startScheduler: false });

      const connRow = await app.db.metadataOne<{ config_json: string; last_error: string }>(
        "SELECT config_json, last_error FROM _bi_connectors WHERE id = 'con_legacy_1'"
      );
      expect(connRow?.config_json.startsWith("enc:v1:")).toBe(true);
      expect(connRow?.last_error).toBe("Connector sync failed.");

      const alertRow = await app.db.metadataOne<{ webhook_url: string }>(
        "SELECT webhook_url FROM _bi_alerts WHERE id = 'alt_legacy_1'"
      );
      expect(alertRow?.webhook_url.startsWith("enc:v1:")).toBe(true);

      // Non-connector/alert tables are preserved
      const kept = await app.db.metadataOne<{ value_json: string }>(
        "SELECT value_json FROM _bi_settings WHERE key = 'keep_me'"
      );
      expect(kept?.value_json).toBe('{"ok":true}');

      // Redacted API reads still return origin only
      const base = `http://127.0.0.1:${app.server.port}`;
      const alertsBody = await (await fetch(`${base}/api/alerts`)).json();
      expect(alertsBody.alerts[0].hasWebhookUrl).toBe(true);
      expect(alertsBody.alerts[0].webhookOrigin).toBe("https://hooks.slack.com");
      const connectorsBody = await (await fetch(`${base}/api/connectors`)).json();
      expect(connectorsBody.connectors[0].config).toEqual({
        url: "https://api.example.test",
        hasSecret: true,
      });

      const firstConnCipher = connRow?.config_json;
      const firstAlertCipher = alertRow?.webhook_url;
      app.stop();

      // Raw binary scan of metadata file on disk must contain none of the migrated plaintext secrets
      const diskBytes = await readFile(metadataPath);
      const diskText = diskBytes.toString("latin1");
      for (const secret of [legacyConnectorSecret, legacyErrorSecret, legacyAlertSecret, legacyAlertQuery]) {
        expect(diskText).not.toContain(secret);
      }

      // Second startup must be idempotent (ciphertexts unchanged)
      app = await createFairBIServer({ dbPath, port: 0, seed: false, startScheduler: false });
      const connRow2 = await app.db.metadataOne<{ config_json: string }>(
        "SELECT config_json FROM _bi_connectors WHERE id = 'con_legacy_1'"
      );
      const alertRow2 = await app.db.metadataOne<{ webhook_url: string }>(
        "SELECT webhook_url FROM _bi_alerts WHERE id = 'alt_legacy_1'"
      );
      expect(connRow2?.config_json).toBe(firstConnCipher);
      expect(alertRow2?.webhook_url).toBe(firstAlertCipher);
    } finally {
      app?.stop();
      restore();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
