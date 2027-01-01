import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";
import { z } from "zod";
import type { RlsRole } from "@shared/types";
import { originList } from "./engine/safeFetch";
import type { SecurityEngine } from "./engine/security";
import { HttpError } from "./httpError";

type ParsedAddress = ipaddr.IPv4 | ipaddr.IPv6;
export type TrustedProxyRange = [ParsedAddress, number];

const ALLOWED_PROXY_RANGES: TrustedProxyRange[] = [
  ipaddr.parseCIDR("127.0.0.0/8"),
  ipaddr.parseCIDR("10.0.0.0/8"),
  ipaddr.parseCIDR("172.16.0.0/12"),
  ipaddr.parseCIDR("192.168.0.0/16"),
  ipaddr.parseCIDR("100.64.0.0/10"),
  ipaddr.parseCIDR("::1/128"),
  ipaddr.parseCIDR("fc00::/7"),
];

const FORWARDED_HEADERS = [
  "forwarded",
  "x-forwarded-proto",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-port",
  "x-real-ip",
] as const;

const clientIpHeaders = ["x-forwarded-for", "forwarded", "x-real-ip"] as const;
type ClientIpHeader = (typeof clientIpHeaders)[number];

export const MAX_RATE_BUCKETS = 4096; // Per quota policy, including ingress counters.

export const RATE_LIMIT_POLICY = {
  login: { perClient: 10, ingress: 100, windowMs: 15 * 60_000 },
  preauthApi: { perClient: 360, ingress: 3600, windowMs: 60_000 },
  authenticated: { perClient: 360, ingress: 3600, windowMs: 60_000 },
} as const;

type RateLimitKind = keyof typeof RATE_LIMIT_POLICY;
type RateBucket = { count: number; expires: number };

function parseNormalizedAddress(value: string): ParsedAddress | null {
  if (value.includes("%") || !isIP(value)) return null;
  try {
    return ipaddr.process(value);
  } catch {
    return null;
  }
}

export function isLoopbackAddress(address: string): boolean {
  const value = address.trim();
  const host = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
  const parsed = parseNormalizedAddress(host);
  return parsed !== null && parsed.range() === "loopback";
}

export function isLoopback(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === "localhost" || isLoopbackAddress(normalized);
}

function isWithinAllowedProxyRanges(net: ParsedAddress, prefix: number): boolean {
  return ALLOWED_PROXY_RANGES.some(
    ([allowedNet, allowedPrefix]) =>
      net.kind() === allowedNet.kind() &&
      prefix >= allowedPrefix &&
      net.match([allowedNet, allowedPrefix])
  );
}

export function parseTrustedProxies(value = ""): TrustedProxyRange[] {
  const entries = value.split(",").map((item) => item.trim()).filter(Boolean);
  const ranges: TrustedProxyRange[] = [];
  for (const entry of entries) {
    let net: ParsedAddress;
    let prefix: number;
    if (entry.includes("/")) {
      let parsed: [ParsedAddress, number];
      try {
        if (!parseNormalizedAddress(entry.split("/", 1)[0])) throw new Error("Invalid address");
        parsed = ipaddr.parseCIDR(entry);
      } catch {
        throw new Error("FAIR_BI_TRUSTED_PROXIES must contain valid private or loopback IP addresses or CIDR ranges.");
      }
      [net, prefix] = parsed;
      if (net instanceof ipaddr.IPv6 && net.isIPv4MappedAddress()) {
        if (prefix < 96) {
          throw new Error("FAIR_BI_TRUSTED_PROXIES must contain private or loopback IP addresses or CIDR ranges.");
        }
        net = net.toIPv4Address();
        prefix -= 96;
      }
    } else {
      const parsed = parseNormalizedAddress(entry);
      if (!parsed) {
        throw new Error("FAIR_BI_TRUSTED_PROXIES must contain valid private or loopback IP addresses or CIDR ranges.");
      }
      net = parsed;
      prefix = net.kind() === "ipv4" ? 32 : 128;
    }
    if (!isWithinAllowedProxyRanges(net, prefix)) {
      throw new Error("FAIR_BI_TRUSTED_PROXIES entries must be contained within private or loopback IP ranges.");
    }
    ranges.push([net, prefix]);
  }
  return ranges;
}

function normalizeAddress(address: string): string | null {
  const parsed = parseNormalizedAddress(address);
  return parsed ? parsed.toString() : null;
}

function isTrustedProxyAddress(address: string, trustedProxies: TrustedProxyRange[]): boolean {
  if (!trustedProxies.length) return false;
  const parsed = parseNormalizedAddress(address);
  if (!parsed) return false;
  return trustedProxies.some(
    ([net, prefix]) => parsed.kind() === net.kind() && parsed.match([net, prefix])
  );
}

function parseForwardedNode(value: string): string | null {
  let candidate = value.trim();
  if (candidate.startsWith('"') && candidate.endsWith('"')) {
    candidate = candidate.slice(1, -1);
  }
  const bracketed = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(candidate);
  if (bracketed) {
    const [, host, port] = bracketed;
    if (isIP(host) !== 6 || (port !== undefined && Number(port) > 65_535)) return null;
    return normalizeAddress(host);
  }
  const ipv4WithPort = /^([\d.]+):(\d{1,5})$/.exec(candidate);
  if (ipv4WithPort) {
    const [, host, port] = ipv4WithPort;
    return Number(port) <= 65_535 && isIP(host) === 4 ? host : null;
  }
  return normalizeAddress(candidate);
}

function forwardedForNode(element: string): string | null {
  const params = splitUnquoted(element, ";");
  if (!params) return null;
  let node: string | null = null;
  for (const param of params) {
    const part = param.trim();
    const pair = /^([!#$%&'*+.^_`|~0-9a-z-]+)\s*=\s*(.+)$/i.exec(part);
    if (!pair) return null;
    if (pair[1].toLowerCase() !== "for") continue;
    if (node !== null) return null;
    node = pair[2];
  }
  return node === null ? null : parseForwardedNode(node);
}

export function resolveClientAddress(
  req: Request,
  peerAddress: string,
  trustedProxies: TrustedProxyRange[],
  header: ClientIpHeader = "x-forwarded-for"
): string {
  const peer = normalizeAddress(peerAddress);
  if (!peer) return "unknown";
  if (!isTrustedProxyAddress(peer, trustedProxies)) return peer;

  const value = req.headers.get(header);
  if (!value) return peer;
  const hops = header === "forwarded" ? splitUnquoted(value, ",")
    : header === "x-forwarded-for" ? value.split(",")
    : [value];
  if (!hops) return peer;
  for (let index = hops.length - 1; index >= 0; index -= 1) {
    const address = header === "forwarded" ? forwardedForNode(hops[index]) : parseForwardedNode(hops[index]);
    if (!address) return peer;
    if (!isTrustedProxyAddress(address, trustedProxies)) return address;
  }
  return peer;
}

function splitUnquoted(input: string, separator: string): string[] | null {
  const out: string[] = [];
  let current = "";
  let inQuotes = false;
  let escaped = false;
  for (const ch of input) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (inQuotes && ch === "\\") {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (!inQuotes && ch === separator) {
      out.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (inQuotes || escaped) return null;
  out.push(current);
  return out;
}

function parseXForwardedProto(header: string): "https" | "http" | "invalid" {
  const parts = header.split(",").map((item) => item.trim().toLowerCase());
  if (!parts.length || parts.some((part) => part !== "https" && part !== "http")) return "invalid";
  if (parts.every((part) => part === "https")) return "https";
  if (parts.every((part) => part === "http")) return "http";
  return "invalid";
}

function parseForwardedProtos(header: string): ("https" | "http" | "invalid")[] {
  const elements = splitUnquoted(header, ",");
  if (!elements || elements.length === 0) return ["invalid"];
  const protos: ("https" | "http" | "invalid")[] = [];
  for (const element of elements) {
    const trimmed = element.trim();
    if (!trimmed) return ["invalid"];
    const params = splitUnquoted(trimmed, ";");
    if (!params) return ["invalid"];
    let seenProtoInElement = false;
    for (const param of params) {
      const part = param.trim();
      if (!part) continue;
      const eq = part.indexOf("=");
      if (eq <= 0) return ["invalid"];
      const key = part.slice(0, eq).trim().toLowerCase();
      if (key !== "proto") continue;
      if (seenProtoInElement) return ["invalid"];
      seenProtoInElement = true;
      let val = part.slice(eq + 1).trim();
      if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
        val = val.slice(1, -1);
      }
      val = val.toLowerCase();
      if (val === "https" || val === "http") protos.push(val);
      else protos.push("invalid");
    }
  }
  return protos;
}

export function forwardedScheme(req: Request): "https" | "http" | "invalid" | null {
  const xfpHeader = req.headers.get("x-forwarded-proto");
  const fwdHeader = req.headers.get("forwarded");
  const xfp = xfpHeader !== null ? parseXForwardedProto(xfpHeader) : null;
  let fwd: "https" | "http" | "invalid" | null = null;
  if (fwdHeader !== null) {
    const protos = parseForwardedProtos(fwdHeader);
    if (protos.includes("invalid")) {
      fwd = "invalid";
    } else if (protos.length > 0) {
      if (protos.every((p) => p === "https")) fwd = "https";
      else if (protos.every((p) => p === "http")) fwd = "http";
      else fwd = "invalid";
    }
  }
  if (xfp === "invalid" || fwd === "invalid") return "invalid";
  if (xfp && fwd && xfp !== fwd) return "invalid";
  return xfp ?? fwd ?? null;
}

export function hasForwardedHeaders(req: Request): boolean {
  return FORWARDED_HEADERS.some((name) => req.headers.has(name));
}

function parsePublicOrigin(value?: string): URL | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("FAIR_BI_PUBLIC_ORIGIN must be a single canonical HTTPS origin.");
  }
  if (parsed.protocol !== "https:" || parsed.origin !== trimmed) {
    throw new Error("FAIR_BI_PUBLIC_ORIGIN must be a single canonical HTTPS origin.");
  }
  return parsed;
}

export type Principal = { permission: RlsRole["permission"]; role: RlsRole | null };
export type AuthenticatedRequest = { principal: Principal; identity: string };

const operator: Principal = { permission: "admin", role: null };
const secretSchema = z.string().min(32).max(512).regex(/^[!-~]+$/);
const cookieName = "fair_bi_session";
const sessionLifetime = 8 * 60 * 60 * 1000;
export const digest = (token: string) => createHash("sha256").update(token).digest();

export function securityConfig(hostname: string) {
  const publicOriginUrl = parsePublicOrigin(process.env.FAIR_BI_PUBLIC_ORIGIN);
  const trustedProxies = parseTrustedProxies(process.env.FAIR_BI_TRUSTED_PROXIES);
  const configuredHeader = process.env.FAIR_BI_CLIENT_IP_HEADER?.trim().toLowerCase() || "x-forwarded-for";
  const clientIpHeader = clientIpHeaders.find((header) => header === configuredHeader);
  if (!clientIpHeader) {
    throw new Error("FAIR_BI_CLIENT_IP_HEADER must be X-Forwarded-For, Forwarded, or X-Real-IP.");
  }
  const requireSecrets = process.env.NODE_ENV === "production" || !isLoopback(hostname) ||
    trustedProxies.length > 0 || publicOriginUrl !== null;
  const secrets = {
    api: process.env.FAIR_BI_API_TOKEN,
    mcp: process.env.FAIR_BI_MCP_TOKEN,
    embed: process.env.FAIR_BI_EMBED_SECRET,
  };
  for (const [name, value] of Object.entries(secrets)) {
    if ((requireSecrets || value !== undefined) && !secretSchema.safeParse(value).success) {
      throw new Error(`A strong FAIR_BI_${name.toUpperCase()}_${name === "embed" ? "SECRET" : "TOKEN"} is required (at least 32 characters).`);
    }
  }
  if (new Set(Object.values(secrets).filter(Boolean)).size !== Object.values(secrets).filter(Boolean).length) {
    throw new Error("Fair BI authentication and signing secrets must be distinct.");
  }
  const configured = process.env.FAIR_BI_ROLE_TOKENS;
  const roleTokens = configured ? z.record(
    z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/), secretSchema
  ).parse(JSON.parse(configured)) : {};
  const tokens = [...Object.values(roleTokens), ...[secrets.api, secrets.mcp, secrets.embed].filter(Boolean)];
  if (tokens.length > 256 || new Set(tokens).size !== tokens.length) throw new Error("Invalid role token configuration.");

  return {
    secrets,
    roleTokens: Object.entries(roleTokens).map(([id, value]) => ({ id, hash: digest(value) })),
    apiHash: secrets.api ? digest(secrets.api) : null,
    mcpHash: secrets.mcp ? digest(secrets.mcp) : null,
    localApi: !requireSecrets && !secrets.api && !secrets.mcp && !configured,
    localMcp: !requireSecrets && !secrets.mcp && !secrets.api && !configured,
    origins: originList(process.env.FAIR_BI_ALLOWED_ORIGINS),
    frameOrigins: originList(process.env.FAIR_BI_EMBED_FRAME_ORIGINS),
    publicOrigin: publicOriginUrl?.origin,
    publicOriginUrl,
    trustedProxies,
    clientIpHeader,
  };
}

type Config = ReturnType<typeof securityConfig>;

export class AccessControl {
  private readonly sessions = new Map<string, { roleId: string | null; identity: string; expires: number }>();
  private readonly rate = {
    login: new Map<string, RateBucket>(),
    preauthApi: new Map<string, RateBucket>(),
    authenticated: new Map<string, RateBucket>(),
  };

  constructor(readonly config: Config, private security: SecurityEngine) {}

  private rateLimit(req: Request, address: string, kind: RateLimitKind, identity = ""): void {
    const { trustedProxies, clientIpHeader } = this.config;
    const client = resolveClientAddress(req, address, trustedProxies, clientIpHeader);
    const clientKey = `client:${identity}:${client}`;
    const ingressKey = `ingress:${normalizeAddress(address) ?? "unknown"}`;
    const policy = RATE_LIMIT_POLICY[kind];
    const buckets = this.rate[kind];
    const now = performance.now();
    // Fixed windows and a monotonic clock keep buckets in expiration order.
    for (const [key, bucket] of buckets) {
      if (bucket.expires > now) break;
      buckets.delete(key);
    }

    const clientBucket = buckets.get(clientKey);
    const ingressBucket = buckets.get(ingressKey);
    let retryAt = now;
    if (clientBucket && clientBucket.count >= policy.perClient) retryAt = clientBucket.expires;
    if (ingressBucket && ingressBucket.count >= policy.ingress) retryAt = Math.max(retryAt, ingressBucket.expires);

    const missing = Number(!clientBucket) + Number(!ingressBucket);
    const capacity = MAX_RATE_BUCKETS - buckets.size;
    if (missing > capacity) {
      // Preserve active counters when a new identity cannot fit.
      const oldest = buckets.values();
      if (missing - capacity === 2) oldest.next();
      retryAt = Math.max(retryAt, oldest.next().value!.expires);
    }
    if (retryAt > now) {
      throw new HttpError(429, "Too many requests.", { "Retry-After": String(Math.ceil((retryAt - now) / 1000)) });
    }

    const expires = now + policy.windowMs;
    if (clientBucket) clientBucket.count += 1;
    else buckets.set(clientKey, { count: 1, expires });
    if (ingressBucket) ingressBucket.count += 1;
    else buckets.set(ingressKey, { count: 1, expires });
  }

  rateLimitPreAuth(req: Request, address: string, login: boolean): void {
    this.rateLimit(req, address, login ? "login" : "preauthApi");
  }

  rateLimitAuthenticated(req: Request, address: string, identity: string): void {
    this.rateLimit(req, address, "authenticated", identity);
  }

  isTrustedProxy(address: string): boolean {
    return isTrustedProxyAddress(address, this.config.trustedProxies);
  }

  secure(req: Request, url: URL, address: string): boolean {
    if (url.protocol === "https:") return true;
    if (!this.isTrustedProxy(address)) return false;
    if (forwardedScheme(req) !== "https") return false;
    if (this.config.publicOriginUrl) {
      return this.config.publicOriginUrl.host === url.host;
    }
    return true;
  }

  publicOrigin(req: Request, url: URL, address: string): string {
    const secure = this.secure(req, url, address);
    if (this.config.publicOrigin && secure) return this.config.publicOrigin;
    if (secure && url.protocol === "http:") return `https://${url.host}`;
    return url.origin;
  }

  isLoopbackRequest(req: Request, url: URL, address: string): boolean {
    return isLoopbackAddress(address) &&
      isLoopback(url.hostname) &&
      !this.isTrustedProxy(address) &&
      !hasForwardedHeaders(req);
  }

  transportAllowed(req: Request, url: URL, address: string): boolean {
    return this.secure(req, url, address) || this.isLoopbackRequest(req, url, address);
  }

  requireTransport(req: Request, url: URL, address: string): void {
    if (!this.transportAllowed(req, url, address)) {
      throw new HttpError(426, "HTTPS is required for remote requests.");
    }
  }

  hasCredentials(req: Request): boolean {
    if (req.headers.has("authorization")) return true;
    const cookie = req.headers.get("cookie");
    if (!cookie) return false;
    return Boolean(new Bun.CookieMap(cookie).get(cookieName)) ||
      /(?:^|;)\s*fair_bi_session\s*=\s*[^;\s]/.test(cookie);
  }

  originAllowed(req: Request, url: URL, address: string) {
    const origin = req.headers.get("origin");
    if (!origin) return true;
    if (this.config.origins.has(origin)) return true;
    if (this.config.publicOriginUrl && origin === this.config.publicOriginUrl.origin) {
      return this.secure(req, url, address) && url.host === this.config.publicOriginUrl.host;
    }
    if (!this.config.publicOriginUrl && url.protocol === "https:" && origin === url.origin) {
      return true;
    }
    return origin === url.origin && this.isLoopbackRequest(req, url, address);
  }

  private async rolePrincipal(id: string | null): Promise<Principal | null> {
    if (id === null) return operator;
    const role = await this.security.getRole(id);
    return role ? { permission: role.permission, role } : null;
  }

  private async bearer(req: Request, mcp = false): Promise<AuthenticatedRequest | null> {
    const header = req.headers.get("authorization") ?? "";
    const match = /^Bearer ([!-~]{32,512})$/i.exec(header);
    if (!match) return null;
    const hash = digest(match[1]);
    const admin = mcp ? this.config.mcpHash : this.config.apiHash;
    if (admin && timingSafeEqual(admin, hash)) return { principal: operator, identity: hash.toString("hex") };
    const roleId = this.config.roleTokens.find((entry) => timingSafeEqual(entry.hash, hash))?.id;
    if (!roleId) return null;
    const principal = await this.rolePrincipal(roleId);
    return principal ? { principal, identity: hash.toString("hex") } : null;
  }

  private sessionKey(req: Request): string | null {
    const sessionId = new Bun.CookieMap(req.headers.get("cookie") ?? "").get(cookieName);
    return sessionId ? digest(sessionId).toString("hex") : null;
  }

  private async authenticateSession(sessionKey: string): Promise<AuthenticatedRequest | null> {
    const session = this.sessions.get(sessionKey);
    if (!session || session.expires <= Date.now()) return null;
    const principal = await this.rolePrincipal(session.roleId);
    return principal ? { principal, identity: session.identity } : null;
  }

  async authenticate(req: Request, url: URL, address: string, mcp = false): Promise<AuthenticatedRequest | null> {
    if (req.headers.has("authorization")) return this.bearer(req, mcp);
    if (!mcp) {
      const sessionKey = this.sessionKey(req);
      if (sessionKey) return this.authenticateSession(sessionKey);
    }
    const local = mcp ? this.config.localMcp : this.config.localApi;
    return local && this.isLoopbackRequest(req, url, address)
      ? { principal: operator, identity: "local" }
      : null;
  }

  async logout(req: Request, url: URL, address: string): Promise<Response> {
    const sessionKey = this.sessionKey(req);
    const authenticated = sessionKey ? await this.authenticateSession(sessionKey) : null;
    if (authenticated) this.rateLimitAuthenticated(req, address, authenticated.identity);
    else this.rateLimitPreAuth(req, address, false);
    if (sessionKey) this.sessions.delete(sessionKey);
    return new Response(null, { status: 204, headers: {
      "set-cookie": `${cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${this.secure(req, url, address) ? "; Secure" : ""}`,
    } });
  }

  async login(req: Request, url: URL, address: string): Promise<Response> {
    this.requireTransport(req, url, address);
    const authenticated = await this.bearer(req);
    if (!authenticated) throw new HttpError(401, "Authentication required.");
    const principal = authenticated.principal;
    const secure = this.secure(req, url, address);
    const now = Date.now();
    for (const [key, session] of this.sessions) if (session.expires <= now) this.sessions.delete(key);
    if (this.sessions.size >= 1024) throw new HttpError(429, "Session limit reached.");
    const sessionId = randomBytes(32).toString("base64url");
    this.sessions.set(digest(sessionId).toString("hex"), {
      roleId: principal.role?.id ?? null,
      identity: authenticated.identity,
      expires: now + sessionLifetime,
    });
    return Response.json({ permission: principal.permission }, { headers: {
      "set-cookie": `${cookieName}=${sessionId}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${sessionLifetime / 1000}${secure ? "; Secure" : ""}`,
    } });
  }
}

export function hasWorkspaceAdmin(principal: Principal | null) {
  return principal?.permission === "admin" && principal.role === null;
}

export function canUseApi(principal: Principal, pathname: string, method: string) {
  if (hasWorkspaceAdmin(principal)) return true;
  if (method === "POST" && ["/api/visuals/query", "/api/slicers/values", "/api/ai/ask"].includes(pathname)) return true;
  if (method === "GET" && ["/api/reports", "/api/measures"].includes(pathname)) return true;
  return principal.permission !== "viewer" &&
    (((method === "POST" || method === "GET") && pathname === "/api/bookmarks") ||
      (method === "DELETE" && /^\/api\/bookmarks\/[a-zA-Z0-9_-]+$/.test(pathname)));
}

export function secureResponse(res: Response, req: Request, url: URL, address: string, access: AccessControl): Response {
  const headers = new Headers(res.headers);
  const embed = /^\/embed\/[a-zA-Z0-9_-]+$/.test(url.pathname);
  const embedPath = /^\/+embed(?:\/|$)/i.test(url.pathname);
  const origin = req.headers.get("origin");
  const frameAncestors = embed && access.config.frameOrigins.size
    ? ["'self'", ...access.config.frameOrigins].join(" ") : "'none'";
  headers.set("Content-Security-Policy", [
    "default-src 'none'", "script-src 'self'", "connect-src 'self'", "font-src 'self'",
    "style-src 'self' 'unsafe-inline'", "img-src 'self' data:", "base-uri 'none'",
    "object-src 'none'", "form-action 'self'", `frame-ancestors ${frameAncestors}`,
  ].join("; "));
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  if (frameAncestors === "'none'") headers.set("X-Frame-Options", "DENY");
  if (access.secure(req, url, address)) headers.set("Strict-Transport-Security", "max-age=31536000");
  if (embedPath || url.pathname === "/mcp" || url.pathname === "/session" || url.pathname.startsWith("/api/") || res.status === 426) {
    headers.set("Cache-Control", "no-store");
    headers.append("Vary", "Origin");
    if (origin && res.status !== 426 && access.originAllowed(req, url, address)) {
      headers.set("Access-Control-Allow-Origin", origin);
      headers.set("Access-Control-Allow-Credentials", "true");
      headers.set("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
      headers.set("Access-Control-Allow-Headers", "content-type,authorization,mcp-session-id,mcp-protocol-version,accept");
    }
  }
  return new Response(res.body, { status: res.status, headers });
}
