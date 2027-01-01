import type { DatasetTable, RlsRole, RlsRule } from "@shared/types";

export const MAX_ROLE_RULES = 32;
export const MAX_RULE_VALUES = 200;
export const MAX_ROLE_NAME_LENGTH = 200;
export const MAX_ROLE_DESCRIPTION_LENGTH = 4096;

export const ROLE_OPERATORS: { value: RlsRule["operator"]; label: string }[] = [
  { value: "in", label: "IN" },
  { value: "eq", label: "=" },
  { value: "neq", label: "NOT IN" },
];

export interface RuleDraft {
  tableName: string;
  column: string;
  operator: RlsRule["operator"];
  valuesText: string;
}

export interface RoleFormState {
  editingRoleId: string | null;
  name: string;
  description: string;
  permission: RlsRole["permission"];
  rules: RuleDraft[];
}

export type DatasetSchema = Pick<DatasetTable, "name" | "columns">;

export function parseRuleValues(text: string): string[] {
  return text
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

export function formatRuleValues(values: (string | number)[]): string {
  return values.join(", ");
}

export function ruleDraftFromRule(rule: RlsRule): RuleDraft {
  return {
    tableName: rule.tableName,
    column: rule.column,
    operator: rule.operator,
    valuesText: formatRuleValues(rule.values),
  };
}

export function serializeRuleDraft(draft: RuleDraft): RlsRule {
  return {
    tableName: draft.tableName.trim(),
    column: draft.column.trim(),
    operator: draft.operator,
    values: parseRuleValues(draft.valuesText),
  };
}

export function serializeRuleDrafts(drafts: RuleDraft[]): RlsRule[] {
  return drafts.map(serializeRuleDraft);
}

export function defaultRuleDraft(datasets: DatasetSchema[]): RuleDraft {
  const table = datasets[0];
  return {
    tableName: table?.name ?? "",
    column: table?.columns[0]?.name ?? "",
    operator: "in",
    valuesText: "",
  };
}

function defaultRuleDrafts(datasets: DatasetSchema[]): RuleDraft[] {
  return datasets.length > 0 ? [defaultRuleDraft(datasets)] : [];
}

export function emptyRoleForm(datasets: DatasetSchema[]): RoleFormState {
  return {
    editingRoleId: null,
    name: "",
    description: "",
    permission: "viewer",
    rules: defaultRuleDrafts(datasets),
  };
}

export function roleFormForEdit(role: RlsRole): RoleFormState {
  return {
    editingRoleId: role.id,
    name: role.name,
    description: role.description,
    permission: role.permission,
    rules: role.rules.map(ruleDraftFromRule),
  };
}

export function cancelRoleEdit(datasets: DatasetSchema[]): RoleFormState {
  return emptyRoleForm(datasets);
}

export function addRuleDraft(
  state: RoleFormState,
  datasets: DatasetSchema[],
  draft?: Partial<RuleDraft>
): RoleFormState {
  if (state.rules.length >= MAX_ROLE_RULES) return state;
  return {
    ...state,
    rules: [...state.rules, { ...defaultRuleDraft(datasets), ...draft }],
  };
}

export function updateRuleDraft(
  state: RoleFormState,
  index: number,
  patch: Partial<RuleDraft>
): RoleFormState {
  if (index < 0 || index >= state.rules.length) return state;
  return {
    ...state,
    rules: state.rules.map((rule, current) => (current === index ? { ...rule, ...patch } : rule)),
  };
}

export function changeRuleTable(
  state: RoleFormState,
  index: number,
  tableName: string,
  datasets: DatasetSchema[]
): RoleFormState {
  const column = datasets.find((dataset) => dataset.name === tableName)?.columns[0]?.name ?? "";
  return updateRuleDraft(state, index, { tableName, column });
}

export function removeRuleDraft(state: RoleFormState, index: number): RoleFormState {
  if (index < 0 || index >= state.rules.length) return state;
  return {
    ...state,
    rules: state.rules.filter((_, current) => current !== index),
  };
}

/**
 * Mirrors the server's Zod schema while surfacing a clear user-facing message.
 * Empty rules and empty value lists are permitted by the backend and fail
 * closed (all rows denied), so they are allowed here as well.
 */
export function validateRoleForm(state: RoleFormState): string | null {
  const name = state.name.trim();
  if (!name) return "Role name is required.";
  if (name.length > MAX_ROLE_NAME_LENGTH) {
    return `Role name must be ${MAX_ROLE_NAME_LENGTH} characters or fewer.`;
  }
  if (state.description.trim().length > MAX_ROLE_DESCRIPTION_LENGTH) {
    return `Description must be ${MAX_ROLE_DESCRIPTION_LENGTH} characters or fewer.`;
  }
  if (state.rules.length > MAX_ROLE_RULES) {
    return `A role can have at most ${MAX_ROLE_RULES} rules.`;
  }
  for (let index = 0; index < state.rules.length; index += 1) {
    const rule = state.rules[index];
    if (!rule.tableName.trim()) return `Rule ${index + 1}: choose a table.`;
    if (!rule.column.trim()) return `Rule ${index + 1}: choose a column.`;
    if (rule.operator !== "eq" && rule.operator !== "in" && rule.operator !== "neq") {
      return `Rule ${index + 1}: choose a valid operator.`;
    }
    if (parseRuleValues(rule.valuesText).length > MAX_RULE_VALUES) {
      return `Rule ${index + 1}: at most ${MAX_RULE_VALUES} values are allowed.`;
    }
  }
  return null;
}

export function roleFormPayload(state: RoleFormState): {
  name: string;
  description: string;
  permission: RlsRole["permission"];
  rules: RlsRule[];
} {
  return {
    name: state.name.trim(),
    description: state.description.trim(),
    permission: state.permission,
    rules: serializeRuleDrafts(state.rules),
  };
}
