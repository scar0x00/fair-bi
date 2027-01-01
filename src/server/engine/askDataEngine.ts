import crypto from "node:crypto";
import { z } from "zod";
import { HttpError } from "../httpError";
import { aggregate, format, identifier, parseInput, schemas, visualType } from "../schemas";
import { safeFetch, outboundUrl } from "./safeFetch";
import { SecretStorage } from "./secretStorage";
import { FairBIDatabase, checkQueryAbort, sanitizeIdentifier } from "../db/duckdb";
import { VisualQueryEngine } from "./visualQueryEngine";
import type {
  AiProviderKind,
  AiSettings,
  AskDataResponse,
  DatasetTable,
  Measure,
  NumberFormat,
  RlsRule,
  VisualConfig,
  VisualType,
} from "@shared/types";

export const AI_PROVIDER_PRESETS: Record<AiProviderKind, { label: string; baseUrl: string; defaultModel: string }> = {
  litellm: { label: "LiteLLM Proxy", baseUrl: "http://localhost:4000/v1", defaultModel: "gpt-4o-mini" },
  openrouter: { label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", defaultModel: "google/gemini-2.5-flash" },
  openai: { label: "OpenAI", baseUrl: "https://api.openai.com/v1", defaultModel: "gpt-4o-mini" },
  gemini: {
    label: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModel: "gemini-2.5-flash",
  },
  anthropic: { label: "Anthropic", baseUrl: "https://api.anthropic.com/v1", defaultModel: "claude-3-7-sonnet-latest" },
  ollama: { label: "Ollama (Local)", baseUrl: "http://localhost:11434/v1", defaultModel: "qwen2.5:14b" },
};

interface StoredAiConfig {
  provider: AiProviderKind;
  baseUrl: string;
  model: string;
  apiKey: string;
}

const anthropicReply = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().max(8000).optional() })).max(16),
});
const llmMessage = z.object({
  content: z.string().max(16_000).nullable().optional(),
  tool_calls: z.array(z.object({
    id: z.string().min(1).max(128),
    type: z.literal("function"),
    function: z.object({ name: z.literal("run_sql"), arguments: z.string().max(17_000) }),
  })).max(4).optional(),
});
const openAiReply = z.object({ choices: z.array(z.object({ message: llmMessage })).min(1).max(4) });
const llmVisual = z.object({
  answer: z.string().max(4000),
  visual: z.object({
    title: z.string().max(200),
    subtitle: z.string().max(4000).optional(),
    type: visualType,
    tableName: identifier,
    xField: identifier.optional(),
    yField: z.union([identifier, z.literal("*")]),
    agg: aggregate,
    legendField: identifier.optional(),
    numberFormat: format.optional(),
  }),
});
const SQL_TOOL_MAX_BYTES = 64_000;

export class AskDataEngine {
  constructor(
    private db: FairBIDatabase,
    private visualEngine: VisualQueryEngine
  ) {}

  private readonly secrets = new SecretStorage();

  private loadStoredRow() {
    return this.db.metadataOne<{ value_json: string }>(
      "SELECT value_json FROM _bi_settings WHERE key = 'ai_config'"
    );
  }

  async migrateSecrets() {
    const row = await this.loadStoredRow();
    if (!row) return;
    const stored = JSON.parse(row.value_json) as StoredAiConfig;
    if (!stored.apiKey || this.secrets.encrypted(stored.apiKey)) return;
    await this.storeConfig(stored);
  }

  private keyContext(config: Pick<StoredAiConfig, "provider" | "baseUrl">) {
    return `ai_config:${config.provider}:${new URL(config.baseUrl).origin}`;
  }

  async getStoredConfig(): Promise<StoredAiConfig> {
    const row = await this.loadStoredRow();
    if (row) {
      const parsed = JSON.parse(row.value_json) as StoredAiConfig;
      const preset = AI_PROVIDER_PRESETS[parsed.provider];
      if (!preset) throw new Error("Invalid stored AI provider.");
      return {
        provider: parsed.provider,
        baseUrl: parsed.baseUrl || preset.baseUrl,
        model: parsed.model || preset.defaultModel,
        apiKey: parsed.apiKey ? this.secrets.open(parsed.apiKey, this.keyContext({ provider: parsed.provider, baseUrl: parsed.baseUrl || preset.baseUrl })) : "",
      };
    }

    const configured = process.env.FAIR_BI_AI_PROVIDER;
    const provider = configured && Object.hasOwn(AI_PROVIDER_PRESETS, configured) ? configured as AiProviderKind : "litellm";
    const preset = AI_PROVIDER_PRESETS[provider];
    return {
      provider,
      baseUrl: process.env.FAIR_BI_AI_BASE_URL || preset.baseUrl,
      model: process.env.FAIR_BI_AI_MODEL || preset.defaultModel,
      apiKey: process.env.FAIR_BI_AI_API_KEY || "",
    };
  }

  async getPublicSettings(): Promise<AiSettings> {
    const cfg = await this.getStoredConfig();
    return {
      provider: cfg.provider,
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      hasApiKey: Boolean(cfg.apiKey),
    };
  }

  async saveSettings(input: Partial<StoredAiConfig>): Promise<AiSettings> {
    const cur = await this.getStoredConfig();
    const provider = input.provider ?? cur.provider;
    const preset = AI_PROVIDER_PRESETS[provider];
    const baseUrl = (input.baseUrl ?? (provider === cur.provider ? cur.baseUrl : preset.baseUrl)).trim();
    const target = outboundUrl(baseUrl);
    if (target.search) throw new HttpError(400, "An AI base URL cannot contain a query string.");
    const changed = provider !== cur.provider || target.origin !== new URL(cur.baseUrl).origin;
    const next: StoredAiConfig = {
      provider, baseUrl,
      model: (input.model ?? (provider === cur.provider ? cur.model : preset.defaultModel)).trim(),
      apiKey: input.apiKey !== undefined ? input.apiKey.trim() : changed ? "" : cur.apiKey,
    };
    await this.storeConfig(next);

    return {
      provider: next.provider,
      baseUrl: next.baseUrl,
      model: next.model,
      hasApiKey: Boolean(next.apiKey),
    };
  }

  private async storeConfig(config: StoredAiConfig) {
    const apiKey = config.apiKey ? this.secrets.seal(config.apiKey, this.keyContext(config)) : "";
    await this.db.metadataExec(
      "INSERT OR REPLACE INTO _bi_settings (key, value_json, updated_at) VALUES ('ai_config', ?, ?)",
      [JSON.stringify({ ...config, apiKey }), new Date().toISOString()]
    );
  }

  private async loadSchemaContext(): Promise<{ datasets: DatasetTable[]; measures: Measure[] }> {
    const dsRows = await this.db.metadataQuery<{
      name: string;
      display_name: string;
      source_type: "query" | "upload" | "seed";
      query_id: string | null;
      row_count: number;
      columns_json: string;
      updated_at: string;
    }>(`SELECT * FROM _bi_datasets ORDER BY name ASC`);
    const datasets: DatasetTable[] = dsRows.map((r) => ({
      name: r.name,
      displayName: r.display_name,
      sourceType: r.source_type,
      queryId: r.query_id,
      rowCount: Number(r.row_count),
      columns: JSON.parse(r.columns_json || "[]"),
      updatedAt: r.updated_at,
    }));

    const mRows = await this.db.metadataQuery<{
      id: string;
      name: string;
      table_name: string;
      kind: "ts" | "duckdb";
      expression: string;
      format: Measure["format"];
      description: string;
      created_at: string;
    }>(`SELECT * FROM _bi_measures ORDER BY created_at ASC`);
    const measures: Measure[] = mRows.map((r) => ({
      id: r.id,
      name: r.name,
      tableName: r.table_name,
      kind: r.kind,
      expression: r.expression,
      format: r.format,
      description: r.description ?? "",
      createdAt: r.created_at,
    }));

    return { datasets, measures };
  }

  async ask(question: string, options?: { pageId?: string; rlsRules?: RlsRule[]; signal?: AbortSignal }): Promise<AskDataResponse> {
    const { cfg, datasets, measures } = await this.visualEngine.runWithLimit(async () => ({
      cfg: await this.getStoredConfig(),
      ...await this.loadSchemaContext(),
    }), options?.signal);
    const canCallRemoteLlm = !options?.rlsRules && (Boolean(cfg.apiKey) || cfg.provider === "ollama");

    if (canCallRemoteLlm) {
      try {
        return await this.runLlmAgent(question, cfg, datasets, measures, options);
      } catch (err) {
        checkQueryAbort(options?.signal);
        if (err instanceof HttpError && (err.status === 413 || err.status === 429 || err.status === 503)) {
          throw err;
        }
        const fallback = await this.runLocalSchemaFallback(question, datasets, measures, options);
        return {
          ...fallback,
          answer: `${fallback.answer} (Note: ${AI_PROVIDER_PRESETS[cfg.provider].label} call fell back to local DuckDB parser.)`,
        };
      }
    }

    return this.runLocalSchemaFallback(question, datasets, measures, options);
  }

  /**
   * Executes a multi-step tool-calling LLM loop (compatible with LiteLLM Proxy, OpenRouter,
   * OpenAI, Gemini OpenAI-compat, Ollama, and Anthropic Messages API) backed by Fair BI's DuckDB tools.
   */
  private async runLlmAgent(
    question: string,
    cfg: StoredAiConfig,
    datasets: DatasetTable[],
    measures: Measure[],
    options?: { pageId?: string; rlsRules?: RlsRule[]; signal?: AbortSignal }
  ): Promise<AskDataResponse> {
    const schemaSummary = datasets
      .map((d) => `- ${d.name} (${d.rowCount} rows): ${d.columns.map((c) => `${c.name}:${c.type}`).join(", ")}`)
      .join("\n");
    const measureSummary = measures
      .map((m) => `- ${m.id} ("${m.name}" on ${m.tableName}, format=${m.format})`)
      .join("\n");

    const systemPrompt = `You are Fair BI's embedded analytics copilot.
Available DuckDB tables:
${schemaSummary}

Available Semantic Measures (use agg="measure" and yField=<measure_id>):
${measureSummary}

Use the \`run_sql\` tool if needed to inspect real numbers, then return a concise JSON object wrapped in \`\`\`json ... \`\`\` with:
{
  "answer": "1-2 sentence executive takeaway citing exact numbers",
  "visual": {
    "title": "Short chart title",
    "subtitle": "Concise subtitle",
    "type": "kpi|line|area|column|bar|stacked_bar|donut|pie|treemap|funnel|heatmap|gauge|table",
    "tableName": "<exact table name>",
    "xField": "<dimension column or omit for kpi/gauge>",
    "yField": "<metric column or measure id>",
    "agg": "sum|avg|count|count_distinct|min|max|measure",
    "legendField": "<optional split dimension or heatmap Y>",
    "numberFormat": "currency|percent|number|integer|compact"
  }
}`;

    const toolCalls: { name: string; summary: string }[] = [];
    let sqlUsed: string | undefined;
    let finalText = "";
    const signal = options?.signal;
    const fetchProvider = (endpoint: string, request: Parameters<typeof safeFetch>[1]) =>
      this.visualEngine.runWithLimit(() => safeFetch(endpoint, { ...request, signal }), signal);

    if (cfg.provider === "anthropic") {
      // Native Anthropic Messages API
      const res = await fetchProvider(`${cfg.baseUrl.replace(/\/+$/, "")}/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": cfg.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: cfg.model,
          max_tokens: 1024,
          system: systemPrompt,
          messages: [{ role: "user", content: question }],
        }),
      });
      if (!res.ok) throw new Error("AI provider rejected the request.");
      const body = parseInput(anthropicReply, await res.json());
      finalText = body.content?.map((c) => c.text ?? "").join("\n") ?? "";
    } else {
      // Standard OpenAI-compatible Chat Completions with Tool Calling (LiteLLM, OpenRouter, OpenAI, Gemini, Ollama)
      const messages: Record<string, unknown>[] = [
        { role: "system", content: systemPrompt },
        { role: "user", content: question },
      ];

      const tools = [
        {
          type: "function",
          function: {
            name: "run_sql",
            description: "Run read-only analytical DuckDB SQL (SELECT/WITH/SUMMARIZE) to compute exact metrics.",
            parameters: {
              type: "object",
              properties: { sql: { type: "string" } },
              required: ["sql"],
            },
          },
        },
      ];

      const endpoint = `${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`;
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;

      for (let step = 0; step < 3; step++) {
        const res = await fetchProvider(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: cfg.model,
            messages,
            tools,
            temperature: 0.1,
            max_tokens: 1024,
          }),
        });
        if (!res.ok) throw new Error("AI provider rejected the request.");
        const body = parseInput(openAiReply, await res.json());
        const msg = body.choices[0].message;
        if (!msg) break;

        if (msg.tool_calls && msg.tool_calls.length > 0) {
          messages.push({ role: "assistant", ...msg });
          for (const tc of msg.tool_calls) {
            const args = parseInput(schemas.sql, JSON.parse(tc.function.arguments));
            let resultText = JSON.stringify({ error: "The analytical query was rejected." });
            try {
              const rows = await this.visualEngine.runWithLimit(
                () => this.db.readOnlySqlBounded(args.sql, { maxRows: 25, maxBytes: SQL_TOOL_MAX_BYTES, signal }),
                signal
              );
              sqlUsed = args.sql;
              toolCalls.push({ name: "run_sql", summary: `${rows.length} rows` });
              resultText = JSON.stringify(rows);
            } catch (err) {
              if (err instanceof HttpError && (err.status === 413 || err.status === 429 || err.status === 503)) throw err;
              if (!(err instanceof HttpError)) throw err;
            }
            messages.push({ role: "tool", tool_call_id: tc.id, content: resultText });
          }
          continue;
        }

        finalText = msg.content ?? "";
        break;
      }
    }

    // Parse structured JSON block from LLM output
    const jsonMatch = finalText.match(/```json\s*([\s\S]*?)```/i) ?? finalText.match(/(\{[\s\S]*\})/);
    if (!jsonMatch) {
      return this.runLocalSchemaFallback(question, datasets, measures, options);
    }

    const parsed = parseInput(llmVisual, JSON.parse(jsonMatch[1]));
    const vSpec = parsed.visual;
    const validTable = datasets.find((dataset) => dataset.name === vSpec.tableName);
    if (!validTable) throw new Error("AI chose an unavailable dataset.");
    const resolvedType = vSpec?.type || "column";
    const isScalar = resolvedType === "kpi" || resolvedType === "gauge";
    const visual: VisualConfig = {
      id: `vis_ask_${crypto.randomUUID().slice(0, 6)}`,
      pageId: options?.pageId ?? "pg_overview",
      title: vSpec?.title || question.slice(0, 48),
      subtitle: vSpec?.subtitle || `Generated via ${AI_PROVIDER_PRESETS[cfg.provider].label} (${cfg.model})`,
      type: resolvedType,
      tableName: validTable.name,
      x: 0,
      y: 99,
      w: resolvedType === "kpi" ? 4 : 6,
      h: resolvedType === "kpi" ? 2 : 4,
      xField: isScalar ? undefined : vSpec?.xField,
      yFields: [
        {
          field: vSpec?.yField || "revenue",
          agg: vSpec?.agg || "sum",
          format: vSpec?.numberFormat || "number",
        },
      ],
      legendField: isScalar ? undefined : vSpec?.legendField,
      palette: "forest",
      kpiTint: "mint",
      showGrid: true,
      smooth: true,
      numberFormat: vSpec?.numberFormat || "number",
    };

    const data = await this.visualEngine.runVisualQuery(visual, [], options?.rlsRules, { signal: options?.signal });
    return {
      mode: "llm",
      providerLabel: `${AI_PROVIDER_PRESETS[cfg.provider].label} · ${cfg.model}`,
      answer: parsed.answer || `Generated ${visual.type} visual on ${visual.tableName}.`,
      sqlUsed,
      toolCalls,
      visual,
      data,
    };
  }

  /**
   * Built-in zero-API-key schema-aware NL-to-Visual engine so Ask Data works
   * instantaneously out of the box against live DuckDB tables and measures!
   */
  private async runLocalSchemaFallback(
    question: string,
    datasets: DatasetTable[],
    measures: Measure[],
    options?: { pageId?: string; rlsRules?: RlsRule[]; signal?: AbortSignal }
  ): Promise<AskDataResponse> {
    const q = question.toLowerCase();

    // 1. Pick best matching dataset
    let ds = datasets.find((d) => d.name === "sales_enriched") ?? datasets[0];
    if (/(mrr|arr|saas|plan|subscription|nrr|churn|expansion)/i.test(q)) {
      ds = datasets.find((d) => d.name === "raw_saas_subscriptions") ?? ds;
    } else if (/(ticket|sla|csat|queue|support|priority|response)/i.test(q)) {
      ds = datasets.find((d) => d.name === "raw_support_tickets") ?? ds;
    } else if (/(roas|cac|ad spend|marketing|lead)/i.test(q)) {
      ds = datasets.find((d) => d.name === "channel_roi") ?? ds;
    } else if (/(funnel|conversion|visitor|signup)/i.test(q)) {
      ds = datasets.find((d) => d.name === "saas_funnel") ?? ds;
    } else {
      for (const candidate of datasets) {
        if (q.includes(candidate.name.replace(/_/g, " ")) || q.includes(candidate.name)) {
          ds = candidate;
          break;
        }
      }
    }

    const colNames = (ds?.columns ?? []).map((c) => c.name);

    // 2. Pick chart type from intent keywords
    let type: VisualType = "column";
    if (/(trend|over time|monthly|month|trajectory|timeline)/i.test(q)) type = "line";
    else if (/(area)/i.test(q)) type = "area";
    else if (/(donut|pie|share|breakdown|mix|distribution)/i.test(q)) type = "donut";
    else if (/(heatmap|matrix|cross)/i.test(q)) type = "heatmap";
    else if (/(treemap)/i.test(q)) type = "treemap";
    else if (/(funnel)/i.test(q)) type = "funnel";
    else if (/(gauge|attainment|target)/i.test(q)) type = "gauge";
    else if (/(table|list|rows|detail)/i.test(q)) type = "table";
    else if (/(horizontal|rank|top|by region|by product|by queue)/i.test(q)) type = "bar";
    else if (/(total|what is|how much|how many|overall)/i.test(q) && !/\bby\b/i.test(q)) type = "kpi";

    // 3. Pick dimension(s)
    const dimCandidates = [
      "month",
      "quarter",
      "region",
      "category",
      "channel",
      "product_name",
      "customer_segment",
      "plan",
      "queue",
      "priority",
      "stage",
    ].filter((c) => colNames.includes(c));

    let xField: string | undefined;
    let legendField: string | undefined;

    for (const d of dimCandidates) {
      const spoken = d.replace(/_/g, " ");
      if (q.includes(spoken) || q.includes(d.split("_")[0])) {
        if (!xField) xField = d;
        else if (!legendField && d !== xField) legendField = d;
      }
    }
    if (!xField && type !== "kpi" && type !== "gauge") {
      xField =
        type === "line" || type === "area"
          ? dimCandidates.find((c) => c === "month" || c === "quarter") ?? dimCandidates[0]
          : dimCandidates.find((c) => c !== "month") ?? dimCandidates[0];
    }
    if (type === "heatmap" && !legendField) {
      legendField = dimCandidates.find((c) => c !== xField);
    }

    // 4. Pick metric or TS measure
    let yField = colNames.find((c) => /revenue|mrr|profit|tickets|accounts/i.test(c)) ?? colNames[0] ?? "revenue";
    let agg: VisualConfig["yFields"][number]["agg"] = "sum";
    let numberFormat: NumberFormat = "number";

    if (/margin/i.test(q) && measures.some((m) => m.id === "msr_gross_margin_pct") && ds.name === "sales_enriched") {
      yField = "msr_gross_margin_pct";
      agg = "measure";
      numberFormat = "percent";
    } else if (/(nrr|retention)/i.test(q) && measures.some((m) => m.id === "msr_saas_nrr")) {
      yField = "msr_saas_nrr";
      agg = "measure";
      numberFormat = "percent";
    } else if (/sla/i.test(q) && measures.some((m) => m.id === "msr_support_sla")) {
      yField = "msr_support_sla";
      agg = "measure";
      numberFormat = "percent";
    } else if (/profit/i.test(q) && colNames.includes("profit")) {
      yField = "profit";
      numberFormat = "currency";
    } else if (/revenue/i.test(q) && colNames.includes("revenue")) {
      yField = "revenue";
      numberFormat = "currency";
    } else if (/(mrr|expansion)/i.test(q) && colNames.includes("mrr")) {
      yField = /expansion/i.test(q) && colNames.includes("expansion_mrr") ? "expansion_mrr" : "mrr";
      numberFormat = "currency";
    } else if (/roas/i.test(q) && colNames.includes("roas")) {
      yField = "roas";
      agg = "avg";
      numberFormat = "number";
    } else if (/csat/i.test(q) && colNames.includes("csat_score")) {
      yField = "csat_score";
      agg = "avg";
      numberFormat = "number";
    } else if (/(response|speed)/i.test(q) && colNames.includes("first_response_mins")) {
      yField = "first_response_mins";
      agg = "avg";
      numberFormat = "number";
    } else if (/(order|ticket|count|volume)/i.test(q)) {
      yField = colNames.find((c) => /order_id|ticket_id/i.test(c)) ?? colNames[0];
      agg = "count";
      numberFormat = "integer";
    } else if (/revenue|profit|mrr|spend|price|cac/i.test(yField)) {
      numberFormat = "currency";
    }

    const labelize = (s: string) => s.replace(/^msr_/, "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    const title = xField ? `${labelize(yField)} by ${labelize(xField)}` : labelize(yField);

    const isScalar = type === "kpi" || type === "gauge";
    const visual: VisualConfig = {
      id: `vis_ask_${crypto.randomUUID().slice(0, 6)}`,
      pageId: options?.pageId ?? "pg_overview",
      title,
      subtitle: `Queried from ${ds.name} via Ask Data`,
      type,
      tableName: ds.name,
      x: 0,
      y: 99,
      w: type === "kpi" ? 4 : 6,
      h: type === "kpi" ? 2 : 4,
      xField: isScalar ? undefined : xField,
      yFields: [{ field: yField, agg, format: numberFormat }],
      legendField: isScalar ? undefined : legendField,
      palette: "forest",
      kpiTint: "mint",
      smooth: true,
      showGrid: true,
      numberFormat,
    };

    const data = await this.visualEngine.runVisualQuery(visual, [], options?.rlsRules, { signal: options?.signal });
    let answer = "";
    if (type === "kpi" || type === "gauge") {
      const val = Number(data.rows[0]?.y_0 ?? 0);
      const formatted =
        numberFormat === "currency"
          ? `$${Math.round(val).toLocaleString()}`
          : numberFormat === "percent"
            ? `${val.toFixed(1)}%`
            : Math.round(val * 100) / 100;
      answer = `${title} is ${formatted} across ${ds.name}.`;
    } else if (data.rows.length > 0) {
      const top = data.rows[0];
      const topVal = Number(top.y_0 ?? 0);
      const formattedTop =
        numberFormat === "currency"
          ? `$${Math.round(topVal).toLocaleString()}`
          : numberFormat === "percent"
            ? `${topVal.toFixed(1)}%`
            : Math.round(topVal * 100) / 100;
      answer = `Analyzed ${data.rows.length} groups from ${ds.name} in ${data.durationMs} ms. Leading segment: ${String(top.x ?? "Top")} (${formattedTop}).`;
    } else {
      answer = `No rows matched in ${ds.name} under the current security context.`;
    }

    return {
      mode: "local",
      providerLabel: "Built-in DuckDB NL Engine (configure LiteLLM / OpenAI / Anthropic for LLM mode)",
      answer,
      toolCalls: [{ name: "query_visual_data", summary: `${ds.name} (${data.rows.length} pts in ${data.durationMs} ms)` }],
      visual,
      data,
    };
  }
}
