import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const MUTATING_API_METHOD = /^(create|update|delete|evaluate|sync|import|save|run)[A-Z]/;
// Surfacing the error to the user: a toast, or an inline error state (e.g. the SQL inspector).
const FEEDBACK_CALL = /^(onNotify|set\w*Error)$/;
const LIST_REFRESH_CALL = /^load\w*$/;

const workspaceFiles = [
  "ModelWorkspace.tsx",
  "SecurityWorkspace.tsx",
  "AutomationWorkspace.tsx",
  "DataExplorer.tsx",
];

function parse(filePath: string, source = readFileSync(filePath, "utf8")) {
  return ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function isMutatingApiCall(node: ts.Node): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === "api" &&
    MUTATING_API_METHOD.test(node.expression.name.text)
  );
}

function calledIdentifier(node: ts.Node): string | null {
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) ? node.expression.text : null;
}

function some(node: ts.Node, predicate: (n: ts.Node) => boolean): boolean {
  if (predicate(node)) return true;
  return Boolean(ts.forEachChild(node, (child) => (some(child, predicate) ? true : undefined)));
}

function where(sourceFile: ts.SourceFile, node: ts.Node, label: string) {
  const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return `${path.basename(sourceFile.fileName)}:${line + 1} ${label}`;
}

/** Mutating `api.*` calls that are not inside a `try` with a `catch`. */
function findUnprotectedMutations(sourceFile: ts.SourceFile): string[] {
  const findings: string[] = [];
  function visit(node: ts.Node, insideTryWithCatch: boolean) {
    if (ts.isTryStatement(node)) {
      visit(node.tryBlock, insideTryWithCatch || Boolean(node.catchClause));
      if (node.catchClause) visit(node.catchClause, insideTryWithCatch);
      if (node.finallyBlock) visit(node.finallyBlock, insideTryWithCatch);
      return;
    }
    if (isMutatingApiCall(node) && !insideTryWithCatch) {
      findings.push(where(sourceFile, node, `api.${(node.expression as ts.PropertyAccessExpression).name.text}`));
    }
    ts.forEachChild(node, (child) => visit(child, insideTryWithCatch));
  }
  visit(sourceFile, false);
  return findings;
}

/**
 * For every try/catch guarding a mutating call:
 * - the catch must surface feedback (not swallow the error silently);
 * - a bare `await load*()` list refresh in the try block must not be able to
 *   turn a successful mutation into a reported failure.
 */
function findMisleadingHandlers(sourceFile: ts.SourceFile): string[] {
  const findings: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isTryStatement(node) && node.catchClause && some(node.tryBlock, isMutatingApiCall)) {
      if (!some(node.catchClause, (n) => FEEDBACK_CALL.test(calledIdentifier(n) ?? ""))) {
        findings.push(where(sourceFile, node.catchClause, "catch swallows mutation error without feedback"));
      }
      const checkRefreshes = (n: ts.Node) => {
        // A nested try/catch deliberately isolates its own failures.
        if (ts.isTryStatement(n) && n.catchClause) return;
        if (ts.isAwaitExpression(n) && LIST_REFRESH_CALL.test(calledIdentifier(n.expression) ?? "")) {
          findings.push(where(sourceFile, n, "unguarded list refresh reported as mutation failure"));
        }
        ts.forEachChild(n, checkRefreshes);
      };
      ts.forEachChild(node.tryBlock, checkRefreshes);
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return findings;
}

describe("workspace form error handling (issue #19)", () => {
  for (const file of workspaceFiles) {
    const sourceFile = parse(path.join(import.meta.dir, file));

    test(`${file} wraps every mutating API call in try/catch`, () => {
      expect(findUnprotectedMutations(sourceFile)).toEqual([]);
    });

    test(`${file} surfaces mutation errors without misreporting refresh failures`, () => {
      expect(findMisleadingHandlers(sourceFile)).toEqual([]);
    });
  }

  test("the guard rules flag the failure modes they are meant to catch", () => {
    const bad = parse(
      "Bad.tsx",
      `async function unprotected() { await api.createThing({}); }
       async function silent() { try { await api.deleteThing("x"); } catch {} }
       async function misleading() {
         try { await api.createThing({}); await load(); onNotify("ok"); }
         catch (err) { onNotify("Failed"); }
       }
       async function good() {
         try { await api.createThing({}); await load().catch(() => {}); onNotify("ok"); }
         catch (err) { onNotify("Failed"); }
       }`
    );
    expect(findUnprotectedMutations(bad)).toEqual(["Bad.tsx:1 api.createThing"]);
    expect(findMisleadingHandlers(bad)).toEqual([
      "Bad.tsx:2 catch swallows mutation error without feedback",
      "Bad.tsx:4 unguarded list refresh reported as mutation failure",
    ]);
  });
});
