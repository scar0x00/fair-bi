import { SQL } from "bun";
import { checkServerIdentity } from "node:tls";
import { sign } from "aws4";
import { XMLParser } from "fast-xml-parser";
import { z } from "zod";
import { MAX_DATA_ROWS, normalizeJsonValue, type FairBIDatabase } from "../db/duckdb";
import { HttpError } from "../httpError";
import { checkedAddress, outboundUrl, safeFetch } from "./safeFetch";
import { parseInput } from "../schemas";

const xmlList = z.object({ ListBucketResult: z.object({
  IsTruncated: z.enum(["true", "false"]),
  Contents: z.array(z.object({ Key: z.string().max(2048) })).max(8).default([]),
}) });

const maxParquetBytes = 16 * 1024 * 1024;

type S3Options = {
  s3Uri: string;
  region?: string;
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
};

export async function readS3Parquet(config: S3Options): Promise<Uint8Array[]> {
  let uri: URL;
  try { uri = new URL(config.s3Uri); } catch { throw new HttpError(400, "Invalid S3 object URL."); }
  if (uri.protocol !== "s3:" || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(uri.hostname) ||
      uri.username || uri.password || uri.port || uri.search || uri.hash) {
    throw new HttpError(400, "Invalid S3 object URL.");
  }
  if (Boolean(config.accessKeyId) !== Boolean(config.secretAccessKey)) {
    throw new HttpError(400, "S3 access key and secret must be configured together.");
  }
  const region = config.region || "us-east-1";
  const custom = config.endpoint
    ? outboundUrl(config.endpoint.includes("://") ? config.endpoint : `https://${config.endpoint}`)
    : null;
  if (custom && (custom.pathname !== "/" || custom.search)) throw new HttpError(400, "Invalid S3 endpoint.");
  const base = custom ? new URL(`/${uri.hostname}/`, custom) : new URL(`https://${uri.hostname}.s3.${region}.amazonaws.com/`);
  const signal = AbortSignal.timeout(25_000);

  async function fetchObject(url: URL, maxBytes: number) {
    const headers: Record<string, string> = {};
    if (config.accessKeyId && config.secretAccessKey) {
      const result = sign({
        host: url.host, path: url.pathname + url.search, service: "s3", region, method: "GET",
      }, { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey, sessionToken: config.sessionToken });
      for (const [key, value] of Object.entries(result.headers ?? {})) {
        if (typeof value === "string") headers[key] = value;
      }
    }
    const res = await safeFetch(url.href, { headers, signal }, maxBytes);
    if (!res.ok) throw new Error("S3 request failed.");
    return res;
  }

  let key: string;
  try { key = decodeURIComponent(uri.pathname.slice(1)); } catch { throw new HttpError(400, "Invalid S3 object key."); }
  if (!key) throw new HttpError(400, "The S3 URL needs an object key.");
  let keys = [key];
  if (key.endsWith("*.parquet")) {
    const prefix = key.slice(0, -9);
    if (prefix.includes("*")) throw new HttpError(400, "Use an S3 prefix ending in *.parquet.");
    const list = new URL(base);
    list.searchParams.set("list-type", "2");
    list.searchParams.set("prefix", prefix);
    list.searchParams.set("max-keys", "9");
    const reply = await fetchObject(list, 128 * 1024);
    const parser = new XMLParser({ processEntities: false, parseTagValue: false, isArray: (name) => name === "Contents" });
    const result = parseInput(xmlList, parser.parse(await reply.text())).ListBucketResult;
    if (result.IsTruncated === "true") throw new HttpError(413, "S3 prefix matches too many objects.");
    keys = result.Contents.map((item) => item.Key).filter((item) => item.startsWith(prefix) && item.endsWith(".parquet"));
  }
  if (!keys.length || keys.some((item) => item.split("/").some((part) => part === "." || part === ".."))) {
    throw new HttpError(400, "No eligible S3 objects.");
  }
  const files: Uint8Array[] = [];
  let remaining = maxParquetBytes;
  for (const item of keys) {
    const object = new URL(base);
    object.pathname += item.split("/").map(encodeURIComponent).join("/");
    const response = await fetchObject(object, remaining);
    const content = new Uint8Array(await response.arrayBuffer());
    files.push(content);
    remaining -= content.byteLength;
  }
  return files;
}

export async function readRemoteDatabase(
  type: "postgres" | "mysql", connectionString: string, source: string, db: FairBIDatabase
): Promise<Record<string, unknown>[]> {
  let url: URL;
  try { url = new URL(connectionString); } catch { throw new HttpError(400, "Use a PostgreSQL or MySQL connection URI."); }
  const protocol = type === "postgres" ? ["postgres:", "postgresql:"] : ["mysql:"];
  if (!protocol.includes(url.protocol) || !url.hostname || !url.username || !url.pathname.slice(1) ||
      url.hash || [...url.searchParams].some(([key, value]) => key !== "sslmode" || value !== "verify-full")) {
    throw new HttpError(400, "Database connectors require an explicit database and verified TLS.");
  }
  const query = source.trim().replace(/;$/, "");
  if (!/^(SELECT|WITH)\b/i.test(query) || query.includes(";")) {
    throw new HttpError(400, "The connector needs one read-only SELECT query.");
  }
  await db.validateConnectorSql(query);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = Number(url.port || (type === "postgres" ? 5432 : 3306));
  const privateHosts = (process.env.FAIR_BI_DB_CONNECTOR_HOSTS ?? "").split(",").map((item) => item.trim());
  const target = await checkedAddress(host, privateHosts.includes(`${url.hostname}:${port}`), AbortSignal.timeout(5000));
  const sql = new SQL({
    adapter: type, hostname: target.address, port,
    username: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)),
    tls: { serverName: host, rejectUnauthorized: true, checkServerIdentity: (_name, cert) => checkServerIdentity(host, cert) },
    max: 1, connectionTimeout: 5,
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void sql.close({ timeout: 0 }).catch(() => {});
  }, 8000);
  try {
    const conn = await sql.reserve();
    await conn.unsafe(type === "postgres" ? "BEGIN READ ONLY" : "START TRANSACTION READ ONLY");
    if (type === "postgres") await conn.unsafe("SET LOCAL statement_timeout = 8000");
    const rows = await conn.unsafe<Record<string, unknown>[]>(
      `SELECT * FROM (\n${query}\n) AS fair_bi_source LIMIT ${MAX_DATA_ROWS + 1}`
    );
    return rows.map((row) => normalizeJsonValue(row) as Record<string, unknown>);
  } catch (error) {
    if (timedOut) throw new HttpError(408, "The database connector timed out.");
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, "Database connector failed.");
  } finally {
    clearTimeout(timer);
    await sql.close({ timeout: 0 });
  }
}
