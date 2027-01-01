import { describe, expect, test } from "bun:test";
import {
  compileDuckDbMeasure,
  evalTsMeasure,
  validateMeasure,
} from "../../server/engine/measureExpression";
import {
  DEFAULT_DUCKDB_MEASURE_EXPRESSION,
  DEFAULT_TS_MEASURE_EXPRESSION,
  defaultMeasureExpression,
  measureExpressionForKindChange,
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
