import { FairBIDatabase, escapeSqlLiteral, quoteIdent } from "../db/duckdb";
import { HttpError } from "../httpError";
import type { Relationship, RlsRule } from "@shared/types";

const SAFE_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/;
const VALID_CARDINALITIES = new Set<Relationship["cardinality"]>([
  "many-to-one",
  "one-to-many",
  "one-to-one",
]);
const NO_POLICY_ERROR = "No row policy covers this table.";
const INVALID_POLICY_ERROR = "Invalid row policy.";
const AMBIGUOUS_REL_ERROR = "Ambiguous or invalid relationship mapping.";

export function isPolicyIdentifier(name: unknown): name is string {
  return typeof name === "string" && SAFE_IDENT_RE.test(name) && !/^_bi_/i.test(name);
}

function edgePairKey(a: string, b: string): string {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

export interface PolicyGraph {
  adjacency: Map<string, { neighbor: string; relationship: Relationship }[]>;
  seenPairs: Map<string, Relationship>;
  ambiguousPairs: Set<string>;
  invalidTables: Set<string>;
}

function addAdjacency(
  adjacency: PolicyGraph["adjacency"],
  from: string,
  to: string,
  relationship: Relationship
): void {
  let list = adjacency.get(from);
  if (!list) {
    list = [];
    adjacency.set(from, list);
  }
  list.push({ neighbor: to, relationship });
}

export function buildPolicyGraph(relationships: Relationship[]): PolicyGraph {
  const adjacency: PolicyGraph["adjacency"] = new Map();
  const seenPairs = new Map<string, Relationship>();
  const ambiguousPairs = new Set<string>();
  const invalidTables = new Set<string>();

  for (const rel of relationships) {
    if (!rel || !rel.active) continue;

    const fromValid = isPolicyIdentifier(rel.fromTable);
    const toValid = isPolicyIdentifier(rel.toTable);
    const fromColValid = isPolicyIdentifier(rel.fromColumn);
    const toColValid = isPolicyIdentifier(rel.toColumn);
    const cardinalityValid = VALID_CARDINALITIES.has(rel.cardinality);

    if (!fromValid || !toValid || !fromColValid || !toColValid || !cardinalityValid || rel.fromTable === rel.toTable) {
      if (fromValid) invalidTables.add(rel.fromTable);
      if (toValid) invalidTables.add(rel.toTable);
      continue;
    }

    const pair = edgePairKey(rel.fromTable, rel.toTable);
    if (seenPairs.has(pair)) {
      ambiguousPairs.add(pair);
      continue;
    }
    seenPairs.set(pair, rel);
    addAdjacency(adjacency, rel.fromTable, rel.toTable, rel);
    addAdjacency(adjacency, rel.toTable, rel.fromTable, rel);
  }

  return { adjacency, seenPairs, ambiguousPairs, invalidTables };
}

export function resolveDirectRelationship(
  graph: PolicyGraph,
  fromTable: string,
  toTable: string,
  errorStatus: 400 | 403
): Relationship | null {
  if (!isPolicyIdentifier(fromTable) || !isPolicyIdentifier(toTable) || fromTable === toTable) {
    return null;
  }
  const pair = edgePairKey(fromTable, toTable);
  const rel = graph.seenPairs.get(pair) ?? null;
  if (!rel) return null;

  if (
    graph.invalidTables.has(fromTable) ||
    graph.invalidTables.has(toTable) ||
    graph.ambiguousPairs.has(pair)
  ) {
    throw new HttpError(errorStatus, AMBIGUOUS_REL_ERROR);
  }
  return rel;
}

export function compileRulePredicate(rule: RlsRule, qualifiedTable?: string): string {
  if (!rule || typeof rule !== "object") {
    throw new HttpError(403, INVALID_POLICY_ERROR);
  }
  if (!isPolicyIdentifier(rule.tableName) || !isPolicyIdentifier(rule.column)) {
    throw new HttpError(403, INVALID_POLICY_ERROR);
  }
  if (rule.operator !== "eq" && rule.operator !== "in" && rule.operator !== "neq") {
    throw new HttpError(403, INVALID_POLICY_ERROR);
  }
  if (!Array.isArray(rule.values)) {
    throw new HttpError(403, INVALID_POLICY_ERROR);
  }
  if (rule.values.length === 0) return "1 = 0";

  const literals = rule.values.map((value) => {
    if (typeof value === "string") return escapeSqlLiteral(value);
    if (typeof value === "number" && Number.isFinite(value)) return escapeSqlLiteral(String(value));
    throw new HttpError(403, INVALID_POLICY_ERROR);
  });

  const colExpr = qualifiedTable
    ? `${quoteIdent(qualifiedTable)}.${quoteIdent(rule.column)}`
    : quoteIdent(rule.column);
  return `CAST(${colExpr} AS VARCHAR) ${rule.operator === "neq" ? "NOT IN" : "IN"} (${literals.join(", ")})`;
}

interface ComponentTree {
  parent: Map<string, string | null>;
  edgeToParent: Map<string, Relationship>;
}

/**
 * Validates that the connected component containing `startTable` is a simple,
 * acyclic tree with no invalid or ambiguous relationships. Failing closed ensures
 * row-policy propagation can never take an ambiguous path or silently pick one
 * edge out of multiple active relationships.
 */
function buildValidatedComponentTree(graph: PolicyGraph, startTable: string): ComponentTree {
  const parent = new Map<string, string | null>([[startTable, null]]);
  const edgeToParent = new Map<string, Relationship>();
  const stack = [startTable];

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (graph.invalidTables.has(current)) {
      throw new HttpError(403, AMBIGUOUS_REL_ERROR);
    }
    const edges = graph.adjacency.get(current) ?? [];
    for (const { neighbor, relationship } of edges) {
      if (graph.invalidTables.has(neighbor)) {
        throw new HttpError(403, AMBIGUOUS_REL_ERROR);
      }
      if (graph.ambiguousPairs.has(edgePairKey(current, neighbor))) {
        throw new HttpError(403, AMBIGUOUS_REL_ERROR);
      }
      if (!parent.has(neighbor)) {
        parent.set(neighbor, current);
        edgeToParent.set(neighbor, relationship);
        stack.push(neighbor);
      } else if (parent.get(current) !== neighbor) {
        // Back-edge in the undirected component indicates a cycle or alternate path.
        throw new HttpError(403, AMBIGUOUS_REL_ERROR);
      }
    }
  }

  return { parent, edgeToParent };
}

interface PolicyTreeNode {
  tableName: string;
  directRules: RlsRule[];
  children: Map<string, { edge: Relationship; node: PolicyTreeNode }>;
}

export async function getValidatedTableColumns(
  db: FairBIDatabase,
  tableName: string,
  colsCache: Map<string, Set<string>>,
  errorStatus: 400 | 403 = 403
): Promise<Set<string>> {
  if (!isPolicyIdentifier(tableName)) {
    throw new HttpError(errorStatus, errorStatus === 403 ? NO_POLICY_ERROR : "Table is unavailable.");
  }
  const cached = colsCache.get(tableName);
  if (cached) return cached;
  const cols = await db.describeTable(tableName).catch(() => {
    throw new HttpError(errorStatus, errorStatus === 403 ? NO_POLICY_ERROR : "Table is unavailable.");
  });
  const set = new Set(cols.map((col) => col.name));
  colsCache.set(tableName, set);
  return set;
}

/**
 * Composes a single conjunctive SQL predicate for `targetTable` enforcing EVERY
 * rule in `rlsRules`.
 *
 * Rules targeting the same table (direct or related) are always combined into
 * one predicate on that table's authorized rows before propagating across a
 * relationship. When rules span multiple tables along a chain (e.g. A - B - C),
 * all paths are merged into a single rooted policy tree so intermediate tables
 * must simultaneously satisfy their own rules and all downstream propagated
 * policies on the same row.
 */
export async function composeRowPolicyClause(
  db: FairBIDatabase,
  targetTable: string,
  graph: PolicyGraph,
  rlsRules: RlsRule[],
  colsCache = new Map<string, Set<string>>()
): Promise<string> {
  if (!Array.isArray(rlsRules) || rlsRules.length === 0) {
    throw new HttpError(403, NO_POLICY_ERROR);
  }
  if (!isPolicyIdentifier(targetTable)) {
    throw new HttpError(403, NO_POLICY_ERROR);
  }

  const rulesByTable = new Map<string, RlsRule[]>();
  for (const rule of rlsRules) {
    if (!rule || typeof rule !== "object" || !isPolicyIdentifier(rule.tableName) || !isPolicyIdentifier(rule.column)) {
      throw new HttpError(403, INVALID_POLICY_ERROR);
    }
    let list = rulesByTable.get(rule.tableName);
    if (!list) {
      list = [];
      rulesByTable.set(rule.tableName, list);
    }
    list.push(rule);
  }

  const root: PolicyTreeNode = {
    tableName: targetTable,
    directRules: rulesByTable.get(targetTable) ?? [],
    children: new Map(),
  };

  const needsTraversal = [...rulesByTable.keys()].some((table) => table !== targetTable);
  if (needsTraversal) {
    const { parent, edgeToParent } = buildValidatedComponentTree(graph, targetTable);

    for (const [policyTable, tableRules] of rulesByTable) {
      if (policyTable === targetTable) continue;
      if (!parent.has(policyTable)) {
        throw new HttpError(403, NO_POLICY_ERROR);
      }

      const pathTables: string[] = [];
      let cursor: string | null = policyTable;
      while (cursor !== null && cursor !== targetTable) {
        pathTables.push(cursor);
        cursor = parent.get(cursor) ?? null;
      }
      if (cursor !== targetTable) {
        throw new HttpError(403, NO_POLICY_ERROR);
      }
      pathTables.reverse();

      let currentNode = root;
      for (const nextTable of pathTables) {
        let childEntry = currentNode.children.get(nextTable);
        if (!childEntry) {
          const edge = edgeToParent.get(nextTable);
          if (!edge) {
            throw new HttpError(403, AMBIGUOUS_REL_ERROR);
          }
          childEntry = {
            edge,
            node: {
              tableName: nextTable,
              directRules: [],
              children: new Map(),
            },
          };
          currentNode.children.set(nextTable, childEntry);
        }
        currentNode = childEntry.node;
      }
      currentNode.directRules = tableRules;
    }
  }

  const renderNode = async (node: PolicyTreeNode): Promise<string> => {
    const nodeCols = await getValidatedTableColumns(db, node.tableName, colsCache, 403);
    const clauses: string[] = [];

    for (const rule of node.directRules) {
      if (!nodeCols.has(rule.column)) {
        throw new HttpError(403, NO_POLICY_ERROR);
      }
      clauses.push(compileRulePredicate(rule, node.tableName));
    }

    for (const { edge, node: childNode } of node.children.values()) {
      const localCol = edge.fromTable === node.tableName ? edge.fromColumn : edge.toColumn;
      const foreignCol = edge.fromTable === node.tableName ? edge.toColumn : edge.fromColumn;
      const childCols = await getValidatedTableColumns(db, childNode.tableName, colsCache, 403);

      if (!nodeCols.has(localCol) || !childCols.has(foreignCol)) {
        throw new HttpError(403, AMBIGUOUS_REL_ERROR);
      }

      const childPredicate = await renderNode(childNode);
      clauses.push(
        `${quoteIdent(node.tableName)}.${quoteIdent(localCol)} IN (SELECT ${quoteIdent(childNode.tableName)}.${quoteIdent(foreignCol)} FROM ${quoteIdent(childNode.tableName)} WHERE (${childPredicate}))`
      );
    }

    return clauses.length > 0 ? clauses.join(" AND ") : "1 = 0";
  };

  return renderNode(root);
}
