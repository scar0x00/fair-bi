import type { Measure } from "@shared/types";

/**
 * Default measure expressions that are accepted by the safe parser in
 * `src/server/engine/measureExpression.ts`. TypeScript measures take quoted
 * field names; DuckDB measures use SQL aggregate identifiers.
 */
export const DEFAULT_TS_MEASURE_EXPRESSION = `(sum("revenue") > 0 ? (sum("profit") / sum("revenue")) * 100 : 0)`;
export const DEFAULT_DUCKDB_MEASURE_EXPRESSION = `(SUM(profit) / NULLIF(SUM(revenue), 0)) * 100`;

export function defaultMeasureExpression(kind: Measure["kind"]): string {
  return kind === "duckdb" ? DEFAULT_DUCKDB_MEASURE_EXPRESSION : DEFAULT_TS_MEASURE_EXPRESSION;
}

/**
 * Placeholder hint for an empty expression field. TS and DuckDB use different
 * aggregate argument syntax, so the hint must match the selected kind.
 */
export const TS_MEASURE_PLACEHOLDER = `sum("profit") / sum("revenue") * 100`;
export const DUCKDB_MEASURE_PLACEHOLDER = `SUM(profit) / NULLIF(SUM(revenue), 0) * 100`;

export function measureExpressionPlaceholder(kind: Measure["kind"]): string {
  return kind === "duckdb" ? DUCKDB_MEASURE_PLACEHOLDER : TS_MEASURE_PLACEHOLDER;
}

/**
 * When the user switches between TS and DuckDB measure kinds, replace the
 * prefilled placeholder only if they have not customized it yet.
 */
export function measureExpressionForKindChange(
  currentExpression: string,
  previousKind: Measure["kind"],
  nextKind: Measure["kind"]
): string {
  const trimmed = currentExpression.trim();
  if (!trimmed || trimmed === defaultMeasureExpression(previousKind)) {
    return defaultMeasureExpression(nextKind);
  }
  return currentExpression;
}
