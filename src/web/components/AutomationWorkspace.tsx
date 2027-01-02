import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  Clock,
  Lock,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Shield,
  Trash2,
} from "lucide-react";
import type {
  AggregationType,
  AlertOperator,
  DataAlert,
  DatasetTable,
  Measure,
  QuerySchedule,
  Report,
  RlsRole,
  TsQuery,
} from "@shared/types";
import { api } from "@web/lib/api";
import { errorMessage } from "@web/lib/errors";
import type { NotifyFn } from "@web/lib/toast";
import { ConfirmButton } from "./ConfirmButton";
import { SecurityWorkspace } from "./SecurityWorkspace";

interface AutomationWorkspaceProps {
  queries: TsQuery[];
  datasets: DatasetTable[];
  measures: Measure[];
  reports: Report[];
  roles: RlsRole[];
  activeRoleId: string | null;
  onSelectPreviewRole: (roleId: string | null) => void;
  onSecurityChanged: () => void;
  onNotify: NotifyFn;
}

const OP_LABELS: Record<AlertOperator, string> = {
  gt: ">",
  gte: "≥",
  lt: "<",
  lte: "≤",
  eq: "=",
};

export function AutomationWorkspace({
  queries,
  datasets,
  measures,
  reports,
  roles,
  activeRoleId,
  onSelectPreviewRole,
  onSecurityChanged,
  onNotify,
}: AutomationWorkspaceProps) {
  const [subTab, setSubTab] = useState<"automation" | "security">("automation");
  const [schedules, setSchedules] = useState<QuerySchedule[]>([]);
  const [alerts, setAlerts] = useState<DataAlert[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [evaluating, setEvaluating] = useState(false);
  const [creatingSchedule, setCreatingSchedule] = useState(false);
  const [creatingAlert, setCreatingAlert] = useState(false);

  // Schedule form
  const [schQueryId, setSchQueryId] = useState("");
  const [schName, setSchName] = useState("");
  const [schInterval, setSchInterval] = useState(60);

  // Alert form
  const [altName, setAltName] = useState("");
  const [altTable, setAltTable] = useState("sales_enriched");
  const [altAgg, setAltAgg] = useState<AggregationType>("sum");
  const [altField, setAltField] = useState("revenue");
  const [altOp, setAltOp] = useState<AlertOperator>("lt");
  const [altThreshold, setAltThreshold] = useState("350000");
  const [altWebhook, setAltWebhook] = useState("");
  const [editingAlertId, setEditingAlertId] = useState<string | null>(null);
  const [editingWebhook, setEditingWebhook] = useState("");
  const [savingAlertId, setSavingAlertId] = useState<string | null>(null);
  const selectedDataset = datasets.find((d) => d.name === altTable) ?? datasets[0];
  const alertFields =
    altAgg === "measure"
      ? measures.filter((m) => m.tableName === selectedDataset?.name).map((m) => ({ value: m.id, label: m.name }))
      : (selectedDataset?.columns ?? []).map((c) => ({ value: c.name, label: c.name }));
  const selectedAlertField = alertFields.find((field) => field.value === altField) ?? alertFields[0];

  const load = async () => {
    const [sRes, aRes] = await Promise.all([api.listSchedules(), api.listAlerts()]);
    setSchedules(sRes.schedules);
    setAlerts(aRes.alerts);
    setLoadError(null);
  };

  // After a successful mutation, a failed list refresh must not be reported as a
  // failed mutation (that would invite retries and duplicate schedules/alerts).
  const refreshAfterMutation = () => load().catch(() => {});

  useEffect(() => {
    load().catch((err) => {
      setLoadError(errorMessage(err, "Failed to load schedules and alerts."));
    });
  }, []);

  useEffect(() => {
    if (!schQueryId && queries.length > 0) setSchQueryId(queries[0].id);
  }, [queries, schQueryId]);

  const handleAddSchedule = async () => {
    if (creatingSchedule || !schQueryId) return;
    setCreatingSchedule(true);
    const q = queries.find((item) => item.id === schQueryId);
    try {
      await api.createSchedule({
        queryId: schQueryId,
        name: schName.trim() || `Refresh ${q?.name ?? schQueryId}`,
        intervalMinutes: schInterval,
        enabled: true,
      });
      setSchName("");
      await refreshAfterMutation();
      onNotify("Scheduled Bun TS query refresh created", "success");
    } catch (err) {
      onNotify(errorMessage(err, "Failed to create schedule"), "error");
    } finally {
      setCreatingSchedule(false);
    }
  };

  const handleToggleSchedule = async (sch: QuerySchedule) => {
    try {
      await api.updateSchedule(sch.id, { enabled: !sch.enabled });
      await refreshAfterMutation();
      onNotify(sch.enabled ? "Paused schedule" : "Resumed schedule", "success");
    } catch (err) {
      onNotify(errorMessage(err, "Failed to update schedule"), "error");
    }
  };

  const handleDeleteSchedule = async (id: string) => {
    try {
      await api.deleteSchedule(id);
      await refreshAfterMutation();
      onNotify("Removed schedule", "success");
    } catch (err) {
      onNotify(errorMessage(err, "Failed to delete schedule"), "error");
    }
  };

  const handleAddAlert = async () => {
    if (creatingAlert || !altName.trim() || !selectedDataset || !selectedAlertField) return;
    setCreatingAlert(true);
    try {
      await api.createAlert({
        name: altName.trim(),
        tableName: selectedDataset.name,
        field: selectedAlertField.value,
        agg: altAgg,
        operator: altOp,
        threshold: Number(altThreshold),
        webhookUrl: altWebhook.trim(),
      });
      setAltName("");
      setAltWebhook("");
      await refreshAfterMutation();
      onNotify("Threshold alert created and evaluated", "success");
    } catch (err) {
      onNotify(errorMessage(err, "Failed to create alert"), "error");
    } finally {
      setCreatingAlert(false);
    }
  };

  const handleEvaluateAlerts = async () => {
    setEvaluating(true);
    try {
      const res = await api.evaluateAlerts();
      setAlerts(res.alerts);
      const triggeredCount = res.alerts.filter((a) => a.lastStatus === "triggered").length;
      onNotify(`Evaluated ${res.alerts.length} alerts (${triggeredCount} triggered)`, "info");
    } catch (err) {
      onNotify(errorMessage(err, "Failed to evaluate alerts"), "error");
    } finally {
      setEvaluating(false);
    }
  };

  const handleDeleteAlert = async (id: string) => {
    try {
      await api.deleteAlert(id);
      await refreshAfterMutation();
      onNotify("Removed alert", "success");
    } catch (err) {
      onNotify(errorMessage(err, "Failed to delete alert"), "error");
    }
  };

  const handleSaveAlertWebhook = async (id: string, webhookUrl: string) => {
    if (savingAlertId) return;
    setSavingAlertId(id);
    try {
      const { alert } = await api.updateAlert(id, { webhookUrl });
      setAlerts((current) =>
        current.map((item) =>
          item.id === id
            ? { ...item, webhookOrigin: alert.webhookOrigin, hasWebhookUrl: alert.hasWebhookUrl }
            : item
        )
      );
      setEditingAlertId(null);
      setEditingWebhook("");
      onNotify(webhookUrl ? "Updated encrypted alert webhook" : "Removed alert webhook", "success");
    } catch (err) {
      onNotify(errorMessage(err, "Failed to update alert webhook"), "error");
    } finally {
      setSavingAlertId(null);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b border-[#E4E8E0] bg-white px-4 py-2 sm:px-5">
        <div className="flex items-center gap-1 rounded-full border border-[#E4E8E0] bg-[#F6F7F5] p-1">
          <button
            type="button"
            onClick={() => setSubTab("automation")}
            className={`pressable inline-flex items-center gap-1.5 rounded-full px-3.5 py-1 text-[12px] font-semibold ${
              subTab === "automation" ? "bg-[#111813] text-white" : "text-[#515D54]"
            }`}
          >
            <Bell className="h-3.5 w-3.5" aria-hidden="true" /> Schedules &amp; Alerts
          </button>
          <button
            type="button"
            onClick={() => setSubTab("security")}
            className={`pressable inline-flex items-center gap-1.5 rounded-full px-3.5 py-1 text-[12px] font-semibold ${
              subTab === "security" ? "bg-[#111813] text-white" : "text-[#515D54]"
            }`}
          >
            <Shield className="h-3.5 w-3.5" aria-hidden="true" /> Roles (RLS) &amp; Embeds
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4 pb-24 sm:p-5 md:pb-6">
        {subTab === "security" ? (
          <SecurityWorkspace
            datasets={datasets}
            reports={reports}
            roles={roles}
            activeRoleId={activeRoleId}
            onSelectPreviewRole={onSelectPreviewRole}
            onSecurityChanged={onSecurityChanged}
            onNotify={onNotify}
          />
        ) : (
          <div className="mx-auto max-w-6xl space-y-4">
            {loadError && (
              <p role="alert" className="rounded-xl border border-[#F5C2C0] bg-[#FFF5F5] px-4 py-2.5 text-[12px] text-[#B42318]">
                {loadError}
              </p>
            )}
            <div className="grid gap-5 lg:grid-cols-2">
              {/* Scheduled TS Query Refreshes */}
              <section className="flex min-w-0 flex-col rounded-2xl border border-[#E4E8E0] bg-white">
                <div className="flex items-center justify-between gap-2 border-b border-[#E4E8E0] px-5 py-4">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#E5F7D4] text-[#163300]">
                      <Clock className="h-4 w-4" aria-hidden="true" />
                    </span>
                    <div className="min-w-0">
                      <h2 className="text-[15px] font-bold text-[#111813]">Scheduled Refreshes</h2>
                      <p className="text-[12px] text-[#5E6961]">Auto-run Bun TS queries and refresh DuckDB tables</p>
                    </div>
                  </div>
                  <span className="shrink-0 rounded-full bg-[#F1F3EE] px-2.5 py-1 text-[11px] font-semibold text-[#515D54] tabular-nums">
                    {schedules.filter((s) => s.enabled).length} active
                  </span>
                </div>

                {/* Add Schedule Form */}
                <div className="space-y-2.5 border-b border-[#E4E8E0] bg-[#FAFBF9] p-4 text-[12px]">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <select
                      aria-label="Query to schedule"
                      value={schQueryId}
                      onChange={(e) => setSchQueryId(e.target.value)}
                      className="min-w-0 rounded-lg border border-[#E4E8E0] bg-white px-2.5 py-1.5"
                    >
                      {queries.map((q) => (
                        <option key={q.id} value={q.id}>
                          {q.name}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label="Refresh interval"
                      value={schInterval}
                      onChange={(e) => setSchInterval(Number(e.target.value))}
                      className="min-w-0 rounded-lg border border-[#E4E8E0] bg-white px-2.5 py-1.5"
                    >
                      <option value={5}>Every 5 minutes</option>
                      <option value={15}>Every 15 minutes</option>
                      <option value={60}>Every hour</option>
                      <option value={360}>Every 6 hours</option>
                      <option value={1440}>Daily (24h)</option>
                    </select>
                  </div>
                  <div className="flex gap-2">
                    <input
                      aria-label="Schedule label"
                      value={schName}
                      onChange={(e) => setSchName(e.target.value)}
                      placeholder="Schedule label (optional)"
                      className="min-w-0 flex-1 rounded-lg border border-[#E4E8E0] bg-white px-3 py-1.5"
                    />
                    <button
                      type="button"
                      disabled={creatingSchedule}
                      onClick={handleAddSchedule}
                      className="pressable inline-flex shrink-0 items-center gap-1 rounded-full bg-[#111813] px-4 py-1.5 font-semibold text-white hover:bg-[#163300] disabled:opacity-60"
                    >
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" /> {creatingSchedule ? "Adding..." : "Add"}
                    </button>
                  </div>
                </div>

                <div className="divide-y divide-[#F1F3EE] p-4">
                  {schedules.map((sch) => (
                    <div key={sch.id} className="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-[13px] font-semibold text-[#111813]">{sch.name}</span>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                              sch.enabled ? "bg-[#E5F7D4] text-[#163300]" : "bg-[#F1F3EE] text-[#5E6961]"
                            }`}
                          >
                            {sch.enabled ? `Every ${sch.intervalMinutes}m` : "Paused"}
                          </span>
                        </div>
                        <div className="mt-0.5 text-[11px] text-[#5E6961]">
                          Last status: <span className="font-medium text-[#111813]">{sch.lastStatus}</span>
                          {sch.nextRunAt && ` · Next: ${new Date(sch.nextRunAt).toLocaleTimeString()}`}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleToggleSchedule(sch)}
                          className="pressable tap-target flex h-7 w-7 items-center justify-center rounded-full border border-[#E4E8E0] text-[#111813] hover:bg-[#F1F3EE]"
                          title={sch.enabled ? "Pause schedule" : "Resume schedule"}
                          aria-label={sch.enabled ? `Pause schedule ${sch.name}` : `Resume schedule ${sch.name}`}
                        >
                          {sch.enabled ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                        </button>
                        <ConfirmButton
                          ariaLabel={`Delete schedule ${sch.name}`}
                          confirmTitle={`Delete "${sch.name}"?`}
                          confirmDescription="Automatic query refreshes on this schedule will stop."
                          confirmLabel="Delete"
                          onConfirm={() => handleDeleteSchedule(sch.id)}
                          className="tap-target flex h-7 w-7 items-center justify-center rounded-full border border-[#E4E8E0] text-[#5E6961] hover:text-[#B42318]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </ConfirmButton>
                      </div>
                    </div>
                  ))}
                </div>
              </section>

              {/* Data Threshold Alerts */}
              <section className="flex min-w-0 flex-col rounded-2xl border border-[#E4E8E0] bg-white">
                <div className="flex items-center justify-between gap-2 border-b border-[#E4E8E0] px-5 py-4">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#FEF3BA] text-[#3C2F00]">
                      <Bell className="h-4 w-4" aria-hidden="true" />
                    </span>
                    <div className="min-w-0">
                      <h2 className="text-[15px] font-bold text-[#111813]">Data Threshold Alerts</h2>
                      <p className="text-[12px] text-[#5E6961]">Watch DuckDB KPIs &amp; fire webhooks automatically</p>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={evaluating}
                    onClick={handleEvaluateAlerts}
                    className="pressable inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[#9FE870] px-3 py-1.5 text-[11px] font-bold text-[#122B05] hover:bg-[#8FDE5D]"
                  >
                    <RefreshCw className={`h-3 w-3 ${evaluating ? "animate-spin" : ""}`} aria-hidden="true" /> Check Now
                  </button>
                </div>

                {/* Add Alert Form — F14: Responsive grid prevents overflow on mobile */}
                <div className="space-y-2 border-b border-[#E4E8E0] bg-[#FAFBF9] p-4 text-[12px]">
                  <input
                    aria-label="Alert name"
                    value={altName}
                    onChange={(e) => setAltName(e.target.value)}
                    placeholder="Alert name (e.g. Margin drop alert)"
                    className="w-full rounded-lg border border-[#E4E8E0] bg-white px-3 py-1.5"
                  />
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <select
                      aria-label="Alert table"
                      value={selectedDataset?.name ?? ""}
                      disabled={!selectedDataset}
                      onChange={(e) => {
                        setAltTable(e.target.value);
                        setAltField("");
                      }}
                      className="min-w-0 rounded-lg border border-[#E4E8E0] bg-white px-2 py-1.5"
                    >
                      {!selectedDataset && <option value="">No datasets available</option>}
                      {datasets.map((d) => (
                        <option key={d.name} value={d.name}>
                          {d.name}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label="Alert aggregation"
                      value={altAgg}
                      onChange={(e) => setAltAgg(e.target.value as AggregationType)}
                      className="min-w-0 rounded-lg border border-[#E4E8E0] bg-white px-2 py-1.5"
                    >
                      <option value="sum">SUM</option>
                      <option value="avg">AVG</option>
                      <option value="count">COUNT</option>
                      <option value="measure">TS Measure</option>
                    </select>
                    <select
                      aria-label="Alert metric field"
                      value={selectedAlertField?.value ?? ""}
                      disabled={!selectedAlertField}
                      onChange={(e) => setAltField(e.target.value)}
                      className="min-w-0 rounded-lg border border-[#E4E8E0] bg-white px-2 py-1.5"
                    >
                      {!selectedAlertField && <option value="">No fields available</option>}
                      {alertFields.map((field) => (
                        <option key={field.value} value={field.value}>
                          {field.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-[80px_120px_minmax(0,1fr)_auto]">
                    <select
                      aria-label="Threshold operator"
                      value={altOp}
                      onChange={(e) => setAltOp(e.target.value as AlertOperator)}
                      className="min-w-0 rounded-lg border border-[#E4E8E0] bg-white px-2 py-1.5 font-semibold"
                    >
                      <option value="lt">&lt;</option>
                      <option value="lte">≤</option>
                      <option value="gt">&gt;</option>
                      <option value="gte">≥</option>
                      <option value="eq">=</option>
                    </select>
                    <input
                      aria-label="Threshold value"
                      type="number"
                      value={altThreshold}
                      onChange={(e) => setAltThreshold(e.target.value)}
                      placeholder="Threshold"
                      className="min-w-0 rounded-lg border border-[#E4E8E0] bg-white px-2.5 py-1.5 tabular-nums"
                    />
                    <input
                      aria-label="Optional alert webhook URL"
                      value={altWebhook}
                      autoComplete="off"
                      onChange={(e) => setAltWebhook(e.target.value)}
                      placeholder="Webhook URL (optional)"
                      className="col-span-2 min-w-0 rounded-lg border border-[#E4E8E0] bg-white px-2.5 py-1.5 sm:col-span-1"
                    />
                    <button
                      type="button"
                      disabled={creatingAlert || !selectedAlertField || !altName.trim()}
                      onClick={handleAddAlert}
                      className="pressable col-span-2 inline-flex items-center justify-center gap-1 rounded-full bg-[#111813] px-3.5 py-1.5 font-semibold text-white hover:bg-[#163300] disabled:opacity-60 sm:col-span-1"
                    >
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" /> {creatingAlert ? "Adding..." : "Add"}
                    </button>
                  </div>
                </div>

                <div className="divide-y divide-[#F1F3EE] p-4">
                  {alerts.map((a) => (
                    <div key={a.id} className="py-3 first:pt-0 last:pb-0">
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            {a.lastStatus === "triggered" ? (
                              <AlertTriangle className="h-4 w-4 shrink-0 text-[#B54708]" aria-hidden="true" />
                            ) : (
                              <CheckCircle2 className="h-4 w-4 shrink-0 text-[#3B7A57]" aria-hidden="true" />
                            )}
                            <span className="truncate text-[13px] font-semibold text-[#111813]">{a.name}</span>
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
                                a.lastStatus === "triggered"
                                  ? "bg-[#FEF3BA] text-[#3C2F00]"
                                  : "bg-[#E5F7D4] text-[#163300]"
                              }`}
                            >
                              {a.lastStatus}
                            </span>
                          </div>
                          <div className="mt-0.5 font-mono-code text-[11px] text-[#5E6961] tabular-nums">
                            {a.tableName}.{a.field} {OP_LABELS[a.operator]} {a.threshold.toLocaleString()}
                            {a.lastValue != null && (
                              <span className="ml-2 font-semibold text-[#111813]">
                                (current: {Math.round(a.lastValue * 100) / 100})
                              </span>
                            )}
                          </div>
                          {a.hasWebhookUrl && (
                            <div className="mt-1 inline-flex max-w-full items-center gap-1 rounded-full bg-[#F1F3EE] px-2 py-0.5 font-mono-code text-[10px] text-[#515D54]">
                              <Lock className="h-2.5 w-2.5 shrink-0 text-[#3B7A57]" aria-hidden="true" />
                              <span className="truncate">
                                {a.webhookOrigin ? `${a.webhookOrigin}/•••` : "Encrypted webhook configured"}
                              </span>
                            </div>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            disabled={savingAlertId !== null}
                            onClick={() => {
                              if (editingAlertId === a.id) {
                                setEditingAlertId(null);
                                setEditingWebhook("");
                              } else {
                                setEditingAlertId(a.id);
                                setEditingWebhook("");
                              }
                            }}
                            className="pressable tap-target flex h-7 w-7 items-center justify-center rounded-full border border-[#E4E8E0] text-[#5E6961] hover:bg-[#F1F3EE] hover:text-[#111813]"
                            title={a.hasWebhookUrl ? "Replace or remove webhook" : "Add webhook"}
                            aria-label={a.hasWebhookUrl ? `Edit webhook for ${a.name}` : `Add webhook for ${a.name}`}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <ConfirmButton
                            disabled={savingAlertId === a.id}
                            ariaLabel={`Delete alert ${a.name}`}
                            title="Delete alert"
                            confirmTitle={`Delete alert "${a.name}"?`}
                            confirmDescription="Threshold monitoring and webhook delivery for this alert will stop."
                            confirmLabel="Delete"
                            onConfirm={() => handleDeleteAlert(a.id)}
                            className="tap-target flex h-7 w-7 items-center justify-center rounded-full border border-[#E4E8E0] text-[#5E6961] hover:text-[#B42318]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </ConfirmButton>
                        </div>
                      </div>
                      {editingAlertId === a.id && (
                        <div className="fair-disclosure mt-2.5 flex flex-wrap items-center gap-2 rounded-lg border border-[#E4E8E0] bg-[#FAFBF9] p-2.5 text-[12px]">
                          <input
                            value={editingWebhook}
                            autoComplete="off"
                            disabled={savingAlertId === a.id}
                            aria-label="New webhook URL"
                            onChange={(e) => setEditingWebhook(e.target.value)}
                            placeholder={
                              a.hasWebhookUrl
                                ? "Enter new webhook URL to replace existing"
                                : "https://hooks.example.com/..."
                            }
                            className="min-w-[180px] flex-1 rounded-lg border border-[#E4E8E0] bg-white px-2.5 py-1.5"
                          />
                          <button
                            type="button"
                            disabled={savingAlertId === a.id || !editingWebhook.trim()}
                            onClick={() => handleSaveAlertWebhook(a.id, editingWebhook.trim())}
                            className="pressable rounded-full bg-[#111813] px-3 py-1.5 font-semibold text-white hover:bg-[#163300] disabled:opacity-50"
                          >
                            {savingAlertId === a.id ? "Saving..." : "Save URL"}
                          </button>
                          {a.hasWebhookUrl && (
                            <button
                              type="button"
                              disabled={savingAlertId === a.id}
                              onClick={() => handleSaveAlertWebhook(a.id, "")}
                              className="pressable rounded-full border border-[#F5C2C0] bg-white px-3 py-1.5 font-semibold text-[#B42318] hover:bg-[#FFF5F5] disabled:opacity-50"
                            >
                              Remove
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={savingAlertId === a.id}
                            onClick={() => {
                              setEditingAlertId(null);
                              setEditingWebhook("");
                            }}
                            className="pressable rounded-full px-2.5 py-1.5 font-semibold text-[#515D54] hover:text-[#111813]"
                          >
                            Cancel
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
