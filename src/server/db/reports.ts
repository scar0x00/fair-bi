import { randomUUID } from "node:crypto";
import type { Report } from "@shared/types";
import type { FairBIDatabase, MetadataTransaction } from "./duckdb";

function revokeReportEmbeds(tx: MetadataTransaction, reportId: string) {
  return tx.exec("DELETE FROM _bi_embeds WHERE report_id = ?", [reportId]);
}

export async function saveReport(
  db: FairBIDatabase,
  report: Omit<Report, "createdAt"> & { createdAt?: string },
  replace: boolean
): Promise<Report> {
  return db.metadataTransaction(async (tx) => {
    const existing = replace ? null : await tx.one<{ created_at: string; instance_id: string | null }>(
      "SELECT created_at, instance_id FROM _bi_reports WHERE id = ?",
      [report.id]
    );
    const existingInstanceId = existing?.instance_id?.trim() ? existing.instance_id : null;
    const instanceId = existingInstanceId ?? randomUUID();
    const createdAt = report.createdAt ?? (existingInstanceId ? existing?.created_at : undefined) ?? report.updatedAt;
    const saved = { ...report, createdAt };
    if (!existingInstanceId) await revokeReportEmbeds(tx, report.id);
    await tx.exec(
      `INSERT INTO _bi_reports (id, name, description, definition_json, created_at, updated_at, instance_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         definition_json = excluded.definition_json,
         created_at = excluded.created_at,
         updated_at = excluded.updated_at,
         instance_id = excluded.instance_id`,
      [saved.id, saved.name, saved.description ?? "", JSON.stringify(saved), createdAt, saved.updatedAt, instanceId]
    );
    return saved;
  });
}

export async function deleteReport(db: FairBIDatabase, id: string) {
  await db.metadataTransaction(async (tx) => {
    await revokeReportEmbeds(tx, id);
    await tx.exec("DELETE FROM _bi_bookmarks WHERE report_id = ?", [id]);
    await tx.exec("DELETE FROM _bi_reports WHERE id = ?", [id]);
  });
}
