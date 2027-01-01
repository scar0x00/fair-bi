import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { FairBIDatabase } from "../db/duckdb";
import { BunQueryEngine } from "../engine/bunQueryEngine";
import { VisualQueryEngine } from "../engine/visualQueryEngine";
import { AutomationEngine } from "../engine/automation";
import { ConnectorEngine } from "../engine/connectors";
import { SecurityEngine } from "../engine/security";
import { AskDataEngine } from "../engine/askDataEngine";
import { seedDemoWorkspaceIfEmpty } from "../seed";
import { createFairBIMcpServer, initializeMcpAudit } from "./mcpServer";

process.umask(0o077);
const db = new FairBIDatabase();
await db.init();
const queryEngine = new BunQueryEngine(db);
const visualEngine = new VisualQueryEngine(db);
const automation = new AutomationEngine(db, queryEngine, visualEngine);
const connectors = new ConnectorEngine(db);
const security = new SecurityEngine(db);
const askData = new AskDataEngine(db, visualEngine);
await connectors.migrateSecrets();
await askData.migrateSecrets();
await security.revokeLegacyEmbeds();
await initializeMcpAudit(db);
await seedDemoWorkspaceIfEmpty(db, queryEngine);

const server = createFairBIMcpServer({ db, queryEngine, visualEngine, automation, connectors, security, askData });
const transport = new StdioServerTransport();
await server.connect(transport);
