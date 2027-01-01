import { useEffect, useRef, useState } from "react";
import { Code, Copy, ExternalLink, Eye, Lock, Plus, Share2, Shield, Trash2 } from "lucide-react";
import type { CreatedEmbedLink, DatasetTable, EmbedLink, Report, RlsRole, RlsRule } from "@shared/types";
import { api } from "@web/lib/api";
import { errorMessage } from "@web/lib/errors";

interface SecurityWorkspaceProps {
  datasets: DatasetTable[];
  reports: Report[];
  roles: RlsRole[];
  activeRoleId: string | null;
  onSelectPreviewRole: (roleId: string | null) => void;
  onSecurityChanged: () => void;
  onNotify: (msg: string) => void;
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
  const [createdEmbed, setCreatedEmbed] = useState<CreatedEmbedLink | null>(null);
  const [creatingRole, setCreatingRole] = useState(false);
  const [creatingEmbed, setCreatingEmbed] = useState(false);

  // New Role form
  const [roleName, setRoleName] = useState("");
  const [rolePerm, setRolePerm] = useState<"admin" | "editor" | "viewer">("viewer");
  const [ruleTable, setRuleTable] = useState("sales_enriched");
  const [ruleCol, setRuleCol] = useState("region");
  const [ruleOp, setRuleOp] = useState<RlsRule["operator"]>("in");
  const [ruleVals, setRuleVals] = useState("Europe");

  // New Embed form
  const [embName, setEmbName] = useState("");
  const [selectedReportId, setSelectedReportId] = useState("");
  const [embRoleId, setEmbRoleId] = useState("");
  const [embDays, setEmbDays] = useState("30");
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
      setCreatedEmbed((current) =>
        current && res.embeds.some((embed) => embed.id === current.id) ? current : null
      );
    }
  };

  useEffect(() => {
    setCreatedEmbed((current) => current && reports.some((report) => report.id === current.reportId) ? current : null);
    loadEmbeds().catch(() => {});
  }, [reports]);

  useEffect(() => {
    setCreatedEmbed((current) =>
      current && (!current.roleId || roles.some((role) => role.id === current.roleId)) ? current : null
    );
    setEmbRoleId((current) => current && roles.some((role) => role.id === current) ? current : "");
  }, [roles]);

  const handleCreateRole = async () => {
    if (creatingRole || !roleName.trim()) return;
    setCreatingRole(true);
    const values = ruleVals
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      await api.createRole({
        name: roleName.trim(),
        permission: rolePerm,
        description: `RLS rule: ${ruleTable}.${ruleCol} ${ruleOp} (${values.join(", ")})`,
        rules: values.length > 0 ? [{ tableName: ruleTable, column: ruleCol, operator: ruleOp, values }] : [],
      });
      setRoleName("");
      onSecurityChanged();
      onNotify(`Created RLS role "${roleName.trim()}"`);
    } catch (err) {
      onNotify(errorMessage(err, "Failed to create role"));
    } finally {
      setCreatingRole(false);
    }
  };

  const handleCreateEmbed = async () => {
    if (creatingEmbed || !embedReport) return;
    setCreatingEmbed(true);
    try {
      const { embed } = await api.createEmbed({
        name: embName.trim() || `${embedReport.name} Embed`,
        reportId: embedReport.id,
        roleId: embRoleId || null,
        allowFilters: true,
        expiresInDays: Number(embDays) > 0 ? Number(embDays) : null,
      });
      setCreatedEmbed(embed);
      setEmbName("");
      try {
        await loadEmbeds();
      } catch {
        // The embed was created; a list refresh failure should not imply creation failed.
      }
      onNotify("Created signed embed link");
    } catch (err) {
      onNotify(errorMessage(err, "Failed to create embed link"));
    } finally {
      setCreatingEmbed(false);
    }
  };

  const handleDeleteRole = async (role: RlsRole) => {
    try {
      await api.deleteRole(role.id);
      if (activeRoleId === role.id) onSelectPreviewRole(null);
      setCreatedEmbed((current) => current?.roleId === role.id ? null : current);
      setEmbRoleId((current) => current === role.id ? "" : current);
      onSecurityChanged();
      onNotify("Deleted role");
    } catch (err) {
      onNotify(errorMessage(err, "Failed to delete role"));
    }
  };

  const handleDeleteEmbed = async (id: string) => {
    try {
      await api.deleteEmbed(id);
      setCreatedEmbed((current) => current?.id === id ? null : current);
      setEmbeds((current) => current.filter((embed) => embed.id !== id));
      // The embed was revoked; a list refresh failure should not imply revocation failed.
      await loadEmbeds().catch(() => {});
      onNotify("Revoked embed link");
    } catch (err) {
      onNotify(errorMessage(err, "Failed to revoke embed link"));
    }
  };

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onNotify("Copied to clipboard");
    } catch {
      onNotify("Could not copy to clipboard");
    }
  };

  return (
    <div className="mx-auto grid max-w-6xl gap-5 lg:grid-cols-2">
      {/* Row-Level Security (RLS) Roles */}
      <section className="flex flex-col rounded-2xl border border-[#E4E8E0] bg-white">
        <div className="flex items-center justify-between border-b border-[#E4E8E0] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-full bg-[#E0F0FF] text-[#0B3359]">
              <Shield className="h-4 w-4" />
            </span>
            <div>
              <h2 className="text-[15px] font-bold text-[#111813]">RBAC & Row-Level Security</h2>
              <p className="text-[12px] text-[#69756C]">Server-enforced DuckDB row filters per role</p>
            </div>
          </div>
          {activeRoleId && (
            <button
              type="button"
              onClick={() => onSelectPreviewRole(null)}
              className="rounded-full bg-[#FEF3BA] px-3 py-1 text-[11px] font-bold text-[#3C2F00]"
            >
              Reset View-As
            </button>
          )}
        </div>

        {/* Add Role Form */}
        <div className="space-y-2 border-b border-[#E4E8E0] bg-[#FAFBF9] p-4 text-[12px]">
          <div className="grid grid-cols-3 gap-2">
            <input
              value={roleName}
              onChange={(e) => setRoleName(e.target.value)}
              placeholder="Role name (e.g. APAC Sales)"
              className="col-span-2 rounded-lg border border-[#E4E8E0] bg-white px-3 py-1.5"
            />
            <select
              value={rolePerm}
              onChange={(e) => setRolePerm(e.target.value as "admin" | "editor" | "viewer")}
              className="rounded-lg border border-[#E4E8E0] bg-white px-2 py-1.5"
            >
              <option value="viewer">Viewer</option>
              <option value="editor">Editor</option>
              <option value="admin">Admin</option>
            </select>
          </div>
          <div className="grid grid-cols-3 gap-2">
            <select
              value={ruleTable}
              onChange={(e) => {
                const t = e.target.value;
                setRuleTable(t);
                const ds = datasets.find((d) => d.name === t);
                setRuleCol(ds?.columns[0]?.name ?? "");
              }}
              className="rounded-lg border border-[#E4E8E0] bg-white px-2 py-1.5"
            >
              {datasets.map((d) => (
                <option key={d.name} value={d.name}>
                  {d.name}
                </option>
              ))}
            </select>
            <select
              value={ruleCol}
              onChange={(e) => setRuleCol(e.target.value)}
              className="rounded-lg border border-[#E4E8E0] bg-white px-2 py-1.5 font-mono-code"
            >
              {(datasets.find((d) => d.name === ruleTable)?.columns ?? []).map((c) => (
                <option key={c.name} value={c.name}>
                  {c.name}
                </option>
              ))}
            </select>
            <select
              value={ruleOp}
              onChange={(e) => setRuleOp(e.target.value as RlsRule["operator"])}
              className="rounded-lg border border-[#E4E8E0] bg-white px-2 py-1.5"
            >
              <option value="in">IN</option>
              <option value="eq">=</option>
              <option value="neq">NOT IN</option>
            </select>
          </div>
          <div className="flex gap-2">
            <input
              value={ruleVals}
              onChange={(e) => setRuleVals(e.target.value)}
              placeholder="Comma-separated values (e.g. Europe, Asia Pacific)"
              className="flex-1 rounded-lg border border-[#E4E8E0] bg-white px-3 py-1.5"
            />
            <button
              type="button"
              disabled={creatingRole}
              onClick={handleCreateRole}
              className="inline-flex items-center gap-1 rounded-full bg-[#111813] px-3.5 py-1.5 font-semibold text-white hover:bg-[#163300] disabled:opacity-60"
            >
              <Plus className="h-3.5 w-3.5" /> {creatingRole ? "Adding..." : "Add Role"}
            </button>
          </div>
        </div>

        {/* Roles List */}
        <div className="divide-y divide-[#F1F3EE] p-4">
          {roles.map((r) => {
            const isPreviewing = activeRoleId === r.id;
            return (
              <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-3 first:pt-0 last:pb-0">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-[13px] font-semibold text-[#111813]">{r.name}</span>
                    <span className="rounded-full bg-[#F1F3EE] px-2 py-0.5 text-[10px] font-semibold uppercase text-[#515D54]">
                      {r.permission}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {r.rules.map((rule, idx) => (
                      <span
                        key={idx}
                        className="rounded-md bg-[#F6F7F5] px-2 py-0.5 font-mono-code text-[10px] text-[#163300]"
                      >
                        {rule.tableName}.{rule.column} {rule.operator.toUpperCase()} [{rule.values.join(", ")}]
                      </span>
                    ))}
                  </div>
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      onSelectPreviewRole(isPreviewing ? null : r.id);
                      onNotify(isPreviewing ? "Exited View-As role" : `Viewing reports as "${r.name}"`);
                    }}
                    className={`inline-flex items-center gap-1 rounded-full px-3 py-1 text-[11px] font-semibold ${
                      isPreviewing
                        ? "bg-[#9FE870] text-[#122B05]"
                        : "border border-[#E4E8E0] bg-white text-[#111813] hover:bg-[#F1F3EE]"
                    }`}
                  >
                    <Eye className="h-3 w-3" /> {isPreviewing ? "Active" : "View As"}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDeleteRole(r)}
                    className="flex h-7 w-7 items-center justify-center rounded-full border border-[#E4E8E0] text-[#69756C] hover:text-[#B42318]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Signed Embed Links */}
      <section className="flex flex-col rounded-2xl border border-[#E4E8E0] bg-white">
        <div className="flex items-center justify-between border-b border-[#E4E8E0] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-full bg-[#E5F7D4] text-[#163300]">
              <Share2 className="h-4 w-4" />
            </span>
            <div>
              <h2 className="text-[15px] font-bold text-[#111813]">Signed Embed Sharing</h2>
              <p className="text-[12px] text-[#69756C]">HMAC-signed read-only links locked to an RLS role</p>
            </div>
          </div>
          <span className="rounded-full bg-[#F1F3EE] px-2.5 py-1 text-[11px] font-semibold text-[#515D54] tabular-nums">
            {visibleEmbeds.length} links
          </span>
        </div>

        {/* Add Embed Form */}
        <div className="space-y-2 border-b border-[#E4E8E0] bg-[#FAFBF9] p-4 text-[12px]">
          <input
            value={embName}
            onChange={(e) => setEmbName(e.target.value)}
            placeholder="Share label (e.g. Board Deck Embed - Europe)"
            className="w-full rounded-lg border border-[#E4E8E0] bg-white px-3 py-1.5"
          />
          <div className="grid grid-cols-2 gap-2">
            <select
              value={embedReport?.id ?? ""}
              disabled={!embedReport}
              onChange={(e) => setSelectedReportId(e.target.value)}
              className="rounded-lg border border-[#E4E8E0] bg-white px-2.5 py-1.5"
            >
              {!embedReport && <option value="">No reports available</option>}
              {reports.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
            <select
              value={embRoleId}
              onChange={(e) => setEmbRoleId(e.target.value)}
              className="rounded-lg border border-[#E4E8E0] bg-white px-2.5 py-1.5"
            >
              <option value="">No RLS restriction (Full data)</option>
              {roles.map((r) => (
                <option key={r.id} value={r.id}>
                  Lock to: {r.name}
                </option>
              ))}
            </select>
          </div>
          <div className="flex items-center gap-2">
            <select
              value={embDays}
              onChange={(e) => setEmbDays(e.target.value)}
              className="flex-1 rounded-lg border border-[#E4E8E0] bg-white px-2.5 py-1.5"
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
              className="inline-flex items-center gap-1 rounded-full bg-[#9FE870] px-4 py-1.5 font-bold text-[#122B05] hover:bg-[#8FDE5D] disabled:opacity-60"
            >
              <Lock className="h-3.5 w-3.5" /> {creatingEmbed ? "Creating..." : "Create Embed"}
            </button>
          </div>
          <p className="text-[#69756C]">Each link is shown only when you create it. Copy it before closing the panel.</p>
        </div>

        {createdEmbed && (
          <div className="space-y-2 border-b border-[#E4E8E0] bg-[#F1F8EA] p-4 text-[12px]">
            <p role="status" className="font-semibold text-[#111813]">Embed link created for {createdEmbed.name}</p>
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
                className="inline-flex items-center gap-1 rounded-full border border-[#E4E8E0] bg-white px-3 py-1 font-semibold text-[#111813] hover:bg-[#F1F3EE]"
              >
                <Copy className="h-3 w-3" /> Copy URL
              </button>
              <button
                type="button"
                onClick={() => copyText(`<iframe src="${createdEmbedUrl}" width="100%" height="760" frameborder="0" style="border-radius:16px"></iframe>`)}
                className="inline-flex items-center gap-1 rounded-full border border-[#E4E8E0] bg-white px-3 py-1 font-semibold text-[#111813] hover:bg-[#F1F3EE]"
              >
                <Code className="h-3 w-3" /> Copy &lt;iframe&gt;
              </button>
              <a
                href={createdEmbedUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded-full bg-[#111813] px-3 py-1 font-semibold text-white hover:bg-[#163300]"
              >
                <ExternalLink className="h-3 w-3" /> Preview
              </a>
              <button
                type="button"
                onClick={() => setCreatedEmbed(null)}
                className="ml-auto rounded-full px-3 py-1 font-semibold text-[#163300] hover:bg-[#E5F7D4]"
              >
                Done
              </button>
            </div>
          </div>
        )}

        <div className="divide-y divide-[#F1F3EE] p-4">
          {visibleEmbeds.length === 0 ? (
            <div className="rounded-xl bg-[#F6F7F5] p-5 text-center text-[12px] text-[#69756C]">
              {embedReport ? "Create a signed embed link to share a report via URL or iframe." : "Create a report to enable signed sharing."}
            </div>
          ) : (
            visibleEmbeds.map((emb) => {
              const rptName = reportsById.get(emb.reportId)?.name;
              const roleNameLabel = roles.find((r) => r.id === emb.roleId)?.name ?? emb.roleId ?? "Full data";

              return (
                <div key={emb.id} className="space-y-2 py-3 first:pt-0 last:pb-0">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-[13px] font-semibold text-[#111813]">{emb.name}</div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[#69756C]">
                        <span>{rptName}</span>
                        <span className="rounded-full bg-[#E0F0FF] px-2 py-0.5 font-semibold text-[#0B3359]">
                          {roleNameLabel}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap gap-x-2 text-[11px] text-[#69756C]">
                        <span>Created <time dateTime={emb.createdAt}>{new Date(emb.createdAt).toLocaleDateString()}</time></span>
                        {emb.expiresAt
                          ? <span>Expires <time dateTime={emb.expiresAt}>{new Date(emb.expiresAt).toLocaleDateString()}</time></span>
                          : <span>Never expires</span>}
                      </div>
                      <div className="mt-1 break-all font-mono-code text-[10px] text-[#69756C]">{emb.id}</div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleDeleteEmbed(emb.id)}
                      aria-label={`Revoke ${emb.name}`}
                      className="inline-flex items-center gap-1 rounded-full border border-[#E4E8E0] px-2.5 py-1 text-[11px] font-semibold text-[#69756C] hover:text-[#B42318]"
                    >
                      <Trash2 className="h-3 w-3" /> Revoke
                    </button>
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
