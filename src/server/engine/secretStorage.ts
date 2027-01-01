import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { HttpError } from "../httpError";

const prefix = "enc:v1:";

export class SecretStorage {
  private readonly key?: Buffer;

  constructor(value = process.env.FAIR_BI_DATA_KEY) {
    if (value !== undefined) {
      if (!/^[0-9a-f]{64}$/i.test(value)) throw new Error("FAIR_BI_DATA_KEY must contain 64 hexadecimal characters.");
      this.key = Buffer.from(value, "hex");
    }
  }

  get isConfigured(): boolean {
    return Boolean(this.key);
  }

  encrypted(value: string) {
    return value.startsWith(prefix);
  }

  seal(value: string, context: string): string {
    if (!this.key) throw new HttpError(503, "Configure FAIR_BI_DATA_KEY before storing credentials.");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(context));
    const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return prefix + Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url");
  }

  open(value: string, context: string): string {
    if (!this.encrypted(value) || !this.key) throw new Error("Stored credentials require FAIR_BI_DATA_KEY.");
    const bytes = Buffer.from(value.slice(prefix.length), "base64url");
    const cipher = createDecipheriv("aes-256-gcm", this.key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(context));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8");
  }
}
