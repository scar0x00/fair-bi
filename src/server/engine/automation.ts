import { randomUUID } from "node:crypto";
import { FairBIDatabase, escapeSqlLiteral, sanitizeIdentifier } from "../db/duckdb";
import { HttpError } from "../httpError";
import { BunQueryEngine } from "./bunQueryEngine";
import { outboundUrl, redactOutboundUrl, safeFetch } from "./safeFetch";
import { SecretStorage } from "./secretStorage";
import { VisualQueryEngine } from "./visualQueryEngine";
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
};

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
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(
    private db: FairBIDatabase,
    private queryEngine: BunQueryEngine,
    private visualEngine: VisualQueryEngine
  ) {}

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
      hasWebhookUrl: Boolean(webhookUrl || (row.webhook_url ?? "")),
      webhookOrigin: webhookUrl ? redactOutboundUrl(webhookUrl) : null,
      enabled: Boolean(row.enabled),
      lastValue: row.last_value != null ? Number(row.last_value) : null,
      lastStatus: row.last_status ?? "idle",
      lastCheckedAt: row.last_checked_at,
      lastTriggeredAt: row.last_triggered_at,
      createdAt: row.created_at,
    };
  }

  async migrateSecrets(): Promise<boolean> {
    const rows = await this.db.metadataQuery<AlertRow>("SELECT * FROM _bi_alerts");
    let migrated = false;
    for (const row of rows) {
      const raw = row.webhook_url ?? "";
      if (!raw || this.secrets.encrypted(raw)) continue;
      await this.db.metadataExec(
        "UPDATE _bi_alerts SET webhook_url = ? WHERE id = ?",
        [this.secrets.seal(raw, this.webhookContext(row.id)), row.id]
      );
      migrated = true;
    }
    return migrated;
  }

  start(pollIntervalMs = 30_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch(() => {
        console.error("[fair-bi] Scheduler tick failed.");
      });
    }, pollIntervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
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
    const now = new Date().toISOString();
    const safeTable = sanitizeIdentifier(input.tableName);
    const storedWebhook = webhookUrl ? this.secrets.seal(webhookUrl, this.webhookContext(id)) : "";
    await this.db.metadataExec(
      `INSERT INTO _bi_alerts (id, name, table_name, field, agg, operator, threshold, webhook_url, enabled, last_status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, TRUE, 'idle', ?)`,
      [id, input.name, safeTable, input.field, input.agg || "sum", input.operator || "lt", Number(input.threshold), storedWebhook, now]
    );
    return this.evaluateAlertRow({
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
    });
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
    const existing = await this.db.metadataOne<AlertRow>("SELECT * FROM _bi_alerts WHERE id = ?", [id]);
    if (!existing) throw new HttpError(404, "Alert not found.");

    let nextStoredWebhook = existing.webhook_url ?? "";
    let nextDecryptedWebhook: string;
    if (input.webhookUrl === undefined) {
      nextDecryptedWebhook = this.readWebhookUrl(existing);
    } else {
      const trimmed = input.webhookUrl.trim();
      if (!trimmed) {
        nextStoredWebhook = "";
        nextDecryptedWebhook = "";
      } else {
        outboundUrl(trimmed);
        nextStoredWebhook = this.secrets.seal(trimmed, this.webhookContext(id));
        nextDecryptedWebhook = trimmed;
      }
    }

    const updated: AlertRow = {
      ...existing,
      name: input.name ?? existing.name,
      operator: input.operator ?? existing.operator,
      threshold: input.threshold ?? existing.threshold,
      enabled: input.enabled ?? existing.enabled,
      webhook_url: nextStoredWebhook,
    };

    await this.db.metadataExec(
      "UPDATE _bi_alerts SET name = ?, operator = ?, threshold = ?, enabled = ?, webhook_url = ? WHERE id = ?",
      [updated.name, updated.operator, Number(updated.threshold), Boolean(updated.enabled), nextStoredWebhook, id]
    );
    return this.formatAlert(updated, nextDecryptedWebhook);
  }

  private async evaluateAlertRow(row: AlertRow): Promise<DataAlert> {
    const now = new Date().toISOString();
    const webhookUrl = this.readWebhookUrl(row);
    const alert = this.formatAlert(row, webhookUrl);
    try {
      const res = await this.visualEngine.runVisualQuery(
        {
          id: `alert_eval_${row.id}`,
          pageId: "alert",
          title: row.name,
          type: "kpi",
          tableName: row.table_name,
          x: 0,
          y: 0,
          w: 3,
          h: 2,
          yFields: [{ field: row.field, agg: row.agg }],
        },
        []
      );

      const value = Number(res.rows[0]?.y_0 ?? 0);
      const triggered = compareThreshold(value, row.operator, Number(row.threshold));
      const status: DataAlert["lastStatus"] = triggered ? "triggered" : "ok";
      const triggeredAt = triggered ? now : row.last_triggered_at;

      await this.db.metadataExec(
        "UPDATE _bi_alerts SET last_value = ?, last_status = ?, last_checked_at = ?, last_triggered_at = ? WHERE id = ?",
        [value, status, now, triggeredAt, row.id]
      );

      if (triggered && webhookUrl && /^https?:\/\//i.test(webhookUrl)) {
        await safeFetch(webhookUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            source: "fair-bi",
            alert: row.name,
            table: row.table_name,
            field: row.field,
            agg: row.agg,
            operator: row.operator,
            threshold: Number(row.threshold),
            value,
            triggeredAt: now,
          }),
        }, 64 * 1024).catch(() => {
          // best-effort webhook delivery
        });
      }

      return {
        ...alert,
        lastValue: value,
        lastStatus: status,
        lastCheckedAt: now,
        lastTriggeredAt: triggeredAt,
      };
    } catch {
      await this.db.metadataExec(
        "UPDATE _bi_alerts SET last_status = 'error', last_checked_at = ? WHERE id = ?",
        [now, row.id]
      );
      return { ...alert, lastStatus: "error", lastCheckedAt: now };
    }
  }

  async evaluateAlert(id: string): Promise<DataAlert> {
    const row = await this.db.metadataOne<AlertRow>("SELECT * FROM _bi_alerts WHERE id = ?", [id]);
    if (!row) throw new HttpError(404, "Alert not found.");
    return this.evaluateAlertRow(row);
  }

  async evaluateAllAlerts(): Promise<DataAlert[]> {
    const rows = await this.db.metadataQuery<AlertRow>(`SELECT * FROM _bi_alerts ORDER BY created_at ASC`);
    const out: DataAlert[] = [];
    for (const row of rows) {
      if (row.enabled) {
        out.push(await this.evaluateAlertRow(row));
      } else {
        out.push(this.formatAlert(row, this.readWebhookUrl(row)));
      }
    }
    return out;
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const schedules = await this.listSchedules();
      const nowMs = Date.now();
      let ranAny = false;

      for (const sch of schedules) {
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

      if (ranAny) {
        await this.evaluateAllAlerts();
      }
    } finally {
      this.ticking = false;
    }
  }
}
