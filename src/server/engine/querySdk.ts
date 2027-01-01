export type RowRecord = Record<string, unknown>;

export const mathHelpers = {
  sum(values: number[]): number {
    let acc = 0;
    for (const v of values) {
      if (typeof v === "number" && Number.isFinite(v)) acc += v;
    }
    return acc;
  },
  avg(values: number[]): number {
    const valid = values.filter((v) => typeof v === "number" && Number.isFinite(v));
    if (valid.length === 0) return 0;
    return mathHelpers.sum(valid) / valid.length;
  },
  min(values: number[]): number {
    const valid = values.filter((v) => typeof v === "number" && Number.isFinite(v));
    return valid.length ? Math.min(...valid) : 0;
  },
  max(values: number[]): number {
    const valid = values.filter((v) => typeof v === "number" && Number.isFinite(v));
    return valid.length ? Math.max(...valid) : 0;
  },
  median(values: number[]): number {
    const valid = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
    if (valid.length === 0) return 0;
    const mid = Math.floor(valid.length / 2);
    return valid.length % 2 === 0 ? (valid[mid - 1] + valid[mid]) / 2 : valid[mid];
  },
  round(value: number, decimals = 2): number {
    const factor = 10 ** decimals;
    return Math.round(value * factor) / factor;
  },
  pctChange(current: number, previous: number): number {
    if (!previous) return 0;
    return mathHelpers.round(((current - previous) / Math.abs(previous)) * 100, 2);
  },
};

export const dateHelpers = {
  isoDate(input: string | Date): string {
    const d = input instanceof Date ? input : new Date(input);
    return Number.isNaN(d.getTime()) ? String(input) : d.toISOString().slice(0, 10);
  },
  month(input: string | Date): string {
    return dateHelpers.isoDate(input).slice(0, 7);
  },
  year(input: string | Date): number {
    return Number(dateHelpers.isoDate(input).slice(0, 4));
  },
  quarter(input: string | Date): string {
    const iso = dateHelpers.isoDate(input);
    const y = iso.slice(0, 4);
    const m = Number(iso.slice(5, 7));
    const q = Math.ceil(m / 3);
    return `${y}-Q${q}`;
  },
};

export function parseCsvText(csv: string): RowRecord[] {
  const lines = csv
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 2) return [];

  const splitLine = (line: string): string[] => {
    const out: string[] = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === "," && !inQuotes) {
        out.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };

  const headers = splitLine(lines[0]);
  return lines.slice(1).map((line) => {
    const cols = splitLine(line);
    const row: RowRecord = {};
    headers.forEach((h, idx) => {
      const raw = cols[idx] ?? "";
      if (raw === "") {
        row[h] = null;
      } else if (/^-?\d+(\.\d+)?$/.test(raw)) {
        row[h] = Number(raw);
      } else if (raw === "true" || raw === "false") {
        row[h] = raw === "true";
      } else {
        row[h] = raw;
      }
    });
    return row;
  });
}

export class DataFrame<T extends RowRecord = RowRecord> {
  private readonly rows: T[];

  constructor(rows: T[]) {
    this.rows = rows;
  }

  where(predicate: (row: T, index: number) => boolean): DataFrame<T> {
    return new DataFrame(this.rows.filter(predicate));
  }

  map<U extends RowRecord>(mapper: (row: T, index: number) => U): DataFrame<U> {
    return new DataFrame(this.rows.map(mapper));
  }

  derive<E extends RowRecord>(fn: (row: T) => E): DataFrame<T & E> {
    return new DataFrame(this.rows.map((r) => ({ ...r, ...fn(r) })));
  }

  select<K extends keyof T>(...keys: K[]): DataFrame<Pick<T, K>> {
    return new DataFrame(
      this.rows.map((r) => {
        const out = {} as Pick<T, K>;
        for (const k of keys) out[k] = r[k];
        return out;
      })
    );
  }

  join<R extends RowRecord>(
    right: R[] | DataFrame<R>,
    leftKey: keyof T & string,
    rightKey: keyof R & string,
    merge?: (left: T, right: R | undefined) => RowRecord
  ): DataFrame<RowRecord> {
    const rightRows = right instanceof DataFrame ? right.toArray() : right;
    const index = new Map<unknown, R>();
    for (const r of rightRows) {
      index.set(r[rightKey], r);
    }
    return new DataFrame(
      this.rows.map((l) => {
        const match = index.get(l[leftKey]);
        if (merge) return merge(l, match);
        return { ...(match ?? {}), ...l };
      })
    );
  }

  groupBy<G extends RowRecord>(
    keys: (keyof T & string) | (keyof T & string)[],
    aggregate: (groupRows: T[], keyValues: Record<string, unknown>) => G
  ): DataFrame<Record<string, unknown>> {
    const keyList = Array.isArray(keys) ? keys : [keys];
    const buckets = new Map<string, { keyValues: Record<string, unknown>; items: T[] }>();

    for (const row of this.rows) {
      const keyValues: Record<string, unknown> = {};
      const parts: string[] = [];
      for (const k of keyList) {
        keyValues[k] = row[k];
        parts.push(String(row[k] ?? "__NULL__"));
      }
      const sig = parts.join("\u0001");
      const existing = buckets.get(sig);
      if (existing) {
        existing.items.push(row);
      } else {
        buckets.set(sig, { keyValues, items: [row] });
      }
    }

    const result: Record<string, unknown>[] = [];
    for (const { keyValues, items } of buckets.values()) {
      result.push({ ...keyValues, ...aggregate(items, keyValues) });
    }
    return new DataFrame(result);
  }

  sortBy(field: keyof T & string, direction: "asc" | "desc" = "asc"): DataFrame<T> {
    const dir = direction === "asc" ? 1 : -1;
    const sorted = [...this.rows].sort((a, b) => {
      const av = a[field];
      const bv = b[field];
      if (av === bv) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      if (typeof av === "number" && typeof bv === "number") return (av - bv) * dir;
      return String(av).localeCompare(String(bv)) * dir;
    });
    return new DataFrame(sorted);
  }

  limit(n: number): DataFrame<T> {
    return new DataFrame(this.rows.slice(0, n));
  }

  distinct(key?: keyof T & string): DataFrame<T> {
    const seen = new Set<string>();
    const out: T[] = [];
    for (const row of this.rows) {
      const sig = key ? String(row[key]) : JSON.stringify(row);
      if (!seen.has(sig)) {
        seen.add(sig);
        out.push(row);
      }
    }
    return new DataFrame(out);
  }

  count(): number {
    return this.rows.length;
  }

  toArray(): T[] {
    return this.rows;
  }
}

export interface QueryContext {
  table<T extends RowRecord = RowRecord>(tableName: string): Promise<T[]>;
  df<T extends RowRecord = RowRecord>(tableName: string): Promise<DataFrame<T>>;
  from<T extends RowRecord = RowRecord>(rows: T[]): DataFrame<T>;
  tables(): Promise<string[]>;
  sql<T extends RowRecord = RowRecord>(query: string): Promise<T[]>;
  fetchJson<T = unknown>(url: string, init?: RequestInit): Promise<T>;
  parseCsv(csvText: string): RowRecord[];
  params: Record<string, unknown>;
  math: typeof mathHelpers;
  date: typeof dateHelpers;
}
