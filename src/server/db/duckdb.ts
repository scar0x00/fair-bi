import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import fs from "node:fs";
import path from "node:path";
import type { ColumnProfile, TableColumn } from "@shared/types";

const SAFE_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export function sanitizeIdentifier(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+/, "")
    .replace(/_+$/, "");
  if (!cleaned) return "table_unnamed";
  return /^[0-9]/.test(cleaned) ? `t_${cleaned}` : cleaned;
}

export function quoteIdent(name: string): string {
  if (!SAFE_IDENT_RE.test(name)) {
    throw new Error(`Invalid SQL identifier: "${name}"`);
  }
  return `"${name}"`;
}

export function escapeSqlLiteral(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return "NULL";
    return String(val);
  }
  if (typeof val === "boolean") return val ? "TRUE" : "FALSE";
  if (val instanceof Date) return `'${val.toISOString().replace(/'/g, "''")}'`;
  return `'${String(val).replace(/'/g, "''")}'`;
}

export function normalizeJsonValue(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") {
    const n = Number(v);
    return Number.isSafeInteger(n) ? n : v.toString();
  }
  if (typeof v === "object") {
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v)) return v.map(normalizeJsonValue);
    // DuckDB Date/Timestamp value objects sometimes serialize with toString or days/micros
    if ("days" in (v as Record<string, unknown>) && typeof (v as Record<string, unknown>).days === "number") {
      const ms = ((v as Record<string, unknown>).days as number) * 86400 * 1000;
      return new Date(ms).toISOString().slice(0, 10);
    }
    if ("micros" in (v as Record<string, unknown>) && typeof (v as Record<string, unknown>).micros === "bigint") {
      const ms = Number(((v as Record<string, unknown>).micros as bigint) / 1000n);
      return new Date(ms).toISOString();
    }
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = normalizeJsonValue(val);
    }
    return out;
  }
  return v;
}

export class FairBIDatabase {
  private instance!: DuckDBInstance;
  private conn!: DuckDBConnection;
  private dbPath: string;
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(dbPath?: string) {
    this.dbPath = dbPath ?? process.env.FAIR_BI_DB_PATH ?? path.resolve(process.cwd(), "data", "fair-bi.duckdb");
  }

  getDbPath(): string {
    return this.dbPath;
  }

  async init(): Promise<void> {
    if (this.dbPath !== ":memory:") {
      const dir = path.dirname(this.dbPath);
      fs.mkdirSync(dir, { recursive: true });
    }
    this.instance = await DuckDBInstance.create(this.dbPath);
    this.conn = await this.instance.connect();
    await this.initMetadataSchema();
  }

  private async enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.writeQueue;
    let release!: () => void;
    this.writeQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async exec(sql: string): Promise<void> {
    return this.enqueue(async () => {
      await this.conn.run(sql);
    });
  }

  async query<T = Record<string, unknown>>(sql: string): Promise<T[]> {
    return this.enqueue(async () => {
      const reader = await this.conn.runAndReadAll(sql);
      const raw = reader.getRowObjectsJson();
      return raw.map((row) => normalizeJsonValue(row) as T);
    });
  }

  async queryOne<T = Record<string, unknown>>(sql: string): Promise<T | null> {
    const rows = await this.query<T>(sql);
    return rows[0] ?? null;
  }

  private async initMetadataSchema(): Promise<void> {
    await this.exec(`
      CREATE TABLE IF NOT EXISTS _bi_datasets (
        name VARCHAR PRIMARY KEY,
        display_name VARCHAR NOT NULL,
        source_type VARCHAR NOT NULL,
        query_id VARCHAR,
        row_count BIGINT DEFAULT 0,
        columns_json VARCHAR DEFAULT '[]',
        updated_at VARCHAR NOT NULL
      );

      CREATE TABLE IF NOT EXISTS _bi_queries (
        id VARCHAR PRIMARY KEY,
        name VARCHAR NOT NULL,
        description VARCHAR DEFAULT '',
        target_table VARCHAR NOT NULL,
        code VARCHAR NOT NULL,
        params_json VARCHAR DEFAULT '{}',
        last_run_at VARCHAR,
        last_duration_ms DOUBLE,
        last_row_count BIGINT,
        last_status VARCHAR DEFAULT 'idle',
        last_error VARCHAR,
        created_at VARCHAR NOT NULL,
        updated_at VARCHAR NOT NULL
      );

      CREATE TABLE IF NOT EXISTS _bi_query_runs (
        id VARCHAR PRIMARY KEY,
        query_id VARCHAR NOT NULL,
        target_table VARCHAR NOT NULL,
        status VARCHAR NOT NULL,
        duration_ms DOUBLE NOT NULL,
        row_count BIGINT NOT NULL,
        logs_json VARCHAR DEFAULT '[]',
        error VARCHAR,
        executed_at VARCHAR NOT NULL
      );

      CREATE TABLE IF NOT EXISTS _bi_relationships (
        id VARCHAR PRIMARY KEY,
        from_table VARCHAR NOT NULL,
        from_column VARCHAR NOT NULL,
        to_table VARCHAR NOT NULL,
        to_column VARCHAR NOT NULL,
        cardinality VARCHAR NOT NULL,
        active BOOLEAN DEFAULT TRUE
      );

      CREATE TABLE IF NOT EXISTS _bi_measures (
        id VARCHAR PRIMARY KEY,
        name VARCHAR NOT NULL,
        table_name VARCHAR NOT NULL,
        kind VARCHAR NOT NULL,
        expression VARCHAR NOT NULL,
        format VARCHAR DEFAULT 'number',
        description VARCHAR DEFAULT '',
        created_at VARCHAR NOT NULL
      );

      CREATE TABLE IF NOT EXISTS _bi_reports (
        id VARCHAR PRIMARY KEY,
        name VARCHAR NOT NULL,
        description VARCHAR DEFAULT '',
        definition_json VARCHAR NOT NULL,
        created_at VARCHAR NOT NULL,
        updated_at VARCHAR NOT NULL
      );

      CREATE TABLE IF NOT EXISTS _bi_bookmarks (
        id VARCHAR PRIMARY KEY,
        report_id VARCHAR NOT NULL,
        page_id VARCHAR NOT NULL,
        name VARCHAR NOT NULL,
        filters_json VARCHAR DEFAULT '[]',
        created_at VARCHAR NOT NULL
      );

      CREATE TABLE IF NOT EXISTS _bi_schedules (
        id VARCHAR PRIMARY KEY,
        query_id VARCHAR NOT NULL,
        name VARCHAR NOT NULL,
        interval_minutes INTEGER NOT NULL,
        enabled BOOLEAN DEFAULT TRUE,
        last_run_at VARCHAR,
        next_run_at VARCHAR,
        last_status VARCHAR DEFAULT 'idle',
        created_at VARCHAR NOT NULL
      );

      CREATE TABLE IF NOT EXISTS _bi_alerts (
        id VARCHAR PRIMARY KEY,
        name VARCHAR NOT NULL,
        table_name VARCHAR NOT NULL,
        field VARCHAR NOT NULL,
        agg VARCHAR NOT NULL,
        operator VARCHAR NOT NULL,
        threshold DOUBLE NOT NULL,
        webhook_url VARCHAR DEFAULT '',
        enabled BOOLEAN DEFAULT TRUE,
        last_value DOUBLE,
        last_status VARCHAR DEFAULT 'idle',
        last_checked_at VARCHAR,
        last_triggered_at VARCHAR,
        created_at VARCHAR NOT NULL
      );

      CREATE TABLE IF NOT EXISTS _bi_mcp_logs (
        id VARCHAR PRIMARY KEY,
        tool_name VARCHAR NOT NULL,
        args_json VARCHAR DEFAULT '{}',
        status VARCHAR NOT NULL,
        duration_ms DOUBLE NOT NULL,
        summary VARCHAR DEFAULT '',
        executed_at VARCHAR NOT NULL
      );

      CREATE TABLE IF NOT EXISTS _bi_connectors (
        id VARCHAR PRIMARY KEY,
        name VARCHAR NOT NULL,
        type VARCHAR NOT NULL,
        target_table VARCHAR NOT NULL,
        config_json VARCHAR DEFAULT '{}',
        last_sync_at VARCHAR,
        last_row_count BIGINT,
        last_status VARCHAR DEFAULT 'idle',
        last_error VARCHAR,
        created_at VARCHAR NOT NULL
      );

      CREATE TABLE IF NOT EXISTS _bi_rls_roles (
        id VARCHAR PRIMARY KEY,
        name VARCHAR NOT NULL,
        description VARCHAR DEFAULT '',
        permission VARCHAR DEFAULT 'viewer',
        rules_json VARCHAR DEFAULT '[]',
        created_at VARCHAR NOT NULL
      );

      CREATE TABLE IF NOT EXISTS _bi_embeds (
        id VARCHAR PRIMARY KEY,
        token VARCHAR NOT NULL UNIQUE,
        name VARCHAR NOT NULL,
        report_id VARCHAR NOT NULL,
        role_id VARCHAR,
        allow_filters BOOLEAN DEFAULT TRUE,
        expires_at VARCHAR,
        created_at VARCHAR NOT NULL
      );

      CREATE TABLE IF NOT EXISTS _bi_settings (
        key VARCHAR PRIMARY KEY,
        value_json VARCHAR NOT NULL,
        updated_at VARCHAR NOT NULL
      );
    `);
  }

  /**
   * Persist an array of JSON rows directly into a strongly typed DuckDB table.
   * Uses DuckDB's native read_json_auto on a temporary NDJSON file for fast,
   * exact type inference (BIGINT, DOUBLE, BOOLEAN, DATE, TIMESTAMP, VARCHAR)
   * and atomically replaces the target table.
   */
  async persistRowsToTable(
    rawTableName: string,
    rows: Record<string, unknown>[],
    meta: { displayName?: string; sourceType: "query" | "upload" | "seed"; queryId?: string | null }
  ): Promise<{ tableName: string; rowCount: number; columns: TableColumn[] }> {
    const tableName = sanitizeIdentifier(rawTableName);
    if (tableName.startsWith("_bi_")) {
      throw new Error("Table name cannot start with reserved prefix _bi_");
    }

    const qTable = quoteIdent(tableName);

    if (rows.length === 0) {
      await this.exec(`CREATE OR REPLACE TABLE ${qTable} ("_empty" VARCHAR)`);
      await this.exec(`DELETE FROM ${qTable}`);
    } else {
      const tmpDir = path.resolve(process.cwd(), "data", ".tmp");
      fs.mkdirSync(tmpDir, { recursive: true });
      const tmpFile = path.join(tmpDir, `ingest_${tableName}_${Date.now()}_${Math.random().toString(36).slice(2)}.ndjson`);

      try {
        // Normalize keys so column names are clean and consistent
        const ndjson = rows
          .map((row) => {
            const clean: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(row)) {
              const colKey = k.trim();
              if (!colKey) continue;
              clean[colKey] = v === undefined ? null : v;
            }
            return JSON.stringify(clean);
          })
          .join("\n");

        await Bun.write(tmpFile, ndjson);
        const escapedPath = tmpFile.replace(/'/g, "''");
        await this.exec(
          `CREATE OR REPLACE TABLE ${qTable} AS SELECT * FROM read_json_auto('${escapedPath}', format='newline_delimited', maximum_object_size=67108864)`
        );
      } finally {
        try {
          fs.unlinkSync(tmpFile);
        } catch {
          // ignore cleanup errors
        }
      }
    }

    const columns = await this.describeTable(tableName);
    const countRow = await this.queryOne<{ cnt: number }>(`SELECT COUNT(*)::BIGINT AS cnt FROM ${qTable}`);
    const rowCount = Number(countRow?.cnt ?? 0);
    const now = new Date().toISOString();
    const displayName = meta.displayName ?? tableName.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

    await this.exec(`
      INSERT OR REPLACE INTO _bi_datasets (name, display_name, source_type, query_id, row_count, columns_json, updated_at)
      VALUES (
        ${escapeSqlLiteral(tableName)},
        ${escapeSqlLiteral(displayName)},
        ${escapeSqlLiteral(meta.sourceType)},
        ${escapeSqlLiteral(meta.queryId ?? null)},
        ${rowCount},
        ${escapeSqlLiteral(JSON.stringify(columns))},
        ${escapeSqlLiteral(now)}
      )
    `);

    return { tableName, rowCount, columns };
  }

  /**
   * Persist CSV text directly using DuckDB's native read_csv_auto engine.
   */
  async persistCsvToTable(
    rawTableName: string,
    csvContent: string,
    meta: { displayName?: string; sourceType: "upload" | "seed" }
  ): Promise<{ tableName: string; rowCount: number; columns: TableColumn[] }> {
    const tableName = sanitizeIdentifier(rawTableName);
    if (tableName.startsWith("_bi_")) {
      throw new Error("Table name cannot start with reserved prefix _bi_");
    }
    const qTable = quoteIdent(tableName);
    const tmpDir = path.resolve(process.cwd(), "data", ".tmp");
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmpFile = path.join(tmpDir, `csv_${tableName}_${Date.now()}_${Math.random().toString(36).slice(2)}.csv`);

    try {
      await Bun.write(tmpFile, csvContent);
      const escapedPath = tmpFile.replace(/'/g, "''");
      await this.exec(
        `CREATE OR REPLACE TABLE ${qTable} AS SELECT * FROM read_csv_auto('${escapedPath}', header=true, normalize_names=true)`
      );
    } finally {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // ignore
      }
    }

    const columns = await this.describeTable(tableName);
    const countRow = await this.queryOne<{ cnt: number }>(`SELECT COUNT(*)::BIGINT AS cnt FROM ${qTable}`);
    const rowCount = Number(countRow?.cnt ?? 0);
    const now = new Date().toISOString();
    const displayName = meta.displayName ?? tableName.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

    await this.exec(`
      INSERT OR REPLACE INTO _bi_datasets (name, display_name, source_type, query_id, row_count, columns_json, updated_at)
      VALUES (
        ${escapeSqlLiteral(tableName)},
        ${escapeSqlLiteral(displayName)},
        ${escapeSqlLiteral(meta.sourceType)},
        NULL,
        ${rowCount},
        ${escapeSqlLiteral(JSON.stringify(columns))},
        ${escapeSqlLiteral(now)}
      )
    `);

    return { tableName, rowCount, columns };
  }

  async describeTable(tableName: string): Promise<TableColumn[]> {
    const qTable = quoteIdent(tableName);
    const rows = await this.query<{ column_name: string; column_type: string; null: string }>(
      `DESCRIBE ${qTable}`
    );
    return rows.map((r) => ({
      name: String(r.column_name),
      type: String(r.column_type),
      nullable: r.null !== "NO",
    }));
  }

  async profileTable(tableName: string): Promise<ColumnProfile[]> {
    const cols = await this.describeTable(tableName);
    const qTable = quoteIdent(tableName);
    const profiles: ColumnProfile[] = [];

    for (const col of cols) {
      const qCol = quoteIdent(col.name);
      const isNumeric = /^(BIGINT|INTEGER|INT|SMALLINT|TINYINT|DOUBLE|FLOAT|DECIMAL|REAL|HUGEINT|UINTEGER|UBIGINT)/i.test(
        col.type
      );
      const statsSql = isNumeric
        ? `SELECT
             COUNT(*) - COUNT(${qCol}) AS null_count,
             COUNT(DISTINCT ${qCol}) AS distinct_count,
             MIN(${qCol}) AS min_val,
             MAX(${qCol}) AS max_val,
             ROUND(AVG(${qCol}), 2) AS avg_val
           FROM ${qTable}`
        : `SELECT
             COUNT(*) - COUNT(${qCol}) AS null_count,
             COUNT(DISTINCT ${qCol}) AS distinct_count,
             MIN(CAST(${qCol} AS VARCHAR)) AS min_val,
             MAX(CAST(${qCol} AS VARCHAR)) AS max_val,
             NULL AS avg_val
           FROM ${qTable}`;

      const row = await this.queryOne<{
        null_count: number;
        distinct_count: number;
        min_val: string | number | null;
        max_val: string | number | null;
        avg_val: number | null;
      }>(statsSql);

      profiles.push({
        name: col.name,
        type: col.type,
        nullCount: Number(row?.null_count ?? 0),
        distinctCount: Number(row?.distinct_count ?? 0),
        min: row?.min_val ?? null,
        max: row?.max_val ?? null,
        avg: row?.avg_val != null ? Number(row.avg_val) : null,
      });
    }

    return profiles;
  }

  async dropDataset(tableName: string): Promise<void> {
    const qTable = quoteIdent(tableName);
    await this.exec(`DROP TABLE IF EXISTS ${qTable}`);
    await this.exec(`DELETE FROM _bi_datasets WHERE name = ${escapeSqlLiteral(tableName)}`);
    await this.exec(
      `DELETE FROM _bi_relationships WHERE from_table = ${escapeSqlLiteral(tableName)} OR to_table = ${escapeSqlLiteral(tableName)}`
    );
  }

  async listUserTables(): Promise<string[]> {
    const rows = await this.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'main' AND table_name NOT LIKE '_bi_%' ORDER BY table_name`
    );
    return rows.map((r) => r.table_name);
  }

  close(): void {
    try {
      this.conn?.closeSync();
      this.instance?.closeSync();
    } catch {
      // ignore
    }
  }
}
