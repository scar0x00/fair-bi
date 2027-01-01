import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  AccessControl,
  forwardedScheme,
  isLoopback,
  isLoopbackAddress,
  parseTrustedProxies,
  secureResponse,
  securityConfig,
} from "./access";
import { createFairBIServer, resolveTlsConfig } from "./index";
import type { Report, VisualConfig } from "@shared/types";

const randomToken = () => randomBytes(32).toString("hex");

function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
  const previous = new Map(Object.keys(overrides).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of previous) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function withEnvAsync<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const previous = new Map(Object.keys(overrides).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of previous) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("Transport security primitives and configuration", () => {
  test("classifies loopback addresses and hostnames accurately", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("127.0.0.2")).toBe(true);
    expect(isLoopbackAddress("::1")).toBe(true);
    expect(isLoopbackAddress("[::1]")).toBe(true);
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true);

    expect(isLoopbackAddress("")).toBe(false);
    expect(isLoopbackAddress("localhost")).toBe(false);
    expect(isLoopbackAddress("0.0.0.0")).toBe(false);
    expect(isLoopbackAddress("::")).toBe(false);
    expect(isLoopbackAddress("10.0.0.5")).toBe(false);
    expect(isLoopbackAddress("172.17.0.1")).toBe(false);
    expect(isLoopbackAddress("203.0.113.10")).toBe(false);
    expect(isLoopbackAddress("fe80::1%eth0")).toBe(false);

    expect(isLoopback("localhost")).toBe(true);
    expect(isLoopback("LOCALHOST")).toBe(true);
    expect(isLoopback("127.0.0.1")).toBe(true);
    expect(isLoopback("[::1]")).toBe(true);
    expect(isLoopback("bi.example.com")).toBe(false);
    expect(isLoopback("0.0.0.0")).toBe(false);
  });

  test("validates FAIR_BI_TRUSTED_PROXIES private/loopback IP and CIDR entries", () => {
    expect(parseTrustedProxies("")).toEqual([]);
    expect(parseTrustedProxies("127.0.0.1, ::1, 10.0.0.5, 172.18.0.0/16, 192.168.1.0/24, 100.64.0.0/10, fc00::/7")).toHaveLength(7);
    expect(parseTrustedProxies("::ffff:10.0.0.5, ::ffff:10.0.0.0/104")).toHaveLength(2);

    for (const invalid of [
      "0.0.0.0/0",
      "::/0",
      "0.0.0.0",
      "::",
      "10.0.0.0/7",
      "172.32.0.0/16",
      "203.0.113.10",
      "8.8.8.8/32",
      "169.254.169.254",
      "fe80::1",
      "::ffff:10.0.0.0/64",
      "012.0.0.1/32",
      "fc00::%eth0/7",
      "10.0.0.1/33",
      "not-an-ip",
    ]) {
      expect(() => parseTrustedProxies(invalid)).toThrow("FAIR_BI_TRUSTED_PROXIES");
    }
  });

  test("validates FAIR_BI_PUBLIC_ORIGIN and requires credentials for proxied configs", () => {
    const tokens = {
      FAIR_BI_API_TOKEN: randomToken(),
      FAIR_BI_MCP_TOKEN: randomToken(),
      FAIR_BI_EMBED_SECRET: randomToken(),
    };
    withEnv({ ...tokens, FAIR_BI_PUBLIC_ORIGIN: "http://bi.example.com" }, () => {
      expect(() => securityConfig("127.0.0.1")).toThrow("FAIR_BI_PUBLIC_ORIGIN");
    });
    withEnv({ ...tokens, FAIR_BI_PUBLIC_ORIGIN: "https://a.example.test,https://b.example.test" }, () => {
      expect(() => securityConfig("127.0.0.1")).toThrow("FAIR_BI_PUBLIC_ORIGIN");
    });
    withEnv({ ...tokens, FAIR_BI_PUBLIC_ORIGIN: "https://bi.example.com/sub" }, () => {
      expect(() => securityConfig("127.0.0.1")).toThrow("FAIR_BI_PUBLIC_ORIGIN");
    });
    withEnv({
      FAIR_BI_API_TOKEN: undefined,
      FAIR_BI_MCP_TOKEN: undefined,
      FAIR_BI_EMBED_SECRET: undefined,
      FAIR_BI_TRUSTED_PROXIES: "10.0.0.5",
      FAIR_BI_PUBLIC_ORIGIN: undefined,
    }, () => {
      expect(() => securityConfig("127.0.0.1")).toThrow("FAIR_BI_");
    });
    withEnv({
      FAIR_BI_API_TOKEN: undefined,
      FAIR_BI_MCP_TOKEN: undefined,
      FAIR_BI_EMBED_SECRET: undefined,
      FAIR_BI_TRUSTED_PROXIES: undefined,
      FAIR_BI_PUBLIC_ORIGIN: "https://bi.example.com",
    }, () => {
      expect(() => securityConfig("127.0.0.1")).toThrow("FAIR_BI_");
    });
  });

  test("validates TLS certificate/key environment variables", () => {
    withEnv({
      FAIR_BI_TLS_CERT_FILE: "/nonexistent/cert.pem",
      FAIR_BI_TLS_KEY_FILE: undefined,
      FAIR_BI_TLS_CA_FILE: undefined,
    }, () => {
      expect(() => resolveTlsConfig()).toThrow("FAIR_BI_TLS_CERT_FILE");
    });
    withEnv({
      FAIR_BI_TLS_CERT_FILE: "/nonexistent/cert.pem",
      FAIR_BI_TLS_KEY_FILE: "/nonexistent/key.pem",
      FAIR_BI_TLS_CA_FILE: undefined,
    }, () => {
      expect(() => resolveTlsConfig()).toThrow("readable file");
    });
    withEnv({
      FAIR_BI_TLS_CERT_FILE: undefined,
      FAIR_BI_TLS_KEY_FILE: undefined,
      FAIR_BI_TLS_CA_FILE: "/nonexistent/ca.pem",
    }, () => {
      expect(() => resolveTlsConfig()).toThrow("FAIR_BI_TLS_CA_FILE");
    });
  });

  test("parses X-Forwarded-Proto and RFC 7239 Forwarded headers strictly", () => {
    const req = (headers: Record<string, string>) => new Request("http://bi.example.com/api/reports", { headers });

    expect(forwardedScheme(req({}))).toBeNull();
    expect(forwardedScheme(req({ "x-forwarded-proto": "https" }))).toBe("https");
    expect(forwardedScheme(req({ "x-forwarded-proto": "HTTPS" }))).toBe("https");
    expect(forwardedScheme(req({ "x-forwarded-proto": "https, https" }))).toBe("https");
    expect(forwardedScheme(req({ "x-forwarded-proto": "http" }))).toBe("http");
    expect(forwardedScheme(req({ "x-forwarded-proto": "https, http" }))).toBe("invalid");
    expect(forwardedScheme(req({ "x-forwarded-proto": "http, https" }))).toBe("invalid");
    expect(forwardedScheme(req({ "x-forwarded-proto": "" }))).toBe("invalid");
    expect(forwardedScheme(req({ "x-forwarded-proto": "ws" }))).toBe("invalid");

    expect(forwardedScheme(req({ forwarded: "for=203.0.113.5;proto=https" }))).toBe("https");
    expect(forwardedScheme(req({ forwarded: 'for="[2001:db8::1]";proto="HTTPS"' }))).toBe("https");
    expect(forwardedScheme(req({ forwarded: "for=203.0.113.5;proto=http" }))).toBe("http");
    expect(forwardedScheme(req({ forwarded: "for=203.0.113.5" }))).toBeNull();
    expect(forwardedScheme(req({ forwarded: "for=203.0.113.5", "x-forwarded-proto": "https" }))).toBe("https");
    expect(forwardedScheme(req({ forwarded: "for=203.0.113.5;proto=http", "x-forwarded-proto": "https" }))).toBe("invalid");
    expect(forwardedScheme(req({ forwarded: "for=203.0.113.5;proto=https", "x-forwarded-proto": "http" }))).toBe("invalid");
    expect(forwardedScheme(req({ forwarded: "for=1.1.1.1;proto=http, for=2.2.2.2;proto=https" }))).toBe("invalid");
    expect(forwardedScheme(req({ forwarded: 'for=1.2.3.4;proto="https";foo="a\\"b"' }))).toBe("https");
    expect(forwardedScheme(req({ forwarded: 'for=1.2.3.4;proto="ht\\tps"' }))).toBe("invalid");
  });

  test("enforces peer IP matching against trusted proxies and blocks spoofed Host or X-Forwarded-Proto", () => {
    withEnv({
      FAIR_BI_API_TOKEN: randomToken(),
      FAIR_BI_MCP_TOKEN: randomToken(),
      FAIR_BI_EMBED_SECRET: randomToken(),
      FAIR_BI_PUBLIC_ORIGIN: "https://bi.example.com",
      FAIR_BI_TRUSTED_PROXIES: "10.0.0.5, 172.18.0.0/16, fd00:1::/32",
    }, () => {
      const cfg = securityConfig("0.0.0.0");
      const access = new AccessControl(cfg, {} as never);
      const url = new URL("http://bi.example.com/api/reports");

      // Spoofed Host: localhost from non-loopback peer IP (e.g., Docker bridge or remote host)
      const spoofedLoopbackUrl = new URL("http://localhost:3000/api/reports");
      const plainReq = new Request(spoofedLoopbackUrl);
      expect(access.transportAllowed(plainReq, spoofedLoopbackUrl, "172.17.0.1")).toBe(false);
      expect(access.transportAllowed(plainReq, spoofedLoopbackUrl, "203.0.113.10")).toBe(false);
      expect(() => access.requireTransport(plainReq, spoofedLoopbackUrl, "172.17.0.1")).toThrow("HTTPS");

      // Spoofed X-Forwarded-Proto from untrusted peer IP
      const spoofedXfp = new Request(url, { headers: { "x-forwarded-proto": "https", origin: "https://bi.example.com" } });
      expect(access.secure(spoofedXfp, url, "10.0.0.99")).toBe(false);
      expect(access.transportAllowed(spoofedXfp, url, "10.0.0.99")).toBe(false);
      expect(access.originAllowed(spoofedXfp, url, "10.0.0.99")).toBe(false);
      const untrustedRes = secureResponse(new Response("err", { status: 426 }), spoofedXfp, url, "10.0.0.99", access);
      expect(untrustedRes.headers.get("strict-transport-security")).toBeNull();
      expect(untrustedRes.headers.get("access-control-allow-origin")).toBeNull();

      // Trusted proxy IP (exact, IPv4-mapped, CIDR, IPv6 CIDR) with X-Forwarded-Proto: https
      for (const peer of ["10.0.0.5", "::ffff:10.0.0.5", "172.18.0.42", "fd00:1::7"]) {
        expect(access.secure(spoofedXfp, url, peer)).toBe(true);
        expect(access.transportAllowed(spoofedXfp, url, peer)).toBe(true);
        expect(access.originAllowed(spoofedXfp, url, peer)).toBe(true);
        const okRes = secureResponse(new Response("ok"), spoofedXfp, url, peer, access);
        expect(okRes.headers.get("strict-transport-security")).toBe("max-age=31536000");
      }

      // Trusted proxy with X-Forwarded-Proto: http -> rejected
      const httpXfp = new Request(url, { headers: { "x-forwarded-proto": "http" } });
      expect(access.secure(httpXfp, url, "10.0.0.5")).toBe(false);
      expect(access.transportAllowed(httpXfp, url, "10.0.0.5")).toBe(false);

      // Trusted proxy with mismatched Host vs FAIR_BI_PUBLIC_ORIGIN -> rejected
      const wrongHostUrl = new URL("http://other.example.com/api/reports");
      const wrongHostReq = new Request(wrongHostUrl, { headers: { "x-forwarded-proto": "https" } });
      expect(access.secure(wrongHostReq, wrongHostUrl, "10.0.0.5")).toBe(false);
      expect(access.transportAllowed(wrongHostReq, wrongHostUrl, "10.0.0.5")).toBe(false);

      // Native HTTPS URL is always secure from any peer
      const httpsUrl = new URL("https://bi.example.com/api/reports");
      const httpsReq = new Request(httpsUrl);
      expect(access.secure(httpsReq, httpsUrl, "203.0.113.10")).toBe(true);
      expect(access.transportAllowed(httpsReq, httpsUrl, "203.0.113.10")).toBe(true);
    });
  });

  test("resolves public origin only from verified transport and configured public origin", () => {
    const tokens = {
      FAIR_BI_API_TOKEN: randomToken(),
      FAIR_BI_MCP_TOKEN: randomToken(),
      FAIR_BI_EMBED_SECRET: randomToken(),
      FAIR_BI_DATA_KEY: randomToken(),
    };

    withEnv({
      ...tokens,
      FAIR_BI_PUBLIC_ORIGIN: "https://bi.example.com:8443",
      FAIR_BI_TRUSTED_PROXIES: "10.0.0.5",
    }, () => {
      const access = new AccessControl(securityConfig("0.0.0.0"), {} as never);
      const proxyUrl = new URL("http://bi.example.com:8443/api/mcp/info");
      const trustedReq = new Request(proxyUrl, { headers: { "x-forwarded-proto": "https" } });
      expect(access.publicOrigin(trustedReq, proxyUrl, "10.0.0.5")).toBe("https://bi.example.com:8443");

      const spoofUrl = new URL("http://127.0.0.1:3000/api/mcp/info");
      const spoofReq = new Request(spoofUrl, { headers: { "x-forwarded-proto": "https" } });
      expect(access.publicOrigin(spoofReq, spoofUrl, "203.0.113.10")).toBe("http://127.0.0.1:3000");

      const trustedHostReq = new Request(proxyUrl, { headers: { forwarded: "for=203.0.113.5;proto=https" } });
      expect(access.publicOrigin(trustedHostReq, proxyUrl, "10.0.0.5")).toBe("https://bi.example.com:8443");
    });

    withEnv({
      ...tokens,
      FAIR_BI_PUBLIC_ORIGIN: undefined,
      FAIR_BI_TRUSTED_PROXIES: undefined,
    }, () => {
      const access = new AccessControl(securityConfig("127.0.0.1"), {} as never);
      const loopbackUrl = new URL("http://127.0.0.1:3000/api/mcp/info");
      expect(access.publicOrigin(new Request(loopbackUrl), loopbackUrl, "127.0.0.1")).toBe("http://127.0.0.1:3000");

      const httpsUrl = new URL("https://bi.example.com/api/mcp/info");
      expect(access.publicOrigin(new Request(httpsUrl), httpsUrl, "203.0.113.10")).toBe("https://bi.example.com");
    });

    withEnv({
      ...tokens,
      FAIR_BI_PUBLIC_ORIGIN: undefined,
      FAIR_BI_TRUSTED_PROXIES: "10.0.0.5",
    }, () => {
      const access = new AccessControl(securityConfig("0.0.0.0"), {} as never);
      const proxyUrl = new URL("http://bi.example.com:8443/api/mcp/info");
      const trustedReq = new Request(proxyUrl, { headers: { "x-forwarded-proto": "https" } });
      expect(access.publicOrigin(trustedReq, proxyUrl, "10.0.0.5")).toBe("https://bi.example.com:8443");
    });
  });
});

describe("MCP info endpoint public origin", () => {
  const baseEnv = {
    FAIR_BI_API_TOKEN: undefined,
    FAIR_BI_MCP_TOKEN: undefined,
    FAIR_BI_EMBED_SECRET: undefined,
    FAIR_BI_DATA_KEY: undefined,
    FAIR_BI_ROLE_TOKENS: undefined,
    FAIR_BI_PUBLIC_ORIGIN: undefined,
    FAIR_BI_TRUSTED_PROXIES: undefined,
    FAIR_BI_TLS_CERT_FILE: undefined,
    FAIR_BI_TLS_KEY_FILE: undefined,
    FAIR_BI_TLS_CA_FILE: undefined,
    FAIR_BI_ALLOWED_ORIGINS: undefined,
  };

  test("reports the loopback HTTP endpoint in open local mode", async () => {
    await withEnvAsync(baseEnv, async () => {
      const app = await createFairBIServer({ dbPath: ":memory:", port: 0, seed: false, startScheduler: false });
      try {
        const base = `http://127.0.0.1:${app.server.port}`;
        const res = await fetch(`${base}/api/mcp/info`);
        expect(res.status).toBe(200);
        const info = (await res.json()) as { endpoint: string; authRequired: boolean };
        expect(info.endpoint).toBe(`${base}/mcp`);
        expect(info.authRequired).toBe(false);
      } finally {
        app.stop();
      }
    });
  });

  test("reports FAIR_BI_PUBLIC_ORIGIN behind a trusted TLS reverse proxy without leaking tokens", async () => {
    const apiToken = randomToken();
    const mcpToken = randomToken();
    await withEnvAsync({
      ...baseEnv,
      FAIR_BI_API_TOKEN: apiToken,
      FAIR_BI_MCP_TOKEN: mcpToken,
      FAIR_BI_EMBED_SECRET: randomToken(),
      FAIR_BI_DATA_KEY: randomToken(),
      FAIR_BI_PUBLIC_ORIGIN: "https://bi.example.com:8443",
      FAIR_BI_TRUSTED_PROXIES: "127.0.0.1,::1",
    }, async () => {
      const app = await createFairBIServer({ dbPath: ":memory:", port: 0, seed: false, startScheduler: false });
      try {
        const base = `http://127.0.0.1:${app.server.port}`;
        const proxyHeaders: Record<string, string>[] = [
          { host: "bi.example.com:8443", "x-forwarded-proto": "https" },
          { host: "bi.example.com:8443", forwarded: "for=203.0.113.5;proto=https" },
        ];
        for (const headers of proxyHeaders) {
          const res = await fetch(`${base}/api/mcp/info`, {
            headers: { ...headers, authorization: `Bearer ${apiToken}` },
          });
          expect(res.status).toBe(200);
          const text = await res.text();
          const info = JSON.parse(text) as { endpoint: string; authRequired: boolean };
          expect(info.endpoint).toBe("https://bi.example.com:8443/mcp");
          expect(info.authRequired).toBe(true);
          expect(text).not.toContain(apiToken);
          expect(text).not.toContain(mcpToken);
        }
      } finally {
        app.stop();
      }
    });
  });

  test("rejects untrusted spoofed X-Forwarded-Proto without advertising a spoofed origin", async () => {
    const apiToken = randomToken();
    await withEnvAsync({
      ...baseEnv,
      FAIR_BI_API_TOKEN: apiToken,
      FAIR_BI_MCP_TOKEN: randomToken(),
      FAIR_BI_EMBED_SECRET: randomToken(),
      FAIR_BI_DATA_KEY: randomToken(),
      FAIR_BI_PUBLIC_ORIGIN: "https://bi.example.com",
      FAIR_BI_TRUSTED_PROXIES: undefined,
    }, async () => {
      const app = await createFairBIServer({ dbPath: ":memory:", port: 0, seed: false, startScheduler: false });
      try {
        const base = `http://127.0.0.1:${app.server.port}`;
        const spoofHeaders: Record<string, string>[] = [
          { host: "bi.example.com", "x-forwarded-proto": "https" },
          { "x-forwarded-proto": "https" },
          { host: "bi.example.com", forwarded: "for=203.0.113.5;proto=https" },
        ];
        for (const headers of spoofHeaders) {
          const res = await fetch(`${base}/api/mcp/info`, {
            headers: { ...headers, authorization: `Bearer ${apiToken}` },
          });
          expect(res.status).toBe(426);
          const text = await res.text();
          expect(text).not.toContain("https://bi.example.com");
          expect(text).not.toContain("/mcp");
          expect(text).not.toContain(apiToken);
        }
      } finally {
        app.stop();
      }
    });
  });
});

describe("HTTP transport enforcement (loopback vs remote plaintext and untrusted proxy headers)", () => {
  let app: Awaited<ReturnType<typeof createFairBIServer>>;
  let base: string;
  let embedToken: string;
  let sessionCookie: string;

  const apiToken = randomToken();
  const mcpToken = randomToken();
  const viewerToken = randomToken();
  const roleId = "role_transport_viewer";
  const envOverrides = {
    FAIR_BI_API_TOKEN: apiToken,
    FAIR_BI_MCP_TOKEN: mcpToken,
    FAIR_BI_EMBED_SECRET: randomToken(),
    FAIR_BI_DATA_KEY: randomToken(),
    FAIR_BI_ROLE_TOKENS: JSON.stringify({ [roleId]: viewerToken }),
    FAIR_BI_PUBLIC_ORIGIN: "https://bi.example.com",
    FAIR_BI_TRUSTED_PROXIES: undefined,
    FAIR_BI_ALLOWED_ORIGINS: "https://studio.example.test",
    FAIR_BI_EMBED_FRAME_ORIGINS: "https://portal.example.test",
  };
  const previous = new Map(Object.keys(envOverrides).map((k) => [k, process.env[k]]));

  const visual: VisualConfig = {
    id: "vis_sales",
    pageId: "page_main",
    title: "Sales",
    type: "table",
    tableName: "sales_t",
    yFields: [],
    x: 0,
    y: 0,
    w: 6,
    h: 4,
  };
  const now = new Date().toISOString();
  const report: Report = {
    id: "rpt_transport",
    name: "Transport Report",
    description: "",
    createdAt: now,
    updatedAt: now,
    pages: [{
      id: visual.pageId,
      reportId: "rpt_transport",
      name: "Overview",
      orderIndex: 0,
      visuals: [visual],
      slicers: [{ id: "slicer_reg", pageId: visual.pageId, tableName: "sales_t", column: "region", label: "Region", mode: "chips" }],
    }],
  };

  beforeAll(async () => {
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    app = await createFairBIServer({ dbPath: ":memory:", port: 0, seed: false, startScheduler: false });
    base = `http://127.0.0.1:${app.server.port}`;
    await app.db.persistRowsToTable("sales_t", [{ region: "EU", revenue: 100 }], { sourceType: "seed" });
    await app.db.metadataExec(
      "INSERT INTO _bi_rls_roles (id, name, rules_json, created_at) VALUES (?, ?, ?, ?)",
      [roleId, "Viewer", JSON.stringify([{ tableName: "sales_t", column: "region", operator: "eq", values: ["EU"] }]), now]
    );
    const createdReport = await fetch(`${base}/api/reports`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiToken}` },
      body: JSON.stringify(report),
    });
    expect(createdReport.status).toBe(201);

    const createdEmbed = await fetch(`${base}/api/security/embeds`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiToken}` },
      body: JSON.stringify({ name: "Transport Share", reportId: report.id, roleId, allowFilters: true }),
    });
    expect(createdEmbed.status).toBe(201);
    embedToken = ((await createdEmbed.json()) as { embed: { token: string } }).embed.token;

    const loginRes = await fetch(`${base}/session`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiToken}` },
    });
    expect(loginRes.status).toBe(200);
    const setCookie = loginRes.headers.get("set-cookie")!;
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).not.toContain("Secure");
    sessionCookie = setCookie.split(";")[0];
  });

  afterAll(() => {
    app?.stop();
    for (const [k, v] of previous) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test("allows direct loopback HTTP (127.0.0.1 and localhost) without HSTS", async () => {
    for (const host of [`127.0.0.1:${app.server.port}`, `localhost:${app.server.port}`]) {
      const res = await fetch(`${base}/api/reports`, {
        headers: { host, authorization: `Bearer ${apiToken}` },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("strict-transport-security")).toBeNull();
    }

    const mcpRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${mcpToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(mcpRes.status).toBe(200);
    expect(mcpRes.headers.get("strict-transport-security")).toBeNull();

    const embedPage = await fetch(`${base}/embed/${embedToken}`);
    expect(embedPage.status).toBe(200);
    const embedApi = await fetch(`${base}/api/embed/${embedToken}`);
    expect(embedApi.status).toBe(200);
  });

  test("allows direct IPv6 loopback (::1) HTTP development", async () => {
    let ipv6App: Awaited<ReturnType<typeof createFairBIServer>> | undefined;
    try {
      ipv6App = await createFairBIServer({ dbPath: ":memory:", hostname: "::1", port: 0, seed: false, startScheduler: false });
    } catch {
      // Skip live IPv6 socket check only if host kernel disables IPv6 loopback
      return;
    }
    try {
      const res = await fetch(`http://[::1]:${ipv6App.server.port}/api/reports`, {
        headers: { authorization: `Bearer ${apiToken}` },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("strict-transport-security")).toBeNull();
    } finally {
      ipv6App.stop();
    }
  });

  test("allows GET /api/health over remote plaintext HTTP without HSTS", async () => {
    const res = await fetch(`${base}/api/health`, {
      headers: { host: "bi.example.com" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("strict-transport-security")).toBeNull();
    expect((await res.json()).status).toBe("ok");
  });

  test("rejects remote plaintext HTTP across REST, session, MCP, embed, and credentialed routes without leaking secrets", async () => {
    const remoteHost = { host: "bi.example.com" };

    // 1. REST API (unauthenticated and bearer-authenticated)
    const rejectedHeaderCases: Record<string, string>[] = [
      remoteHost,
      { ...remoteHost, authorization: `Bearer ${apiToken}` },
      { ...remoteHost, authorization: `Bearer ${viewerToken}` },
      { ...remoteHost, authorization: `Bearer ${apiToken}`, origin: "https://studio.example.test" },
      // Spoofed X-Forwarded-Proto & Forwarded without FAIR_BI_TRUSTED_PROXIES
      { ...remoteHost, authorization: `Bearer ${apiToken}`, "x-forwarded-proto": "https" },
      { ...remoteHost, authorization: `Bearer ${apiToken}`, forwarded: "for=203.0.113.5;proto=https" },
    ];
    for (const headers of rejectedHeaderCases) {
      const res = await fetch(`${base}/api/reports`, { headers });
      expect(res.status).toBe(426);
      expect(res.headers.get("upgrade")).toBe("TLS/1.2");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("strict-transport-security")).toBeNull();
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      const text = await res.text();
      expect(text).not.toContain(apiToken);
      expect(text).not.toContain(viewerToken);
      expect(JSON.parse(text).error).toContain("HTTPS");
    }

    // 2. Session endpoints (login, check, logout)
    const loginRes = await fetch(`${base}/session`, {
      method: "POST",
      headers: { ...remoteHost, authorization: `Bearer ${apiToken}`, "x-forwarded-proto": "https" },
    });
    expect(loginRes.status).toBe(426);
    expect(loginRes.headers.get("set-cookie")).toBeNull();
    expect(await loginRes.text()).not.toContain(apiToken);

    const checkSession = await fetch(`${base}/session`, {
      headers: { ...remoteHost, cookie: sessionCookie },
    });
    expect(checkSession.status).toBe(426);

    const logoutSession = await fetch(`${base}/session`, {
      method: "DELETE",
      headers: { ...remoteHost, cookie: sessionCookie },
    });
    expect(logoutSession.status).toBe(426);

    // 3. MCP endpoint (workspace MCP token and scoped role token)
    for (const token of [mcpToken, viewerToken]) {
      const mcpRes = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          ...remoteHost,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(mcpRes.status).toBe(426);
      expect(mcpRes.headers.get("strict-transport-security")).toBeNull();
      expect(await mcpRes.text()).not.toContain(token);
    }

    // 4. Embed traffic (/embed/:token, //embed/:token, /api/embed/:token, visual/slicer queries)
    for (const embedPath of [`/embed/${embedToken}`, `//embed/${embedToken}`, `/api/embed/${embedToken}`]) {
      const res = await fetch(`${base}${embedPath}`, {
        headers: { ...remoteHost, "x-forwarded-proto": "https" },
      });
      expect(res.status).toBe(426);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("strict-transport-security")).toBeNull();
      expect(await res.text()).not.toContain(embedToken);
    }

    const embedVisual = await fetch(`${base}/api/visuals/query`, {
      method: "POST",
      headers: { ...remoteHost, "content-type": "application/json" },
      body: JSON.stringify({ visualId: visual.id, embedToken }),
    });
    expect(embedVisual.status).toBe(426);
    expect(await embedVisual.text()).not.toContain(embedToken);

    const embedSlicer = await fetch(`${base}/api/slicers/values`, {
      method: "POST",
      headers: { ...remoteHost, "content-type": "application/json" },
      body: JSON.stringify({ slicerId: "slicer_reg", embedToken }),
    });
    expect(embedSlicer.status).toBe(426);
    expect(await embedSlicer.text()).not.toContain(embedToken);

    // 5. Credential-bearing request on root path
    const rootWithBearer = await fetch(`${base}/`, {
      headers: { ...remoteHost, authorization: `Bearer ${apiToken}` },
    });
    expect(rootWithBearer.status).toBe(426);
    expect(await rootWithBearer.text()).not.toContain(apiToken);

    const rootWithCookie = await fetch(`${base}/`, {
      headers: { ...remoteHost, cookie: sessionCookie },
    });
    expect(rootWithCookie.status).toBe(426);

    const rootWithDuplicateCookie = await fetch(`${base}/`, {
      headers: { ...remoteHost, cookie: `fair_bi_session=; ${sessionCookie}` },
    });
    expect(rootWithDuplicateCookie.status).toBe(426);

    // 6. Spoofed proxy headers on loopback host without trusted proxy config disqualify loopback bypass
    const spoofedOnLoopback = await fetch(`${base}/api/reports`, {
      headers: { authorization: `Bearer ${apiToken}`, "x-forwarded-proto": "https" },
    });
    expect(spoofedOnLoopback.status).toBe(426);
  });
});

describe("Trusted reverse proxy integration (FAIR_BI_TRUSTED_PROXIES)", () => {
  let app: Awaited<ReturnType<typeof createFairBIServer>>;
  let base: string;
  let embedToken: string;

  const apiToken = randomToken();
  const mcpToken = randomToken();
  const envOverrides = {
    FAIR_BI_API_TOKEN: apiToken,
    FAIR_BI_MCP_TOKEN: mcpToken,
    FAIR_BI_EMBED_SECRET: randomToken(),
    FAIR_BI_DATA_KEY: randomToken(),
    FAIR_BI_PUBLIC_ORIGIN: "https://bi.example.com",
    FAIR_BI_TRUSTED_PROXIES: "127.0.0.1,::1",
    FAIR_BI_EMBED_FRAME_ORIGINS: "https://portal.example.test",
  };
  const previous = new Map(Object.keys(envOverrides).map((k) => [k, process.env[k]]));

  beforeAll(async () => {
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    app = await createFairBIServer({ dbPath: ":memory:", port: 0, seed: false, startScheduler: false });
    base = `http://127.0.0.1:${app.server.port}`;

    const now = new Date().toISOString();
    const report: Report = {
      id: "rpt_proxy",
      name: "Proxy Report",
      description: "",
      createdAt: now,
      updatedAt: now,
      pages: [{ id: "pg_1", reportId: "rpt_proxy", name: "Overview", orderIndex: 0, visuals: [], slicers: [] }],
    };
    const r = await fetch(`${base}/api/reports`, {
      method: "POST",
      headers: {
        host: "bi.example.com",
        "x-forwarded-proto": "https",
        "content-type": "application/json",
        authorization: `Bearer ${apiToken}`,
      },
      body: JSON.stringify(report),
    });
    expect(r.status).toBe(201);

    const emb = await fetch(`${base}/api/security/embeds`, {
      method: "POST",
      headers: {
        host: "bi.example.com",
        "x-forwarded-proto": "https",
        "content-type": "application/json",
        authorization: `Bearer ${apiToken}`,
      },
      body: JSON.stringify({ name: "Proxy Embed", reportId: report.id }),
    });
    expect(emb.status).toBe(201);
    embedToken = ((await emb.json()) as { embed: { token: string } }).embed.token;
  });

  afterAll(() => {
    app?.stop();
    for (const [k, v] of previous) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test("accepts trusted proxy HTTPS, sets HSTS and Secure cookies, and rejects proxy HTTP or missing scheme", async () => {
    const trustedHttps = { host: "bi.example.com", "x-forwarded-proto": "https" };

    // REST + publicOrigin CORS + HSTS
    const reports = await fetch(`${base}/api/reports`, {
      headers: { ...trustedHttps, authorization: `Bearer ${apiToken}`, origin: "https://bi.example.com" },
    });
    expect(reports.status).toBe(200);
    expect(reports.headers.get("strict-transport-security")).toBe("max-age=31536000");
    expect(reports.headers.get("access-control-allow-origin")).toBe("https://bi.example.com");

    // RFC 7239 Forwarded header from trusted proxy
    const viaForwarded = await fetch(`${base}/api/reports`, {
      headers: { host: "bi.example.com", forwarded: "for=203.0.113.5;proto=https", authorization: `Bearer ${apiToken}` },
    });
    expect(viaForwarded.status).toBe(200);
    expect(viaForwarded.headers.get("strict-transport-security")).toBe("max-age=31536000");

    // Browser session login & logout emit Secure cookie + HSTS
    const login = await fetch(`${base}/session`, {
      method: "POST",
      headers: { ...trustedHttps, authorization: `Bearer ${apiToken}` },
    });
    expect(login.status).toBe(200);
    expect(login.headers.get("strict-transport-security")).toBe("max-age=31536000");
    const cookieHeader = login.headers.get("set-cookie")!;
    expect(cookieHeader).toContain("; Secure");
    expect(cookieHeader).toContain("HttpOnly");
    expect(cookieHeader).toContain("SameSite=Strict");
    const cookie = cookieHeader.split(";")[0];

    const sessionInfo = await fetch(`${base}/session`, { headers: { ...trustedHttps, cookie } });
    expect(sessionInfo.status).toBe(200);

    const logout = await fetch(`${base}/session`, { method: "DELETE", headers: { ...trustedHttps, cookie } });
    expect(logout.status).toBe(204);
    expect(logout.headers.get("set-cookie")).toContain("; Secure");

    // MCP over trusted proxy HTTPS
    const mcp = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        ...trustedHttps,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${mcpToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(mcp.status).toBe(200);
    expect(mcp.headers.get("strict-transport-security")).toBe("max-age=31536000");

    // Embed page & API over trusted proxy HTTPS
    const embedPage = await fetch(`${base}/embed/${embedToken}`, { headers: trustedHttps });
    expect(embedPage.status).toBe(200);
    expect(embedPage.headers.get("strict-transport-security")).toBe("max-age=31536000");
    expect(embedPage.headers.get("content-security-policy")).toContain("https://portal.example.test");

    const embedApi = await fetch(`${base}/api/embed/${embedToken}`, { headers: trustedHttps });
    expect(embedApi.status).toBe(200);
    expect(embedApi.headers.get("strict-transport-security")).toBe("max-age=31536000");

    // Trusted proxy forwarding plaintext HTTP or ambiguous/conflicting scheme -> rejected with 426
    const badProxyCases: Record<string, string>[] = [
      { host: "bi.example.com", "x-forwarded-proto": "http" },
      { host: "bi.example.com", forwarded: "for=203.0.113.5;proto=http" },
      { host: "bi.example.com", "x-forwarded-proto": "https, http" },
      { host: "bi.example.com", "x-forwarded-proto": "https", forwarded: "proto=http" },
      { host: "bi.example.com" },
      { host: "wrong.example.com", "x-forwarded-proto": "https" },
      // Even without Host/X-Forwarded headers, a configured trusted proxy peer cannot downgrade to loopback HTTP
      {},
    ];
    for (const badHeaders of badProxyCases) {
      const res = await fetch(`${base}/api/reports`, {
        headers: { ...badHeaders, authorization: `Bearer ${apiToken}` },
      });
      expect(res.status).toBe(426);
      expect(res.headers.get("strict-transport-security")).toBeNull();
    }

    // /api/health still succeeds without TLS from the proxy/orchestrator
    const healthHttp = await fetch(`${base}/api/health`);
    expect(healthHttp.status).toBe(200);
    expect(healthHttp.headers.get("strict-transport-security")).toBeNull();
    const healthHttps = await fetch(`${base}/api/health`, { headers: trustedHttps });
    expect(healthHttps.status).toBe(200);
    expect(healthHttps.headers.get("strict-transport-security")).toBe("max-age=31536000");
  });
});

describe("Direct native TLS termination (FAIR_BI_TLS_CERT_FILE / FAIR_BI_TLS_KEY_FILE)", () => {
  test("serves REST, session, MCP, and embeds over native HTTPS with HSTS and Secure cookies", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "fair-bi-tls-"));
    const keyPath = path.join(dir, "key.pem");
    const certPath = path.join(dir, "cert.pem");
    const certGen = Bun.spawnSync([
      "openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-keyout", keyPath, "-out", certPath, "-days", "1", "-nodes",
      "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
    ]);
    expect(certGen.exitCode).toBe(0);
    const ca = await Bun.file(certPath).text();

    const apiToken = randomToken();
    const mcpToken = randomToken();

    try {
      await withEnvAsync({
        FAIR_BI_API_TOKEN: apiToken,
        FAIR_BI_MCP_TOKEN: mcpToken,
        FAIR_BI_EMBED_SECRET: randomToken(),
        FAIR_BI_DATA_KEY: randomToken(),
        FAIR_BI_TLS_CERT_FILE: certPath,
        FAIR_BI_TLS_KEY_FILE: keyPath,
        FAIR_BI_PUBLIC_ORIGIN: undefined,
        FAIR_BI_TRUSTED_PROXIES: undefined,
      }, async () => {
        const app = await createFairBIServer({ dbPath: ":memory:", port: 0, seed: false, startScheduler: false });
        try {
          expect(app.tlsEnabled).toBe(true);
          const base = `https://127.0.0.1:${app.server.port}`;
          const tlsFetch = (route: string, init: RequestInit = {}) =>
            fetch(`${base}${route}`, { ...init, tls: { ca } } as RequestInit);

          const health = await tlsFetch("/api/health");
          expect(health.status).toBe(200);
          expect(health.headers.get("strict-transport-security")).toBe("max-age=31536000");

          // Unauthenticated returns 401 over TLS (not 426)
          expect((await tlsFetch("/api/reports")).status).toBe(401);

          // MCP info advertises the direct native TLS endpoint
          const mcpInfoRes = await tlsFetch("/api/mcp/info", {
            headers: { authorization: `Bearer ${apiToken}` },
          });
          expect(mcpInfoRes.status).toBe(200);
          const mcpInfo = (await mcpInfoRes.json()) as { endpoint: string };
          expect(mcpInfo.endpoint).toBe(`${base}/mcp`);
          expect(mcpInfo.endpoint).toStartWith("https://");

          // Authenticated REST with non-loopback Host header works over native TLS
          const reports = await tlsFetch("/api/reports", {
            headers: { host: "bi.example.com", authorization: `Bearer ${apiToken}` },
          });
          expect(reports.status).toBe(200);
          expect(reports.headers.get("strict-transport-security")).toBe("max-age=31536000");

          // Same-origin native TLS browser sign-in gets Secure cookie + HSTS
          const login = await tlsFetch("/session", {
            method: "POST",
            headers: { origin: base, authorization: `Bearer ${apiToken}` },
          });
          expect(login.status).toBe(200);
          expect(login.headers.get("set-cookie")).toContain("; Secure");
          expect(login.headers.get("strict-transport-security")).toBe("max-age=31536000");

          // MCP over native TLS
          const mcp = await tlsFetch("/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${mcpToken}`,
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
          });
          expect(mcp.status).toBe(200);
          expect(mcp.headers.get("strict-transport-security")).toBe("max-age=31536000");

          // Embed creation and resolution over native TLS
          const now = new Date().toISOString();
          await tlsFetch("/api/reports", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${apiToken}` },
            body: JSON.stringify({
              id: "rpt_tls", name: "TLS Report", description: "", createdAt: now, updatedAt: now,
              pages: [{ id: "pg_tls", reportId: "rpt_tls", name: "Overview", orderIndex: 0, visuals: [], slicers: [] }],
            }),
          });
          const embCreate = await tlsFetch("/api/security/embeds", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${apiToken}` },
            body: JSON.stringify({ name: "TLS Share", reportId: "rpt_tls" }),
          });
          expect(embCreate.status).toBe(201);
          const token = ((await embCreate.json()) as { embed: { token: string } }).embed.token;

          const embPage = await tlsFetch(`/embed/${token}`, { headers: { host: "bi.example.com" } });
          expect(embPage.status).toBe(200);
          expect(embPage.headers.get("strict-transport-security")).toBe("max-age=31536000");

          const embApi = await tlsFetch(`/api/embed/${token}`, { headers: { host: "bi.example.com" } });
          expect(embApi.status).toBe(200);
          expect(embApi.headers.get("strict-transport-security")).toBe("max-age=31536000");
        } finally {
          app.stop();
        }
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
