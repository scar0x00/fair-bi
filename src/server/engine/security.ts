import crypto from "node:crypto";
import { FairBIDatabase, escapeSqlLiteral } from "../db/duckdb";
import type { EmbedLink, RlsRole, RlsRule } from "@shared/types";

export class SecurityEngine {
  private signingSecret: string;

  constructor(private db: FairBIDatabase) {
    this.signingSecret = process.env.FAIR_BI_EMBED_SECRET ?? "fair-bi-local-embed-secret-v1";
  }

  private signPayload(id: string, reportId: string): string {
    const mac = crypto
      .createHmac("sha256", this.signingSecret)
      .update(`${id}:${reportId}`)
      .digest("base64url")
      .slice(0, 22);
    return `fbi_${id.replace(/^emb_/, "")}_${mac}`;
  }

  async listRoles(): Promise<RlsRole[]> {
    const rows = await this.db.query<{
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
      permission: r.permission ?? "viewer",
      rules: JSON.parse(r.rules_json || "[]") as RlsRule[],
      createdAt: r.created_at,
    }));
  }

  async getRole(roleId: string | null | undefined): Promise<RlsRole | null> {
    if (!roleId) return null;
    const row = await this.db.queryOne<{
      id: string;
      name: string;
      description: string;
      permission: RlsRole["permission"];
      rules_json: string;
      created_at: string;
    }>(`SELECT * FROM _bi_rls_roles WHERE id = ${escapeSqlLiteral(roleId)}`);
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      description: row.description ?? "",
      permission: row.permission ?? "viewer",
      rules: JSON.parse(row.rules_json || "[]") as RlsRule[],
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
    await this.db.exec(`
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

  async deleteRole(id: string): Promise<void> {
    await this.db.exec(`DELETE FROM _bi_rls_roles WHERE id = ${escapeSqlLiteral(id)}`);
  }

  async listEmbeds(): Promise<EmbedLink[]> {
    const rows = await this.db.query<{
      id: string;
      token: string;
      name: string;
      report_id: string;
      role_id: string | null;
      allow_filters: boolean;
      expires_at: string | null;
      created_at: string;
    }>(`SELECT * FROM _bi_embeds ORDER BY created_at DESC`);

    return rows.map((r) => ({
      id: r.id,
      token: r.token,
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
  }): Promise<EmbedLink> {
    const id = `emb_${crypto.randomUUID().slice(0, 8)}`;
    const token = this.signPayload(id, input.reportId);
    const now = new Date().toISOString();
    const expiresAt =
      input.expiresInDays && input.expiresInDays > 0
        ? new Date(Date.now() + input.expiresInDays * 86_400_000).toISOString()
        : null;

    const link: EmbedLink = {
      id,
      token,
      name: input.name.trim() || "Shared Embed Link",
      reportId: input.reportId,
      roleId: input.roleId || null,
      allowFilters: input.allowFilters !== false,
      expiresAt,
      createdAt: now,
    };

    await this.db.exec(`
      INSERT INTO _bi_embeds (id, token, name, report_id, role_id, allow_filters, expires_at, created_at)
      VALUES (
        ${escapeSqlLiteral(link.id)},
        ${escapeSqlLiteral(link.token)},
        ${escapeSqlLiteral(link.name)},
        ${escapeSqlLiteral(link.reportId)},
        ${escapeSqlLiteral(link.roleId)},
        ${link.allowFilters ? "TRUE" : "FALSE"},
        ${escapeSqlLiteral(link.expiresAt)},
        ${escapeSqlLiteral(now)}
      )
    `);
    return link;
  }

  async verifyEmbedToken(token: string): Promise<{ embed: EmbedLink; role: RlsRole | null } | null> {
    const row = await this.db.queryOne<{
      id: string;
      token: string;
      name: string;
      report_id: string;
      role_id: string | null;
      allow_filters: boolean;
      expires_at: string | null;
      created_at: string;
    }>(`SELECT * FROM _bi_embeds WHERE token = ${escapeSqlLiteral(token)}`);

    if (!row) return null;
    if (row.expires_at && Date.parse(row.expires_at) < Date.now()) {
      return null;
    }

    const embed: EmbedLink = {
      id: row.id,
      token: row.token,
      name: row.name,
      reportId: row.report_id,
      roleId: row.role_id,
      allowFilters: Boolean(row.allow_filters),
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    };

    const role = await this.getRole(embed.roleId);
    return { embed, role };
  }

  async deleteEmbed(id: string): Promise<void> {
    await this.db.exec(`DELETE FROM _bi_embeds WHERE id = ${escapeSqlLiteral(id)}`);
  }
}
