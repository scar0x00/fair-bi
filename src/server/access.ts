import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { RlsRole } from "@shared/types";
import { originList } from "./engine/safeFetch";
import type { SecurityEngine } from "./engine/security";
import { HttpError } from "./httpError";

export function isLoopback(host: string) {
  return ["localhost", "127.0.0.1", "::1", "[::1]", "::ffff:127.0.0.1"].includes(host.toLowerCase());
}

export type Principal = { permission: RlsRole["permission"]; role: RlsRole | null };

const operator: Principal = { permission: "admin", role: null };
const secretSchema = z.string().min(32).max(512).regex(/^[!-~]+$/);
const cookieName = "fair_bi_session";
const sessionLifetime = 8 * 60 * 60 * 1000;
export const digest = (token: string) => createHash("sha256").update(token).digest();

export function securityConfig(hostname: string) {
  const requireSecrets = process.env.NODE_ENV === "production" || !isLoopback(hostname);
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

  const publicOrigin = process.env.FAIR_BI_PUBLIC_ORIGIN;
  if (publicOrigin) originList(publicOrigin);
  return {
    secrets,
    roleTokens: Object.entries(roleTokens).map(([id, value]) => ({ id, hash: digest(value) })),
    apiHash: secrets.api ? digest(secrets.api) : null,
    mcpHash: secrets.mcp ? digest(secrets.mcp) : null,
    localApi: !requireSecrets && !secrets.api && !secrets.mcp && !configured,
    localMcp: !requireSecrets && !secrets.mcp && !secrets.api && !configured,
    origins: originList(process.env.FAIR_BI_ALLOWED_ORIGINS),
    frameOrigins: originList(process.env.FAIR_BI_EMBED_FRAME_ORIGINS),
    publicOrigin,
  };
}

type Config = ReturnType<typeof securityConfig>;

export class AccessControl {
  private readonly sessions = new Map<string, { roleId: string | null; expires: number }>();
  private readonly rate = new Map<string, { count: number; expires: number }>();

  constructor(readonly config: Config, private security: SecurityEngine) {}

  rateLimit(address: string, login: boolean) {
    const now = Date.now();
    const key = `${login ? "login" : "api"}:${address}`;
    const rate = this.rate.get(key);
    if (rate && rate.expires > now) {
      if (++rate.count > (login ? 10 : 360)) throw new HttpError(429, "Too many requests.");
      return;
    }
    if (this.rate.size >= 4096) {
      for (const [id, item] of this.rate) if (item.expires <= now) this.rate.delete(id);
      if (this.rate.size >= 4096) throw new HttpError(429, "Too many requests.");
    }
    this.rate.set(key, { count: 1, expires: now + (login ? 15 * 60_000 : 60_000) });
  }

  originAllowed(req: Request, url: URL) {
    const origin = req.headers.get("origin");
    if (!origin) return true;
    if (this.config.origins.has(origin)) return true;
    if (this.config.publicOrigin === origin) {
      return url.host === new URL(origin).host;
    }
    return origin === url.origin && isLoopback(url.hostname);
  }

  secure(req: Request, url: URL) {
    if (url.protocol === "https:") return true;
    const configured = this.config.publicOrigin && new URL(this.config.publicOrigin);
    return Boolean(configured && configured.protocol === "https:" && configured.host === url.host &&
      req.headers.get("x-forwarded-proto") === "https");
  }

  private async rolePrincipal(id: string | null): Promise<Principal | null> {
    if (id === null) return operator;
    const role = await this.security.getRole(id);
    return role ? { permission: role.permission, role } : null;
  }

  private async bearer(req: Request, mcp = false): Promise<Principal | null> {
    const header = req.headers.get("authorization") ?? "";
    const match = /^Bearer ([!-~]{32,512})$/i.exec(header);
    if (!match) return null;
    const hash = digest(match[1]);
    const admin = mcp ? this.config.mcpHash : this.config.apiHash;
    if (admin && timingSafeEqual(admin, hash)) return operator;
    const roleId = this.config.roleTokens.find((entry) => timingSafeEqual(entry.hash, hash))?.id;
    return roleId ? this.rolePrincipal(roleId) : null;
  }

  async authenticate(req: Request, url: URL, address: string, mcp = false): Promise<Principal | null> {
    if (req.headers.has("authorization")) return this.bearer(req, mcp);
    if (!mcp) {
      const sessionId = new Bun.CookieMap(req.headers.get("cookie") ?? "").get(cookieName);
      const session = sessionId && this.sessions.get(digest(sessionId).toString("hex"));
      if (session && session.expires > Date.now()) return this.rolePrincipal(session.roleId);
    }
    const local = mcp ? this.config.localMcp : this.config.localApi;
    return local && isLoopback(address) && isLoopback(url.hostname) && !req.headers.has("forwarded") &&
      !req.headers.has("x-forwarded-for") ? operator : null;
  }

  logout(req: Request, url: URL): Response {
    const cookie = new Bun.CookieMap(req.headers.get("cookie") ?? "").get(cookieName);
    if (cookie) this.sessions.delete(digest(cookie).toString("hex"));
    return new Response(null, { status: 204, headers: {
      "set-cookie": `${cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${this.secure(req, url) ? "; Secure" : ""}`,
    } });
  }

  async login(req: Request, url: URL): Promise<Response> {
    const principal = await this.bearer(req);
    if (!principal) throw new HttpError(401, "Authentication required.");
    const secure = this.secure(req, url);
    if (!secure && !isLoopback(url.hostname)) throw new HttpError(426, "Browser sign-in requires HTTPS.");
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

export function secureResponse(res: Response, req: Request, url: URL, access: AccessControl): Response {
  const headers = new Headers(res.headers);
  const embed = /^\/embed\/[a-zA-Z0-9_-]+$/.test(url.pathname);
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
  if (access.secure(req, url)) headers.set("Strict-Transport-Security", "max-age=31536000");
  if (embed || url.pathname === "/mcp" || url.pathname === "/session" || url.pathname.startsWith("/api/")) {
    headers.set("Cache-Control", "no-store");
    headers.append("Vary", "Origin");
    if (origin && access.originAllowed(req, url)) {
      headers.set("Access-Control-Allow-Origin", origin);
      headers.set("Access-Control-Allow-Credentials", "true");
      headers.set("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
      headers.set("Access-Control-Allow-Headers", "content-type,authorization,mcp-session-id,mcp-protocol-version,accept");
    }
  }
  return new Response(res.body, { status: res.status, headers });
}
