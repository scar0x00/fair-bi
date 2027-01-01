import { z } from "zod";
import { HttpError } from "./httpError";

const name = z.string().trim().min(1).max(200);
const text = z.string().max(4096);
export const key = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const identifier = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/).refine((value) => !/^_bi_/i.test(value));
export const rowSchema = z.record(z.string().max(128), z.unknown());
const rows = z.array(rowSchema).max(50_000);
const obj = z.record(z.string().max(128), z.unknown());
const url = z.string().max(2048);
const code = z.string().min(1).max(128 * 1024);
const paramsJson = z.string().max(32_768).refine((value) => {
  try { return obj.safeParse(JSON.parse(value)).success; } catch { return false; }
});
export const format = z.enum(["number", "currency", "percent", "compact", "integer"]);
export const aggregate = z.enum(["sum", "avg", "count", "count_distinct", "min", "max", "measure"]);
export const visualType = z.enum(["kpi", "line", "area", "column", "bar", "stacked_bar", "combo", "pie", "donut", "scatter", "treemap", "funnel", "gauge", "heatmap", "table"]);
export const permission = z.enum(["admin", "editor", "viewer"]);
const scalar = z.union([z.string().max(4096), z.number(), z.boolean()]);
export const activeFilter = z.object({
  tableName: identifier, column: identifier, values: z.array(scalar).max(200), sourceVisualId: key.optional(),
});
export const filters = z.array(activeFilter).max(32);
const embedToken = z.string().regex(/^[a-zA-Z0-9_-]{1,150}$/);
const boundedInt = z.number().int().min(0).max(10_000);
export const visualValue = z.object({
  field: z.union([identifier, z.literal("*")]), agg: aggregate, label: text.optional(), format: format.optional(),
  chartType: z.enum(["bar", "line"]).optional(), yAxisIndex: z.union([z.literal(0), z.literal(1)]).optional(),
});
export const visual = z.object({
  id: key, pageId: key, title: z.string().max(200), subtitle: text.optional(), type: visualType,
  tableName: identifier, x: boundedInt, y: boundedInt, w: boundedInt, h: boundedInt,
  xField: identifier.optional(), yFields: z.array(visualValue).max(16), legendField: identifier.optional(), sizeField: identifier.optional(),
  sortBy: z.enum(["x_asc", "x_desc", "y_asc", "y_desc"]).optional(), limit: z.number().int().min(1).max(1000).optional(),
  palette: z.enum(["forest", "pastel", "ocean", "warm"]).optional(), kpiTint: z.enum(["none", "mint", "butter", "sky", "blush"]).optional(),
  kpiTarget: z.number().optional(), kpiDeltaLabel: text.optional(), smooth: z.boolean().optional(), showGrid: z.boolean().optional(),
  showLabels: z.boolean().optional(), numberFormat: format.optional(), stacked: z.boolean().optional(),
});
const slicer = z.object({ id: key, pageId: key, label: name, tableName: identifier, column: identifier, mode: z.enum(["chips", "dropdown"]) });
export const reportPages = z.array(z.object({
  id: key, reportId: key, name, orderIndex: boundedInt, slicers: z.array(slicer).max(32), visuals: z.array(visual).max(80),
})).min(1).max(30).superRefine((pages, ctx) => {
  const ids = new Set<string>();
  for (const page of pages) {
    for (const id of [page.id, ...page.visuals.map((v) => v.id), ...page.slicers.map((s) => s.id)]) {
      if (ids.has(id)) ctx.addIssue({ code: "custom", message: "Duplicate report ID." });
      ids.add(id);
    }
  }
});
export const rule = z.object({
  tableName: identifier, column: identifier, operator: z.enum(["eq", "in", "neq"]),
  values: z.array(z.union([z.string().max(4096), z.number()])).max(200),
});
export const roleRules = z.array(rule).max(32);
export const measureSchema = z.object({
  name, tableName: name, kind: z.enum(["ts", "duckdb"]).default("ts"),
  expression: z.string().min(1).max(1024), format: format.optional(), description: text.optional(),
});
const queryFields = { name, targetTable: name, description: text, code, paramsJson };
const storedQuery = z.object(queryFields).partial();
const reportFields = { name, description: text, pages: reportPages };

export const schemas = {
  toolTest: z.object({ toolName: key, args: obj.optional() }),
  sql: z.object({ sql: z.string().min(1).max(16_384), limit: z.number().int().min(1).max(500).optional() }),
  ingest: z.discriminatedUnion("format", [
    z.object({ name, displayName: name.optional(), format: z.literal("csv"), content: z.string() }),
    z.object({ name, displayName: name.optional(), format: z.literal("json"), content: z.union([rows, z.string()]) }),
  ]),
  createQuery: storedQuery.extend({ id: key.optional() }),
  updateQuery: storedQuery,
  adhoc: z.object({ code, targetTable: name.optional(), displayName: name.optional(), queryId: key.optional(), params: obj.optional(), persist: z.boolean().optional() }),
  runQuery: z.object({ code: code.optional(), targetTable: name.optional(), name: name.optional(), paramsJson: paramsJson.optional(), persist: z.boolean().optional() }),
  relationship: z.object({ fromTable: identifier, fromColumn: identifier, toTable: identifier, toColumn: identifier,
    cardinality: z.enum(["many-to-one", "one-to-many", "one-to-one"]), active: z.boolean().default(true) }),
  measure: measureSchema,
  bookmark: z.object({ reportId: key, pageId: key, name, filters }),
  schedule: z.object({ queryId: key, name, intervalMinutes: z.number().int().min(1).max(525_600), enabled: z.boolean().optional() }),
  schedulePatch: z.object({ intervalMinutes: z.number().int().min(1).max(525_600).optional(), enabled: z.boolean().optional() }),
  alert: z.object({ name, tableName: identifier, field: z.union([identifier, z.literal("*")]), agg: aggregate,
    operator: z.enum(["gt", "gte", "lt", "lte", "eq"]), threshold: z.number(), webhookUrl: url.optional() }),
  alertPatch: z.object({ name: name.optional(), operator: z.enum(["gt", "gte", "lt", "lte", "eq"]).optional(),
    threshold: z.number().optional(), enabled: z.boolean().optional(), webhookUrl: url.optional() }),
  createReport: z.object(reportFields).partial().extend({ id: key.optional() }),
  updateReport: z.object({ ...reportFields, createdAt: z.iso.datetime().optional(), replace: z.boolean().optional() }),
  visual: z.object({ visual, filters: filters.optional(), roleId: key.nullable().optional(), embedToken: z.null().optional() }),
  embedVisual: z.object({ visualId: key, filters: filters.optional(), embedToken }),
  slicer: z.object({ tableName: identifier, column: identifier, roleId: key.nullable().optional(), embedToken: z.null().optional() }),
  embedSlicer: z.object({ slicerId: key, embedToken }),
  connector: z.object({ name, type: z.enum(["http_json", "http_csv", "parquet_url", "s3_parquet", "postgres", "mysql"]), targetTable: name, config: obj }),
  role: z.object({ name, description: text.optional(), permission: permission.optional(), rules: roleRules }),
  embed: z.object({ name: z.string().max(200), reportId: key, roleId: key.nullable().optional(),
    allowFilters: z.boolean().optional(), expiresInDays: z.number().min(1 / 24).max(365).nullable().optional() }),
  ai: z.object({ provider: z.enum(["litellm", "openai", "openrouter", "anthropic", "gemini", "ollama"]).optional(),
    baseUrl: url.optional(), model: name.optional(), apiKey: z.string().max(4096).optional() }),
  ask: z.object({ question: z.string().trim().min(1).max(4000), pageId: key.optional(), roleId: key.nullable().optional() }),
};

export function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new HttpError(400, "Invalid request data.");
  return parsed.data;
}

export function parseJson(value: string): unknown {
  try { return JSON.parse(value); } catch { throw new HttpError(400, "Invalid JSON."); }
}

export async function requestJson(req: Request, optional = false, maxBytes = 16 * 1024 * 1024): Promise<unknown> {
  if (Number(req.headers.get("content-length") ?? 0) > maxBytes) throw new HttpError(413, "Request is too large.");
  const reader = req.body?.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  if (reader) {
    try {
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        bytes += chunk.value.byteLength;
        if (bytes > maxBytes) {
          await reader.cancel();
          throw new HttpError(413, "Request is too large.");
        }
        text += decoder.decode(chunk.value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      reader.releaseLock();
    }
  }
  if (!text && optional) return {};
  if (req.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
    throw new HttpError(415, "Expected application/json.");
  }
  return parseJson(text);
}

export function importRows(value: unknown) {
  return parseInput(rows, typeof value === "string" ? parseJson(value) : value);
}
