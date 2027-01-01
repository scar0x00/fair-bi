import { FairBIDatabase, escapeSqlLiteral, quoteIdent } from "../db/duckdb";
import { HttpError } from "../httpError";
import type { Relationship, RlsRule } from "@shared/types";

const SAFE_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/;
const STRICT_NUMBER_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const FLOAT_TYPE_RE = /^(?:DOUBLE|FLOAT|REAL|FLOAT4|FLOAT8)$/i;
const EXACT_NUMERIC_TYPE_RE =
  /^(?:TINYINT|SMALLINT|INTEGER|INT|INT1|INT2|INT4|INT8|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|DECIMAL(?:\s*\(.*\))?|NUMERIC(?:\s*\(.*\))?)$/i;
const BOOLEAN_TYPE_RE = /^BOOL(?:EAN)?$/i;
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

/**
 * DuckDB resolves double-quoted table identifiers case-insensitively, so graph
 * lookups, cycle/duplicate detection, and rule grouping must canonicalize table
 * names to lowercase.
 */
export function canonicalTableName(name: string): string {
  return name.toLowerCase();
}

function edgePairKey(a: string, b: string): string {
  const ca = canonicalTableName(a);
  const cb = canonicalTableName(b);
  return ca < cb ? `${ca}\u0000${cb}` : `${cb}\u0000${ca}`;
}

export interface PolicyGraph {
  adjacency: Map<string, { neighbor: string; relationship: Relationship }[]>;
  seenPairs: Map<string, Relationship>;
  ambiguousPairs: Set<string>;
  invalidPairs: Set<string>;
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
  const invalidPairs = new Set<string>();
  const invalidTables = new Set<string>();

  for (const rel of relationships) {
    if (!rel || !rel.active) continue;

    const fromValid = isPolicyIdentifier(rel.fromTable);
    const toValid = isPolicyIdentifier(rel.toTable);
    const fromColValid = isPolicyIdentifier(rel.fromColumn);
    const toColValid = isPolicyIdentifier(rel.toColumn);
    const cardinalityValid = VALID_CARDINALITIES.has(rel.cardinality);
    const fromKey = fromValid ? canonicalTableName(rel.fromTable) : "";
    const toKey = toValid ? canonicalTableName(rel.toTable) : "";

    if (!fromValid || !toValid || !fromColValid || !toColValid || !cardinalityValid || fromKey === toKey) {
      if (fromValid) invalidTables.add(fromKey);
      if (toValid) invalidTables.add(toKey);
      if (fromValid && toValid) invalidPairs.add(edgePairKey(fromKey, toKey));
      continue;
    }

    const pair = edgePairKey(fromKey, toKey);
    if (seenPairs.has(pair)) {
      ambiguousPairs.add(pair);
      continue;
    }
    seenPairs.set(pair, rel);
    addAdjacency(adjacency, fromKey, toKey, rel);
    addAdjacency(adjacency, toKey, fromKey, rel);
  }

  return { adjacency, seenPairs, ambiguousPairs, invalidPairs, invalidTables };
}

export function resolveDirectRelationship(
  graph: PolicyGraph,
  fromTable: string,
  toTable: string,
  errorStatus: 400 | 403
): Relationship | null {
  if (!isPolicyIdentifier(fromTable) || !isPolicyIdentifier(toTable)) {
    return null;
  }
  const fromKey = canonicalTableName(fromTable);
  const toKey = canonicalTableName(toTable);
  if (fromKey === toKey) {
    return null;
  }
  const pair = edgePairKey(fromKey, toKey);
  if (graph.invalidPairs.has(pair) || graph.ambiguousPairs.has(pair)) {
    throw new HttpError(errorStatus, AMBIGUOUS_REL_ERROR);
  }
  const rel = graph.seenPairs.get(pair) ?? null;
  if (!rel) return null;

  if (graph.invalidTables.has(fromKey) || graph.invalidTables.has(toKey)) {
    throw new HttpError(errorStatus, AMBIGUOUS_REL_ERROR);
  }
  return rel;
}

function parseNumericLiteral(value: unknown): string | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!STRICT_NUMBER_RE.test(trimmed)) return null;
  if (!Number.isFinite(Number(trimmed))) return null;
  let normalized = trimmed.replace(/^\+/, "");
  normalized = normalized.replace(/^(-?)\./, "$10.");
  normalized = normalized.replace(/^(-?)0+(\d)/, "$1$2");
  return normalized;
}

function parseBooleanLiteral(value: unknown): "TRUE" | "FALSE" | null {
  if (typeof value !== "string") return null;
  const lower = value.trim().toLowerCase();
  if (lower === "true") return "TRUE";
  if (lower === "false") return "FALSE";
  return null;
}

function assertValidRuleShape(rule: RlsRule): void {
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
  for (const value of rule.values) {
    if (typeof value === "string") continue;
    if (typeof value === "number" && Number.isFinite(value)) continue;
    throw new HttpError(403, INVALID_POLICY_ERROR);
  }
}

export function compileRulePredicate(rule: RlsRule, qualifiedTable?: string, columnType?: string): string {
  assertValidRuleShape(rule);
  if (rule.values.length === 0) return "1 = 0";

  const colExpr = qualifiedTable
    ? `${quoteIdent(qualifiedTable)}.${quoteIdent(rule.column)}`
    : quoteIdent(rule.column);
  const sqlOp = rule.operator === "neq" ? "NOT IN" : "IN";
  const normalizedType = columnType?.trim();

  if (normalizedType && (FLOAT_TYPE_RE.test(normalizedType) || EXACT_NUMERIC_TYPE_RE.test(normalizedType))) {
    const numericLiterals: string[] = [];
    for (const value of rule.values) {
      const parsed = parseNumericLiteral(value);
      if (parsed === null) {
        if (rule.operator === "neq") throw new HttpError(403, INVALID_POLICY_ERROR);
        continue;
      }
      numericLiterals.push(parsed);
    }
    if (numericLiterals.length === 0) return "1 = 0";
    if (FLOAT_TYPE_RE.test(normalizedType)) {
      return `(${colExpr} IS NOT NULL AND NOT isnan(${colExpr}) AND NOT isinf(${colExpr}) AND ${colExpr} ${sqlOp} (${numericLiterals.join(", ")}))`;
    }
    return `(${colExpr} IS NOT NULL AND ${colExpr} ${sqlOp} (${numericLiterals.join(", ")}))`;
  }

  if (normalizedType && BOOLEAN_TYPE_RE.test(normalizedType)) {
    const boolLiterals: ("TRUE" | "FALSE")[] = [];
    for (const value of rule.values) {
      const parsed = parseBooleanLiteral(value);
      if (parsed === null) {
        if (rule.operator === "neq") throw new HttpError(403, INVALID_POLICY_ERROR);
        continue;
      }
      boolLiterals.push(parsed);
    }
    if (boolLiterals.length === 0) return "1 = 0";
    return `(${colExpr} IS NOT NULL AND ${colExpr} ${sqlOp} (${boolLiterals.join(", ")}))`;
  }

  const literals = rule.values.map((value) => escapeSqlLiteral(String(value)));
  return `CAST(${colExpr} AS VARCHAR) ${sqlOp} (${literals.join(", ")})`;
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
  const startKey = canonicalTableName(startTable);
  const parent = new Map<string, string | null>([[startKey, null]]);
  const edgeToParent = new Map<string, Relationship>();
  const stack = [startKey];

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
  tableKey: string;
  tableName: string;
  directRules: RlsRule[];
  children: Map<string, { edge: Relationship; node: PolicyTreeNode }>;
}

export async function getValidatedTableColumns(
  db: FairBIDatabase,
  tableName: string,
  colsCache: Map<string, Map<string, string>>,
  errorStatus: 400 | 403 = 403
): Promise<Map<string, string>> {
  if (!isPolicyIdentifier(tableName)) {
    throw new HttpError(errorStatus, errorStatus === 403 ? NO_POLICY_ERROR : "Table is unavailable.");
  }
  const tableKey = canonicalTableName(tableName);
  const cached = colsCache.get(tableKey);
  if (cached) return cached;
  const cols = await db.describeTable(tableName).catch(() => {
    throw new HttpError(errorStatus, errorStatus === 403 ? NO_POLICY_ERROR : "Table is unavailable.");
  });
  const map = new Map(cols.map((col) => [col.name, col.type]));
  colsCache.set(tableKey, map);
  return map;
}

/**
 * Composes a single conjunctive SQL predicate for `targetTable` enforcing EVERY
 * rule in `rlsRules` that lies within `targetTable`'s semantic relationship
 * component, while still structurally validating every rule in `rlsRules` and
 * failing closed when no rule covers `targetTable`'s component.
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
  colsCache = new Map<string, Map<string, string>>()
): Promise<string> {
  if (!Array.isArray(rlsRules) || rlsRules.length === 0) {
    throw new HttpError(403, NO_POLICY_ERROR);
  }
  if (!isPolicyIdentifier(targetTable)) {
    throw new HttpError(403, NO_POLICY_ERROR);
  }

  const targetKey = canonicalTableName(targetTable);
  const rulesByTable = new Map<string, RlsRule[]>();
  for (const rule of rlsRules) {
    assertValidRuleShape(rule);
    const tableKey = canonicalTableName(rule.tableName);
    let list = rulesByTable.get(tableKey);
    if (!list) {
      list = [];
      rulesByTable.set(tableKey, list);
    }
    list.push(rule);
  }

  const root: PolicyTreeNode = {
    tableKey: targetKey,
    tableName: targetTable,
    directRules: rulesByTable.get(targetKey) ?? [],
    children: new Map(),
  };

  // Only rules whose tables are reachable in the queried table's semantic
  // relationship component apply to this query. Disconnected rule tables (for
  // example, a role covering two unrelated datasets) must not make every query
  // unusable, while a component without any rule still fails closed.
  const { parent, edgeToParent } = buildValidatedComponentTree(graph, targetKey);
  const relevantRuleTables = [...rulesByTable.keys()].filter((tableKey) => parent.has(tableKey));
  if (relevantRuleTables.length === 0) {
    throw new HttpError(403, NO_POLICY_ERROR);
  }

  for (const policyTableKey of relevantRuleTables) {
    if (policyTableKey === targetKey) continue;
    const tableRules = rulesByTable.get(policyTableKey)!;

    const pathTables: string[] = [];
    let cursor: string | null = policyTableKey;
    while (cursor !== null && cursor !== targetKey) {
      pathTables.push(cursor);
      cursor = parent.get(cursor) ?? null;
    }
    if (cursor !== targetKey) {
      throw new HttpError(403, NO_POLICY_ERROR);
    }
    pathTables.reverse();

    let currentNode = root;
    for (const nextTableKey of pathTables) {
      let childEntry = currentNode.children.get(nextTableKey);
      if (!childEntry) {
        const edge = edgeToParent.get(nextTableKey);
        if (!edge) {
          throw new HttpError(403, AMBIGUOUS_REL_ERROR);
        }
        childEntry = {
          edge,
          node: {
            tableKey: nextTableKey,
            tableName: nextTableKey,
            directRules: [],
            children: new Map(),
          },
        };
        currentNode.children.set(nextTableKey, childEntry);
      }
      currentNode = childEntry.node;
    }
    currentNode.directRules = tableRules;
  }

  const renderNode = async (node: PolicyTreeNode): Promise<string> => {
    const nodeCols = await getValidatedTableColumns(db, node.tableName, colsCache, 403);
    const clauses: string[] = [];

    for (const rule of node.directRules) {
      if (!nodeCols.has(rule.column)) {
        throw new HttpError(403, NO_POLICY_ERROR);
      }
      clauses.push(compileRulePredicate(rule, node.tableName, nodeCols.get(rule.column)));
    }

    for (const { edge, node: childNode } of node.children.values()) {
      const fromIsNode = canonicalTableName(edge.fromTable) === node.tableKey;
      const localCol = fromIsNode ? edge.fromColumn : edge.toColumn;
      const foreignCol = fromIsNode ? edge.toColumn : edge.fromColumn;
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
