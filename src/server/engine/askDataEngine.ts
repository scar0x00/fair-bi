import crypto from "node:crypto";
import { FairBIDatabase, escapeSqlLiteral, sanitizeIdentifier } from "../db/duckdb";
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

export class AskDataEngine {
  constructor(
    private db: FairBIDatabase,
    private visualEngine: VisualQueryEngine
  ) {}

  async getStoredConfig(): Promise<StoredAiConfig> {
    const row = await this.db.queryOne<{ value_json: string }>(
      `SELECT value_json FROM _bi_settings WHERE key = 'ai_config'`
    );
    if (row?.value_json) {
      try {
        const parsed = JSON.parse(row.value_json) as Partial<StoredAiConfig>;
        const provider = parsed.provider ?? "litellm";
        const preset = AI_PROVIDER_PRESETS[provider] ?? AI_PROVIDER_PRESETS.litellm;
        return {
          provider,
          baseUrl: parsed.baseUrl || preset.baseUrl,
          model: parsed.model || preset.defaultModel,
          apiKey: parsed.apiKey ?? "",
        };
      } catch {
        // fallback to env
      }
    }

    const envProvider = (process.env.FAIR_BI_AI_PROVIDER as AiProviderKind) || "litellm";
    const preset = AI_PROVIDER_PRESETS[envProvider] ?? AI_PROVIDER_PRESETS.litellm;
    return {
      provider: envProvider,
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
    const preset = AI_PROVIDER_PRESETS[provider] ?? AI_PROVIDER_PRESETS.litellm;
    const next: StoredAiConfig = {
      provider,
      baseUrl: (input.baseUrl ?? cur.baseUrl ?? preset.baseUrl).trim(),
      model: (input.model ?? cur.model ?? preset.defaultModel).trim(),
      apiKey: input.apiKey !== undefined ? input.apiKey.trim() : cur.apiKey,
    };

    await this.db.exec(`
      INSERT OR REPLACE INTO _bi_settings (key, value_json, updated_at)
      VALUES ('ai_config', ${escapeSqlLiteral(JSON.stringify(next))}, ${escapeSqlLiteral(new Date().toISOString())})
    `);

    return {
      provider: next.provider,
      baseUrl: next.baseUrl,
      model: next.model,
      hasApiKey: Boolean(next.apiKey),
    };
  }

  private async loadSchemaContext(): Promise<{ datasets: DatasetTable[]; measures: Measure[] }> {
    const dsRows = await this.db.query<{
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

    const mRows = await this.db.query<{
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

  async ask(question: string, options?: { pageId?: string; rlsRules?: RlsRule[] }): Promise<AskDataResponse> {
    const cfg = await this.getStoredConfig();
    const { datasets, measures } = await this.loadSchemaContext();
    const canCallRemoteLlm = Boolean(cfg.apiKey) || cfg.provider === "ollama";

    if (canCallRemoteLlm) {
      try {
        return await this.runLlmAgent(question, cfg, datasets, measures, options);
      } catch (err) {
        const fallback = await this.runLocalSchemaFallback(question, datasets, measures, options);
        const reason = err instanceof Error ? err.message : String(err);
        return {
          ...fallback,
          answer: `${fallback.answer} (Note: ${AI_PROVIDER_PRESETS[cfg.provider].label} call fell back to local DuckDB parser: ${reason})`,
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
    options?: { pageId?: string; rlsRules?: RlsRule[] }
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

    if (cfg.provider === "anthropic") {
      // Native Anthropic Messages API
      const res = await fetch(`${cfg.baseUrl.replace(/\/+$/, "")}/messages`, {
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
      if (!res.ok) throw new Error(`Anthropic HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const body = (await res.json()) as { content?: { type: string; text?: string }[] };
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
        const res = await fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: cfg.model,
            messages,
            tools,
            temperature: 0.1,
          }),
        });
        if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
        const body = (await res.json()) as {
          choices?: {
            message?: {
              content?: string | null;
              tool_calls?: { id: string; function: { name: string; arguments: string } }[];
            };
          }[];
        };
        const msg = body.choices?.[0]?.message;
        if (!msg) break;

        if (msg.tool_calls && msg.tool_calls.length > 0) {
          messages.push(msg);
          for (const tc of msg.tool_calls) {
            if (tc.function.name === "run_sql") {
              const args = JSON.parse(tc.function.arguments || "{}") as { sql?: string };
              const q = (args.sql ?? "").trim();
              sqlUsed = q;
              let resultText = "";
              if (/^(SELECT|WITH|DESCRIBE|SHOW|SUMMARIZE)\b/i.test(q)) {
                const rows = await this.db.query(q);
                toolCalls.push({ name: "run_sql", summary: `${rows.length} rows` });
                resultText = JSON.stringify(rows.slice(0, 25));
              } else {
                resultText = JSON.stringify({ error: "Only read-only SELECT allowed" });
              }
              messages.push({ role: "tool", tool_call_id: tc.id, content: resultText });
            }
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

    const parsed = JSON.parse(jsonMatch[1]) as {
      answer?: string;
      visual?: {
        title?: string;
        subtitle?: string;
        type?: VisualType;
        tableName?: string;
        xField?: string;
        yField?: string;
        agg?: VisualConfig["yFields"][number]["agg"];
        legendField?: string;
        numberFormat?: NumberFormat;
      };
    };

    const vSpec = parsed.visual;
    const validTable = datasets.find((d) => d.name === vSpec?.tableName)?.name ?? datasets[0]?.name ?? "sales_enriched";
    const visual: VisualConfig = {
      id: `vis_ask_${crypto.randomUUID().slice(0, 6)}`,
      pageId: options?.pageId ?? "pg_overview",
      title: vSpec?.title || question.slice(0, 48),
      subtitle: vSpec?.subtitle || `Generated via ${AI_PROVIDER_PRESETS[cfg.provider].label} (${cfg.model})`,
      type: vSpec?.type || "column",
      tableName: sanitizeIdentifier(validTable),
      x: 0,
      y: 99,
      w: vSpec?.type === "kpi" ? 4 : 6,
      h: vSpec?.type === "kpi" ? 2 : 4,
      xField: vSpec?.xField,
      yFields: [
        {
          field: vSpec?.yField || "revenue",
          agg: vSpec?.agg || "sum",
          format: vSpec?.numberFormat || "number",
        },
      ],
      legendField: vSpec?.legendField,
      palette: "forest",
      kpiTint: "mint",
      showGrid: true,
      smooth: true,
      numberFormat: vSpec?.numberFormat || "number",
    };

    const data = await this.visualEngine.runVisualQuery(visual, [], options?.rlsRules);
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
    options?: { pageId?: string; rlsRules?: RlsRule[] }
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
      xField: type === "kpi" || type === "gauge" ? undefined : xField,
      yFields: [{ field: yField, agg, format: numberFormat }],
      legendField,
      palette: "forest",
      kpiTint: "mint",
      smooth: true,
      showGrid: true,
      numberFormat,
    };

    const data = await this.visualEngine.runVisualQuery(visual, [], options?.rlsRules);

    // Construct crisp natural-language summary from the real DuckDB rows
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
