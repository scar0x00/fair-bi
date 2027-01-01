import type { DatasetTable, LineageEdge, LineageGraph, LineageNode, Measure, Report, TsQuery } from "@shared/types";

/**
 * Extracts upstream DuckDB table references from TypeScript query code
 * (matches ctx.table("..."), ctx.df("..."), and SQL FROM/JOIN clauses).
 */
export function extractQuerySourceTables(code: string): string[] {
  const found = new Set<string>();
  const patterns = [
    /ctx\.(?:table|df)\s*(?:<[^>]*>)?\s*\(\s*["'`]([a-zA-Z_][a-zA-Z0-9_]*)["'`]\s*\)/g,
    /\b(?:FROM|JOIN)\s+["']?([a-zA-Z_][a-zA-Z0-9_]*)["']?/gi,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(code)) !== null) {
      if (m[1] && !m[1].startsWith("_bi_")) {
        found.add(m[1]);
      }
    }
  }
  return Array.from(found);
}

/**
 * Topologically sorts TypeScript queries so upstream queries run before
 * downstream queries that read their materialized DuckDB tables.
 */
export function sortQueriesTopologically<T extends { id: string; targetTable: string; code: string }>(
  queries: T[]
): T[] {
  const byTarget = new Map<string, T>();
  for (const q of queries) {
    byTarget.set(q.targetTable, q);
  }

  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: T[] = [];

  function visit(q: T) {
    if (visited.has(q.id)) return;
    if (visiting.has(q.id)) return; // break cycle gracefully
    visiting.add(q.id);
    const deps = extractQuerySourceTables(q.code);
    for (const depTable of deps) {
      const upstream = byTarget.get(depTable);
      if (upstream && upstream.id !== q.id) {
        visit(upstream);
      }
    }
    visiting.delete(q.id);
    visited.add(q.id);
    ordered.push(q);
  }

  for (const q of queries) {
    visit(q);
  }
  return ordered;
}

/**
 * Builds the complete Power BI-style Data Lineage graph:
 * Raw Sources -> TS Queries (Bun) -> Persisted DuckDB Tables -> Semantic Measures -> Reports.
 */
export function buildLineageGraph(params: {
  datasets: DatasetTable[];
  queries: TsQuery[];
  measures: Measure[];
  reports: Report[];
}): LineageGraph {
  const nodes: LineageNode[] = [];
  const edges: LineageEdge[] = [];
  const nodeIds = new Set<string>();

  const addNode = (node: LineageNode) => {
    if (!nodeIds.has(node.id)) {
      nodeIds.add(node.id);
      nodes.push(node);
    }
  };

  const queryByTarget = new Map<string, TsQuery>();
  for (const q of params.queries) {
    queryByTarget.set(q.targetTable, q);
  }

  // 1. Datasets (distinguish raw sources vs query-materialized DuckDB tables)
  for (const ds of params.datasets) {
    const isDerived = ds.sourceType === "query" || queryByTarget.has(ds.name);
    addNode({
      id: `tbl:${ds.name}`,
      kind: isDerived ? "table" : "source",
      label: ds.displayName,
      subtitle: `${ds.name} · ${ds.rowCount.toLocaleString()} rows`,
    });
  }

  // 2. TypeScript Queries
  for (const q of params.queries) {
    const qNodeId = `qry:${q.id}`;
    addNode({
      id: qNodeId,
      kind: "query",
      label: q.name,
      subtitle: q.lastDurationMs != null ? `Bun TS · ${q.lastDurationMs} ms` : "Bun TS Query",
    });

    const sources = extractQuerySourceTables(q.code);
    for (const src of sources) {
      if (nodeIds.has(`tbl:${src}`)) {
        edges.push({ from: `tbl:${src}`, to: qNodeId, label: "reads" });
      }
    }

    if (nodeIds.has(`tbl:${q.targetTable}`)) {
      edges.push({ from: qNodeId, to: `tbl:${q.targetTable}`, label: "persists" });
    }
  }

  // 3. Semantic Measures
  for (const m of params.measures) {
    const mId = `msr:${m.id}`;
    addNode({
      id: mId,
      kind: "measure",
      label: m.name,
      subtitle: `${m.kind.toUpperCase()} measure · ${m.tableName}`,
    });
    if (nodeIds.has(`tbl:${m.tableName}`)) {
      edges.push({ from: `tbl:${m.tableName}`, to: mId, label: "aggregates" });
    }
  }

  // 4. Reports
  for (const rpt of params.reports) {
    const rId = `rpt:${rpt.id}`;
    const visualCount = rpt.pages.reduce((acc, p) => acc + p.visuals.length, 0);
    addNode({
      id: rId,
      kind: "report",
      label: rpt.name,
      subtitle: `${rpt.pages.length} pages · ${visualCount} visuals`,
    });

    const linkedTables = new Set<string>();
    const linkedMeasures = new Set<string>();
    for (const p of rpt.pages) {
      for (const v of p.visuals) {
        linkedTables.add(v.tableName);
        for (const yf of v.yFields) {
          if (yf.agg === "measure") linkedMeasures.add(yf.field);
        }
      }
    }

    for (const tbl of linkedTables) {
      if (nodeIds.has(`tbl:${tbl}`)) {
        edges.push({ from: `tbl:${tbl}`, to: rId, label: "powers" });
      }
    }
    for (const msr of linkedMeasures) {
      if (nodeIds.has(`msr:${msr}`)) {
        edges.push({ from: `msr:${msr}`, to: rId, label: "KPI" });
      }
    }
  }

  return { nodes, edges };
}
