import { describe, expect, test } from "bun:test";
import type { Measure, VisualConfig } from "@shared/types";
import { csvCell, csvStringify } from "@shared/csv";
import {
  buildVisualTablePresentation,
  formatVisualTableCell,
  humanizeFieldLabel,
  seriesDisplayLabel,
} from "./visualTable";

function makeVisual(overrides: Partial<VisualConfig> = {}): VisualConfig {
  return {
    id: "vis_1",
    pageId: "pg_1",
    title: "Monthly Revenue Trajectory",
    type: "line",
    tableName: "sales_enriched",
    x: 0,
    y: 0,
    w: 8,
    h: 4,
    xField: "month",
    yFields: [
      { field: "revenue", agg: "sum", label: "Revenue", format: "currency" },
      { field: "profit", agg: "sum", label: "Gross Profit", format: "currency" },
    ],
    numberFormat: "currency",
    ...overrides,
  };
}

const grossMarginMeasure: Measure = {
  id: "msr_gross_margin_pct",
  name: "Gross Margin %",
  tableName: "sales_enriched",
  kind: "ts",
  expression: "profit / revenue",
  format: "percent",
  description: "",
  createdAt: "2027-01-01T00:00:00.000Z",
};

describe("buildVisualTablePresentation (issue #23)", () => {
  test("maps standard x/y_0/y_1 chart to xField and series labels with per-series formats", () => {
    const presentation = buildVisualTablePresentation(makeVisual(), {
      columns: ["x", "y_0", "y_1"],
      rows: [{ x: "2026-01", y_0: 38028.7, y_1: 12345.67 }],
    });

    expect(presentation.columns).toEqual([
      { key: "x", label: "month", kind: "dimension" },
      { key: "y_0", label: "Revenue", format: "currency", kind: "measure" },
      { key: "y_1", label: "Gross Profit", format: "currency", kind: "measure" },
    ]);
    expect(presentation.headers).toEqual(["month", "Revenue", "Gross Profit"]);

    expect(presentation.formatCell(presentation.columns[0], "2026-01")).toBe("2026-01");
    expect(presentation.formatCell(presentation.columns[1], 38028.7)).toBe("$38,029");
    expect(presentation.formatCell(presentation.columns[2], 12345.67)).toBe("$12,346");
    expect(presentation.formattedRows).toEqual([
      { x: "2026-01", y_0: "$38,029", y_1: "$12,346" },
    ]);

    // CSV keeps raw numeric values (no currency symbols or thousands separators).
    expect(presentation.csvRows).toEqual([
      { month: "2026-01", Revenue: 38028.7, "Gross Profit": 12345.67 },
    ]);
    const csv = csvStringify(presentation.csvRows);
    expect(csv.split("\r\n")).toEqual([
      "month,Revenue,Gross Profit",
      "2026-01,38028.7,12345.67",
    ]);
  });

  test("respects each series format: number, percent, integer, compact", () => {
    const visual = makeVisual({
      yFields: [
        { field: "revenue", agg: "sum", label: "Revenue", format: "currency" },
        { field: "margin", agg: "avg", label: "Margin", format: "percent" },
        { field: "orders", agg: "count", label: "Orders", format: "integer" },
        { field: "sessions", agg: "sum", label: "Sessions", format: "compact" },
        { field: "rating", agg: "avg", label: "Rating", format: "number" },
      ],
    });
    const presentation = buildVisualTablePresentation(visual, {
      columns: ["x", "y_0", "y_1", "y_2", "y_3", "y_4"],
      rows: [
        {
          x: "2026-01",
          y_0: 1234.5,
          y_1: 0.456,
          y_2: 1234,
          y_3: 12500,
          y_4: 4.567,
        },
      ],
    });

    expect(presentation.formattedRows[0]).toEqual({
      x: "2026-01",
      y_0: "$1,234.50",
      y_1: "0.5%",
      y_2: "1,234",
      y_3: "12.5K",
      y_4: "4.57",
    });
    expect(presentation.csvRows[0]).toEqual({
      month: "2026-01",
      Revenue: 1234.5,
      Margin: 0.456,
      Orders: 1234,
      Sessions: 12500,
      Rating: 4.567,
    });
  });

  test("falls back cleanly when y.label is missing, including measures and default count", () => {
    const visual = makeVisual({
      xField: "order_date",
      yFields: [
        { field: "gross_profit", agg: "sum", format: "currency" },
        { field: "msr_gross_margin_pct", agg: "measure", format: "percent" },
      ],
      numberFormat: "number",
    });

    const withMeasures = buildVisualTablePresentation(
      visual,
      {
        columns: ["x", "y_0", "y_1"],
        rows: [{ x: "2026-01-01", y_0: 500, y_1: 0.25 }],
      },
      [grossMarginMeasure]
    );
    expect(withMeasures.headers).toEqual(["order_date", "Gross Profit", "Gross Margin %"]);
    expect(withMeasures.columns[1].format).toBe("currency");
    expect(withMeasures.columns[2].format).toBe("percent");

    const withoutMeasures = buildVisualTablePresentation(visual, {
      columns: ["x", "y_0", "y_1"],
      rows: [{ x: "2026-01-01", y_0: 500, y_1: 0.25 }],
    });
    expect(withoutMeasures.headers).toEqual(["order_date", "Gross Profit", "Gross Margin Pct"]);

    const counted = buildVisualTablePresentation(makeVisual({ yFields: [] }), {
      columns: ["x", "y_0"],
      rows: [{ x: "2026-01", y_0: 4 }],
    });
    expect(counted.headers).toEqual(["month", "Count"]);

    expect(humanizeFieldLabel("msr_gross_margin_pct")).toBe("Gross Margin Pct");
    expect(seriesDisplayLabel(makeVisual(), 3)).toBe("Series 4");
  });

  test("disambiguates duplicate series labels without dropping columns", () => {
    const visual = makeVisual({
      yFields: [
        { field: "revenue", agg: "sum", label: "Revenue", format: "currency" },
        { field: "profit", agg: "sum", label: "Revenue", format: "currency" },
        { field: "orders", agg: "count", label: "Revenue", format: "integer" },
      ],
    });
    const presentation = buildVisualTablePresentation(visual, {
      columns: ["x", "y_0", "y_1", "y_2"],
      rows: [{ x: "2026-01", y_0: 100, y_1: 20, y_2: 3 }],
    });

    expect(presentation.headers).toEqual(["month", "Revenue", "Revenue (2)", "Revenue (3)"]);
    expect(presentation.csvRows).toEqual([
      { month: "2026-01", Revenue: 100, "Revenue (2)": 20, "Revenue (3)": 3 },
    ]);
    expect(csvStringify(presentation.csvRows).split("\r\n")[0]).toBe(
      "month,Revenue,Revenue (2),Revenue (3)"
    );

    const colliding = buildVisualTablePresentation(
      makeVisual({
        yFields: [
          { field: "revenue", agg: "sum", label: "Revenue", format: "currency" },
          { field: "profit", agg: "sum", label: "revenue", format: "currency" },
          { field: "orders", agg: "count", label: "Revenue (2)", format: "integer" },
        ],
      }),
      {
        columns: ["x", "y_0", "y_1", "y_2"],
        rows: [{ x: "2026-01", y_0: 100, y_1: 20, y_2: 3 }],
      }
    );
    expect(colliding.headers).toEqual(["month", "Revenue", "revenue (3)", "Revenue (2)"]);
  });

  test("uses legendField header for legend-split (series column) results", () => {
    const visual = makeVisual({
      type: "stacked_bar",
      legendField: "plan",
      yFields: [{ field: "mrr", agg: "sum", label: "MRR", format: "currency" }],
      numberFormat: "currency",
    });
    const presentation = buildVisualTablePresentation(visual, {
      columns: ["x", "series", "y_0"],
      rows: [
        { x: "2026-01", series: "Growth", y_0: 5000 },
        { x: "2026-01", series: "Starter", y_0: 1234.5 },
      ],
    });

    expect(presentation.columns).toEqual([
      { key: "x", label: "month", kind: "dimension" },
      { key: "series", label: "plan", kind: "dimension" },
      { key: "y_0", label: "MRR", format: "currency", kind: "measure" },
    ]);
    expect(presentation.formattedRows).toEqual([
      { x: "2026-01", series: "Growth", y_0: "$5,000.00" },
      { x: "2026-01", series: "Starter", y_0: "$1,234.50" },
    ]);
    expect(presentation.csvRows).toEqual([
      { month: "2026-01", plan: "Growth", MRR: 5000 },
      { month: "2026-01", plan: "Starter", MRR: 1234.5 },
    ]);
  });

  test("preserves real table visual column names and formats numeric cells", () => {
    const visual = makeVisual({
      type: "table",
      xField: "revenue",
      yFields: [{ field: "revenue", agg: "sum", format: "currency" }],
    });
    const presentation = buildVisualTablePresentation(visual, {
      columns: ["product_name", "revenue", "margin_pct", "units"],
      rows: [
        { product_name: "Aurora Lamp", revenue: 1234.5, margin_pct: 42.3, units: 7 },
      ],
    });

    expect(presentation.headers).toEqual(["product_name", "revenue", "margin_pct", "units"]);
    expect(presentation.columns).toEqual([
      { key: "product_name", label: "product_name", kind: "dimension" },
      { key: "revenue", label: "revenue", format: "currency", kind: "measure" },
      { key: "margin_pct", label: "margin_pct", format: "percent", kind: "measure" },
      { key: "units", label: "units", kind: "measure" },
    ]);
    expect(presentation.formattedRows[0]).toEqual({
      product_name: "Aurora Lamp",
      revenue: "$1,234.50",
      margin_pct: "42.3%",
      units: "7",
    });
    expect(presentation.csvRows[0]).toEqual({
      product_name: "Aurora Lamp",
      revenue: 1234.5,
      margin_pct: 42.3,
      units: 7,
    });

    const stringCodeTable = buildVisualTablePresentation(visual, {
      columns: ["revenue_tier", "discount_rate_code"],
      rows: [{ revenue_tier: "2026", discount_rate_code: "1" }],
    });
    expect(stringCodeTable.columns).toEqual([
      { key: "revenue_tier", label: "revenue_tier", format: undefined, kind: "dimension" },
      { key: "discount_rate_code", label: "discount_rate_code", format: undefined, kind: "dimension" },
    ]);
    expect(stringCodeTable.formattedRows[0]).toEqual({
      revenue_tier: "2026",
      discount_rate_code: "1",
    });
  });

  test("maps scatter x/y/size/series columns to configured field names", () => {
    const visual = makeVisual({
      type: "scatter",
      xField: "ad_spend",
      yFields: [{ field: "revenue", agg: "sum", label: "Revenue", format: "currency" }],
      sizeField: "clicks",
      legendField: "region",
    });
    const presentation = buildVisualTablePresentation(visual, {
      columns: ["x", "y", "size", "series"],
      rows: [{ x: 120.5, y: 5000, size: 42, series: "EMEA" }],
    });

    expect(presentation.columns).toEqual([
      { key: "x", label: "ad_spend", kind: "dimension" },
      { key: "y", label: "Revenue", format: "currency", kind: "measure" },
      { key: "size", label: "clicks", format: "number", kind: "measure" },
      { key: "series", label: "region", kind: "dimension" },
    ]);
    expect(presentation.formattedRows[0]).toEqual({
      x: "120.5",
      y: "$5,000.00",
      size: "42",
      series: "EMEA",
    });
    expect(presentation.csvRows[0]).toEqual({
      ad_spend: 120.5,
      Revenue: 5000,
      clicks: 42,
      region: "EMEA",
    });

    // When scatter lacks xField or yFields, visualQueryEngine falls back to standard y_0 aggregation.
    const fallbackNoX = buildVisualTablePresentation(
      makeVisual({
        type: "scatter",
        xField: undefined,
        yFields: [{ field: "revenue", agg: "sum", label: "Revenue", format: "currency" }],
      }),
      { columns: ["y_0"], rows: [{ y_0: 4200 }] }
    );
    expect(fallbackNoX.headers).toEqual(["Revenue"]);
    expect(fallbackNoX.formattedRows).toEqual([{ y_0: "$4,200.00" }]);
    expect(fallbackNoX.csvRows).toEqual([{ Revenue: 4200 }]);

    const fallbackNoY = buildVisualTablePresentation(
      makeVisual({
        type: "scatter",
        xField: "region",
        yFields: [],
      }),
      { columns: ["x", "y_0"], rows: [{ x: "EMEA", y_0: 12 }] }
    );
    expect(fallbackNoY.headers).toEqual(["region", "Count"]);
    expect(fallbackNoY.csvRows).toEqual([{ region: "EMEA", Count: 12 }]);
  });

  test("handles kpi and gauge scalar visuals", () => {
    const kpi = buildVisualTablePresentation(
      makeVisual({
        type: "kpi",
        xField: undefined,
        yFields: [{ field: "revenue", agg: "sum", label: "Revenue", format: "currency" }],
      }),
      { columns: ["y_0"], rows: [{ y_0: 38028.7 }] }
    );
    expect(kpi.columns).toEqual([
      { key: "y_0", label: "Revenue", format: "currency", kind: "measure" },
    ]);
    expect(kpi.formattedRows).toEqual([{ y_0: "$38,029" }]);
    expect(kpi.csvRows).toEqual([{ Revenue: 38028.7 }]);

    const gauge = buildVisualTablePresentation(
      makeVisual({
        type: "gauge",
        xField: undefined,
        yFields: [
          { field: "msr_target_attainment", agg: "measure", label: "Attainment", format: "percent" },
        ],
      }),
      { columns: ["y_0"], rows: [{ y_0: 87.6 }] }
    );
    expect(gauge.columns).toEqual([
      { key: "y_0", label: "Attainment", format: "percent", kind: "measure" },
    ]);
    expect(gauge.formattedRows).toEqual([{ y_0: "87.6%" }]);
    expect(gauge.csvRows).toEqual([{ Attainment: 87.6 }]);
  });

  test("handles empty rows, missing columns, and null/undefined values gracefully", () => {
    const visual = makeVisual();
    const empty = buildVisualTablePresentation(visual, { columns: [], rows: [] });

    expect(empty.headers).toEqual(["month", "Revenue", "Gross Profit"]);
    expect(empty.csvRows).toEqual([]);
    expect(empty.formattedRows).toEqual([]);
    expect(formatVisualTableCell(empty.columns[1], null)).toBe("—");
    expect(formatVisualTableCell(empty.columns[1], undefined)).toBe("—");
    expect(formatVisualTableCell(empty.columns[1], "")).toBe("—");
    expect(formatVisualTableCell(empty.columns[1], Number.NaN)).toBe("NaN");

    const nulls = buildVisualTablePresentation(visual, {
      columns: ["x", "y_0", "y_1"],
      rows: [{ x: null, y_0: null, y_1: 1234 }],
    });
    expect(nulls.formattedRows[0]).toEqual({ x: "—", y_0: "—", y_1: "$1,234.00" });
    expect(nulls.csvRows[0]).toEqual({ month: "", Revenue: "", "Gross Profit": 1234 });

    const emptyTable = buildVisualTablePresentation(
      makeVisual({ type: "table" }),
      { columns: [], rows: [] }
    );
    expect(emptyTable.columns).toEqual([]);
    expect(emptyTable.csvRows).toEqual([]);
  });

  test("preserves CSV formula-injection neutralization in headers and cells", () => {
    const visual = makeVisual({
      yFields: [
        { field: "revenue", agg: "sum", label: "=Revenue", format: "currency" },
        { field: "profit", agg: "sum", label: "Gross, Profit", format: "currency" },
      ],
    });
    const presentation = buildVisualTablePresentation(visual, {
      columns: ["x", "y_0", "y_1"],
      rows: [{ x: "+cmd|' /C calc'!A0", y_0: "=SUM(A1:A2)", y_1: "@import" }],
    });

    const csv = csvStringify(presentation.csvRows);
    expect(csv.split("\r\n")).toEqual([
      "month,'=Revenue,\"Gross, Profit\"",
      "'+cmd|' /C calc'!A0,'=SUM(A1:A2),'@import",
    ]);

    expect(csvCell("=1+1")).toBe("'=1+1");
    expect(csvCell("-5")).toBe("'-5");
    expect(csvCell("+SUM(A1)")).toBe("'+SUM(A1)");
    expect(csvCell("@cmd")).toBe("'@cmd");
    expect(csvCell(" =SUM(A1)")).toBe("' =SUM(A1)");
    expect(csvCell("  +cmd|' /C calc'!A0")).toBe("'  +cmd|' /C calc'!A0");
    expect(csvCell("\t=1+1")).toBe("'\t=1+1");
    expect(csvCell("\n=1+1")).toBe('"\'\n=1+1"');
    expect(csvCell("\r=1+1")).toBe('"\'\r=1+1"');
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell('say "hi", ok')).toBe('"say ""hi"", ok"');
  });

  test("falls back to measure format when series and visual formats are omitted", () => {
    const visual = makeVisual({
      numberFormat: undefined,
      yFields: [{ field: "msr_gross_margin_pct", agg: "measure" }],
    });
    const presentation = buildVisualTablePresentation(
      visual,
      { columns: ["x", "y_0"], rows: [{ x: "2026-01", y_0: 42.3 }] },
      [grossMarginMeasure]
    );
    expect(presentation.columns[1]).toEqual({
      key: "y_0",
      label: "Gross Margin %",
      format: "percent",
      kind: "measure",
    });
    expect(presentation.formattedRows[0].y_0).toBe("42.3%");
  });

  test("retains unexpected extra columns instead of dropping data", () => {
    const presentation = buildVisualTablePresentation(makeVisual(), {
      columns: ["x", "y_0", "custom_metric"],
      rows: [{ x: "2026-01", y_0: 100, custom_metric: 7 }],
    });

    expect(presentation.headers).toEqual(["month", "Revenue", "Gross Profit", "Custom Metric"]);
    expect(presentation.csvRows[0]).toEqual({
      month: "2026-01",
      Revenue: 100,
      "Gross Profit": "",
      "Custom Metric": 7,
    });
  });
});
