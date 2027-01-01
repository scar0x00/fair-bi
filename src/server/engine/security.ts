import crypto from "node:crypto";
import { FairBIDatabase, escapeSqlLiteral } from "../db/duckdb";
import { HttpError } from "../httpError";
import { parseInput, permission, roleRules } from "../schemas";
import type { EmbedLink, RlsRole, RlsRule } from "@shared/types";

export class SecurityEngine {
  private readonly signingSecret: string | Buffer;

  constructor(private db: FairBIDatabase, signingSecret = process.env.FAIR_BI_EMBED_SECRET) {
    if (signingSecret !== undefined && signingSecret.length < 32 ||
        !signingSecret && process.env.NODE_ENV === "production") {
      throw new Error("FAIR_BI_EMBED_SECRET must contain at least 32 characters.");
    }
    this.signingSecret = signingSecret || crypto.randomBytes(32);
  }

  private signPayload(link: Pick<EmbedLink, "id" | "reportId" | "roleId" | "expiresAt" | "allowFilters">): Buffer {
    return crypto.createHmac("sha256", this.signingSecret)
      .update(`${link.id}:${link.reportId}:${link.roleId ?? ""}:${link.expiresAt ?? ""}:${link.allowFilters ? 1 : 0}`)
      .digest();
  }

  async revokeLegacyEmbeds() {
    await this.db.metadataExec("DELETE FROM _bi_embeds WHERE NOT regexp_full_match(token, 'fbi_[0-9a-f]{32}_[A-Za-z0-9_-]{43}')");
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

  async deleteRole(id: string): Promise<void> {
    await this.db.metadataExec(`DELETE FROM _bi_rls_roles WHERE id = ${escapeSqlLiteral(id)}`);
  }

  async listEmbeds(): Promise<EmbedLink[]> {
    const rows = await this.db.metadataQuery<{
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
    const report = await this.db.metadataOne("SELECT id FROM _bi_reports WHERE id = ?", [input.reportId]);
    if (!report) throw new HttpError(404, "Report not found.");
    if (input.roleId && !(await this.getRole(input.roleId))) throw new HttpError(400, "Role not found.");
    const id = `emb_${crypto.randomBytes(16).toString("hex")}`;
    const now = new Date().toISOString();
    const expiresAt =
      input.expiresInDays && input.expiresInDays > 0
        ? new Date(Date.now() + input.expiresInDays * 86_400_000).toISOString()
        : null;

    const link: EmbedLink = {
      id,
      token: "",
      name: input.name.trim() || "Shared Embed Link",
      reportId: input.reportId,
      roleId: input.roleId || null,
      allowFilters: input.allowFilters !== false,
      expiresAt,
      createdAt: now,
    };

    link.token = `fbi_${id.slice(4)}_${this.signPayload(link).toString("base64url")}`;

    await this.db.metadataExec(`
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
    const match = /^fbi_([0-9a-f]{32})_([a-zA-Z0-9_-]{43})$/.exec(token);
    if (!match) return null;
    const row = await this.db.metadataOne<{
      id: string;
      token: string;
      name: string;
      report_id: string;
      role_id: string | null;
      allow_filters: boolean;
      expires_at: string | null;
      created_at: string;
    }>("SELECT * FROM _bi_embeds WHERE id = ?", [`emb_${match[1]}`]);

    if (!row) return null;
    if (row.expires_at && !(Date.parse(row.expires_at) > Date.now())) {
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

    const expected = this.signPayload(embed).toString("base64url");
    if (!crypto.timingSafeEqual(Buffer.from(match[2]), Buffer.from(expected))) return null;
    const role = await this.getRole(embed.roleId);
    if (embed.roleId && !role) return null;
    return { embed, role };
  }

  async deleteEmbed(id: string): Promise<void> {
    await this.db.metadataExec(`DELETE FROM _bi_embeds WHERE id = ${escapeSqlLiteral(id)}`);
  }
}
