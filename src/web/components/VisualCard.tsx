import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  Download,
  Image as ImageIcon,
  Maximize2,
  SlidersHorizontal,
  TrendingUp,
  Wallet,
  Percent,
  ShoppingBag,
  Sparkles,
  Trash2,
  MoveHorizontal,
  MoveVertical,
} from "lucide-react";
import type { ActiveFilter, KpiTint, Measure, VisualConfig, VisualQueryResponse } from "@shared/types";
import { api } from "@web/lib/api";
import { buildEChartsOption } from "@web/lib/echartsBuilder";
import { downloadCsv, formatValue } from "@web/lib/format";
import { selectPrimaryDataBarColumn } from "@web/lib/uiHelpers";
import { usePrefersReducedMotion } from "@web/lib/usePrefersReducedMotion";
import { buildVisualTablePresentation } from "@web/lib/visualTable";
import { EChartCanvas, type EChartCanvasHandle } from "./EChartCanvas";

interface VisualCardProps {
  visual: VisualConfig;
  filters: ActiveFilter[];
  measures: Measure[];
  roleId?: string | null;
  embedToken?: string | null;
  editMode: boolean;
  selected: boolean;
  refreshNonce: number;
  canMoveEarlier?: boolean;
  canMoveLater?: boolean;
  onSelect: () => void;
  onCrossFilter: (tableName: string, column: string, value: string, sourceVisualId: string) => void;
  onExpand: (data: VisualQueryResponse) => void;
  onDelete: () => void;
  onResize: (dw: number, dh: number) => void;
  onMoveEarlier?: () => void;
  onMoveLater?: () => void;
}

const KPI_TINT_STYLES: Record<
  KpiTint,
  { card: string; title: string; value: string; sub: string; badge: string; iconBg: string }
> = {
  none: {
    card: "bg-white border-[#E4E8E0]",
    title: "text-[#515D54]",
    value: "text-[#111813]",
    sub: "text-[#5E6961]",
    badge: "bg-[#E5F7D4] text-[#163300]",
    iconBg: "bg-[#F1F3EE] text-[#163300]",
  },
  mint: {
    card: "bg-[#E5F7D4] border-[#D0EEB5]",
    title: "text-[#2D5514]",
    value: "text-[#163300]",
    sub: "text-[#2D5514]",
    badge: "bg-white/85 text-[#163300]",
    iconBg: "bg-white text-[#163300]",
  },
  sky: {
    card: "bg-[#E0F0FF] border-[#C4E1FC]",
    title: "text-[#245582]",
    value: "text-[#0B3359]",
    sub: "text-[#245582]",
    badge: "bg-white/85 text-[#0B3359]",
    iconBg: "bg-white text-[#0B3359]",
  },
  butter: {
    card: "bg-[#FEF3BA] border-[#F3E28C]",
    title: "text-[#63510D]",
    value: "text-[#3C2F00]",
    sub: "text-[#63510D]",
    badge: "bg-white/85 text-[#3C2F00]",
    iconBg: "bg-white text-[#3C2F00]",
  },
  blush: {
    card: "bg-[#FCE8F3] border-[#F5CBE2]",
    title: "text-[#7A2D5A]",
    value: "text-[#4F1436]",
    sub: "text-[#7A2D5A]",
    badge: "bg-white/85 text-[#4F1436]",
    iconBg: "bg-white text-[#4F1436]",
  },
};

function pickKpiIcon(visual: VisualConfig) {
  const fmt = visual.numberFormat ?? visual.yFields[0]?.format;
  if (fmt === "currency") return Wallet;
  if (fmt === "percent") return Percent;
  if (fmt === "integer") return ShoppingBag;
  return TrendingUp;
}

export function VisualCard({
  visual,
  filters,
  measures,
  roleId,
  embedToken,
  editMode,
  selected,
  refreshNonce,
  canMoveEarlier,
  canMoveLater,
  onSelect,
  onCrossFilter,
  onExpand,
  onDelete,
  onResize,
  onMoveEarlier,
  onMoveLater,
}: VisualCardProps) {
  const [data, setData] = useState<VisualQueryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tableSort, setTableSort] = useState<{ col: string; dir: "asc" | "desc" } | null>(null);
  const chartRef = useRef<EChartCanvasHandle | null>(null);
  const reducedMotion = usePrefersReducedMotion();

  const filterKey = JSON.stringify(filters);
  const visualKey = JSON.stringify({
    tableName: visual.tableName,
    type: visual.type,
    xField: visual.xField,
    yFields: visual.yFields,
    legendField: visual.legendField,
    sizeField: visual.sizeField,
    sortBy: visual.sortBy,
    limit: visual.limit,
  });

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .runVisualQuery(visual, filters, { roleId, embedToken })
      .then((res) => {
        if (!cancelled) {
          setData(res);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [visualKey, filterKey, refreshNonce, roleId, embedToken]);

  const activeCategorySet = useMemo(() => {
    if (!visual.xField) return undefined;
    const match = filters.find(
      (f) => f.sourceVisualId === visual.id && f.column === visual.xField
    );
    if (!match || match.values.length === 0) return undefined;
    return new Set(match.values.map(String));
  }, [filters, visual.id, visual.xField]);

  const chartOption = useMemo(() => {
    if (!data || visual.type === "kpi" || visual.type === "table") return null;
    return buildEChartsOption(visual, data.rows, measures, activeCategorySet, { reducedMotion });
  }, [data, visual, measures, activeCategorySet, reducedMotion]);

  const csvPresentation = useMemo(() => {
    if (!data || data.rows.length === 0) return null;
    return buildVisualTablePresentation(visual, data, measures);
  }, [data, visual, measures]);

  const sortedTableRows = useMemo(() => {
    if (!data || visual.type !== "table") return [];
    const rows = [...data.rows];
    if (!tableSort) return rows;
    const { col, dir } = tableSort;
    const mult = dir === "asc" ? 1 : -1;
    return rows.sort((a, b) => {
      const av = a[col];
      const bv = b[col];
      if (typeof av === "number" && typeof bv === "number") return (av - bv) * mult;
      return String(av ?? "").localeCompare(String(bv ?? "")) * mult;
    });
  }, [data, visual.type, tableSort]);

  const primaryDataBar = useMemo(() => {
    if (visual.type !== "table" || !data) return null;
    return selectPrimaryDataBarColumn(data.columns, sortedTableRows);
  }, [visual.type, data, sortedTableRows]);

  // --- KPI CARD RENDER (Airy pastel tile) ---
  if (visual.type === "kpi") {
    const tint = KPI_TINT_STYLES[visual.kpiTint ?? "none"];
    const KpiIcon = pickKpiIcon(visual);
    const val = data?.rows[0]?.y_0;
    const fmt = visual.numberFormat ?? visual.yFields[0]?.format ?? "number";

    return (
      <div
        onClick={() => editMode && onSelect()}
        className={`group relative flex h-full flex-col justify-between overflow-hidden rounded-2xl border p-3 sm:p-4 transition-colors duration-150 ${tint.card} ${
          editMode ? "cursor-pointer" : ""
        } ${selected && editMode ? "ring-2 ring-[#163300] ring-offset-2 ring-offset-[#F6F7F5]" : ""}`}
      >
        <div className="flex min-w-0 items-start justify-between gap-1.5 sm:gap-2">
          {editMode ? (
            <button
              type="button"
              aria-label={`Select KPI visual ${visual.title}`}
              onClick={(e) => {
                e.stopPropagation();
                onSelect();
              }}
              className="flex min-w-0 flex-1 items-center gap-2 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-[#163300] focus-visible:rounded-lg sm:gap-2.5"
            >
              <span className={`flex h-7 w-7 sm:h-9 sm:w-9 shrink-0 items-center justify-center rounded-full ${tint.iconBg}`}>
                <KpiIcon className="h-3.5 w-3.5 sm:h-4 sm:w-4" strokeWidth={1.9} aria-hidden="true" />
              </span>
              <span className="min-w-0">
                <span className={`block truncate text-[12px] sm:text-[13px] font-semibold leading-tight ${tint.title}`}>
                  {visual.title}
                </span>
                {visual.subtitle && (
                  <span className={`mt-0.5 hidden truncate text-[11px] leading-tight sm:block ${tint.sub}`}>
                    {visual.subtitle}
                  </span>
                )}
              </span>
            </button>
          ) : (
            <div className="flex min-w-0 items-center gap-2 sm:gap-2.5">
              <span className={`flex h-7 w-7 sm:h-9 sm:w-9 shrink-0 items-center justify-center rounded-full ${tint.iconBg}`}>
                <KpiIcon className="h-3.5 w-3.5 sm:h-4 sm:w-4" strokeWidth={1.9} aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <h3 className={`truncate text-[12px] sm:text-[13px] font-semibold leading-tight ${tint.title}`}>
                  {visual.title}
                </h3>
                {visual.subtitle && (
                  <p className={`mt-0.5 hidden truncate text-[11px] leading-tight sm:block ${tint.sub}`}>
                    {visual.subtitle}
                  </p>
                )}
              </div>
            </div>
          )}

          {editMode && (
            <div className="touch-visible flex shrink-0 items-center gap-1 opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100">
              {onMoveEarlier && (
                <button
                  type="button"
                  disabled={!canMoveEarlier}
                  title="Move visual earlier"
                  aria-label={`Move ${visual.title} earlier`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onMoveEarlier();
                  }}
                  className="pressable tap-target flex h-7 w-7 items-center justify-center rounded-full bg-white/90 text-[#111813] hover:bg-white disabled:opacity-35"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
              )}
              {onMoveLater && (
                <button
                  type="button"
                  disabled={!canMoveLater}
                  title="Move visual later"
                  aria-label={`Move ${visual.title} later`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onMoveLater();
                  }}
                  className="pressable tap-target flex h-7 w-7 items-center justify-center rounded-full bg-white/90 text-[#111813] hover:bg-white disabled:opacity-35"
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              )}
              <button
                type="button"
                title="Configure visual"
                aria-label={`Configure ${visual.title}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelect();
                }}
                className="pressable tap-target flex h-7 w-7 items-center justify-center rounded-full bg-white/90 text-[#111813] hover:bg-white"
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                title="Delete visual"
                aria-label={`Delete ${visual.title}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onDelete();
                }}
                className="pressable tap-target flex h-7 w-7 items-center justify-center rounded-full bg-white/90 text-[#B42318] hover:bg-white"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>

        <div className="mt-2 flex min-w-0 flex-col items-start gap-1 sm:mt-2.5 sm:flex-row sm:flex-wrap sm:items-end sm:justify-between sm:gap-1.5">
          {loading ? (
            <div className="h-7 w-24 rounded-lg bg-black/10 skeleton-pulse" />
          ) : error ? (
            <span className="truncate text-xs font-medium text-[#B42318]">{error}</span>
          ) : (
            <div
              className={`fair-chart-reveal max-w-full truncate text-[21px] sm:text-[26px] xl:text-[28px] font-bold leading-none tracking-[-0.03em] tabular-nums ${tint.value}`}
            >
              {formatValue(val, fmt)}
            </div>
          )}
          {visual.kpiDeltaLabel && !loading && !error && (
            <span
              className={`inline-flex max-w-full items-center gap-1 truncate rounded-full px-1.5 py-0.5 text-[10px] sm:px-2 sm:text-[11px] font-semibold leading-tight ${tint.badge}`}
            >
              <Sparkles className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{visual.kpiDeltaLabel}</span>
            </span>
          )}
        </div>
      </div>
    );
  }

  // --- STANDARD CHART OR DATA TABLE CARD ---
  return (
    <div
      onClick={() => editMode && onSelect()}
      className={`fair-card-hover group relative flex h-full flex-col rounded-2xl border bg-white p-4 ${
        selected && editMode
          ? "border-[#163300] ring-2 ring-[#163300]/20"
          : "border-[#E4E8E0]"
      }`}
    >
      {/* Header */}
      <div className="mb-2 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="truncate text-[14px] font-semibold text-[#111813]">{visual.title}</h3>
            {data && data.appliedFilters.length > 0 && (
              <span className="rounded-full bg-[#E5F7D4] px-2 py-0.5 text-[10px] font-semibold text-[#163300]">
                Filtered
              </span>
            )}
          </div>
          {visual.subtitle && <p className="mt-0.5 truncate text-[12px] text-[#5E6961]">{visual.subtitle}</p>}
        </div>

        {/* Utility Actions */}
        <div className="touch-visible flex shrink-0 items-center gap-1 opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100">
          {editMode && (
            <>
              {onMoveEarlier && (
                <button
                  type="button"
                  disabled={!canMoveEarlier}
                  title="Move visual earlier"
                  aria-label={`Move ${visual.title} earlier`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onMoveEarlier();
                  }}
                  className="pressable tap-target flex h-7 w-7 items-center justify-center rounded-full bg-[#F1F3EE] text-[#111813] hover:bg-[#E4E8E0] disabled:opacity-35"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
              )}
              {onMoveLater && (
                <button
                  type="button"
                  disabled={!canMoveLater}
                  title="Move visual later"
                  aria-label={`Move ${visual.title} later`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onMoveLater();
                  }}
                  className="pressable tap-target flex h-7 w-7 items-center justify-center rounded-full bg-[#F1F3EE] text-[#111813] hover:bg-[#E4E8E0] disabled:opacity-35"
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              )}
              <button
                type="button"
                title="Adjust width"
                aria-label={`Adjust width of ${visual.title}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onResize(visual.w >= 12 ? -4 : 1, 0);
                }}
                className="pressable tap-target flex h-7 w-7 items-center justify-center rounded-full bg-[#F1F3EE] text-[#111813] hover:bg-[#E4E8E0]"
              >
                <MoveHorizontal className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                title="Adjust height"
                aria-label={`Adjust height of ${visual.title}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onResize(0, visual.h >= 6 ? -2 : 1);
                }}
                className="pressable tap-target flex h-7 w-7 items-center justify-center rounded-full bg-[#F1F3EE] text-[#111813] hover:bg-[#E4E8E0]"
              >
                <MoveVertical className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                title="Edit visual fields"
                aria-label={`Edit fields of ${visual.title}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelect();
                }}
                className="pressable tap-target flex h-7 w-7 items-center justify-center rounded-full bg-[#111813] text-white hover:bg-[#163300]"
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
              </button>
            </>
          )}

          {visual.type !== "table" && (
            <button
              type="button"
              title="Export chart as PNG"
              aria-label={`Export ${visual.title} as PNG`}
              onClick={(e) => {
                e.stopPropagation();
                chartRef.current?.exportPng(visual.title.toLowerCase().replace(/\s+/g, "_"));
              }}
              className="pressable tap-target flex h-7 w-7 items-center justify-center rounded-full bg-[#F1F3EE] text-[#515D54] hover:bg-[#E4E8E0] hover:text-[#111813]"
            >
              <ImageIcon className="h-3.5 w-3.5" />
            </button>
          )}

          {csvPresentation && (
            <button
              type="button"
              title="Export data as CSV"
              aria-label={`Export ${visual.title} as CSV`}
              onClick={(e) => {
                e.stopPropagation();
                downloadCsv(visual.title.toLowerCase().replace(/\s+/g, "_"), csvPresentation.csvRows);
              }}
              className="pressable tap-target flex h-7 w-7 items-center justify-center rounded-full bg-[#F1F3EE] text-[#515D54] hover:bg-[#E4E8E0] hover:text-[#111813]"
            >
              <Download className="h-3.5 w-3.5" />
            </button>
          )}

          {data && (
            <button
              type="button"
              title="Focus mode"
              aria-label={`Open ${visual.title} in Focus Mode`}
              onClick={(e) => {
                e.stopPropagation();
                onExpand(data);
              }}
              className="pressable tap-target flex h-7 w-7 items-center justify-center rounded-full bg-[#F1F3EE] text-[#515D54] hover:bg-[#E4E8E0] hover:text-[#111813]"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
          )}

          {editMode && (
            <button
              type="button"
              title="Delete visual"
              aria-label={`Delete ${visual.title}`}
              onClick={(e) => {
                e.stopPropagation();
                onDelete();
              }}
              className="pressable tap-target flex h-7 w-7 items-center justify-center rounded-full bg-[#FEECEB] text-[#B42318] hover:bg-[#FBD5D3]"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Body */}
      <div className="relative min-h-0 flex-1">
        {loading ? (
          <div className="flex h-full flex-col justify-end gap-2.5 rounded-xl bg-[#F6F7F5] p-4">
            <div className="flex h-full items-end gap-3">
              {[42, 68, 54, 88, 72, 95, 62].map((h, i) => (
                <div
                  key={i}
                  style={{ height: `${h}%` }}
                  className="flex-1 rounded-t-lg bg-[#E4E8E0] skeleton-pulse"
                />
              ))}
            </div>
          </div>
        ) : error ? (
          <div className="flex h-full flex-col items-center justify-center rounded-xl bg-[#FFF6F5] p-4 text-center">
            <p className="text-xs font-semibold text-[#B42318]">Unable to query {visual.tableName}</p>
            <p className="mt-1 max-w-xs text-[11px] text-[#7A271A]">{error}</p>
          </div>
        ) : visual.type === "table" ? (
          <div className="fair-chart-reveal h-full overflow-auto rounded-xl border border-[#ECEFE9]">
            <table className="w-full border-collapse text-left text-[12px]">
              <thead className="sticky top-0 z-10 bg-[#F6F7F5] text-[#515D54]">
                <tr>
                  {(data?.columns ?? []).map((col) => (
                    <th
                      key={col}
                      scope="col"
                      aria-sort={
                        tableSort?.col === col
                          ? tableSort.dir === "asc"
                            ? "ascending"
                            : "descending"
                          : "none"
                      }
                      className="select-none whitespace-nowrap border-b border-[#E4E8E0] px-3 py-2 font-semibold"
                    >
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setTableSort((prev) =>
                            prev?.col === col
                              ? { col, dir: prev.dir === "asc" ? "desc" : "asc" }
                              : { col, dir: "desc" }
                          );
                        }}
                        className="inline-flex items-center gap-1 hover:text-[#111813]"
                      >
                        {col.replace(/_/g, " ")}
                        {tableSort?.col === col &&
                          (tableSort.dir === "asc" ? (
                            <ArrowUp className="h-3 w-3" />
                          ) : (
                            <ArrowDown className="h-3 w-3" />
                          ))}
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F1F3EE] tabular-nums">
                {sortedTableRows.map((row, idx) => {
                  const triggerRowCrossFilter = () => {
                    const preferred = ["category", "product_name", "region", "channel", "queue", "plan"].find(
                      (k) => row[k] != null && row[k] !== ""
                    );
                    const fallback = (data?.columns ?? []).find((c) => typeof row[c] === "string");
                    const targetCol = preferred ?? fallback;
                    if (targetCol && row[targetCol] != null) {
                      onCrossFilter(visual.tableName, targetCol, String(row[targetCol]), visual.id);
                    }
                  };
                  return (
                    <tr
                      key={idx}
                      role="button"
                      tabIndex={0}
                      onClick={(e) => {
                        e.stopPropagation();
                        triggerRowCrossFilter();
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          e.stopPropagation();
                          triggerRowCrossFilter();
                        }
                      }}
                      className="cursor-pointer transition-colors hover:bg-[#F6F9F3]"
                    >
                      {(data?.columns ?? []).map((col) => {
                        const raw = row[col];
                        const isCurrency = /revenue|profit|spend|cost|price|cac|mrr|arr|sales|amount/i.test(col);
                        const isPct = /pct|margin|rate/i.test(col);
                        const isNum = typeof raw === "number";
                        const isDataBarCol = primaryDataBar !== null && col === primaryDataBar.column && isNum;
                        return (
                          <td key={col} className="whitespace-nowrap px-3 py-2 text-[#111813]">
                            {isDataBarCol ? (
                              <div className="flex items-center gap-2">
                                <div className="h-1.5 w-16 overflow-hidden rounded-full bg-[#ECEFE9]">
                                  <div
                                    className="h-full rounded-full bg-[#163300]"
                                    style={{
                                      width: `${Math.min(100, Math.max(0, (raw / primaryDataBar.max) * 100))}%`,
                                    }}
                                  />
                                </div>
                                <span className="font-semibold">
                                  {formatValue(raw, primaryDataBar.isCurrency ? "currency" : "number")}
                                </span>
                              </div>
                            ) : isCurrency && isNum ? (
                              formatValue(raw, "currency")
                            ) : isPct && isNum ? (
                              <span className="inline-flex rounded-full bg-[#E5F7D4] px-2 py-0.5 text-[11px] font-semibold text-[#163300]">
                                {formatValue(raw, "percent")}
                              </span>
                            ) : isNum ? (
                              formatValue(raw, "number")
                            ) : (
                              String(raw ?? "—")
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : chartOption && data && data.rows.length > 0 ? (
          <div className="fair-chart-reveal h-full w-full">
            <EChartCanvas
              ref={chartRef}
              option={chartOption}
              onItemClick={(val) => {
                if (!editMode && visual.xField && visual.type !== "kpi" && visual.type !== "gauge") {
                  onCrossFilter(visual.tableName, visual.xField, val, visual.id);
                }
              }}
            />
          </div>
        ) : (
          <div className="flex h-full items-center justify-center rounded-xl bg-[#F6F7F5] text-xs text-[#5E6961]">
            No matching rows for the current filter selection.
          </div>
        )}
      </div>
    </div>
  );
}
