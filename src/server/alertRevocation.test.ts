import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { LookupAddress, LookupOptions } from "node:dns";
import dns from "node:dns/promises";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { FairBIDatabase } from "./db/duckdb";
import { AutomationEngine } from "./engine/automation";
import { BunQueryEngine } from "./engine/bunQueryEngine";
import { safeFetch } from "./engine/safeFetch";
import { VisualQueryEngine } from "./engine/visualQueryEngine";
import { createFairBIServer } from "./index";

const randomKey = () => randomBytes(32).toString("hex");

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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

describe("safeFetch abort propagation", () => {
  let slowServer: ReturnType<typeof Bun.serve>;
  let slowOrigin: string;
  let restoreEnv: () => void;
  const requestedPaths: string[] = [];
  const inFlightArrival = deferred();

  beforeAll(() => {
    slowServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const pathname = new URL(req.url).pathname;
        requestedPaths.push(pathname);
        if (pathname.startsWith("/hooks/in-flight/")) inFlightArrival.resolve();
        return new Promise<Response>((resolve) => {
          const timer = setTimeout(() => resolve(new Response("too late")), 30_000);
          req.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve(new Response("aborted", { status: 499 }));
          }, { once: true });
        });
      },
    });
    slowOrigin = `http://127.0.0.1:${slowServer.port}`;
    restoreEnv = withEnv({ FAIR_BI_OUTBOUND_PRIVATE_ORIGINS: slowOrigin });
  });

  afterAll(() => {
    slowServer?.stop(true);
    restoreEnv?.();
  });

  test("rejects immediately when pre-aborted without making a request, and aborts in-flight requests without leaking URL secrets", async () => {
    const secret = "SAFEFETCH_ABORT_SECRET_TOKEN";
    const preAborted = new AbortController();
    preAborted.abort(new Error("cancelled before start"));
    const preAbortedPath = `/hooks/pre-aborted/${secret}`;

    const preErr = await safeFetch(`${slowOrigin}${preAbortedPath}?sig=123`, {
      method: "POST",
      body: "{}",
      signal: preAborted.signal,
    }).then(() => null, (err: Error) => err.message);
    expect(preErr).toBe("Outbound request aborted.");
    expect(preErr).not.toContain(secret);
    expect(requestedPaths).not.toContain(preAbortedPath);

    const controller = new AbortController();
    const inFlight = safeFetch(`${slowOrigin}/hooks/in-flight/${secret}?sig=123`, {
      method: "POST",
      body: "{}",
      signal: controller.signal,
    }).then(() => null, (err: Error) => err.message);
    await inFlightArrival.promise;
    controller.abort(new Error("alert deleted"));
    const abortErr = await inFlight;
    expect(abortErr).toBe("Outbound request aborted.");
    expect(abortErr).not.toContain(secret);
  });

  test("cancels during DNS lookup without connecting after the lookup eventually returns", async () => {
    const origin = `http://localhost:${slowServer.port}`;
    const resetEnv = withEnv({ FAIR_BI_OUTBOUND_PRIVATE_ORIGINS: origin });
    const started = deferred();
    const lookupResult = deferred<LookupAddress[]>();
    const lookup = spyOn(dns, "lookup").mockImplementation(((
      hostname: string,
      options?: LookupOptions | number
    ): Promise<LookupAddress | LookupAddress[]> => {
      expect(hostname).toBe("localhost");
      expect(options).toEqual({ all: true });
      started.resolve();
      return lookupResult.promise;
    }) as typeof dns.lookup);
    const controller = new AbortController();
    try {
      const request = safeFetch(`${origin}/hooks/dns`, { signal: controller.signal }).catch((error: unknown) => error);
      await started.promise;
      controller.abort(new Error("secret cancellation reason"));
      expect(await request).toMatchObject({ message: "Outbound request aborted." });
      lookupResult.resolve([{ address: "127.0.0.1", family: 4 }]);
      await lookupResult.promise;
      await Bun.sleep(25);
      expect(requestedPaths).not.toContain("/hooks/dns");
    } finally {
      controller.abort();
      lookupResult.resolve([]);
      lookup.mockRestore();
      resetEnv();
    }
  });

  test("closes the connection when cancelled during a stalled TLS handshake", async () => {
    const listener = createServer();
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const origin = `https://127.0.0.1:${(listener.address() as AddressInfo).port}`;
    const resetEnv = withEnv({ FAIR_BI_OUTBOUND_PRIVATE_ORIGINS: origin });
    const controller = new AbortController();
    let peer: Socket | undefined;
    try {
      const connected = once(listener, "connection");
      const request = safeFetch(`${origin}/hooks/tls`, {
        method: "POST",
        body: "{}",
        signal: controller.signal,
      }).catch((error: unknown) => error);
      const [socket] = await connected as [Socket];
      peer = socket;
      const closed = once(socket, "close");
      // A raw TCP peer can receive the TLS ClientHello without finishing the handshake.
      await once(socket, "data");
      controller.abort();
      expect(await request).toMatchObject({ message: "Outbound request aborted." });
      await closed;
    } finally {
      controller.abort();
      peer?.destroy();
      listener.close();
      resetEnv();
    }
  });
});

describe("Alert deletion and revocation before queued or in-flight webhook delivery (issue #11)", () => {
  let app: Awaited<ReturnType<typeof createFairBIServer>>;
  let base: string;
  let webhookServer: ReturnType<typeof Bun.serve>;
  let webhookOrigin: string;
  let restoreEnv: () => void;

  const apiToken = randomKey();
  const mcpToken = randomKey();
  const dataKey = randomKey();

  const receivedPaths: string[] = [];
  const receivedPayloads: Array<{ path: string; body: unknown }> = [];
  const routeHandlers = new Map<string, (req: Request) => Promise<Response> | Response>();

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

  const createTriggeringAlert = async (name: string, hookPath: string, threshold = 50) => {
    const res = await authFetch("/api/alerts", {
      method: "POST",
      body: JSON.stringify({
        name,
        tableName: "revocation_metrics",
        field: "revenue",
        agg: "sum",
        operator: "gt",
        threshold,
        webhookUrl: hookPath ? `${webhookOrigin}${hookPath}` : "",
      }),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { alert: { id: string; lastStatus: string } }).alert;
  };

  beforeAll(async () => {
    webhookServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const custom = routeHandlers.get(url.pathname);
        if (custom) return custom(req);
        const body = await req.json().catch(() => null);
        receivedPaths.push(url.pathname);
        receivedPayloads.push({ path: url.pathname, body });
        return new Response("ok", { status: 200 });
      },
    });
    webhookOrigin = `http://127.0.0.1:${webhookServer.port}`;
    restoreEnv = withEnv({
      FAIR_BI_API_TOKEN: apiToken,
      FAIR_BI_MCP_TOKEN: mcpToken,
      FAIR_BI_EMBED_SECRET: randomKey(),
      FAIR_BI_DATA_KEY: dataKey,
      FAIR_BI_OUTBOUND_PRIVATE_ORIGINS: webhookOrigin,
    });
    app = await createFairBIServer({ dbPath: ":memory:", port: 0, seed: false, startScheduler: false });
    base = `http://127.0.0.1:${app.server.port}`;
    await app.db.persistRowsToTable("revocation_metrics", [{ region: "EU", revenue: 100 }], { sourceType: "seed" });
  });

  afterAll(() => {
    app?.stop();
    webhookServer?.stop(true);
    restoreEnv?.();
  });

  test("delivers zero webhooks when an alert is deleted while evaluation is queued/paused before dispatch", async () => {
    const alert = await createTriggeringAlert("Paused Delete Alert", "/hooks/deleted-before-dispatch", 200);
    // Lower threshold via PATCH so the next evaluation would trigger
    expect((await authFetch(`/api/alerts/${alert.id}`, {
      method: "PATCH",
      body: JSON.stringify({ threshold: 50 }),
    })).status).toBe(200);

    const hitsBefore = receivedPaths.filter((p) => p === "/hooks/deleted-before-dispatch").length;
    const queryEntered = deferred();
    const releaseQuery = deferred();
    const origRun = app.visualEngine.runVisualQuery.bind(app.visualEngine);
    const spy = spyOn(app.visualEngine, "runVisualQuery").mockImplementation(async (visual, filters, rules) => {
      if (visual.id === `alert_eval_${alert.id}`) {
        queryEntered.resolve();
        await releaseQuery.promise;
      }
      return origRun(visual, filters, rules);
    });

    try {
      const evalPromise = authFetch("/api/alerts/evaluate", { method: "POST" });
      await queryEntered.promise;

      const delRes = await authFetch(`/api/alerts/${alert.id}`, { method: "DELETE" });
      expect(delRes.status).toBe(200);
      expect(await delRes.json()).toEqual({ ok: true });

      releaseQuery.resolve();
      const evalRes = await evalPromise;
      expect(evalRes.status).toBe(200);
      const evalBody = (await evalRes.json()) as { alerts: Array<{ id: string }> };
      expect(evalBody.alerts.some((a) => a.id === alert.id)).toBe(false);
    } finally {
      spy.mockRestore();
    }

    const hitsAfter = receivedPaths.filter((p) => p === "/hooks/deleted-before-dispatch").length;
    expect(hitsAfter).toBe(hitsBefore);
    expect(await app.db.metadataOne("SELECT id FROM _bi_alerts WHERE id = ?", [alert.id])).toBeNull();
  });

  test("aborts in-flight webhook fetch and waits for settlement before DELETE /api/alerts/:id responds", async () => {
    const db = new FairBIDatabase(":memory:");
    await db.init();
    const queryEngine = new BunQueryEngine(db);
    const visualEngine = new VisualQueryEngine(db);
    await db.persistRowsToTable("inflight_metrics", [{ revenue: 500 }], { sourceType: "seed" });

    let capturedSignal: AbortSignal | undefined;
    let fetchCalls = 0;
    const fetchStarted = deferred();
    const allowFetchToSettle = deferred();
    let allowFirstCreateFetch = true;

    const customFetch: typeof safeFetch = async (_url, init) => {
      fetchCalls += 1;
      if (allowFirstCreateFetch) {
        return new Response("ok", { status: 200 });
      }
      capturedSignal = init?.signal;
      fetchStarted.resolve();
      await allowFetchToSettle.promise;
      throw new Error("aborted");
    };

    const automation = new AutomationEngine(db, queryEngine, visualEngine, { fetch: customFetch });
    try {
      const created = await automation.createAlert({
        name: "In-flight Abort Alert",
        tableName: "inflight_metrics",
        field: "revenue",
        agg: "sum",
        operator: "gt",
        threshold: 100,
        webhookUrl: `${webhookOrigin}/hooks/in-flight-deterministic`,
      });
      allowFirstCreateFetch = false;

      const evalPromise = automation.evaluateAllAlerts();
      await fetchStarted.promise;

      expect(capturedSignal).toBeDefined();
      expect(capturedSignal!.aborted).toBe(false);

      let deleteSettled = false;
      const deletePromise = automation.deleteAlert(created.id).then(() => {
        deleteSettled = true;
      });

      // AbortSignal must fire immediately when deleteAlert begins
      expect(capturedSignal!.aborted).toBe(true);

      // Give microtasks/timers a tick: deleteAlert MUST still be waiting for the in-flight attempt to settle
      await Bun.sleep(40);
      expect(deleteSettled).toBe(false);

      // Allow the aborted in-flight fetch to finish settling -> deleteAlert resolves now
      allowFetchToSettle.resolve();
      await deletePromise;
      expect(deleteSettled).toBe(true);

      const evalResult = await evalPromise;
      expect(evalResult.some((a) => a.id === created.id)).toBe(false);

      // No post-DELETE dispatch may start
      const callsAtDelete = fetchCalls;
      await automation.evaluateAllAlerts();
      expect(fetchCalls).toBe(callsAtDelete);
      expect(await db.metadataOne("SELECT id FROM _bi_alerts WHERE id = ?", [created.id])).toBeNull();
    } finally {
      automation.stop();
      queryEngine.stop();
      db.close();
    }
  });

  test("aborts live HTTP webhook connection over safeFetch when DELETE /api/alerts/:id is called in flight", async () => {
    const hookPath = "/hooks/live-http-inflight";
    const alert = await createTriggeringAlert("Live In-Flight Alert", hookPath, 200);
    expect((await authFetch(`/api/alerts/${alert.id}`, {
      method: "PATCH",
      body: JSON.stringify({ threshold: 50 }),
    })).status).toBe(200);

    const requestArrived = deferred();
    const serverSawAbort = deferred<boolean>();
    routeHandlers.set(hookPath, (req) => {
      requestArrived.resolve();
      return new Promise<Response>((resolve) => {
        const timer = setTimeout(() => {
          serverSawAbort.resolve(false);
          resolve(new Response("timeout", { status: 200 }));
        }, 5_000);
        req.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          serverSawAbort.resolve(true);
          resolve(new Response("aborted", { status: 499 }));
        }, { once: true });
      });
    });

    try {
      const evalPromise = authFetch("/api/alerts/evaluate", { method: "POST" });
      await requestArrived.promise;

      const delStart = performance.now();
      const delRes = await authFetch(`/api/alerts/${alert.id}`, { method: "DELETE" });
      const delDurationMs = performance.now() - delStart;
      expect(delRes.status).toBe(200);
      expect(delDurationMs).toBeLessThan(2_000);
      expect(await serverSawAbort.promise).toBe(true);

      const evalRes = await evalPromise;
      expect(evalRes.status).toBe(200);
      expect(await app.db.metadataOne("SELECT id FROM _bi_alerts WHERE id = ?", [alert.id])).toBeNull();
    } finally {
      routeHandlers.delete(hookPath);
    }
  });

  test("reports unsettled revocation when a delivery ignores abort past the settlement deadline", async () => {
    const started = deferred<AbortSignal | undefined>();
    const release = deferred();
    const automation = new AutomationEngine(app.db, app.queryEngine, app.visualEngine, {
      fetch: async (_url, init) => {
        started.resolve(init?.signal);
        await release.promise;
        return new Response("done");
      },
      revocationWaitTimeoutMs: 25,
    });
    const alert = await automation.createAlert({
      name: "Stalled webhook",
      tableName: "revocation_metrics",
      field: "revenue",
      agg: "sum",
      operator: "gt",
      threshold: 200,
      webhookUrl: `${webhookOrigin}/hooks/stalled`,
    });
    await automation.updateAlert(alert.id, { threshold: 50 });
    const evaluation = automation.evaluateAlert(alert.id).catch((error: unknown) => error);
    try {
      const signal = await started.promise;
      await expect(automation.deleteAlert(alert.id)).rejects.toMatchObject({
        status: 503,
        message: "Alert change was saved, but webhook cancellation has not settled.",
      });
      expect(signal?.aborted).toBe(true);
      expect(await app.db.metadataOne("SELECT id FROM _bi_alerts WHERE id = ?", [alert.id])).toBeNull();
      release.resolve();
      expect(await evaluation).toMatchObject({ status: 404 });
      await automation.deleteAlert(alert.id);
    } finally {
      release.resolve();
      automation.stop();
    }
  });

  test("prevents delivery to old destination when webhookUrl is rotated or cleared via PATCH during evaluation", async () => {
    const oldPath = "/hooks/old-destination-rotate";
    const newPath = "/hooks/new-destination-rotate";
    const alert = await createTriggeringAlert("Rotate Mid-Eval Alert", oldPath, 200);
    expect((await authFetch(`/api/alerts/${alert.id}`, {
      method: "PATCH",
      body: JSON.stringify({ threshold: 50 }),
    })).status).toBe(200);

    // 1. Rotate webhookUrl while evaluation is paused before dispatch
    const oldHitsBefore = receivedPaths.filter((p) => p === oldPath).length;
    const queryEntered = deferred();
    const releaseQuery = deferred();
    const origRun = app.visualEngine.runVisualQuery.bind(app.visualEngine);
    const spy = spyOn(app.visualEngine, "runVisualQuery").mockImplementation(async (visual, filters, rules) => {
      if (visual.id === `alert_eval_${alert.id}`) {
        queryEntered.resolve();
        await releaseQuery.promise;
      }
      return origRun(visual, filters, rules);
    });

    try {
      const evalPromise = authFetch("/api/alerts/evaluate", { method: "POST" });
      await queryEntered.promise;

      const patchRes = await authFetch(`/api/alerts/${alert.id}`, {
        method: "PATCH",
        body: JSON.stringify({ webhookUrl: `${webhookOrigin}${newPath}` }),
      });
      expect(patchRes.status).toBe(200);

      releaseQuery.resolve();
      expect((await evalPromise).status).toBe(200);
    } finally {
      spy.mockRestore();
    }

    expect(receivedPaths.filter((p) => p === oldPath).length).toBe(oldHitsBefore);

    // Subsequent evaluation delivers to the new rotated destination only
    expect((await authFetch("/api/alerts/evaluate", { method: "POST" })).status).toBe(200);
    expect(receivedPaths.filter((p) => p === oldPath).length).toBe(oldHitsBefore);
    expect(receivedPaths.filter((p) => p === newPath).length).toBe(1);

    // 2. Clear webhookUrl ("") while evaluation is paused before dispatch -> neither destination receives
    const newHitsBeforeClear = receivedPaths.filter((p) => p === newPath).length;
    const clearQueryEntered = deferred();
    const releaseClearQuery = deferred();
    const spy2 = spyOn(app.visualEngine, "runVisualQuery").mockImplementation(async (visual, filters, rules) => {
      if (visual.id === `alert_eval_${alert.id}`) {
        clearQueryEntered.resolve();
        await releaseClearQuery.promise;
      }
      return origRun(visual, filters, rules);
    });

    try {
      const evalPromise = authFetch("/api/alerts/evaluate", { method: "POST" });
      await clearQueryEntered.promise;

      const clearRes = await authFetch(`/api/alerts/${alert.id}`, {
        method: "PATCH",
        body: JSON.stringify({ webhookUrl: "" }),
      });
      expect(clearRes.status).toBe(200);
      expect(((await clearRes.json()) as { alert: { hasWebhookUrl: boolean } }).alert.hasWebhookUrl).toBe(false);

      releaseClearQuery.resolve();
      expect((await evalPromise).status).toBe(200);
    } finally {
      spy2.mockRestore();
    }

    expect(receivedPaths.filter((p) => p === newPath).length).toBe(newHitsBeforeClear);
    expect((await authFetch(`/api/alerts/${alert.id}`, { method: "DELETE" })).status).toBe(200);
  });

  test("delivers zero webhooks when alert is disabled (enabled: false) during evaluation or before single-alert evaluate", async () => {
    const hookPath = "/hooks/disabled-mid-eval";
    const alert = await createTriggeringAlert("Disable Mid-Eval Alert", hookPath, 200);
    expect((await authFetch(`/api/alerts/${alert.id}`, {
      method: "PATCH",
      body: JSON.stringify({ threshold: 50 }),
    })).status).toBe(200);

    const hitsBefore = receivedPaths.filter((p) => p === hookPath).length;
    const queryEntered = deferred();
    const releaseQuery = deferred();
    const origRun = app.visualEngine.runVisualQuery.bind(app.visualEngine);
    const spy = spyOn(app.visualEngine, "runVisualQuery").mockImplementation(async (visual, filters, rules) => {
      if (visual.id === `alert_eval_${alert.id}`) {
        queryEntered.resolve();
        await releaseQuery.promise;
      }
      return origRun(visual, filters, rules);
    });

    try {
      const evalPromise = authFetch("/api/alerts/evaluate", { method: "POST" });
      await queryEntered.promise;

      const disableRes = await authFetch(`/api/alerts/${alert.id}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: false }),
      });
      expect(disableRes.status).toBe(200);
      expect(((await disableRes.json()) as { alert: { enabled: boolean } }).alert.enabled).toBe(false);

      releaseQuery.resolve();
      const evalRes = await evalPromise;
      expect(evalRes.status).toBe(200);
      const evalBody = (await evalRes.json()) as { alerts: Array<{ id: string; enabled: boolean }> };
      const returned = evalBody.alerts.find((a) => a.id === alert.id);
      expect(returned).toBeDefined();
      expect(returned!.enabled).toBe(false);
    } finally {
      spy.mockRestore();
    }

    // Calling single-alert evaluateAlert on a disabled alert also delivers nothing
    await app.automation.evaluateAlert(alert.id);
    expect(receivedPaths.filter((p) => p === hookPath).length).toBe(hitsBefore);
    expect((await authFetch(`/api/alerts/${alert.id}`, { method: "DELETE" })).status).toBe(200);
  });

  test("honors deletion across scheduled tick, startup evaluation, and MCP manage_alerts_and_schedules paths", async () => {
    // 1. MCP manage_alerts_and_schedules path
    const mcpHookPath = "/hooks/mcp-revoked";
    const mcpAlert = await createTriggeringAlert("MCP Revoked Alert", mcpHookPath, 200);
    expect((await authFetch(`/api/alerts/${mcpAlert.id}`, {
      method: "PATCH",
      body: JSON.stringify({ threshold: 50 }),
    })).status).toBe(200);

    const mcpHitsBefore = receivedPaths.filter((p) => p === mcpHookPath).length;
    const mcpEntered = deferred();
    const mcpRelease = deferred();
    const origRun = app.visualEngine.runVisualQuery.bind(app.visualEngine);
    const mcpSpy = spyOn(app.visualEngine, "runVisualQuery").mockImplementation(async (visual, filters, rules) => {
      if (visual.id === `alert_eval_${mcpAlert.id}`) {
        mcpEntered.resolve();
        await mcpRelease.promise;
      }
      return origRun(visual, filters, rules);
    });

    try {
      const mcpPromise = rpc("manage_alerts_and_schedules", { action: "evaluate_alerts" });
      await mcpEntered.promise;
      expect((await authFetch(`/api/alerts/${mcpAlert.id}`, { method: "DELETE" })).status).toBe(200);
      mcpRelease.resolve();
      const mcpRes = await mcpPromise;
      expect(mcpRes.status).toBe(200);
      const mcpText = await mcpRes.text();
      expect(mcpText).not.toContain(mcpAlert.id);
    } finally {
      mcpSpy.mockRestore();
    }
    expect(receivedPaths.filter((p) => p === mcpHookPath).length).toBe(mcpHitsBefore);

    // 2. Scheduled tick path
    const schedHookPath = "/hooks/scheduled-revoked";
    const schedAlert = await createTriggeringAlert("Scheduled Revoked Alert", schedHookPath, 200);
    expect((await authFetch(`/api/alerts/${schedAlert.id}`, {
      method: "PATCH",
      body: JSON.stringify({ threshold: 50 }),
    })).status).toBe(200);

    const qryRes = await authFetch("/api/queries", {
      method: "POST",
      body: JSON.stringify({
        name: "Scheduled Metrics Query",
        targetTable: "revocation_metrics",
        code: `export default async function query() { return [{ region: "EU", revenue: 100 }]; }`,
      }),
    });
    expect(qryRes.status).toBe(201);
    const qryId = ((await qryRes.json()) as { query: { id: string } }).query.id;

    const schRes = await authFetch("/api/schedules", {
      method: "POST",
      body: JSON.stringify({ queryId: qryId, name: "Due Schedule", intervalMinutes: 5, enabled: true }),
    });
    expect(schRes.status).toBe(201);
    const schId = ((await schRes.json()) as { schedule: { id: string } }).schedule.id;
    // Make schedule immediately due
    await app.db.metadataExec("UPDATE _bi_schedules SET next_run_at = ? WHERE id = ?", [
      new Date(Date.now() - 60_000).toISOString(),
      schId,
    ]);

    const schedHitsBefore = receivedPaths.filter((p) => p === schedHookPath).length;
    const schedEntered = deferred();
    const schedRelease = deferred();
    const schedSpy = spyOn(app.visualEngine, "runVisualQuery").mockImplementation(async (visual, filters, rules) => {
      if (visual.id === `alert_eval_${schedAlert.id}`) {
        schedEntered.resolve();
        await schedRelease.promise;
      }
      return origRun(visual, filters, rules);
    });

    try {
      const tickPromise = app.automation.tick();
      await schedEntered.promise;
      expect((await authFetch(`/api/alerts/${schedAlert.id}`, { method: "DELETE" })).status).toBe(200);
      schedRelease.resolve();
      await tickPromise;
    } finally {
      schedSpy.mockRestore();
      await authFetch(`/api/schedules/${schId}`, { method: "DELETE" });
      await authFetch(`/api/queries/${qryId}`, { method: "DELETE" });
    }
    expect(receivedPaths.filter((p) => p === schedHookPath).length).toBe(schedHitsBefore);

    // 3. Startup evaluation path on persisted DB
    const dir = await mkdtemp(path.join(tmpdir(), "fair-bi-startup-revoke-"));
    const dbPath = path.join(dir, "workspace.duckdb");
    const startupHookPath = "/hooks/startup-revoked";
    const startupHitsBefore = receivedPaths.filter((p) => p === startupHookPath).length;
    let persistedApp: Awaited<ReturnType<typeof createFairBIServer>> | undefined;
    try {
      persistedApp = await createFairBIServer({ dbPath, port: 0, seed: true, startScheduler: false });
      const created = await persistedApp.automation.createAlert({
        name: "Startup Alert",
        tableName: "sales_enriched",
        field: "revenue",
        agg: "sum",
        operator: "gt",
        threshold: 0,
        webhookUrl: `${webhookOrigin}${startupHookPath}`,
      });
      expect(receivedPaths.filter((p) => p === startupHookPath).length).toBe(startupHitsBefore + 1);
      // Delete before restart -> startup evaluateAllAlerts must not deliver
      await persistedApp.automation.deleteAlert(created.id);
      persistedApp.stop();
      persistedApp = undefined;

      persistedApp = await createFairBIServer({ dbPath, port: 0, seed: true, startScheduler: false });
      expect(receivedPaths.filter((p) => p === startupHookPath).length).toBe(startupHitsBefore + 1);

      // Re-create alert with high threshold, then lower and abort startup evaluation via stop()
      const startupActive = await persistedApp.automation.createAlert({
        name: "Startup In-Progress Alert",
        tableName: "sales_enriched",
        field: "revenue",
        agg: "sum",
        operator: "gt",
        threshold: 999_999_999,
        webhookUrl: `${webhookOrigin}${startupHookPath}`,
      });
      await persistedApp.automation.updateAlert(startupActive.id, { threshold: 0 });
      const stEntered = deferred();
      const stRelease = deferred();
      const stOrig = persistedApp.visualEngine.runVisualQuery.bind(persistedApp.visualEngine);
      const stSpy = spyOn(persistedApp.visualEngine, "runVisualQuery").mockImplementation(async (v, f, r) => {
        if (v.id === `alert_eval_${startupActive.id}`) {
          stEntered.resolve();
          await stRelease.promise;
        }
        return stOrig(v, f, r);
      });
      try {
        const startupEval = persistedApp.automation.evaluateAllAlerts();
        await stEntered.promise;
        await persistedApp.automation.deleteAlert(startupActive.id);
        stRelease.resolve();
        await startupEval;
      } finally {
        stSpy.mockRestore();
      }
      expect(receivedPaths.filter((p) => p === startupHookPath).length).toBe(startupHitsBefore + 1);
    } finally {
      persistedApp?.stop();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("deleting Alert A during concurrent evaluation does not cancel or block Alert B's delivery", async () => {
    const hookA = "/hooks/concurrent-alert-a";
    const hookB = "/hooks/concurrent-alert-b";

    const alertA = await createTriggeringAlert("Concurrent Alert A", hookA, 200);
    const alertB = await createTriggeringAlert("Concurrent Alert B", hookB, 200);

    expect((await authFetch(`/api/alerts/${alertA.id}`, {
      method: "PATCH",
      body: JSON.stringify({ threshold: 50 }),
    })).status).toBe(200);
    expect((await authFetch(`/api/alerts/${alertB.id}`, {
      method: "PATCH",
      body: JSON.stringify({ threshold: 50 }),
    })).status).toBe(200);

    const aStarted = deferred();
    const bStarted = deferred();
    const releaseB = deferred();
    let aAborted = false;
    let bAborted = false;
    let bDelivered = false;

    routeHandlers.set(hookA, (req) => {
      aStarted.resolve();
      return new Promise<Response>((resolve) => {
        const timer = setTimeout(() => resolve(new Response("timeout", { status: 200 })), 5_000);
        req.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          aAborted = true;
          resolve(new Response("aborted", { status: 499 }));
        }, { once: true });
      });
    });

    routeHandlers.set(hookB, async (req) => {
      req.signal.addEventListener("abort", () => {
        bAborted = true;
      }, { once: true });
      bStarted.resolve();
      await releaseB.promise;
      bDelivered = !req.signal.aborted;
      return new Response("ok", { status: 200 });
    });

    try {
      const evalPromise = authFetch("/api/alerts/evaluate", { method: "POST" });
      await Promise.all([aStarted.promise, bStarted.promise]);

      // Deleting Alert A must return immediately after A aborts, WITHOUT waiting for Alert B's slow webhook!
      const delRes = await authFetch(`/api/alerts/${alertA.id}`, { method: "DELETE" });
      expect(delRes.status).toBe(200);
      expect(aAborted).toBe(true);
      expect(bAborted).toBe(false);

      // Now let Alert B finish its delivery
      releaseB.resolve();
      const evalRes = await evalPromise;
      expect(evalRes.status).toBe(200);
      const evalBody = (await evalRes.json()) as { alerts: Array<{ id: string; lastStatus: string }> };
      expect(evalBody.alerts.some((a) => a.id === alertA.id)).toBe(false);
      const resultB = evalBody.alerts.find((a) => a.id === alertB.id);
      expect(resultB).toBeDefined();
      expect(resultB!.lastStatus).toBe("triggered");
      expect(bAborted).toBe(false);
      expect(bDelivered).toBe(true);
    } finally {
      routeHandlers.delete(hookA);
      routeHandlers.delete(hookB);
      await authFetch(`/api/alerts/${alertB.id}`, { method: "DELETE" });
    }
  });

  test("post-dispatch deletion and query-error deletion do not fail or recreate ghost state", async () => {
    // 1. Delete alert right as dispatch returns
    const hookPath = "/hooks/post-dispatch-delete";
    const alert = await createTriggeringAlert("Post-Dispatch Delete Alert", hookPath, 200);
    expect((await authFetch(`/api/alerts/${alert.id}`, {
      method: "PATCH",
      body: JSON.stringify({ threshold: 50 }),
    })).status).toBe(200);

    const responseSent = deferred();
    routeHandlers.set(hookPath, async () => {
      responseSent.resolve();
      return new Response("ok", { status: 200 });
    });

    try {
      const evalPromise = authFetch("/api/alerts/evaluate", { method: "POST" });
      await responseSent.promise;
      const delRes = await authFetch(`/api/alerts/${alert.id}`, { method: "DELETE" });
      expect(delRes.status).toBe(200);
      const evalRes = await evalPromise;
      expect(evalRes.status).toBe(200);
      expect(await app.db.metadataOne("SELECT * FROM _bi_alerts WHERE id = ?", [alert.id])).toBeNull();
    } finally {
      routeHandlers.delete(hookPath);
    }

    // 2. Delete alert while runVisualQuery fails with an error -> no crash, no ghost row
    const errAlert = await createTriggeringAlert("Error Delete Alert", "", 200);
    const errEntered = deferred();
    const errRelease = deferred();
    const origRun = app.visualEngine.runVisualQuery.bind(app.visualEngine);
    const errSpy = spyOn(app.visualEngine, "runVisualQuery").mockImplementation(async (visual, filters, rules) => {
      if (visual.id === `alert_eval_${errAlert.id}`) {
        errEntered.resolve();
        await errRelease.promise;
        throw new Error("Simulated DuckDB error");
      }
      return origRun(visual, filters, rules);
    });

    try {
      const evalPromise = authFetch("/api/alerts/evaluate", { method: "POST" });
      await errEntered.promise;
      const delRes = await authFetch(`/api/alerts/${errAlert.id}`, { method: "DELETE" });
      expect(delRes.status).toBe(200);
      errRelease.resolve();
      const evalRes = await evalPromise;
      expect(evalRes.status).toBe(200);
      expect(await app.db.metadataOne("SELECT * FROM _bi_alerts WHERE id = ?", [errAlert.id])).toBeNull();
    } finally {
      errSpy.mockRestore();
    }
  });

  test("aborts in-flight webhook delivery when PATCH rotates webhookUrl or disables alert, and waits for settlement", async () => {
    const db = new FairBIDatabase(":memory:");
    await db.init();
    const queryEngine = new BunQueryEngine(db);
    const visualEngine = new VisualQueryEngine(db);
    await db.persistRowsToTable("patch_inflight_metrics", [{ revenue: 500 }], { sourceType: "seed" });

    let firstCreate = true;
    let started = deferred<AbortSignal | undefined>();
    let release = deferred();

    const customFetch: typeof safeFetch = async (_url, init) => {
      if (firstCreate) return new Response("ok", { status: 200 });
      started.resolve(init?.signal);
      await release.promise;
      throw new Error("aborted");
    };

    const automation = new AutomationEngine(db, queryEngine, visualEngine, { fetch: customFetch });
    try {
      const created = await automation.createAlert({
        name: "PATCH In-Flight Alert",
        tableName: "patch_inflight_metrics",
        field: "revenue",
        agg: "sum",
        operator: "gt",
        threshold: 100,
        webhookUrl: `${webhookOrigin}/hooks/patch-inflight-old`,
      });
      firstCreate = false;

      // 1. Rotate webhookUrl while delivery to old URL is in flight
      const eval1 = automation.evaluateAllAlerts();
      const rotateSignal = await started.promise;
      expect(rotateSignal?.aborted).toBe(false);

      let rotateSettled = false;
      const rotatePromise = automation
        .updateAlert(created.id, { webhookUrl: `${webhookOrigin}/hooks/patch-inflight-new` })
        .then((res) => {
          rotateSettled = true;
          return res;
        });

      expect(rotateSignal?.aborted).toBe(true);
      await Bun.sleep(40);
      expect(rotateSettled).toBe(false);

      release.resolve();
      const rotated = await rotatePromise;
      expect(rotateSettled).toBe(true);
      expect(rotated.hasWebhookUrl).toBe(true);
      await eval1;

      // 2. Disable alert while delivery is in flight
      started = deferred<AbortSignal | undefined>();
      release = deferred();
      const eval2 = automation.evaluateAllAlerts();
      const disableSignal = await started.promise;
      expect(disableSignal?.aborted).toBe(false);

      let disableSettled = false;
      const disablePromise = automation.updateAlert(created.id, { enabled: false }).then((res) => {
        disableSettled = true;
        return res;
      });

      expect(disableSignal?.aborted).toBe(true);
      await Bun.sleep(40);
      expect(disableSettled).toBe(false);

      release.resolve();
      const disabled = await disablePromise;
      expect(disableSettled).toBe(true);
      expect(disabled.enabled).toBe(false);
      await eval2;
    } finally {
      automation.stop();
      queryEngine.stop();
      db.close();
    }
  });

  test("revalidates durable metadata immediately before dispatch even when mutated out-of-band, and protects createAlert initial evaluation", async () => {
    // 1. Out-of-band DB deletion while evaluation is paused -> pre-dispatch metadata revalidation blocks dispatch
    const oobPath = "/hooks/oob-deleted";
    const oobAlert = await createTriggeringAlert("OOB Delete Alert", oobPath, 200);
    expect((await authFetch(`/api/alerts/${oobAlert.id}`, {
      method: "PATCH",
      body: JSON.stringify({ threshold: 50 }),
    })).status).toBe(200);

    const oobHitsBefore = receivedPaths.filter((p) => p === oobPath).length;
    const oobEntered = deferred();
    const oobRelease = deferred();
    const origRun = app.visualEngine.runVisualQuery.bind(app.visualEngine);
    const oobSpy = spyOn(app.visualEngine, "runVisualQuery").mockImplementation(async (visual, filters, rules) => {
      if (visual.id === `alert_eval_${oobAlert.id}`) {
        oobEntered.resolve();
        await oobRelease.promise;
      }
      return origRun(visual, filters, rules);
    });

    try {
      const evalPromise = authFetch("/api/alerts/evaluate", { method: "POST" });
      await oobEntered.promise;
      // Delete directly in metadata without calling AutomationEngine.deleteAlert
      await app.db.metadataExec("DELETE FROM _bi_alerts WHERE id = ?", [oobAlert.id]);
      oobRelease.resolve();
      const evalRes = await evalPromise;
      expect(evalRes.status).toBe(200);
      const evalBody = (await evalRes.json()) as { alerts: Array<{ id: string }> };
      expect(evalBody.alerts.some((a) => a.id === oobAlert.id)).toBe(false);
    } finally {
      oobSpy.mockRestore();
    }
    expect(receivedPaths.filter((p) => p === oobPath).length).toBe(oobHitsBefore);

    // 2. Delete alert during createAlert()'s initial evaluation -> zero webhook sent, no crash or ghost row
    const createPath = "/hooks/create-initial-deleted";
    const createHitsBefore = receivedPaths.filter((p) => p === createPath).length;
    const createEntered = deferred<string>();
    const createRelease = deferred();
    const createSpy = spyOn(app.visualEngine, "runVisualQuery").mockImplementation(async (visual, filters, rules) => {
      if (visual.title === "Create Initial Delete Alert") {
        createEntered.resolve(visual.id.replace(/^alert_eval_/, ""));
        await createRelease.promise;
      }
      return origRun(visual, filters, rules);
    });

    let createdId = "";
    try {
      const createPromise = authFetch("/api/alerts", {
        method: "POST",
        body: JSON.stringify({
          name: "Create Initial Delete Alert",
          tableName: "revocation_metrics",
          field: "revenue",
          agg: "sum",
          operator: "gt",
          threshold: 50,
          webhookUrl: `${webhookOrigin}${createPath}`,
        }),
      });
      createdId = await createEntered.promise;
      expect((await authFetch(`/api/alerts/${createdId}`, { method: "DELETE" })).status).toBe(200);
      createRelease.resolve();
      const createRes = await createPromise;
      expect(createRes.status).toBe(201);
    } finally {
      createSpy.mockRestore();
    }
    expect(receivedPaths.filter((p) => p === createPath).length).toBe(createHitsBefore);
    expect(await app.db.metadataOne("SELECT id FROM _bi_alerts WHERE id = ?", [createdId])).toBeNull();
  });

  test.each([false, true])("keeps a replacement alert safe from an old evaluation (query fails: %s)", async (queryFails) => {
    const hookPath = `/hooks/replacement-${queryFails}`;
    const alert = await createTriggeringAlert("Original alert", hookPath, 200);
    const snapshot = await app.db.metadataOne<{ created_at: string; webhook_url: string; revision: string }>(
      "SELECT created_at, webhook_url, revision FROM _bi_alerts WHERE id = ?",
      [alert.id]
    );
    const entered = deferred();
    const release = deferred();
    const runQuery = app.visualEngine.runVisualQuery.bind(app.visualEngine);
    const query = spyOn(app.visualEngine, "runVisualQuery").mockImplementation(async (visual, filters, rules) => {
      if (visual.id === `alert_eval_${alert.id}`) {
        entered.resolve();
        await release.promise;
        if (queryFails) throw new Error("Query failed after replacement");
      }
      return runQuery(visual, filters, rules);
    });
    const evaluation = app.automation.evaluateAlert(alert.id).catch((error: unknown) => error);
    try {
      await entered.promise;
      // Simulate a replacement from restored metadata that preserves the old ID, timestamp, revision and ciphertext.
      await app.db.metadataTransaction(async (tx) => {
        await tx.exec("DELETE FROM _bi_alerts WHERE id = ?", [alert.id]);
        await tx.exec(
          `INSERT INTO _bi_alerts (id, name, table_name, field, agg, operator, threshold, webhook_url, created_at, revision)
           VALUES (?, 'Replacement alert', 'revocation_metrics', 'revenue', 'sum', 'gt', 50, ?, ?, ?)`,
          [alert.id, snapshot!.webhook_url, snapshot!.created_at, snapshot!.revision]
        );
      });
      release.resolve();
      expect(await evaluation).toMatchObject({ status: 404 });
      expect(receivedPaths).not.toContain(hookPath);
      expect(await app.db.metadataOne("SELECT last_status, last_checked_at FROM _bi_alerts WHERE id = ?", [alert.id]))
        .toEqual({ last_status: "idle", last_checked_at: null });
    } finally {
      release.resolve();
      query.mockRestore();
      await app.automation.deleteAlert(alert.id);
    }
  });

  test("handles deleting nonexistent alerts idempotently and enforces auth and origin on DELETE", async () => {
    const missing = await authFetch("/api/alerts/alt_does_not_exist", { method: "DELETE" });
    expect(missing.status).toBe(200);
    expect(await missing.json()).toEqual({ ok: true });

    const unauthorized = await fetch(`${base}/api/alerts/alt_does_not_exist`, { method: "DELETE" });
    expect(unauthorized.status).toBe(401);

    const crossOrigin = await authFetch("/api/alerts/alt_does_not_exist", {
      method: "DELETE",
      headers: { origin: "https://other.example.test" },
    });
    expect(crossOrigin.status).toBe(403);
  });
});
