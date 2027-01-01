import crypto from "node:crypto";
import { FairBIDatabase, escapeSqlLiteral, quoteIdent, sanitizeIdentifier } from "../db/duckdb";
import type { ConnectorType, DataConnector, TableColumn } from "@shared/types";

function extractJsonPath(data: unknown, dotPath?: string): unknown {
  if (!dotPath || !dotPath.trim()) return data;
  let cur: unknown = data;
  for (const seg of dotPath.trim().split(".")) {
    if (cur && typeof cur === "object" && seg in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[seg];
    } else {
      return undefined;
    }
  }
  return cur;
}

export class ConnectorEngine {
  constructor(private db: FairBIDatabase) {}

  async listConnectors(): Promise<DataConnector[]> {
    const rows = await this.db.query<{
      id: string;
      name: string;
      type: ConnectorType;
      target_table: string;
      config_json: string;
      last_sync_at: string | null;
      last_row_count: number | null;
      last_status: "idle" | "success" | "error";
      last_error: string | null;
      created_at: string;
    }>(`SELECT * FROM _bi_connectors ORDER BY created_at DESC`);

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      type: r.type,
      targetTable: r.target_table,
      config: JSON.parse(r.config_json || "{}"),
      lastSyncAt: r.last_sync_at,
      lastRowCount: r.last_row_count != null ? Number(r.last_row_count) : null,
      lastStatus: r.last_status ?? "idle",
      lastError: r.last_error,
      createdAt: r.created_at,
    }));
  }

  async createConnector(input: {
    name: string;
    type: ConnectorType;
    targetTable: string;
    config: Record<string, unknown>;
  }): Promise<DataConnector> {
    const id = `con_${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const safeTarget = sanitizeIdentifier(input.targetTable || input.name);

    await this.db.exec(`
      INSERT INTO _bi_connectors (id, name, type, target_table, config_json, last_status, created_at)
      VALUES (
        ${escapeSqlLiteral(id)},
        ${escapeSqlLiteral(input.name.trim())},
        ${escapeSqlLiteral(input.type)},
        ${escapeSqlLiteral(safeTarget)},
        ${escapeSqlLiteral(JSON.stringify(input.config ?? {}))},
        'idle',
        ${escapeSqlLiteral(now)}
      )
    `);

    return {
      id,
      name: input.name.trim(),
      type: input.type,
      targetTable: safeTarget,
      config: input.config ?? {},
      lastSyncAt: null,
      lastRowCount: null,
      lastStatus: "idle",
      lastError: null,
      createdAt: now,
    };
  }

  async deleteConnector(id: string): Promise<void> {
    await this.db.exec(`DELETE FROM _bi_connectors WHERE id = ${escapeSqlLiteral(id)}`);
  }

  async syncConnector(id: string): Promise<{
    connector: DataConnector;
    rowCount: number;
    columns: TableColumn[];
    durationMs: number;
  }> {
    const all = await this.listConnectors();
    const conn = all.find((c) => c.id === id);
    if (!conn) throw new Error(`Connector not found: ${id}`);

    const start = performance.now();
    const now = new Date().toISOString();
    const safeTable = sanitizeIdentifier(conn.targetTable);
    const qTable = quoteIdent(safeTable);

    try {
      let rowCount = 0;
      let columns: TableColumn[] = [];

      if (conn.type === "http_json") {
        const url = String(conn.config.url ?? "").trim();
        if (!url) throw new Error("HTTP JSON connector requires a url");
        const headers: Record<string, string> = {};
        if (conn.config.authHeader) headers.authorization = String(conn.config.authHeader);
        const res = await fetch(url, { headers });
        if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
        const json = await res.json();
        const extracted = extractJsonPath(json, conn.config.jsonPath ? String(conn.config.jsonPath) : undefined);
        const rows = Array.isArray(extracted)
          ? (extracted as Record<string, unknown>[])
          : extracted && typeof extracted === "object"
            ? [extracted as Record<string, unknown>]
            : [];
        const persisted = await this.db.persistRowsToTable(safeTable, rows, {
          displayName: conn.name,
          sourceType: "upload",
        });
        rowCount = persisted.rowCount;
        columns = persisted.columns;
      } else if (conn.type === "http_csv") {
        const url = String(conn.config.url ?? "").trim();
        if (!url) throw new Error("HTTP CSV connector requires a url");
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
        const csvText = await res.text();
        const persisted = await this.db.persistCsvToTable(safeTable, csvText, {
          displayName: conn.name,
          sourceType: "upload",
        });
        rowCount = persisted.rowCount;
        columns = persisted.columns;
      } else if (conn.type === "parquet_url") {
        const url = String(conn.config.url ?? "").trim();
        if (!url) throw new Error("Parquet URL connector requires a url");
        await this.db.exec(`INSTALL httpfs; LOAD httpfs;`);
        await this.db.exec(`CREATE OR REPLACE TABLE ${qTable} AS SELECT * FROM read_parquet(${escapeSqlLiteral(url)})`);
        const meta = await this.refreshDatasetMetadata(safeTable, conn.name);
        rowCount = meta.rowCount;
        columns = meta.columns;
      } else if (conn.type === "s3_parquet") {
        const s3Uri = String(conn.config.s3Uri ?? "").trim();
        if (!s3Uri) throw new Error("S3 Parquet connector requires an s3Uri (e.g. s3://bucket/path/*.parquet)");
        await this.db.exec(`INSTALL httpfs; LOAD httpfs;`);
        if (conn.config.region) {
          await this.db.exec(`SET s3_region=${escapeSqlLiteral(String(conn.config.region))};`);
        }
        if (conn.config.endpoint) {
          await this.db.exec(`SET s3_endpoint=${escapeSqlLiteral(String(conn.config.endpoint))};`);
          await this.db.exec(`SET s3_url_style='path';`);
        }
        if (conn.config.accessKeyId) {
          await this.db.exec(`SET s3_access_key_id=${escapeSqlLiteral(String(conn.config.accessKeyId))};`);
        }
        if (conn.config.secretAccessKey) {
          await this.db.exec(`SET s3_secret_access_key=${escapeSqlLiteral(String(conn.config.secretAccessKey))};`);
        }
        await this.db.exec(`CREATE OR REPLACE TABLE ${qTable} AS SELECT * FROM read_parquet(${escapeSqlLiteral(s3Uri)})`);
        const meta = await this.refreshDatasetMetadata(safeTable, conn.name);
        rowCount = meta.rowCount;
        columns = meta.columns;
      } else if (conn.type === "postgres") {
        const connStr = String(conn.config.connectionString ?? "").trim();
        const sqlQuery = String(conn.config.query ?? "").trim();
        if (!connStr || !sqlQuery) throw new Error("Postgres connector requires connectionString and query");
        const alias = `pg_${crypto.randomUUID().slice(0, 6)}`;
        await this.db.exec(`INSTALL postgres; LOAD postgres;`);
        await this.db.exec(`ATTACH ${escapeSqlLiteral(connStr)} AS ${quoteIdent(alias)} (TYPE POSTGRES, READ_ONLY);`);
        try {
          await this.db.exec(
            `CREATE OR REPLACE TABLE ${qTable} AS SELECT * FROM postgres_query(${escapeSqlLiteral(alias)}, ${escapeSqlLiteral(sqlQuery)})`
          );
        } finally {
          await this.db.exec(`DETACH ${quoteIdent(alias)};`).catch(() => {});
        }
        const meta = await this.refreshDatasetMetadata(safeTable, conn.name);
        rowCount = meta.rowCount;
        columns = meta.columns;
      } else if (conn.type === "mysql") {
        const connStr = String(conn.config.connectionString ?? "").trim();
        const sqlQuery = String(conn.config.query ?? "").trim();
        if (!connStr || !sqlQuery) throw new Error("MySQL connector requires connectionString and query");
        const alias = `my_${crypto.randomUUID().slice(0, 6)}`;
        await this.db.exec(`INSTALL mysql; LOAD mysql;`);
        await this.db.exec(`ATTACH ${escapeSqlLiteral(connStr)} AS ${quoteIdent(alias)} (TYPE MYSQL, READ_ONLY);`);
        try {
          await this.db.exec(
            `CREATE OR REPLACE TABLE ${qTable} AS SELECT * FROM mysql_query(${escapeSqlLiteral(alias)}, ${escapeSqlLiteral(sqlQuery)})`
          );
        } finally {
          await this.db.exec(`DETACH ${quoteIdent(alias)};`).catch(() => {});
        }
        const meta = await this.refreshDatasetMetadata(safeTable, conn.name);
        rowCount = meta.rowCount;
        columns = meta.columns;
      } else {
        throw new Error(`Unsupported connector type: ${conn.type}`);
      }

      await this.db.exec(`
        UPDATE _bi_connectors
        SET last_sync_at = ${escapeSqlLiteral(now)},
            last_row_count = ${rowCount},
            last_status = 'success',
            last_error = NULL
        WHERE id = ${escapeSqlLiteral(conn.id)}
      `);

      const durationMs = Math.round((performance.now() - start) * 10) / 10;
      return {
        connector: {
          ...conn,
          lastSyncAt: now,
          lastRowCount: rowCount,
          lastStatus: "success",
          lastError: null,
        },
        rowCount,
        columns,
        durationMs,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.db.exec(`
        UPDATE _bi_connectors
        SET last_sync_at = ${escapeSqlLiteral(now)},
            last_status = 'error',
            last_error = ${escapeSqlLiteral(msg)}
        WHERE id = ${escapeSqlLiteral(conn.id)}
      `);
      throw err;
    }
  }

  private async refreshDatasetMetadata(
    tableName: string,
    displayName: string
  ): Promise<{ rowCount: number; columns: TableColumn[] }> {
    const columns = await this.db.describeTable(tableName);
    const cnt = await this.db.queryOne<{ cnt: number }>(`SELECT COUNT(*)::BIGINT AS cnt FROM ${quoteIdent(tableName)}`);
    const rowCount = Number(cnt?.cnt ?? 0);
    const now = new Date().toISOString();
    await this.db.exec(`
      INSERT OR REPLACE INTO _bi_datasets (name, display_name, source_type, query_id, row_count, columns_json, updated_at)
      VALUES (
        ${escapeSqlLiteral(tableName)},
        ${escapeSqlLiteral(displayName)},
        'upload',
        NULL,
        ${rowCount},
        ${escapeSqlLiteral(JSON.stringify(columns))},
        ${escapeSqlLiteral(now)}
      )
    `);
    return { rowCount, columns };
  }
}
