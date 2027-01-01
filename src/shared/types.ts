export type NumberFormat = "number" | "currency" | "percent" | "compact" | "integer";

export type VisualType =
  | "kpi"
  | "line"
  | "area"
  | "column"
  | "bar"
  | "stacked_bar"
  | "combo"
  | "pie"
  | "donut"
  | "scatter"
  | "treemap"
  | "funnel"
  | "gauge"
  | "heatmap"
  | "table";

export type AggregationType =
  | "sum"
  | "avg"
  | "count"
  | "count_distinct"
  | "min"
  | "max"
  | "measure";

export type VisualPalette = "forest" | "pastel" | "ocean" | "warm";
export type KpiTint = "none" | "mint" | "butter" | "sky" | "blush";

export interface TableColumn {
  name: string;
  type: string;
  nullable?: boolean;
}

export interface ColumnProfile {
  name: string;
  type: string;
  nullCount: number;
  distinctCount: number;
  min?: string | number | null;
  max?: string | number | null;
  avg?: number | null;
}

export interface DatasetTable {
  name: string;
  displayName: string;
  sourceType: "query" | "upload" | "seed";
  queryId?: string | null;
  rowCount: number;
  columns: TableColumn[];
  updatedAt: string;
}

export interface TsQuery {
  id: string;
  name: string;
  description: string;
  targetTable: string;
  code: string;
  paramsJson: string;
  lastRunAt: string | null;
  lastDurationMs: number | null;
  lastRowCount: number | null;
  lastStatus: "idle" | "success" | "error";
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface QueryRunLog {
  id: string;
  queryId: string;
  targetTable: string;
  status: "success" | "error";
  durationMs: number;
  rowCount: number;
  logs: string[];
  error: string | null;
  executedAt: string;
}

export interface QueryExecutionResult {
  queryId?: string;
  targetTable: string;
  status: "success" | "error";
  durationMs: number;
  rowCount: number;
  columns: TableColumn[];
  previewRows: Record<string, unknown>[];
  logs: string[];
  error?: string;
}

export interface Relationship {
  id: string;
  fromTable: string;
  fromColumn: string;
  toTable: string;
  toColumn: string;
  cardinality: "many-to-one" | "one-to-many" | "one-to-one";
  active: boolean;
}

export interface Measure {
  id: string;
  name: string;
  tableName: string;
  kind: "ts" | "duckdb";
  expression: string;
  format: NumberFormat;
  description: string;
  createdAt: string;
}

export interface VisualValueField {
  field: string;
  agg: AggregationType;
  label?: string;
  format?: NumberFormat;
  chartType?: "bar" | "line";
  yAxisIndex?: 0 | 1;
}

export interface VisualConfig {
  id: string;
  pageId: string;
  title: string;
  subtitle?: string;
  type: VisualType;
  tableName: string;
  x: number;
  y: number;
  w: number;
  h: number;
  xField?: string;
  yFields: VisualValueField[];
  legendField?: string;
  sizeField?: string;
  sortBy?: "x_asc" | "x_desc" | "y_desc" | "y_asc";
  limit?: number;
  palette?: VisualPalette;
  kpiTint?: KpiTint;
  kpiTarget?: number;
  kpiDeltaLabel?: string;
  smooth?: boolean;
  showGrid?: boolean;
  showLabels?: boolean;
  numberFormat?: NumberFormat;
  stacked?: boolean;
}

export interface PageSlicer {
  id: string;
  pageId: string;
  label: string;
  tableName: string;
  column: string;
  mode: "chips" | "dropdown";
}

export interface ReportPage {
  id: string;
  reportId: string;
  name: string;
  orderIndex: number;
  slicers: PageSlicer[];
  visuals: VisualConfig[];
}

export interface Report {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
  pages: ReportPage[];
}

export interface ActiveFilter {
  tableName: string;
  column: string;
  values: (string | number | boolean)[];
  sourceVisualId?: string;
}

export interface VisualQueryResponse {
  visualId: string;
  rows: Record<string, unknown>[];
  columns: string[];
  totalRows: number;
  durationMs: number;
  appliedFilters: ActiveFilter[];
}

export interface Bookmark {
  id: string;
  reportId: string;
  pageId: string;
  name: string;
  filters: ActiveFilter[];
  createdAt: string;
}

export interface QuerySchedule {
  id: string;
  queryId: string;
  name: string;
  intervalMinutes: number;
  enabled: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastStatus: "idle" | "success" | "error";
  createdAt: string;
}

export type AlertOperator = "gt" | "gte" | "lt" | "lte" | "eq";

export interface DataAlert {
  id: string;
  name: string;
  tableName: string;
  field: string;
  agg: AggregationType;
  operator: AlertOperator;
  threshold: number;
  hasWebhookUrl: boolean;
  webhookOrigin: string | null;
  enabled: boolean;
  lastValue: number | null;
  lastStatus: "idle" | "ok" | "triggered" | "error";
  lastCheckedAt: string | null;
  lastTriggeredAt: string | null;
  createdAt: string;
}

export interface McpAuditEntry {
  id: string;
  toolName: string;
  argsJson: string;
  status: "success" | "error";
  durationMs: number;
  summary: string;
  executedAt: string;
}

export interface LineageNode {
  id: string;
  kind: "source" | "query" | "table" | "measure" | "report";
  label: string;
  subtitle?: string;
}

export interface LineageEdge {
  from: string;
  to: string;
  label?: string;
}

export interface LineageGraph {
  nodes: LineageNode[];
  edges: LineageEdge[];
}

export type ConnectorType = "http_json" | "http_csv" | "parquet_url" | "s3_parquet" | "postgres" | "mysql";

export interface DataConnector {
  id: string;
  name: string;
  type: ConnectorType;
  targetTable: string;
  config: Record<string, unknown>;
  lastSyncAt: string | null;
  lastRowCount: number | null;
  lastStatus: "idle" | "success" | "error";
  lastError: string | null;
  createdAt: string;
}

export interface RlsRule {
  tableName: string;
  column: string;
  operator: "eq" | "in" | "neq";
  values: (string | number)[];
}

export interface RlsRole {
  id: string;
  name: string;
  description: string;
  permission: "admin" | "editor" | "viewer";
  rules: RlsRule[];
  createdAt: string;
}

export interface EmbedLink {
  id: string;
  name: string;
  reportId: string;
  roleId: string | null;
  allowFilters: boolean;
  expiresAt: string | null;
  createdAt: string;
}

export interface CreatedEmbedLink extends EmbedLink {
  token: string;
}

export type AiProviderKind = "litellm" | "openai" | "openrouter" | "anthropic" | "gemini" | "ollama";

export interface AiSettings {
  provider: AiProviderKind;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  apiKey?: string;
}

export interface AskDataResponse {
  mode: "llm" | "local";
  providerLabel: string;
  answer: string;
  sqlUsed?: string;
  toolCalls: { name: string; summary: string }[];
  visual: VisualConfig;
  data: VisualQueryResponse;
}


