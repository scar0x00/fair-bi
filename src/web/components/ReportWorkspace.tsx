import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  AlertTriangle,
  Bookmark as BookmarkIcon,
  Check,
  Download,
  Eye,
  Filter,
  Pencil,
  Plus,
  Printer,
  Save,
  Shield,
  Sliders,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type {
  ActiveFilter,
  Bookmark,
  DatasetTable,
  Measure,
  PageSlicer,
  Report,
  ReportPage,
  RlsRole,
  VisualConfig,
  VisualQueryResponse,
} from "@shared/types";
import { api } from "@web/lib/api";
import { buildEChartsOption } from "@web/lib/echartsBuilder";
import { downloadCsv } from "@web/lib/format";
import type { NotifyFn } from "@web/lib/toast";
import { buildVisualTablePresentation } from "@web/lib/visualTable";
import { restoreDeletedPage, restoreDeletedVisual } from "@web/lib/uiHelpers";
import { AskDataBar } from "./AskDataBar";
import { ConfirmButton } from "./ConfirmButton";
import { EChartCanvas } from "./EChartCanvas";
import { VisualCard } from "./VisualCard";
import { VisualInspector } from "./VisualInspector";

interface ReportWorkspaceProps {
  initializing: boolean;
  canManage: boolean;
  canBookmark: boolean;
  reports: Report[];
  report: Report | null;
  bookmarks: Bookmark[];
  pendingBookmark: Bookmark | null;
  roles: RlsRole[];
  activeRoleId: string | null;
  onSelectRole: (roleId: string | null) => void;
  datasets: DatasetTable[];
  measures: Measure[];
  refreshNonce: number;
  onSelectReport: (reportId: string) => void;
  onCreateReport: () => void;
  onDeleteReport: (reportId: string) => void | Promise<void>;
  onReportUpdated: (report: Report) => void;
  onBookmarksChanged: () => void;
  onConsumePendingBookmark: () => void;
  onNotify: NotifyFn;
}

export function ReportWorkspace({
  initializing,
  canManage,
  canBookmark,
  reports,
  report,
  bookmarks,
  pendingBookmark,
  roles,
  activeRoleId,
  onSelectRole,
  datasets,
  measures,
  refreshNonce,
  onSelectReport,
  onCreateReport,
  onDeleteReport,
  onReportUpdated,
  onBookmarksChanged,
  onConsumePendingBookmark,
  onNotify,
}: ReportWorkspaceProps) {
  const [activePageId, setActivePageId] = useState<string>("");
  const [editMode, setEditMode] = useState(false);
  const [selectedVisualId, setSelectedVisualId] = useState<string | null>(null);
  const [inspectorClosing, setInspectorClosing] = useState(false);
  const [filters, setFilters] = useState<ActiveFilter[]>([]);
  const [slicerOptions, setSlicerOptions] = useState<Record<string, (string | number)[]>>({});
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [pendingReportSwitchId, setPendingReportSwitchId] = useState<string | null>(null);
  const [addingSlicer, setAddingSlicer] = useState(false);
  const [newSlicerTable, setNewSlicerTable] = useState("sales_enriched");
  const [newSlicerCol, setNewSlicerCol] = useState("region");
  const [renamingPageId, setRenamingPageId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [focusState, setFocusState] = useState<{ visual: VisualConfig; data: VisualQueryResponse } | null>(null);
  const [focusClosing, setFocusClosing] = useState(false);
  const [showBookmarks, setShowBookmarks] = useState(false);
  const [showMobileFilters, setShowMobileFilters] = useState(false);
  const [bookmarkName, setBookmarkName] = useState("");
  const [dragVisualId, setDragVisualId] = useState<string | null>(null);
  const [dragOverVisualId, setDragOverVisualId] = useState<string | null>(null);

  const bookmarksMenuRef = useRef<HTMLDivElement | null>(null);
  const focusCloseBtnRef = useRef<HTMLButtonElement | null>(null);
  const focusPreviousElRef = useRef<HTMLElement | null>(null);
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inspectorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeReportRef = useRef<Report | null>(report);
  activeReportRef.current = report;

  const closeFocusMode = useCallback(() => {
    if (!focusState || focusClosing) return;
    setFocusClosing(true);
    focusTimerRef.current = setTimeout(() => {
      setFocusState(null);
      setFocusClosing(false);
      focusPreviousElRef.current?.focus();
      focusPreviousElRef.current = null;
    }, 180);
  }, [focusState, focusClosing]);

  const openFocusMode = useCallback((visual: VisualConfig, data: VisualQueryResponse) => {
    if (focusTimerRef.current) clearTimeout(focusTimerRef.current);
    focusPreviousElRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setFocusClosing(false);
    setFocusState({ visual, data });
  }, []);

  const closeInspector = useCallback(() => {
    if (!selectedVisualId || inspectorClosing) return;
    setInspectorClosing(true);
    inspectorTimerRef.current = setTimeout(() => {
      setSelectedVisualId(null);
      setInspectorClosing(false);
    }, 220);
  }, [selectedVisualId, inspectorClosing]);

  useEffect(() => {
    return () => {
      if (focusTimerRef.current) clearTimeout(focusTimerRef.current);
      if (inspectorTimerRef.current) clearTimeout(inspectorTimerRef.current);
    };
  }, []);

  // Focus Mode Escape key + initial focus
  useEffect(() => {
    if (!focusState) return;
    focusCloseBtnRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeFocusMode();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [focusState, closeFocusMode]);

  // Mobile Visual Inspector Escape key
  useEffect(() => {
    if (!editMode || !selectedVisualId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !focusState) {
        e.preventDefault();
        closeInspector();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editMode, selectedVisualId, focusState, closeInspector]);

  // Bookmarks popover outside click + Escape
  useEffect(() => {
    if (!showBookmarks) return;
    const onPointerDown = (e: PointerEvent) => {
      if (bookmarksMenuRef.current && !bookmarksMenuRef.current.contains(e.target as Node)) {
        setShowBookmarks(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowBookmarks(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [showBookmarks]);

  // Warn browser tab unload when unsaved report changes exist
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  useEffect(() => {
    if (!report) return;
    if (!activePageId || !report.pages.some((p) => p.id === activePageId)) {
      setActivePageId(report.pages[0]?.id ?? "");
      setFilters([]);
      setSelectedVisualId(null);
    }
  }, [report?.id, activePageId]);

  useEffect(() => {
    if (pendingBookmark && report && pendingBookmark.reportId === report.id) {
      setActivePageId(pendingBookmark.pageId);
      setFilters(pendingBookmark.filters ?? []);
      onConsumePendingBookmark();
    }
  }, [pendingBookmark, report?.id, onConsumePendingBookmark]);

  const activePage: ReportPage | undefined = useMemo(
    () => report?.pages.find((p) => p.id === activePageId) ?? report?.pages[0],
    [report, activePageId]
  );

  const reportBookmarks = useMemo(
    () => bookmarks.filter((b) => b.reportId === report?.id),
    [bookmarks, report?.id]
  );

  // Load distinct slicer values from DuckDB respecting active RLS Role
  useEffect(() => {
    if (!activePage) return;
    let cancelled = false;
    Promise.all(
      activePage.slicers.map(async (s) => {
        try {
          const { values } = await api.getSlicerValues(s.tableName, s.column, { roleId: activeRoleId });
          return [s.id, values] as const;
        } catch {
          return [s.id, []] as const;
        }
      })
    ).then((entries) => {
      if (!cancelled) {
        setSlicerOptions(Object.fromEntries(entries));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [activePage?.id, activePage?.slicers.length, refreshNonce, activeRoleId]);

  // F7: Daylight loading skeleton instead of flashing "No report selected"
  if (initializing && !report) {
    return (
      <div className="flex h-full min-h-0 flex-col" aria-busy="true" aria-label="Loading report workspace">
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-[#E4E8E0] bg-white px-4 sm:px-5">
          <div className="h-7 w-44 rounded-full bg-[#EBEEE8] skeleton-pulse" />
          <div className="flex items-center gap-2">
            <div className="h-7 w-24 rounded-full bg-[#EBEEE8] skeleton-pulse" />
            <div className="h-7 w-20 rounded-full bg-[#EBEEE8] skeleton-pulse" />
          </div>
        </div>
        <div className="flex-1 overflow-hidden p-3.5 sm:p-5">
          <div className="fair-report-grid">
            {[0, 1, 2, 3].map((i) => (
              <div
                key={`kpi-skel-${i}`}
                data-kpi="true"
                style={{ "--col-span": 3, "--row-span": 2 } as CSSProperties}
                className="fair-grid-item rounded-2xl border border-[#E4E8E0] bg-white p-4"
              >
                <div className="flex items-center gap-2.5">
                  <div className="h-8 w-8 rounded-full bg-[#EBEEE8] skeleton-pulse" />
                  <div className="h-3.5 w-24 rounded bg-[#EBEEE8] skeleton-pulse" />
                </div>
                <div className="mt-4 h-7 w-28 rounded-lg bg-[#EBEEE8] skeleton-pulse" />
              </div>
            ))}
            {[0, 1].map((i) => (
              <div
                key={`chart-skel-${i}`}
                data-kpi="false"
                style={{ "--col-span": 6, "--row-span": 4 } as CSSProperties}
                className="fair-grid-item flex flex-col rounded-2xl border border-[#E4E8E0] bg-white p-4"
              >
                <div className="mb-3 h-4 w-40 rounded bg-[#EBEEE8] skeleton-pulse" />
                <div className="flex flex-1 items-end gap-3 rounded-xl bg-[#F6F7F5] p-4">
                  {[38, 66, 52, 84, 70, 92, 58].map((h, idx) => (
                    <div
                      key={idx}
                      style={{ height: `${h}%` }}
                      className="flex-1 rounded-t-lg bg-[#E4E8E0] skeleton-pulse"
                    />
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (!report || !activePage) {
    return (
      <div className="flex h-full items-center justify-center p-12 text-center">
        <div className="max-w-sm space-y-3">
          <h2 className="text-lg font-semibold text-[#111813]">No report selected</h2>
          {canManage && (
            <>
              <p className="text-sm text-[#515D54]">Create a report to start building interactive ECharts visuals.</p>
              <button
                type="button"
                onClick={onCreateReport}
                className="pressable inline-flex items-center gap-1.5 rounded-full bg-[#9FE870] px-4 py-2 text-[13px] font-bold text-[#122B05]"
              >
                <Plus className="h-4 w-4" /> New Report
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  const updateReportLocal = (next: Report) => {
    onReportUpdated(next);
    setDirty(true);
  };

  const updateActivePage = (updater: (page: ReportPage) => ReportPage) => {
    const nextPages = report.pages.map((p) => (p.id === activePage.id ? updater(p) : p));
    updateReportLocal({ ...report, pages: nextPages });
  };

  const handleSave = async (overrideReport?: Report): Promise<boolean> => {
    setSaving(true);
    try {
      const { report: saved } = await api.saveReport(overrideReport ?? report);
      onReportUpdated(saved);
      setDirty(false);
      onNotify("Report saved to DuckDB", "success");
      return true;
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to save report", "error");
      return false;
    } finally {
      setSaving(false);
    }
  };

  const requestReportSwitch = (nextReportId: string) => {
    if (nextReportId === report.id) return;
    if (dirty) {
      setPendingReportSwitchId(nextReportId);
      return;
    }
    onSelectReport(nextReportId);
    setFilters([]);
    setSelectedVisualId(null);
  };

  const toggleFilterValue = (
    tableName: string,
    column: string,
    val: string | number,
    sourceVisualId?: string
  ) => {
    setFilters((prev) => {
      const existingIdx = prev.findIndex(
        (f) => f.tableName === tableName && f.column === column && f.sourceVisualId === sourceVisualId
      );
      if (existingIdx === -1) {
        return [...prev, { tableName, column, values: [val], sourceVisualId }];
      }
      const existing = prev[existingIdx];
      const hasVal = existing.values.some((v) => String(v) === String(val));
      const nextValues = hasVal
        ? existing.values.filter((v) => String(v) !== String(val))
        : [...existing.values, val];
      if (nextValues.length === 0) {
        return prev.filter((_, i) => i !== existingIdx);
      }
      const copy = [...prev];
      copy[existingIdx] = { ...existing, values: nextValues };
      return copy;
    });
  };

  const handleSaveBookmark = async () => {
    const trimmed = bookmarkName.trim();
    if (!trimmed) return;
    try {
      await api.createBookmark({
        reportId: report.id,
        pageId: activePage.id,
        name: trimmed,
        filters,
      });
      setBookmarkName("");
      onBookmarksChanged();
      onNotify(`Saved bookmark "${trimmed}"`, "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to save bookmark", "error");
    }
  };

  const handleApplyBookmark = (bmk: Bookmark) => {
    setActivePageId(bmk.pageId);
    setFilters(bmk.filters ?? []);
    setShowBookmarks(false);
    onNotify(`Applied bookmark "${bmk.name}"`, "info");
  };

  const handlePinAskVisual = async (vis: VisualConfig) => {
    const nextPages = report.pages.map((p) =>
      p.id === activePage.id ? { ...p, visuals: [...p.visuals, vis] } : p
    );
    const nextReport = { ...report, pages: nextPages };
    onReportUpdated(nextReport);
    await handleSave(nextReport);
  };

  const handleAddVisual = () => {
    const defaultDs = datasets.find((d) => d.name === "sales_enriched") ?? datasets[0];
    const tableName = defaultDs?.name ?? "sales_enriched";
    const xCol = defaultDs?.columns.find((c) => /VARCHAR|DATE/i.test(c.type))?.name ?? defaultDs?.columns[0]?.name;
    const yCol = defaultDs?.columns.find((c) => /DOUBLE|INT|BIGINT/i.test(c.type))?.name ?? defaultDs?.columns[0]?.name;

    const newVis: VisualConfig = {
      id: `vis_${Math.random().toString(36).slice(2, 9)}`,
      pageId: activePage.id,
      title: "New Visual",
      subtitle: `Source: ${tableName}`,
      type: "column",
      tableName,
      x: 0,
      y: 99,
      w: 6,
      h: 4,
      xField: xCol,
      yFields: yCol ? [{ field: yCol, agg: "sum", format: "number" }] : [],
      palette: "forest",
      showGrid: true,
      numberFormat: "number",
    };

    updateActivePage((p) => ({ ...p, visuals: [...p.visuals, newVis] }));
    setEditMode(true);
    setInspectorClosing(false);
    setSelectedVisualId(newVis.id);
  };

  const handleDeleteVisual = (vis: VisualConfig) => {
    const targetReportId = report.id;
    const targetPageId = activePage.id;
    const originalIndex = activePage.visuals.findIndex((item) => item.id === vis.id);
    updateActivePage((p) => ({
      ...p,
      visuals: p.visuals.filter((item) => item.id !== vis.id),
    }));
    if (selectedVisualId === vis.id) setSelectedVisualId(null);
    onNotify(`Removed "${vis.title}"`, "info", {
      label: "Undo",
      onAction: () => {
        const restored = restoreDeletedVisual(
          activeReportRef.current,
          targetReportId,
          targetPageId,
          vis,
          originalIndex
        );
        if (!restored) {
          onNotify("Undo unavailable after switching reports", "info");
          return;
        }
        onReportUpdated(restored);
        setDirty(true);
      },
    });
  };

  const handleAddSlicer = () => {
    if (!newSlicerTable || !newSlicerCol) return;
    const slicer: PageSlicer = {
      id: `slc_${Math.random().toString(36).slice(2, 8)}`,
      pageId: activePage.id,
      label: newSlicerCol.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
      tableName: newSlicerTable,
      column: newSlicerCol,
      mode: "chips",
    };
    updateActivePage((p) => ({ ...p, slicers: [...p.slicers, slicer] }));
    setAddingSlicer(false);
  };

  const handleAddPage = () => {
    const newPage: ReportPage = {
      id: `pg_${Math.random().toString(36).slice(2, 8)}`,
      reportId: report.id,
      name: `Page ${report.pages.length + 1}`,
      orderIndex: report.pages.length,
      slicers: [],
      visuals: [],
    };
    updateReportLocal({ ...report, pages: [...report.pages, newPage] });
    setActivePageId(newPage.id);
    setEditMode(true);
  };

  const handleDeletePage = (pageId: string) => {
    if (report.pages.length <= 1) return;
    const targetReportId = report.id;
    const originalIndex = report.pages.findIndex((p) => p.id === pageId);
    const deletedPage = originalIndex >= 0 ? report.pages[originalIndex] : undefined;
    if (!deletedPage) return;
    const remaining = report.pages.filter((p) => p.id !== pageId);
    updateReportLocal({ ...report, pages: remaining });
    if (activePageId === pageId) {
      setActivePageId(remaining[0].id);
    }
    onNotify(`Removed page "${deletedPage.name}"`, "info", {
      label: "Undo",
      onAction: () => {
        const restored = restoreDeletedPage(
          activeReportRef.current,
          targetReportId,
          deletedPage,
          originalIndex
        );
        if (!restored) {
          onNotify("Undo unavailable after switching reports", "info");
          return;
        }
        onReportUpdated(restored);
        setActivePageId(deletedPage.id);
        setDirty(true);
      },
    });
  };

  const handleSwapVisuals = (sourceId: string, targetId: string) => {
    if (sourceId === targetId) return;
    updateActivePage((p) => {
      const list = [...p.visuals];
      const fromIdx = list.findIndex((v) => v.id === sourceId);
      const toIdx = list.findIndex((v) => v.id === targetId);
      if (fromIdx === -1 || toIdx === -1) return p;
      const [moved] = list.splice(fromIdx, 1);
      list.splice(toIdx, 0, moved);
      return { ...p, visuals: list };
    });
  };

  const handleMoveVisualBy = (visualId: string, delta: -1 | 1) => {
    updateActivePage((p) => {
      const list = [...p.visuals];
      const idx = list.findIndex((v) => v.id === visualId);
      const nextIdx = idx + delta;
      if (idx === -1 || nextIdx < 0 || nextIdx >= list.length) return p;
      const [moved] = list.splice(idx, 1);
      list.splice(nextIdx, 0, moved);
      return { ...p, visuals: list };
    });
  };

  const handleExportReportJson = () => {
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${report.name.toLowerCase().replace(/\s+/g, "-")}.fairbi.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportReportJson = (file: File) => {
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const parsed = JSON.parse(String(reader.result)) as Report;
        if (!parsed.pages || !Array.isArray(parsed.pages)) throw new Error("Invalid report file");
        const imported = {
          ...parsed,
          id: report.id,
          pages: parsed.pages.map((page) => ({ ...page, reportId: report.id })),
        };
        const { report: saved } = await api.saveReport(imported, { replace: true });
        onReportUpdated(saved);
        setDirty(false);
        setActivePageId(saved.pages[0]?.id ?? "");
        onNotify("Imported report definition", "success");
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "Invalid report JSON", "error");
      }
    };
    reader.readAsText(file);
  };

  const selectedVisual = activePage.visuals.find((v) => v.id === selectedVisualId) ?? null;
  const focusPresentation = focusState
    ? buildVisualTablePresentation(focusState.visual, focusState.data, measures)
    : null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Compact Responsive Report Toolbar */}
      <div className="no-print flex flex-wrap items-center justify-between gap-2 border-b border-[#E4E8E0] bg-white px-4 py-2 sm:px-5">
        <div className="flex min-w-0 flex-1 items-center gap-2 sm:flex-initial">
          {editMode ? (
            <input
              aria-label="Report title"
              value={report.name}
              onChange={(e) => updateReportLocal({ ...report, name: e.target.value })}
              className="min-w-0 flex-1 rounded-lg border border-[#E4E8E0] bg-[#F8F9F7] px-2.5 py-1 text-[14px] font-bold text-[#111813] focus:border-[#163300] focus:bg-white focus:outline-none sm:w-64 sm:flex-initial"
            />
          ) : (
            <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:flex-initial">
              <select
                aria-label="Switch report"
                value={report.id}
                onChange={(e) => requestReportSwitch(e.target.value)}
                className="min-w-0 max-w-full flex-1 truncate rounded-full border border-[#E4E8E0] bg-[#F8F9F7] px-3 py-1.5 text-[13px] font-bold text-[#111813] hover:border-[#CFD6CA] focus:border-[#163300] focus:outline-none sm:flex-initial"
              >
                {reports.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
              {canManage && (
                <button
                  type="button"
                  title="Create new report"
                  aria-label="Create new report"
                  onClick={onCreateReport}
                  className="pressable tap-target hidden h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[#E4E8E0] bg-white text-[#515D54] hover:bg-[#F1F3EE] hover:text-[#111813] sm:flex"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}

          {/* Mobile Filters Drawer Button (also includes View-As RLS role switcher on phones) */}
          {(activePage.slicers.length > 0 || filters.length > 0 || (canManage && roles.length > 0)) && (
            <button
              type="button"
              aria-expanded={showMobileFilters}
              onClick={() => setShowMobileFilters((v) => !v)}
              className={`pressable tap-pill inline-flex shrink-0 items-center gap-1 rounded-full border px-3 py-1.5 text-[12px] font-semibold md:hidden ${
                showMobileFilters || filters.length > 0 || activeRoleId
                  ? "border-[#111813] bg-[#111813] text-white"
                  : "border-[#E4E8E0] bg-white text-[#515D54]"
              }`}
            >
              <Filter className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Filters{filters.length > 0 ? ` (${filters.length})` : ""}</span>
            </button>
          )}

          {/* Trigger-Anchored Bookmarks Popover (F12 + F20) */}
          {canBookmark && (
            <div ref={bookmarksMenuRef} className="relative hidden md:block">
              <button
                type="button"
                aria-expanded={showBookmarks}
                aria-haspopup="dialog"
                onClick={() => setShowBookmarks((v) => !v)}
                className={`pressable inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1.5 text-[12px] font-semibold ${
                  showBookmarks
                    ? "border-[#111813] bg-[#111813] text-white"
                    : "border-[#E4E8E0] bg-white text-[#515D54] hover:bg-[#F1F3EE] hover:text-[#111813]"
                }`}
              >
                <BookmarkIcon className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Bookmarks ({reportBookmarks.length})</span>
              </button>

              {showBookmarks && (
                <div
                  role="dialog"
                  aria-label="Saved report bookmarks"
                  style={{ ["--popover-origin" as string]: "top left" }}
                  className="fair-popover absolute left-0 top-full z-40 mt-2 w-80 max-w-[calc(100vw-2rem)] rounded-2xl border border-[#E4E8E0] bg-white p-3.5 text-[12px] shadow-[0_14px_36px_-10px_rgba(17,24,19,0.2)]"
                >
                  <div className="mb-2 flex items-center justify-between">
                    <span className="font-semibold text-[#111813]">Saved Views</span>
                    <button
                      type="button"
                      aria-label="Close bookmarks menu"
                      onClick={() => setShowBookmarks(false)}
                      className="pressable flex h-6 w-6 items-center justify-center rounded-full text-[#5E6961] hover:bg-[#F1F3EE] hover:text-[#111813]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  <div className="max-h-48 space-y-1.5 overflow-y-auto">
                    {reportBookmarks.length === 0 ? (
                      <p className="rounded-xl bg-[#F6F7F5] px-3 py-2.5 text-[11px] text-[#5E6961]">
                        No bookmarks yet for this report.
                      </p>
                    ) : (
                      reportBookmarks.map((b) => (
                        <div
                          key={b.id}
                          className="flex items-center justify-between gap-2 rounded-xl border border-[#E4E8E0] bg-[#FAFBF9] px-3 py-1.5"
                        >
                          <button
                            type="button"
                            onClick={() => handleApplyBookmark(b)}
                            className="min-w-0 flex-1 truncate text-left font-semibold text-[#111813] hover:text-[#163300]"
                          >
                            {b.name}
                            <span className="ml-1.5 text-[10px] font-normal text-[#5E6961]">
                              ({b.filters.length} filter{b.filters.length === 1 ? "" : "s"})
                            </span>
                          </button>
                          <ConfirmButton
                            ariaLabel={`Remove bookmark ${b.name}`}
                            confirmTitle={`Remove "${b.name}"?`}
                            confirmLabel="Remove"
                            onConfirm={async () => {
                              try {
                                await api.deleteBookmark(b.id);
                                onBookmarksChanged();
                                onNotify("Removed bookmark", "success");
                              } catch (err) {
                                onNotify(err instanceof Error ? err.message : "Failed to remove bookmark", "error");
                              }
                            }}
                            className="rounded-full p-1 text-[#5E6961] hover:text-[#B42318]"
                          >
                            <X className="h-3 w-3" />
                          </ConfirmButton>
                        </div>
                      ))
                    )}
                  </div>

                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void handleSaveBookmark();
                    }}
                    className="mt-3 flex items-center gap-1.5 border-t border-[#ECEFE9] pt-2.5"
                  >
                    <input
                      aria-label="New bookmark name"
                      value={bookmarkName}
                      onChange={(e) => setBookmarkName(e.target.value)}
                      placeholder="Save current filters as..."
                      className="min-w-0 flex-1 rounded-full border border-[#E4E8E0] bg-[#F8F9F7] px-3 py-1.5 text-[12px] focus:border-[#163300] focus:bg-white focus:outline-none"
                    />
                    <button
                      type="submit"
                      disabled={!bookmarkName.trim()}
                      className="pressable shrink-0 rounded-full bg-[#111813] px-3 py-1.5 font-semibold text-white hover:bg-[#163300] disabled:opacity-45"
                    >
                      Save
                    </button>
                  </form>
                </div>
              )}
            </div>
          )}

          {/* F18: Expose RLS View-As switcher on tablet / small laptop (md .. < xl) */}
          {canManage && roles.length > 0 && (
            <div className="hidden items-center gap-1 md:flex xl:hidden">
              <Shield className="h-3.5 w-3.5 shrink-0 text-[#515D54]" aria-hidden="true" />
              <select
                aria-label="View report as RLS role"
                value={activeRoleId ?? ""}
                onChange={(e) => onSelectRole(e.target.value || null)}
                className={`max-w-[152px] truncate rounded-full border px-2.5 py-1.5 text-[11px] font-semibold ${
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
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          {editMode && (
            <>
              <button
                type="button"
                onClick={handleAddVisual}
                className="pressable inline-flex items-center gap-1 rounded-full bg-[#9FE870] px-3 py-1.5 text-[12px] font-semibold text-[#122B05] hover:bg-[#8FDE5D]"
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={2.2} aria-hidden="true" />
                <span className="hidden sm:inline">Add Visual</span>
              </button>
              <button
                type="button"
                aria-expanded={addingSlicer}
                onClick={() => setAddingSlicer((v) => !v)}
                className="pressable hidden items-center gap-1.5 rounded-full border border-[#E4E8E0] bg-white px-3 py-1.5 text-[12px] font-semibold text-[#111813] hover:bg-[#F1F3EE] md:inline-flex"
              >
                <Sliders className="h-3.5 w-3.5" aria-hidden="true" /> Add Slicer
              </button>
              <button
                type="button"
                onClick={() => void handleSave()}
                disabled={saving}
                className={`pressable inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-[12px] font-semibold ${
                  dirty
                    ? "bg-[#111813] text-white hover:bg-[#163300]"
                    : "border border-[#E4E8E0] bg-[#F8F9F7] text-[#515D54]"
                }`}
              >
                <Save className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">{saving ? "Saving..." : dirty ? "Save" : "Saved"}</span>
              </button>
              {reports.length > 1 && (
                <ConfirmButton
                  ariaLabel={`Delete report ${report.name}`}
                  title="Delete current report"
                  confirmTitle={`Delete "${report.name}"?`}
                  confirmDescription="This permanently removes the report and its pages from DuckDB."
                  confirmLabel="Delete Report"
                  onConfirm={() => onDeleteReport(report.id)}
                  className="tap-target hidden h-8 w-8 items-center justify-center rounded-full border border-[#F5C2C0] bg-[#FFF5F5] text-[#B42318] sm:flex"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </ConfirmButton>
              )}
            </>
          )}

          <button
            type="button"
            onClick={() => window.print()}
            title="Print / Save PDF"
            aria-label="Print or save PDF"
            className="pressable tap-target hidden h-8 w-8 items-center justify-center rounded-full border border-[#E4E8E0] bg-white text-[#515D54] hover:bg-[#F1F3EE] hover:text-[#111813] sm:flex"
          >
            <Printer className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={handleExportReportJson}
            title="Export report JSON"
            aria-label="Export report JSON"
            className="pressable tap-target hidden h-8 w-8 items-center justify-center rounded-full border border-[#E4E8E0] bg-white text-[#515D54] hover:bg-[#F1F3EE] hover:text-[#111813] lg:flex"
          >
            <Download className="h-3.5 w-3.5" />
          </button>

          {canManage && (
            <label
              title="Import report JSON"
              aria-label="Import report JSON"
              className="pressable tap-target hidden h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-[#E4E8E0] bg-white text-[#515D54] hover:bg-[#F1F3EE] hover:text-[#111813] lg:flex"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              <input
                type="file"
                accept=".json"
                className="sr-only"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) handleImportReportJson(f);
                  e.target.value = "";
                }}
              />
            </label>
          )}

          {canManage && (
            <button
              type="button"
              onClick={() => {
                setEditMode((v) => !v);
                if (editMode) setSelectedVisualId(null);
              }}
              className={`pressable tap-pill inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-1.5 text-[12px] font-semibold ${
                editMode
                  ? "bg-[#E5F7D4] text-[#163300] hover:bg-[#D5F2BC]"
                  : "bg-[#111813] text-white hover:bg-[#163300]"
              }`}
            >
              {editMode ? (
                <>
                  <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Done</span>
                </>
              ) : (
                <>
                  <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="hidden sm:inline">Edit Report</span>
                  <span className="sm:hidden">Edit</span>
                </>
              )}
            </button>
          )}
        </div>
      </div>

      {/* F17: Inline Unsaved Changes Guard Banner */}
      {pendingReportSwitchId && (
        <div
          role="alert"
          className="fair-disclosure no-print flex flex-wrap items-center justify-between gap-2 border-b border-[#F3E28C] bg-[#FEF3BA] px-4 py-2 text-[12px] text-[#3C2F00] sm:px-5"
        >
          <div className="flex items-center gap-2 font-semibold">
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>You have unsaved changes to "{report.name}".</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={saving}
              onClick={async () => {
                const ok = await handleSave();
                if (ok) {
                  const target = pendingReportSwitchId;
                  setPendingReportSwitchId(null);
                  onSelectReport(target);
                  setFilters([]);
                  setSelectedVisualId(null);
                }
              }}
              className="pressable rounded-full bg-[#111813] px-3 py-1 text-[11px] font-bold text-white hover:bg-[#163300]"
            >
              Save &amp; Switch
            </button>
            <button
              type="button"
              onClick={() => {
                const target = pendingReportSwitchId;
                setPendingReportSwitchId(null);
                setDirty(false);
                onSelectReport(target);
                setFilters([]);
                setSelectedVisualId(null);
              }}
              className="pressable rounded-full border border-[#3C2F00]/25 bg-white px-3 py-1 text-[11px] font-semibold text-[#3C2F00] hover:bg-white/80"
            >
              Discard Changes
            </button>
            <button
              type="button"
              onClick={() => setPendingReportSwitchId(null)}
              className="pressable rounded-full px-2.5 py-1 text-[11px] font-semibold text-[#3C2F00]"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Natural Language Ask Data Bar */}
      <AskDataBar
        pageId={activePage.id}
        activeRoleId={activeRoleId}
        measures={measures}
        canManage={canManage}
        onPinVisual={canManage ? handlePinAskVisual : undefined}
        onNotify={onNotify}
      />

      {/* Add Slicer Inline Bar */}
      {addingSlicer && editMode && (
        <div className="fair-disclosure no-print flex flex-wrap items-center gap-2 border-b border-[#E4E8E0] bg-[#F1F3EE] px-4 py-2 text-[12px] sm:px-5">
          <span className="font-semibold text-[#111813]">New Pill Slicer:</span>
          <select
            aria-label="Slicer table"
            value={newSlicerTable}
            onChange={(e) => {
              const t = e.target.value;
              setNewSlicerTable(t);
              const ds = datasets.find((d) => d.name === t);
              setNewSlicerCol(ds?.columns[0]?.name ?? "");
            }}
            className="rounded-lg border border-[#E4E8E0] bg-white px-2.5 py-1"
          >
            {datasets.map((d) => (
              <option key={d.name} value={d.name}>
                {d.displayName}
              </option>
            ))}
          </select>
          <select
            aria-label="Slicer column"
            value={newSlicerCol}
            onChange={(e) => setNewSlicerCol(e.target.value)}
            className="rounded-lg border border-[#E4E8E0] bg-white px-2.5 py-1"
          >
            {(datasets.find((d) => d.name === newSlicerTable)?.columns ?? []).map((c) => (
              <option key={c.name} value={c.name}>
                {c.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={handleAddSlicer}
            className="pressable rounded-full bg-[#111813] px-3 py-1 font-semibold text-white hover:bg-[#163300]"
          >
            Add Slicer
          </button>
          <button
            type="button"
            onClick={() => setAddingSlicer(false)}
            className="pressable rounded-full px-2 py-1 text-[#515D54] hover:text-[#111813]"
          >
            Cancel
          </button>
        </div>
      )}

      {/* Pill Slicers Strip — Always shown on desktop (md:flex), collapsible disclosure on mobile */}
      {(activePage.slicers.length > 0 || filters.length > 0 || (showMobileFilters && canManage && roles.length > 0)) && (
        <div
          className={`${
            showMobileFilters ? "fair-disclosure flex" : "hidden md:flex"
          } flex-col gap-2 border-b border-[#E4E8E0] bg-[#FAFBF9] px-4 py-2.5 md:flex-row md:flex-wrap md:items-center md:gap-x-5 md:gap-y-2 sm:px-5`}
        >
          {/* Mobile View-As RLS Role Switcher inside filter sheet (F18) */}
          {canManage && roles.length > 0 && (
            <div className="flex items-center gap-2 md:hidden">
              <Shield className="h-3.5 w-3.5 shrink-0 text-[#515D54]" aria-hidden="true" />
              <label htmlFor="mobile-rls-select" className="shrink-0 text-[11px] font-semibold text-[#515D54]">
                RLS Role
              </label>
              <select
                id="mobile-rls-select"
                value={activeRoleId ?? ""}
                onChange={(e) => onSelectRole(e.target.value || null)}
                className={`min-w-0 flex-1 rounded-full border px-3 py-1.5 text-[12px] font-semibold ${
                  activeRoleId
                    ? "border-[#163300] bg-[#FEF3BA] text-[#3C2F00]"
                    : "border-[#E4E8E0] bg-white text-[#515D54]"
                }`}
              >
                <option value="">Unrestricted (Admin)</option>
                {roles.map((r) => (
                  <option key={r.id} value={r.id}>
                    View as: {r.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          {activePage.slicers.map((slicer) => {
            const vals = slicerOptions[slicer.id] ?? [];
            const activeF = filters.find(
              (f) => f.tableName === slicer.tableName && f.column === slicer.column && !f.sourceVisualId
            );
            return (
              <div key={slicer.id} className="no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5 md:pb-0">
                <span className="mr-1 shrink-0 text-[11px] font-semibold text-[#515D54]">{slicer.label}</span>
                {vals.slice(0, 7).map((val) => {
                  const isActive = activeF?.values.some((v) => String(v) === String(val));
                  return (
                    <button
                      key={String(val)}
                      type="button"
                      aria-pressed={Boolean(isActive)}
                      onClick={() => toggleFilterValue(slicer.tableName, slicer.column, val)}
                      className={`pressable tap-pill shrink-0 whitespace-nowrap rounded-full px-3 py-1 text-[12px] font-medium ${
                        isActive
                          ? "bg-[#111813] text-white"
                          : "border border-[#E4E8E0] bg-white text-[#515D54] hover:border-[#CFD6CA] hover:text-[#111813]"
                      }`}
                    >
                      {String(val)}
                    </button>
                  );
                })}
                {editMode && (
                  <button
                    type="button"
                    title="Remove slicer"
                    aria-label={`Remove ${slicer.label} slicer`}
                    onClick={() =>
                      updateActivePage((p) => ({
                        ...p,
                        slicers: p.slicers.filter((s) => s.id !== slicer.id),
                      }))
                    }
                    className="pressable ml-1 shrink-0 text-[#5E6961] hover:text-[#B42318]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            );
          })}

          {filters.filter((f) => f.sourceVisualId).length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 md:border-l md:border-[#E4E8E0] md:pl-4">
              <Filter className="h-3.5 w-3.5 text-[#163300]" aria-hidden="true" />
              {filters
                .filter((f) => f.sourceVisualId)
                .map((f, i) => (
                  <span
                    key={i}
                    className="inline-flex items-center gap-1.5 rounded-full bg-[#C9F84A] px-2.5 py-0.5 text-[11px] font-semibold text-[#122B05]"
                  >
                    {f.column}: {f.values.join(", ")}
                    <button
                      type="button"
                      aria-label={`Clear filter ${f.column}`}
                      onClick={() => setFilters((prev) => prev.filter((item) => item !== f))}
                      className="hover:opacity-70"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
            </div>
          )}

          {filters.length > 0 && (
            <button
              type="button"
              onClick={() => setFilters([])}
              className="pressable self-start rounded-full bg-[#F1F3EE] px-2.5 py-1 text-[11px] font-semibold text-[#111813] hover:bg-[#E4E8E0] md:ml-auto md:self-auto"
            >
              Clear all filters
            </button>
          )}
        </div>
      )}

      {/* Main Canvas + Optional Inspector Drawer */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div className="flex-1 overflow-y-auto p-3.5 pb-24 sm:p-5 md:pb-5">
          {activePage.visuals.length === 0 ? (
            <div className="flex h-72 flex-col items-center justify-center rounded-2xl border border-dashed border-[#CFD6CA] bg-white p-8 text-center">
              <h3 className="text-[15px] font-semibold text-[#111813]">This page has no visuals yet</h3>
              <p className="mt-1 max-w-md text-[13px] text-[#515D54]">
                Use Ask Data above or click Add Visual to bind an Apache ECharts visual to any DuckDB table.
              </p>
              <button
                type="button"
                onClick={handleAddVisual}
                className="pressable mt-4 inline-flex items-center gap-1.5 rounded-full bg-[#9FE870] px-4 py-2 text-[13px] font-semibold text-[#122B05] hover:bg-[#8FDE5D]"
              >
                <Plus className="h-4 w-4" /> Add First Visual
              </button>
            </div>
          ) : (
            <div className="fair-report-grid">
              {activePage.visuals.map((vis, idx) => {
                const colSpan = Math.min(12, Math.max(2, vis.w));
                const rowSpan = Math.min(8, Math.max(2, vis.h));
                const isDropTarget = editMode && dragVisualId !== null && dragVisualId !== vis.id && dragOverVisualId === vis.id;
                return (
                  <div
                    key={vis.id}
                    data-kpi={vis.type === "kpi" ? "true" : "false"}
                    draggable={editMode}
                    onDragStart={() => setDragVisualId(vis.id)}
                    onDragEnd={() => {
                      setDragVisualId(null);
                      setDragOverVisualId(null);
                    }}
                    onDragOver={(e) => {
                      if (editMode) {
                        e.preventDefault();
                        if (dragOverVisualId !== vis.id) setDragOverVisualId(vis.id);
                      }
                    }}
                    onDragLeave={() => {
                      if (dragOverVisualId === vis.id) setDragOverVisualId(null);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (editMode && dragVisualId) {
                        handleSwapVisuals(dragVisualId, vis.id);
                      }
                      setDragVisualId(null);
                      setDragOverVisualId(null);
                    }}
                    style={
                      {
                        "--col-span": colSpan,
                        "--row-span": rowSpan,
                      } as CSSProperties
                    }
                    className={`fair-grid-item min-w-0 rounded-2xl transition-opacity duration-150 ${
                      dragVisualId === vis.id ? "opacity-55" : ""
                    } ${
                      isDropTarget
                        ? "ring-2 ring-dashed ring-[#163300] ring-offset-2 ring-offset-[#F6F7F5]"
                        : ""
                    }`}
                  >
                    <VisualCard
                      visual={vis}
                      filters={filters}
                      measures={measures}
                      roleId={activeRoleId}
                      editMode={editMode}
                      selected={selectedVisualId === vis.id}
                      refreshNonce={refreshNonce}
                      canMoveEarlier={idx > 0}
                      canMoveLater={idx < activePage.visuals.length - 1}
                      onSelect={() => {
                        setInspectorClosing(false);
                        setSelectedVisualId(vis.id);
                      }}
                      onCrossFilter={(tbl, col, val, srcId) => toggleFilterValue(tbl, col, val, srcId)}
                      onExpand={(data) => openFocusMode(vis, data)}
                      onDelete={() => handleDeleteVisual(vis)}
                      onMoveEarlier={() => handleMoveVisualBy(vis.id, -1)}
                      onMoveLater={() => handleMoveVisualBy(vis.id, 1)}
                      onResize={(dw, dh) => {
                        updateActivePage((p) => ({
                          ...p,
                          visuals: p.visuals.map((item) =>
                            item.id === vis.id
                              ? {
                                  ...item,
                                  w: Math.min(12, Math.max(3, item.w + dw)),
                                  h: Math.min(8, Math.max(2, item.h + dh)),
                                }
                              : item
                          ),
                        }));
                      }}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* F5: Responsive Visual Inspector (Backdrop scrim + slide drawer on < md, docked sidebar on md+) */}
        {editMode && selectedVisual && (
          <>
            <div
              aria-hidden="true"
              data-state={inspectorClosing ? "closing" : "open"}
              onClick={closeInspector}
              className="fair-drawer-backdrop fixed inset-0 z-30 bg-black/35 backdrop-blur-[1px] md:hidden"
            />
            <div
              data-state={inspectorClosing ? "closing" : "open"}
              className="fair-drawer-panel fixed inset-y-0 right-0 z-40 w-[min(22rem,92vw)] shadow-xl md:static md:z-auto md:w-80 md:transform-none md:shadow-none"
            >
              <VisualInspector
                visual={selectedVisual}
                datasets={datasets}
                measures={measures}
                onChange={(updated) => {
                  updateActivePage((p) => ({
                    ...p,
                    visuals: p.visuals.map((item) => (item.id === updated.id ? updated : item)),
                  }));
                }}
                onClose={closeInspector}
              />
            </div>
          </>
        )}
      </div>

      {/* Bottom Power BI Page Tabs Bar (Desktop docked) */}
      <div className="no-print no-scrollbar hidden items-center gap-1.5 overflow-x-auto border-t border-[#E4E8E0] bg-white px-4 py-2 md:flex">
        {report.pages.map((page) => {
          const isActive = page.id === activePage.id;
          const isRenaming = renamingPageId === page.id;
          return (
            <div
              key={page.id}
              className={`group inline-flex shrink-0 items-center gap-1.5 rounded-full px-3.5 py-1 text-[12px] font-semibold transition-colors ${
                isActive
                  ? "bg-[#111813] text-white"
                  : "bg-[#F1F3EE] text-[#515D54] hover:bg-[#E4E8E0] hover:text-[#111813]"
              }`}
            >
              {isRenaming ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    updateReportLocal({
                      ...report,
                      pages: report.pages.map((p) =>
                        p.id === page.id ? { ...p, name: renameDraft.trim() || p.name } : p
                      ),
                    });
                    setRenamingPageId(null);
                  }}
                  className="flex items-center gap-1"
                >
                  <input
                    autoFocus
                    aria-label="Rename page"
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    className="w-28 rounded bg-white px-1.5 py-0.5 text-[11px] text-[#111813]"
                  />
                  <button type="submit" aria-label="Save page name" className="text-[#9FE870]">
                    <Check className="h-3.5 w-3.5" />
                  </button>
                </form>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setActivePageId(page.id);
                    setSelectedVisualId(null);
                  }}
                  onDoubleClick={() => {
                    if (!editMode) return;
                    setRenamingPageId(page.id);
                    setRenameDraft(page.name);
                  }}
                >
                  {page.name}
                </button>
              )}

              {editMode && report.pages.length > 1 && !isRenaming && (
                <button
                  type="button"
                  title="Delete page"
                  aria-label={`Delete page ${page.name}`}
                  onClick={() => handleDeletePage(page.id)}
                  className={`opacity-70 hover:opacity-100 ${isActive ? "text-white" : "text-[#515D54]"}`}
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              )}
            </div>
          );
        })}

        {canManage && (
          <button
            type="button"
            onClick={handleAddPage}
            className="pressable inline-flex shrink-0 items-center gap-1 rounded-full border border-dashed border-[#CFD6CA] px-3 py-1 text-[12px] font-medium text-[#515D54] hover:border-[#111813] hover:text-[#111813]"
          >
            <Plus className="h-3.5 w-3.5" /> New Page
          </button>
        )}
      </div>

      {/* Mobile Page Switcher Pills (if report has multiple pages) */}
      {report.pages.length > 1 && (
        <div className="no-print no-scrollbar flex items-center gap-1.5 overflow-x-auto border-t border-[#E4E8E0] bg-white px-4 py-2 pb-22 md:hidden">
          {report.pages.map((page) => (
            <button
              key={page.id}
              type="button"
              onClick={() => setActivePageId(page.id)}
              className={`pressable tap-pill shrink-0 rounded-full px-3.5 py-1.5 text-[12px] font-semibold ${
                page.id === activePage.id ? "bg-[#111813] text-white" : "bg-[#F1F3EE] text-[#515D54]"
              }`}
            >
              {page.name}
            </button>
          ))}
        </div>
      )}

      {/* F4: Focus Mode Dialog with Escape, ARIA semantics, focus restoration, and 240ms/180ms transition */}
      {focusState && focusPresentation && (
        <div
          data-state={focusClosing ? "closing" : "open"}
          className="fair-modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3 backdrop-blur-[2px] sm:p-6"
          onClick={closeFocusMode}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="focus-mode-title"
            data-state={focusClosing ? "closing" : "open"}
            onClick={(e) => e.stopPropagation()}
            className="fair-modal-panel flex h-[88vh] w-full max-w-5xl flex-col rounded-2xl border border-[#E4E8E0] bg-white p-4 sm:p-6"
          >
            <div className="mb-4 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h2 id="focus-mode-title" className="truncate text-[16px] sm:text-[18px] font-bold text-[#111813]">
                  {focusState.visual.title}
                </h2>
                <p className="text-[12px] text-[#5E6961]">
                  {focusState.data.totalRows} rows · DuckDB query executed in {focusState.data.durationMs} ms
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => downloadCsv(focusState.visual.title, focusPresentation.csvRows)}
                  className="pressable inline-flex items-center gap-1.5 rounded-full border border-[#E4E8E0] px-3 py-1.5 text-[12px] font-semibold text-[#111813] hover:bg-[#F1F3EE]"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="hidden sm:inline">Export CSV</span>
                </button>
                <button
                  ref={focusCloseBtnRef}
                  type="button"
                  aria-label="Close Focus Mode"
                  onClick={closeFocusMode}
                  className="pressable tap-target flex h-8 w-8 items-center justify-center rounded-full bg-[#F1F3EE] text-[#111813] hover:bg-[#E4E8E0]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            {focusState.visual.type !== "table" && focusState.visual.type !== "kpi" && (
              <div className="h-[52%] min-h-[240px]">
                <EChartCanvas option={buildEChartsOption(focusState.visual, focusState.data.rows, measures)} />
              </div>
            )}

            <div className="mt-4 min-h-0 flex-1 overflow-auto rounded-xl border border-[#E4E8E0]">
              <table className="w-full border-collapse text-left text-[12px] tabular-nums">
                <thead className="sticky top-0 bg-[#F6F7F5] text-[#515D54]">
                  <tr>
                    {focusPresentation.columns.map((column) => (
                      <th key={column.key} className="whitespace-nowrap border-b border-[#E4E8E0] px-3 py-2 font-semibold">
                        {column.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F1F3EE]">
                  {focusPresentation.rows.slice(0, 100).map((row, idx) => (
                    <tr key={idx}>
                      {focusPresentation.columns.map((column) => (
                        <td key={column.key} className="whitespace-nowrap px-3 py-1.5 text-[#111813]">
                          {focusPresentation.formatCell(column, row[column.key])}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
