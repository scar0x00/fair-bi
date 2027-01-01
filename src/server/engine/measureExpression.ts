import jsep, { type Expression } from "jsep";
import type { Measure } from "@shared/types";
import { escapeSqlLiteral, quoteIdent } from "../db/duckdb";
import { HttpError } from "../httpError";

const aggregates = new Set(["sum", "avg", "min", "max", "count", "countdistinct"]);
const operators = new Set(["+", "-", "*", "/", "%", ">", ">=", "<", "<=", "==", "===", "!=", "!=="]);
type Value = number | string | boolean | null;
type MeasureRows = Record<string, unknown>[];

function invalid(): never {
  throw new HttpError(400, "Invalid measure expression. Use supported arithmetic and aggregate functions.");
}

function parse(source: string): Expression {
  if (!source.trim() || source.length > 1024) return invalid();
  try {
    return jsep(source);
  } catch {
    return invalid();
  }
}

function visit<T>(
  node: Expression, handlers: {
    literal: (value: Value) => T;
    identifier: (name: string) => T;
    unary: (op: string, value: T) => T;
    binary: (op: string, left: T, right: T) => T;
    condition: (test: T, yes: T, no: T) => T;
    call: (name: string, args: Expression[], next: (child: Expression) => T) => T;
  }, depth = 0
): T {
  if (depth > 20) return invalid();
  const next = (child: Expression) => visit(child, handlers, depth + 1);
  if (node.type === "Literal") return handlers.literal((node as jsep.Literal).value as Value);
  if (node.type === "Identifier") return handlers.identifier((node as jsep.Identifier).name);
  if (node.type === "UnaryExpression") {
    const { operator, argument } = node as jsep.UnaryExpression;
    if (operator === "-" || operator === "+") return handlers.unary(operator, next(argument));
  }
  if (node.type === "BinaryExpression") {
    const { operator, left, right } = node as jsep.BinaryExpression;
    if (operators.has(operator)) return handlers.binary(operator, next(left), next(right));
  }
  if (node.type === "ConditionalExpression") {
    const { test, consequent, alternate } = node as jsep.ConditionalExpression;
    return handlers.condition(next(test), next(consequent), next(alternate));
  }
  if (node.type === "CallExpression") {
    const { callee, arguments: args } = node as jsep.CallExpression;
    if (callee.type === "Identifier") {
      return handlers.call((callee as jsep.Identifier).name.toLowerCase(), args, next);
    }
  }
  return invalid();
}

function column(name: string) {
  return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name) ? quoteIdent(name) : invalid();
}

function compileTs(source: string) {
  type Eval = (rows: MeasureRows, rowCount?: number) => Value;
  return visit<Eval>(parse(source), {
    literal: (value) => () => value,
    identifier: invalid,
    unary: (op, value) => (rows, rowCount) => op === "-" ? -Number(value(rows, rowCount)) : Number(value(rows, rowCount)),
    binary: (op, left, right) => (rows, rowCount) => {
      const a = left(rows, rowCount);
      const b = right(rows, rowCount);
      switch (op) {
        case "+": return Number(a) + Number(b);
        case "-": return Number(a) - Number(b);
        case "*": return Number(a) * Number(b);
        case "/": return Number(a) / Number(b);
        case "%": return Number(a) % Number(b);
        case ">": return Number(a) > Number(b);
        case ">=": return Number(a) >= Number(b);
        case "<": return Number(a) < Number(b);
        case "<=": return Number(a) <= Number(b);
        case "==": case "===": return a === b;
        case "!=": case "!==": return a !== b;
        default: return invalid();
      }
    },
    condition: (test, yes, no) => (rows, rowCount) => test(rows, rowCount) ? yes(rows, rowCount) : no(rows, rowCount),
    call(name, args) {
      if (!aggregates.has(name)) return invalid();
      if (name === "count" && args.length === 0) return (rows, rowCount) => rowCount ?? rows.length;
      const arg = args[0] as jsep.Literal | undefined;
      if (args.length !== 1 || arg?.type !== "Literal" || typeof arg.value !== "string") return invalid();
      const field = arg.value;
      column(field);
      return (rows) => {
        const values = rows.map((row) => Object.hasOwn(row, field) ? row[field] : null).filter((value) => value != null);
        if (name === "count") return values.length;
        if (name === "countdistinct") return new Set(values).size;
        const nums = values.map(Number).filter(Number.isFinite);
        if (!nums.length) return 0;
        if (name === "min") return nums.reduce((a, b) => Math.min(a, b));
        if (name === "max") return nums.reduce((a, b) => Math.max(a, b));
        const sum = nums.reduce((a, b) => a + b, 0);
        return name === "avg" ? sum / nums.length : sum;
      };
    },
  });
}

/**
 * Returns the deduplicated list of column names referenced by a TypeScript
 * measure expression so callers can project only required columns.
 */
export function getTsMeasureColumns(source: string): string[] {
  const cols = new Set<string>();
  visit<void>(parse(source), {
    literal: () => {},
    identifier: invalid,
    unary: () => {},
    binary: () => {},
    condition: () => {},
    call(name, args) {
      if (!aggregates.has(name)) return invalid();
      if (name === "count" && args.length === 0) return;
      const arg = args[0] as jsep.Literal | undefined;
      if (args.length !== 1 || arg?.type !== "Literal" || typeof arg.value !== "string") return invalid();
      const field = arg.value;
      column(field);
      cols.add(field);
    },
  });
  return [...cols];
}

export function compileDuckDbMeasure(source: string): string {
  if (source.length > 1024) return invalid();
  // Accept the usual SQL spellings, then compile a constrained expression.
  // All identifiers and literals are re-emitted from the AST.
  const normalized = source.replace(/\bcount\s*\(\s*\*\s*\)/gi, "count()")
    .replace(/\bcount\s*\(\s*distinct\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\)/gi, "countDistinct($1)");
  return visit<string>(parse(normalized), {
    literal: escapeSqlLiteral,
    identifier: column,
    unary: (op, value) => `(${op}${value})`,
    binary: (op, left, right) =>
      `(${left} ${op === "===" ? "=" : op === "!==" ? "<>" : op} ${right})`,
    condition: (test, yes, no) => `(CASE WHEN ${test} THEN ${yes} ELSE ${no} END)`,
    call(name, args, next) {
      if (name === "count" && !args.length) return "COUNT(*)";
      if (aggregates.has(name) && args.length === 1 && args[0].type === "Identifier") {
        const field = next(args[0]);
        return name === "countdistinct" ? `COUNT(DISTINCT ${field})` : `${name.toUpperCase()}(${field})`;
      }
      if (["nullif", "round"].includes(name) && args.length === 2) return `${name.toUpperCase()}(${args.map(next).join(", ")})`;
      if (name === "coalesce" && args.length >= 2 && args.length <= 4) return `COALESCE(${args.map(next).join(", ")})`;
      if (name === "abs" && args.length === 1) return `ABS(${next(args[0])})`;
      return invalid();
    },
  });
}

export function validateMeasure(kind: Measure["kind"], expression: string) {
  if (kind === "ts") compileTs(expression);
  else compileDuckDbMeasure(expression);
}

export function evalTsMeasure(source: string, rows: MeasureRows, rowCount?: number): number {
  const value = Number(compileTs(source)(rows, rowCount));
  return Number.isFinite(value) ? Math.round(value * 10_000) / 10_000 : 0;
}
