import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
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

export const MAX_RATE_BUCKETS = 4096;

export const RATE_LIMIT_POLICY = {
  login: { perClient: 10, perClientWindowMs: 15 * 60_000, ingress: 100, ingressWindowMs: 15 * 60_000 },
  preauthApi: { perClient: 360, perClientWindowMs: 60_000, ingress: 3600, ingressWindowMs: 60_000 },
  authenticated: { perClient: 360, perClientWindowMs: 60_000, ingress: 3600, ingressWindowMs: 60_000 },
} as const;

function parseNormalizedAddress(value: string): ParsedAddress | null {
  const raw = value.trim().replace(/^\[|\]$/g, "");
  if (!raw || raw.includes("%") || !ipaddr.isValid(raw)) return null;
  try {
    return ipaddr.process(raw);
  } catch {
    return null;
  }
}

export function isLoopbackAddress(address: string): boolean {
  const parsed = parseNormalizedAddress(address);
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

function normalizedPeerAddress(address: string): string {
  return normalizeAddress(address) ?? (address.trim().toLowerCase() || "unknown");
}

function isTrustedProxyAddress(address: string, trustedProxies: TrustedProxyRange[]): boolean {
  if (!trustedProxies.length) return false;
  const parsed = parseNormalizedAddress(address);
  if (!parsed) return false;
  return trustedProxies.some(
    ([net, prefix]) => parsed.kind() === net.kind() && parsed.match([net, prefix])
  );
}

type ForwardedClientResult =
  | { status: "ok"; address: string }
  | { status: "none" }
  | { status: "invalid" };

function parseForwardedNode(value: string): string | null {
  let candidate = value.trim();
  if (candidate.length >= 2 && candidate.startsWith('"') && candidate.endsWith('"')) {
    candidate = candidate.slice(1, -1).trim();
  }
  if (!candidate) return null;
  if (candidate.startsWith("[")) {
    const close = candidate.indexOf("]");
    if (close < 0) return null;
    const host = candidate.slice(1, close);
    const rest = candidate.slice(close + 1);
    if (rest) {
      const portMatch = /^:(\d{1,5})$/.exec(rest);
      if (!portMatch || Number(portMatch[1]) > 65_535) return null;
    }
    return normalizeAddress(host);
  }
  const colonCount = (candidate.match(/:/g) ?? []).length;
  if (colonCount === 1) {
    const separator = candidate.lastIndexOf(":");
    const host = candidate.slice(0, separator);
    const port = candidate.slice(separator + 1);
    if (/^\d{1,5}$/.test(port) && Number(port) <= 65_535 && ipaddr.isValid(host)) {
      return normalizeAddress(host);
    }
  }
  return normalizeAddress(candidate);
}

function resolveForwardedForList(value: string, trustedProxies: TrustedProxyRange[]): ForwardedClientResult {
  const entries = value.split(",");
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index].trim();
    if (!entry) return { status: "invalid" };
    const address = parseForwardedNode(entry);
    if (!address) return { status: "invalid" };
    if (isTrustedProxyAddress(address, trustedProxies)) continue;
    return { status: "ok", address };
  }
  return { status: "none" };
}

function resolveForwardedHeader(value: string, trustedProxies: TrustedProxyRange[]): ForwardedClientResult {
  const elements = splitUnquoted(value, ",");
  if (!elements || elements.length === 0) return { status: "invalid" };
  const forValues: (string | null)[] = [];
  for (const element of elements) {
    const trimmed = element.trim();
    if (!trimmed) return { status: "invalid" };
    const params = splitUnquoted(trimmed, ";");
    if (!params) return { status: "invalid" };
    let forValue: string | null = null;
    for (const param of params) {
      const part = param.trim();
      if (!part) continue;
      const eq = part.indexOf("=");
      if (eq <= 0) return { status: "invalid" };
      const key = part.slice(0, eq).trim().toLowerCase();
      if (key !== "for") continue;
      if (forValue !== null) return { status: "invalid" };
      let parsedValue = part.slice(eq + 1).trim();
      if (parsedValue.startsWith('"')) {
        if (parsedValue.length < 2 || !parsedValue.endsWith('"')) return { status: "invalid" };
        parsedValue = parsedValue.slice(1, -1);
      }
      forValue = parsedValue;
    }
    forValues.push(forValue);
  }
  if (forValues.every((item) => item === null)) return { status: "none" };
  for (let index = forValues.length - 1; index >= 0; index -= 1) {
    const forValue = forValues[index];
    if (forValue === null) continue;
    const address = parseForwardedNode(forValue);
    if (!address) return { status: "invalid" };
    if (isTrustedProxyAddress(address, trustedProxies)) continue;
    return { status: "ok", address };
  }
  return { status: "none" };
}

function resolveRealIpHeader(value: string, trustedProxies: TrustedProxyRange[]): ForwardedClientResult {
  const address = parseForwardedNode(value);
  if (!address) return { status: "invalid" };
  if (isTrustedProxyAddress(address, trustedProxies)) return { status: "none" };
  return { status: "ok", address };
}

export function resolveClientAddress(
  req: Request,
  peerAddress: string,
  trustedProxies: TrustedProxyRange[]
): string {
  const peer = normalizeAddress(peerAddress);
  const peerFallback = peer ?? normalizedPeerAddress(peerAddress);
  if (!peer || !isTrustedProxyAddress(peer, trustedProxies)) return peerFallback;

  const results: ForwardedClientResult[] = [];
  const forwardedFor = req.headers.get("x-forwarded-for");
  if (forwardedFor !== null) results.push(resolveForwardedForList(forwardedFor, trustedProxies));
  const forwarded = req.headers.get("forwarded");
  if (forwarded !== null) results.push(resolveForwardedHeader(forwarded, trustedProxies));
  const realIp = req.headers.get("x-real-ip");
  if (realIp !== null) results.push(resolveRealIpHeader(realIp, trustedProxies));

  if (results.length === 0) return peerFallback;
  if (results.some((result) => result.status === "invalid")) return peerFallback;
  const candidates = new Set(
    results.flatMap((result) => result.status === "ok" ? [result.address] : [])
  );
  if (candidates.size !== 1) return peerFallback;
  return [...candidates][0];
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
  };
}

type Config = ReturnType<typeof securityConfig>;

export class AccessControl {
  private readonly sessions = new Map<string, { roleId: string | null; expires: number }>();
  private readonly rate = new Map<string, { count: number; expires: number }>();

  constructor(readonly config: Config, private security: SecurityEngine) {}

  get rateLimitBucketCount(): number {
    return this.rate.size;
  }

  private activeRateBucket(key: string, now: number): { count: number; expires: number } | null {
    const bucket = this.rate.get(key);
    if (!bucket) return null;
    if (bucket.expires <= now) {
      this.rate.delete(key);
      return null;
    }
    return bucket;
  }

  private incrementRateBucket(key: string, windowMs: number, now: number): void {
    const existing = this.activeRateBucket(key, now);
    if (existing) {
      existing.count += 1;
      this.rate.delete(key);
      this.rate.set(key, existing);
      return;
    }
    if (this.rate.size >= MAX_RATE_BUCKETS) {
      for (const [id, item] of this.rate) if (item.expires <= now) this.rate.delete(id);
      while (this.rate.size >= MAX_RATE_BUCKETS) {
        const oldest = this.rate.keys().next();
        if (oldest.done) break;
        this.rate.delete(oldest.value);
      }
    }
    this.rate.set(key, { count: 1, expires: now + windowMs });
  }

  private consumeRateBuckets(buckets: { key: string; limit: number; windowMs: number }[]): void {
    const now = Date.now();
    for (const bucket of buckets) {
      if ((this.activeRateBucket(bucket.key, now)?.count ?? 0) >= bucket.limit) {
        throw new HttpError(429, "Too many requests.");
      }
    }
    for (const bucket of buckets) {
      this.incrementRateBucket(bucket.key, bucket.windowMs, now);
    }
  }

  rateLimit(address: string, login: boolean): void {
    this.rateLimitPreAuth(new Request("http://localhost"), address, login);
  }

  rateLimitPreAuth(req: Request, address: string, login: boolean): void {
    const client = resolveClientAddress(req, address, this.config.trustedProxies);
    const ingress = normalizedPeerAddress(address);
    const policy = login ? RATE_LIMIT_POLICY.login : RATE_LIMIT_POLICY.preauthApi;
    const prefix = login ? "preauth:login" : "preauth:api";
    this.consumeRateBuckets([
      { key: `${prefix}:client:${client}`, limit: policy.perClient, windowMs: policy.perClientWindowMs },
      { key: `${prefix}:ingress:${ingress}`, limit: policy.ingress, windowMs: policy.ingressWindowMs },
    ]);
  }

  rateLimitAuthenticated(req: Request, address: string, identity: string): void {
    const client = resolveClientAddress(req, address, this.config.trustedProxies);
    const ingress = normalizedPeerAddress(address);
    const policy = RATE_LIMIT_POLICY.authenticated;
    this.consumeRateBuckets([
      { key: `auth:client:${identity}:${client}`, limit: policy.perClient, windowMs: policy.perClientWindowMs },
      { key: `auth:ingress:${ingress}`, limit: policy.ingress, windowMs: policy.ingressWindowMs },
    ]);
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
    const identity = `token:${hash.toString("hex")}`;
    const admin = mcp ? this.config.mcpHash : this.config.apiHash;
    if (admin && timingSafeEqual(admin, hash)) return { principal: operator, identity };
    const roleId = this.config.roleTokens.find((entry) => timingSafeEqual(entry.hash, hash))?.id;
    if (!roleId) return null;
    const principal = await this.rolePrincipal(roleId);
    return principal ? { principal, identity } : null;
  }

  async authenticateDetailed(req: Request, url: URL, address: string, mcp = false): Promise<AuthenticatedRequest | null> {
    if (req.headers.has("authorization")) return this.bearer(req, mcp);
    if (!mcp) {
      const sessionId = new Bun.CookieMap(req.headers.get("cookie") ?? "").get(cookieName);
      if (sessionId) {
        const sessionKey = digest(sessionId).toString("hex");
        const session = this.sessions.get(sessionKey);
        if (session && session.expires > Date.now()) {
          const principal = await this.rolePrincipal(session.roleId);
          if (principal) return { principal, identity: `session:${sessionKey}` };
        }
      }
    }
    const local = mcp ? this.config.localMcp : this.config.localApi;
    return local && this.isLoopbackRequest(req, url, address)
      ? { principal: operator, identity: "local" }
      : null;
  }

  async authenticate(req: Request, url: URL, address: string, mcp = false): Promise<Principal | null> {
    return (await this.authenticateDetailed(req, url, address, mcp))?.principal ?? null;
  }

  logout(req: Request, url: URL, address: string): Response {
    const cookie = new Bun.CookieMap(req.headers.get("cookie") ?? "").get(cookieName);
    if (cookie) this.sessions.delete(digest(cookie).toString("hex"));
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
    this.sessions.set(digest(sessionId).toString("hex"), { roleId: principal.role?.id ?? null, expires: now + sessionLifetime });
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
