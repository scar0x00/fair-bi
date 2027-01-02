import { useCallback, useEffect, useId, useMemo, useState } from "react";
import {
  Bot,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Play,
  RefreshCw,
  Shield,
  Terminal,
  Wrench,
  AlertCircle,
  BookOpen,
} from "lucide-react";
import type { McpAuditEntry } from "@shared/types";
import { api } from "@web/lib/api";
import type { NotifyFn } from "@web/lib/toast";
import { validateJsonObjectInput } from "@web/lib/uiHelpers";
import { buildMcpHttpConfig } from "./mcpWorkspaceState";

interface McpWorkspaceProps {
  onDataChanged: () => void;
  onNotify: NotifyFn;
}

interface McpInfoState {
  endpoint: string;
  transport: string;
  authRequired: boolean;
  tools: { name: string; category: string; description: string; sampleArgs: Record<string, unknown> }[];
  resources: { uri: string; description: string }[];
  prompts: { name: string; description: string }[];
  logs: McpAuditEntry[];
}

export function McpWorkspace({ onDataChanged, onNotify }: McpWorkspaceProps) {
  const uid = useId();
  const [info, setInfo] = useState<McpInfoState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedTool, setSelectedTool] = useState<string>("list_datasets");
  const [argsDraft, setArgsDraft] = useState<string>("{}");
  const [testing, setTesting] = useState(false);
  const [testOutput, setTestOutput] = useState<string>("");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [snippetTab, setSnippetTab] = useState<"http" | "stdio">("http");

  const argsValidation = useMemo(() => validateJsonObjectInput(argsDraft), [argsDraft]);

  const loadInfo = useCallback(async () => {
    const data = await api.getMcpInfo();
    setInfo(data);
    setLoadError(null);
  }, []);

  useEffect(() => {
    loadInfo().catch((err) => {
      setLoadError(err instanceof Error ? err.message : "Failed to load MCP server metadata.");
    });
  }, [loadInfo]);

  const handleSelectTool = (toolName: string) => {
    setSelectedTool(toolName);
    const tool = info?.tools.find((t) => t.name === toolName);
    setArgsDraft(JSON.stringify(tool?.sampleArgs ?? {}, null, 2));
  };

  const handleCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
      onNotify("Copied to clipboard", "success");
    } catch {
      onNotify("Could not copy to clipboard", "error");
    }
  };

  const handleTestTool = async () => {
    if (!argsValidation.valid) {
      onNotify(argsValidation.error, "error");
      return;
    }
    setTesting(true);
    try {
      const res = await api.testMcpTool(selectedTool, argsValidation.parsed);
      setTestOutput(JSON.stringify(res.response, null, 2));
      await loadInfo().catch(() => {});
      if (
        [
          "import_dataset",
          "create_or_update_query",
          "run_ts_query",
          "refresh_all_queries",
          "create_measure",
          "create_relationship",
          "create_report",
          "add_or_update_visual",
        ].includes(selectedTool)
      ) {
        onDataChanged();
      }
      onNotify(`MCP tool "${selectedTool}" executed`, "success");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setTestOutput(msg);
      onNotify(msg, "error");
    } finally {
      setTesting(false);
    }
  };

  const endpoint = info?.endpoint ?? `${window.location.origin}/mcp`;

  const httpConfigSnippet = buildMcpHttpConfig(endpoint, Boolean(info?.authRequired));

  const stdioConfigSnippet = JSON.stringify(
    {
      mcpServers: {
        "fair-bi": {
          command: "bun",
          args: ["run", "mcp:stdio"],
        },
      },
    },
    null,
    2
  );

  const categories = Array.from(new Set((info?.tools ?? []).map((t) => t.category)));

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden md:flex-row">
      {/* Mobile Tool Picker */}
      <div className="flex items-center gap-2 border-b border-[#E4E8E0] bg-white px-4 py-2 md:hidden">
        <Wrench className="h-4 w-4 shrink-0 text-[#3B7A57]" aria-hidden="true" />
        <select
          aria-label="Select MCP tool"
          value={selectedTool}
          onChange={(e) => handleSelectTool(e.target.value)}
          className="min-w-0 flex-1 rounded-full border border-[#E4E8E0] bg-[#F8F9F7] px-3 py-1.5 font-mono-code text-[12px] font-semibold text-[#111813]"
        >
          {(info?.tools ?? []).map((t) => (
            <option key={t.name} value={t.name}>
              {t.name}
            </option>
          ))}
        </select>
      </div>

      {/* Desktop Left Tool Catalog */}
      <aside className="hidden w-80 shrink-0 flex-col border-r border-[#E4E8E0] bg-white md:flex">
        <div className="flex items-center justify-between border-b border-[#E4E8E0] px-4 py-3">
          <div>
            <h2 className="text-[14px] font-semibold text-[#111813]">MCP Tools ({info?.tools.length ?? 0})</h2>
            <p className="text-[11px] text-[#5E6961]">Click any tool to test live</p>
          </div>
          <button
            type="button"
            aria-label="Refresh MCP tool catalog and logs"
            onClick={() =>
              loadInfo().catch((err) =>
                onNotify(err instanceof Error ? err.message : "Failed to refresh MCP info", "error")
              )
            }
            className="pressable tap-target flex h-7 w-7 items-center justify-center rounded-full bg-[#F1F3EE] text-[#515D54] hover:bg-[#E4E8E0]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-3">
          {categories.map((cat) => (
            <div key={cat}>
              <div className="px-2 pb-1.5 text-[11px] font-semibold text-[#5E6961]">{cat}</div>
              <div className="space-y-1">
                {(info?.tools ?? [])
                  .filter((t) => t.category === cat)
                  .map((tool) => {
                    const active = tool.name === selectedTool;
                    return (
                      <button
                        key={tool.name}
                        type="button"
                        onClick={() => handleSelectTool(tool.name)}
                        className={`pressable w-full rounded-xl px-3 py-2 text-left ${
                          active ? "bg-[#111813] text-white" : "text-[#111813] hover:bg-[#F1F3EE]"
                        }`}
                      >
                        <div className="flex items-center gap-1.5">
                          <Wrench
                            className={`h-3.5 w-3.5 shrink-0 ${active ? "text-[#9FE870]" : "text-[#3B7A57]"}`}
                            aria-hidden="true"
                          />
                          <span className="truncate font-mono-code text-[12px] font-semibold">{tool.name}</span>
                        </div>
                        <p className={`mt-0.5 line-clamp-2 text-[11px] ${active ? "text-white/75" : "text-[#5E6961]"}`}>
                          {tool.description}
                        </p>
                      </button>
                    );
                  })}
              </div>
            </div>
          ))}
        </div>
      </aside>

      {/* Main Connection + Live Playground + Audit Log */}
      <div className="flex min-w-0 flex-1 flex-col space-y-5 overflow-y-auto p-4 pb-24 sm:p-5 md:pb-6">
        {loadError && (
          <p role="alert" className="rounded-xl border border-[#F5C2C0] bg-[#FFF5F5] px-4 py-2.5 text-[12px] text-[#B42318]">
            {loadError}
          </p>
        )}

        {/* Connection Card */}
        <div className="grid min-w-0 gap-4 lg:grid-cols-12">
          <div className="min-w-0 rounded-2xl border border-[#E4E8E0] bg-white p-4 sm:p-5 lg:col-span-7">
            <div className="flex flex-wrap items-start justify-between gap-3 xl:flex-nowrap">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#E5F7D4] text-[#163300]">
                  <Bot className="h-4.5 w-4.5" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <h1 className="text-[16px] font-bold text-[#111813]">Model Context Protocol Server</h1>
                  <p className="text-[12px] text-[#515D54]">
                    Connect Claude, Cursor, Codex, T3 Code, or custom agents directly to DuckDB, Bun TS queries, and reports.
                  </p>
                </div>
              </div>
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[#E5F7D4] px-2.5 py-1 text-[11px] font-semibold text-[#163300]">
                <Shield className="h-3 w-3" aria-hidden="true" />
                {info?.authRequired ? "Bearer Protected" : "Open Local Mode"}
              </span>
            </div>

            {/* Live Endpoint Pill */}
            <div className="mt-4 flex flex-col gap-2.5 rounded-xl border border-[#E4E8E0] bg-[#F6F7F5] px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 flex-1">
                <div className="text-[11px] font-semibold text-[#515D54]">Streamable HTTP Endpoint</div>
                <div className="break-all font-mono-code text-[13px] font-semibold text-[#111813]">{endpoint}</div>
              </div>
              <button
                type="button"
                onClick={() => void handleCopy("endpoint", endpoint)}
                className="pressable inline-flex min-h-9 shrink-0 items-center justify-center gap-1.5 self-start rounded-full bg-[#111813] px-3.5 py-2 text-[11px] font-semibold text-white hover:bg-[#163300] sm:self-auto sm:py-1.5"
              >
                {copiedKey === "endpoint" ? (
                  <Check className="h-3.5 w-3.5 text-[#9FE870]" aria-hidden="true" />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                {copiedKey === "endpoint" ? "Copied" : "Copy URL"}
              </button>
            </div>

            {/* Resources & Prompts Summary */}
            <div className="mt-4 grid min-w-0 gap-3 sm:grid-cols-2">
              <div className="min-w-0 rounded-xl border border-[#ECEFE9] bg-[#FAFBF9] p-3">
                <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-[#111813]">
                  <BookOpen className="h-3.5 w-3.5 shrink-0 text-[#3B7A57]" aria-hidden="true" /> Resources ({info?.resources.length ?? 0})
                </div>
                <div className="space-y-1 font-mono-code text-[11px] text-[#515D54]">
                  {(info?.resources ?? []).map((r) => (
                    <div key={r.uri} className="truncate">
                      {r.uri}
                    </div>
                  ))}
                </div>
              </div>
              <div className="min-w-0 rounded-xl border border-[#ECEFE9] bg-[#FAFBF9] p-3">
                <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-[#111813]">
                  <Terminal className="h-3.5 w-3.5 shrink-0 text-[#3B7A57]" aria-hidden="true" /> Prompts ({info?.prompts.length ?? 0})
                </div>
                <div className="space-y-1 font-mono-code text-[11px] text-[#515D54]">
                  {(info?.prompts ?? []).map((p) => (
                    <div key={p.name} className="truncate">
                      {p.name}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>

          {/* Client Setup Config Card */}
          <div className="flex min-w-0 flex-col rounded-2xl border border-[#E4E8E0] bg-white p-4 sm:p-5 lg:col-span-5">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 max-w-full items-center gap-1 rounded-full bg-[#F1F3EE] p-1">
                <button
                  type="button"
                  onClick={() => setSnippetTab("http")}
                  className={`pressable whitespace-nowrap rounded-full px-3 py-1.5 text-[11px] font-semibold sm:py-1 ${
                    snippetTab === "http" ? "bg-[#111813] text-white" : "text-[#515D54]"
                  }`}
                >
                  HTTP / Docker
                </button>
                <button
                  type="button"
                  onClick={() => setSnippetTab("stdio")}
                  className={`pressable whitespace-nowrap rounded-full px-3 py-1.5 text-[11px] font-semibold sm:py-1 ${
                    snippetTab === "stdio" ? "bg-[#111813] text-white" : "text-[#515D54]"
                  }`}
                >
                  Local stdio
                </button>
              </div>
              <button
                type="button"
                onClick={() => void handleCopy("snippet", snippetTab === "http" ? httpConfigSnippet : stdioConfigSnippet)}
                className="pressable inline-flex min-h-9 shrink-0 items-center justify-center gap-1 rounded-full border border-[#E4E8E0] px-3 py-2 text-[11px] font-semibold text-[#111813] hover:bg-[#F1F3EE] sm:min-h-0 sm:px-2.5 sm:py-1"
              >
                {copiedKey === "snippet" ? (
                  <Check className="h-3 w-3 text-[#3B7A57]" aria-hidden="true" />
                ) : (
                  <Copy className="h-3 w-3" aria-hidden="true" />
                )}
                Copy JSON
              </button>
            </div>
            <pre className="min-w-0 max-w-full flex-1 overflow-x-auto rounded-xl bg-[#F6F7F5] p-3.5 font-mono-code text-[11px] leading-relaxed text-[#111813]">
              {snippetTab === "http" ? httpConfigSnippet : stdioConfigSnippet}
            </pre>
            <p className="mt-2.5 break-words text-[11px] text-[#5E6961]">
              {info?.authRequired ? (
                <>
                  Replace <code className="font-mono-code text-[#111813]">{"<FAIR_BI_MCP_TOKEN>"}</code> with your MCP token.
                </>
              ) : (
                <>
                  Set <code className="font-mono-code text-[#111813]">FAIR_BI_MCP_TOKEN</code> in Docker to require Bearer auth.
                </>
              )}
            </p>
          </div>
        </div>

        {/* Interactive MCP Playground — F25: inline JSON validation + matched desktop column height */}
        <div className="min-w-0 rounded-2xl border border-[#E4E8E0] bg-white p-4 sm:p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="break-words text-[14px] font-bold text-[#111813]">
                Interactive Tool Playground · <span className="font-mono-code text-[#163300]">{selectedTool}</span>
              </h2>
              <p className="break-words text-[12px] text-[#515D54]">
                {info?.tools.find((t) => t.name === selectedTool)?.description}
              </p>
            </div>
            <button
              type="button"
              disabled={testing || !argsValidation.valid}
              onClick={handleTestTool}
              className="pressable inline-flex min-h-9 shrink-0 items-center justify-center gap-1.5 rounded-full bg-[#9FE870] px-4 py-2 text-[12px] font-bold text-[#122B05] hover:bg-[#8FDE5D] disabled:opacity-60 sm:py-1.5"
            >
              <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
              {testing ? "Calling /mcp..." : "Invoke via /mcp"}
            </button>
          </div>

          <div className="grid min-w-0 items-stretch gap-3 lg:grid-cols-2">
            <div className="flex min-w-0 flex-col">
              <label htmlFor={`${uid}-mcp-args`} className="mb-1 block text-[11px] font-semibold text-[#515D54]">
                JSON Arguments
              </label>
              <textarea
                id={`${uid}-mcp-args`}
                aria-invalid={!argsValidation.valid}
                value={argsDraft}
                onChange={(e) => setArgsDraft(e.target.value)}
                rows={7}
                className={`min-h-[178px] w-full min-w-0 max-w-full flex-1 rounded-xl border bg-[#FAFBF9] p-3 font-mono-code text-[12px] text-[#111813] focus:bg-white focus:outline-none ${
                  argsValidation.valid
                    ? "border-[#E4E8E0] focus:border-[#163300]"
                    : "border-[#D92D20] focus:border-[#B42318]"
                }`}
              />
              {!argsValidation.valid && (
                <p role="alert" className="mt-1.5 text-[11px] font-medium text-[#B42318]">
                  {argsValidation.error}
                </p>
              )}
            </div>
            <div className="flex min-w-0 flex-col">
              <span className="mb-1 block text-[11px] font-semibold text-[#515D54]">JSON-RPC Response</span>
              <pre className="h-[178px] min-h-[178px] min-w-0 max-w-full flex-1 overflow-auto rounded-xl border border-[#E4E8E0] bg-[#F6F7F5] p-3 font-mono-code text-[11px] text-[#111813] lg:h-auto lg:max-h-[260px]">
                {testOutput || "Click 'Invoke via /mcp' to send a real MCP tools/call request."}
              </pre>
            </div>
          </div>
        </div>

        {/* Live MCP Audit Log */}
        <div className="min-w-0 rounded-2xl border border-[#E4E8E0] bg-white p-4 sm:p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Clock className="h-4 w-4 shrink-0 text-[#163300]" aria-hidden="true" />
              <h2 className="text-[14px] font-bold text-[#111813]">Recent Agent Activity</h2>
            </div>
            <span className="text-[11px] text-[#5E6961] tabular-nums">{info?.logs.length ?? 0} logged calls</span>
          </div>

          {(info?.logs.length ?? 0) === 0 ? (
            <div className="rounded-xl bg-[#F6F7F5] p-4 text-center text-[12px] text-[#5E6961]">
              No agent tool calls recorded yet. Test a tool above or connect an MCP client to see live telemetry here.
            </div>
          ) : (
            <div className="divide-y divide-[#F1F3EE] overflow-hidden rounded-xl border border-[#ECEFE9]">
              {info!.logs.slice(0, 12).map((log) => (
                <div key={log.id} className="flex flex-wrap items-center justify-between gap-2 bg-white px-3.5 py-2.5 text-[12px]">
                  <div className="flex min-w-0 items-center gap-2.5">
                    {log.status === "success" ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[#3B7A57]" aria-hidden="true" />
                    ) : (
                      <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[#B42318]" aria-hidden="true" />
                    )}
                    <span className="shrink-0 font-mono-code font-semibold text-[#111813]">{log.toolName}</span>
                    <span className="min-w-0 truncate text-[#515D54]">{log.summary}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-3 text-[11px] text-[#5E6961] tabular-nums">
                    <span>{log.durationMs} ms</span>
                    <span>{new Date(log.executedAt).toLocaleTimeString()}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
