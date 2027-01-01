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
  pendingQueries: readonly TsQuery[] = [],
  deletedIds: readonly string[] = []
): TsQuery[] {
  const deleted = new Set(deletedIds);
  const available = queries.filter((q) => !deleted.has(q.id));
  const seen = new Set(available.map((q) => q.id));
  const pendingVisible: TsQuery[] = [];
  for (const pending of pendingQueries) {
    if (!deleted.has(pending.id) && !seen.has(pending.id)) {
      seen.add(pending.id);
      pendingVisible.push(pending);
    }
  }
  return pendingVisible.length > 0 ? [...available, ...pendingVisible] : available;
}

export function prunePendingQueries(
  pendingQueries: readonly TsQuery[],
  queries: readonly TsQuery[]
): TsQuery[] {
  if (pendingQueries.length === 0) return [];
  const queryIds = new Set(queries.map((q) => q.id));
  return pendingQueries.filter((q) => !queryIds.has(q.id));
}

export function pruneDeletedIds(
  deletedIds: readonly string[],
  queries: readonly TsQuery[]
): string[] {
  if (deletedIds.length === 0) return [];
  const queryIds = new Set(queries.map((q) => q.id));
  return deletedIds.filter((id) => queryIds.has(id));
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

export function isDraftSyncedWithQuery(
  draft: QueryDraft | null,
  query: TsQuery | null
): boolean {
  if (!draft || !query || draft.queryId !== query.id) return false;
  return (
    draft.name === query.name &&
    draft.targetTable === query.targetTable &&
    draft.code === query.code &&
    draft.paramsJson === (query.paramsJson || "{}")
  );
}

export function shouldSyncExternalEditorCode(
  activeQuery: TsQuery | null,
  draft: QueryDraft | null,
  editorDoc: string | null,
  editorQueryId: string | null
): boolean {
  if (!activeQuery || draft !== null) return false;
  if (editorDoc === null || editorQueryId !== activeQuery.id) return false;
  return editorDoc !== activeQuery.code;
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
