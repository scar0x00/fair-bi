import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
    expect(resolveClientAddress(spoofed, "198.51.100.20", trusted)).toBe("198.51.100.20");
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

  test("parses RFC 7239 Forwarded for= and X-Real-IP from trusted peers", () => {
    expect(resolveClientAddress(
      proxyRequest(undefined, { forwarded: "for=203.0.113.10;proto=https" }),
      "10.0.0.5",
      trusted
    )).toBe("203.0.113.10");

    expect(resolveClientAddress(
      proxyRequest(undefined, { forwarded: 'for="[2001:db8::1]:4711";proto=https' }),
      "10.0.0.5",
      trusted
    )).toBe("2001:db8::1");

    expect(resolveClientAddress(
      proxyRequest(undefined, { forwarded: "for=203.0.113.10, for=172.18.0.9;proto=https" }),
      "10.0.0.5",
      trusted
    )).toBe("203.0.113.10");

    expect(resolveClientAddress(
      proxyRequest(undefined, { "x-real-ip": "203.0.113.11" }),
      "10.0.0.5",
      trusted
    )).toBe("203.0.113.11");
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
  });

  test("falls back to the peer IP for malformed, missing, or conflicting forwarding data", () => {
    const peer = "10.0.0.5";
    expect(resolveClientAddress(proxyRequest(), peer, trusted)).toBe(peer);
    expect(resolveClientAddress(proxyRequest(""), peer, trusted)).toBe(peer);
    expect(resolveClientAddress(proxyRequest("not-an-ip"), peer, trusted)).toBe(peer);
    expect(resolveClientAddress(proxyRequest("203.0.113.10, garbage"), peer, trusted)).toBe(peer);
    expect(resolveClientAddress(
      proxyRequest(undefined, { forwarded: "for=_hidden" }),
      peer,
      trusted
    )).toBe(peer);
    expect(resolveClientAddress(
      proxyRequest(undefined, { forwarded: "for=203.0.113.10;for=198.51.100.5" }),
      peer,
      trusted
    )).toBe(peer);
    expect(resolveClientAddress(
      proxyRequest("203.0.113.10", { forwarded: "for=198.51.100.5;proto=https" }),
      peer,
      trusted
    )).toBe(peer);
    // A valid forwarding header that only names trusted hops has no client identity.
    expect(resolveClientAddress(
      proxyRequest("172.18.0.9"),
      peer,
      trusted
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
    const apiClients = RATE_LIMIT_POLICY.preauthApi.ingress / RATE_LIMIT_POLICY.preauthApi.perClient;
    for (let clientIndex = 0; clientIndex < apiClients; clientIndex += 1) {
      const request = proxyRequest(`198.51.100.${10 + clientIndex}`);
      for (let i = 0; i < RATE_LIMIT_POLICY.preauthApi.perClient; i += 1) {
        expect(() => api.rateLimitPreAuth(request, peer, false)).not.toThrow();
      }
    }
    expect(() => api.rateLimitPreAuth(proxyRequest("198.51.100.250"), peer, false))
      .toThrow("Too many requests.");
  });

  test("keeps the rate-limit bucket map bounded under high client cardinality", () => {
    const access = makeAccess(trustedConfig);
    for (let i = 0; i < MAX_RATE_BUCKETS + 1000; i += 1) {
      const peerIp = `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
      const clientIp = `198.51.${(i >> 8) & 255}.${i & 255}`;
      expect(() => access.rateLimitPreAuth(proxyRequest(clientIp), peerIp, true)).not.toThrow();
    }
    expect(access.rateLimitBucketCount).toBeLessThanOrEqual(MAX_RATE_BUCKETS);
    // Bucket eviction must not turn into a hard failure for new clients.
    expect(() => access.rateLimitPreAuth(proxyRequest("203.0.113.77"), "10.9.9.9", true)).not.toThrow();
    expect(access.rateLimitBucketCount).toBeLessThanOrEqual(MAX_RATE_BUCKETS);
  });
});

describe("Request quota isolation through the HTTP server behind a trusted ingress", () => {
  let app: Awaited<ReturnType<typeof createFairBIServer>>;
  let base: string;
  const apiToken = randomToken();
  const envOverrides = {
    FAIR_BI_API_TOKEN: apiToken,
    FAIR_BI_MCP_TOKEN: randomToken(),
    FAIR_BI_EMBED_SECRET: randomToken(),
    FAIR_BI_DATA_KEY: randomToken(),
    FAIR_BI_ROLE_TOKENS: undefined,
    FAIR_BI_PUBLIC_ORIGIN: "https://bi.example.com",
    FAIR_BI_TRUSTED_PROXIES: "127.0.0.1,::1",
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

  test("isolates login quotas between clients and does not block authenticated API access", async () => {
    const clientA = "203.0.113.10";
    for (let i = 0; i < RATE_LIMIT_POLICY.login.perClient; i += 1) {
      const res = await proxyFetch("/session", clientA, {
        method: "POST",
        headers: { authorization: `Bearer ${apiToken}` },
      });
      expect(res.status).toBe(200);
    }
    const blocked = await proxyFetch("/session", clientA, {
      method: "POST",
      headers: { authorization: `Bearer ${apiToken}` },
    });
    expect(blocked.status).toBe(429);

    const clientB = "203.0.113.11";
    const otherClient = await proxyFetch("/session", clientB, {
      method: "POST",
      headers: { authorization: `Bearer ${apiToken}` },
    });
    expect(otherClient.status).toBe(200);

    // Spoofed leftmost entry still resolves to the real client behind the proxy.
    const spoofedEvade = await proxyFetch("/session", `192.0.2.99, ${clientA}`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiToken}` },
    });
    expect(spoofedEvade.status).toBe(429);

    // Exhausting client A's sign-in budget does not block authenticated REST traffic.
    const authenticated = await proxyFetch("/api/reports", clientA, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    expect(authenticated.status).toBe(200);
  });

  test("keeps pre-authentication and authenticated API budgets independent per client", async () => {
    const clientA = "203.0.113.20";
    for (let i = 0; i < RATE_LIMIT_POLICY.preauthApi.perClient; i += 1) {
      const res = await proxyFetch("/api/reports", clientA);
      expect(res.status).toBe(401);
    }
    const preauthBlocked = await proxyFetch("/api/reports", clientA);
    expect(preauthBlocked.status).toBe(429);

    const authenticated = await proxyFetch("/api/reports", clientA, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    expect(authenticated.status).toBe(200);

    const clientB = "203.0.113.21";
    const authenticatedB = await proxyFetch("/api/reports", clientB, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    expect(authenticatedB.status).toBe(200);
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
    expect((await unauthenticatedMcp()).status).toBe(429);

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
});
