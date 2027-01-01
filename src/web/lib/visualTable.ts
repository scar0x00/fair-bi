import type {
  Measure,
  NumberFormat,
  VisualConfig,
  VisualQueryResponse,
} from "@shared/types";
import { formatValue } from "./format";

export type VisualColumnKind = "dimension" | "measure";

export interface VisualTableColumn {
  /** Internal query result key (e.g. `x`, `series`, `y_0`, or a table column name). */
  key: string;
  /** Human-readable, unique column header for Focus Mode and CSV export. */
  label: string;
  /** Number format configured for the series / inferred for table columns. */
  format?: NumberFormat;
  kind: VisualColumnKind;
}

export interface VisualTablePresentation {
  columns: VisualTableColumn[];
  /** Human-readable unique headers in display order. */
  headers: string[];
  /** Raw query rows (internal keys and original numeric precision). */
  rows: Record<string, unknown>[];
  /** Focus Mode display rows keyed by internal column key with formatted strings. */
  formattedRows: Record<string, string>[];
  /** CSV-ready rows keyed by unique human-readable headers with raw values. */
  csvRows: Record<string, unknown>[];
  /** Formats a single Focus Mode cell according to its column's series format. */
  formatCell: (column: VisualTableColumn, value: unknown) => string;
}

type DraftColumn = VisualTableColumn;

/** Converts internal snake_case field names into readable title-cased labels. */
export function humanizeFieldLabel(field: string): string {
  const cleaned = field
    .trim()
    .replace(/^msr_/i, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "Value";
  return cleaned.replace(/\b\w/g, (character) => character.toUpperCase());
}

export function seriesDisplayLabel(
  visual: VisualConfig,
  idx: number,
  measures: readonly Measure[] = []
): string {
  const yf = visual.yFields[idx];
  if (!yf) {
    // The query engine falls back to COUNT(*) as y_0 when no value fields are configured.
    return visual.yFields.length === 0 && idx === 0 ? "Count" : `Series ${idx + 1}`;
  }
  const explicitLabel = yf.label?.trim();
  if (explicitLabel) return explicitLabel;
  if (yf.agg === "measure") {
    const measure = measures.find((item) => item.id === yf.field || item.name === yf.field);
    if (measure?.name?.trim()) return measure.name.trim();
  }
  if (!yf.field || yf.field === "*") {
    return yf.agg === "count" ? "Count" : "Value";
  }
  return humanizeFieldLabel(yf.field);
}

function seriesFormat(visual: VisualConfig, idx: number): NumberFormat {
  return visual.yFields[idx]?.format ?? visual.numberFormat ?? "number";
}

function inferTableColumnFormat(columnName: string): NumberFormat | undefined {
  if (/pct|percent|margin|rate/i.test(columnName)) return "percent";
  if (/revenue|profit|spend|cost|price|cac|mrr/i.test(columnName)) return "currency";
  return undefined;
}

function inferColumnKind(
  key: string,
  format: NumberFormat | undefined,
  rows: Record<string, unknown>[]
): VisualColumnKind {
  if (format) return "measure";
  if (key === "x" || key === "series") return "dimension";
  return rows.some((row) => row && typeof row[key] === "number") ? "measure" : "dimension";
}

function collectPresentKeys(
  columns: string[] | undefined,
  rows: Record<string, unknown>[]
): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  const add = (key: string) => {
    if (typeof key === "string" && key && !seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  };
  for (const key of columns ?? []) add(key);
  for (const row of rows) {
    if (row && typeof row === "object") {
      for (const key of Object.keys(row)) add(key);
    }
  }
  return keys;
}

function dedupeColumnLabels(drafts: DraftColumn[]): VisualTableColumn[] {
  const used = new Set<string>();
  return drafts.map(({ label, ...rest }) => {
    const base = label.trim() || rest.key || "Column";
    let resolved = base;
    let suffix = 2;
    while (used.has(resolved)) {
      resolved = `${base} (${suffix})`;
      suffix += 1;
    }
    used.add(resolved);
    return { ...rest, label: resolved };
  });
}

/** Formats a Focus Mode cell using the column's configured/inferred number format. */
export function formatVisualTableCell(column: VisualTableColumn, value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "number") {
    return Number.isFinite(value) ? formatValue(value, column.format ?? "number") : String(value);
  }
  if (typeof value === "boolean") return String(value);
  if (column.kind === "measure" && column.format && String(value).trim() !== "") {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return formatValue(numeric, column.format);
  }
  return String(value);
}

/**
 * Builds human-readable column metadata, Focus Mode formatted cells, and CSV
 * export rows for every visual type returned by the query engine.
 *
 * CSV exports intentionally keep raw values (no currency/percent formatting or
 * thousands separators) so spreadsheets can treat them as numbers, while Focus
 * Mode displays values formatted with each series's configured `format`.
 */
export function buildVisualTablePresentation(
  visual: VisualConfig,
  data: Pick<VisualQueryResponse, "columns" | "rows">,
  measures: readonly Measure[] = []
): VisualTablePresentation {
  const rows = Array.isArray(data.rows) ? data.rows : [];
  const presentKeys = collectPresentKeys(data.columns, rows);
  const presentSet = new Set(presentKeys);
  const isEmpty = rows.length === 0;
  const drafts: DraftColumn[] = [];

  if (visual.type === "table") {
    // Table visuals already return real DuckDB column names.
    for (const key of presentKeys) {
      const format = inferTableColumnFormat(key);
      drafts.push({
        key,
        label: key,
        format,
        kind: inferColumnKind(key, format, rows),
      });
    }
  } else if (visual.type === "scatter") {
    const handled = new Set<string>();

    if (presentSet.has("x") || (isEmpty && visual.xField)) {
      drafts.push({
        key: "x",
        label: visual.xField?.trim() || "X",
        kind: "dimension",
      });
      handled.add("x");
    }
    if (presentSet.has("y") || isEmpty || visual.yFields.length > 0) {
      drafts.push({
        key: "y",
        label: seriesDisplayLabel(visual, 0, measures),
        format: seriesFormat(visual, 0),
        kind: "measure",
      });
      handled.add("y");
    }
    if (presentSet.has("size") || (isEmpty && visual.sizeField)) {
      drafts.push({
        key: "size",
        label: visual.sizeField?.trim() || "Size",
        format: "number",
        kind: "measure",
      });
      handled.add("size");
    }
    if (presentSet.has("series") || (isEmpty && visual.legendField)) {
      drafts.push({
        key: "series",
        label: visual.legendField?.trim() || "Series",
        kind: "dimension",
      });
      handled.add("series");
    }

    for (const key of presentKeys) {
      if (handled.has(key)) continue;
      drafts.push({
        key,
        label: humanizeFieldLabel(key),
        kind: inferColumnKind(key, undefined, rows),
      });
    }
  } else {
    const isScalar = visual.type === "kpi" || visual.type === "gauge";
    const handled = new Set<string>();

    if (presentSet.has("x") || (!isScalar && isEmpty && visual.xField)) {
      drafts.push({
        key: "x",
        label: visual.xField?.trim() || "Category",
        kind: "dimension",
      });
      handled.add("x");
    }
    if (presentSet.has("series") || (!isScalar && isEmpty && visual.legendField)) {
      drafts.push({
        key: "series",
        label: visual.legendField?.trim() || "Series",
        kind: "dimension",
      });
      handled.add("series");
    }

    let maxYIndex = -1;
    for (const key of presentKeys) {
      const match = /^y_(\d+)$/.exec(key);
      if (match) maxYIndex = Math.max(maxYIndex, Number(match[1]));
    }
    const yCount = Math.max(maxYIndex + 1, visual.yFields.length, 1);
    for (let idx = 0; idx < yCount; idx += 1) {
      const key = `y_${idx}`;
      drafts.push({
        key,
        label: seriesDisplayLabel(visual, idx, measures),
        format: seriesFormat(visual, idx),
        kind: "measure",
      });
      handled.add(key);
    }

    for (const key of presentKeys) {
      if (handled.has(key)) continue;
      drafts.push({
        key,
        label: humanizeFieldLabel(key),
        kind: inferColumnKind(key, undefined, rows),
      });
    }
  }

  const columns = dedupeColumnLabels(drafts);

  const formattedRows = rows.map((row) => {
    const formatted: Record<string, string> = {};
    for (const column of columns) {
      formatted[column.key] = formatVisualTableCell(column, row?.[column.key]);
    }
    return formatted;
  });

  const csvRows = rows.map((row) => {
    const csvRow: Record<string, unknown> = {};
    for (const column of columns) {
      const value = row?.[column.key];
      csvRow[column.label] = value === null || value === undefined ? "" : value;
    }
    return csvRow;
  });

  return {
    columns,
    headers: columns.map((column) => column.label),
    rows,
    formattedRows,
    csvRows,
    formatCell: formatVisualTableCell,
  };
}
