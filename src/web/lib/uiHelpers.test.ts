import { describe, expect, test } from "bun:test";
import type { VisualConfig } from "@shared/types";
import { buildEChartsOption } from "./echartsBuilder";
import {
  getEChartsStructureSignature,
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
