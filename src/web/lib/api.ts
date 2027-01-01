import type {
  ActiveFilter,
  AiProviderKind,
  AiSettings,
  AlertOperator,
  AskDataResponse,
  Bookmark,
  ColumnProfile,
  ConnectorType,
  DataAlert,
  DataConnector,
  DatasetTable,
  CreatedEmbedLink,
  EmbedLink,
  LineageGraph,
  Measure,
  McpAuditEntry,
  QueryExecutionResult,
  QueryRunLog,
  QuerySchedule,
  Relationship,
  Report,
  RlsRole,
  RlsRule,
  TableColumn,
  TsQuery,
  VisualConfig,
  VisualQueryResponse,
} from "@shared/types";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error ?? `Request failed (${res.status})`);
  }
  return data as T;
}

export type WorkspaceSession = { permission: RlsRole["permission"]; restricted: boolean; canSignOut: boolean };

export const api = {
  async session(): Promise<WorkspaceSession | null> {
    const res = await fetch("/session");
    if (res.status === 401) return null;
    if (!res.ok) throw new Error("Could not load the workspace session.");
    return res.json();
  },
  async login(token: string): Promise<WorkspaceSession | null> {
    await request("/session", { method: "POST", headers: { authorization: `Bearer ${token}` } });
    return this.session();
  },
  logout: () => request("/session", { method: "DELETE" }),
  health: () =>
    request<{
      status: string;
      runtime: string;
      engine: string;
      tableCount: number;
      timestamp: string;
    }>("/api/health"),

  // Datasets
  listDatasets: () => request<{ datasets: DatasetTable[] }>("/api/datasets"),
  getDatasetRows: (
    name: string,
    params?: { limit?: number; offset?: number; search?: string; sortBy?: string; sortDir?: "asc" | "desc" }
  ) => {
    const qs = new URLSearchParams();
    if (params?.limit) qs.set("limit", String(params.limit));
    if (params?.offset) qs.set("offset", String(params.offset));
    if (params?.search) qs.set("search", params.search);
    if (params?.sortBy) qs.set("sortBy", params.sortBy);
    if (params?.sortDir) qs.set("sortDir", params.sortDir);
    return request<{
      tableName: string;
      columns: TableColumn[];
      rows: Record<string, unknown>[];
      totalRows: number;
      limit: number;
      offset: number;
    }>(`/api/datasets/${encodeURIComponent(name)}/rows?${qs.toString()}`);
  },
  getDatasetProfile: (name: string) =>
    request<{ tableName: string; profile: ColumnProfile[] }>(
      `/api/datasets/${encodeURIComponent(name)}/profile`
    ),
  importDataset: (payload: {
    name: string;
    displayName?: string;
    format: "csv" | "json";
    content: string | Record<string, unknown>[];
  }) =>
    request<{ ok: boolean; tableName: string; rowCount: number; columns: TableColumn[] }>("/api/datasets/import", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  deleteDataset: (name: string) =>
    request<{ ok: boolean }>(`/api/datasets/${encodeURIComponent(name)}`, { method: "DELETE" }),

  // TS Queries
  listQueries: () => request<{ queries: TsQuery[] }>("/api/queries"),
  createQuery: (payload: Partial<TsQuery>) =>
    request<{ query: TsQuery }>("/api/queries", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateQuery: (id: string, payload: Partial<TsQuery>) =>
    request<{ ok: boolean }>(`/api/queries/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    }),
  deleteQuery: (id: string) =>
    request<{ ok: boolean }>(`/api/queries/${encodeURIComponent(id)}`, { method: "DELETE" }),
  runQuery: (
    id: string,
    payload: { code?: string; targetTable?: string; name?: string; paramsJson?: string; persist?: boolean }
  ) =>
    fetch(`/api/queries/${encodeURIComponent(id)}/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }).then(async (res) => {
      const data = (await res.json()) as { result?: QueryExecutionResult; error?: string };
      if (!data.result) throw new Error(data.error ?? "Query execution failed");
      return data.result;
    }),
  getQueryRuns: (id: string) =>
    request<{ runs: QueryRunLog[] }>(`/api/queries/${encodeURIComponent(id)}/runs`),
  refreshAllQueries: () =>
    request<{ refreshed: number; results: QueryExecutionResult[] }>("/api/queries/refresh-all", {
      method: "POST",
    }),

  // Semantic model
  listRelationships: () => request<{ relationships: Relationship[] }>("/api/relationships"),
  createRelationship: (payload: Omit<Relationship, "id">) =>
    request<{ relationship: Relationship }>("/api/relationships", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  deleteRelationship: (id: string) =>
    request<{ ok: boolean }>(`/api/relationships/${encodeURIComponent(id)}`, { method: "DELETE" }),

  listMeasures: () => request<{ measures: Measure[] }>("/api/measures"),
  createMeasure: (payload: Omit<Measure, "id" | "createdAt">) =>
    request<{ measure: Measure }>("/api/measures", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  deleteMeasure: (id: string) =>
    request<{ ok: boolean }>(`/api/measures/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // Reports & Visuals
  listReports: () => request<{ reports: Report[] }>("/api/reports"),
  createReport: (payload: Partial<Report>) =>
    request<{ report: Report }>("/api/reports", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  saveReport: (report: Report, options?: { replace?: boolean }) =>
    request<{ report: Report }>(`/api/reports/${encodeURIComponent(report.id)}`, {
      method: "PUT",
      body: JSON.stringify(options?.replace ? { ...report, replace: true } : report),
    }),
  deleteReport: (id: string) =>
    request<{ ok: boolean }>(`/api/reports/${encodeURIComponent(id)}`, { method: "DELETE" }),

  runVisualQuery: (
    visual: VisualConfig,
    filters: ActiveFilter[],
    ctx?: { roleId?: string | null; embedToken?: string | null }
  ) =>
    request<VisualQueryResponse>("/api/visuals/query", {
      method: "POST",
      body: JSON.stringify(ctx?.embedToken
        ? { visualId: visual.id, filters, embedToken: ctx.embedToken }
        : { visual, filters, roleId: ctx?.roleId ?? null }),
    }),
  getSlicerValues: (
    tableName: string,
    column: string,
    ctx?: { roleId?: string | null }
  ) =>
    request<{ values: (string | number)[] }>("/api/slicers/values", {
      method: "POST",
      body: JSON.stringify({ tableName, column, roleId: ctx?.roleId ?? null }),
    }),

  getEmbedSlicerValues: (slicerId: string, embedToken: string) =>
    request<{ values: (string | number)[] }>("/api/slicers/values", {
      method: "POST", body: JSON.stringify({ slicerId, embedToken }),
    }),

  // External Connectors
  listConnectors: () => request<{ connectors: DataConnector[] }>("/api/connectors"),
  createConnector: (payload: {
    name: string;
    type: ConnectorType;
    targetTable: string;
    config: Record<string, unknown>;
  }) =>
    request<{ connector: DataConnector }>("/api/connectors", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  syncConnector: (id: string) =>
    request<{ ok: boolean; connector: DataConnector; rowCount: number; durationMs: number }>(
      `/api/connectors/${encodeURIComponent(id)}/sync`,
      { method: "POST" }
    ),
  deleteConnector: (id: string) =>
    request<{ ok: boolean }>(`/api/connectors/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // Security: RLS Roles & Signed Embeds
  listRoles: () => request<{ roles: RlsRole[] }>("/api/security/roles"),
  createRole: (payload: {
    name: string;
    description?: string;
    permission?: "admin" | "editor" | "viewer";
    rules: RlsRule[];
  }) =>
    request<{ role: RlsRole }>("/api/security/roles", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateRole: (
    id: string,
    payload: {
      name: string;
      description?: string;
      permission?: "admin" | "editor" | "viewer";
      rules: RlsRule[];
    }
  ) =>
    request<{ role: RlsRole }>(`/api/security/roles/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    }),
  deleteRole: (id: string) =>
    request<{ ok: boolean }>(`/api/security/roles/${encodeURIComponent(id)}`, { method: "DELETE" }),

  listEmbeds: () => request<{ embeds: EmbedLink[] }>("/api/security/embeds"),
  createEmbed: (payload: {
    name: string;
    reportId: string;
    roleId?: string | null;
    allowFilters?: boolean;
    expiresInDays?: number | null;
  }) =>
    request<{ embed: CreatedEmbedLink }>("/api/security/embeds", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  deleteEmbed: (id: string) =>
    request<{ ok: boolean }>(`/api/security/embeds/${encodeURIComponent(id)}`, { method: "DELETE" }),
  resolveEmbed: (token: string) =>
    request<{
      embed: EmbedLink;
      role: { id: string; name: string; permission: string } | null;
      report: Report;
      measures: Measure[];
    }>(`/api/embed/${encodeURIComponent(token)}`),

  // Ask Data & AI Settings (LiteLLM / OpenRouter / OpenAI / Anthropic / Gemini / Ollama)
  getAiSettings: () =>
    request<{
      settings: AiSettings;
      presets: Record<AiProviderKind, { label: string; baseUrl: string; defaultModel: string }>;
    }>("/api/ai/settings"),
  saveAiSettings: (payload: { provider?: AiProviderKind; baseUrl?: string; model?: string; apiKey?: string }) =>
    request<{ settings: AiSettings }>("/api/ai/settings", {
      method: "PUT",
      body: JSON.stringify(payload),
    }),
  askData: (payload: { question: string; pageId?: string; roleId?: string | null }) =>
    request<AskDataResponse>("/api/ai/ask", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  // Lineage & SQL Scratchpad
  getLineage: () => request<{ lineage: LineageGraph }>("/api/lineage"),
  runSql: (sql: string, limit = 200) =>
    request<{ columns: string[]; rows: Record<string, unknown>[]; totalRows: number; durationMs: number }>("/api/sql", {
      method: "POST",
      body: JSON.stringify({ sql, limit }),
    }),

  // Bookmarks
  listBookmarks: (reportId?: string) =>
    request<{ bookmarks: Bookmark[] }>(
      reportId ? `/api/bookmarks?reportId=${encodeURIComponent(reportId)}` : "/api/bookmarks"
    ),
  createBookmark: (payload: Omit<Bookmark, "id" | "createdAt">) =>
    request<{ bookmark: Bookmark }>("/api/bookmarks", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  deleteBookmark: (id: string) =>
    request<{ ok: boolean }>(`/api/bookmarks/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // Schedules
  listSchedules: () => request<{ schedules: QuerySchedule[] }>("/api/schedules"),
  createSchedule: (payload: { queryId: string; name: string; intervalMinutes: number; enabled?: boolean }) =>
    request<{ schedule: QuerySchedule }>("/api/schedules", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateSchedule: (id: string, payload: { enabled?: boolean; intervalMinutes?: number }) =>
    request<{ ok: boolean }>(`/api/schedules/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  deleteSchedule: (id: string) =>
    request<{ ok: boolean }>(`/api/schedules/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // Alerts
  listAlerts: () => request<{ alerts: DataAlert[] }>("/api/alerts"),
  createAlert: (payload: {
    name: string;
    tableName: string;
    field: string;
    agg: DataAlert["agg"];
    operator: AlertOperator;
    threshold: number;
    webhookUrl?: string;
  }) =>
    request<{ alert: DataAlert }>("/api/alerts", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  evaluateAlerts: () => request<{ alerts: DataAlert[] }>("/api/alerts/evaluate", { method: "POST" }),
  updateAlert: (
    id: string,
    payload: {
      name?: string;
      operator?: AlertOperator;
      threshold?: number;
      enabled?: boolean;
      webhookUrl?: string;
    }
  ) =>
    request<{ alert: DataAlert }>(`/api/alerts/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  deleteAlert: (id: string) =>
    request<{ ok: boolean }>(`/api/alerts/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // MCP Hub
  getMcpInfo: () =>
    request<{
      endpoint: string;
      transport: string;
      authRequired: boolean;
      tools: { name: string; category: string; description: string; sampleArgs: Record<string, unknown> }[];
      resources: { uri: string; description: string }[];
      prompts: { name: string; description: string }[];
      logs: McpAuditEntry[];
    }>("/api/mcp/info"),
  testMcpTool: (toolName: string, args: Record<string, unknown>) =>
    request<{ ok: boolean; response: unknown }>("/api/mcp/test-tool", {
      method: "POST",
      body: JSON.stringify({ toolName, args }),
    }),
};
