import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { FairBIDatabase } from "../db/duckdb";
import { BunQueryEngine } from "../engine/bunQueryEngine";
import { VisualQueryEngine } from "../engine/visualQueryEngine";
import { AutomationEngine } from "../engine/automation";
import { ConnectorEngine } from "../engine/connectors";
import { migrateOutboundSecrets } from "../engine/outboundSecrets";
import { SecurityEngine } from "../engine/security";
import { AskDataEngine } from "../engine/askDataEngine";
import { seedDemoWorkspaceIfEmpty } from "../seed";
import { createFairBIMcpServer, initializeMcpAudit } from "./mcpServer";

process.umask(0o077);
const db = new FairBIDatabase();
const queryEngine = new BunQueryEngine(db);
const visualEngine = new VisualQueryEngine(db);
const automation = new AutomationEngine(db, queryEngine, visualEngine);
const connectors = new ConnectorEngine(db);
const security = new SecurityEngine(db);
const askData = new AskDataEngine(db, visualEngine);
try {
  await db.init();
  await initializeMcpAudit(db);
  await askData.migrateSecrets();
  await migrateOutboundSecrets(db, connectors, automation);
  await security.revokeStaleEmbeds();
  await seedDemoWorkspaceIfEmpty(db, queryEngine);
} catch (error) {
  queryEngine.stop();
  db.close();
  throw error;
}

const server = createFairBIMcpServer({ db, queryEngine, visualEngine, automation, connectors, security, askData });
const transport = new StdioServerTransport();
await server.connect(transport);
