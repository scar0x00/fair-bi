import { FairBIDatabase, escapeSqlLiteral } from "../db/duckdb";
import { BunQueryEngine } from "./bunQueryEngine";
import { safeFetch } from "./safeFetch";
import { VisualQueryEngine } from "./visualQueryEngine";
import type { AlertOperator, DataAlert, QuerySchedule } from "@shared/types";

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
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(
    private db: FairBIDatabase,
    private queryEngine: BunQueryEngine,
    private visualEngine: VisualQueryEngine
  ) {}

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
    const rows = await this.db.metadataQuery<{
      id: string;
      name: string;
      table_name: string;
      field: string;
      agg: DataAlert["agg"];
      operator: AlertOperator;
      threshold: number;
      webhook_url: string;
      enabled: boolean;
      last_value: number | null;
      last_status: DataAlert["lastStatus"];
      last_checked_at: string | null;
      last_triggered_at: string | null;
      created_at: string;
    }>(`SELECT * FROM _bi_alerts ORDER BY created_at ASC`);

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      tableName: r.table_name,
      field: r.field,
      agg: r.agg,
      operator: r.operator,
      threshold: Number(r.threshold),
      webhookUrl: r.webhook_url ?? "",
      enabled: Boolean(r.enabled),
      lastValue: r.last_value != null ? Number(r.last_value) : null,
      lastStatus: r.last_status ?? "idle",
      lastCheckedAt: r.last_checked_at,
      lastTriggeredAt: r.last_triggered_at,
      createdAt: r.created_at,
    }));
  }

  async evaluateAlert(alert: DataAlert): Promise<DataAlert> {
    const now = new Date().toISOString();
    try {
      const res = await this.visualEngine.runVisualQuery(
        {
          id: `alert_eval_${alert.id}`,
          pageId: "alert",
          title: alert.name,
          type: "kpi",
          tableName: alert.tableName,
          x: 0,
          y: 0,
          w: 3,
          h: 2,
          yFields: [{ field: alert.field, agg: alert.agg }],
        },
        []
      );

      const value = Number(res.rows[0]?.y_0 ?? 0);
      const triggered = compareThreshold(value, alert.operator, alert.threshold);
      const status: DataAlert["lastStatus"] = triggered ? "triggered" : "ok";
      const triggeredAt = triggered ? now : alert.lastTriggeredAt;

      await this.db.metadataExec(`
        UPDATE _bi_alerts
        SET last_value = ${value},
            last_status = ${escapeSqlLiteral(status)},
            last_checked_at = ${escapeSqlLiteral(now)},
            last_triggered_at = ${escapeSqlLiteral(triggeredAt)}
        WHERE id = ${escapeSqlLiteral(alert.id)}
      `);

      if (triggered && alert.webhookUrl && /^https?:\/\//i.test(alert.webhookUrl)) {
        await safeFetch(alert.webhookUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            source: "fair-bi",
            alert: alert.name,
            table: alert.tableName,
            field: alert.field,
            agg: alert.agg,
            operator: alert.operator,
            threshold: alert.threshold,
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
      await this.db.metadataExec(`
        UPDATE _bi_alerts
        SET last_status = 'error',
            last_checked_at = ${escapeSqlLiteral(now)}
        WHERE id = ${escapeSqlLiteral(alert.id)}
      `);
      return { ...alert, lastStatus: "error", lastCheckedAt: now };
    }
  }

  async evaluateAllAlerts(): Promise<DataAlert[]> {
    const alerts = await this.listAlerts();
    const out: DataAlert[] = [];
    for (const a of alerts) {
      if (a.enabled) {
        out.push(await this.evaluateAlert(a));
      } else {
        out.push(a);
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
