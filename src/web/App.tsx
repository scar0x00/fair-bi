import { useCallback, useEffect, useState } from "react";
import {
  BarChart3,
  Bot,
  CheckCircle2,
  Code2,
  Database,
  GitBranch,
  RefreshCw,
  Search,
  Shield,
} from "lucide-react";
import type { Bookmark, DatasetTable, Measure, Relationship, Report, RlsRole, TsQuery } from "@shared/types";
import { api } from "@web/lib/api";
import { ReportWorkspace } from "./components/ReportWorkspace";
import { TsQueryStudio } from "./components/TsQueryStudio";
import { DataExplorer } from "./components/DataExplorer";
import { ModelWorkspace } from "./components/ModelWorkspace";
import { AutomationWorkspace } from "./components/AutomationWorkspace";
import { McpWorkspace } from "./components/McpWorkspace";
import { CommandPalette } from "./components/CommandPalette";
import { EmbedReportView } from "./components/EmbedReportView";
import { WorkspaceBootSkeleton } from "./components/Skeletons";

type WorkspaceTab = "report" | "queries" | "data" | "model" | "automation" | "mcp";

export function App() {
  // Standalone Signed Embed Mode (`/embed/:token`)
  const embedMatch = typeof window !== "undefined" ? window.location.pathname.match(/^\/embed\/([a-zA-Z0-9_-]+)$/) : null;
  if (embedMatch) {
    return <EmbedReportView token={embedMatch[1]} />;
  }

  const [tab, setTab] = useState<WorkspaceTab>("report");
  const [datasets, setDatasets] = useState<DatasetTable[]>([]);
  const [queries, setQueries] = useState<TsQuery[]>([]);
  const [relationships, setRelationships] = useState<Relationship[]>([]);
  const [measures, setMeasures] = useState<Measure[]>([]);
  const [reports, setReports] = useState<Report[]>([]);
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  const [roles, setRoles] = useState<RlsRole[]>([]);
  const [activeRoleId, setActiveRoleId] = useState<string | null>(null);
  const [activeReportId, setActiveReportId] = useState<string>("");
  const [pendingBookmark, setPendingBookmark] = useState<Bookmark | null>(null);
  const [runtimeInfo, setRuntimeInfo] = useState<string>("Bun · DuckDB");
  const [booting, setBooting] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const notify = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3600);
    return () => clearTimeout(t);
  }, [toast]);

  // Global Cmd+K / Ctrl+K Command Palette shortcut
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const loadWorkspace = useCallback(async () => {
    const [healthRes, dsRes, qRes, relRes, msrRes, rptRes, bmkRes, roleRes] = await Promise.all([
      api.health(),
      api.listDatasets(),
      api.listQueries(),
      api.listRelationships(),
      api.listMeasures(),
      api.listReports(),
      api.listBookmarks(),
      api.listRoles(),
    ]);
    setRuntimeInfo(`${healthRes.runtime} · DuckDB (${healthRes.tableCount})`);
    setDatasets(dsRes.datasets);
    setQueries(qRes.queries);
    setRelationships(relRes.relationships);
    setMeasures(msrRes.measures);
    setReports(rptRes.reports);
    setBookmarks(bmkRes.bookmarks);
    setRoles(roleRes.roles);
    setActiveReportId((prev) =>
      prev && rptRes.reports.some((r) => r.id === prev) ? prev : rptRes.reports[0]?.id || ""
    );
  }, []);

  useEffect(() => {
    loadWorkspace()
      .catch((err) => notify(err instanceof Error ? err.message : "Failed to load workspace"))
      .finally(() => setBooting(false));
  }, [loadWorkspace, notify]);

  const handleRefreshAll = async () => {
    setRefreshing(true);
    try {
      const res = await api.refreshAllQueries();
      await loadWorkspace();
      setRefreshNonce((n) => n + 1);
      notify(`Refreshed ${res.refreshed} TypeScript queries topologically in Bun → DuckDB`);
    } catch (err) {
      notify(err instanceof Error ? err.message : "Refresh failed");
    } finally {
      setRefreshing(false);
    }
  };

  const handleCreateReport = async () => {
    const { report } = await api.createReport({
      name: `New Report ${reports.length + 1}`,
      description: "Custom analytics workbook",
    });
    await loadWorkspace();
    setActiveReportId(report.id);
    setTab("report");
    notify(`Created "${report.name}"`);
  };

  const handleDeleteReport = async (id: string) => {
    await api.deleteReport(id);
    await loadWorkspace();
    notify("Deleted report");
  };

  const activeReport = reports.find((r) => r.id === activeReportId) ?? reports[0] ?? null;

  const NAV_ITEMS: { id: WorkspaceTab; label: string; shortLabel: string; icon: typeof BarChart3 }[] = [
    { id: "report", label: "Reports", shortLabel: "Reports", icon: BarChart3 },
    { id: "queries", label: "TS Queries", shortLabel: "Queries", icon: Code2 },
    { id: "data", label: "Data", shortLabel: "Data", icon: Database },
    { id: "model", label: "Model", shortLabel: "Model", icon: GitBranch },
    { id: "automation", label: "Governance", shortLabel: "Rules", icon: Shield },
    { id: "mcp", label: "MCP", shortLabel: "MCP", icon: Bot },
  ];

  return (
    <div className="flex h-[100dvh] flex-col overflow-hidden bg-[#F6F7F5] text-[#111813]">
      {/* Crisp Single-Line Top Header (Never wraps on phone!) */}
      <header className="flex h-13 sm:h-14 shrink-0 items-center justify-between gap-2 border-b border-[#E4E8E0] bg-white px-4 sm:px-5">
        {/* Brand Mark */}
        <div className="flex shrink-0 items-center gap-2">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#163300]">
            <svg viewBox="0 0 24 24" className="h-4 w-4" aria-hidden="true">
              <rect x="3" y="13" width="4" height="8" rx="2" fill="#9FE870" />
              <rect x="10" y="8" width="4" height="13" rx="2" fill="#C9F84A" />
              <rect x="17" y="3" width="4" height="18" rx="2" fill="#FFFFFF" />
            </svg>
          </div>
          <span className="whitespace-nowrap text-[16px] font-bold tracking-[-0.03em] text-[#111813]">
            Fair BI
          </span>
          <span className="hidden whitespace-nowrap rounded-full bg-[#E5F7D4] px-2 py-0.5 text-[11px] font-semibold text-[#163300] 2xl:inline-flex">
            {runtimeInfo}
          </span>
        </div>

        {/* Centered Pill Workspace Switcher (Desktop/Tablet) */}
        <nav
          aria-label="Workspaces"
          className="hidden items-center gap-1 rounded-full border border-[#E4E8E0] bg-[#F6F7F5] p-1 md:flex"
        >
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`pressable inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-1.5 text-[12px] font-semibold ${
                  active ? "bg-[#111813] text-white" : "text-[#515D54] hover:text-[#111813]"
                }`}
              >
                <Icon className="h-3.5 w-3.5" strokeWidth={1.85} />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        {/* Right Utility Actions (View-As RLS Role, Search, Refresh) */}
        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          {/* View-As RLS Role Selector */}
          <select
            aria-label="View as RLS role"
            value={activeRoleId ?? ""}
            onChange={(e) => {
              const next = e.target.value || null;
              setActiveRoleId(next);
              const r = roles.find((item) => item.id === next);
              notify(r ? `Viewing data as RLS Role: ${r.name}` : "Switched to unrestricted Admin view");
            }}
            className={`hidden max-w-[168px] truncate rounded-full border px-2.5 py-1.5 text-[11px] font-semibold xl:block ${
              activeRoleId
                ? "border-[#163300] bg-[#FEF3BA] text-[#3C2F00]"
                : "border-[#E4E8E0] bg-[#F8F9F7] text-[#515D54]"
            }`}
          >
            <option value="">Role: Unrestricted</option>
            {roles.map((r) => (
              <option key={r.id} value={r.id}>
                View as: {r.name}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            aria-label="Command palette"
            className="pressable inline-flex h-9 w-9 items-center justify-center rounded-full border border-[#E4E8E0] bg-[#F8F9F7] text-[#515D54] hover:border-[#CFD6CA] hover:text-[#111813] lg:h-auto lg:w-auto lg:gap-1.5 lg:px-3 lg:py-1.5"
          >
            <Search className="h-3.5 w-3.5" />
            <span className="hidden text-[12px] font-medium lg:inline">Search</span>
            <kbd className="hidden rounded bg-white px-1.5 py-0.5 font-mono-code text-[10px] text-[#69756C] lg:inline">
              ⌘K
            </kbd>
          </button>

          <button
            type="button"
            onClick={handleRefreshAll}
            disabled={refreshing}
            className="pressable inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-full bg-[#9FE870] px-3 sm:px-3.5 text-[12px] font-bold text-[#122B05] hover:bg-[#8FDE5D] disabled:opacity-60"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
            <span className="hidden sm:inline">{refreshing ? "Refreshing..." : "Refresh All"}</span>
            <span className="sm:hidden">{refreshing ? "..." : "Sync"}</span>
          </button>
        </div>
      </header>

      {refreshing && <div className="fair-loading-bar shrink-0" aria-label="Refreshing datasets" />}

      {/* Active RLS View-As Banner */}
      {activeRoleId && (
        <div className="no-print flex items-center justify-between gap-2 border-b border-[#F3E28C] bg-[#FEF3BA] px-4 py-1.5 text-[12px] text-[#3C2F00] sm:px-5">
          <div className="flex items-center gap-1.5 truncate">
            <Shield className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate font-semibold">
              Row-Level Security active: {roles.find((r) => r.id === activeRoleId)?.name}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setActiveRoleId(null)}
            className="shrink-0 rounded-full bg-white/80 px-2.5 py-0.5 text-[11px] font-bold text-[#3C2F00]"
          >
            Exit Role
          </button>
        </div>
      )}

      {/* Active Workspace */}
      <main className="min-h-0 flex-1 overflow-hidden">
        {booting ? (
          <WorkspaceBootSkeleton />
        ) : (
          <>
            {tab === "report" && (
          <ReportWorkspace
            reports={reports}
            report={activeReport}
            bookmarks={bookmarks}
            pendingBookmark={pendingBookmark}
            activeRoleId={activeRoleId}
            datasets={datasets}
            measures={measures}
            refreshNonce={refreshNonce}
            onSelectReport={(id) => setActiveReportId(id)}
            onCreateReport={handleCreateReport}
            onDeleteReport={handleDeleteReport}
            onReportUpdated={(updated) => {
              setReports((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
            }}
            onBookmarksChanged={() => {
              loadWorkspace();
            }}
            onConsumePendingBookmark={() => setPendingBookmark(null)}
            onNotify={notify}
          />
        )}

        {tab === "queries" && (
          <TsQueryStudio
            queries={queries}
            datasets={datasets}
            onDataChanged={() => {
              loadWorkspace();
              setRefreshNonce((n) => n + 1);
            }}
            onNotify={notify}
          />
        )}

        {tab === "data" && (
          <DataExplorer
            datasets={datasets}
            onDataChanged={() => {
              loadWorkspace();
              setRefreshNonce((n) => n + 1);
            }}
            onNotify={notify}
          />
        )}

        {tab === "model" && (
          <ModelWorkspace
            datasets={datasets}
            relationships={relationships}
            measures={measures}
            onModelChanged={() => {
              loadWorkspace();
              setRefreshNonce((n) => n + 1);
            }}
            onNotify={notify}
          />
        )}

        {tab === "automation" && (
          <AutomationWorkspace
            queries={queries}
            datasets={datasets}
            measures={measures}
            reports={reports}
            roles={roles}
            activeRoleId={activeRoleId}
            onSelectPreviewRole={(rid) => {
              setActiveRoleId(rid);
              if (rid) setTab("report");
            }}
            onSecurityChanged={() => loadWorkspace()}
            onNotify={notify}
          />
        )}

        {tab === "mcp" && (
          <McpWorkspace
            onDataChanged={() => {
              loadWorkspace();
              setRefreshNonce((n) => n + 1);
            }}
            onNotify={notify}
          />
        )}
          </>
        )}
      </main>

      {/* Mobile Floating Dark Pill Navigation (Inspired by Reference #2!) */}
      <nav
        aria-label="Mobile Navigation"
        className="no-print mobile-safe-bottom pointer-events-none fixed inset-x-0 bottom-0 z-30 flex justify-center px-3 pt-2 md:hidden"
      >
        <div className="pointer-events-auto flex max-w-full items-center gap-1 rounded-full bg-[#111813] p-1.5 shadow-[0_12px_30px_-8px_rgba(17,24,19,0.45)]">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`pressable flex items-center gap-1.5 rounded-full px-3 py-2 text-[11px] font-semibold ${
                  active ? "bg-[#C9F84A] text-[#122B05]" : "text-white/80 hover:text-white"
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" strokeWidth={2} />
                {active && <span className="whitespace-nowrap">{item.shortLabel}</span>}
              </button>
            );
          })}
        </div>
      </nav>

      {/* Command Palette (instant open/close — keyboard-initiated 100+/day action, zero animation per emil-design-eng) */}
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        reports={reports}
        bookmarks={bookmarks}
        datasets={datasets}
        queries={queries}
        onSelectReport={(id) => setActiveReportId(id)}
        onApplyBookmark={(bmk) => {
          setActiveReportId(bmk.reportId);
          setPendingBookmark(bmk);
          setTab("report");
          notify(`Applied bookmark "${bmk.name}"`);
        }}
        onNavigateTab={(next) => setTab(next)}
        onRefreshAll={handleRefreshAll}
      />

      {/* Crisp Status Toast (CSS transition via @starting-style, retargets cleanly) */}
      {toast && (
        <div
          role="status"
          className="fair-toast fixed bottom-20 right-4 z-50 flex max-w-[calc(100vw-2rem)] items-center gap-2 rounded-full border border-[#163300]/15 bg-[#111813] px-4 py-2.5 text-[12px] font-semibold text-white md:bottom-5 md:right-5"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0 text-[#9FE870]" />
          <span className="truncate">{toast}</span>
        </div>
      )}
    </div>
  );
}
