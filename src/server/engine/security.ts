import crypto from "node:crypto";
import { BLANK_REPORT_INSTANCE_PATTERN, FairBIDatabase, escapeSqlLiteral } from "../db/duckdb";
import { HttpError } from "../httpError";
import { parseInput, permission, roleRules } from "../schemas";
import type { CreatedEmbedLink, EmbedLink, Report, RlsRole, RlsRule } from "@shared/types";

function hashEmbedToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export class SecurityEngine {
  private readonly signingSecret: string | Buffer;

  constructor(private db: FairBIDatabase, signingSecret = process.env.FAIR_BI_EMBED_SECRET) {
    if (signingSecret !== undefined && signingSecret.length < 32 ||
        !signingSecret && process.env.NODE_ENV === "production") {
      throw new Error("FAIR_BI_EMBED_SECRET must contain at least 32 characters.");
    }
    this.signingSecret = signingSecret || crypto.randomBytes(32);
  }

  private signPayload(
    link: Pick<EmbedLink, "id" | "reportId" | "roleId" | "expiresAt" | "allowFilters">,
    reportInstanceId: string
  ): Buffer {
    return crypto.createHmac("sha256", this.signingSecret)
      .update(`${link.id}:${link.reportId}:${reportInstanceId}:${link.roleId ?? ""}:${link.expiresAt ?? ""}:${link.allowFilters ? 1 : 0}`)
      .digest();
  }

  async revokeStaleEmbeds() {
    await this.db.metadataExec(`
      DELETE FROM _bi_embeds
      WHERE NOT regexp_full_match(token_hash, '[0-9a-f]{64}')
         OR NOT EXISTS (
           SELECT 1 FROM _bi_reports r
           WHERE r.id = _bi_embeds.report_id
             AND r.instance_id = _bi_embeds.report_instance_id
             AND NOT regexp_full_match(r.instance_id, ?)
         )
    `, [BLANK_REPORT_INSTANCE_PATTERN]);
  }

  async listRoles(): Promise<RlsRole[]> {
    const rows = await this.db.metadataQuery<{
      id: string;
      name: string;
      description: string;
      permission: RlsRole["permission"];
      rules_json: string;
      created_at: string;
    }>(`SELECT * FROM _bi_rls_roles ORDER BY created_at ASC`);

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description ?? "",
      permission: parseInput(permission, r.permission),
      rules: parseInput(roleRules, JSON.parse(r.rules_json || "[]")),
      createdAt: r.created_at,
    }));
  }

  async getRole(roleId: string | null | undefined): Promise<RlsRole | null> {
    if (!roleId) return null;
    const row = await this.db.metadataOne<{
      id: string;
      name: string;
      description: string;
      permission: RlsRole["permission"];
      rules_json: string;
      created_at: string;
    }>("SELECT * FROM _bi_rls_roles WHERE id = ?", [roleId]);
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      description: row.description ?? "",
      permission: parseInput(permission, row.permission),
      rules: parseInput(roleRules, JSON.parse(row.rules_json || "[]")),
      createdAt: row.created_at,
    };
  }

  async createRole(input: {
    name: string;
    description?: string;
    permission?: RlsRole["permission"];
    rules: RlsRule[];
  }): Promise<RlsRole> {
    const id = `role_${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const role: RlsRole = {
      id,
      name: input.name.trim(),
      description: input.description ?? "",
      permission: input.permission ?? "viewer",
      rules: input.rules ?? [],
      createdAt: now,
    };
    await this.db.metadataExec(`
      INSERT INTO _bi_rls_roles (id, name, description, permission, rules_json, created_at)
      VALUES (
        ${escapeSqlLiteral(role.id)},
        ${escapeSqlLiteral(role.name)},
        ${escapeSqlLiteral(role.description)},
        ${escapeSqlLiteral(role.permission)},
        ${escapeSqlLiteral(JSON.stringify(role.rules))},
        ${escapeSqlLiteral(now)}
      )
    `);
    return role;
  }

  async updateRole(id: string, input: {
    name: string;
    description?: string;
    permission?: RlsRole["permission"];
    rules: RlsRule[];
  }): Promise<RlsRole> {
    const existing = await this.getRole(id);
    if (!existing) throw new HttpError(404, "Role not found.");
    const role: RlsRole = {
      ...existing,
      name: input.name.trim(),
      description: input.description ?? "",
      permission: input.permission ?? existing.permission,
      rules: input.rules ?? [],
    };
    await this.db.metadataExec(
      `UPDATE _bi_rls_roles
       SET name = ?, description = ?, permission = ?, rules_json = ?
       WHERE id = ?`,
      [role.name, role.description, role.permission, JSON.stringify(role.rules), id]
    );
    return role;
  }

  async deleteRole(id: string): Promise<void> {
    await this.db.metadataExec(`DELETE FROM _bi_rls_roles WHERE id = ${escapeSqlLiteral(id)}`);
  }

  async listEmbeds(): Promise<EmbedLink[]> {
    const rows = await this.db.metadataQuery<{
      id: string;
      name: string;
      report_id: string;
      role_id: string | null;
      allow_filters: boolean;
      expires_at: string | null;
      created_at: string;
    }>(`
      SELECT e.id, e.name, e.report_id, e.role_id, e.allow_filters, e.expires_at, e.created_at
      FROM _bi_embeds e
      INNER JOIN _bi_reports r
        ON r.id = e.report_id
       AND e.report_instance_id = r.instance_id
       AND NOT regexp_full_match(r.instance_id, ?)
      ORDER BY e.created_at DESC
    `, [BLANK_REPORT_INSTANCE_PATTERN]);

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      reportId: r.report_id,
      roleId: r.role_id,
      allowFilters: Boolean(r.allow_filters),
      expiresAt: r.expires_at,
      createdAt: r.created_at,
    }));
  }

  async createEmbed(input: {
    name: string;
    reportId: string;
    roleId?: string | null;
    allowFilters?: boolean;
    expiresInDays?: number | null;
  }): Promise<CreatedEmbedLink> {
    return this.db.metadataTransaction(async (tx) => {
      const report = await tx.one<{ instance_id: string | null }>(
        "SELECT instance_id FROM _bi_reports WHERE id = ?",
        [input.reportId]
      );
      if (!report) throw new HttpError(404, "Report not found.");
      const reportInstanceId = report.instance_id;
      if (!reportInstanceId?.trim()) throw new HttpError(500, "Report instance version is unavailable.");
      if (input.roleId) {
        const role = await tx.one<{ id: string }>("SELECT id FROM _bi_rls_roles WHERE id = ?", [input.roleId]);
        if (!role) throw new HttpError(400, "Role not found.");
      }
      const id = `emb_${crypto.randomBytes(16).toString("hex")}`;
      const now = new Date().toISOString();
      const expiresAt =
        input.expiresInDays && input.expiresInDays > 0
          ? new Date(Date.now() + input.expiresInDays * 86_400_000).toISOString()
          : null;

      const link: EmbedLink = {
        id,
        name: input.name.trim() || "Shared Embed Link",
        reportId: input.reportId,
        roleId: input.roleId || null,
        allowFilters: input.allowFilters !== false,
        expiresAt,
        createdAt: now,
      };

      const token = `fbi_${id.slice(4)}_${this.signPayload(link, reportInstanceId).toString("base64url")}`;

      await tx.exec(
        `INSERT INTO _bi_embeds (id, token_hash, name, report_id, report_instance_id, role_id, allow_filters, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [link.id, hashEmbedToken(token), link.name, link.reportId, reportInstanceId, link.roleId, link.allowFilters, link.expiresAt, now]
      );
      return { ...link, token };
    });
  }

  async verifyEmbedToken(token: string): Promise<{ embed: EmbedLink; role: RlsRole | null; report: Report } | null> {
    const match = /^fbi_([0-9a-f]{32})_([a-zA-Z0-9_-]{43})$/.exec(token);
    if (!match) return null;
    const row = await this.db.metadataOne<{
      id: string;
      token_hash: string;
      name: string;
      report_id: string;
      report_instance_id: string | null;
      current_report_instance_id: string | null;
      definition_json: string;
      role_id: string | null;
      allow_filters: boolean;
      expires_at: string | null;
      created_at: string;
    }>(
      `SELECT
         e.id,
         e.token_hash,
         e.name,
         e.report_id,
         e.report_instance_id,
         r.instance_id AS current_report_instance_id,
         r.definition_json,
         e.role_id,
         e.allow_filters,
         e.expires_at,
         e.created_at
       FROM _bi_embeds e
       INNER JOIN _bi_reports r ON r.id = e.report_id
       WHERE e.id = ?`,
      [`emb_${match[1]}`]
    );

    if (!row) return null;
    const providedHash = Buffer.from(hashEmbedToken(token));
    const storedHash = Buffer.from(row.token_hash);
    if (providedHash.length !== storedHash.length || !crypto.timingSafeEqual(providedHash, storedHash)) {
      return null;
    }
    const boundInstanceId = row.report_instance_id;
    if (!boundInstanceId?.trim() || boundInstanceId !== row.current_report_instance_id) {
      return null;
    }
    if (row.expires_at && !(Date.parse(row.expires_at) > Date.now())) {
      return null;
    }

    const embed: EmbedLink = {
      id: row.id,
      name: row.name,
      reportId: row.report_id,
      roleId: row.role_id,
      allowFilters: Boolean(row.allow_filters),
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    };

    const expected = this.signPayload(embed, boundInstanceId).toString("base64url");
    const providedBuf = Buffer.from(match[2]);
    const expectedBuf = Buffer.from(expected);
    if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
      return null;
    }
    const role = await this.getRole(embed.roleId);
    if (embed.roleId && !role) return null;
    return { embed, role, report: JSON.parse(row.definition_json) as Report };
  }

  async deleteEmbed(id: string): Promise<void> {
    await this.db.metadataExec("DELETE FROM _bi_embeds WHERE id = ?", [id]);
  }
}
