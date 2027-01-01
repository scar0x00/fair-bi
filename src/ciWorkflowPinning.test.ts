import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const WORKFLOWS_DIR = path.resolve(__dirname, "../.github/workflows");
const USES_LINE_PATTERN = /^\s*(?:-\s+)?uses:\s*(.+?)\s*$/;
const PINNED_ACTION_PATTERN =
  /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[^@\s]+)?@[0-9a-f]{40} # v\d+\.\d+\.\d+$/;

describe("CI workflow action pinning", () => {
  const workflowFiles = readdirSync(WORKFLOWS_DIR).filter((file) =>
    /\.ya?ml$/.test(file),
  );

  test("finds workflow files", () => {
    expect(workflowFiles.length).toBeGreaterThan(0);
  });

  for (const file of workflowFiles) {
    test(`${file} pins every action to a full commit SHA with a version comment`, () => {
      const contents = readFileSync(path.join(WORKFLOWS_DIR, file), "utf8");
      const usesValues = contents
        .split(/\r?\n/)
        .map((line) => line.match(USES_LINE_PATTERN)?.[1])
        .filter((value): value is string => value !== undefined);

      expect(usesValues.length).toBeGreaterThan(0);
      for (const value of usesValues) {
        expect(value).toMatch(PINNED_ACTION_PATTERN);
      }
    });
  }

  test("ci.yml preserves read-only permissions", () => {
    const contents = readFileSync(path.join(WORKFLOWS_DIR, "ci.yml"), "utf8");
    expect(contents).toMatch(/^permissions:\r?\n\s+contents:\s*read\s*$/m);
    expect(contents).not.toMatch(/^permissions:\s*write-all\s*$/m);
  });
});
