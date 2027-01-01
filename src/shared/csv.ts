export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let text = String(value);
  if (/^(?:[\t\r\n]|\s*[=+\-@])/.test(text)) text = "'" + text;
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

/**
 * Serializes rows to RFC 4180-style CSV using the first row's keys as headers.
 * Every header and cell passes through `csvCell` so spreadsheet formula
 * injection prefixes remain neutralized.
 */
export function csvStringify(rows: Record<string, unknown>[]): string {
  if (!rows.length) return "";
  const headers = Object.keys(rows[0]);
  return [
    headers.map(csvCell).join(","),
    ...rows.map((row) => headers.map((header) => csvCell(row[header])).join(",")),
  ].join("\r\n");
}
