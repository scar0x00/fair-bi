import { describe, expect, test } from "bun:test";
import type { TsQuery } from "@shared/types";
import {
  buildQueryPayload,
  getVisibleQueries,
  isDraftSyncedWithQuery,
  pruneDeletedIds,
  prunePendingQueries,
  resolveActiveDraft,
  resolveActiveQuery,
  resolveQueryCode,
  shouldSyncExternalEditorCode,
  type QueryDraft,
} from "./tsQueryStudioState";

function makeQuery(overrides: Partial<TsQuery> & { id: string }): TsQuery {
  return {
    name: `Query ${overrides.id}`,
    description: "",
    targetTable: `tbl_${overrides.id}`,
    code: `export default async function query() { return [{ id: "${overrides.id}" }]; }`,
    paramsJson: "{}",
    lastRunAt: null,
    lastDurationMs: null,
    lastRowCount: null,
    lastStatus: "idle",
    lastError: null,
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("TsQueryStudio state synchronization (issue #18)", () => {
  const qA = makeQuery({ id: "qA", name: "Sales", targetTable: "sales_enriched", paramsJson: '{"region":"US"}' });
  const qB = makeQuery({ id: "qB", name: "Monthly", targetTable: "monthly_performance" });
  const qC = makeQuery({ id: "qC", name: "Channel", targetTable: "channel_roi" });

  test("resolves the first query and its draft immediately on initial load", () => {
    const active = resolveActiveQuery([qA, qB, qC], "");
    expect(active?.id).toBe("qA");

    const draft = resolveActiveDraft(active, null);
    expect(draft).toEqual({
      queryId: "qA",
      name: "Sales",
      targetTable: "sales_enriched",
      code: qA.code,
      paramsJson: '{"region":"US"}',
    });
  });

  test("returns null active query and null draft for empty query list", () => {
    const active = resolveActiveQuery([], "");
    expect(active).toBeNull();
    expect(resolveActiveDraft(active, null)).toBeNull();
  });

  test("never leaks previous query draft fields or editor doc on A -> B -> C switch", () => {
    const editedADraft: QueryDraft = {
      queryId: "qA",
      name: "Edited Sales",
      targetTable: "sales_edited",
      code: "/* edited A */",
      paramsJson: '{"edited":true}',
    };

    // Immediately upon switching to qB while draft and editor still belong to qA
    const activeB = resolveActiveQuery([qA, qB, qC], "qB")!;
    expect(activeB.id).toBe("qB");
    expect(resolveActiveDraft(activeB, editedADraft)).toEqual({
      queryId: "qB",
      name: qB.name,
      targetTable: qB.targetTable,
      code: qB.code,
      paramsJson: "{}",
    });
    expect(resolveQueryCode(activeB, editedADraft, editedADraft.code, "qA")).toBe(qB.code);
    expect(buildQueryPayload(activeB, editedADraft, editedADraft.code, "qA")).toEqual({
      name: qB.name,
      targetTable: qB.targetTable,
      code: qB.code,
      paramsJson: "{}",
    });

    // Switch to qC while editor still belongs to qB
    const activeC = resolveActiveQuery([qA, qB, qC], "qC")!;
    expect(buildQueryPayload(activeC, editedADraft, qB.code, "qB")).toEqual({
      name: qC.name,
      targetTable: qC.targetTable,
      code: qC.code,
      paramsJson: "{}",
    });
  });

  test("prefers live CodeMirror doc when editorQueryId matches the active query", () => {
    const draftA: QueryDraft = {
      queryId: "qA",
      name: "Sales",
      targetTable: "sales_enriched",
      code: "/* stale draft */",
      paramsJson: "{}",
    };
    const payload = buildQueryPayload(qA, draftA, "/* live cm doc */", "qA");
    expect(payload.code).toBe("/* live cm doc */");
    expect(payload.name).toBe("Sales");
    expect(payload.targetTable).toBe("sales_enriched");
  });

  test("exposes newly created starter template queries immediately before parent queries refresh", () => {
    const templateQuery = makeQuery({
      id: "qTpl",
      name: "Regional Segment Summary",
      targetTable: "regional_segment_summary",
      code: "export default async function query() { return [{ ok: true }]; }",
    });
    const secondTemplate = makeQuery({
      id: "qTpl2",
      name: "Rolling 3-Month Moving Avg",
      targetTable: "rolling_revenue_3m",
      code: "export default async function query() { return [{ ok: 2 }]; }",
    });

    const visible = getVisibleQueries([qA, qB], [templateQuery, secondTemplate], []);
    expect(visible.map((q) => q.id)).toEqual(["qA", "qB", "qTpl", "qTpl2"]);

    const active = resolveActiveQuery(visible, "qTpl")!;
    expect(active.id).toBe("qTpl");
    expect(buildQueryPayload(active, null, qA.code, "qA")).toEqual({
      name: "Regional Segment Summary",
      targetTable: "regional_segment_summary",
      code: templateQuery.code,
      paramsJson: "{}",
    });

    // No duplicate when parent list catches up partially or fully
    const deduped = getVisibleQueries([qA, qB, templateQuery], [templateQuery, secondTemplate], []);
    expect(deduped.map((q) => q.id)).toEqual(["qA", "qB", "qTpl", "qTpl2"]);
    expect(prunePendingQueries([templateQuery, secondTemplate], [qA, qB, templateQuery]).map((q) => q.id)).toEqual([
      "qTpl2",
    ]);
  });

  test("handles deleting active query, non-active query, pending query, and last remaining query", () => {
    // Deleting active query qA falls back to qB even before parent list refreshes
    const afterDeleteA = getVisibleQueries([qA, qB, qC], [], ["qA"]);
    expect(afterDeleteA.map((q) => q.id)).toEqual(["qB", "qC"]);
    expect(resolveActiveQuery(afterDeleteA, "qA")?.id).toBe("qB");

    // Deleting non-active query qB preserves active query qA
    const afterDeleteB = getVisibleQueries([qA, qB, qC], [], ["qB"]);
    expect(resolveActiveQuery(afterDeleteB, "qA")?.id).toBe("qA");

    // Deleting a freshly created query before stale parent refresh arrives keeps it hidden until next clean refresh
    const fresh = makeQuery({ id: "qFresh" });
    const deletedIds = ["qFresh"];
    const staleParentRefresh = [qA, qB, fresh];
    expect(getVisibleQueries(staleParentRefresh, [], deletedIds).map((q) => q.id)).toEqual(["qA", "qB"]);
    expect(pruneDeletedIds(deletedIds, staleParentRefresh)).toEqual(["qFresh"]);
    expect(pruneDeletedIds(deletedIds, [qA, qB])).toEqual([]);

    // Deleting the last query returns null active query
    const afterDeleteLast = getVisibleQueries([qA], [], ["qA"]);
    expect(afterDeleteLast).toEqual([]);
    expect(resolveActiveQuery(afterDeleteLast, "qA")).toBeNull();
  });

  test("falls back to first available query if selectedId disappears externally", () => {
    const active = resolveActiveQuery([qB, qC], "qA");
    expect(active?.id).toBe("qB");
  });

  test("reconciles saved drafts and syncs external activeQuery.code updates only when clean", () => {
    const updatedQA = makeQuery({
      ...qA,
      code: "export default async function query() { return [{ version: 2 }]; }",
    });
    const savedDraft: QueryDraft = {
      queryId: "qA",
      name: updatedQA.name,
      targetTable: updatedQA.targetTable,
      code: updatedQA.code,
      paramsJson: updatedQA.paramsJson,
    };

    expect(isDraftSyncedWithQuery(savedDraft, updatedQA)).toBe(true);
    expect(isDraftSyncedWithQuery({ ...savedDraft, code: "/* unsaved */" }, updatedQA)).toBe(false);
    expect(isDraftSyncedWithQuery(savedDraft, qB)).toBe(false);

    // Clean editor (draft === null) should sync when external code updates for the active query
    expect(shouldSyncExternalEditorCode(updatedQA, null, qA.code, "qA")).toBe(true);
    // Already matching code does not trigger redundant setState
    expect(shouldSyncExternalEditorCode(updatedQA, null, updatedQA.code, "qA")).toBe(false);
    // Unsaved draft protects local edits from external overwrite
    expect(shouldSyncExternalEditorCode(updatedQA, { ...savedDraft, code: "/* local */" }, "/* local */", "qA")).toBe(
      false
    );
    // Mismatched editorQueryId is handled by the query-switch effect instead
    expect(shouldSyncExternalEditorCode(updatedQA, null, qB.code, "qB")).toBe(false);
  });
});
