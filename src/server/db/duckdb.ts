import {
  DuckDBInstance,
  DuckDBTypeId,
  JsonDuckDBValueConverter,
  type DuckDBConnection,
  type DuckDBPreparedStatement,
  type DuckDBResult,
  type DuckDBResultReader,
  type DuckDBValue,
} from "@duckdb/node-api";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { HttpError } from "../httpError";
import { validateReadOnlySql } from "./readOnlySql";
import fs from "node:fs";
import path from "node:path";
import type { ColumnProfile, TableColumn } from "@shared/types";

export const MAX_DATA_ROWS = 50_000;
export const BLANK_REPORT_INSTANCE_PATTERN = String.raw`[[:space:]\p{Z}\x{FEFF}]*`;

export const lockedDuckDBOptions = {
  enable_external_access: "false",
  autoinstall_known_extensions: "false",
  autoload_known_extensions: "false",
  allow_unsigned_extensions: "false",
  allow_community_extensions: "false",
  memory_limit: "256MB",
  threads: "2",
  max_temp_directory_size: "256MB",
};
const SAFE_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const LEGACY_OUTBOUND_REWRITE_KEY = "legacy_outbound_storage_rewrite_pending";
const EMBED_COLUMNS = `(
  id VARCHAR PRIMARY KEY,
  token_hash VARCHAR NOT NULL,
  name VARCHAR NOT NULL,
  report_id VARCHAR NOT NULL,
  report_instance_id VARCHAR,
  role_id VARCHAR,
  allow_filters BOOLEAN DEFAULT TRUE,
  expires_at VARCHAR,
  created_at VARCHAR NOT NULL
)`;

export function quoteDuckDbIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

async function rewriteDuckDBFile(sourcePath: string): Promise<void> {
  const stagingDir = fs.mkdtempSync(path.join(path.dirname(sourcePath), ".fair-bi-secret-compact-"));
  try {
    const stagedPath = path.join(stagingDir, "compacted.duckdb");
    const instance = await DuckDBInstance.create(sourcePath, {
      ...lockedDuckDBOptions,
      enable_external_access: "true",
    });
    try {
      const conn = await instance.connect();
      try {
        const [[name]] = (await conn.runAndReadAll("SELECT current_database()")).getRows();
        const source = quoteDuckDbIdentifier(String(name));
        const target = `bi_secret_compact_${randomUUID().replaceAll("-", "")}`;
        await conn.run(`SET allowed_directories = [${escapeSqlLiteral(stagingDir)}]`);
        await conn.run("SET enable_external_access = false");
        await conn.run(`ATTACH ${escapeSqlLiteral(stagedPath)} AS ${target}`);
        await conn.run(`COPY FROM DATABASE ${source} TO ${target}`);
        await conn.run(`CHECKPOINT ${target}`);
        await conn.run(`DETACH ${target}`);
        await conn.run(`CHECKPOINT ${source}`);
      } finally {
        conn.closeSync();
      }
    } finally {
      instance.closeSync();
    }

    // Both files must stand alone before the replacement. Leave any pending WAL
    // with its original file so DuckDB can recover it when reopening.
    if (fs.existsSync(`${sourcePath}.wal`) || fs.existsSync(`${stagedPath}.wal`)) {
      throw new Error("Secret storage migration could not checkpoint the DuckDB files.");
    }
    fs.chmodSync(stagedPath, 0o600);
    fs.renameSync(stagedPath, sourcePath);
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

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
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = normalizeJsonValue(val);
    }
    return out;
  }
  return v;
}

export interface MetadataTransaction {
  exec(sql: string, params?: DuckDBValue[]): Promise<void>;
  query<T = Record<string, unknown>>(sql: string, params?: DuckDBValue[]): Promise<T[]>;
  one<T = Record<string, unknown>>(sql: string, params?: DuckDBValue[]): Promise<T | null>;
}

export interface BoundedQueryOptions {
  maxRows: number;
  maxBytes: number;
  params?: DuckDBValue[];
  rowLimitMessage?: string;
  byteLimitMessage?: string;
  signal?: AbortSignal;
}

export function checkQueryAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new HttpError(503, "Visual query was cancelled.");
}

/** Count UTF-8 bytes for JSON-compatible data, stopping once the limit is exceeded. */
export function jsonBytes(value: unknown, limit: number): number {
  let bytes = 0;
  function addString(text: string): void {
    bytes += 2 + Buffer.byteLength(text);
    for (let i = 0; i < text.length && bytes <= limit; i++) {
      const code = text.charCodeAt(i);
      if (code === 34 || code === 92) {
        bytes += 1; // Quotes and backslashes.
      } else if (code < 32) {
        bytes += code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 1 : 5;
      } else if (code >= 0xd800 && code <= 0xdfff) {
        const next = text.charCodeAt(i + 1);
        if (code < 0xdc00 && next >= 0xdc00 && next <= 0xdfff) i += 1;
        else bytes += 3; // JSON escapes lone surrogates as six ASCII bytes.
      }
    }
  }
  function add(item: unknown): void {
    if (typeof item === "string") {
      addString(item);
    } else if (item === null || typeof item !== "object") {
      bytes += (JSON.stringify(item) ?? "null").length;
    } else if (Array.isArray(item)) {
      bytes += 2;
      for (let index = 0; index < item.length && bytes <= limit; index++) {
        if (index > 0) bytes += 1;
        add(item[index]);
      }
    } else {
      bytes += 2;
      let first = true;
      const record = item as Record<string, unknown>;
      for (const key in record) {
        if (bytes > limit) break;
        if (!Object.hasOwn(record, key) || record[key] === undefined) continue;
        bytes += first ? 1 : 2;
        first = false;
        addString(key);
        if (bytes <= limit) add(record[key]);
      }
    }
  }
  add(value);
  return bytes;
}

async function nativeRowSizeSql(conn: DuckDBConnection, sql: string, source: string): Promise<string> {
  const statement = await conn.prepare(sql);
  try {
    const names = Array.from({ length: statement.columnCount }, (_, index) => statement.columnName(index));
    if (new Set(names.map((name) => name.toLowerCase())).size !== names.length) {
      return `strlen(CAST(${source} AS VARCHAR))`;
    }
    const sizes = names.flatMap((name, index) => {
      const column = `${source}.${quoteDuckDbIdentifier(name)}`;
      switch (statement.columnTypeId(index)) {
        case DuckDBTypeId.VARCHAR:
          return [`COALESCE(strlen(CAST(${column} AS VARCHAR)), 0)`];
        case DuckDBTypeId.BLOB:
          return [`COALESCE(octet_length(${column}), 0)`];
        case DuckDBTypeId.BIT:
          return [`COALESCE(bit_length(${column}), 0)`];
        case DuckDBTypeId.ENUM:
        case DuckDBTypeId.ARRAY:
        case DuckDBTypeId.LIST:
        case DuckDBTypeId.STRUCT:
        case DuckDBTypeId.MAP:
        case DuckDBTypeId.UNION:
        case DuckDBTypeId.VARIANT:
        case DuckDBTypeId.BIGNUM:
        case DuckDBTypeId.GEOMETRY:
          return [`COALESCE(strlen(CAST(${column} AS VARCHAR)), 0)`];
        default:
          return []; // Fixed-size values are checked as part of the exact JSON budget.
      }
    });
    return sizes.join(" + ") || "0::BIGINT";
  } finally {
    statement.destroySync();
  }
}

export class FairBIDatabase {
  private instance!: DuckDBInstance;
  private conn!: DuckDBConnection;
  private dbPath: string;
  private metadataInstance!: DuckDBInstance;
  private metadataConn!: DuckDBConnection;
  private writeQueue: Promise<unknown> = Promise.resolve();
  private readonly metadataTransactionScope = new AsyncLocalStorage<{ active: boolean }>();

  constructor(dbPath?: string) {
    const configured = dbPath ?? process.env.FAIR_BI_DB_PATH ?? "data/fair-bi.duckdb";
    this.dbPath = configured === ":memory:" ? configured : path.resolve(configured);
  }

  getDbPath(): string {
    return this.dbPath;
  }

  async init(): Promise<void> {
    if (this.dbPath !== ":memory:") {
      const dir = path.dirname(this.dbPath);
      fs.mkdirSync(dir, { recursive: true });
    }
    let metadataPath = this.dbPath === ":memory:" ? ":memory:" : `${this.dbPath}.metadata.duckdb`;
    const dataPath = this.dbPath !== ":memory:" && fs.existsSync(this.dbPath) ? fs.realpathSync(this.dbPath) : this.dbPath;
    // Migrate before either runtime connection exists. The analytical connection
    // never attaches the metadata file, including while handling a request.
    if (metadataPath !== ":memory:") {
      if (fs.existsSync(metadataPath)) metadataPath = fs.realpathSync(metadataPath);
      await this.migrateEmbedTokenStorage(metadataPath);
      await this.migrateMetadata(metadataPath, dataPath);
    }
    this.metadataInstance = await DuckDBInstance.create(metadataPath, lockedDuckDBOptions);
    this.metadataConn = await this.metadataInstance.connect();
    await this.initMetadataSchema(this.metadataConn);
    if (metadataPath !== ":memory:") {
      const pending = await this.read(this.metadataConn, "SELECT key FROM _bi_settings WHERE key = ?", [LEGACY_OUTBOUND_REWRITE_KEY]);
      if (pending.length) {
        await rewriteDuckDBFile(dataPath);
        await this.metadataConn.run("DELETE FROM _bi_settings WHERE key = ?", [LEGACY_OUTBOUND_REWRITE_KEY]);
      }
    }
    await this.metadataConn.run("SET lock_configuration = true");
    this.instance = await DuckDBInstance.create(dataPath, lockedDuckDBOptions);
    this.conn = await this.instance.connect();
    await this.conn.run("SET lock_configuration = true");
  }

  private async legacyEmbedColumns(conn: DuckDBConnection, catalog: string): Promise<string[]> {
    const columns = await conn.runAndReadAll(
      "SELECT column_name FROM duckdb_columns() WHERE database_name = ? AND schema_name = 'main' AND table_name = '_bi_embeds'",
      [catalog]
    );
    return columns.getRows().map(([column]) => String(column));
  }

  private async copyLegacyEmbedHashes(
    conn: DuckDBConnection,
    source: string,
    target: string,
    columns: string[]
  ) {
    const instance = columns.includes("report_instance_id") ? "report_instance_id" : "NULL";
    await conn.run(`
      INSERT INTO ${target}.main._bi_embeds
        (id, token_hash, name, report_id, report_instance_id, role_id, allow_filters, expires_at, created_at)
      SELECT id, sha256(token), name, report_id, ${instance}, role_id, allow_filters, expires_at, created_at
      FROM ${source}.main._bi_embeds
      WHERE regexp_full_match(token, 'fbi_[0-9a-f]{32}_[A-Za-z0-9_-]{43}')
      ON CONFLICT DO NOTHING
    `);
  }

  private async migrateEmbedTokenStorage(metadataPath: string) {
    if (!fs.existsSync(metadataPath)) return;
    metadataPath = fs.realpathSync(metadataPath);
    const instance = await DuckDBInstance.create(metadataPath, {
      ...lockedDuckDBOptions,
      enable_external_access: "true",
    });
    const conn = await instance.connect();
    let stagingDir: string | undefined;
    let connClosed = false;
    let instanceClosed = false;
    const closeSource = () => {
      try {
        if (!connClosed) {
          connClosed = true;
          conn.closeSync();
        }
      } finally {
        if (!instanceClosed) {
          instanceClosed = true;
          instance.closeSync();
        }
      }
    };
    try {
      const [[name]] = (await conn.runAndReadAll("SELECT current_database()")).getRows();
      const columns = await this.legacyEmbedColumns(conn, String(name));
      if (!columns.includes("token")) return;

      // Dropping a column can leave its old bytes in DuckDB's free pages.
      // Build a new file and replace the old one only after the copy commits.
      stagingDir = fs.mkdtempSync(path.join(path.dirname(metadataPath), ".fair-bi-embed-upgrade-"));
      const stagedPath = path.join(stagingDir, "metadata.duckdb");
      const source = quoteDuckDbIdentifier(String(name));
      const target = `bi_embed_upgrade_${randomUUID().replaceAll("-", "")}`;
      await conn.run(`SET allowed_directories = [${escapeSqlLiteral(stagingDir)}]`);
      await conn.run("SET enable_external_access = false");
      await conn.run(`ATTACH ${escapeSqlLiteral(stagedPath)} AS ${target}`);
      await conn.run(`COPY FROM DATABASE ${source} TO ${target} (SCHEMA)`);
      const tables = await conn.runAndReadAll(`
        SELECT schema_name, table_name FROM duckdb_tables()
        WHERE database_name = ? AND NOT internal
          AND (schema_name, table_name) <> ('main', '_bi_embeds')
      `, [name]);

      await conn.run("BEGIN");
      await conn.run(`DROP TABLE ${target}.main._bi_embeds`);
      await conn.run(`CREATE TABLE ${target}.main._bi_embeds ${EMBED_COLUMNS}`);
      for (const [schema, table] of tables.getRows()) {
        const qualifiedTable = `${quoteDuckDbIdentifier(String(schema))}.${quoteDuckDbIdentifier(String(table))}`;
        await conn.run(`INSERT INTO ${target}.${qualifiedTable} SELECT * FROM ${source}.${qualifiedTable}`);
      }
      await this.copyLegacyEmbedHashes(conn, source, target, columns);
      await conn.run("COMMIT");
      await conn.run(`CHECKPOINT ${target}`);
      await conn.run(`DETACH ${target}`);
      await conn.run(`CHECKPOINT ${source}`);
      fs.chmodSync(stagedPath, fs.statSync(metadataPath).mode & 0o777);
      // Close the source handle before replacing metadataPath so the swap works
      // on platforms that lock open files and shutdown cannot touch the new file.
      closeSource();
      fs.renameSync(stagedPath, metadataPath);
    } finally {
      closeSource();
      if (stagingDir) fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  }

  async compactMetadata(): Promise<void> {
    if (this.dbPath === ":memory:") return;
    await this.enqueue(async () => {
      const metadataPath = fs.realpathSync(`${this.dbPath}.metadata.duckdb`);
      this.metadataConn.closeSync();
      this.metadataInstance.closeSync();
      try {
        await rewriteDuckDBFile(metadataPath);
      } finally {
        this.metadataInstance = await DuckDBInstance.create(metadataPath, lockedDuckDBOptions);
        this.metadataConn = await this.metadataInstance.connect();
        await this.metadataConn.run("SET lock_configuration = true");
      }
    });
  }

  private async migrateMetadata(metadataPath: string, dataPath: string) {
    if (!fs.existsSync(dataPath)) return;
    const instance = await DuckDBInstance.create(dataPath, {
      autoinstall_known_extensions: "false", autoload_known_extensions: "false",
      allow_community_extensions: "false", allow_unsigned_extensions: "false",
    });
    const conn = await instance.connect();
    try {
      const legacy = await conn.runAndReadAll(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'main' AND starts_with(table_name, '_bi_') AND table_type = 'BASE TABLE'"
      );
      const tables = legacy.getRows().map(([name]) => String(name)).filter((name) => /^_bi_[a-z_]+$/.test(name));
      if (!tables.length) return;
      await conn.run(`ATTACH ${escapeSqlLiteral(path.resolve(metadataPath))} AS bi_metadata`);
      await conn.run("USE bi_metadata");
      await this.initMetadataSchema(conn);
      const source = await conn.runAndReadAll("SELECT database_name FROM duckdb_databases() WHERE path = ?", [dataPath]);
      const sourceName = source.getRows()[0]?.[0];
      if (typeof sourceName !== "string") throw new Error("Cannot locate legacy analytical catalog");
      const sourceCatalog = quoteDuckDbIdentifier(sourceName);
      const known = await conn.runAndReadAll("SELECT table_name FROM information_schema.tables WHERE table_catalog = 'bi_metadata'");
      const knownTables = new Set(known.getRows().map(([name]) => String(name)));
      const copied = tables.filter((table) => knownTables.has(table));
      await conn.run("BEGIN");
      for (const table of copied) {
        if (table === "_bi_embeds") {
          const columns = await this.legacyEmbedColumns(conn, sourceName);
          if (columns.includes("token")) {
            await this.copyLegacyEmbedHashes(conn, sourceCatalog, "bi_metadata", columns);
            continue;
          }
        }
        await conn.run(`INSERT INTO bi_metadata.main.${quoteIdent(table)} BY NAME SELECT * FROM ${sourceCatalog}.main.${quoteIdent(table)} ON CONFLICT DO NOTHING`);
      }
      if (copied.some((table) => ["_bi_connectors", "_bi_alerts", "_bi_mcp_logs"].includes(table))) {
        // Make the analytical rewrite retryable if startup stops after dropping the old tables.
        await conn.run("INSERT OR REPLACE INTO bi_metadata.main._bi_settings VALUES (?, 'true', ?)",
          [LEGACY_OUTBOUND_REWRITE_KEY, new Date().toISOString()]);
      }
      await conn.run("COMMIT");
      await conn.run("CHECKPOINT bi_metadata");
      await conn.run("BEGIN");
      for (const table of copied) {
        await conn.run(`DROP TABLE ${sourceCatalog}.main.${quoteIdent(table)}`);
      }
      await conn.run("COMMIT");
    } finally {
      conn.closeSync();
      instance.closeSync();
    }
  }

  private async enqueue<T>(fn: () => Promise<T>): Promise<T> {
    if (this.metadataTransactionScope.getStore()?.active) {
      // A queued call from the callback would wait for its own transaction.
      throw new Error("Use the transaction handle for database operations inside a metadata transaction.");
    }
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

  async query<T = Record<string, unknown>>(sql: string, params?: DuckDBValue[]): Promise<T[]> {
    return this.enqueue(() => this.read<T>(this.conn, sql, params));
  }

  async queryOne<T = Record<string, unknown>>(sql: string, params?: DuckDBValue[]): Promise<T | null> {
    return (await this.query<T>(sql, params))[0] ?? null;
  }

  async metadataExec(sql: string, params?: DuckDBValue[]): Promise<void> {
    await this.enqueue(() => this.metadataConn.run(sql, params));
  }

  async metadataQuery<T = Record<string, unknown>>(sql: string, params?: DuckDBValue[]): Promise<T[]> {
    return this.enqueue(() => this.read<T>(this.metadataConn, sql, params));
  }

  async metadataOne<T = Record<string, unknown>>(sql: string, params?: DuckDBValue[]): Promise<T | null> {
    return (await this.metadataQuery<T>(sql, params))[0] ?? null;
  }

  async metadataTransaction<T>(fn: (tx: MetadataTransaction) => T | Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      const conn = await this.metadataInstance.connect();
      const scope = { active: true };
      let pending: Promise<unknown> = Promise.resolve();
      const execute = <R>(operation: () => Promise<R>): Promise<R> => {
        if (!scope.active) return Promise.reject(new Error("Metadata transaction has ended."));
        const result = pending.then(operation);
        pending = result;
        // Track failures even if the callback returns before awaiting a statement.
        void result.catch(() => {});
        return result;
      };
      const tx: MetadataTransaction = {
        exec: (sql, params) => execute(async () => {
          await conn.run(sql, params);
        }),
        query: <R>(sql: string, params?: DuckDBValue[]) => execute(() => this.read<R>(conn, sql, params)),
        one: <R>(sql: string, params?: DuckDBValue[]) =>
          execute(async () => (await this.read<R>(conn, sql, params))[0] ?? null),
      };
      try {
        await conn.run("BEGIN TRANSACTION");
        const result = await this.metadataTransactionScope.run(scope, fn, tx);
        scope.active = false;
        await pending;
        await conn.run("COMMIT");
        return result;
      } finally {
        scope.active = false;
        await pending.catch(() => {});
        // Disconnecting rolls back uncommitted work, including after a failed commit.
        conn.closeSync();
      }
    });
  }

  private async read<T>(conn: DuckDBConnection, sql: string, params?: DuckDBValue[]) {
    const timer = setTimeout(() => conn.interrupt(), 8_000);
    try {
      const reader = await conn.streamAndReadUntil(sql, MAX_DATA_ROWS + 1, params);
      if (reader.currentRowCount > MAX_DATA_ROWS) throw new HttpError(400, "Query exceeds the row limit.");
      return reader.getRowObjectsJson().map((row) => normalizeJsonValue(row) as T);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Streams analytical rows under the connection queue. The synchronous callback
   * consumes only rows that have passed both budgets.
   */
  async streamBounded<T = Record<string, unknown>>(
    sql: string,
    options: BoundedQueryOptions,
    onRow: (row: T) => void
  ): Promise<{ rowCount: number; bytes: number }> {
    checkQueryAbort(options.signal);
    return this.enqueue(() => this.readBounded(this.conn, sql, options, onRow));
  }

  private async readBounded<T>(
    conn: DuckDBConnection,
    sql: string,
    options: BoundedQueryOptions,
    onRow: (row: T) => void,
    validate?: () => Promise<void>
  ): Promise<{ rowCount: number; bytes: number }> {
    const { maxRows, maxBytes, params, rowLimitMessage, byteLimitMessage, signal } = options;
    checkQueryAbort(signal);
    const byteError = () => new HttpError(413, byteLimitMessage ?? "Query result exceeds the host memory budget.");
    const rowError = () => new HttpError(413, rowLimitMessage ?? "Query result exceeds the row limit.");
    if (maxBytes < 2) throw byteError();

    // Calculate variable-width sizes on the same rows we read, including for
    // views. The exact JSON check below accounts for the driver's encoding.
    const source = `"_fair_bi_rows_${randomUUID().replaceAll("-", "")}"`;
    let timedOut = false;
    const onAbort = () => conn.interrupt();
    const timer = setTimeout(() => {
      timedOut = true;
      conn.interrupt();
    }, 8_000);
    const checkInterrupted = () => {
      checkQueryAbort(signal);
      if (timedOut) throw new HttpError(503, "Visual query execution timed out.", { "Retry-After": "1" });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let statement: DuckDBPreparedStatement | undefined;
    let result: DuckDBResult | undefined;
    try {
      if (validate) await validate();
      checkInterrupted();
      const sizeSql = params ? `strlen(CAST(${source} AS VARCHAR))` : await nativeRowSizeSql(conn, sql, source);
      checkInterrupted();
      const guardedSql = `SELECT ${sizeSql}, ${source}.* FROM (${sql}) AS ${source}`;
      statement = await conn.prepare(guardedSql);
      if (params) statement.bind(params);
      checkInterrupted();
      result = await statement.stream();
      const names = result.columnNames().slice(1);
      let rowCount = 0;
      let bytes = 2;
      for (;;) {
        checkInterrupted();
        const chunk = await result.fetchChunk();
        checkInterrupted();
        if (!chunk || chunk.rowCount === 0) return { rowCount, bytes };
        const rowsInChunk = chunk.rowCount;
        const sizes = chunk.getColumnVector(0);
        let nativeBytes = 0;
        for (let index = 0; index < rowsInChunk; index++) {
          if (rowCount + index >= maxRows) throw rowError();
          nativeBytes += Number(sizes.getItem(index));
          // DuckDB includes formatting such as whitespace and single quotes.
          // Allow for that overhead before testing the exact JSON bytes.
          if (nativeBytes > 2 * (maxBytes - bytes) + 32) throw byteError();
        }
        const columns = names.map((name, index) => ({ name, vector: chunk.getColumnVector(index + 1) }));
        for (let index = 0; index < rowsInChunk; index++) {
          const row: Record<string, unknown> = Object.create(null);
          for (const { name, vector } of columns) {
            row[name] = JsonDuckDBValueConverter(vector.getItem(index), vector.type, JsonDuckDBValueConverter);
          }
          if (rowCount > 0) bytes += 1;
          bytes += jsonBytes(row, maxBytes - bytes);
          if (bytes > maxBytes) throw byteError();
          onRow(row as T);
          rowCount += 1;
          checkInterrupted();
        }
      }
    } catch (err) {
      checkInterrupted();
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      try {
        result?.closeSync();
      } finally {
        statement?.destroySync();
      }
    }
  }

  async queryBounded<T = Record<string, unknown>>(
    sql: string,
    options: BoundedQueryOptions
  ): Promise<T[]> {
    const rows: T[] = [];
    await this.streamBounded<T>(sql, options, (row) => {
      rows.push(row);
    });
    return rows;
  }

  async readOnlySqlBounded(
    sql: string,
    options: { maxRows: number; maxBytes: number; signal?: AbortSignal }
  ): Promise<Record<string, unknown>[]> {
    if (!Number.isInteger(options.maxRows) || options.maxRows < 1 || options.maxRows > MAX_DATA_ROWS) {
      throw new HttpError(400, "Invalid SQL row limit.");
    }
    checkQueryAbort(options.signal);
    return this.enqueue(async () => {
      checkQueryAbort(options.signal);
      const conn = await this.instance.connect();
      const rows: Record<string, unknown>[] = [];
      try {
        await this.readBounded<Record<string, unknown>>(
          conn,
          `SELECT * FROM query(${escapeSqlLiteral(sql)}) LIMIT ${options.maxRows}`,
          options,
          (row) => { rows.push(row); },
          () => validateReadOnlySql(conn, sql)
        );
        return rows;
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(400, "Analytical query could not be executed.");
      } finally {
        conn.closeSync();
      }
    });
  }

  async readOnlySql(sql: string, limit = 500): Promise<Record<string, unknown>[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_DATA_ROWS) {
      throw new HttpError(400, "Invalid SQL row limit.");
    }
    // Use a separate connection so session-local settings or functions cannot
    // affect later requests. All connections inherit the locked instance config.
    return this.enqueue(async () => {
      const conn = await this.instance.connect();
      const timer = setTimeout(() => conn.interrupt(), 8_000);
      try {
        await validateReadOnlySql(conn, sql);
        const reader = await conn.streamAndReadUntil(sql, limit);
        const rows = [];
        let bytes = 0;
        for (const row of reader.getRowObjectsJson().slice(0, limit)) {
          const value = normalizeJsonValue(row) as Record<string, unknown>;
          bytes += Buffer.byteLength(JSON.stringify(value));
          if (bytes > 8 * 1024 * 1024) throw new HttpError(400, "Query exceeds the response size limit.");
          rows.push(value);
        }
        return rows;
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(400, "Analytical query could not be executed.");
      } finally {
        clearTimeout(timer);
        conn.closeSync();
      }
    });
  }

  async validateConnectorSql(sql: string) {
    await this.enqueue(() => validateReadOnlySql(this.conn, sql));
  }

  private async initMetadataSchema(conn: DuckDBConnection): Promise<void> {
    await conn.run(`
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
        updated_at VARCHAR NOT NULL,
        instance_id VARCHAR
      );
      ALTER TABLE _bi_reports ADD COLUMN IF NOT EXISTS instance_id VARCHAR;

      CREATE TABLE IF NOT EXISTS _bi_bookmarks (
        id VARCHAR PRIMARY KEY,
        report_id VARCHAR NOT NULL,
        page_id VARCHAR NOT NULL,
        name VARCHAR NOT NULL,
        filters_json VARCHAR DEFAULT '[]',
        created_at VARCHAR NOT NULL,
        role_id VARCHAR
      );
      ALTER TABLE _bi_bookmarks ADD COLUMN IF NOT EXISTS role_id VARCHAR;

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
        created_at VARCHAR NOT NULL,
        revision BIGINT DEFAULT 1,
        instance_id UUID DEFAULT uuid()
      );
      ALTER TABLE _bi_alerts ADD COLUMN IF NOT EXISTS revision BIGINT DEFAULT 1;
      ALTER TABLE _bi_alerts ALTER COLUMN revision SET DEFAULT 1;
      ALTER TABLE _bi_alerts ADD COLUMN IF NOT EXISTS instance_id UUID DEFAULT uuid();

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

      CREATE TABLE IF NOT EXISTS _bi_embeds ${EMBED_COLUMNS};

      CREATE TABLE IF NOT EXISTS _bi_settings (
        key VARCHAR PRIMARY KEY,
        value_json VARCHAR NOT NULL,
        updated_at VARCHAR NOT NULL
      );
    `);

    await conn.run(
      "UPDATE _bi_reports SET instance_id = uuid()::VARCHAR WHERE instance_id IS NULL OR regexp_full_match(instance_id, ?)",
      [BLANK_REPORT_INSTANCE_PATTERN]
    );
    await conn.run("UPDATE _bi_alerts SET revision = 1 WHERE revision IS NULL");
    await conn.run("UPDATE _bi_alerts SET instance_id = uuid() WHERE instance_id IS NULL");
  }

  async persistRowsToTable(
    rawTableName: string,
    rows: Record<string, unknown>[],
    meta: { displayName?: string; sourceType: "query" | "upload" | "seed"; queryId?: string | null }
  ) {
    if (rows.length > MAX_DATA_ROWS) throw new HttpError(413, "Import exceeds the row limit.");
    return this.persistFile(rawTableName, rows.map((row) => JSON.stringify(row)).join("\n"), "json", meta);
  }

  async persistCsvToTable(
    rawTableName: string,
    csvContent: string,
    meta: { displayName?: string; sourceType: "upload" | "seed" }
  ) {
    return this.persistFile(rawTableName, csvContent, "csv", meta);
  }

  async persistParquetToTable(
    rawTableName: string,
    content: Uint8Array[],
    meta: { displayName?: string; sourceType: "upload" }
  ) {
    return this.persistFile(rawTableName, content, "parquet", meta);
  }

  private async persistFile(
    rawTableName: string,
    content: string | Uint8Array[],
    format: "json" | "csv" | "parquet",
    meta: { displayName?: string; sourceType: "query" | "upload" | "seed"; queryId?: string | null }
  ) {
    const bytes = typeof content === "string" ? Buffer.byteLength(content) : content.reduce((sum, item) => sum + item.byteLength, 0);
    if (bytes > 16 * 1024 * 1024) throw new HttpError(413, "Import exceeds the size limit.");
    const tableName = sanitizeIdentifier(rawTableName);
    const dir = fs.mkdtempSync(path.join(tmpdir(), "fair-bi-ingest-"));
    const inputs = typeof content === "string" ? [content] : content;
    const files: string[] = [];
    try {
      for (const input of inputs) {
        const file = path.join(dir, `${randomUUID()}.${format}`);
        fs.writeFileSync(file, input, { mode: 0o600, flag: "wx" });
        files.push(file);
      }
      const instance = await DuckDBInstance.create(":memory:", {
        ...lockedDuckDBOptions,
        enable_external_access: "true",
      });
      const conn = await instance.connect();
      const timer = setTimeout(() => conn.interrupt(), 8_000);
      try {
        await conn.run(`SET allowed_paths = [${files.map(escapeSqlLiteral).join(", ")}]`);
        await conn.run("SET enable_external_access = false");
        await conn.run("SET lock_configuration = true");
        const source = format === "csv" ? "read_csv(?, header=true, normalize_names=true)"
          : format === "parquet" ? `read_parquet([${files.map(() => "?").join(", ")}], union_by_name=true)` : "read_json(?, format='newline_delimited')";
        const result = content === ""
          ? await conn.runAndReadAll('SELECT NULL::VARCHAR AS "_empty" WHERE FALSE')
          : await conn.streamAndReadAll(`SELECT * FROM ${source} LIMIT ${MAX_DATA_ROWS + 1}`, files);
        return await this.storeImportedRows(tableName, result, meta);
      } finally {
        clearTimeout(timer);
        conn.closeSync();
        instance.closeSync();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  async storeImportedRows(
    rawTableName: string,
    result: DuckDBResultReader,
    meta: { displayName?: string; sourceType: "query" | "upload" | "seed"; queryId?: string | null }
  ) {
    const tableName = sanitizeIdentifier(rawTableName);
    const qTable = quoteIdent(tableName);
    const rowCount = result.currentRowCount;
    if (rowCount > MAX_DATA_ROWS || result.columnCount > 128) {
      throw new HttpError(413, "Import exceeds the row or column limit.");
    }
    const columns = result.deduplicatedColumnNames().map((name, i) => {
      const type = result.columnType(i).toString();
      // Primitive type spellings come from DuckDB. Structured values are
      // transferred as JSON text, so field names never become SQL syntax.
      const simple = /^(?:[A-Z][A-Z0-9_ ]{0,40}|DECIMAL\(\d{1,2},\s*\d{1,2}\))$/.test(type) && type !== "NULL";
      return { name, type: simple ? type : "VARCHAR", simple };
    });
    const sqlColumns = columns.map((column) =>
      `"${column.name.replaceAll('"', '""')}" ${column.type}`).join(", ");
    const rows = result.getRows();
    const normalized = columns.every((column) => column.simple) ? null : result.getRowsJson();
    await this.enqueue(async () => {
      await this.conn.run("BEGIN");
      try {
        await this.conn.run(`CREATE OR REPLACE TABLE ${qTable} (${sqlColumns})`);
        const appender = await this.conn.createAppender(tableName);
        try {
          for (let i = 0; i < rows.length; i++) {
            rows[i].forEach((value, j) => {
              if (value === null) appender.appendNull();
              else if (columns[j].simple) appender.appendValue(value, result.columnType(j));
              else appender.appendVarchar(JSON.stringify(normalized?.[i][j]));
            });
            appender.endRow();
          }
        } finally {
          appender.closeSync();
        }
        await this.conn.run("COMMIT");
      } catch (err) {
        await this.conn.run("ROLLBACK");
        throw err;
      }
      const schema = columns.map(({ name, type }) => ({ name, type, nullable: true }));
      const displayName = meta.displayName ?? tableName.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
      await this.metadataConn.run(
        "INSERT OR REPLACE INTO _bi_datasets (name, display_name, source_type, query_id, row_count, columns_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [tableName, displayName, meta.sourceType, meta.queryId ?? null, rowCount, JSON.stringify(schema), new Date().toISOString()]
      );
    });
    return { tableName, rowCount, columns: columns.map(({ name, type }) => ({ name, type, nullable: true })) };
  }

  async datasetExport(tableName: string) {
    const table = quoteIdent(tableName);
    const columns = (await this.describeTable(tableName)).map((column) => column.name);
    const count = await this.queryOne<{ rows: number }>(`SELECT COUNT(*) AS rows FROM ${table}`);
    if (Number(count?.rows ?? 0) > MAX_DATA_ROWS) throw new HttpError(413, "Dataset exceeds the export row limit.");
    const instance = this.instance;
    async function* rows() {
      const conn = await instance.connect();
      const timer = setTimeout(() => conn.interrupt(), 10_000);
      try {
        const result = await conn.stream(`SELECT * FROM ${table} LIMIT ${MAX_DATA_ROWS}`);
        yield* result.yieldRowObjectJson();
      } finally {
        clearTimeout(timer);
        conn.closeSync();
      }
    }
    return { columns, rows: rows() };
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
    await this.metadataExec(`DELETE FROM _bi_datasets WHERE name = ${escapeSqlLiteral(tableName)}`);
    await this.metadataExec(
      `DELETE FROM _bi_relationships WHERE from_table = ${escapeSqlLiteral(tableName)} OR to_table = ${escapeSqlLiteral(tableName)}`
    );
  }

  async listUserTables(): Promise<string[]> {
    const rows = await this.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'main' AND NOT starts_with(table_name, '_bi_') ORDER BY table_name`
    );
    return rows.map((r) => r.table_name);
  }

  close(): void {
    try {
      this.conn?.closeSync();
      this.instance?.closeSync();
      this.metadataConn?.closeSync();
      this.metadataInstance?.closeSync();
    } catch {
      // ignore
    }
  }
}
