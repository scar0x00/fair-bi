import { useEffect, useRef, useState } from "react";
import { Code, Copy, ExternalLink, Eye, Lock, Pencil, Plus, Share2, Shield, Trash2, X } from "lucide-react";
import type { CreatedEmbedLink, DatasetTable, EmbedLink, Report, RlsRole } from "@shared/types";
import { api } from "@web/lib/api";
import { errorMessage } from "@web/lib/errors";
import type { NotifyFn } from "@web/lib/toast";
import { ConfirmButton } from "./ConfirmButton";
import {
  MAX_ROLE_RULES,
  ROLE_OPERATORS,
  addRuleDraft,
  cancelRoleEdit,
  changeRuleTable,
  emptyRoleForm,
  parseRuleValues,
  removeRuleDraft,
  roleFormForEdit,
  roleFormPayload,
  updateRuleDraft,
  validateRoleForm,
  type RoleFormState,
} from "./securityWorkspaceState";

interface SecurityWorkspaceProps {
  datasets: DatasetTable[];
  reports: Report[];
  roles: RlsRole[];
  activeRoleId: string | null;
  onSelectPreviewRole: (roleId: string | null) => void;
  onSecurityChanged: () => void;
  onNotify: NotifyFn;
}

export function SecurityWorkspace({
  datasets,
  reports,
  roles,
  activeRoleId,
  onSelectPreviewRole,
  onSecurityChanged,
  onNotify,
}: SecurityWorkspaceProps) {
  const [embeds, setEmbeds] = useState<EmbedLink[]>([]);
  const [embedsError, setEmbedsError] = useState<string | null>(null);
  const [createdEmbed, setCreatedEmbed] = useState<CreatedEmbedLink | null>(null);
  const [savingRole, setSavingRole] = useState(false);
  const [roleForm, setRoleForm] = useState<RoleFormState>(() => emptyRoleForm(datasets));
  const [roleFormError, setRoleFormError] = useState<string | null>(null);
  const [creatingEmbed, setCreatingEmbed] = useState(false);
  const datasetsReady = useRef(datasets.length > 0);

  // New Embed form
  const [embName, setEmbName] = useState("");
  const [selectedReportId, setSelectedReportId] = useState("");
  const [embRoleId, setEmbRoleId] = useState("");
  const [embDays, setEmbDays] = useState("30");
  const [embAllowFilters, setEmbAllowFilters] = useState(true);
  const embedRequestId = useRef(0);
  const reportsById = new Map(reports.map((report) => [report.id, report]));
  const embedReport = reportsById.get(selectedReportId) ?? reports[0];
  const visibleEmbeds = embeds.filter((embed) => reportsById.has(embed.reportId));
  const createdEmbedUrl = createdEmbed
    ? `${window.location.origin}/embed/${encodeURIComponent(createdEmbed.token)}`
    : "";

  const loadEmbeds = async () => {
    const requestId = ++embedRequestId.current;
    const res = await api.listEmbeds();
    if (requestId === embedRequestId.current) {
      setEmbeds(res.embeds);
      setEmbedsError(null);
      setCreatedEmbed((current) =>
        current && res.embeds.some((embed) => embed.id === current.id) ? current : null
      );
    }
  };

  useEffect(() => {
    setCreatedEmbed((current) => (current && reports.some((report) => report.id === current.reportId) ? current : null));
    loadEmbeds().catch((err) => {
      setEmbedsError(errorMessage(err, "Failed to load signed embed links."));
    });
  }, [reports]);

  useEffect(() => {
    setCreatedEmbed((current) =>
      current && (!current.roleId || roles.some((role) => role.id === current.roleId)) ? current : null
    );
    setEmbRoleId((current) => (current && roles.some((role) => role.id === current) ? current : ""));
    if (roleForm.editingRoleId && !roles.some((role) => role.id === roleForm.editingRoleId)) {
      setRoleForm(cancelRoleEdit(datasets));
      setRoleFormError(null);
    }
  }, [roles, datasets, roleForm.editingRoleId]);

  useEffect(() => {
    if (datasetsReady.current || datasets.length === 0) return;
    datasetsReady.current = true;
    setRoleForm((current) =>
      !current.editingRoleId && !current.name && current.rules.length === 0
        ? emptyRoleForm(datasets)
        : current
    );
  }, [datasets]);

  const handleSaveRole = async () => {
    if (savingRole) return;
    const validationError = validateRoleForm(roleForm);
    if (validationError) {
      setRoleFormError(validationError);
      onNotify(validationError, "error");
      return;
    }
    setSavingRole(true);
    setRoleFormError(null);
    const payload = roleFormPayload(roleForm);
    try {
      if (roleForm.editingRoleId) {
        const { role } = await api.updateRole(roleForm.editingRoleId, payload);
        onNotify(`Updated role "${role.name}"`, "success");
      } else {
        const { role } = await api.createRole(payload);
        onNotify(`Created RLS role "${role.name}"`, "success");
      }
      setRoleForm(emptyRoleForm(datasets));
      onSecurityChanged();
    } catch (err) {
      onNotify(errorMessage(err, roleForm.editingRoleId ? "Failed to update role" : "Failed to create role"), "error");
    } finally {
      setSavingRole(false);
    }
  };

  const handleEditRole = (role: RlsRole) => {
    setRoleForm(roleFormForEdit(role));
    setRoleFormError(null);
    onNotify(`Editing role "${role.name}"`, "info");
  };

  const handleCancelEdit = () => {
    setRoleForm(cancelRoleEdit(datasets));
    setRoleFormError(null);
  };

  const handleCreateEmbed = async () => {
    if (creatingEmbed || !embedReport) return;
    setCreatingEmbed(true);
    try {
      const { embed } = await api.createEmbed({
        name: embName.trim() || `${embedReport.name} Embed`,
        reportId: embedReport.id,
        roleId: embRoleId || null,
        allowFilters: embAllowFilters,
        expiresInDays: Number(embDays) > 0 ? Number(embDays) : null,
      });
      setCreatedEmbed(embed);
      setEmbName("");
      try {
        await loadEmbeds();
      } catch {
        // The embed was created; a list refresh failure should not imply creation failed.
      }
      onNotify(embAllowFilters ? "Created signed embed link" : "Created locked embed link", "success");
    } catch (err) {
      onNotify(errorMessage(err, "Failed to create embed link"), "error");
    } finally {
      setCreatingEmbed(false);
    }
  };

  const handleDeleteRole = async (role: RlsRole) => {
    try {
      await api.deleteRole(role.id);
      if (activeRoleId === role.id) onSelectPreviewRole(null);
      if (roleForm.editingRoleId === role.id) {
        setRoleForm(emptyRoleForm(datasets));
        setRoleFormError(null);
      }
      setCreatedEmbed((current) => (current?.roleId === role.id ? null : current));
      setEmbRoleId((current) => (current === role.id ? "" : current));
      onSecurityChanged();
      onNotify("Deleted role", "success");
    } catch (err) {
      onNotify(errorMessage(err, "Failed to delete role"), "error");
    }
  };

  const handleDeleteEmbed = async (id: string) => {
    try {
      await api.deleteEmbed(id);
      setCreatedEmbed((current) => (current?.id === id ? null : current));
      setEmbeds((current) => current.filter((embed) => embed.id !== id));
      // The embed was revoked; a list refresh failure should not imply revocation failed.
      await loadEmbeds().catch(() => {});
      onNotify("Revoked embed link", "success");
    } catch (err) {
      onNotify(errorMessage(err, "Failed to revoke embed link"), "error");
    }
  };

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onNotify("Copied to clipboard", "success");
    } catch {
      onNotify("Could not copy to clipboard", "error");
    }
  };

  return (
    <div className="mx-auto grid max-w-6xl gap-5 lg:grid-cols-2">
      {/* Row-Level Security (RLS) Roles */}
      <section className="flex min-w-0 flex-col rounded-2xl border border-[#E4E8E0] bg-white">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E4E8E0] px-5 py-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#E0F0FF] text-[#0B3359]">
              <Shield className="h-4 w-4" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h2 className="text-[15px] font-bold text-[#111813]">RBAC &amp; Row-Level Security</h2>
              <p className="text-[12px] text-[#5E6961]">Server-enforced DuckDB row filters per role</p>
            </div>
          </div>
          {activeRoleId && (
            <button
              type="button"
              onClick={() => onSelectPreviewRole(null)}
              className="pressable rounded-full bg-[#FEF3BA] px-3 py-1 text-[11px] font-bold text-[#3C2F00]"
            >
              Reset View-As
            </button>
          )}
        </div>

        {/* Role & Rule Form */}
        <div className="space-y-2.5 border-b border-[#E4E8E0] bg-[#FAFBF9] p-4 text-[12px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[12px] font-bold text-[#111813]">
              {roleForm.editingRoleId ? "Edit role & table rules" : "Create role & table rules"}
            </h3>
            {roleForm.editingRoleId && (
              <span className="rounded-full bg-[#FEF3BA] px-2 py-0.5 text-[10px] font-bold text-[#3C2F00]">
                Editing
              </span>
            )}
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <input
              value={roleForm.name}
              onChange={(event) => {
                setRoleForm((current) => ({ ...current, name: event.target.value }));
                setRoleFormError(null);
              }}
              placeholder="Role name (e.g. APAC Sales)"
              aria-label="Role name"
              className="min-w-0 rounded-lg border border-[#E4E8E0] bg-white px-3 py-1.5 sm:col-span-2"
            />
            <select
              value={roleForm.permission}
              onChange={(event) =>
                setRoleForm((current) => ({
                  ...current,
                  permission: event.target.value as RoleFormState["permission"],
                }))
              }
              aria-label="Role permission"
              className="min-w-0 rounded-lg border border-[#E4E8E0] bg-white px-2 py-1.5"
            >
              <option value="viewer">Viewer</option>
              <option value="editor">Editor</option>
              <option value="admin">Admin</option>
            </select>
          </div>
          <input
            value={roleForm.description}
            onChange={(event) => {
              setRoleForm((current) => ({ ...current, description: event.target.value }));
              setRoleFormError(null);
            }}
            placeholder="Description (optional)"
            aria-label="Role description"
            className="w-full rounded-lg border border-[#E4E8E0] bg-white px-3 py-1.5"
          />

          <div className="space-y-2">
            {roleForm.rules.length === 0 && (
              <p className="rounded-lg border border-dashed border-[#E4E8E0] bg-white px-3 py-2 text-[11px] text-[#5E6961]">
                No rules yet. A role without rules fails closed and blocks every table until a rule is added.
              </p>
            )}
            {roleForm.rules.map((rule, index) => {
              const tableColumns = datasets.find((dataset) => dataset.name === rule.tableName)?.columns ?? [];
              const hasTableOption = Boolean(rule.tableName) && datasets.some((dataset) => dataset.name === rule.tableName);
              const hasColumnOption = Boolean(rule.column) && tableColumns.some((column) => column.name === rule.column);
              const hasValues = parseRuleValues(rule.valuesText).length > 0;
              return (
                <div key={index} className="rounded-xl border border-[#E4E8E0] bg-white p-2.5">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="text-[10px] font-bold uppercase tracking-wide text-[#5E6961]">
                      Rule {index + 1}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setRoleForm((current) => removeRuleDraft(current, index));
                        setRoleFormError(null);
                      }}
                      aria-label={`Remove rule ${index + 1}`}
                      className="pressable inline-flex items-center gap-1 rounded-full border border-[#E4E8E0] px-2 py-0.5 text-[10px] font-semibold text-[#5E6961] hover:text-[#B42318]"
                    >
                      <X className="h-3 w-3" aria-hidden="true" /> Remove
                    </button>
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <select
                      value={rule.tableName}
                      onChange={(event) => {
                        setRoleForm((current) => changeRuleTable(current, index, event.target.value, datasets));
                        setRoleFormError(null);
                      }}
                      aria-label={`Rule ${index + 1} table`}
                      className="min-w-0 rounded-lg border border-[#E4E8E0] bg-white px-2 py-1.5"
                    >
                      {datasets.length === 0 && !rule.tableName && <option value="">No tables available</option>}
                      {!hasTableOption && rule.tableName && (
                        <option value={rule.tableName}>{rule.tableName} (missing table)</option>
                      )}
                      {datasets.map((dataset) => (
                        <option key={dataset.name} value={dataset.name}>
                          {dataset.name}
                        </option>
                      ))}
                    </select>
                    <select
                      value={rule.column}
                      onChange={(event) => {
                        setRoleForm((current) => updateRuleDraft(current, index, { column: event.target.value }));
                        setRoleFormError(null);
                      }}
                      aria-label={`Rule ${index + 1} column`}
                      className="min-w-0 rounded-lg border border-[#E4E8E0] bg-white px-2 py-1.5 font-mono-code"
                    >
                      {tableColumns.length === 0 && !rule.column && <option value="">No columns</option>}
                      {!hasColumnOption && rule.column && (
                        <option value={rule.column}>{rule.column} (missing column)</option>
                      )}
                      {tableColumns.map((column) => (
                        <option key={column.name} value={column.name}>
                          {column.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-[7rem_minmax(0,1fr)]">
                    <select
                      value={rule.operator}
                      onChange={(event) => {
                        setRoleForm((current) =>
                          updateRuleDraft(current, index, {
                            operator: event.target.value as RoleFormState["rules"][number]["operator"],
                          })
                        );
                        setRoleFormError(null);
                      }}
                      aria-label={`Rule ${index + 1} operator`}
                      className="min-w-0 rounded-lg border border-[#E4E8E0] bg-white px-2 py-1.5"
                    >
                      {ROLE_OPERATORS.map((operator) => (
                        <option key={operator.value} value={operator.value}>
                          {operator.label}
                        </option>
                      ))}
                    </select>
                    <input
                      value={rule.valuesText}
                      onChange={(event) => {
                        setRoleForm((current) => updateRuleDraft(current, index, { valuesText: event.target.value }));
                        setRoleFormError(null);
                      }}
                      placeholder="Comma-separated values (e.g. Europe, Asia Pacific)"
                      aria-label={`Rule ${index + 1} values`}
                      className="min-w-0 rounded-lg border border-[#E4E8E0] bg-white px-3 py-1.5"
                    />
                  </div>
                  {!hasValues && (
                    <p className="mt-1.5 text-[10px] text-[#8A5A00]">
                      No values selected: this table fails closed (denies all rows).
                    </p>
                  )}
                </div>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={roleForm.rules.length >= MAX_ROLE_RULES}
              onClick={() => {
                setRoleForm((current) => addRuleDraft(current, datasets));
                setRoleFormError(null);
              }}
              className="pressable inline-flex items-center gap-1 rounded-full border border-[#E4E8E0] bg-white px-3 py-1 font-semibold text-[#111813] hover:bg-[#F1F3EE] disabled:opacity-60"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add Rule
            </button>
            <span className="text-[10px] text-[#5E6961]">
              Rules are conjunctive within each connected table group. Unruled tables require an active relationship to a ruled table.
            </span>
          </div>

          {roleFormError && (
            <p role="alert" className="font-semibold text-[#B42318]">
              {roleFormError}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={savingRole}
              onClick={handleSaveRole}
              className="pressable inline-flex items-center gap-1 rounded-full bg-[#111813] px-3.5 py-1.5 font-semibold text-white hover:bg-[#163300] disabled:opacity-60"
            >
              {roleForm.editingRoleId ? (
                <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {savingRole ? "Saving..." : roleForm.editingRoleId ? "Save Role" : "Add Role"}
            </button>
            {roleForm.editingRoleId && (
              <button
                type="button"
                disabled={savingRole}
                onClick={handleCancelEdit}
                className="pressable rounded-full border border-[#E4E8E0] bg-white px-3 py-1.5 font-semibold text-[#111813] hover:bg-[#F1F3EE] disabled:opacity-60"
              >
                Cancel
              </button>
            )}
          </div>
        </div>

        {/* Roles List */}
        <div className="divide-y divide-[#F1F3EE] p-4">
          {roles.map((r) => {
            const isPreviewing = activeRoleId === r.id;
            const isEditing = roleForm.editingRoleId === r.id;
            return (
              <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-3 first:pt-0 last:pb-0">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-[13px] font-semibold text-[#111813]">{r.name}</span>
                    <span className="rounded-full bg-[#F1F3EE] px-2 py-0.5 text-[10px] font-semibold uppercase text-[#515D54]">
                      {r.permission}
                    </span>
                  </div>
                  {r.description && <p className="mt-0.5 truncate text-[11px] text-[#5E6961]">{r.description}</p>}
                  <div className="mt-1 flex flex-wrap gap-1">
                    {r.rules.length === 0 ? (
                      <span className="rounded-md bg-[#FEF3BA] px-2 py-0.5 font-mono-code text-[10px] text-[#3C2F00]">
                        No rules · fail-closed
                      </span>
                    ) : (
                      r.rules.map((rule, idx) => (
                        <span
                          key={idx}
                          className="max-w-full break-all rounded-md bg-[#F6F7F5] px-2 py-0.5 font-mono-code text-[10px] text-[#163300]"
                        >
                          {rule.tableName}.{rule.column} {rule.operator.toUpperCase()} [{rule.values.join(", ")}]
                        </span>
                      ))
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => handleEditRole(r)}
                    aria-label={`Edit role ${r.name}`}
                    className={`pressable inline-flex items-center gap-1 rounded-full px-3 py-1 text-[11px] font-semibold ${
                      isEditing
                        ? "border border-[#163300] bg-[#E5F7D4] text-[#163300]"
                        : "border border-[#E4E8E0] bg-white text-[#111813] hover:bg-[#F1F3EE]"
                    }`}
                  >
                    <Pencil className="h-3 w-3" aria-hidden="true" /> {isEditing ? "Editing" : "Edit"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      onSelectPreviewRole(isPreviewing ? null : r.id);
                      onNotify(isPreviewing ? "Exited View-As role" : `Viewing reports as "${r.name}"`, "info");
                    }}
                    className={`pressable inline-flex items-center gap-1 rounded-full px-3 py-1 text-[11px] font-semibold ${
                      isPreviewing
                        ? "bg-[#9FE870] text-[#122B05]"
                        : "border border-[#E4E8E0] bg-white text-[#111813] hover:bg-[#F1F3EE]"
                    }`}
                  >
                    <Eye className="h-3 w-3" aria-hidden="true" /> {isPreviewing ? "Active" : "View As"}
                  </button>
                  <ConfirmButton
                    ariaLabel={`Delete role ${r.name}`}
                    confirmTitle={`Delete role "${r.name}"?`}
                    confirmDescription="Embed links locked to this role will be invalidated."
                    confirmLabel="Delete"
                    onConfirm={() => handleDeleteRole(r)}
                    className="tap-target flex h-7 w-7 items-center justify-center rounded-full border border-[#E4E8E0] text-[#5E6961] hover:text-[#B42318]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </ConfirmButton>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Signed Embed Links */}
      <section className="flex min-w-0 flex-col rounded-2xl border border-[#E4E8E0] bg-white">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E4E8E0] px-5 py-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#E5F7D4] text-[#163300]">
              <Share2 className="h-4 w-4" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h2 className="text-[15px] font-bold text-[#111813]">Signed Embed Sharing</h2>
              <p className="text-[12px] text-[#5E6961]">HMAC-signed read-only links locked to an RLS role</p>
            </div>
          </div>
          <span className="rounded-full bg-[#F1F3EE] px-2.5 py-1 text-[11px] font-semibold text-[#515D54] tabular-nums">
            {visibleEmbeds.length} links
          </span>
        </div>

        {/* Add Embed Form */}
        <div className="space-y-2 border-b border-[#E4E8E0] bg-[#FAFBF9] p-4 text-[12px]">
          <input
            aria-label="Embed share label"
            value={embName}
            onChange={(e) => setEmbName(e.target.value)}
            placeholder="Share label (e.g. Board Deck Embed - Europe)"
            className="w-full rounded-lg border border-[#E4E8E0] bg-white px-3 py-1.5"
          />
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <select
              aria-label="Report to embed"
              value={embedReport?.id ?? ""}
              disabled={!embedReport}
              onChange={(e) => setSelectedReportId(e.target.value)}
              className="min-w-0 rounded-lg border border-[#E4E8E0] bg-white px-2.5 py-1.5"
            >
              {!embedReport && <option value="">No reports available</option>}
              {reports.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
            <select
              aria-label="Lock embed to RLS role"
              value={embRoleId}
              onChange={(e) => setEmbRoleId(e.target.value)}
              className="min-w-0 rounded-lg border border-[#E4E8E0] bg-white px-2.5 py-1.5"
            >
              <option value="">No RLS restriction (Full data)</option>
              {roles.map((r) => (
                <option key={r.id} value={r.id}>
                  Lock to: {r.name}
                </option>
              ))}
            </select>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Embed link expiration"
              value={embDays}
              onChange={(e) => setEmbDays(e.target.value)}
              className="min-w-0 flex-1 rounded-lg border border-[#E4E8E0] bg-white px-2.5 py-1.5"
            >
              <option value="7">Expires in 7 days</option>
              <option value="30">Expires in 30 days</option>
              <option value="90">Expires in 90 days</option>
              <option value="0">Never expires</option>
            </select>
            <button
              type="button"
              disabled={creatingEmbed || !embedReport}
              onClick={handleCreateEmbed}
              className="pressable inline-flex items-center gap-1 rounded-full bg-[#9FE870] px-4 py-1.5 font-bold text-[#122B05] hover:bg-[#8FDE5D] disabled:opacity-60"
            >
              <Lock className="h-3.5 w-3.5" aria-hidden="true" /> {creatingEmbed ? "Creating..." : "Create Embed"}
            </button>
          </div>
          <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-[#E4E8E0] bg-white px-3 py-2 text-[11px] text-[#515D54]">
            <input
              type="checkbox"
              checked={embAllowFilters}
              onChange={(event) => setEmbAllowFilters(event.target.checked)}
              aria-label="Allow viewer filters and slicers"
              className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[#163300]"
            />
            <span className="min-w-0">
              <span className="block font-semibold text-[#111813]">Allow viewer filters / slicers</span>
              <span>When off, the embed is a locked view: viewer filters and slicers are rejected.</span>
            </span>
          </label>
          <p className="text-[#5E6961]">Each link is shown only when you create it. Copy it before closing the panel.</p>
        </div>

        {createdEmbed && (
          <div className="fair-disclosure space-y-2 border-b border-[#E4E8E0] bg-[#F1F8EA] p-4 text-[12px]">
            <p role="status" className="font-semibold text-[#111813]">
              Embed link created for {createdEmbed.name} · filters {createdEmbed.allowFilters ? "allowed" : "locked"}
            </p>
            <input
              aria-label="Embed URL"
              readOnly
              value={createdEmbedUrl}
              onFocus={(event) => event.currentTarget.select()}
              className="w-full rounded-lg border border-[#E4E8E0] bg-white px-3 py-1.5 font-mono-code"
            />
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => copyText(createdEmbedUrl)}
                className="pressable inline-flex items-center gap-1 rounded-full border border-[#E4E8E0] bg-white px-3 py-1 font-semibold text-[#111813] hover:bg-[#F1F3EE]"
              >
                <Copy className="h-3 w-3" aria-hidden="true" /> Copy URL
              </button>
              <button
                type="button"
                onClick={() =>
                  copyText(
                    `<iframe src="${createdEmbedUrl}" width="100%" height="760" frameborder="0" style="border-radius:16px"></iframe>`
                  )
                }
                className="pressable inline-flex items-center gap-1 rounded-full border border-[#E4E8E0] bg-white px-3 py-1 font-semibold text-[#111813] hover:bg-[#F1F3EE]"
              >
                <Code className="h-3 w-3" aria-hidden="true" /> Copy &lt;iframe&gt;
              </button>
              <a
                href={createdEmbedUrl}
                target="_blank"
                rel="noreferrer"
                className="pressable inline-flex items-center gap-1 rounded-full bg-[#111813] px-3 py-1 font-semibold text-white hover:bg-[#163300]"
              >
                <ExternalLink className="h-3 w-3" aria-hidden="true" /> Preview
              </a>
              <button
                type="button"
                onClick={() => setCreatedEmbed(null)}
                className="pressable ml-auto rounded-full px-3 py-1 font-semibold text-[#163300] hover:bg-[#E5F7D4]"
              >
                Done
              </button>
            </div>
          </div>
        )}

        <div className="divide-y divide-[#F1F3EE] p-4">
          {embedsError && (
            <p role="alert" className="mb-3 rounded-xl border border-[#F5C2C0] bg-[#FFF5F5] px-3 py-2 text-[12px] text-[#B42318]">
              {embedsError}
            </p>
          )}
          {visibleEmbeds.length === 0 ? (
            <div className="rounded-xl bg-[#F6F7F5] p-5 text-center text-[12px] text-[#5E6961]">
              {embedReport
                ? "Create a signed embed link to share a report via URL or iframe."
                : "Create a report to enable signed sharing."}
            </div>
          ) : (
            visibleEmbeds.map((emb) => {
              const rptName = reportsById.get(emb.reportId)?.name;
              const roleNameLabel = roles.find((r) => r.id === emb.roleId)?.name ?? emb.roleId ?? "Full data";

              return (
                <div key={emb.id} className="space-y-2 py-3 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-[13px] font-semibold text-[#111813]">{emb.name}</div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[#5E6961]">
                        <span>{rptName}</span>
                        <span className="rounded-full bg-[#E0F0FF] px-2 py-0.5 font-semibold text-[#0B3359]">
                          {roleNameLabel}
                        </span>
                        <span
                          className={`rounded-full px-2 py-0.5 font-semibold ${
                            emb.allowFilters
                              ? "bg-[#E5F7D4] text-[#163300]"
                              : "bg-[#F1F3EE] text-[#515D54]"
                          }`}
                        >
                          Filters: {emb.allowFilters ? "Allowed" : "Locked"}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap gap-x-2 text-[11px] text-[#5E6961]">
                        <span>
                          Created <time dateTime={emb.createdAt}>{new Date(emb.createdAt).toLocaleDateString()}</time>
                        </span>
                        {emb.expiresAt ? (
                          <span>
                            Expires <time dateTime={emb.expiresAt}>{new Date(emb.expiresAt).toLocaleDateString()}</time>
                          </span>
                        ) : (
                          <span>Never expires</span>
                        )}
                      </div>
                      <div className="mt-1 break-all font-mono-code text-[10px] text-[#5E6961]">{emb.id}</div>
                    </div>
                    <ConfirmButton
                      ariaLabel={`Revoke ${emb.name}`}
                      confirmTitle={`Revoke "${emb.name}"?`}
                      confirmDescription="Anyone using this embed URL will immediately lose access."
                      confirmLabel="Revoke"
                      onConfirm={() => handleDeleteEmbed(emb.id)}
                      className="inline-flex items-center gap-1 rounded-full border border-[#E4E8E0] px-2.5 py-1 text-[11px] font-semibold text-[#5E6961] hover:text-[#B42318]"
                    >
                      <Trash2 className="h-3 w-3" aria-hidden="true" /> Revoke
                    </ConfirmButton>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
