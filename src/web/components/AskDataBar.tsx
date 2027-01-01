import { useEffect, useState } from "react";
import { Pin, Send, Settings2, Sparkles, X } from "lucide-react";
import type { AiProviderKind, AiSettings, AskDataResponse, Measure, VisualConfig } from "@shared/types";
import { api } from "@web/lib/api";
import { buildEChartsOption } from "@web/lib/echartsBuilder";
import { formatValue } from "@web/lib/format";
import { EChartCanvas } from "./EChartCanvas";
import { AskDataSkeleton } from "./Skeletons";

interface AskDataBarProps {
  pageId: string;
  activeRoleId: string | null;
  measures: Measure[];
  onPinVisual: (visual: VisualConfig) => void;
  onNotify: (msg: string) => void;
}

const SUGGESTIONS = [
  "Monthly revenue trend",
  "Compare revenue by region",
  "Donut of MRR share by plan",
  "Support tickets heatmap by priority and queue",
  "What is our gross margin?",
];

export function AskDataBar({ pageId, activeRoleId, measures, onPinVisual, onNotify }: AskDataBarProps) {
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [result, setResult] = useState<AskDataResponse | null>(null);
  const [showConfig, setShowConfig] = useState(false);
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [presets, setPresets] = useState<Record<AiProviderKind, { label: string; baseUrl: string; defaultModel: string }> | null>(null);
  const [provider, setProvider] = useState<AiProviderKind>("litellm");
  const [baseUrl, setBaseUrl] = useState("http://localhost:4000/v1");
  const [model, setModel] = useState("gpt-4o-mini");
  const [apiKey, setApiKey] = useState("");
  const [savingCfg, setSavingCfg] = useState(false);

  useEffect(() => {
    api
      .getAiSettings()
      .then((res) => {
        setSettings(res.settings);
        setPresets(res.presets);
        setProvider(res.settings.provider);
        setBaseUrl(res.settings.baseUrl);
        setModel(res.settings.model);
      })
      .catch(() => {});
  }, []);

  const submitQuestion = async (qText?: string) => {
    const q = (qText ?? question).trim();
    if (!q) return;
    setQuestion(q);
    setAsking(true);
    try {
      const res = await api.askData({ question: q, pageId, roleId: activeRoleId });
      setResult(res);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Ask Data failed");
    } finally {
      setAsking(false);
    }
  };

  const handleSaveConfig = async () => {
    setSavingCfg(true);
    try {
      const res = await api.saveAiSettings({
        provider,
        baseUrl,
        model,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      });
      setSettings(res.settings);
      setApiKey("");
      setShowConfig(false);
      onNotify(`Saved AI provider: ${presets?.[provider]?.label ?? provider} (${model})`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to save AI settings");
    } finally {
      setSavingCfg(false);
    }
  };

  return (
    <div className="no-print border-b border-[#E4E8E0] bg-white px-4 py-2.5 sm:px-5">
      <div className="flex items-center gap-2">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submitQuestion();
          }}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-full border border-[#E4E8E0] bg-[#F6F7F5] px-3 py-1.5 focus-within:border-[#163300] focus-within:bg-white"
        >
          <Sparkles className="h-4 w-4 shrink-0 text-[#3B7A57]" />
          <input
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="Ask Data anything (e.g. Monthly revenue trend, MRR by plan, Support SLA)..."
            className="min-w-0 flex-1 bg-transparent text-[13px] text-[#111813] placeholder:text-[#69756C] focus:outline-none"
          />
          <button
            type="submit"
            disabled={asking || !question.trim()}
            className="pressable inline-flex shrink-0 items-center gap-1 rounded-full bg-[#111813] px-3 py-1 text-[11px] font-semibold text-white hover:bg-[#163300] disabled:opacity-45"
          >
            <Send className="h-3 w-3" />
            <span className="hidden sm:inline">{asking ? "Analyzing..." : "Ask"}</span>
          </button>
        </form>

        <button
          type="button"
          onClick={() => setShowConfig((v) => !v)}
          title="Configure LiteLLM / OpenAI / Anthropic / Gemini / Ollama"
          className={`pressable inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border px-3 text-[12px] font-semibold ${
            showConfig
              ? "border-[#111813] bg-[#111813] text-white"
              : "border-[#E4E8E0] bg-white text-[#515D54] hover:bg-[#F1F3EE] hover:text-[#111813]"
          }`}
        >
          <Settings2 className="h-3.5 w-3.5" />
          <span className="hidden md:inline">
            {settings?.hasApiKey || settings?.provider === "ollama"
              ? `${presets?.[settings.provider]?.label ?? settings.provider}`
              : "AI Setup"}
          </span>
        </button>
      </div>

      {/* Quick Prompts (horizontally scrollable on phone) */}
      {!result && !asking && !showConfig && (
        <div className="no-scrollbar mt-2 flex items-center gap-1.5 overflow-x-auto pb-0.5">
          {SUGGESTIONS.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => submitQuestion(s)}
              className="pressable shrink-0 rounded-full border border-[#ECEFE9] bg-[#FAFBF9] px-2.5 py-1 text-[11px] font-medium text-[#515D54] hover:border-[#CFD6CA] hover:text-[#111813]"
            >
              {s}
            </button>
          ))}
        </div>
      )}

      {/* Ask Data Thinking Skeleton */}
      {asking && <AskDataSkeleton />}

      {/* AI Provider Config Panel (LiteLLM / OpenRouter / OpenAI / Gemini / Anthropic / Ollama) */}
      {showConfig && (
        <div className="fair-reveal mt-3 rounded-2xl border border-[#E4E8E0] bg-[#FAFBF9] p-4 text-[12px]">
          <div className="mb-2.5 flex items-center justify-between">
            <div>
              <h3 className="font-semibold text-[#111813]">Ask Data LLM Provider (LiteLLM & Multi-Provider)</h3>
              <p className="text-[11px] text-[#69756C]">
                Works natively with LiteLLM Proxy, OpenRouter, OpenAI, Gemini, Anthropic, or local Ollama. Without a key, Fair BI uses its built-in DuckDB NL parser.
              </p>
            </div>
            <button type="button" onClick={() => setShowConfig(false)} className="text-[#515D54] hover:text-[#111813]">
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <label className="mb-1 block text-[11px] font-semibold text-[#515D54]">Provider</label>
              <select
                value={provider}
                onChange={(e) => {
                  const next = e.target.value as AiProviderKind;
                  setProvider(next);
                  if (presets?.[next]) {
                    setBaseUrl(presets[next].baseUrl);
                    setModel(presets[next].defaultModel);
                  }
                }}
                className="w-full rounded-lg border border-[#E4E8E0] bg-white px-2.5 py-1.5"
              >
                <option value="litellm">LiteLLM Proxy</option>
                <option value="openrouter">OpenRouter</option>
                <option value="openai">OpenAI</option>
                <option value="gemini">Google Gemini</option>
                <option value="anthropic">Anthropic</option>
                <option value="ollama">Ollama (Local)</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-semibold text-[#515D54]">Base URL</label>
              <input
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                className="w-full rounded-lg border border-[#E4E8E0] bg-white px-2.5 py-1.5 font-mono-code text-[11px]"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-semibold text-[#515D54]">Model</label>
              <input
                value={model}
                onChange={(e) => setModel(e.target.value)}
                className="w-full rounded-lg border border-[#E4E8E0] bg-white px-2.5 py-1.5 font-mono-code text-[11px]"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-semibold text-[#515D54]">
                API Key {settings?.hasApiKey ? "(configured)" : "(optional for Ollama)"}
              </label>
              <input
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={settings?.hasApiKey ? "•••••••• (leave blank to keep)" : "sk-..."}
                className="w-full rounded-lg border border-[#E4E8E0] bg-white px-2.5 py-1.5 font-mono-code text-[11px]"
              />
            </div>
          </div>

          <div className="mt-3 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowConfig(false)}
              className="rounded-full px-3 py-1.5 font-semibold text-[#515D54]"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={savingCfg}
              onClick={handleSaveConfig}
              className="rounded-full bg-[#9FE870] px-4 py-1.5 font-bold text-[#122B05] hover:bg-[#8FDE5D]"
            >
              {savingCfg ? "Saving..." : "Save Provider"}
            </button>
          </div>
        </div>
      )}

      {/* Ask Data Live Answer + Generated ECharts Visual Preview */}
      {result && !asking && (
        <div className="fair-reveal mt-3 rounded-2xl border border-[#DCE5D5] bg-[#FAFBF9] p-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-full bg-[#E5F7D4] px-2.5 py-0.5 text-[10px] font-bold text-[#163300]">
                  {result.mode === "llm" ? result.providerLabel : "Local DuckDB NL"}
                </span>
                <span className="text-[11px] text-[#69756C] tabular-nums">{result.data.durationMs} ms</span>
              </div>
              <p className="mt-1.5 text-[13px] font-medium text-[#111813]">{result.answer}</p>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  onPinVisual({ ...result.visual, pageId });
                  setResult(null);
                  setQuestion("");
                  onNotify(`Pinned "${result.visual.title}" to current page`);
                }}
                className="inline-flex items-center gap-1.5 rounded-full bg-[#9FE870] px-3.5 py-1.5 text-[12px] font-bold text-[#122B05] hover:bg-[#8FDE5D]"
              >
                <Pin className="h-3.5 w-3.5" /> Pin to Report
              </button>
              <button
                type="button"
                onClick={() => setResult(null)}
                className="flex h-8 w-8 items-center justify-center rounded-full bg-white border border-[#E4E8E0] text-[#515D54] hover:text-[#111813]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div className="mt-3 rounded-xl border border-[#E4E8E0] bg-white p-3">
            {result.visual.type === "kpi" ? (
              <div className="flex items-center justify-between py-2">
                <div>
                  <div className="text-[12px] font-semibold text-[#515D54]">{result.visual.title}</div>
                  <div className="text-[11px] text-[#69756C]">{result.visual.subtitle}</div>
                </div>
                <div className="text-[28px] font-bold tabular-nums text-[#163300]">
                  {formatValue(result.data.rows[0]?.y_0, result.visual.numberFormat)}
                </div>
              </div>
            ) : (
              <div className="h-56 w-full">
                <EChartCanvas option={buildEChartsOption(result.visual, result.data.rows, measures)} />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
