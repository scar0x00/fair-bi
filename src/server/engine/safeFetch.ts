import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";
import { HttpError } from "../httpError";

export function originList(value = ""): Set<string> {
  return new Set(value.split(",").map((s) => s.trim()).filter(Boolean).map((origin) => {
    const url = new URL(origin);
    if (!["http:", "https:"].includes(url.protocol) || url.origin !== origin) {
      throw new Error("Expected comma-separated canonical HTTP(S) origins");
    }
    return url.origin;
  }));
}

const ALLOWED_OUTBOUND_PROTOCOLS = new Set(["http:", "https:", "s3:", "postgres:", "postgresql:", "mysql:"]);
const controlCharacters = /[\u0000-\u001f\u007f]/;

export function hasRedactedUrlPlaceholder(value: string): boolean {
  return value.replace(/%e2%80%a2/gi, "•").includes("•••");
}

export function redactOutboundUrl(
  value: string,
  options?: { allowSchemelessHost?: boolean }
): string | null {
  const trimmed = value.trim();
  if (!trimmed || controlCharacters.test(value)) return null;
  let candidate = trimmed;
  if (!trimmed.includes("://")) {
    if (!options?.allowSchemelessHost) return null;
    if (/[\s@?#\\]/.test(trimmed)) return null;
    candidate = `https://${trimmed}`;
  }
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (!ALLOWED_OUTBOUND_PROTOCOLS.has(url.protocol) || !url.hostname || url.hostname.includes("%")) {
    return null;
  }
  if (!trimmed.includes("://") &&
      !url.port &&
      url.hostname !== "localhost" &&
      !url.hostname.includes(".") &&
      !url.hostname.startsWith("[")) {
    return null;
  }
  return `${url.protocol}//${url.host}`;
}

export function outboundUrl(value: string): URL {
  if (controlCharacters.test(value) || hasRedactedUrlPlaceholder(value)) {
    throw new HttpError(400, "Invalid outbound URL.");
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HttpError(400, "Invalid outbound URL.");
  }
  if (url.username || url.password || url.hash || !["http:", "https:"].includes(url.protocol)) {
    throw new HttpError(400, "Invalid outbound URL.");
  }
  if (url.protocol === "http:" && !originList(process.env.FAIR_BI_OUTBOUND_PRIVATE_ORIGINS).has(url.origin)) {
    throw new HttpError(400, "Outbound requests require HTTPS or an operator-approved private origin.");
  }
  return url;
}

export function publicAddress(address: string): boolean {
  return ipaddr.process(address).range() === "unicast";
}

async function resolveAddresses(host: string, signal: AbortSignal) {
  const family = isIP(host);
  if (family) return [{ address: host, family }];
  return new Promise<{ address: string; family: number }[]>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    lookup(host, { all: true }).then(resolve, () => reject(new HttpError(502, "Outbound host could not be resolved."))).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export async function checkedAddress(host: string, allowPrivate: boolean, signal: AbortSignal, privateOnly = false) {
  const addresses = await resolveAddresses(host.replace(/^\[|\]$/g, ""), signal);
  const allowed = addresses.every(({ address }) => {
    const range = ipaddr.process(address).range();
    if (privateOnly) return ["loopback", "private", "uniqueLocal"].includes(range);
    return allowPrivate || publicAddress(address);
  });
  if (!addresses.length || !allowed) {
    throw new HttpError(400, "Outbound host resolves to a restricted address.");
  }
  return addresses[0];
}

export async function safeFetch(
  value: string,
  init: { method?: "GET" | "POST"; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {},
  maxBytes = 4 * 1024 * 1024
): Promise<Response> {
  const url = outboundUrl(value);
  const trustedPrivate = originList(process.env.FAIR_BI_OUTBOUND_PRIVATE_ORIGINS).has(url.origin);
  const timeout = AbortSignal.timeout(8_000);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const target = await checkedAddress(url.hostname, trustedPrivate, signal, url.protocol === "http:");

  return new Promise((resolve, reject) => {
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = request(url, {
      method: init.method ?? "GET",
      headers: init.headers,
      signal,
      agent: false,
      ...(url.protocol === "https:" ? { rejectUnauthorized: true } : {}),
      // Pin the checked address for the actual connection. TLS still verifies
      // the original hostname and the client never follows redirects.
      lookup: (_hostname, options, callback) => {
        if (options.all) callback(null, [target]);
        else callback(null, target.address, target.family);
      },
    }, (res) => {
      if (res.statusCode === undefined || (res.statusCode >= 300 && res.statusCode < 400)) {
        res.destroy();
        reject(new HttpError(400, "Outbound redirects are blocked."));
        return;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => {
        size += chunk.byteLength;
        if (size > maxBytes) {
          reject(new HttpError(413, "Outbound response exceeds the size limit."));
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on("error", () => reject(new HttpError(502, "Outbound request failed.")));
      res.on("end", () => {
        const body = res.statusCode === 204 || res.statusCode === 205 ? null : Buffer.concat(chunks);
        resolve(new Response(body, { status: res.statusCode, headers: { "content-type": String(res.headers["content-type"] ?? "") } }));
      });
    });
    req.on("error", () => reject(new HttpError(502, "Outbound request failed.")));
    req.end(init.body);
  });
}
