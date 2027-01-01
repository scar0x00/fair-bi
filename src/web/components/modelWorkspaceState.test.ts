import { describe, expect, test } from "bun:test";
import {
  compileDuckDbMeasure,
  evalTsMeasure,
  validateMeasure,
} from "../../server/engine/measureExpression";
import {
  DEFAULT_DUCKDB_MEASURE_EXPRESSION,
  DEFAULT_TS_MEASURE_EXPRESSION,
  DUCKDB_MEASURE_PLACEHOLDER,
  TS_MEASURE_PLACEHOLDER,
  defaultMeasureExpression,
  measureExpressionForKindChange,
  measureExpressionPlaceholder,
} from "./modelWorkspaceState";

describe("default semantic measure expressions (issue #19)", () => {
  test("TypeScript default passes the safe parser and evaluates margin safely", () => {
    expect(() => validateMeasure("ts", DEFAULT_TS_MEASURE_EXPRESSION)).not.toThrow();
    expect(
      evalTsMeasure(DEFAULT_TS_MEASURE_EXPRESSION, [
        { revenue: 100, profit: 20 },
        { revenue: 300, profit: 120 },
      ])
    ).toBe(35);
  });

  test("TypeScript default handles empty tables and zero revenue without NaN/Infinity", () => {
    expect(evalTsMeasure(DEFAULT_TS_MEASURE_EXPRESSION, [])).toBe(0);
    expect(evalTsMeasure(DEFAULT_TS_MEASURE_EXPRESSION, [{ revenue: 0, profit: 50 }])).toBe(0);
    expect(evalTsMeasure(DEFAULT_TS_MEASURE_EXPRESSION, [{ revenue: null, profit: null }])).toBe(0);
  });

  test("DuckDB default passes validation and guards division by zero", () => {
    expect(() => validateMeasure("duckdb", DEFAULT_DUCKDB_MEASURE_EXPRESSION)).not.toThrow();
    const sql = compileDuckDbMeasure(DEFAULT_DUCKDB_MEASURE_EXPRESSION);
    expect(sql).toContain('SUM("profit")');
    expect(sql).toContain('NULLIF(SUM("revenue"), 0)');
  });

  test("TypeScript default keeps the sign of the margin for negative profit", () => {
    expect(evalTsMeasure(DEFAULT_TS_MEASURE_EXPRESSION, [{ revenue: 200, profit: -50 }])).toBe(-25);
  });

  test("expression placeholders are valid for their own kind only", () => {
    expect(measureExpressionPlaceholder("ts")).toBe(TS_MEASURE_PLACEHOLDER);
    expect(measureExpressionPlaceholder("duckdb")).toBe(DUCKDB_MEASURE_PLACEHOLDER);
    expect(() => validateMeasure("ts", TS_MEASURE_PLACEHOLDER)).not.toThrow();
    expect(() => validateMeasure("duckdb", DUCKDB_MEASURE_PLACEHOLDER)).not.toThrow();
    // Regression: the TS-style hint used to be shown in DuckDB mode, where it is rejected.
    expect(() => validateMeasure("duckdb", TS_MEASURE_PLACEHOLDER)).toThrow();
  });

  test("the previous Math.max() default is still rejected by the safe parser", () => {
    expect(() =>
      validateMeasure("ts", `(sum("profit") / Math.max(1, sum("revenue"))) * 100`)
    ).toThrow();
  });

  test("switching measure kind swaps only an untouched default expression", () => {
    expect(defaultMeasureExpression("ts")).toBe(DEFAULT_TS_MEASURE_EXPRESSION);
    expect(defaultMeasureExpression("duckdb")).toBe(DEFAULT_DUCKDB_MEASURE_EXPRESSION);

    expect(
      measureExpressionForKindChange(DEFAULT_TS_MEASURE_EXPRESSION, "ts", "duckdb")
    ).toBe(DEFAULT_DUCKDB_MEASURE_EXPRESSION);
    expect(
      measureExpressionForKindChange(DEFAULT_DUCKDB_MEASURE_EXPRESSION, "duckdb", "ts")
    ).toBe(DEFAULT_TS_MEASURE_EXPRESSION);
    expect(measureExpressionForKindChange("  ", "ts", "duckdb")).toBe(
      DEFAULT_DUCKDB_MEASURE_EXPRESSION
    );
    expect(measureExpressionForKindChange('sum("revenue")', "ts", "duckdb")).toBe(
      'sum("revenue")'
    );
  });
});
