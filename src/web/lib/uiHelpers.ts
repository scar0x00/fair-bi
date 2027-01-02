import type { EChartsOption } from "echarts";
import type { Report, ReportPage, VisualConfig } from "@shared/types";

export interface JsonObjectValidationSuccess {
  valid: true;
  parsed: Record<string, unknown>;
}

export interface JsonObjectValidationFailure {
  valid: false;
  error: string;
}

export type JsonObjectValidationResult = JsonObjectValidationSuccess | JsonObjectValidationFailure;

/**
 * Validates a JSON string that must parse to a plain JSON object (or empty string -> {}).
 */
export function validateJsonObjectInput(raw: string): JsonObjectValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: true, parsed: {} };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {
        valid: false,
        error: 'Must be a JSON object (e.g. {"region": "Europe"}).',
      };
    }
    return { valid: true, parsed: parsed as Record<string, unknown> };
  } catch (err) {
    const detail = err instanceof Error ? err.message : "Syntax error";
    return { valid: false, error: `Invalid JSON: ${detail}` };
  }
}

const CURRENCY_COL_RE = /(?:^|_)(?:revenue|arr|mrr|sales|profit|amount|total|spend|cost|price|value|budget|gmv|ltv|cac)(?:$|_)/i;
const EXCLUDED_BAR_COL_RE = /(?:^|_)(?:id|year|month|day|pct|percent|margin|rate|ratio|rank|index|code|zip|port)(?:$|_)/i;

/**
 * Picks the primary numeric/currency column for inline table data bars and computes its max positive value.
 */
export function selectPrimaryDataBarColumn(
  columns: readonly string[],
  rows: readonly Record<string, unknown>[]
): { column: string; max: number; isCurrency: boolean } | null {
  if (columns.length === 0 || rows.length === 0) return null;

  const numericCols: { column: string; max: number; isCurrency: boolean }[] = [];
  for (const col of columns) {
    if (EXCLUDED_BAR_COL_RE.test(col)) continue;
    let maxVal = 0;
    let hasNumeric = false;
    for (const row of rows) {
      const v = row[col];
      if (typeof v === "number" && Number.isFinite(v)) {
        hasNumeric = true;
        if (v > maxVal) maxVal = v;
      }
    }
    if (hasNumeric && maxVal > 0) {
      numericCols.push({ column: col, max: maxVal, isCurrency: CURRENCY_COL_RE.test(col) });
    }
  }

  if (numericCols.length === 0) return null;
  const currencyMatch = numericCols.find((c) => c.isCurrency);
  return currencyMatch ?? numericCols[0];
}

/**
 * Computes a structural signature of an EChartsOption so same-structure updates
 * (e.g. cross-filter data/opacity updates) can merge smoothly (`notMerge: false`),
 * while structural changes (visual type, series count/types, dual axes, visualMap, graphic)
 * force a clean replace (`notMerge: true`) so stale series never linger.
 */
export function getEChartsStructureSignature(option: EChartsOption): string {
  const seriesList = Array.isArray(option.series)
    ? option.series
    : option.series
      ? [option.series]
      : [];
  const seriesSig = seriesList
    .map((s) => {
      const item = s as Record<string, unknown>;
      const hasArea = item.areaStyle ? 1 : 0;
      return `${String(item.type ?? "")}:${String(item.yAxisIndex ?? 0)}:${String(item.stack ?? "")}:${hasArea}:${String(item.name ?? "")}`;
    })
    .join("|");

  const xAxisSig = Array.isArray(option.xAxis)
    ? `x[${option.xAxis.map((a) => String((a as Record<string, unknown>).type ?? "")).join(",")}]`
    : option.xAxis
      ? `x:${String((option.xAxis as Record<string, unknown>).type ?? "")}`
      : "x:none";

  const yAxisSig = Array.isArray(option.yAxis)
    ? `y[${option.yAxis.map((a) => String((a as Record<string, unknown>).type ?? "")).join(",")}]`
    : option.yAxis
      ? `y:${String((option.yAxis as Record<string, unknown>).type ?? "")}`
      : "y:none";

  const hasGraphic = option.graphic ? "g:1" : "g:0";
  const hasVisualMap = option.visualMap ? "vm:1" : "vm:0";
  const hasLegend = option.legend ? "leg:1" : "leg:0";

  return `${seriesList.length}#${seriesSig}#${xAxisSig}#${yAxisSig}#${hasGraphic}#${hasVisualMap}#${hasLegend}`;
}

export function shouldUseNotMerge(prevSignature: string | null, nextSignature: string): boolean {
  return prevSignature === null || prevSignature !== nextSignature;
}

/**
 * Safely re-inserts a deleted visual onto the active report only if it still matches
 * the report (and page) from which the visual was removed. Idempotent if already present.
 */
export function restoreDeletedVisual(
  currentReport: Report | null,
  targetReportId: string,
  targetPageId: string,
  visual: VisualConfig,
  originalIndex: number
): Report | null {
  if (!currentReport || currentReport.id !== targetReportId) return null;
  const page = currentReport.pages.find((p) => p.id === targetPageId);
  if (!page) return null;
  if (page.visuals.some((v) => v.id === visual.id)) return currentReport;
  const insertAt = Math.min(page.visuals.length, Math.max(0, originalIndex));
  const nextVisuals = [...page.visuals];
  nextVisuals.splice(insertAt, 0, visual);
  return {
    ...currentReport,
    pages: currentReport.pages.map((p) => (p.id === targetPageId ? { ...p, visuals: nextVisuals } : p)),
  };
}

/**
 * Safely re-inserts a deleted page onto the active report only if it still matches
 * the report from which the page was removed. Idempotent if already present.
 */
export function restoreDeletedPage(
  currentReport: Report | null,
  targetReportId: string,
  page: ReportPage,
  originalIndex: number
): Report | null {
  if (!currentReport || currentReport.id !== targetReportId) return null;
  if (currentReport.pages.some((p) => p.id === page.id)) return currentReport;
  const insertAt = Math.min(currentReport.pages.length, Math.max(0, originalIndex));
  const nextPages = [...currentReport.pages];
  nextPages.splice(insertAt, 0, page);
  return { ...currentReport, pages: nextPages };
}
