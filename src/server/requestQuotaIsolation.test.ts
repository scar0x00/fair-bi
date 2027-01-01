import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  AccessControl,
  MAX_RATE_BUCKETS,
  RATE_LIMIT_POLICY,
  parseTrustedProxies,
  resolveClientAddress,
  securityConfig,
} from "./access";
import { createFairBIServer } from "./index";

const randomToken = () => randomBytes(32).toString("hex");

function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
  const previous = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function makeAccess(trustedProxies: string): AccessControl {
  const config = withEnv({
    FAIR_BI_API_TOKEN: randomToken(),
    FAIR_BI_MCP_TOKEN: randomToken(),
    FAIR_BI_EMBED_SECRET: randomToken(),
    FAIR_BI_ROLE_TOKENS: undefined,
    FAIR_BI_PUBLIC_ORIGIN: undefined,
    FAIR_BI_TRUSTED_PROXIES: trustedProxies,
    FAIR_BI_CLIENT_IP_HEADER: undefined,
  }, () => securityConfig("0.0.0.0"));
  return new AccessControl(config, {} as never);
}

function proxyRequest(forwardedFor?: string, extraHeaders: Record<string, string> = {}): Request {
  const headers: Record<string, string> = { ...extraHeaders };
  if (forwardedFor !== undefined) headers["x-forwarded-for"] = forwardedFor;
  return new Request("https://bi.example.com/api/reports", { headers });
}

describe("Client address resolution from trusted ingress", () => {
  const trusted = parseTrustedProxies("10.0.0.5, 172.18.0.0/16, fd00:1::/32, 127.0.0.1, ::1");

  test("ignores forwarding headers from untrusted peers or when trusted proxies are unset", () => {
    const spoofed = new Request("https://bi.example.com/api/reports", {
      headers: {
        "x-forwarded-for": "203.0.113.10",
        forwarded: "for=203.0.113.10;proto=https",
        "x-real-ip": "203.0.113.10",
      },
    });
    expect(resolveClientAddress(spoofed, "198.51.100.20", [])).toBe("198.51.100.20");
    for (const header of ["x-forwarded-for", "forwarded", "x-real-ip"] as const) {
      expect(resolveClientAddress(spoofed, "198.51.100.20", trusted, header)).toBe("198.51.100.20");
    }
    expect(resolveClientAddress(spoofed, "::ffff:198.51.100.20", trusted)).toBe("198.51.100.20");
  });

  test("walks X-Forwarded-For right to left and stops at the first untrusted hop", () => {
    const client = resolveClientAddress(
      proxyRequest("203.0.113.10"),
      "10.0.0.5",
      trusted
    );
    expect(client).toBe("203.0.113.10");

    const spoofedLeftmost = resolveClientAddress(
      proxyRequest("spoofed, 203.0.113.10"),
      "10.0.0.5",
      trusted
    );
    expect(spoofedLeftmost).toBe("203.0.113.10");

    const spoofedIpLeftmost = resolveClientAddress(
      proxyRequest("192.0.2.99, 203.0.113.10"),
      "10.0.0.5",
      trusted
    );
    expect(spoofedIpLeftmost).toBe("203.0.113.10");

    const multiHop = resolveClientAddress(
      proxyRequest("203.0.113.10, 172.18.0.9"),
      "10.0.0.5",
      trusted
    );
    expect(multiHop).toBe("203.0.113.10");
  });

  test("supports Forwarded and X-Real-IP when selected by deployment configuration", () => {
    expect(resolveClientAddress(
      proxyRequest(undefined, { forwarded: "for=203.0.113.10;proto=https" }),
      "10.0.0.5",
      trusted, "forwarded"
    )).toBe("203.0.113.10");

    expect(resolveClientAddress(
      proxyRequest(undefined, { forwarded: 'for="[2001:db8::1]:4711";proto=https' }),
      "10.0.0.5",
      trusted, "forwarded"
    )).toBe("2001:db8::1");

    expect(resolveClientAddress(
      proxyRequest(undefined, { forwarded: "for=203.0.113.10, for=172.18.0.9;proto=https" }),
      "10.0.0.5",
      trusted, "forwarded"
    )).toBe("203.0.113.10");

    expect(resolveClientAddress(
      proxyRequest(undefined, { "x-real-ip": "203.0.113.11" }),
      "10.0.0.5",
      trusted, "x-real-ip"
    )).toBe("203.0.113.11");
    expect(withEnv({ FAIR_BI_CLIENT_IP_HEADER: "Forwarded" }, () => securityConfig("127.0.0.1").clientIpHeader))
      .toBe("forwarded");
    expect(() => withEnv({ FAIR_BI_CLIENT_IP_HEADER: "unknown" }, () => securityConfig("127.0.0.1")))
      .toThrow("FAIR_BI_CLIENT_IP_HEADER");
  });

  test("uses only the selected client IP header", () => {
    const peer = "10.0.0.5";
    const extra = { forwarded: "for=198.51.100.5", "x-real-ip": "198.51.100.6" };
    const allHeaders = proxyRequest("203.0.113.10", extra);
    expect(resolveClientAddress(allHeaders, peer, trusted)).toBe("203.0.113.10");
    expect(resolveClientAddress(allHeaders, peer, trusted, "forwarded")).toBe("198.51.100.5");
    expect(resolveClientAddress(allHeaders, peer, trusted, "x-real-ip")).toBe("198.51.100.6");
    for (const chain of [undefined, "", "172.18.0.9, ::ffff:10.0.0.5", "203.0.113.10, garbage, 172.18.0.9"]) {
      expect(resolveClientAddress(proxyRequest(chain, extra), peer, trusted)).toBe(peer);
    }
  });

  test("normalizes IPv4-mapped IPv6 and bracketed IPv6 consistently", () => {
    expect(resolveClientAddress(
      proxyRequest("::ffff:203.0.113.10"),
      "10.0.0.5",
      trusted
    )).toBe("203.0.113.10");
    expect(resolveClientAddress(
      proxyRequest("[2001:0db8:0:0:0:0:0:1]"),
      "::ffff:10.0.0.5",
      trusted
    )).toBe("2001:db8::1");
    expect(resolveClientAddress(
      proxyRequest("[2001:db8::1]"),
      "10.0.0.5",
      trusted
    )).toBe("2001:db8::1");
    expect(resolveClientAddress(proxyRequest("203.0.113.10:1234"), "10.0.0.5", trusted)).toBe("203.0.113.10");
    expect(resolveClientAddress(proxyRequest("[::ffff:203.0.113.10]:1234"), "10.0.0.5", trusted)).toBe("203.0.113.10");
    expect(resolveClientAddress(proxyRequest("[2001:db8::1]:1234"), "10.0.0.5", trusted)).toBe("2001:db8::1");
  });

  test("falls back to the peer IP for malformed or missing hops in the selected header", () => {
    const peer = "10.0.0.5";
    for (const node of ["", "not-an-ip", "fe80::1%eth0", "[fe80::1%eth0]:443", "0300.0000.0002.0001",
      "0xc0000201", "192.0.2", "::ffff:192.000.002.001", "192.0.2.1:65536", "[2001:db8::1",
      "[192.0.2.1]:443", '" 192.0.2.1 "']) {
      expect(resolveClientAddress(proxyRequest(`203.0.113.10, ${node}, 172.18.0.9`), peer, trusted)).toBe(peer);
    }
    for (const forwarded of ["for=_hidden", "for=203.0.113.10;for=198.51.100.5",
      "for=203.0.113.10, proto=https, for=172.18.0.9", "for=172.18.0.9, for=10.0.0.5"]) {
      expect(resolveClientAddress(proxyRequest(undefined, { forwarded }), peer, trusted, "forwarded")).toBe(peer);
    }
    expect(resolveClientAddress(
      proxyRequest(undefined, { "x-real-ip": "203.0.113.10, 203.0.113.11" }), peer, trusted, "x-real-ip"
    )).toBe(peer);
  });
});

describe("Per-client quota isolation and aggregate ceilings", () => {
  const peer = "10.0.0.5";
  const trustedConfig = "10.0.0.5, 10.0.0.0/8";

  test("isolates login quotas between clients behind a trusted proxy and ignores untrusted spoofing", () => {
    const access = makeAccess(trustedConfig);
    const clientA = proxyRequest("203.0.113.10");
    for (let i = 0; i < RATE_LIMIT_POLICY.login.perClient; i += 1) {
      expect(() => access.rateLimitPreAuth(clientA, peer, true)).not.toThrow();
    }
    expect(() => access.rateLimitPreAuth(clientA, peer, true)).toThrow("Too many requests.");
    expect(() => access.rateLimitPreAuth(proxyRequest("203.0.113.11"), peer, true)).not.toThrow();

    // Spoofed leftmost address on an already exhausted client cannot evade its quota.
    expect(() => access.rateLimitPreAuth(proxyRequest("192.0.2.99, 203.0.113.10"), peer, true))
      .toThrow("Too many requests.");

    // Untrusted peers cannot escape their own bucket or poison another client's bucket.
    const direct = makeAccess(trustedConfig);
    const untrustedPeer = "198.51.100.20";
    for (let i = 0; i < RATE_LIMIT_POLICY.login.perClient; i += 1) {
      expect(() => direct.rateLimitPreAuth(proxyRequest("203.0.113.50"), untrustedPeer, true)).not.toThrow();
    }
    expect(() => direct.rateLimitPreAuth(proxyRequest("203.0.113.51"), untrustedPeer, true))
      .toThrow("Too many requests.");
    expect(() => direct.rateLimitPreAuth(proxyRequest("203.0.113.52"), "198.51.100.21", true)).not.toThrow();
  });

  test("isolates API quotas between clients and normalizes IPv4-mapped and IPv6 identities", () => {
    const access = makeAccess(trustedConfig);
    const clientA = proxyRequest("203.0.113.10");
    for (let i = 0; i < RATE_LIMIT_POLICY.preauthApi.perClient; i += 1) {
      expect(() => access.rateLimitPreAuth(clientA, peer, false)).not.toThrow();
    }
    expect(() => access.rateLimitPreAuth(clientA, peer, false)).toThrow("Too many requests.");
    expect(() => access.rateLimitPreAuth(proxyRequest("203.0.113.11"), peer, false)).not.toThrow();

    // IPv4-mapped IPv6 shares the canonical IPv4 bucket.
    expect(() => access.rateLimitPreAuth(proxyRequest("::ffff:203.0.113.10"), peer, false))
      .toThrow("Too many requests.");

    const ipv6 = makeAccess(trustedConfig);
    const requestV6 = proxyRequest("[2001:db8::1]");
    for (let i = 0; i < RATE_LIMIT_POLICY.login.perClient; i += 1) {
      expect(() => ipv6.rateLimitPreAuth(requestV6, peer, true)).not.toThrow();
    }
    expect(() => ipv6.rateLimitPreAuth(proxyRequest("[2001:0db8::1]"), peer, true)).toThrow("Too many requests.");
  });

  test("keeps pre-authentication and authenticated budgets independent", () => {
    const access = makeAccess(trustedConfig);
    const clientA = proxyRequest("203.0.113.20");
    for (let i = 0; i < RATE_LIMIT_POLICY.preauthApi.perClient; i += 1) {
      expect(() => access.rateLimitPreAuth(clientA, peer, false)).not.toThrow();
    }
    expect(() => access.rateLimitPreAuth(clientA, peer, false)).toThrow("Too many requests.");

    // Exhausting unauthenticated traffic does not consume the authenticated budget.
    expect(() => access.rateLimitAuthenticated(clientA, peer, "token:alpha")).not.toThrow();

    // Login and API pre-authentication buckets are separate as well.
    expect(() => access.rateLimitPreAuth(clientA, peer, true)).not.toThrow();

    const auth = makeAccess(trustedConfig);
    const clientB = proxyRequest("203.0.113.21");
    for (let i = 0; i < RATE_LIMIT_POLICY.authenticated.perClient; i += 1) {
      expect(() => auth.rateLimitAuthenticated(clientB, peer, "token:alpha")).not.toThrow();
    }
    expect(() => auth.rateLimitAuthenticated(clientB, peer, "token:alpha")).toThrow("Too many requests.");
    // Authenticated exhaustion does not consume the pre-authentication budget.
    expect(() => auth.rateLimitPreAuth(clientB, peer, false)).not.toThrow();
    // Another client using the same credential has its own per-client budget.
    expect(() => auth.rateLimitAuthenticated(proxyRequest("203.0.113.22"), peer, "token:alpha")).not.toThrow();
  });

  test("caps aggregate ingress traffic across many client IPs", () => {
    expect(RATE_LIMIT_POLICY.login.ingress).toBeGreaterThan(RATE_LIMIT_POLICY.login.perClient);
    expect(RATE_LIMIT_POLICY.preauthApi.ingress).toBeGreaterThan(RATE_LIMIT_POLICY.preauthApi.perClient);
    expect(RATE_LIMIT_POLICY.authenticated.ingress).toBeGreaterThan(RATE_LIMIT_POLICY.authenticated.perClient);

    const access = makeAccess(trustedConfig);
    const clientsForLogin = RATE_LIMIT_POLICY.login.ingress / RATE_LIMIT_POLICY.login.perClient;
    for (let clientIndex = 0; clientIndex < clientsForLogin; clientIndex += 1) {
      const request = proxyRequest(`203.0.113.${100 + clientIndex}`);
      for (let i = 0; i < RATE_LIMIT_POLICY.login.perClient; i += 1) {
        expect(() => access.rateLimitPreAuth(request, peer, true)).not.toThrow();
      }
    }
    // A fresh client is still blocked by the aggregate ingress ceiling for this window.
    expect(() => access.rateLimitPreAuth(proxyRequest("203.0.113.250"), peer, true))
      .toThrow("Too many requests.");

    const api = makeAccess(trustedConfig);
    for (let i = 0; i < RATE_LIMIT_POLICY.preauthApi.ingress; i += 1) {
      const request = proxyRequest(`198.18.${i >> 8}.${i & 255}`);
      expect(() => api.rateLimitPreAuth(request, peer, false)).not.toThrow();
    }
    expect(() => api.rateLimitPreAuth(proxyRequest("198.51.100.250"), peer, false))
      .toThrow("Too many requests.");
    expect(() => api.rateLimitPreAuth(proxyRequest("198.51.100.250"), "10.0.0.6", false)).not.toThrow();
  });

  test("keeps active client and ingress counters when a policy table fills", () => {
    const access = makeAccess(trustedConfig);
    const clock = spyOn(performance, "now").mockReturnValue(1_000);
    try {
      const oldest = proxyRequest("203.0.113.10");
      for (let i = 0; i < RATE_LIMIT_POLICY.preauthApi.perClient; i += 1) {
        access.rateLimitPreAuth(oldest, peer, false);
      }
      for (let i = 0; i < MAX_RATE_BUCKETS / 2 - 1; i += 1) {
        const peerIp = `10.1.${i >> 8}.${i & 255}`;
        const clientIp = `198.18.${i >> 8}.${i & 255}`;
        access.rateLimitPreAuth(proxyRequest(clientIp), peerIp, false);
      }
      const newcomer = proxyRequest("203.0.113.77");
      expect(() => access.rateLimitPreAuth(newcomer, "10.9.9.9", false)).toThrow("Too many requests.");
      expect(() => access.rateLimitPreAuth(oldest, peer, false)).toThrow("Too many requests.");
      expect(() => access.rateLimitPreAuth(proxyRequest("198.18.0.0"), "10.1.0.0", false)).not.toThrow();
      expect(() => access.rateLimitPreAuth(newcomer, peer, true)).not.toThrow();
      expect(() => access.rateLimitAuthenticated(newcomer, peer, "alpha")).not.toThrow();
      clock.mockReturnValue(1_000 + RATE_LIMIT_POLICY.preauthApi.windowMs);
      expect(() => access.rateLimitPreAuth(newcomer, "10.9.9.9", false)).not.toThrow();
      expect(() => access.rateLimitPreAuth(oldest, peer, false)).not.toThrow();
    } finally {
      clock.mockRestore();
    }
  });
});

describe("Request quota isolation through the HTTP server behind a trusted ingress", () => {
  let app: Awaited<ReturnType<typeof createFairBIServer>>;
  let base: string;
  const apiToken = randomToken();
  const roleToken = randomToken();
  const roleId = "role_quota_viewer";
  const envOverrides = {
    FAIR_BI_API_TOKEN: apiToken,
    FAIR_BI_MCP_TOKEN: randomToken(),
    FAIR_BI_EMBED_SECRET: randomToken(),
    FAIR_BI_DATA_KEY: randomToken(),
    FAIR_BI_ROLE_TOKENS: JSON.stringify({ [roleId]: roleToken }),
    FAIR_BI_PUBLIC_ORIGIN: "https://bi.example.com",
    FAIR_BI_TRUSTED_PROXIES: "127.0.0.1,::1",
    FAIR_BI_CLIENT_IP_HEADER: undefined,
    FAIR_BI_ALLOWED_ORIGINS: undefined,
    FAIR_BI_EMBED_FRAME_ORIGINS: undefined,
  };
  const previous = new Map(Object.keys(envOverrides).map((key) => [key, process.env[key]]));

  beforeAll(async () => {
    for (const [key, value] of Object.entries(envOverrides)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    app = await createFairBIServer({ dbPath: ":memory:", port: 0, seed: false, startScheduler: false });
    base = `http://127.0.0.1:${app.server.port}`;
    await app.db.metadataExec(
      "INSERT INTO _bi_rls_roles (id, name, rules_json, created_at) VALUES (?, ?, ?, ?)",
      [roleId, "Quota viewer", "[]", new Date().toISOString()]
    );
  });

  afterAll(() => {
    app?.stop();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const proxyFetch = (route: string, forwardedFor: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("host", "bi.example.com");
    headers.set("x-forwarded-proto", "https");
    headers.set("x-forwarded-for", forwardedFor);
    return fetch(`${base}${route}`, { ...init, headers });
  };

  async function expectRateLimited(res: Response, windowMs: number) {
    expect(res.status).toBe(429);
    const retryAfter = res.headers.get("retry-after");
    expect(retryAfter).toMatch(/^[1-9]\d*$/);
    expect(Number(retryAfter)).toBeLessThanOrEqual(windowMs / 1000);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "Too many requests." });
  }

  test("charges invalid bearer credentials to the login quota and keeps authenticated API access available", async () => {
    const clientA = "203.0.113.10";
    for (let i = 0; i < RATE_LIMIT_POLICY.login.perClient; i += 1) {
      const res = await proxyFetch("/session", clientA, {
        method: "POST",
        headers: { authorization: `Bearer ${randomToken()}` },
      });
      expect(res.status).toBe(401);
    }
    const blocked = await proxyFetch("/session", clientA, {
      method: "POST",
      headers: { authorization: `Bearer ${apiToken}` },
    });
    await expectRateLimited(blocked, RATE_LIMIT_POLICY.login.windowMs);

    const clientB = "203.0.113.11";
    const otherClient = await proxyFetch("/session", clientB, {
      method: "POST",
      headers: { authorization: `Bearer ${apiToken}` },
    });
    expect(otherClient.status).toBe(200);

    // Spoofed leftmost entry still resolves to the real client behind the proxy.
    const spoofedEvade = await proxyFetch("/session", `192.0.2.99, ${clientA}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiToken}`,
        forwarded: "for=198.51.100.5",
        "x-real-ip": "198.51.100.6",
      },
    });
    await expectRateLimited(spoofedEvade, RATE_LIMIT_POLICY.login.windowMs);

    // Exhausting client A's sign-in budget does not block authenticated REST traffic.
    const authenticated = await proxyFetch("/api/reports", clientA, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    expect(authenticated.status).toBe(200);
  });

  test("keeps invalid bearer and session credentials in the pre-authentication API quota", async () => {
    const clientA = "203.0.113.20";
    const signIn = await proxyFetch("/session", clientA, {
      method: "POST",
      headers: { authorization: `Bearer ${roleToken}` },
    });
    expect(signIn.status).toBe(200);
    const cookie = signIn.headers.get("set-cookie")!.split(";")[0];

    for (let i = 0; i < RATE_LIMIT_POLICY.preauthApi.perClient; i += 1) {
      const headers = new Headers();
      if (i % 2 === 0) headers.set("authorization", `Bearer ${randomToken()}`);
      else headers.set("cookie", `fair_bi_session=${randomToken()}`);
      const res = await proxyFetch("/api/reports", clientA, { headers });
      expect(res.status).toBe(401);
    }
    const preauthBlocked = await proxyFetch("/api/reports", clientA);
    await expectRateLimited(preauthBlocked, RATE_LIMIT_POLICY.preauthApi.windowMs);

    const authenticated = await proxyFetch("/api/reports", clientA, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    expect(authenticated.status).toBe(200);
    expect((await proxyFetch("/api/reports", clientA, {
      headers: { authorization: `Bearer ${roleToken}` },
    })).status).toBe(200);
    const scopedSession = await proxyFetch("/session", clientA, { headers: { cookie } });
    expect(await scopedSession.json()).toMatchObject({ permission: "viewer", restricted: true });
    expect((await proxyFetch("/session", clientA, { method: "DELETE", headers: { cookie } })).status).toBe(204);

    const clientB = "203.0.113.21";
    const authenticatedB = await proxyFetch("/api/reports", clientB, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    expect(authenticatedB.status).toBe(200);
  });

  test("keeps sessions issued for the same credential in one authenticated quota", async () => {
    const client = "203.0.113.22";
    const headers = { authorization: `Bearer ${apiToken}` };
    const signIn = await proxyFetch("/session", client, { method: "POST", headers });
    expect(signIn.status).toBe(200);
    const cookie = signIn.headers.get("set-cookie")!.split(";")[0];
    for (let i = 0; i < RATE_LIMIT_POLICY.authenticated.perClient; i += 1) {
      const res = await proxyFetch("/session", client, { headers: i % 2 === 0 ? headers : { cookie } });
      expect(res.status).toBe(200);
    }
    const freshSession = await proxyFetch("/session", client, { method: "POST", headers });
    expect(freshSession.status).toBe(200);
    const freshCookie = freshSession.headers.get("set-cookie")!.split(";")[0];
    await expectRateLimited(
      await proxyFetch("/api/reports", client, { headers: { cookie: freshCookie } }),
      RATE_LIMIT_POLICY.authenticated.windowMs
    );
    expect((await proxyFetch("/api/reports", client)).status).toBe(401);
    expect((await proxyFetch("/api/reports", client, { headers: { authorization: `Bearer ${roleToken}` } })).status)
      .toBe(200);
  });

  test("does not let unauthenticated MCP noise exhaust an authenticated client's quota", async () => {
    const client = "203.0.113.30";
    const unauthenticatedMcp = () => proxyFetch("/mcp", client, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    for (let i = 0; i < RATE_LIMIT_POLICY.preauthApi.perClient; i += 1) {
      const res = await unauthenticatedMcp();
      expect(res.status).toBe(401);
    }
    await expectRateLimited(await unauthenticatedMcp(), RATE_LIMIT_POLICY.preauthApi.windowMs);

    const authenticatedMcp = await proxyFetch("/mcp", client, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${envOverrides.FAIR_BI_MCP_TOKEN}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(authenticatedMcp.status).toBe(200);
  });

  test("limits embed pages and token lookups with a generic retry response", async () => {
    const client = "203.0.113.40";
    const token = `fbi_${randomToken()}`;
    expect((await proxyFetch(`/embed/${token}`, client)).status).toBe(200);
    for (let i = 1; i < RATE_LIMIT_POLICY.preauthApi.perClient; i += 1) {
      expect((await proxyFetch(`/api/embed/${token}`, client)).status).toBe(404);
    }
    for (const route of [`/embed/${token}`, `/api/embed/${token}`]) {
      await expectRateLimited(await proxyFetch(route, client), RATE_LIMIT_POLICY.preauthApi.windowMs);
    }
    expect((await proxyFetch(`/embed/${token}`, "203.0.113.41")).status).toBe(200);
  });
});
