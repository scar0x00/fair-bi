import { randomUUID } from "node:crypto";
import { FairBIDatabase, checkQueryAbort, escapeSqlLiteral, sanitizeIdentifier, type MetadataTransaction } from "../db/duckdb";
import { HttpError } from "../httpError";
import { BunQueryEngine } from "./bunQueryEngine";
import { outboundUrl, redactOutboundUrl, safeFetch } from "./safeFetch";
import { SecretStorage } from "./secretStorage";
import { DEFAULT_VISUAL_QUERY_LIMITS, VisualQueryEngine } from "./visualQueryEngine";
import type { AlertOperator, DataAlert, QuerySchedule } from "@shared/types";

type AlertRow = {
  id: string;
  name: string;
  table_name: string;
  field: string;
  agg: DataAlert["agg"];
  operator: AlertOperator;
  threshold: number;
  webhook_url: string | null;
  enabled: boolean;
  last_value: number | null;
  last_status: DataAlert["lastStatus"];
  last_checked_at: string | null;
  last_triggered_at: string | null;
  created_at: string;
  revision: string | number | null;
  instance_id: string;
};

interface AlertEvaluationOptions {
  signal?: AbortSignal;
  reportLimits?: boolean;
}

type ActiveEvaluation = {
  controller: AbortController;
  expectedRevision: bigint;
};

type ActiveDispatch = {
  controller: AbortController;
  done: Promise<void>;
  expectedRevision: bigint;
};

type AlertControl = {
  generation: number;
  deleting: number;
  activeEvaluations: Set<ActiveEvaluation>;
  activeDispatches: Set<ActiveDispatch>;
};

export interface AutomationEngineOptions {
  fetch?: typeof safeFetch;
  revocationWaitTimeoutMs?: number;
}

function compareThreshold(val: number, op: AlertOperator, threshold: number): boolean {
  switch (op) {
    case "gt":
      return val > threshold;
    case "gte":
      return val >= threshold;
    case "lt":
      return val < threshold;
    case "lte":
      return val <= threshold;
    case "eq":
      return Math.abs(val - threshold) < 1e-6;
    default:
      return false;
  }
}

export class AutomationEngine {
  private readonly secrets = new SecretStorage();
  private readonly controls = new Map<string, AlertControl>();
  private readonly dispatchFetch: typeof safeFetch;
  private readonly revocationWaitTimeoutMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private stopped = false;

  constructor(
    private db: FairBIDatabase,
    private queryEngine: BunQueryEngine,
    private visualEngine: VisualQueryEngine,
    options?: AutomationEngineOptions
  ) {
    this.dispatchFetch = options?.fetch ?? safeFetch;
    this.revocationWaitTimeoutMs = options?.revocationWaitTimeoutMs ?? 10_000;
  }

  private getOrCreateControl(id: string): AlertControl {
    let control = this.controls.get(id);
    if (!control) {
      control = {
        generation: 0,
        deleting: 0,
        activeEvaluations: new Set(),
        activeDispatches: new Set(),
      };
      this.controls.set(id, control);
    }
    return control;
  }

  private cleanupControlIfIdle(id: string): void {
    const control = this.controls.get(id);
    if (
      control &&
      control.deleting === 0 &&
      control.activeEvaluations.size === 0 &&
      control.activeDispatches.size === 0
    ) {
      this.controls.delete(id);
    }
  }

  private async waitForDispatches(entries: Iterable<ActiveDispatch>): Promise<void> {
    const pending = Array.from(entries, (entry) => entry.done);
    if (pending.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new HttpError(503, "Alert change was saved, but webhook cancellation has not settled."));
          }, this.revocationWaitTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private webhookContext(id: string): string {
    return `alert:${id}:webhook_url`;
  }

  private readWebhookUrl(row: Pick<AlertRow, "id" | "webhook_url">): string {
    const stored = row.webhook_url ?? "";
    if (!stored) return "";
    return this.secrets.encrypted(stored)
      ? this.secrets.open(stored, this.webhookContext(row.id))
      : stored;
  }

  private formatAlert(row: AlertRow, webhookUrl: string): DataAlert {
    return {
      id: row.id,
      name: row.name,
      tableName: row.table_name,
      field: row.field,
      agg: row.agg,
      operator: row.operator,
      threshold: Number(row.threshold),
      hasWebhookUrl: Boolean(webhookUrl),
      webhookOrigin: webhookUrl ? redactOutboundUrl(webhookUrl) : null,
      enabled: Boolean(row.enabled),
      lastValue: row.last_value != null ? Number(row.last_value) : null,
      lastStatus: row.last_status ?? "idle",
      lastCheckedAt: row.last_checked_at,
      lastTriggeredAt: row.last_triggered_at,
      createdAt: row.created_at,
    };
  }

  async migrateSecrets(tx: MetadataTransaction): Promise<boolean> {
    const rows = await tx.query<Pick<AlertRow, "id" | "webhook_url">>("SELECT id, webhook_url FROM _bi_alerts WHERE webhook_url <> ''");
    let migrated = false;
    for (const row of rows) {
      const raw = row.webhook_url ?? "";
      if (this.secrets.encrypted(raw)) {
        this.secrets.open(raw, this.webhookContext(row.id));
        continue;
      }
      await tx.exec(
        "UPDATE _bi_alerts SET webhook_url = ? WHERE id = ?",
        [this.secrets.seal(raw, this.webhookContext(row.id)), row.id]
      );
      migrated = true;
    }
    return migrated;
  }

  start(pollIntervalMs = 30_000): void {
    this.stopped = false;
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch(() => {
        console.error("[fair-bi] Scheduler tick failed.");
      });
    }, pollIntervalMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const control of this.controls.values()) {
      control.generation += 1;
      for (const entry of control.activeEvaluations) {
        entry.controller.abort(new Error("Automation engine stopped."));
      }
      for (const entry of control.activeDispatches) {
        entry.controller.abort(new Error("Automation engine stopped."));
      }
    }
  }

  async listSchedules(): Promise<QuerySchedule[]> {
    const rows = await this.db.metadataQuery<{
      id: string;
      query_id: string;
      name: string;
      interval_minutes: number;
      enabled: boolean;
      last_run_at: string | null;
      next_run_at: string | null;
      last_status: "idle" | "success" | "error";
      created_at: string;
    }>(`SELECT * FROM _bi_schedules ORDER BY created_at ASC`);

    return rows.map((r) => ({
      id: r.id,
      queryId: r.query_id,
      name: r.name,
      intervalMinutes: Number(r.interval_minutes),
      enabled: Boolean(r.enabled),
      lastRunAt: r.last_run_at,
      nextRunAt: r.next_run_at,
      lastStatus: r.last_status ?? "idle",
      createdAt: r.created_at,
    }));
  }

  async listAlerts(): Promise<DataAlert[]> {
    const rows = await this.db.metadataQuery<AlertRow>(`SELECT * FROM _bi_alerts ORDER BY created_at ASC`);
    return rows.map((row) => this.formatAlert(row, this.readWebhookUrl(row)));
  }

  async createAlert(input: {
    name: string;
    tableName: string;
    field: string;
    agg: DataAlert["agg"];
    operator: AlertOperator;
    threshold: number;
    webhookUrl?: string;
  }): Promise<DataAlert> {
    const webhookUrl = (input.webhookUrl ?? "").trim();
    if (webhookUrl) outboundUrl(webhookUrl);
    const id = `alt_${randomUUID().slice(0, 8)}`;
    const instanceId = randomUUID();
    const now = new Date().toISOString();
    const safeTable = sanitizeIdentifier(input.tableName);
    const storedWebhook = webhookUrl ? this.secrets.seal(webhookUrl, this.webhookContext(id)) : "";
    await this.db.metadataExec(
      `INSERT INTO _bi_alerts (id, name, table_name, field, agg, operator, threshold, webhook_url, enabled, last_status, created_at, instance_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, TRUE, 'idle', ?, ?)`,
      [id, input.name, safeTable, input.field, input.agg || "sum", input.operator || "lt", Number(input.threshold), storedWebhook, now, instanceId]
    );
    const initialRow: AlertRow = {
      id,
      name: input.name,
      table_name: safeTable,
      field: input.field,
      agg: input.agg || "sum",
      operator: input.operator || "lt",
      threshold: Number(input.threshold),
      webhook_url: storedWebhook,
      enabled: true,
      last_value: null,
      last_status: "idle",
      last_checked_at: null,
      last_triggered_at: null,
      created_at: now,
      revision: 1,
      instance_id: instanceId,
    };
    const evaluated = await this.evaluateAlertRow(initialRow);
    return evaluated ?? this.formatAlert(initialRow, webhookUrl);
  }

  async updateAlert(
    id: string,
    input: {
      name?: string;
      operator?: AlertOperator;
      threshold?: number;
      enabled?: boolean;
      webhookUrl?: string;
    }
  ): Promise<DataAlert> {
    const webhookUrl = input.webhookUrl?.trim();
    if (webhookUrl) outboundUrl(webhookUrl);
    const storedWebhook = webhookUrl ? this.secrets.seal(webhookUrl, this.webhookContext(id)) : webhookUrl ?? null;
    const revokesDelivery =
      input.enabled === false ||
      input.webhookUrl !== undefined ||
      input.operator !== undefined ||
      input.threshold !== undefined;

    const dispatchesToWait: ActiveDispatch[] = [];
    const existingControl = revokesDelivery ? this.controls.get(id) : undefined;
    if (existingControl) {
      existingControl.generation += 1;
      for (const entry of existingControl.activeEvaluations) {
        entry.controller.abort(new Error("Alert configuration changed."));
      }
      for (const entry of existingControl.activeDispatches) {
        entry.controller.abort(new Error("Alert configuration changed."));
        dispatchesToWait.push(entry);
      }
    }

    const updated = await this.db.metadataTransaction(async (tx) => {
      const row = await tx.one<AlertRow>(
        `UPDATE _bi_alerts
         SET name = COALESCE(?, name),
             operator = COALESCE(?, operator),
             threshold = COALESCE(?, threshold),
             enabled = COALESCE(?, enabled),
             webhook_url = COALESCE(?, webhook_url),
             revision = CASE WHEN ? THEN COALESCE(revision, 1) + 1 ELSE COALESCE(revision, 1) END
         WHERE id = ?
         RETURNING *`,
        [
          input.name ?? null,
          input.operator ?? null,
          input.threshold ?? null,
          input.enabled ?? null,
          storedWebhook,
          revokesDelivery,
          id,
        ]
      );
      if (!row) throw new HttpError(404, "Alert not found.");

      if (revokesDelivery) {
        const updatedRevision = BigInt(row.revision ?? 1);
        const control = this.controls.get(id);
        if (control) {
          control.generation += 1;
          for (const entry of control.activeEvaluations) {
            if (entry.expectedRevision < updatedRevision) {
              entry.controller.abort(new Error("Alert configuration changed."));
            }
          }
          for (const entry of control.activeDispatches) {
            if (entry.expectedRevision < updatedRevision) {
              entry.controller.abort(new Error("Alert configuration changed."));
              if (!dispatchesToWait.includes(entry)) dispatchesToWait.push(entry);
            }
          }
        }
      }
      return row;
    });

    if (dispatchesToWait.length > 0) {
      await this.waitForDispatches(dispatchesToWait);
    }

    return this.formatAlert(updated, webhookUrl ?? this.readWebhookUrl(updated));
  }

  async deleteAlert(id: string): Promise<void> {
    const control = this.getOrCreateControl(id);
    control.deleting += 1;
    control.generation += 1;
    for (const entry of control.activeEvaluations) {
      entry.controller.abort(new Error("Alert deleted."));
    }
    for (const entry of control.activeDispatches) {
      entry.controller.abort(new Error("Alert deleted."));
    }
    try {
      await this.db.metadataExec("DELETE FROM _bi_alerts WHERE id = ?", [id]);
      await this.waitForDispatches(control.activeDispatches);
    } finally {
      control.deleting -= 1;
      this.cleanupControlIfIdle(id);
    }
  }

  private async resolveCurrentAlert(id: string, instanceId: string): Promise<DataAlert | null> {
    if (this.stopped) return null;
    const control = this.controls.get(id);
    if (control && control.deleting > 0) return null;
    const fresh = await this.db.metadataOne<AlertRow>("SELECT * FROM _bi_alerts WHERE id = ?", [id]);
    if (!fresh || fresh.instance_id !== instanceId) return null;
    return this.formatAlert(fresh, this.readWebhookUrl(fresh));
  }

  private async evaluateAlertRow(row: AlertRow, options?: AlertEvaluationOptions): Promise<DataAlert | null> {
    if (this.stopped) return null;
    const alertId = row.id;
    const expectedRevision = BigInt(row.revision ?? 1);
    const expectedStoredWebhook = row.webhook_url ?? "";
    const instanceId = row.instance_id;

    const control = this.getOrCreateControl(alertId);
    if (control.deleting > 0) {
      this.cleanupControlIfIdle(alertId);
      return null;
    }

    const startGen = control.generation;
    const controller = new AbortController();
    const signal = options?.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const evalEntry: ActiveEvaluation = { controller, expectedRevision };
    control.activeEvaluations.add(evalEntry);

    const isCancelled = () =>
      this.stopped ||
      signal.aborted ||
      control.deleting > 0 ||
      control.generation !== startGen;

    const now = new Date().toISOString();
    try {
      const preCheck = await this.db.metadataOne<AlertRow>("SELECT * FROM _bi_alerts WHERE id = ?", [alertId]);
      if (isCancelled() || !preCheck) {
        return await this.resolveCurrentAlert(alertId, instanceId);
      }
      if (preCheck.instance_id !== instanceId) return null;
      if (
        !preCheck.enabled ||
        BigInt(preCheck.revision ?? 1) !== expectedRevision ||
        (preCheck.webhook_url ?? "") !== expectedStoredWebhook
      ) {
        return this.formatAlert(preCheck, this.readWebhookUrl(preCheck));
      }

      const res = await this.visualEngine.runVisualQuery(
        {
          id: `alert_eval_${alertId}`,
          pageId: "alert",
          title: preCheck.name,
          type: "kpi",
          tableName: preCheck.table_name,
          x: 0,
          y: 0,
          w: 3,
          h: 2,
          yFields: [{ field: preCheck.field, agg: preCheck.agg }],
        },
        [],
        undefined,
        { signal }
      );

      if (isCancelled()) {
        return await this.resolveCurrentAlert(alertId, instanceId);
      }

      const value = Number(res.rows[0]?.y_0 ?? 0);

      // Serialize pre-dispatch revalidation and status update against DELETE/PATCH.
      const gate = await this.db.metadataTransaction(async (tx) => {
        if (isCancelled()) return { status: "cancelled" as const };

        const fresh = await tx.one<AlertRow>("SELECT * FROM _bi_alerts WHERE id = ?", [alertId]);
        if (!fresh || fresh.instance_id !== instanceId) return { status: "deleted" as const };

        if (
          !fresh.enabled ||
          BigInt(fresh.revision ?? 1) !== expectedRevision ||
          (fresh.webhook_url ?? "") !== expectedStoredWebhook
        ) {
          return { status: "stale" as const, row: fresh };
        }

        const triggered = compareThreshold(value, fresh.operator, Number(fresh.threshold));
        const status: DataAlert["lastStatus"] = triggered ? "triggered" : "ok";
        const triggeredAt = triggered ? now : fresh.last_triggered_at;

        const updated = await tx.one<AlertRow>(
          `UPDATE _bi_alerts
           SET last_value = ?, last_status = ?, last_checked_at = ?, last_triggered_at = ?
           WHERE id = ?
             AND enabled = TRUE
             AND COALESCE(revision, 1) = ?
             AND COALESCE(webhook_url, '') = ?
             AND instance_id = ?
           RETURNING *`,
          [value, status, now, triggeredAt, alertId, expectedRevision, expectedStoredWebhook, instanceId]
        );
        if (!updated) return { status: "deleted" as const };

        // Re-decrypt webhook destination only after metadata revalidation succeeds.
        let dispatchUrl: string | null = null;
        if (triggered && expectedStoredWebhook) {
          const decrypted = this.readWebhookUrl(updated);
          if (decrypted && /^https?:\/\//i.test(decrypted)) {
            dispatchUrl = decrypted;
          }
        }

        return { status: "ready" as const, row: updated, dispatchUrl };
      });

      // Synchronous check before registering and starting outbound dispatch (no await gap).
      if (isCancelled()) {
        return await this.resolveCurrentAlert(alertId, instanceId);
      }
      if (gate.status === "deleted") {
        return null;
      }
      if (gate.status === "stale") {
        return this.formatAlert(gate.row, this.readWebhookUrl(gate.row));
      }
      if (gate.status !== "ready") {
        return await this.resolveCurrentAlert(alertId, instanceId);
      }

      if (gate.dispatchUrl) {
        let resolveDispatch!: () => void;
        const dispatchDone = new Promise<void>((resolve) => {
          resolveDispatch = resolve;
        });
        const dispatchEntry: ActiveDispatch = {
          controller,
          done: dispatchDone,
          expectedRevision,
        };
        control.activeDispatches.add(dispatchEntry);
        try {
          await this.dispatchFetch(
            gate.dispatchUrl,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              signal,
              body: JSON.stringify({
                source: "fair-bi",
                alert: gate.row.name,
                table: gate.row.table_name,
                field: gate.row.field,
                agg: gate.row.agg,
                operator: gate.row.operator,
                threshold: Number(gate.row.threshold),
                value,
                triggeredAt: now,
              }),
            },
            64 * 1024
          ).catch(() => {
            // best-effort webhook delivery
          });
        } finally {
          control.activeDispatches.delete(dispatchEntry);
          resolveDispatch();
        }
      }

      if (isCancelled()) {
        return await this.resolveCurrentAlert(alertId, instanceId);
      }

      return this.formatAlert(gate.row, gate.dispatchUrl ?? this.readWebhookUrl(gate.row));
    } catch (err) {
      if (isCancelled()) {
        return await this.resolveCurrentAlert(alertId, instanceId);
      }
      if (err instanceof HttpError && (err.status === 413 || err.status === 429 || err.status === 503)) {
        if (options?.reportLimits) throw err;
        if (err.status === 429 || err.status === 503) {
          return await this.resolveCurrentAlert(alertId, instanceId);
        }
      }
      const updated = await this.db.metadataTransaction(async (tx) => {
        if (isCancelled()) return null;
        return tx.one<AlertRow>(
          `UPDATE _bi_alerts
           SET last_status = 'error', last_checked_at = ?
           WHERE id = ?
             AND enabled = TRUE
             AND COALESCE(revision, 1) = ?
             AND COALESCE(webhook_url, '') = ?
             AND instance_id = ?
           RETURNING *`,
          [now, alertId, expectedRevision, expectedStoredWebhook, instanceId]
        );
      }).catch(() => null);
      if (!updated) {
        return await this.resolveCurrentAlert(alertId, instanceId);
      }
      return this.formatAlert(updated, this.readWebhookUrl(updated));
    } finally {
      control.activeEvaluations.delete(evalEntry);
      this.cleanupControlIfIdle(alertId);
    }
  }

  async evaluateAlert(id: string): Promise<DataAlert> {
    const row = await this.db.metadataOne<AlertRow>("SELECT * FROM _bi_alerts WHERE id = ?", [id]);
    if (!row) throw new HttpError(404, "Alert not found.");
    if (!row.enabled) return this.formatAlert(row, this.readWebhookUrl(row));
    const evaluated = await this.evaluateAlertRow(row);
    if (!evaluated) throw new HttpError(404, "Alert not found.");
    return evaluated;
  }

  async evaluateAllAlerts(options?: AlertEvaluationOptions): Promise<DataAlert[]> {
    checkQueryAbort(options?.signal);
    if (this.stopped) return [];
    const rows = await this.db.metadataQuery<AlertRow>(`SELECT * FROM _bi_alerts ORDER BY created_at ASC`);
    const evaluated: DataAlert[] = [];
    const batchSize = DEFAULT_VISUAL_QUERY_LIMITS.maxConcurrent;
    for (let offset = 0; offset < rows.length; offset += batchSize) {
      checkQueryAbort(options?.signal);
      const batch = rows.slice(offset, offset + batchSize);
      const results = await Promise.all(batch.map((row) => row.enabled
        ? this.evaluateAlertRow(row, options)
        : this.formatAlert(row, this.readWebhookUrl(row))));
      evaluated.push(...results.filter((alert) => alert !== null));
    }
    checkQueryAbort(options?.signal);
    return evaluated;
  }

  async tick(): Promise<void> {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      const schedules = await this.listSchedules();
      const nowMs = Date.now();
      let ranAny = false;

      for (const sch of schedules) {
        if (this.stopped) return;
        if (!sch.enabled) continue;
        const dueMs = sch.nextRunAt ? Date.parse(sch.nextRunAt) : 0;
        if (dueMs > nowMs) continue;

        const qRow = await this.db.metadataOne<{
          id: string;
          name: string;
          target_table: string;
          code: string;
          params_json: string;
        }>(`SELECT id, name, target_table, code, params_json FROM _bi_queries WHERE id = ${escapeSqlLiteral(sch.queryId)}`);

        if (!qRow) continue;

        let params: Record<string, unknown> = {};
        try {
          params = JSON.parse(qRow.params_json || "{}");
        } catch {
          params = {};
        }

        const res = await this.queryEngine.execute({
          queryId: qRow.id,
          code: qRow.code,
          targetTable: qRow.target_table,
          displayName: qRow.name,
          params,
          persist: true,
        });

        const nowIso = new Date().toISOString();
        const nextIso = new Date(Date.now() + Math.max(1, sch.intervalMinutes) * 60_000).toISOString();
        await this.db.metadataExec(`
          UPDATE _bi_schedules
          SET last_run_at = ${escapeSqlLiteral(nowIso)},
              next_run_at = ${escapeSqlLiteral(nextIso)},
              last_status = ${escapeSqlLiteral(res.status)}
          WHERE id = ${escapeSqlLiteral(sch.id)}
        `);
        ranAny = true;
      }

      if (ranAny && !this.stopped) {
        await this.evaluateAllAlerts();
      }
    } finally {
      this.ticking = false;
    }
  }
}
