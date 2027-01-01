import { describe, expect, test } from "bun:test";
import type { DatasetTable, VisualConfig } from "@shared/types";
import {
  applyDatasetChange,
  applyVisualTypeChange,
  isScalarVisualType,
  supportsLegendField,
} from "./visualInspectorState";

function makeVisual(overrides: Partial<VisualConfig> = {}): VisualConfig {
  return {
    id: "vis_1",
    pageId: "pg_1",
    title: "Revenue",
    type: "column",
    tableName: "sales_enriched",
    x: 0,
    y: 0,
    w: 6,
    h: 4,
    xField: "order_id",
    legendField: "region",
    yFields: [{ field: "msr_gross_margin_pct", agg: "measure", format: "percent" }],
    numberFormat: "percent",
    ...overrides,
  };
}

const sampleDatasets: DatasetTable[] = [
  {
    name: "sales_enriched",
    displayName: "Enriched Sales",
    sourceType: "query",
    rowCount: 100,
    updatedAt: "2027-01-01T00:00:00.000Z",
    columns: [
      { name: "order_id", type: "VARCHAR" },
      { name: "region", type: "VARCHAR" },
      { name: "revenue", type: "DOUBLE" },
    ],
  },
  {
    name: "raw_support_tickets",
    displayName: "Support Tickets",
    sourceType: "seed",
    rowCount: 50,
    updatedAt: "2027-01-01T00:00:00.000Z",
    columns: [
      { name: "queue", type: "VARCHAR" },
      { name: "first_response_mins", type: "INTEGER" },
    ],
  },
];

describe("VisualInspector state transitions (issue #15)", () => {
  test("clears xField and legendField when switching visualization type to kpi or gauge", () => {
    const columnVisual = makeVisual({ type: "column", xField: "order_id", legendField: "region" });

    const kpiVisual = applyVisualTypeChange(columnVisual, "kpi");
    expect(kpiVisual.type).toBe("kpi");
    expect(kpiVisual.xField).toBeUndefined();
    expect(kpiVisual.legendField).toBeUndefined();
    expect(kpiVisual.yFields).toEqual(columnVisual.yFields);

    const gaugeVisual = applyVisualTypeChange(columnVisual, "gauge");
    expect(gaugeVisual.type).toBe("gauge");
    expect(gaugeVisual.xField).toBeUndefined();
    expect(gaugeVisual.legendField).toBeUndefined();
    expect(gaugeVisual.yFields).toEqual(columnVisual.yFields);
  });

  test("preserves xField on grouped visual switches and clears legendField only when unsupported", () => {
    const stacked = makeVisual({ type: "stacked_bar", xField: "month", legendField: "plan" });

    const line = applyVisualTypeChange(stacked, "line");
    expect(line.type).toBe("line");
    expect(line.xField).toBe("month");
    expect(line.legendField).toBe("plan");

    const donut = applyVisualTypeChange(stacked, "donut");
    expect(donut.type).toBe("donut");
    expect(donut.xField).toBe("month");
    expect(donut.legendField).toBeUndefined();

    const table = applyVisualTypeChange(stacked, "table");
    expect(table.type).toBe("table");
    expect(table.xField).toBe("month");
    expect(table.legendField).toBeUndefined();
  });

  test("preserves legendField when switching to combo, which renders legend splits", () => {
    const column = makeVisual({ type: "column", xField: "month", legendField: "plan" });
    const combo = applyVisualTypeChange(column, "combo");
    expect(combo.type).toBe("combo");
    expect(combo.xField).toBe("month");
    expect(combo.legendField).toBe("plan");
  });

  test("keeps xField and legendField undefined when changing dataset on kpi or gauge visuals", () => {
    const kpiVisual = makeVisual({ type: "kpi", xField: undefined, legendField: undefined });
    const kpiSwitched = applyDatasetChange(kpiVisual, "raw_support_tickets", sampleDatasets);
    expect(kpiSwitched.tableName).toBe("raw_support_tickets");
    expect(kpiSwitched.xField).toBeUndefined();
    expect(kpiSwitched.legendField).toBeUndefined();
    expect(kpiSwitched.yFields).toEqual([{ field: "first_response_mins", agg: "sum", format: "percent" }]);

    const gaugeVisual = makeVisual({ type: "gauge", xField: undefined, legendField: undefined });
    const gaugeSwitched = applyDatasetChange(gaugeVisual, "raw_support_tickets", sampleDatasets);
    expect(gaugeSwitched.xField).toBeUndefined();
    expect(gaugeSwitched.legendField).toBeUndefined();

    // Non-scalar visual still selects a default xField when switching datasets
    const colVisual = makeVisual({ type: "column" });
    const colSwitched = applyDatasetChange(colVisual, "raw_support_tickets", sampleDatasets);
    expect(colSwitched.xField).toBe("queue");
    expect(colSwitched.legendField).toBeUndefined();
  });

  test("classifies scalar and legend-supporting visual types accurately", () => {
    expect(isScalarVisualType("kpi")).toBe(true);
    expect(isScalarVisualType("gauge")).toBe(true);
    expect(isScalarVisualType("column")).toBe(false);
    expect(isScalarVisualType("bar")).toBe(false);
    expect(isScalarVisualType("line")).toBe(false);

    expect(supportsLegendField("kpi")).toBe(false);
    expect(supportsLegendField("gauge")).toBe(false);
    expect(supportsLegendField("donut")).toBe(false);
    expect(supportsLegendField("stacked_bar")).toBe(true);
    expect(supportsLegendField("heatmap")).toBe(true);
  });
});
