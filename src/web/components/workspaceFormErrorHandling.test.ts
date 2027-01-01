import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const MUTATING_API_METHOD = /^(create|update|delete|evaluate|sync|import|save)[A-Z]/;

const workspaceFiles = [
  "ModelWorkspace.tsx",
  "SecurityWorkspace.tsx",
  "AutomationWorkspace.tsx",
  "DataExplorer.tsx",
];

function findUnprotectedMutations(filePath: string): string[] {
  const source = readFileSync(filePath, "utf8");
  const sourceFile = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  const findings: string[] = [];

  function visit(node: ts.Node, insideTryWithCatch: boolean) {
    if (ts.isTryStatement(node)) {
      const tryBlockProtected = insideTryWithCatch || Boolean(node.catchClause);
      visit(node.tryBlock, tryBlockProtected);
      if (node.catchClause) visit(node.catchClause, insideTryWithCatch);
      if (node.finallyBlock) visit(node.finallyBlock, insideTryWithCatch);
      return;
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "api" &&
      MUTATING_API_METHOD.test(node.expression.name.text) &&
      !insideTryWithCatch
    ) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      findings.push(`${path.basename(filePath)}:${line + 1} api.${node.expression.name.text}`);
    }
    ts.forEachChild(node, (child) => visit(child, insideTryWithCatch));
  }

  visit(sourceFile, false);
  return findings;
}

describe("workspace form error handling (issue #19)", () => {
  for (const file of workspaceFiles) {
    test(`${file} wraps every mutating API call in try/catch`, () => {
      const filePath = path.join(import.meta.dir, file);
      expect(findUnprotectedMutations(filePath)).toEqual([]);
    });
  }
});
