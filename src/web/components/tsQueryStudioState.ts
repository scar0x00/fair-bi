import type { TsQuery } from "@shared/types";

export interface QueryDraft {
  queryId: string;
  name: string;
  targetTable: string;
  code: string;
  paramsJson: string;
}

export function getVisibleQueries(
  queries: readonly TsQuery[],
  pendingQuery: TsQuery | null = null,
  deletedIds: readonly string[] = []
): TsQuery[] {
  const deleted = new Set(deletedIds);
  const available = queries.filter((q) => !deleted.has(q.id));
  if (
    pendingQuery &&
    !deleted.has(pendingQuery.id) &&
    !available.some((q) => q.id === pendingQuery.id)
  ) {
    return [...available, pendingQuery];
  }
  return available;
}

export function resolveActiveQuery(
  visibleQueries: readonly TsQuery[],
  selectedId: string
): TsQuery | null {
  if (visibleQueries.length === 0) return null;
  return visibleQueries.find((q) => q.id === selectedId) ?? visibleQueries[0];
}

export function createDraftFromQuery(query: TsQuery): QueryDraft {
  return {
    queryId: query.id,
    name: query.name,
    targetTable: query.targetTable,
    code: query.code,
    paramsJson: query.paramsJson || "{}",
  };
}

export function resolveActiveDraft(
  activeQuery: TsQuery | null,
  draft: QueryDraft | null
): QueryDraft | null {
  if (!activeQuery) return null;
  if (draft && draft.queryId === activeQuery.id) return draft;
  return createDraftFromQuery(activeQuery);
}

export function resolveQueryCode(
  activeQuery: TsQuery,
  draft: QueryDraft | null,
  editorDoc: string | null,
  editorQueryId: string | null
): string {
  if (editorDoc !== null && editorQueryId === activeQuery.id) {
    return editorDoc;
  }
  return resolveActiveDraft(activeQuery, draft)!.code;
}

export function buildQueryPayload(
  activeQuery: TsQuery,
  draft: QueryDraft | null,
  editorDoc: string | null,
  editorQueryId: string | null
): {
  name: string;
  targetTable: string;
  code: string;
  paramsJson: string;
} {
  const activeDraft = resolveActiveDraft(activeQuery, draft)!;
  return {
    name: activeDraft.name,
    targetTable: activeDraft.targetTable,
    code: resolveQueryCode(activeQuery, draft, editorDoc, editorQueryId),
    paramsJson: activeDraft.paramsJson,
  };
}
