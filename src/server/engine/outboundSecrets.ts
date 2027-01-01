import type { FairBIDatabase } from "../db/duckdb";
import type { AutomationEngine } from "./automation";
import type { ConnectorEngine } from "./connectors";

const compactionKey = "outbound_secret_storage_compacted_v1";

export async function migrateOutboundSecrets(
  db: FairBIDatabase,
  connectors: ConnectorEngine,
  automation: AutomationEngine
): Promise<void> {
  const needsCompaction = await db.metadataTransaction(async (tx) => {
    const connectorsChanged = await connectors.migrateSecrets(tx);
    const alertsChanged = await automation.migrateSecrets(tx);
    if (db.getDbPath() === ":memory:") return false;
    if (connectorsChanged || alertsChanged) {
      await tx.exec("DELETE FROM _bi_settings WHERE key = ?", [compactionKey]);
      return true;
    }
    // Previously upgraded rows may already be encrypted while their old bytes
    // remain in the file. Record completion only after the file replacement.
    return !(await tx.one("SELECT key FROM _bi_settings WHERE key = ?", [compactionKey]));
  });
  if (needsCompaction) {
    await db.compactMetadata();
    await db.metadataExec("INSERT INTO _bi_settings VALUES (?, 'true', ?)", [compactionKey, new Date().toISOString()]);
  }
}
