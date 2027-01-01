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
import type { ToastTone } from "@web/lib/toast";
import {
  buildQueryPayload,
  createDraftFromQuery,
  getVisibleQueries,
  isDraftSyncedWithQuery,
  pruneDeletedIds,
  prunePendingQueries,
  resolveActiveDraft,
  resolveActiveQuery,
  shouldSyncExternalEditorCode,
  type QueryDraft,
} from "./tsQueryStudioState";

interface TsQueryStudioProps {
  queries: TsQuery[];
  datasets: DatasetTable[];
  onDataChanged: () => void;
  onNotify: (msg: string, tone?: ToastTone) => void;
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
  const [pendingQueries, setPendingQueries] = useState<TsQuery[]>([]);
  const [deletedIds, setDeletedIds] = useState<string[]>([]);
  const [draft, setDraft] = useState<QueryDraft | null>(null);
  const [showParams, setShowParams] = useState(false);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<QueryExecutionResult | null>(null);
  const [runs, setRuns] = useState<QueryRunLog[]>([]);
  const [bottomTab, setBottomTab] = useState<"preview" | "logs" | "history">("preview");

  const editorHostRef = useRef<HTMLDivElement | null>(null);
  const editorViewRef = useRef<EditorView | null>(null);
  const editorQueryIdRef = useRef<string | null>(null);
  const runningRef = useRef(false);
  const runSeqRef = useRef(0);
  const runRef = useRef<() => void>(() => {});

  const visibleQueries = getVisibleQueries(queries, pendingQueries, deletedIds);
  const activeQuery = resolveActiveQuery(visibleQueries, selectedId);
  const activeQueryId = activeQuery?.id ?? null;
  const hasActiveQuery = activeQuery !== null;
  const currentDraft = resolveActiveDraft(activeQuery, draft);

  const visibleQueriesRef = useRef<TsQuery[]>(visibleQueries);
  visibleQueriesRef.current = visibleQueries;
  const activeQueryRef = useRef<TsQuery | null>(activeQuery);
  activeQueryRef.current = activeQuery;
  const draftRef = useRef<QueryDraft | null>(draft);
  draftRef.current = draft;

  const createEditorState = (queryId: string, doc: string) =>
    EditorState.create({
      doc,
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
          if (!update.docChanged) return;
          if (editorQueryIdRef.current !== queryId || activeQueryRef.current?.id !== queryId) return;
          const nextDoc = update.state.doc.toString();
          setDraft((prev) => {
            if (prev && prev.queryId === queryId) {
              return { ...prev, code: nextDoc };
            }
            const current = activeQueryRef.current;
            if (!current || current.id !== queryId) return prev;
            return { ...createDraftFromQuery(current), code: nextDoc };
          });
        }),
      ],
    });

  // Prune optimistic create/delete state only when parent `queries` actually refreshes.
  useEffect(() => {
    setPendingQueries((prev) => {
      const next = prunePendingQueries(prev, queries);
      return next.length === prev.length ? prev : next;
    });
    setDeletedIds((prev) => {
      const next = pruneDeletedIds(prev, queries);
      return next.length === prev.length ? prev : next;
    });
    const current = activeQueryRef.current;
    if (draftRef.current && current && isDraftSyncedWithQuery(draftRef.current, current)) {
      setDraft(null);
    }
  }, [queries]);

  // Mount a single CodeMirror EditorView whenever the editor pane is present.
  useEffect(() => {
    const host = editorHostRef.current;
    const initialQuery = activeQueryRef.current;
    if (!hasActiveQuery || !host || !initialQuery) return;

    const initialDoc =
      draftRef.current?.queryId === initialQuery.id ? draftRef.current.code : initialQuery.code;

    const view = new EditorView({
      state: createEditorState(initialQuery.id, initialDoc),
      parent: host,
    });
    editorViewRef.current = view;
    editorQueryIdRef.current = initialQuery.id;

    return () => {
      view.destroy();
      editorViewRef.current = null;
      editorQueryIdRef.current = null;
    };
  }, [hasActiveQuery]);

  // Synchronize EditorState (including isolated undo history) and run logs on query switch.
  useEffect(() => {
    setResult(null);
    setRuns([]);

    const currentQuery = activeQueryRef.current;
    if (!activeQueryId || !currentQuery) {
      setDraft(null);
      return;
    }

    if (draftRef.current && draftRef.current.queryId !== activeQueryId) {
      setDraft(null);
    }

    const view = editorViewRef.current;
    if (view && editorQueryIdRef.current !== activeQueryId) {
      const nextDoc =
        draftRef.current?.queryId === activeQueryId ? draftRef.current.code : currentQuery.code;
      view.setState(createEditorState(activeQueryId, nextDoc));
      view.scrollDOM.scrollTop = 0;
      view.scrollDOM.scrollLeft = 0;
      editorQueryIdRef.current = activeQueryId;
    }

    let cancelled = false;
    api
      .getQueryRuns(activeQueryId)
      .then((res) => {
        if (!cancelled) setRuns(res.runs);
      })
      .catch(() => {
        if (!cancelled) setRuns([]);
      });

    return () => {
      cancelled = true;
    };
  }, [activeQueryId]);

  // Keep CodeMirror synchronized if activeQuery.code changes externally while there is no unsaved draft.
  useEffect(() => {
    const view = editorViewRef.current;
    const editorDoc = view ? view.state.doc.toString() : null;
    if (
      activeQuery &&
      view &&
      shouldSyncExternalEditorCode(activeQuery, draft, editorDoc, editorQueryIdRef.current)
    ) {
      view.setState(createEditorState(activeQuery.id, activeQuery.code));
    }
  }, [activeQuery?.id, activeQuery?.code, draft]);

  const updateDraftField = (patch: Partial<Omit<QueryDraft, "queryId">>) => {
    if (!activeQuery) return;
    setDraft((prev) => {
      const base = prev && prev.queryId === activeQuery.id ? prev : createDraftFromQuery(activeQuery);
      return { ...base, ...patch };
    });
  };

  const handleSelectQuery = (id: string) => {
    if (id === activeQueryId) return;
    setDraft(null);
    setSelectedId(id);
  };

  const handleRun = async () => {
    const targetQuery = activeQueryRef.current;
    if (!targetQuery || runningRef.current) return;
    const runTargetId = targetQuery.id;
    const payload = buildQueryPayload(
      targetQuery,
      draftRef.current,
      editorViewRef.current ? editorViewRef.current.state.doc.toString() : null,
      editorQueryIdRef.current
    );
    runningRef.current = true;
    setRunning(true);
    const runSeq = ++runSeqRef.current;
    try {
      const res = await api.runQuery(runTargetId, {
        ...payload,
        persist: true,
      });
      setPendingQueries((prev) =>
        prev.map((q) => (q.id === runTargetId ? { ...q, ...payload } : q))
      );
      if (activeQueryRef.current?.id === runTargetId && runSeqRef.current === runSeq) {
        setResult(res);
        setBottomTab(res.status === "error" ? "logs" : "preview");
      }
      try {
        const historyRes = await api.getQueryRuns(runTargetId);
        if (activeQueryRef.current?.id === runTargetId && runSeqRef.current === runSeq) {
          setRuns(historyRes.runs);
        }
      } catch {
        // Ignore history refresh failure so run result & notification still complete.
      }
      onDataChanged();
      if (res.status === "success") {
        onNotify(
          `Persisted ${res.rowCount} rows to DuckDB table "${res.targetTable}" in ${res.durationMs} ms`,
          "success"
        );
      } else {
        onNotify(`Query error: ${res.error || "Execution failed"}`, "error");
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Run failed", "error");
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
  };
  runRef.current = () => {
    void handleRun();
  };

  const handleSave = async () => {
    const targetQuery = activeQueryRef.current;
    if (!targetQuery) return;
    const payload = buildQueryPayload(
      targetQuery,
      draftRef.current,
      editorViewRef.current ? editorViewRef.current.state.doc.toString() : null,
      editorQueryIdRef.current
    );
    try {
      await api.updateQuery(targetQuery.id, payload);
      setPendingQueries((prev) =>
        prev.map((q) => (q.id === targetQuery.id ? { ...q, ...payload } : q))
      );
      onDataChanged();
      onNotify("Saved TypeScript query", "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Save failed", "error");
    }
  };

  const handleCreateQuery = async (template?: (typeof QUERY_TEMPLATES)[number]) => {
    try {
      const { query } = await api.createQuery(
        template ?? {
          name: `Query ${visibleQueriesRef.current.length + 1}`,
          targetTable: `custom_query_${visibleQueriesRef.current.length + 1}`,
        }
      );
      setPendingQueries((prev) => (prev.some((q) => q.id === query.id) ? prev : [...prev, query]));
      setDraft(null);
      setSelectedId(query.id);
      onDataChanged();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to create query", "error");
    }
  };

  const handleDeleteQuery = async (id: string) => {
    try {
      await api.deleteQuery(id);
      setPendingQueries((prev) => prev.filter((q) => q.id !== id));
      setDeletedIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
      if (activeQueryRef.current?.id === id) {
        const next = visibleQueriesRef.current.find((q) => q.id !== id);
        setDraft(null);
        setSelectedId(next?.id ?? "");
      }
      onDataChanged();
      onNotify("Deleted query", "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to delete query", "error");
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col md:flex-row">
      {/* Mobile Query Switcher */}
      <div className="flex items-center gap-2 border-b border-[#E4E8E0] bg-white px-4 py-2 md:hidden">
        <select
          value={activeQueryId ?? ""}
          onChange={(e) => handleSelectQuery(e.target.value)}
          disabled={visibleQueries.length === 0}
          className="min-w-0 flex-1 rounded-full border border-[#E4E8E0] bg-[#F8F9F7] px-3 py-1.5 text-[13px] font-semibold text-[#111813]"
        >
          {visibleQueries.map((q) => (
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
          {visibleQueries.map((q) => {
            const active = q.id === activeQueryId;
            return (
              <div
                key={q.id}
                onClick={() => handleSelectQuery(q.id)}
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
        {activeQuery && currentDraft ? (
          <>
            {/* Top Query Controls */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E4E8E0] bg-white px-5 py-2.5">
              <div className="flex flex-wrap items-center gap-3">
                <input
                  value={currentDraft.name}
                  onChange={(e) => updateDraftField({ name: e.target.value })}
                  className="w-56 rounded-lg border border-[#E4E8E0] bg-[#F8F9F7] px-3 py-1.5 text-[13px] font-semibold text-[#111813] focus:border-[#163300] focus:bg-white focus:outline-none"
                />
                <div className="flex items-center gap-1.5 rounded-full border border-[#E4E8E0] bg-[#F6F7F5] px-3 py-1 text-[12px]">
                  <Database className="h-3.5 w-3.5 text-[#3B7A57]" />
                  <span className="text-[#69756C]">Persists to:</span>
                  <input
                    value={currentDraft.targetTable}
                    onChange={(e) => updateDraftField({ targetTable: e.target.value })}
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
                  className="inline-flex items-center gap-1.5 rounded-full bg-[#9FE870] px-4 py-1.5 text-[12px] font-bold text-[#122B05] transition-colors hover:bg-[#8FDE5D] disabled:opacity-60"
                >
                  <Play className="h-3.5 w-3.5 fill-current" />
                  {running ? "Running in Bun..." : "Run in Bun & Persist"}
                </button>
              </div>
            </div>

            {showParams && (
              <div className="flex items-center gap-3 border-b border-[#E4E8E0] bg-[#FAFBF9] px-5 py-2 text-[12px]">
                <span className="font-semibold text-[#515D54]">ctx.params (JSON):</span>
                <input
                  value={currentDraft.paramsJson}
                  onChange={(e) => updateDraftField({ paramsJson: e.target.value })}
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
                  result && result.status === "success" ? (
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
                      <div
                        role="alert"
                        className="flex items-start gap-2 rounded-xl border border-[#F5C2C0] bg-[#FFF5F5] p-3 text-[#B42318]"
                      >
                        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[#D92D20]" />
                        <span className="min-w-0 whitespace-pre-wrap break-words">{result.error}</span>
                      </div>
                    )}
                    {(result?.logs ?? []).length > 0 ? (
                      <div className="space-y-1.5">
                        {result?.error && (
                          <div className="pt-1 font-sans text-[11px] font-semibold text-[#69756C]">
                            Console output before failure ({result.logs.length})
                          </div>
                        )}
                        {result!.logs.map((line, idx) => (
                          <div
                            key={idx}
                            className="whitespace-pre-wrap break-words rounded-lg border border-[#E4E8E0] bg-white px-3 py-1.5 text-[#111813]"
                          >
                            {line}
                          </div>
                        ))}
                      </div>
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
                        className="space-y-1.5 rounded-xl border border-[#E4E8E0] bg-white px-4 py-2.5 text-[12px]"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2.5">
                            <span
                              className={`h-2 w-2 shrink-0 rounded-full ${
                                run.status === "success" ? "bg-[#3B7A57]" : "bg-[#F04438]"
                              }`}
                            />
                            <span className="font-mono-code font-semibold text-[#111813]">{run.targetTable}</span>
                            <span className="tabular-nums text-[#515D54]">{run.rowCount} rows</span>
                            <span className="tabular-nums text-[#69756C]">{run.durationMs} ms</span>
                          </div>
                          <span className="shrink-0 text-[11px] text-[#69756C]">
                            {new Date(run.executedAt).toLocaleString()}
                          </span>
                        </div>
                        {run.error && (
                          <div className="truncate font-mono-code text-[11px] text-[#B42318]">
                            {run.error}
                          </div>
                        )}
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
