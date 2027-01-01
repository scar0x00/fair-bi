import { useEffect, useMemo, useState } from "react";
import { BarChart3, Bookmark as BookmarkIcon, Bot, Clock, Code2, Database, GitBranch, RefreshCw, Search } from "lucide-react";
import type { Bookmark, DatasetTable, Report, TsQuery } from "@shared/types";

export interface PaletteAction {
  id: string;
  group: string;
  label: string;
  subtitle?: string;
  icon: typeof BarChart3;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  reports: Report[];
  bookmarks: Bookmark[];
  datasets: DatasetTable[];
  queries: TsQuery[];
  onSelectReport: (reportId: string) => void;
  onApplyBookmark: (bmk: Bookmark) => void;
  onNavigateTab: (tab: "report" | "queries" | "data" | "model" | "automation" | "mcp") => void;
  onRefreshAll: () => void;
}

export function CommandPalette({
  open,
  onClose,
  reports,
  bookmarks,
  datasets,
  queries,
  onSelectReport,
  onApplyBookmark,
  onNavigateTab,
  onRefreshAll,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);

  useEffect(() => {
    if (open) {
      setQuery("");
      setSelectedIdx(0);
    }
  }, [open]);

  const actions = useMemo<PaletteAction[]>(() => {
    const list: PaletteAction[] = [
      {
        id: "act_refresh",
        group: "Actions",
        label: "Refresh All TypeScript Queries",
        subtitle: "Topological Bun execution → DuckDB",
        icon: RefreshCw,
        run: onRefreshAll,
      },
      {
        id: "nav_mcp",
        group: "Workspaces",
        label: "Open MCP & Agents Hub",
        subtitle: "18 tools · Streamable HTTP /mcp",
        icon: Bot,
        run: () => onNavigateTab("mcp"),
      },
      {
        id: "nav_auto",
        group: "Workspaces",
        label: "Open Schedules & Alerts",
        subtitle: "Automated refreshes and threshold monitoring",
        icon: Clock,
        run: () => onNavigateTab("automation"),
      },
      {
        id: "nav_model",
        group: "Workspaces",
        label: "Open Semantic Model & Lineage",
        subtitle: "ER diagram, relationships, TS measures, DAG",
        icon: GitBranch,
        run: () => onNavigateTab("model"),
      },
      ...reports.map((r) => ({
        id: `rpt_${r.id}`,
        group: "Reports",
        label: r.name,
        subtitle: `${r.pages.length} page(s) · ${r.description}`,
        icon: BarChart3,
        run: () => {
          onSelectReport(r.id);
          onNavigateTab("report");
        },
      })),
      ...bookmarks.map((b) => ({
        id: `bmk_${b.id}`,
        group: "Bookmarks",
        label: b.name,
        subtitle: `${b.filters.length} saved filter(s)`,
        icon: BookmarkIcon,
        run: () => onApplyBookmark(b),
      })),
      ...queries.map((q) => ({
        id: `qry_${q.id}`,
        group: "TS Queries",
        label: q.name,
        subtitle: `Persists to ${q.targetTable}`,
        icon: Code2,
        run: () => onNavigateTab("queries"),
      })),
      ...datasets.map((d) => ({
        id: `ds_${d.name}`,
        group: "DuckDB Tables",
        label: d.displayName,
        subtitle: `${d.name} · ${d.rowCount} rows`,
        icon: Database,
        run: () => onNavigateTab("data"),
      })),
    ];

    const q = query.trim().toLowerCase();
    if (!q) return list.slice(0, 14);
    return list.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        (item.subtitle?.toLowerCase().includes(q) ?? false) ||
        item.group.toLowerCase().includes(q)
    );
  }, [reports, bookmarks, queries, datasets, query, onSelectReport, onApplyBookmark, onNavigateTab, onRefreshAll]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/35 px-4 pt-[12vh] backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xl overflow-hidden rounded-2xl border border-[#E4E8E0] bg-white"
      >
        <div className="flex items-center gap-2.5 border-b border-[#E4E8E0] px-4 py-3">
          <Search className="h-4 w-4 text-[#69756C]" />
          <input
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSelectedIdx((i) => Math.min(actions.length - 1, i + 1));
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setSelectedIdx((i) => Math.max(0, i - 1));
              }
              if (e.key === "Enter" && actions[selectedIdx]) {
                actions[selectedIdx].run();
                onClose();
              }
            }}
            placeholder="Jump to reports, bookmarks, DuckDB tables, TS queries, or MCP..."
            className="flex-1 bg-transparent text-[14px] text-[#111813] placeholder:text-[#69756C] focus:outline-none"
          />
          <kbd className="rounded-md border border-[#E4E8E0] bg-[#F6F7F5] px-1.5 py-0.5 font-mono-code text-[10px] text-[#515D54]">
            ESC
          </kbd>
        </div>

        <div className="max-h-96 overflow-y-auto p-2">
          {actions.length === 0 ? (
            <div className="p-6 text-center text-[13px] text-[#69756C]">No matching items.</div>
          ) : (
            actions.map((item, idx) => {
              const Icon = item.icon;
              const active = idx === selectedIdx;
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setSelectedIdx(idx)}
                  onClick={() => {
                    item.run();
                    onClose();
                  }}
                  className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left transition-colors ${
                    active ? "bg-[#111813] text-white" : "text-[#111813] hover:bg-[#F6F7F5]"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Icon className={`h-4 w-4 shrink-0 ${active ? "text-[#9FE870]" : "text-[#3B7A57]"}`} />
                    <div className="min-w-0">
                      <div className="truncate text-[13px] font-semibold">{item.label}</div>
                      {item.subtitle && (
                        <div className={`truncate text-[11px] ${active ? "text-white/70" : "text-[#69756C]"}`}>
                          {item.subtitle}
                        </div>
                      )}
                    </div>
                  </div>
                  <span
                    className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                      active ? "bg-white/15 text-[#C9F84A]" : "bg-[#F1F3EE] text-[#515D54]"
                    }`}
                  >
                    {item.group}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
