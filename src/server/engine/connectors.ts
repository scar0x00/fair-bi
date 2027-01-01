import { randomUUID } from "node:crypto";
import { z } from "zod";
import { FairBIDatabase, sanitizeIdentifier } from "../db/duckdb";
import { HttpError } from "../httpError";
import { importRows, parseInput } from "../schemas";
import { safeFetch, outboundUrl, redactOutboundUrl } from "./safeFetch";
import { SecretStorage } from "./secretStorage";
import { readRemoteDatabase, readS3Parquet } from "./connectorSources";
import type { ConnectorType, DataConnector } from "@shared/types";

const location = z.string().trim().min(1).max(2048);
const credential = z.string().min(1).max(4096);
const configSchemas = {
  http_json: z.object({ url: location, jsonPath: z.string().max(512).optional(), authHeader: credential.optional() }).strict(),
  http_csv: z.object({ url: location }).strict(),
  parquet_url: z.object({ url: location }).strict(),
  s3_parquet: z.object({
    s3Uri: location, region: z.string().regex(/^[a-z0-9-]{1,64}$/).optional(), endpoint: location.optional(),
    accessKeyId: credential.optional(), secretAccessKey: credential.optional(), sessionToken: credential.optional(),
  }).strict(),
  postgres: z.object({ connectionString: location, query: z.string().trim().min(1).max(16_384) }).strict(),
  mysql: z.object({ connectionString: location, query: z.string().trim().min(1).max(16_384) }).strict(),
};

const opaque = /secret|token|password|key|auth|connection/i;
const urlFields = new Set(["url", "endpoint", "s3Uri"]);
const SEEDED_DEMO_CONNECTOR_ID = "con_sample_fx";
const SEEDED_DEMO_CONNECTOR_URL = "https://open.er-api.com/v6/latest/USD";

function hasLegacySecrets(config: Record<string, unknown>) {
  return Object.entries(config).some(([key, value]) => {
    if (opaque.test(key)) return Boolean(value);
    if (!urlFields.has(key) || typeof value !== "string") return false;
    let url: URL;
    try {
      url = new URL(value.includes("://") || key !== "endpoint" ? value : `https://${value}`);
    } catch {
      return true;
    }
    return Boolean(url.username || url.password || url.search || url.hash);
  });
}

function hasSecrets(config: Record<string, unknown>) {
  return Object.entries(config).some(([key, value]) => {
    if (opaque.test(key)) return Boolean(value);
    if (urlFields.has(key)) return typeof value === "string" && value.trim().length > 0;
    return false;
  });
}

function isSeededDemoConnector(row: ConnectorRow, config: Record<string, unknown>) {
  return row.id === SEEDED_DEMO_CONNECTOR_ID &&
    row.type === "http_json" &&
    config.url === SEEDED_DEMO_CONNECTOR_URL &&
    !config.authHeader &&
    !hasLegacySecrets(config);
}

export function extractJsonPath(data: unknown, dotPath?: string): unknown {
  let current = data;
  for (const part of (dotPath ?? "").split(".").filter(Boolean)) {
    if (["__proto__", "constructor", "prototype"].includes(part) ||
        !current || typeof current !== "object" || !Object.hasOwn(current, part)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function publicConfig(config: Record<string, unknown>) {
  const safe: Record<string, unknown> = { hasSecret: hasSecrets(config) || hasLegacySecrets(config) };
  for (const key of ["url", "jsonPath", "s3Uri", "region", "endpoint", "connectionString"]) {
    const value = config[key];
    if (typeof value !== "string") continue;
    if (urlFields.has(key)) {
      const redacted = redactOutboundUrl(value, { allowSchemelessHost: key === "endpoint" });
      if (redacted) safe[key] = redacted;
    } else if (key === "connectionString") {
      const redacted = redactOutboundUrl(value);
      if (redacted) safe.connectionOrigin = redacted;
    } else {
      safe[key] = value;
    }
  }
  return safe;
}

type ConnectorRow = {
  id: string;
  name: string;
  type: ConnectorType;
  target_table: string;
  config_json: string;
  last_sync_at: string | null;
  last_row_count: number | null;
  last_status: DataConnector["lastStatus"];
  created_at: string;
};

export class ConnectorEngine {
  private readonly secrets = new SecretStorage();
  private readonly running = new Set<string>();

  constructor(private db: FairBIDatabase) {}

  private readConfig(row: ConnectorRow) {
    const text = this.secrets.encrypted(row.config_json)
      ? this.secrets.open(row.config_json, `connector:${row.id}`) : row.config_json;
    return JSON.parse(text) as Record<string, unknown>;
  }

  private format(row: ConnectorRow, config: Record<string, unknown>): DataConnector {
    return {
      id: row.id, name: row.name, type: row.type, targetTable: row.target_table, config: publicConfig(config),
      lastSyncAt: row.last_sync_at, lastRowCount: row.last_row_count == null ? null : Number(row.last_row_count),
      lastStatus: row.last_status, lastError: row.last_status === "error" ? "Connector sync failed." : null,
      createdAt: row.created_at,
    };
  }

  async migrateSecrets(): Promise<boolean> {
    const rows = await this.db.metadataQuery<ConnectorRow & { last_error: string | null }>("SELECT * FROM _bi_connectors");
    let migrated = false;
    for (const row of rows) {
      const needsErrorScrub = row.last_error !== null && row.last_error !== "Connector sync failed.";
      const sanitizedError = row.last_status === "error" ? "Connector sync failed." : null;
      if (this.secrets.encrypted(row.config_json)) {
        if (needsErrorScrub) {
          await this.db.metadataExec("UPDATE _bi_connectors SET last_error = ? WHERE id = ?", [sanitizedError, row.id]);
          migrated = true;
        }
        continue;
      }
      let config: Record<string, unknown>;
      try {
        config = JSON.parse(row.config_json) as Record<string, unknown>;
      } catch {
        await this.db.metadataExec("UPDATE _bi_connectors SET config_json = ?, last_error = ? WHERE id = ?",
          [this.secrets.seal(row.config_json, `connector:${row.id}`), sanitizedError, row.id]);
        migrated = true;
        continue;
      }
      if (!this.secrets.isConfigured && isSeededDemoConnector(row, config)) {
        if (needsErrorScrub) {
          await this.db.metadataExec("UPDATE _bi_connectors SET last_error = ? WHERE id = ?", [sanitizedError, row.id]);
          migrated = true;
        }
        continue;
      }
      if (hasSecrets(config) || hasLegacySecrets(config)) {
        await this.db.metadataExec("UPDATE _bi_connectors SET config_json = ?, last_error = ? WHERE id = ?",
          [this.secrets.seal(row.config_json, `connector:${row.id}`), sanitizedError, row.id]);
        migrated = true;
      } else if (needsErrorScrub) {
        await this.db.metadataExec("UPDATE _bi_connectors SET last_error = ? WHERE id = ?", [sanitizedError, row.id]);
        migrated = true;
      }
    }
    return migrated;
  }

  async listConnectors(): Promise<DataConnector[]> {
    const rows = await this.db.metadataQuery<ConnectorRow>("SELECT * FROM _bi_connectors ORDER BY created_at DESC");
    return rows.map((row) => this.format(row, this.readConfig(row)));
  }

  async createConnector(input: { name: string; type: ConnectorType; targetTable: string; config: Record<string, unknown> }) {
    const config = parseInput(configSchemas[input.type] as z.ZodType<Record<string, unknown>>, input.config);
    if (typeof config.url === "string") outboundUrl(config.url);
    if (typeof config.endpoint === "string") outboundUrl(config.endpoint.includes("://") ? config.endpoint : `https://${config.endpoint}`);
    if (typeof config.s3Uri === "string" && config.s3Uri.includes("•••")) throw new HttpError(400, "Invalid outbound URL.");
    if (typeof config.connectionString === "string" && config.connectionString.includes("•••")) throw new HttpError(400, "Invalid connection string.");
    const id = `con_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const target = sanitizeIdentifier(input.targetTable);
    const json = JSON.stringify(config);
    const storedConfig = this.secrets.seal(json, `connector:${id}`);
    await this.db.metadataExec(
      "INSERT INTO _bi_connectors (id, name, type, target_table, config_json, last_status, created_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)",
      [id, input.name, input.type, target, storedConfig, now]
    );
    return this.format({
      id, name: input.name, type: input.type, target_table: target, config_json: "",
      last_sync_at: null, last_row_count: null, last_status: "idle", created_at: now,
    }, config);
  }

  async deleteConnector(id: string): Promise<void> {
    if (this.running.has(id)) throw new HttpError(409, "Connector sync is in progress.");
    await this.db.metadataExec("DELETE FROM _bi_connectors WHERE id = ?", [id]);
  }

  async syncConnector(id: string) {
    if (this.running.size >= 2 || this.running.has(id)) throw new HttpError(429, "Connector sync limit reached.");
    this.running.add(id);
    try {
      const row = await this.db.metadataOne<ConnectorRow>("SELECT * FROM _bi_connectors WHERE id = ?", [id]);
      if (!row) throw new HttpError(404, "Connector not found.");
      const config = this.readConfig(row);
      const start = performance.now();
      const now = new Date().toISOString();
      try {
        const { rowCount, columns } = await this.importSource(row, config);
        await this.db.metadataExec("UPDATE _bi_connectors SET last_sync_at = ?, last_row_count = ?, last_status = 'success', last_error = NULL WHERE id = ?", [now, rowCount, id]);
        return {
          connector: this.format({ ...row, last_sync_at: now, last_row_count: rowCount, last_status: "success" }, config),
          rowCount, columns, durationMs: Math.round((performance.now() - start) * 10) / 10,
        };
      } catch (err) {
        await this.db.metadataExec("UPDATE _bi_connectors SET last_sync_at = ?, last_status = 'error', last_error = 'Connector sync failed.' WHERE id = ?", [now, id]);
        if (err instanceof HttpError) throw err;
        throw new HttpError(502, "Connector sync failed.");
      }
    } finally {
      this.running.delete(id);
    }
  }

  private async importSource(row: ConnectorRow, raw: Record<string, unknown>) {
    const meta = { displayName: row.name, sourceType: "upload" as const };
    const table = row.target_table;
    if (row.type === "postgres" || row.type === "mysql") {
      const config = parseInput(configSchemas[row.type], raw);
      return this.db.persistRowsToTable(table, await readRemoteDatabase(row.type, config.connectionString, config.query, this.db), meta);
    }
    if (row.type === "s3_parquet") {
      const config = parseInput(configSchemas.s3_parquet, raw);
      return this.db.persistParquetToTable(table, await readS3Parquet(config), meta);
    }
    if (row.type === "http_json") {
      const config = parseInput(configSchemas.http_json, raw);
      const headers: Record<string, string> = config.authHeader ? { authorization: config.authHeader } : {};
      const response = await safeFetch(config.url, { headers });
      if (!response.ok) throw new Error("Connector received an HTTP error.");
      const value = extractJsonPath(await response.json(), config.jsonPath);
      const rows = Array.isArray(value) ? value : value && typeof value === "object" ? [value] : [];
      return this.db.persistRowsToTable(table, importRows(rows), meta);
    }
    const config = parseInput(configSchemas[row.type], raw);
    const response = await safeFetch(config.url, {}, 16 * 1024 * 1024);
    if (!response.ok) throw new Error("Connector received an HTTP error.");
    if (row.type === "http_csv") return this.db.persistCsvToTable(table, await response.text(), meta);
    return this.db.persistParquetToTable(table, [new Uint8Array(await response.arrayBuffer())], meta);
  }
}
