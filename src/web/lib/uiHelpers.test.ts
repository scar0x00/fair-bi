import { describe, expect, test } from "bun:test";
import type { Report, VisualConfig } from "@shared/types";
import { buildEChartsOption } from "./echartsBuilder";
import {
  getEChartsStructureSignature,
  restoreDeletedPage,
  restoreDeletedVisual,
  selectPrimaryDataBarColumn,
  shouldUseNotMerge,
  validateJsonObjectInput,
} from "./uiHelpers";

describe("ECharts structural merge decision (issue #2 F9)", () => {
  const baseVisual: VisualConfig = {
    id: "vis_sales",
    pageId: "pg_1",
    title: "Revenue by Region",
    type: "column",
    tableName: "sales",
    x: 0,
    y: 0,
    w: 6,
    h: 4,
    xField: "region",
    yFields: [{ field: "revenue", agg: "sum", format: "currency" }],
    palette: "forest",
    numberFormat: "currency",
  };

  test("returns notMerge: false when only data or cross-filter dimming changes", () => {
    const opt1 = buildEChartsOption(
      baseVisual,
      [
        { x: "NA", y_0: 100 },
        { x: "EU", y_0: 80 },
      ],
      []
    );
    const opt2 = buildEChartsOption(
      baseVisual,
      [
        { x: "NA", y_0: 100 },
        { x: "EU", y_0: 80 },
      ],
      [],
      new Set(["NA"])
    );
    const sig1 = getEChartsStructureSignature(opt1);
    const sig2 = getEChartsStructureSignature(opt2);
    expect(shouldUseNotMerge(null, sig1)).toBe(true);
    expect(shouldUseNotMerge(sig1, sig2)).toBe(false);
  });

  test("returns notMerge: true when chart type or series structure changes", () => {
    const colOpt = buildEChartsOption(baseVisual, [{ x: "NA", y_0: 100 }], []);
    const pieOpt = buildEChartsOption({ ...baseVisual, type: "donut" }, [{ x: "NA", y_0: 100 }], []);
    const comboOpt = buildEChartsOption(
      {
        ...baseVisual,
        type: "combo",
        yFields: [
          { field: "revenue", agg: "sum", format: "currency" },
          { field: "margin", agg: "avg", format: "percent" },
        ],
      },
      [{ x: "NA", y_0: 100, y_1: 42 }],
      []
    );
    const colSig = getEChartsStructureSignature(colOpt);
    expect(shouldUseNotMerge(colSig, getEChartsStructureSignature(pieOpt))).toBe(true);
    expect(shouldUseNotMerge(colSig, getEChartsStructureSignature(comboOpt))).toBe(true);

    // area <-> line shares series.type === "line", but areaStyle must force notMerge: true
    const lineOpt = buildEChartsOption({ ...baseVisual, type: "line" }, [{ x: "NA", y_0: 100 }], []);
    const areaOpt = buildEChartsOption({ ...baseVisual, type: "area" }, [{ x: "NA", y_0: 100 }], []);
    expect(
      shouldUseNotMerge(getEChartsStructureSignature(areaOpt), getEChartsStructureSignature(lineOpt))
    ).toBe(true);

    // heatmap <-> treemap and legend-split series count shrinkage (4 -> 2)
    const heatOpt = buildEChartsOption(
      { ...baseVisual, type: "heatmap", legendField: "seg" },
      [{ x: "NA", series: "S1", y_0: 10 }],
      []
    );
    const treeOpt = buildEChartsOption({ ...baseVisual, type: "treemap" }, [{ x: "NA", y_0: 10 }], []);
    expect(
      shouldUseNotMerge(getEChartsStructureSignature(heatOpt), getEChartsStructureSignature(treeOpt))
    ).toBe(true);

    const fourSeries = buildEChartsOption(
      { ...baseVisual, type: "column", legendField: "seg" },
      [
        { x: "NA", series: "A", y_0: 1 },
        { x: "NA", series: "B", y_0: 2 },
        { x: "NA", series: "C", y_0: 3 },
        { x: "NA", series: "D", y_0: 4 },
      ],
      []
    );
    const twoSeries = buildEChartsOption(
      { ...baseVisual, type: "column", legendField: "seg" },
      [
        { x: "NA", series: "A", y_0: 1 },
        { x: "NA", series: "B", y_0: 2 },
      ],
      []
    );
    expect(
      shouldUseNotMerge(getEChartsStructureSignature(fourSeries), getEChartsStructureSignature(twoSeries))
    ).toBe(true);
  });
});

describe("restoreDeletedVisual & restoreDeletedPage (undo toast safety)", () => {
  const vis1: VisualConfig = {
    id: "v1",
    pageId: "p1",
    title: "Revenue",
    type: "kpi",
    tableName: "sales",
    x: 0,
    y: 0,
    w: 3,
    h: 2,
    yFields: [{ field: "revenue", agg: "sum" }],
  };
  const vis2: VisualConfig = { ...vis1, id: "v2", title: "Margin" };
  const makeReport = (id: string, pages: Report["pages"]): Report => ({
    id,
    name: `Report ${id}`,
    description: "",
    pages,
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
  });

  test("refuses to restore when active report switched or is null", () => {
    const reportB = makeReport("rpt_b", [{ id: "p1", reportId: "rpt_b", name: "B", orderIndex: 0, slicers: [], visuals: [] }]);
    expect(restoreDeletedVisual(null, "rpt_a", "p1", vis1, 0)).toBeNull();
    expect(restoreDeletedVisual(reportB, "rpt_a", "p1", vis1, 0)).toBeNull();
    expect(restoreDeletedPage(null, "rpt_a", { id: "p2", reportId: "rpt_a", name: "P2", orderIndex: 1, slicers: [], visuals: [] }, 1)).toBeNull();
    expect(restoreDeletedPage(reportB, "rpt_a", { id: "p2", reportId: "rpt_a", name: "P2", orderIndex: 1, slicers: [], visuals: [] }, 1)).toBeNull();
  });

  test("restores visual at original index without clobbering concurrent edits and is idempotent", () => {
    const current = makeReport("rpt_a", [
      { id: "p1", reportId: "rpt_a", name: "Main", orderIndex: 0, slicers: [], visuals: [{ ...vis2, title: "Margin (Renamed)" }] },
    ]);
    const restored = restoreDeletedVisual(current, "rpt_a", "p1", vis1, 0);
    expect(restored?.pages[0].visuals.map((v) => v.id)).toEqual(["v1", "v2"]);
    expect(restored?.pages[0].visuals[1].title).toBe("Margin (Renamed)");
    // Calling undo again does not duplicate
    expect(restoreDeletedVisual(restored, "rpt_a", "p1", vis1, 0)?.pages[0].visuals.map((v) => v.id)).toEqual([
      "v1",
      "v2",
    ]);
    // Missing page returns null
    expect(restoreDeletedVisual(current, "rpt_a", "missing_page", vis1, 0)).toBeNull();
  });

  test("restores deleted page at original index and is idempotent", () => {
    const p2 = { id: "p2", reportId: "rpt_a", name: "Detail", orderIndex: 1, slicers: [], visuals: [vis2] };
    const current = makeReport("rpt_a", [
      { id: "p1", reportId: "rpt_a", name: "Main", orderIndex: 0, slicers: [], visuals: [vis1] },
    ]);
    const restored = restoreDeletedPage(current, "rpt_a", p2, 1);
    expect(restored?.pages.map((p) => p.id)).toEqual(["p1", "p2"]);
    expect(restoreDeletedPage(restored, "rpt_a", p2, 1)?.pages.map((p) => p.id)).toEqual(["p1", "p2"]);
  });
});

describe("selectPrimaryDataBarColumn (issue #2 F21)", () => {
  test("prefers currency-like columns over generic counts", () => {
    const result = selectPrimaryDataBarColumn(
      ["product", "orders", "mrr", "margin_pct"],
      [
        { product: "Pro", orders: 20, mrr: 12000, margin_pct: 68 },
        { product: "Team", orders: 50, mrr: 45000, margin_pct: 72 },
      ]
    );
    expect(result).toEqual({ column: "mrr", max: 45000, isCurrency: true });
  });

  test("falls back to first non-excluded numeric column when no currency column exists", () => {
    const result = selectPrimaryDataBarColumn(
      ["id", "queue", "tickets", "sla_rate"],
      [
        { id: 1, queue: "Billing", tickets: 42, sla_rate: 96.2 },
        { id: 2, queue: "API", tickets: 118, sla_rate: 91.5 },
      ]
    );
    expect(result).toEqual({ column: "tickets", max: 118, isCurrency: false });
  });

  test("returns null when no positive eligible numeric column exists", () => {
    expect(selectPrimaryDataBarColumn(["id", "name"], [{ id: 1, name: "A" }])).toBeNull();
    expect(selectPrimaryDataBarColumn([], [])).toBeNull();
  });
});

describe("validateJsonObjectInput (issue #2 F25)", () => {
  test("accepts empty strings and valid JSON objects", () => {
    expect(validateJsonObjectInput("")).toEqual({ valid: true, parsed: {} });
    expect(validateJsonObjectInput("   ")).toEqual({ valid: true, parsed: {} });
    expect(validateJsonObjectInput('{"region":"Europe","limit":10}')).toEqual({
      valid: true,
      parsed: { region: "Europe", limit: 10 },
    });
  });

  test("rejects malformed JSON and non-object JSON values", () => {
    expect(validateJsonObjectInput("{broken").valid).toBe(false);
    expect(validateJsonObjectInput("[1, 2, 3]").valid).toBe(false);
    expect(validateJsonObjectInput("null").valid).toBe(false);
    expect(validateJsonObjectInput('"hello"').valid).toBe(false);
    expect(validateJsonObjectInput("42").valid).toBe(false);
  });
});
