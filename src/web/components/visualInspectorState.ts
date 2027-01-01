import type { DatasetTable, VisualConfig, VisualType } from "@shared/types";

const SCALAR_VISUAL_TYPES: ReadonlySet<VisualType> = new Set(["kpi", "gauge"]);
const LEGEND_VISUAL_TYPES: ReadonlySet<VisualType> = new Set([
  "line",
  "area",
  "column",
  "bar",
  "stacked_bar",
  "scatter",
  "heatmap",
]);

// Types whose chart builder consumes the `series` split produced by legendField.
// The inspector only exposes the legend control for LEGEND_VISUAL_TYPES, but
// `combo` is rendered with a legend split by echartsBuilder, so switching to it
// must not silently discard an existing legendField.
const LEGEND_PRESERVING_TYPES: ReadonlySet<VisualType> = new Set<VisualType>([...LEGEND_VISUAL_TYPES, "combo"]);

export function isScalarVisualType(type: VisualType): boolean {
  return SCALAR_VISUAL_TYPES.has(type);
}

export function supportsLegendField(type: VisualType): boolean {
  return LEGEND_VISUAL_TYPES.has(type);
}

export function applyVisualTypeChange(visual: VisualConfig, nextType: VisualType): VisualConfig {
  const next: VisualConfig = { ...visual, type: nextType };
  if (isScalarVisualType(nextType)) {
    next.xField = undefined;
    next.legendField = undefined;
  } else if (!LEGEND_PRESERVING_TYPES.has(nextType)) {
    next.legendField = undefined;
  }
  return next;
}

export function applyDatasetChange(
  visual: VisualConfig,
  nextTable: string,
  datasets: readonly DatasetTable[]
): VisualConfig {
  const nextDs = datasets.find((d) => d.name === nextTable);
  const firstStr = nextDs?.columns.find((c) => /VARCHAR|DATE/i.test(c.type))?.name ?? nextDs?.columns[0]?.name;
  const firstNum = nextDs?.columns.find((c) => /DOUBLE|INT|BIGINT|DECIMAL/i.test(c.type))?.name ?? nextDs?.columns[0]?.name;

  return {
    ...visual,
    tableName: nextTable,
    xField: isScalarVisualType(visual.type) ? undefined : firstStr,
    yFields: firstNum ? [{ field: firstNum, agg: "sum", format: visual.numberFormat }] : [],
    legendField: undefined,
  };
}
