import { quoteIdent } from "./duckdb";

export function datasetSearch(columns: { name: string }[], raw: string) {
  const search = raw.trim().toLowerCase();
  if (!search || !columns.length) return { whereSql: "", params: [] };
  const escaped = "%" + search.replace(/[!%_]/g, "!$&") + "%";
  return {
    whereSql: "WHERE (" + columns.map((column) =>
      `LOWER(CAST(${quoteIdent(column.name)} AS VARCHAR)) LIKE ? ESCAPE '!'`).join(" OR ") + ")",
    params: columns.map(() => escaped),
  };
}
