import { useEffect, useRef, useState } from "react";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { javascript } from "@codemirror/lang-javascript";
import { syntaxHighlighting, defaultHighlightStyle, bracketMatching } from "@codemirror/language";
import {
  CheckCircle2,
  Clock,
  Code2,
  Database,
  Play,
  Plus,
  Save,
  Sparkles,
  Terminal,
  Trash2,
  AlertCircle,
} from "lucide-react";
import type { DatasetTable, QueryExecutionResult, QueryRunLog, TsQuery } from "@shared/types";
import { api } from "@web/lib/api";
import { TableSkeleton } from "./Skeletons";

interface TsQueryStudioProps {
  queries: TsQuery[];
  datasets: DatasetTable[];
  onDataChanged: () => void;
  onNotify: (msg: string) => void;
}

const QUERY_TEMPLATES: { name: string; targetTable: string; code: string }[] = [
  {
    name: "Regional Segment Summary",
    targetTable: "regional_segment_summary",
    code: `import type { QueryContext } from "fair-bi/query";

export default async function query(ctx: QueryContext) {
  const sales = await ctx.df("sales_enriched");

  return sales
    .groupBy(["region", "customer_segment"], (rows) => {
      const revenue = ctx.math.round(ctx.math.sum(rows.map((r) => Number(r.revenue))), 2);
      const profit = ctx.math.round(ctx.math.sum(rows.map((r) => Number(r.profit))), 2);
      return {
        orders: rows.length,
        revenue,
        profit,
        margin_pct: revenue > 0 ? ctx.math.round((profit / revenue) * 100, 1) : 0,
      };
    })
    .sortBy("revenue", "desc");
}
`,
  },
  {
    name: "Rolling 3-Month Moving Avg",
    targetTable: "rolling_revenue_3m",
    code: `import type { QueryContext } from "fair-bi/query";

export default async function query(ctx: QueryContext) {
  const monthly = await ctx.table("monthly_performance");

  return monthly.map((row, idx) => {
    const window = monthly.slice(Math.max(0, idx - 2), idx + 1);
    const ma3 = ctx.math.round(ctx.math.avg(window.map((w) => Number(w.revenue))), 2);
    return {
      month: row.month,
      revenue: row.revenue,
      moving_avg_3m: ma3,
      variance_vs_ma3: ctx.math.round(Number(row.revenue) - ma3, 2),
    };
  });
}
`,
  },
  {
    name: "JSON API Connector",
    targetTable: "external_api_sample",
    code: `import type { QueryContext } from "fair-bi/query";

// Power Query Web Connector equivalent in pure TypeScript + Bun
export default async function query(ctx: QueryContext) {
  const data = [
    { metric: "Active Tables", count: (await ctx.tables()).length, checked_at: ctx.date.isoDate(new Date()) },
  ];
  console.log("Available DuckDB tables:", (await ctx.tables()).join(", "));
  return data;
}
`,
  },
];

export function TsQueryStudio({ queries, datasets, onDataChanged, onNotify }: TsQueryStudioProps) {
  const [selectedId, setSelectedId] = useState<string>("");
  const [name, setName] = useState("");
  const [targetTable, setTargetTable] = useState("");
  const [code, setCode] = useState("");
  const [paramsJson, setParamsJson] = useState("{}");
  const [showParams, setShowParams] = useState(false);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<QueryExecutionResult | null>(null);
  const [runs, setRuns] = useState<QueryRunLog[]>([]);
  const [bottomTab, setBottomTab] = useState<"preview" | "logs" | "history">("preview");

  const editorHostRef = useRef<HTMLDivElement | null>(null);
  const editorViewRef = useRef<EditorView | null>(null);
  const codeRef = useRef(code);
  codeRef.current = code;
  const runRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (!selectedId && queries.length > 0) {
      setSelectedId(queries[0].id);
    }
  }, [queries, selectedId]);

  const activeQuery = queries.find((q) => q.id === selectedId) ?? null;

  useEffect(() => {
    if (!activeQuery) return;
    setName(activeQuery.name);
    setTargetTable(activeQuery.targetTable);
    setCode(activeQuery.code);
    setParamsJson(activeQuery.paramsJson || "{}");
    setResult(null);

    api
      .getQueryRuns(activeQuery.id)
      .then((res) => setRuns(res.runs))
      .catch(() => setRuns([]));

    // Sync CodeMirror content when switching query
    if (editorViewRef.current) {
      const currentDoc = editorViewRef.current.state.doc.toString();
      if (currentDoc !== activeQuery.code) {
        editorViewRef.current.dispatch({
          changes: { from: 0, to: currentDoc.length, insert: activeQuery.code },
        });
      }
    }
  }, [activeQuery?.id]);

  // Mount CodeMirror once
  useEffect(() => {
    if (!editorHostRef.current) return;
    const state = EditorState.create({
      doc: codeRef.current,
      extensions: [
        lineNumbers(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        history(),
        bracketMatching(),
        javascript({ typescript: true }),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        keymap.of([
          {
            key: "Mod-Enter",
            run: () => {
              runRef.current();
              return true;
            },
          },
          ...defaultKeymap,
          ...historyKeymap,
          indentWithTab,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            setCode(update.state.doc.toString());
          }
        }),
      ],
    });

    const view = new EditorView({
      state,
      parent: editorHostRef.current,
    });
    editorViewRef.current = view;

    return () => {
      view.destroy();
      editorViewRef.current = null;
    };
  }, [activeQuery?.id]);

  const handleRun = async () => {
    if (!activeQuery) return;
    setRunning(true);
    try {
      const res = await api.runQuery(activeQuery.id, {
        name,
        targetTable,
        code: editorViewRef.current?.state.doc.toString() ?? code,
        paramsJson,
        persist: true,
      });
      setResult(res);
      setBottomTab(res.status === "error" ? "logs" : "preview");
      const historyRes = await api.getQueryRuns(activeQuery.id);
      setRuns(historyRes.runs);
      onDataChanged();
      if (res.status === "success") {
        onNotify(`Persisted ${res.rowCount} rows to DuckDB table "${res.targetTable}" in ${res.durationMs} ms`);
      } else {
        onNotify(`Query error: ${res.error}`);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Run failed");
    } finally {
      setRunning(false);
    }
  };
  runRef.current = () => {
    void handleRun();
  };

  const handleSave = async () => {
    if (!activeQuery) return;
    await api.updateQuery(activeQuery.id, {
      name,
      targetTable,
      code: editorViewRef.current?.state.doc.toString() ?? code,
      paramsJson,
    });
    onDataChanged();
    onNotify("Saved TypeScript query");
  };

  const handleCreateQuery = async (template?: (typeof QUERY_TEMPLATES)[number]) => {
    const { query } = await api.createQuery(
      template ?? {
        name: `Query ${queries.length + 1}`,
        targetTable: `custom_query_${queries.length + 1}`,
      }
    );
    onDataChanged();
    setSelectedId(query.id);
  };

  const handleDeleteQuery = async (id: string) => {
    await api.deleteQuery(id);
    onDataChanged();
    if (selectedId === id) {
      const next = queries.find((q) => q.id !== id);
      setSelectedId(next?.id ?? "");
    }
    onNotify("Deleted query");
  };

  return (
    <div className="flex h-full min-h-0 flex-col md:flex-row">
      {/* Mobile Query Switcher */}
      <div className="flex items-center gap-2 border-b border-[#E4E8E0] bg-white px-4 py-2 md:hidden">
        <select
          value={selectedId}
          onChange={(e) => setSelectedId(e.target.value)}
          className="min-w-0 flex-1 rounded-full border border-[#E4E8E0] bg-[#F8F9F7] px-3 py-1.5 text-[13px] font-semibold text-[#111813]"
        >
          {queries.map((q) => (
            <option key={q.id} value={q.id}>
              {q.name} ({q.targetTable})
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => handleCreateQuery()}
          className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[#9FE870] px-3 py-1.5 text-[11px] font-bold text-[#122B05]"
        >
          <Plus className="h-3.5 w-3.5" /> New
        </button>
      </div>

      {/* Desktop Left Query Sidebar */}
      <aside className="hidden w-72 shrink-0 flex-col border-r border-[#E4E8E0] bg-white md:flex">
        <div className="flex items-center justify-between border-b border-[#E4E8E0] px-4 py-3">
          <div>
            <h2 className="text-[14px] font-semibold text-[#111813]">TS Queries</h2>
            <p className="text-[11px] text-[#69756C]">Executed in Bun → DuckDB</p>
          </div>
          <button
            type="button"
            onClick={() => handleCreateQuery()}
            className="inline-flex items-center gap-1 rounded-full bg-[#9FE870] px-3 py-1 text-[11px] font-semibold text-[#122B05] hover:bg-[#8FDE5D]"
          >
            <Plus className="h-3.5 w-3.5" /> New
          </button>
        </div>

        <div className="flex-1 space-y-1 overflow-y-auto p-2.5">
          {queries.map((q) => {
            const active = q.id === selectedId;
            return (
              <div
                key={q.id}
                onClick={() => setSelectedId(q.id)}
                className={`group flex cursor-pointer items-start justify-between gap-2 rounded-xl px-3 py-2.5 transition-colors ${
                  active ? "bg-[#111813] text-white" : "hover:bg-[#F1F3EE] text-[#111813]"
                }`}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        q.lastStatus === "success"
                          ? "bg-[#9FE870]"
                          : q.lastStatus === "error"
                            ? "bg-[#F04438]"
                            : "bg-[#98A2B3]"
                      }`}
                    />
                    <span className="truncate text-[13px] font-semibold">{q.name}</span>
                  </div>
                  <div
                    className={`mt-1 flex items-center gap-2 font-mono-code text-[11px] ${
                      active ? "text-[#C9F84A]" : "text-[#69756C]"
                    }`}
                  >
                    <span className="truncate">{q.targetTable}</span>
                    {q.lastRowCount != null && <span>· {q.lastRowCount} rows</span>}
                  </div>
                </div>
                <button
                  type="button"
                  title="Delete query"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleDeleteQuery(q.id);
                  }}
                  className={`opacity-0 group-hover:opacity-100 ${
                    active ? "text-white/70 hover:text-white" : "text-[#69756C] hover:text-[#B42318]"
                  }`}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}

          {/* Starter Templates */}
          <div className="pt-4">
            <div className="px-2 pb-1.5 text-[11px] font-semibold text-[#69756C]">Starter Templates</div>
            <div className="space-y-1">
              {QUERY_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.name}
                  type="button"
                  onClick={() => handleCreateQuery(tpl)}
                  className="flex w-full items-center gap-2 rounded-xl border border-[#ECEFE9] bg-[#FAFBF9] px-3 py-2 text-left text-[12px] font-medium text-[#515D54] hover:border-[#CFD6CA] hover:text-[#111813]"
                >
                  <Sparkles className="h-3.5 w-3.5 shrink-0 text-[#3B7A57]" />
                  <span className="truncate">{tpl.name}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Available DuckDB Tables Reference */}
          <div className="pt-4">
            <div className="px-2 pb-1.5 text-[11px] font-semibold text-[#69756C]">Available DuckDB Tables</div>
            <div className="space-y-1 px-1">
              {datasets.map((ds) => (
                <div
                  key={ds.name}
                  className="flex items-center justify-between rounded-lg bg-[#F6F7F5] px-2.5 py-1.5 text-[11px]"
                >
                  <span className="truncate font-mono-code font-medium text-[#111813]">{ds.name}</span>
                  <span className="tabular-nums text-[#69756C]">{ds.rowCount}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </aside>

      {/* Editor + Output Pane */}
      <div className="flex min-w-0 flex-1 flex-col">
        {activeQuery ? (
          <>
            {/* Top Query Controls */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E4E8E0] bg-white px-5 py-2.5">
              <div className="flex flex-wrap items-center gap-3">
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-56 rounded-lg border border-[#E4E8E0] bg-[#F8F9F7] px-3 py-1.5 text-[13px] font-semibold text-[#111813] focus:border-[#163300] focus:bg-white focus:outline-none"
                />
                <div className="flex items-center gap-1.5 rounded-full border border-[#E4E8E0] bg-[#F6F7F5] px-3 py-1 text-[12px]">
                  <Database className="h-3.5 w-3.5 text-[#3B7A57]" />
                  <span className="text-[#69756C]">Persists to:</span>
                  <input
                    value={targetTable}
                    onChange={(e) => setTargetTable(e.target.value)}
                    className="w-40 bg-transparent font-mono-code font-semibold text-[#111813] focus:outline-none"
                  />
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowParams((v) => !v)}
                  className="rounded-full border border-[#E4E8E0] bg-white px-3 py-1.5 text-[12px] font-semibold text-[#515D54] hover:bg-[#F1F3EE]"
                >
                  {showParams ? "Hide Params" : "Params"}
                </button>
                <button
                  type="button"
                  onClick={handleSave}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[#E4E8E0] bg-white px-3 py-1.5 text-[12px] font-semibold text-[#111813] hover:bg-[#F1F3EE]"
                >
                  <Save className="h-3.5 w-3.5" /> Save
                </button>
                <button
                  type="button"
                  disabled={running}
                  onClick={handleRun}
                  className="pressable inline-flex items-center gap-1.5 rounded-full bg-[#9FE870] px-4 py-1.5 text-[12px] font-bold text-[#122B05] hover:bg-[#8FDE5D] disabled:opacity-60"
                >
                  <Play className="h-3.5 w-3.5 fill-current" />
                  {running ? "Running in Bun..." : "Run in Bun & Persist"}
                </button>
              </div>
            </div>

            {running && <div className="fair-loading-bar shrink-0" aria-label="Executing TypeScript query in Bun" />}

            {showParams && (
              <div className="flex items-center gap-3 border-b border-[#E4E8E0] bg-[#FAFBF9] px-5 py-2 text-[12px]">
                <span className="font-semibold text-[#515D54]">ctx.params (JSON):</span>
                <input
                  value={paramsJson}
                  onChange={(e) => setParamsJson(e.target.value)}
                  className="flex-1 rounded-lg border border-[#E4E8E0] bg-white px-3 py-1 font-mono-code text-[12px]"
                />
              </div>
            )}

            {/* CodeMirror TypeScript Editor */}
            <div className="relative h-[54%] min-h-[240px] border-b border-[#E4E8E0] bg-white">
              <div ref={editorHostRef} className="h-full w-full overflow-hidden" />
            </div>

            {/* Bottom Results / Logs / History */}
            <div className="flex min-h-0 flex-1 flex-col bg-[#FAFBF9]">
              <div className="flex items-center justify-between border-b border-[#E4E8E0] bg-white px-4 py-2">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setBottomTab("preview")}
                    className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] font-semibold ${
                      bottomTab === "preview" ? "bg-[#111813] text-white" : "text-[#515D54] hover:bg-[#F1F3EE]"
                    }`}
                  >
                    <Code2 className="h-3.5 w-3.5" /> Persisted Output
                  </button>
                  <button
                    type="button"
                    onClick={() => setBottomTab("logs")}
                    className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] font-semibold ${
                      bottomTab === "logs" ? "bg-[#111813] text-white" : "text-[#515D54] hover:bg-[#F1F3EE]"
                    }`}
                  >
                    <Terminal className="h-3.5 w-3.5" /> Console & Errors
                  </button>
                  <button
                    type="button"
                    onClick={() => setBottomTab("history")}
                    className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] font-semibold ${
                      bottomTab === "history" ? "bg-[#111813] text-white" : "text-[#515D54] hover:bg-[#F1F3EE]"
                    }`}
                  >
                    <Clock className="h-3.5 w-3.5" /> Run History ({runs.length})
                  </button>
                </div>

                {result && (
                  <div className="flex items-center gap-2 text-[12px] tabular-nums">
                    {result.status === "success" ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-[#E5F7D4] px-2.5 py-0.5 font-semibold text-[#163300]">
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        {result.rowCount} rows · {result.durationMs} ms · DuckDB updated
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded-full bg-[#FEECEB] px-2.5 py-0.5 font-semibold text-[#B42318]">
                        <AlertCircle className="h-3.5 w-3.5" /> Execution failed
                      </span>
                    )}
                  </div>
                )}
              </div>

              <div className="min-h-0 flex-1 overflow-auto p-4">
                {bottomTab === "preview" && (
                  running ? (
                    <TableSkeleton rows={6} cols={5} compact />
                  ) : result && result.status === "success" ? (
                    <div className="overflow-auto rounded-xl border border-[#E4E8E0] bg-white">
                      <table className="w-full border-collapse text-left text-[12px] tabular-nums">
                        <thead className="sticky top-0 bg-[#F6F7F5]">
                          <tr>
                            {result.columns.map((c) => (
                              <th key={c.name} className="whitespace-nowrap border-b border-[#E4E8E0] px-3 py-2">
                                <div className="font-semibold text-[#111813]">{c.name}</div>
                                <div className="font-mono-code text-[10px] font-normal text-[#69756C]">{c.type}</div>
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#F1F3EE]">
                          {result.previewRows.map((row, idx) => (
                            <tr key={idx} className="hover:bg-[#FAFBF9]">
                              {result.columns.map((c) => (
                                <td key={c.name} className="whitespace-nowrap px-3 py-1.5 text-[#111813]">
                                  {row[c.name] == null ? "—" : String(row[c.name])}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div className="flex h-full items-center justify-center text-[13px] text-[#69756C]">
                      Click <strong className="mx-1 text-[#111813]">Run in Bun & Persist</strong> to execute this TypeScript module and write typed rows to DuckDB.
                    </div>
                  )
                )}

                {bottomTab === "logs" && (
                  <div className="space-y-2 font-mono-code text-[12px]">
                    {result?.error && (
                      <div className="rounded-xl border border-[#F5C2C0] bg-[#FFF5F5] p-3 text-[#B42318]">
                        {result.error}
                      </div>
                    )}
                    {(result?.logs ?? []).length > 0 ? (
                      result!.logs.map((line, idx) => (
                        <div key={idx} className="rounded-lg bg-white px-3 py-1.5 border border-[#E4E8E0] text-[#111813]">
                          {line}
                        </div>
                      ))
                    ) : !result?.error ? (
                      <p className="text-[#69756C]">No console output yet. Use console.log() inside your query to inspect steps.</p>
                    ) : null}
                  </div>
                )}

                {bottomTab === "history" && (
                  <div className="space-y-2">
                    {runs.map((run) => (
                      <div
                        key={run.id}
                        className="flex items-center justify-between rounded-xl border border-[#E4E8E0] bg-white px-4 py-2.5 text-[12px]"
                      >
                        <div className="flex items-center gap-2.5">
                          <span
                            className={`h-2 w-2 rounded-full ${
                              run.status === "success" ? "bg-[#3B7A57]" : "bg-[#F04438]"
                            }`}
                          />
                          <span className="font-mono-code font-semibold text-[#111813]">{run.targetTable}</span>
                          <span className="tabular-nums text-[#515D54]">{run.rowCount} rows</span>
                          <span className="tabular-nums text-[#69756C]">{run.durationMs} ms</span>
                        </div>
                        <span className="text-[11px] text-[#69756C]">{new Date(run.executedAt).toLocaleString()}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </>
        ) : (
          <div className="flex h-full items-center justify-center text-sm text-[#69756C]">
            Select or create a TypeScript query.
          </div>
        )}
      </div>
    </div>
  );
}
