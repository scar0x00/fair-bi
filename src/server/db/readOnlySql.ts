import type { DuckDBConnection } from "@duckdb/node-api";
import { HttpError } from "../httpError";

const tableFunctions = new Set(["range", "generate_series", "unnest"]);
const blockedFunctions = /^(?:read_|scan_|glob$|query$|query_table$|json_execute|nextval$|setseed$|getenv$|which_secret$|current_setting$)/i;
const reservedName = /^\s*"?_bi_/i;

// DuckDB parses the same dialect it executes. The serialized AST excludes non-SELECT
// statements, and inspection below also covers nested queries and table functions.
export async function validateReadOnlySql(conn: DuckDBConnection, sql: string): Promise<void> {
  if (!sql.trim() || sql.length > 16_384) throw new HttpError(400, "SQL must contain one read-only query.");
  const result = await conn.runAndReadAll("SELECT json_serialize_sql(?::VARCHAR) AS ast", [sql]);
  const ast = JSON.parse(String(result.getRowObjects()[0]?.ast));
  if (ast.error || ast.statements?.length !== 1) {
    throw new HttpError(400, "SQL must contain one read-only query.");
  }
  const pending: unknown[] = [...ast.statements];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== "object") continue;
    const value = node as Record<string, unknown>;
    if (
      (typeof value.table_name === "string" && reservedName.test(value.table_name)) ||
      (typeof value.function_name === "string" && blockedFunctions.test(value.function_name)) ||
      (value.type === "TABLE_FUNCTION" &&
        !tableFunctions.has(String((value.function as Record<string, unknown> | undefined)?.function_name).toLowerCase()))
    ) {
      throw new HttpError(400, "SQL references a restricted table or function.");
    }
    pending.push(...Object.values(value));
  }
}
