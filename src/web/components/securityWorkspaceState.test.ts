import { describe, expect, test } from "bun:test";
import type { DatasetTable, RlsRole } from "@shared/types";
import {
  MAX_ROLE_RULES,
  addRuleDraft,
  cancelRoleEdit,
  changeRuleTable,
  emptyRoleForm,
  formatRuleValues,
  parseRuleValues,
  removeRuleDraft,
  roleFormForEdit,
  roleFormPayload,
  ruleDraftFromRule,
  serializeRuleDraft,
  updateRuleDraft,
  validateRoleForm,
} from "./securityWorkspaceState";

const datasets: Pick<DatasetTable, "name" | "columns">[] = [
  {
    name: "sales_enriched",
    columns: [
      { name: "region", type: "VARCHAR" },
      { name: "segment", type: "VARCHAR" },
    ],
  },
  {
    name: "accounts",
    columns: [
      { name: "owner", type: "VARCHAR" },
      { name: "tier", type: "VARCHAR" },
    ],
  },
];

const role: RlsRole = {
  id: "role_apac",
  name: "APAC Sales",
  description: "APAC only",
  permission: "editor",
  rules: [
    { tableName: "sales_enriched", column: "region", operator: "in", values: ["APAC", "Japan"] },
    { tableName: "accounts", column: "tier", operator: "neq", values: ["Internal"] },
  ],
  createdAt: "2026-01-01T00:00:00.000Z",
};

describe("security workspace role form state (issue #24)", () => {
  test("defaults to the first dataset table and column", () => {
    const form = emptyRoleForm(datasets);
    expect(form.editingRoleId).toBeNull();
    expect(form.permission).toBe("viewer");
    expect(form.rules).toEqual([
      { tableName: "sales_enriched", column: "region", operator: "in", valuesText: "" },
    ]);
  });

  test("handles no datasets without inventing a table", () => {
    expect(emptyRoleForm([]).rules).toEqual([]);
  });

  test("parses and formats comma-separated rule values", () => {
    expect(parseRuleValues(" Europe,  APAC ,, Japan ")).toEqual(["Europe", "APAC", "Japan"]);
    expect(formatRuleValues(["EU", 12])).toBe("EU, 12");
    expect(parseRuleValues("   ")).toEqual([]);
  });

  test("serializes drafts to backend rule shape", () => {
    expect(
      serializeRuleDraft({
        tableName: " accounts ",
        column: " tier ",
        operator: "neq",
        valuesText: "Internal, Partner",
      })
    ).toEqual({
      tableName: "accounts",
      column: "tier",
      operator: "neq",
      values: ["Internal", "Partner"],
    });
  });

  test("adds, updates, and removes multiple rules", () => {
    let form = emptyRoleForm(datasets);
    expect(form.rules).toHaveLength(1);

    form = addRuleDraft(form, datasets);
    expect(form.rules).toHaveLength(2);
    expect(form.rules[1]).toEqual({ tableName: "sales_enriched", column: "region", operator: "in", valuesText: "" });

    form = updateRuleDraft(form, 1, { operator: "eq", valuesText: "Enterprise" });
    expect(form.rules[1]).toEqual({
      tableName: "sales_enriched",
      column: "region",
      operator: "eq",
      valuesText: "Enterprise",
    });

    form = changeRuleTable(form, 1, "accounts", datasets);
    expect(form.rules[1]).toEqual({
      tableName: "accounts",
      column: "owner",
      operator: "eq",
      valuesText: "Enterprise",
    });

    form = removeRuleDraft(form, 0);
    expect(form.rules).toEqual([
      { tableName: "accounts", column: "owner", operator: "eq", valuesText: "Enterprise" },
    ]);

    expect(removeRuleDraft(form, 99)).toBe(form);
    expect(updateRuleDraft(form, -1, { valuesText: "ignored" })).toBe(form);
  });

  test("caps the number of rules at the backend limit", () => {
    let form = emptyRoleForm(datasets);
    form = { ...form, rules: Array.from({ length: MAX_ROLE_RULES }, () => ruleDraftFromRule(role.rules[0])) };
    expect(addRuleDraft(form, datasets)).toBe(form);
  });

  test("loads an existing role into edit mode and cancels cleanly", () => {
    const editing = roleFormForEdit(role);
    expect(editing).toEqual({
      editingRoleId: "role_apac",
      name: "APAC Sales",
      description: "APAC only",
      permission: "editor",
      rules: [
        { tableName: "sales_enriched", column: "region", operator: "in", valuesText: "APAC, Japan" },
        { tableName: "accounts", column: "tier", operator: "neq", valuesText: "Internal" },
      ],
    });
    expect(roleFormPayload(editing)).toEqual({
      name: "APAC Sales",
      description: "APAC only",
      permission: "editor",
      rules: role.rules,
    });

    const cancelled = cancelRoleEdit(datasets);
    expect(cancelled.editingRoleId).toBeNull();
    expect(cancelled.name).toBe("");
    expect(cancelled.description).toBe("");
    expect(cancelled.rules).toEqual([
      { tableName: "sales_enriched", column: "region", operator: "in", valuesText: "" },
    ]);
  });

  test("validates names and rule identifiers while allowing fail-closed empty rules and values", () => {
    expect(validateRoleForm(emptyRoleForm(datasets))).toBe("Role name is required.");
    expect(validateRoleForm({ ...emptyRoleForm(datasets), name: "  " })).toBe("Role name is required.");
    expect(validateRoleForm({ ...emptyRoleForm(datasets), name: "x".repeat(201) })).toContain("200");

    const named = { ...emptyRoleForm(datasets), name: "EU" };
    // Empty values are allowed by the backend and compile to a fail-closed predicate.
    expect(validateRoleForm(named)).toBeNull();
    // A role with no rules at all is also allowed by the backend and fails closed.
    expect(validateRoleForm({ ...named, rules: [] })).toBeNull();

    expect(validateRoleForm({ ...named, rules: [{ tableName: "", column: "region", operator: "in", valuesText: "EU" }] }))
      .toBe("Rule 1: choose a table.");
    expect(validateRoleForm({ ...named, rules: [{ tableName: "sales_enriched", column: "", operator: "in", valuesText: "EU" }] }))
      .toBe("Rule 1: choose a column.");
    expect(
      validateRoleForm({
        ...named,
        rules: [
          { tableName: "sales_enriched", column: "region", operator: "in", valuesText: "EU" },
          { tableName: "", column: "owner", operator: "eq", valuesText: "a" },
        ],
      })
    ).toBe("Rule 2: choose a table.");
  });
});
