import { useEffect, useId, useState } from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Database,
  Download,
  FileSpreadsheet,
  Lock,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Terminal,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type { ColumnProfile, ConnectorType, DataConnector, DatasetTable, TableColumn } from "@shared/types";
import { api } from "@web/lib/api";
import { errorMessage } from "@web/lib/errors";
import type { NotifyFn } from "@web/lib/toast";
import { ConfirmButton } from "./ConfirmButton";

interface DataExplorerProps {
  datasets: DatasetTable[];
  onDataChanged: () => void;
  onNotify: NotifyFn;
}

const CONNECTOR_LABELS: Record<ConnectorType, { label: string; hint: string }> = {
  postgres: { label: "PostgreSQL", hint: "postgresql://user:pass@host:5432/db" },
  mysql: { label: "MySQL", hint: "mysql://user:pass@host:3306/db" },
  s3_parquet: { label: "S3 / R2 / MinIO Parquet", hint: "s3://my-bucket/events/*.parquet" },
  parquet_url: { label: "HTTP Parquet URL", hint: "https://example.com/data.parquet" },
  http_json: { label: "REST JSON API", hint: "https://api.example.com/v1/metrics" },
  http_csv: { label: "Remote CSV URL", hint: "https://example.com/export.csv" },
};

export function DataExplorer({ datasets, onDataChanged, onNotify }: DataExplorerProps) {
  const uid = useId();
  const [section, setSection] = useState<"tables" | "connectors">("tables");
  const [selectedTable, setSelectedTable] = useState<string>("");
  const [rows, setRows] = useState<Record<string, unknown>[]>([]);
  const [columns, setColumns] = useState<TableColumn[]>([]);
  const [profile, setProfile] = useState<ColumnProfile[]>([]);
  const [totalRows, setTotalRows] = useState(0);
  const [search, setSearch] = useState("");
  const [sortBy, setSortBy] = useState("");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(false);
  const [rowsError, setRowsError] = useState<string | null>(null);
  const [connectorsError, setConnectorsError] = useState<string | null>(null);

  // Import panel
  const [showImport, setShowImport] = useState(false);
  const [importName, setImportName] = useState("");
  const [importFormat, setImportFormat] = useState<"csv" | "json">("csv");
  const [importContent, setImportContent] = useState("");
  const [importing, setImporting] = useState(false);

  // SQL Scratchpad
  const [showSql, setShowSql] = useState(false);
  const [sqlText, setSqlText] = useState(
    "SELECT region, COUNT(*) AS orders, ROUND(SUM(revenue), 2) AS revenue\nFROM sales_enriched\nGROUP BY region\nORDER BY revenue DESC"
  );
  const [sqlResult, setSqlResult] = useState<{
    columns: string[];
    rows: Record<string, unknown>[];
    totalRows: number;
    durationMs: number;
  } | null>(null);
  const [sqlError, setSqlError] = useState<string | null>(null);
  const [runningSql, setRunningSql] = useState(false);

  // External Connectors state
  const [connectors, setConnectors] = useState<DataConnector[]>([]);
  const [conName, setConName] = useState("");
  const [conType, setConType] = useState<ConnectorType>("postgres");
  const [conTarget, setConTarget] = useState("");
  const [conUrl, setConUrl] = useState("");
  const [conQuery, setConQuery] = useState("SELECT * FROM orders LIMIT 1000");
  const [conRegion, setConRegion] = useState("us-east-1");
  const [conEndpoint, setConEndpoint] = useState("");
  const [conAccessKey, setConAccessKey] = useState("");
  const [conSecretKey, setConSecretKey] = useState("");
  const [conJsonPath, setConJsonPath] = useState("");
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [creatingConnector, setCreatingConnector] = useState(false);

  const pageSize = 50;

  const loadConnectors = async () => {
    const res = await api.listConnectors();
    setConnectors(res.connectors);
    setConnectorsError(null);
  };

  useEffect(() => {
    loadConnectors().catch((err) => {
      setConnectorsError(errorMessage(err, "Failed to load external connectors."));
    });
  }, []);

  useEffect(() => {
    if ((!selectedTable || !datasets.some((d) => d.name === selectedTable)) && datasets.length > 0) {
      setSelectedTable(datasets[0].name);
    }
  }, [datasets, selectedTable]);

  useEffect(() => {
    if (!selectedTable) return;
    let cancelled = false;
    setLoading(true);
    setRowsError(null);
    api
      .getDatasetRows(selectedTable, {
        limit: pageSize,
        offset: page * pageSize,
        search,
        sortBy: sortBy || undefined,
        sortDir,
      })
      .then((res) => {
        if (!cancelled) {
          setRows(res.rows);
          setColumns(res.columns);
          setTotalRows(res.totalRows);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setRowsError(errorMessage(err, `Failed to load rows for "${selectedTable}".`));
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedTable, page, search, sortBy, sortDir]);

  useEffect(() => {
    if (!selectedTable) return;
    let cancelled = false;
    api
      .getDatasetProfile(selectedTable)
      .then((res) => {
        if (!cancelled) setProfile(res.profile);
      })
      .catch((err) => {
        if (!cancelled) {
          setProfile([]);
          onNotify(errorMessage(err, `Failed to profile table "${selectedTable}"`), "error");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedTable, onNotify]);

  const handleRunSql = async () => {
    setRunningSql(true);
    setSqlError(null);
    try {
      const res = await api.runSql(sqlText);
      setSqlResult(res);
    } catch (err) {
      setSqlError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningSql(false);
    }
  };

  const handleFileUpload = (file: File) => {
    const ext = file.name.toLowerCase().endsWith(".json") ? "json" : "csv";
    setImportFormat(ext);
    if (!importName) {
      setImportName(file.name.replace(/\.(csv|json)$/i, "").replace(/[^a-zA-Z0-9_]+/g, "_"));
    }
    const reader = new FileReader();
    reader.onload = () => setImportContent(String(reader.result ?? ""));
    reader.readAsText(file);
  };

  const handleImportSubmit = async () => {
    if (!importName.trim() || !importContent.trim()) {
      onNotify("Provide both a table name and CSV/JSON content.", "error");
      return;
    }
    setImporting(true);
    try {
      const res = await api.importDataset({
        name: importName.trim(),
        format: importFormat,
        content: importContent,
      });
      onDataChanged();
      setSelectedTable(res.tableName);
      setShowImport(false);
      setImportName("");
      setImportContent("");
      onNotify(`Imported ${res.rowCount} rows into DuckDB table "${res.tableName}"`, "success");
    } catch (err) {
      onNotify(errorMessage(err, "Import failed"), "error");
    } finally {
      setImporting(false);
    }
  };

  const handleCreateConnector = async () => {
    if (creatingConnector || !conName.trim()) return;
    setCreatingConnector(true);
    const config: Record<string, unknown> = {};
    if (conType === "postgres" || conType === "mysql") {
      config.connectionString = conUrl;
      config.query = conQuery;
    } else if (conType === "s3_parquet") {
      config.s3Uri = conUrl;
      config.region = conRegion;
      if (conEndpoint) config.endpoint = conEndpoint;
      if (conAccessKey) config.accessKeyId = conAccessKey;
      if (conSecretKey) config.secretAccessKey = conSecretKey;
    } else {
      config.url = conUrl;
      if (conType === "http_json" && conJsonPath) config.jsonPath = conJsonPath;
    }

    try {
      const { connector } = await api.createConnector({
        name: conName.trim(),
        type: conType,
        targetTable: conTarget.trim() || conName.trim(),
        config,
      });
      setConName("");
      setConTarget("");
      setConUrl("");
      setConEndpoint("");
      setConAccessKey("");
      setConSecretKey("");
      setConnectors((current) => [connector, ...current.filter((item) => item.id !== connector.id)]);
      onNotify("External connector saved", "success");
    } catch (err) {
      onNotify(errorMessage(err, "Failed to save connector"), "error");
    } finally {
      setCreatingConnector(false);
    }
  };

  const handleSyncConnector = async (id: string) => {
    setSyncingId(id);
    try {
      const res = await api.syncConnector(id);
      // The sync succeeded; a list refresh failure must not report it as failed
      // or skip refreshing the dataset catalog.
      await loadConnectors().catch(() => {});
      onDataChanged();
      onNotify(`Synced ${res.rowCount} rows into DuckDB table "${res.connector.targetTable}" in ${res.durationMs} ms`, "success");
    } catch (err) {
      await loadConnectors().catch(() => {});
      onNotify(errorMessage(err, "Connector sync failed"), "error");
    } finally {
      setSyncingId(null);
    }
  };

  const handleDeleteConnector = async (id: string) => {
    try {
      await api.deleteConnector(id);
      await loadConnectors().catch(() => {});
      onNotify("Deleted connector", "success");
    } catch (err) {
      onNotify(errorMessage(err, "Failed to delete connector"), "error");
    }
  };

  const handleDeleteDataset = async (name: string) => {
    try {
      await api.deleteDataset(name);
      onDataChanged();
      onNotify(`Dropped DuckDB table "${name}"`, "success");
    } catch (err) {
      onNotify(errorMessage(err, "Failed to drop table"), "error");
    }
  };

  const activeDs = datasets.find((d) => d.name === selectedTable);
  const totalPages = Math.max(1, Math.ceil(totalRows / pageSize));

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Sub-navigation: DuckDB Tables | External Connectors */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E4E8E0] bg-white px-4 py-2 sm:px-5">
        <div className="flex items-center gap-1 rounded-full border border-[#E4E8E0] bg-[#F6F7F5] p-1">
          <button
            type="button"
            onClick={() => setSection("tables")}
            className={`pressable inline-flex items-center gap-1.5 rounded-full px-3.5 py-1 text-[12px] font-semibold ${
              section === "tables" ? "bg-[#111813] text-white" : "text-[#515D54]"
            }`}
          >
            <Database className="h-3.5 w-3.5" aria-hidden="true" /> DuckDB Tables ({datasets.length})
          </button>
          <button
            type="button"
            onClick={() => setSection("connectors")}
            className={`pressable inline-flex items-center gap-1.5 rounded-full px-3.5 py-1 text-[12px] font-semibold ${
              section === "connectors" ? "bg-[#111813] text-white" : "text-[#515D54]"
            }`}
          >
            <Plug className="h-3.5 w-3.5" aria-hidden="true" /> External Connectors ({connectors.length})
          </button>
        </div>

        {section === "tables" && (
          <div className="flex items-center gap-2">
            <button
              type="button"
              aria-expanded={showImport}
              onClick={() => setShowImport((v) => !v)}
              className="pressable tap-pill inline-flex items-center gap-1.5 rounded-full bg-[#9FE870] px-3 py-1.5 text-[12px] font-bold text-[#122B05] hover:bg-[#8FDE5D]"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" /> Import CSV/JSON
            </button>
          </div>
        )}
      </div>

      {section === "connectors" ? (
        /* === EXTERNAL CONNECTORS WORKSPACE === */
        <div className="min-h-0 flex-1 overflow-y-auto p-4 pb-24 sm:p-5 md:pb-6">
          <div className="mx-auto grid max-w-6xl gap-5 lg:grid-cols-12">
            {/* Create Connector Form */}
            <div className="rounded-2xl border border-[#E4E8E0] bg-white p-5 lg:col-span-5">
              <div className="mb-3 flex items-center gap-2">
                <span className="flex h-8 w-8 items-center justify-center rounded-full bg-[#E5F7D4] text-[#163300]">
                  <Plug className="h-4 w-4" aria-hidden="true" />
                </span>
                <div>
                  <h2 className="text-[15px] font-bold text-[#111813]">Add External Connector</h2>
                  <p className="text-[11px] text-[#5E6961]">Sync external warehouses &amp; files into DuckDB</p>
                </div>
              </div>

              <div className="space-y-3 text-[12px]">
                <div>
                  <label htmlFor={`${uid}-con-type`} className="mb-1 block text-[11px] font-semibold text-[#515D54]">
                    Source Type
                  </label>
                  <select
                    id={`${uid}-con-type`}
                    value={conType}
                    onChange={(e) => setConType(e.target.value as ConnectorType)}
                    className="w-full rounded-lg border border-[#E4E8E0] bg-[#F8F9F7] px-3 py-2 font-medium"
                  >
                    {(Object.keys(CONNECTOR_LABELS) as ConnectorType[]).map((k) => (
                      <option key={k} value={k}>
                        {CONNECTOR_LABELS[k].label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div>
                    <label htmlFor={`${uid}-con-name`} className="mb-1 block text-[11px] font-semibold text-[#515D54]">
                      Connector Name
                    </label>
                    <input
                      id={`${uid}-con-name`}
                      value={conName}
                      onChange={(e) => setConName(e.target.value)}
                      placeholder="e.g. Prod Postgres Orders"
                      className="w-full rounded-lg border border-[#E4E8E0] bg-[#F8F9F7] px-3 py-1.5"
                    />
                  </div>
                  <div>
                    <label htmlFor={`${uid}-con-target`} className="mb-1 block text-[11px] font-semibold text-[#515D54]">
                      Target DuckDB Table
                    </label>
                    <input
                      id={`${uid}-con-target`}
                      value={conTarget}
                      onChange={(e) => setConTarget(e.target.value)}
                      placeholder="e.g. pg_orders"
                      className="w-full rounded-lg border border-[#E4E8E0] bg-[#F8F9F7] px-3 py-1.5 font-mono-code"
                    />
                  </div>
                </div>

                <div>
                  <label htmlFor={`${uid}-con-url`} className="mb-1 block text-[11px] font-semibold text-[#515D54]">
                    {conType === "postgres" || conType === "mysql"
                      ? "Connection String"
                      : conType === "s3_parquet"
                        ? "S3 Parquet URI"
                        : "Endpoint URL"}
                  </label>
                  <input
                    id={`${uid}-con-url`}
                    value={conUrl}
                    autoComplete="off"
                    onChange={(e) => setConUrl(e.target.value)}
                    placeholder={CONNECTOR_LABELS[conType].hint}
                    className="w-full rounded-lg border border-[#E4E8E0] bg-[#F8F9F7] px-3 py-1.5 font-mono-code text-[11px]"
                  />
                </div>

                {(conType === "postgres" || conType === "mysql") && (
                  <div>
                    <label htmlFor={`${uid}-con-query`} className="mb-1 block text-[11px] font-semibold text-[#515D54]">
                      Source SQL Query
                    </label>
                    <textarea
                      id={`${uid}-con-query`}
                      value={conQuery}
                      onChange={(e) => setConQuery(e.target.value)}
                      rows={3}
                      className="w-full rounded-xl border border-[#E4E8E0] bg-[#F8F9F7] p-2.5 font-mono-code text-[11px]"
                    />
                  </div>
                )}

                {conType === "http_json" && (
                  <div>
                    <label htmlFor={`${uid}-con-jsonpath`} className="mb-1 block text-[11px] font-semibold text-[#515D54]">
                      Optional JSON Array Dot-Path
                    </label>
                    <input
                      id={`${uid}-con-jsonpath`}
                      value={conJsonPath}
                      onChange={(e) => setConJsonPath(e.target.value)}
                      placeholder="e.g. data.items (leave empty for root)"
                      className="w-full rounded-lg border border-[#E4E8E0] bg-[#F8F9F7] px-3 py-1.5 font-mono-code text-[11px]"
                    />
                  </div>
                )}

                {conType === "s3_parquet" && (
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      aria-label="S3 region"
                      value={conRegion}
                      onChange={(e) => setConRegion(e.target.value)}
                      placeholder="Region (us-east-1)"
                      className="rounded-lg border border-[#E4E8E0] bg-[#F8F9F7] px-2.5 py-1.5 font-mono-code text-[11px]"
                    />
                    <input
                      aria-label="Custom S3 endpoint"
                      value={conEndpoint}
                      onChange={(e) => setConEndpoint(e.target.value)}
                      placeholder="Custom endpoint (R2/MinIO)"
                      className="rounded-lg border border-[#E4E8E0] bg-[#F8F9F7] px-2.5 py-1.5 font-mono-code text-[11px]"
                    />
                    <input
                      aria-label="Access Key ID"
                      value={conAccessKey}
                      onChange={(e) => setConAccessKey(e.target.value)}
                      placeholder="Access Key ID"
                      className="rounded-lg border border-[#E4E8E0] bg-[#F8F9F7] px-2.5 py-1.5 font-mono-code text-[11px]"
                    />
                    <input
                      aria-label="Secret Access Key"
                      type="password"
                      value={conSecretKey}
                      onChange={(e) => setConSecretKey(e.target.value)}
                      placeholder="Secret Access Key"
                      className="rounded-lg border border-[#E4E8E0] bg-[#F8F9F7] px-2.5 py-1.5 font-mono-code text-[11px]"
                    />
                  </div>
                )}

                <button
                  type="button"
                  disabled={creatingConnector}
                  onClick={handleCreateConnector}
                  className="pressable inline-flex w-full items-center justify-center gap-1.5 rounded-full bg-[#111813] py-2 font-semibold text-white hover:bg-[#163300] disabled:opacity-60"
                >
                  <Plus className="h-4 w-4" aria-hidden="true" /> {creatingConnector ? "Saving..." : "Save Connector"}
                </button>
              </div>
            </div>

            {/* Configured Connectors List */}
            <div className="rounded-2xl border border-[#E4E8E0] bg-white p-5 lg:col-span-7">
              <h2 className="mb-3 text-[15px] font-bold text-[#111813]">Configured Data Sources</h2>
              {connectorsError && (
                <p role="alert" className="mb-3 rounded-xl border border-[#F5C2C0] bg-[#FFF5F5] px-3 py-2 text-[12px] text-[#B42318]">
                  {connectorsError}
                </p>
              )}
              {connectors.length === 0 ? (
                <div className="rounded-xl bg-[#F6F7F5] p-6 text-center text-[13px] text-[#5E6961]">
                  No external connectors yet. Configure Postgres, MySQL, S3/R2 Parquet, or REST JSON APIs on the left.
                </div>
              ) : (
                <div className="space-y-3">
                  {connectors.map((c) => (
                    <div
                      key={c.id}
                      className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-[#E4E8E0] bg-[#FAFBF9] p-3.5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          {c.lastStatus === "success" ? (
                            <CheckCircle2 className="h-4 w-4 text-[#3B7A57]" aria-hidden="true" />
                          ) : c.lastStatus === "error" ? (
                            <AlertCircle className="h-4 w-4 text-[#B42318]" aria-hidden="true" />
                          ) : (
                            <Plug className="h-4 w-4 text-[#5E6961]" aria-hidden="true" />
                          )}
                          <span className="text-[13px] font-semibold text-[#111813]">{c.name}</span>
                          <span className="rounded-full bg-[#E5F7D4] px-2 py-0.5 font-mono-code text-[10px] font-semibold text-[#163300]">
                            {c.type}
                          </span>
                        </div>
                        <div className="mt-1 font-mono-code text-[11px] text-[#515D54]">
                          → DuckDB table: <strong>{c.targetTable}</strong>
                          {c.lastRowCount != null && ` · ${c.lastRowCount.toLocaleString()} rows`}
                        </div>
                        {(() => {
                          const cfg = c.config ?? {};
                          const origin = [cfg.url, cfg.endpoint, cfg.s3Uri, cfg.connectionOrigin]
                            .find((value): value is string => typeof value === "string" && value.length > 0);
                          if (!origin && !cfg.hasSecret) return null;
                          return (
                            <div className="mt-1 inline-flex items-center gap-1 rounded-full bg-[#F1F3EE] px-2 py-0.5 font-mono-code text-[10px] text-[#515D54]">
                              {Boolean(cfg.hasSecret) && <Lock className="h-2.5 w-2.5 shrink-0 text-[#3B7A57]" aria-hidden="true" />}
                              <span className="truncate">{origin ? `${origin}/•••` : "Encrypted destination"}</span>
                            </div>
                          );
                        })()}
                        {c.lastError && <div className="mt-1 text-[11px] text-[#B42318]">{c.lastError}</div>}
                      </div>

                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={syncingId === c.id}
                          onClick={() => handleSyncConnector(c.id)}
                          className="pressable inline-flex items-center gap-1 rounded-full bg-[#9FE870] px-3 py-1.5 text-[11px] font-bold text-[#122B05] hover:bg-[#8FDE5D] disabled:opacity-60"
                        >
                          <RefreshCw className={`h-3 w-3 ${syncingId === c.id ? "animate-spin" : ""}`} aria-hidden="true" />
                          {syncingId === c.id ? "Syncing..." : "Sync Now"}
                        </button>
                        <ConfirmButton
                          ariaLabel={`Delete connector ${c.name}`}
                          confirmTitle={`Delete connector "${c.name}"?`}
                          confirmDescription="Saved sync credentials for this connector will be removed."
                          confirmLabel="Delete"
                          onConfirm={() => handleDeleteConnector(c.id)}
                          className="tap-target flex h-7 w-7 items-center justify-center rounded-full border border-[#E4E8E0] bg-white text-[#5E6961] hover:text-[#B42318]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </ConfirmButton>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      ) : (
        /* === DUCKDB TABLES WORKSPACE (Responsive mobile + desktop) === */
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          {/* Mobile Table Selector */}
          <div className="flex items-center gap-2 border-b border-[#E4E8E0] bg-[#FAFBF9] px-4 py-2 md:hidden">
            <Database className="h-4 w-4 shrink-0 text-[#3B7A57]" aria-hidden="true" />
            <select
              aria-label="Select DuckDB table"
              value={selectedTable}
              onChange={(e) => {
                setSelectedTable(e.target.value);
                setPage(0);
              }}
              className="min-w-0 flex-1 rounded-full border border-[#E4E8E0] bg-white px-3 py-1.5 text-[13px] font-semibold text-[#111813]"
            >
              {datasets.map((ds) => (
                <option key={ds.name} value={ds.name}>
                  {ds.displayName} ({ds.rowCount} rows)
                </option>
              ))}
            </select>
          </div>

          {/* Desktop Left Catalog */}
          <aside className="hidden w-72 shrink-0 flex-col border-r border-[#E4E8E0] bg-white md:flex">
            <div className="flex-1 space-y-1 overflow-y-auto p-2.5">
              {datasets.map((ds) => {
                const active = ds.name === selectedTable;
                const selectTable = () => {
                  setSelectedTable(ds.name);
                  setPage(0);
                  setSearch("");
                  setSortBy("");
                };
                return (
                  <div
                    key={ds.name}
                    role="button"
                    tabIndex={0}
                    aria-current={active ? "true" : undefined}
                    onClick={selectTable}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        selectTable();
                      }
                    }}
                    className={`group flex cursor-pointer items-start justify-between gap-2 rounded-xl px-3 py-2.5 transition-colors ${
                      active ? "bg-[#111813] text-white" : "text-[#111813] hover:bg-[#F1F3EE]"
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <Database className={`h-3.5 w-3.5 shrink-0 ${active ? "text-[#9FE870]" : "text-[#3B7A57]"}`} aria-hidden="true" />
                        <span className="truncate text-[13px] font-semibold">{ds.displayName}</span>
                      </div>
                      <div className={`mt-1 flex items-center gap-2 text-[11px] ${active ? "text-white/75" : "text-[#5E6961]"}`}>
                        <span className="truncate font-mono-code">{ds.name}</span>
                        <span className="tabular-nums">· {ds.rowCount}</span>
                      </div>
                    </div>
                    <div className="flex items-center gap-1">
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
                          active
                            ? "bg-white/15 text-[#C9F84A]"
                            : ds.sourceType === "query"
                              ? "bg-[#E5F7D4] text-[#163300]"
                              : ds.sourceType === "upload"
                                ? "bg-[#E0F0FF] text-[#0B3359]"
                                : "bg-[#F1F3EE] text-[#515D54]"
                        }`}
                      >
                        {ds.sourceType}
                      </span>
                      <ConfirmButton
                        ariaLabel={`Drop DuckDB table ${ds.name}`}
                        title="Drop table"
                        confirmTitle={`Drop table "${ds.name}"?`}
                        confirmDescription="This permanently drops the DuckDB table and all its rows."
                        confirmLabel="Drop Table"
                        onConfirm={() => handleDeleteDataset(ds.name)}
                        className="touch-visible rounded-full p-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 focus:opacity-100 hover:text-[#F04438]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </ConfirmButton>
                    </div>
                  </div>
                );
              })}
            </div>
          </aside>

          {/* Main Table Inspector */}
          <div className="flex min-w-0 flex-1 flex-col">
            {showImport && (
              <div className="fair-disclosure border-b border-[#E4E8E0] bg-[#FAFBF9] p-4 sm:p-5">
                <div className="mb-3 flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <FileSpreadsheet className="h-4 w-4 text-[#163300]" aria-hidden="true" />
                    <h3 className="text-[14px] font-semibold text-[#111813]">Import CSV or JSON into DuckDB</h3>
                  </div>
                  <button
                    type="button"
                    aria-label="Close import panel"
                    onClick={() => setShowImport(false)}
                    className="pressable text-[#515D54]"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="grid gap-2.5 sm:grid-cols-3">
                  <input
                    aria-label="New table name"
                    value={importName}
                    onChange={(e) => setImportName(e.target.value)}
                    placeholder="Table name (e.g. q4_targets)"
                    className="rounded-lg border border-[#E4E8E0] bg-white px-3 py-1.5 text-[13px]"
                  />
                  <div className="flex items-center gap-2">
                    {(["csv", "json"] as const).map((fmt) => (
                      <button
                        key={fmt}
                        type="button"
                        onClick={() => setImportFormat(fmt)}
                        className={`pressable flex-1 rounded-full py-1.5 text-[12px] font-semibold uppercase ${
                          importFormat === fmt
                            ? "bg-[#111813] text-white"
                            : "border border-[#E4E8E0] bg-white text-[#515D54]"
                        }`}
                      >
                        {fmt}
                      </button>
                    ))}
                  </div>
                  <label className="pressable flex cursor-pointer items-center justify-center gap-2 rounded-full border border-dashed border-[#CFD6CA] bg-white px-3 py-1.5 text-[12px] font-semibold text-[#111813] hover:border-[#163300]">
                    <Upload className="h-3.5 w-3.5" aria-hidden="true" /> Choose file
                    <input
                      type="file"
                      accept=".csv,.json"
                      className="sr-only"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) handleFileUpload(f);
                      }}
                    />
                  </label>
                </div>

                <textarea
                  aria-label="CSV or JSON data payload"
                  value={importContent}
                  onChange={(e) => setImportContent(e.target.value)}
                  rows={4}
                  placeholder={
                    importFormat === "csv"
                      ? "month,region,target\n2026-01,North America,42000"
                      : '[{"month":"2026-01","region":"North America","target":42000}]'
                  }
                  className="mt-3 w-full rounded-xl border border-[#E4E8E0] bg-white p-3 font-mono-code text-[12px]"
                />

                <div className="mt-3 flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setShowImport(false)}
                    className="pressable rounded-full px-3.5 py-1.5 text-[12px] font-semibold text-[#515D54]"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={importing}
                    onClick={handleImportSubmit}
                    className="pressable rounded-full bg-[#9FE870] px-4 py-1.5 text-[12px] font-bold text-[#122B05]"
                  >
                    {importing ? "Ingesting..." : "Ingest Table"}
                  </button>
                </div>
              </div>
            )}

            {/* Search + SQL + Export Bar */}
            <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[#E4E8E0] bg-white px-4 py-2.5 sm:px-5">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h1 className="truncate text-[15px] font-bold text-[#111813]">{activeDs?.displayName ?? selectedTable}</h1>
                  <span className="hidden rounded-full bg-[#F1F3EE] px-2 py-0.5 font-mono-code text-[11px] text-[#515D54] sm:inline-flex">
                    {selectedTable}
                  </span>
                </div>
                <p className="text-[11px] text-[#5E6961] tabular-nums">
                  {totalRows.toLocaleString()} rows · {columns.length} columns
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                <button
                  type="button"
                  aria-expanded={showSql}
                  onClick={() => setShowSql((v) => !v)}
                  className={`pressable tap-pill inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[12px] font-semibold ${
                    showSql ? "border-[#111813] bg-[#111813] text-white" : "border-[#E4E8E0] bg-white text-[#111813]"
                  }`}
                >
                  <Terminal className="h-3.5 w-3.5" aria-hidden="true" /> SQL
                </button>
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#5E6961]" aria-hidden="true" />
                  <input
                    aria-label="Filter rows in table"
                    value={search}
                    onChange={(e) => {
                      setSearch(e.target.value);
                      setPage(0);
                    }}
                    placeholder="Search..."
                    className="w-36 rounded-full border border-[#E4E8E0] bg-[#F8F9F7] py-1.5 pl-8 pr-3 text-[12px] sm:w-48"
                  />
                </div>
                {selectedTable && (
                  <a
                    href={`/api/datasets/${encodeURIComponent(selectedTable)}/export?format=csv`}
                    className="pressable tap-pill inline-flex items-center gap-1 rounded-full border border-[#E4E8E0] bg-white px-3 py-1.5 text-[12px] font-semibold text-[#111813] hover:bg-[#F1F3EE]"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" /> CSV
                  </a>
                )}
              </div>
            </div>

            {showSql && (
              <div className="fair-disclosure border-b border-[#E4E8E0] bg-[#FAFBF9] p-4">
                <div className="mb-2 flex items-center justify-between">
                  <label htmlFor={`${uid}-sql`} className="text-[12px] font-semibold text-[#111813]">
                    DuckDB Read-Only SQL Inspector
                  </label>
                  <button
                    type="button"
                    disabled={runningSql}
                    onClick={handleRunSql}
                    className="pressable inline-flex items-center gap-1.5 rounded-full bg-[#9FE870] px-3.5 py-1 text-[11px] font-bold text-[#122B05]"
                  >
                    <Play className="h-3 w-3 fill-current" aria-hidden="true" /> {runningSql ? "Running..." : "Run SQL"}
                  </button>
                </div>
                <textarea
                  id={`${uid}-sql`}
                  value={sqlText}
                  onChange={(e) => setSqlText(e.target.value)}
                  rows={3}
                  className="w-full rounded-xl border border-[#E4E8E0] bg-white p-2.5 font-mono-code text-[12px]"
                />
                {sqlError && (
                  <div role="alert" className="mt-2 rounded-lg border border-[#F5C2C0] bg-[#FFF5F5] px-3 py-1.5 text-[11px] text-[#B42318]">
                    {sqlError}
                  </div>
                )}
                {sqlResult && (
                  <div className="mt-2.5">
                    <div className="mb-1.5 text-[11px] font-medium text-[#515D54] tabular-nums">
                      {sqlResult.totalRows} rows returned in {sqlResult.durationMs} ms
                    </div>
                    <div className="max-h-40 overflow-auto rounded-xl border border-[#E4E8E0] bg-white">
                      <table className="w-full border-collapse text-left text-[11px] tabular-nums">
                        <thead className="sticky top-0 bg-[#F6F7F5]">
                          <tr>
                            {sqlResult.columns.map((c) => (
                              <th key={c} className="border-b border-[#E4E8E0] px-2.5 py-1.5 font-semibold">
                                {c}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#F1F3EE]">
                          {sqlResult.rows.slice(0, 50).map((row, idx) => (
                            <tr key={idx}>
                              {sqlResult.columns.map((c) => (
                                <td key={c} className="whitespace-nowrap px-2.5 py-1 text-[#111813]">
                                  {row[c] == null ? <span className="text-[#6B756E]">null</span> : String(row[c])}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Column Profiling Strip */}
            {profile.length > 0 && (
              <div className="no-scrollbar flex gap-2.5 overflow-x-auto border-b border-[#E4E8E0] bg-[#FAFBF9] px-4 py-2.5 sm:px-5">
                {profile.map((col) => (
                  <div
                    key={col.name}
                    className="min-w-[152px] shrink-0 rounded-xl border border-[#E4E8E0] bg-white px-3 py-2 text-[11px]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-semibold text-[#111813]">{col.name}</span>
                      <span className="rounded bg-[#F1F3EE] px-1.5 py-0.5 font-mono-code text-[10px] text-[#515D54]">
                        {col.type}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-[#5E6961] tabular-nums">
                      <span>{col.distinctCount} dist</span>
                      <span>{col.nullCount} null</span>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Paginated Data Table */}
            <div className="min-h-0 flex-1 overflow-auto p-4 sm:p-5">
              {rowsError && (
                <div role="alert" className="mb-3 rounded-xl border border-[#F5C2C0] bg-[#FFF5F5] px-3.5 py-2.5 text-[12px] text-[#B42318]">
                  {rowsError}
                </div>
              )}
              <div className="overflow-auto rounded-2xl border border-[#E4E8E0] bg-white">
                <table className="w-full border-collapse text-left text-[12px] tabular-nums">
                  <thead className="sticky top-0 bg-[#F6F7F5]">
                    <tr>
                      {columns.map((col) => (
                        <th
                          key={col.name}
                          scope="col"
                          aria-sort={
                            sortBy === col.name ? (sortDir === "asc" ? "ascending" : "descending") : "none"
                          }
                          className="select-none whitespace-nowrap border-b border-[#E4E8E0] px-3 py-2 font-semibold text-[#111813]"
                        >
                          <button
                            type="button"
                            onClick={() => {
                              if (sortBy === col.name) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
                              else {
                                setSortBy(col.name);
                                setSortDir("asc");
                              }
                            }}
                            className="inline-flex items-center gap-1"
                          >
                            {col.name}
                            {sortBy === col.name &&
                              (sortDir === "asc" ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />)}
                          </button>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F1F3EE]">
                    {loading ? (
                      <tr>
                        <td colSpan={Math.max(1, columns.length)} className="px-4 py-10 text-center text-[#5E6961]">
                          Querying DuckDB...
                        </td>
                      </tr>
                    ) : rows.length === 0 ? (
                      <tr>
                        <td colSpan={Math.max(1, columns.length)} className="px-4 py-10 text-center text-[#5E6961]">
                          No matching rows.
                        </td>
                      </tr>
                    ) : (
                      rows.map((r, i) => (
                        <tr key={i} className="hover:bg-[#FAFBF9]">
                          {columns.map((col) => (
                            <td key={col.name} className="whitespace-nowrap px-3 py-2 text-[#111813]">
                              {r[col.name] == null ? (
                                <span className="text-[#6B756E]">null</span>
                              ) : (
                                String(r[col.name])
                              )}
                            </td>
                          ))}
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* F3 & F26: Always-visible compact pagination (clears floating mobile nav with pb-20) */}
            <div className="flex items-center justify-between gap-2 border-t border-[#E4E8E0] bg-white px-4 py-2 pb-20 text-[12px] text-[#515D54] sm:px-5 md:pb-2">
              <span className="truncate tabular-nums">
                <span className="hidden sm:inline">Showing </span>
                {rows.length > 0 ? page * pageSize + 1 : 0}–{Math.min((page + 1) * pageSize, totalRows)} of{" "}
                {totalRows.toLocaleString()}
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  aria-label="Previous page"
                  disabled={page === 0}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  className="pressable tap-target flex h-10 w-10 items-center justify-center rounded-full border border-[#E4E8E0] bg-white text-[#111813] hover:bg-[#F1F3EE] disabled:opacity-40 md:h-7 md:w-7"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <span className="px-2 font-medium tabular-nums">
                  {page + 1} / {totalPages}
                </span>
                <button
                  type="button"
                  aria-label="Next page"
                  disabled={page + 1 >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                  className="pressable tap-target flex h-10 w-10 items-center justify-center rounded-full border border-[#E4E8E0] bg-white text-[#111813] hover:bg-[#F1F3EE] disabled:opacity-40 md:h-7 md:w-7"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
