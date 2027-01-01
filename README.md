# Fair BI

Open-source web Business Intelligence studio built as a modern Power BI alternative — powered by **Bun**, **TypeScript queries**, **DuckDB persistence**, and **Apache ECharts**.

## Key Features

- **Report Canvas (Apache ECharts):** Multi-page interactive dashboards with 15 visual types (KPI tiles, Line, Area, Column, Bar, Stacked Bar, Combo, Donut, Pie, Treemap, Funnel, Scatter, Heatmap, Gauge, and interactive Data Tables), live cross-filtering across visuals, pill slicers, Focus Mode, CSV/PNG export, and JSON report import/export.
- **TypeScript Query Studio:** Author data transformations, joins, window calculations, and web connectors in TypeScript using the built-in `ctx` SDK (`ctx.table()`, `ctx.df()`, `ctx.fetchJson()`, `ctx.math`, `ctx.date`, `ctx.params`). QuickJS executes queries in a bounded WebAssembly runtime and persists typed results in DuckDB.
- **DuckDB Persistence Layer:** Query results and uploads persist at `FAIR_BI_DB_PATH`. Fair BI stores application metadata in the adjacent `.metadata.duckdb` file.
- **Data Explorer & Profiler:** Browse every persisted DuckDB table with instant column profiling (distinct count, null count, min/max/avg), full-text search, sorting, pagination, CSV/JSON upload, and export.
- **Semantic Model & Data Lineage:** Interactive visual ER diagram to link tables (`1:N`, `N:1`, `1:1`) for model-wide cross-filtering, automatic end-to-end **Data Lineage DAG** (`Sources → Bun TS Queries → DuckDB Tables → Measures → Reports`), topological refresh ordering, and reusable TypeScript/DuckDB calculated measures.
- **Built-in MCP Server (`/mcp` + stdio):** Full Model Context Protocol server (22 tools, 3 resources, 2 agent playbooks) over Streamable HTTP (`/mcp`) and local stdio (`bun run mcp:stdio`), complete with an in-browser MCP Tool Playground and live Agent Audit Log.
- **External Data Connectors:** Sync PostgreSQL, MySQL, S3 / Cloudflare R2 / MinIO Parquet, HTTP Parquet URLs, REST JSON APIs, and remote CSVs straight into DuckDB tables.
- **RBAC, Row-Level Security (RLS) & Signed Embeds:** Server-enforced row filters per role with "View As" preview and HMAC-signed read-only `/embed/:token` URLs & `<iframe>` snippets.
- **Natural-Language Ask Data (LiteLLM & Multi-Provider):** Ask plain-English questions and pin generated ECharts visuals directly to any report page. Supports LiteLLM Proxy, OpenRouter, OpenAI, Google Gemini, Anthropic, Ollama, plus a zero-key built-in DuckDB NL engine.
- **Bookmarks, Schedules, Threshold Alerts & Command Palette (`⌘K`):** Save and switch filter views, schedule recurring Bun TS query refreshes, configure KPI threshold alerts with webhook notifications, and navigate anything with `Cmd+K` / `Ctrl+K`.

## Run with Docker

Copy `.env.example` to `.env`. Generate a distinct value for each of the four fields with `openssl rand -hex 32`. Keep a secure copy of the data key and embed signing secret for use when restoring the database.

```bash
docker compose up -d --build
```

The Compose service publishes port `3000` on IPv4 loopback (`127.0.0.1:3000:3000`) and persists both database files in the `fair-bi-data` volume. Because remote and bridged container traffic cannot use plaintext HTTP for authenticated REST, session, MCP, or embed endpoints, configure one of the TLS deployment modes below (direct TLS via mounted PEM files or a private, explicitly trusted HTTPS reverse proxy). `GET /api/health` remains available over HTTP for container and load-balancer health probes.

The optional LiteLLM profile runs on a private Compose network without a published port or internet egress. To enable it, set `FAIR_BI_LITELLM_MASTER_KEY` to `sk-` followed by a new 64-character hexadecimal secret. Set `FAIR_BI_AI_API_KEY` to the credential Fair BI should use with the sidecar, then run `docker compose --profile litellm up -d`. To use a hosted AI provider, configure its HTTPS endpoint directly in Fair BI or configure a separately operated HTTPS LiteLLM gateway.

## Run locally with Bun

```bash
bun install --frozen-lockfile
bun run build
bun run start
```

The default development server binds to `127.0.0.1:3000`. Run `bun run dev` to use the Vite interface on `127.0.0.1:5173`. For a single-user local development session, Fair BI accepts direct loopback HTTP connections (`127.0.0.1`, `::1`, `localhost`) without proxy forwarding headers, and accepts loopback API and MCP clients without credentials when authentication is unconfigured. Use `FAIR_BI_API_TOKEN`, `FAIR_BI_MCP_TOKEN`, and `FAIR_BI_EMBED_SECRET` for production, a non-loopback bind, or a reverse-proxied deployment. Use independent random values of at least 32 characters.

## Transport Security & Deployment Modes

Fair BI enforces HTTPS (`426 Upgrade Required` on plaintext HTTP) for all remote REST API (`/api/*` except `GET /api/health`), `/session`, `/mcp`, `/embed/:token`, and credential-bearing requests. HTTPS responses include `Strict-Transport-Security` and set the `Secure` attribute on session cookies. Three deployment modes are supported:

1. **Local loopback development (HTTP):** Run directly on `127.0.0.1` or `::1` without proxy headers (`bun run dev` or `bun run start`). Plaintext HTTP is permitted only when both the socket peer IP and request host are loopback and no forwarded proxy headers are present.
2. **Trusted HTTPS reverse proxy (private network / loopback):** Terminate TLS at a reverse proxy (Caddy, nginx, Traefik, etc.) on a private or loopback link. Set `FAIR_BI_TRUSTED_PROXIES` to the comma-separated private or loopback IP addresses or CIDR ranges of that proxy (for example `127.0.0.1` or `172.18.0.0/16`), and set `FAIR_BI_PUBLIC_ORIGIN` to the canonical `https://` browser origin (for example `https://bi.example.com`). The proxy must preserve the `Host` header and send `X-Forwarded-Proto: https` (or RFC 7239 `Forwarded: proto=https`). Forwarded scheme headers from untrusted peers are ignored, and plaintext `http` forwarded by a trusted proxy is rejected with `426`.
3. **Direct TLS termination:** Set `FAIR_BI_TLS_CERT_FILE` and `FAIR_BI_TLS_KEY_FILE` (and optionally `FAIR_BI_TLS_CA_FILE`) to readable PEM files (mounted read-only in Docker) so Bun serves HTTPS directly without an intermediate proxy. If the certificate does not include `127.0.0.1` in its SAN, set `FAIR_BI_PUBLIC_ORIGIN` to the canonical `https://` hostname on the certificate so the container health check verifies TLS against that hostname.

Use `FAIR_BI_ALLOWED_ORIGINS` for additional browser origins and `FAIR_BI_EMBED_FRAME_ORIGINS` for sites that may frame shared reports. Both accept comma-separated exact origins with no trailing slash. A shared report remains available as a standalone URL.

### Client IP identity and request quotas

Fair BI meters sign-in, unauthenticated API and MCP traffic (including public embeds), and authenticated traffic in three independent quotas. Each has a per-client budget and a higher aggregate ceiling per ingress peer. Authenticated requests are keyed by credential and client IP. Browser sessions share the quota of the credential used to sign in. Each quota holds up to 4,096 active counters. When a table fills, identities that need a new counter receive HTTP `429` until space opens as counters expire. Rate-limit responses include `Retry-After`.

Fair BI uses the socket peer IP by default. For peers in `FAIR_BI_TRUSTED_PROXIES`, it uses a single header selected by `FAIR_BI_CLIENT_IP_HEADER`. The default is `X-Forwarded-For`. Set it to `Forwarded` or `X-Real-IP` if your ingress supplies that header. For address chains, Fair BI walks from right to left and selects the first hop outside the trusted proxy ranges. It uses the peer IP if the selected header is absent, a hop is unusable before a client is found, or every hop is trusted.

Configure the outermost proxy to strip incoming forwarding headers and set the chosen header from its connection peer. Trusted downstream proxies may append their upstream peer to an address chain. If you choose `X-Real-IP`, have the proxy overwrite it with a single verified client address. Limit the trusted ranges to proxies you control. You can also enforce per-client limits at the ingress to protect the shared aggregate quota. See [MDN's guidance on X-Forwarded-For](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/X-Forwarded-For) and [RFC 7239](https://datatracker.ietf.org/doc/html/rfc7239#section-8.1).

## Workspace access and MCP

The workspace token grants full Studio and REST access. REST clients can send it as `Authorization: Bearer <token>`. Browser sign-in exchanges it for an eight-hour HTTP-only session.

In Governance, create a role with row rules, then configure `FAIR_BI_ROLE_TOKENS` as a JSON object that maps role IDs to unique random tokens of at least 32 characters. Restart Fair BI to load it. Scoped credentials can read reports and query data through their row rules. Editors and scoped admins can also manage bookmarks for their role. The workspace administrator manages data, authored reports, model definitions and sharing. **View as role** is a preview for the workspace administrator.

For Streamable HTTP, configure the MCP client with the `/mcp` URL and an `Authorization: Bearer <token>` header. Use a role token for scoped report, visual and Ask Data tools. `FAIR_BI_MCP_TOKEN` grants full workspace access to the MCP client. For a local stdio agent running as the operator, run `bun run mcp:stdio` with the same database and security settings. Stop the web server first when both processes use the same DuckDB files.

## Upgrade an existing workspace

1. Stop the API, scheduler and stdio MCP processes. Back up the existing database and any adjacent metadata file. On an existing Compose volume, ensure the application user `bun` owns the files and can write to `/data`.
2. Set `FAIR_BI_DATA_KEY` to a 64-character hexadecimal key before startup if the workspace already stores AI or connector credentials. Fair BI copies legacy metadata into `<FAIR_BI_DB_PATH>.metadata.duckdb` and converts stored credentials to AES-256-GCM. Protect backups and rotate old credentials because an older file or backup can retain their plaintext. Keep the data key outside the database and store both files together when taking a backup.
3. Fair BI converts stored embed tokens to SHA-256 hashes at startup. Valid links bound to the current report instance keep working when `FAIR_BI_EMBED_SECRET` stays the same. Older unbound links and the original demo link are revoked. A role-backed embed requires an explicit rule on each queried table or a matching active one-hop relationship. An unconfigured development signing key is generated anew at startup.
4. Review existing TypeScript measures before using them in reports or alerts. Use numeric and string constants, arithmetic, comparisons, ternaries, and the helpers `sum`, `avg`, `min`, `max`, `count`, and `countDistinct`. DuckDB measures support aggregate calls and a bounded set of scalar helpers including `NULLIF`, `COALESCE`, `ROUND`, and `ABS`.
5. Review outbound destinations. HTTP/HTTPS connectors, S3 endpoints, AI providers, and alert webhooks use HTTPS with certificate verification. A trusted private origin can be added explicitly in `FAIR_BI_OUTBOUND_PRIVATE_ORIGINS`, which also permits HTTP for that origin. Database connectors use a PostgreSQL or MySQL URI with a database name, verified TLS, a read-only remote user and a single SELECT query. Set `FAIR_BI_DB_CONNECTOR_HOSTS` to exact comma-separated `hostname:port` values for trusted private DBs. S3 supports individual Parquet objects or a bounded `prefix/*.parquet` listing.

CSV, JSON, and Parquet imports support up to 50,000 rows and 16 MiB per import. Dataset exports stream up to 50,000 rows. Use the report table visual for paged exploration of larger pre-existing tables.

### Embed links and backups

Governance shows the URL and lets you copy an iframe snippet when you create a share. Copy them before leaving or dismissing the panel. API clients receive the token in the response from `POST /api/security/embeds`. The list endpoint returns share metadata for managing and revoking links.

Pre-upgrade database files, snapshots and backups can contain plaintext bearer tokens that can still open live reports. Restrict access to those copies and retire them when your retention policy allows. To rotate a link, revoke it in Governance, create a new one, and update any shared URLs and iframes. Rotate sensitive links after upgrading, especially if an older copy may have been exposed.

### Connector & alert URLs and backups

Fair BI encrypts external connector configurations (including URLs, endpoints, S3 URIs, connection strings, headers, and keys) and alert webhook URLs at rest using AES-256-GCM with `FAIR_BI_DATA_KEY`. API and MCP responses summarize destinations using their scheme, host, port, and a presence indicator. Configure `FAIR_BI_DATA_KEY` before saving a connector or setting a webhook URL, and use the same key on every startup of a workspace with stored credentials. The built-in public exchange-rate connector and alerts without webhooks can run in a local demo without a key. Use an empty `webhookUrl` in `PATCH /api/alerts/:id` to remove a webhook.

When upgrading from an older version, the web server and stdio MCP both encrypt legacy destinations, scrub legacy connector errors and MCP audit messages, and rewrite the metadata database file to clear freed pages. When upgrading directly from a single-file workspace, Fair BI also rewrites the analytical file after moving its metadata. Pre-upgrade files, snapshots, backups, and analytical files split by earlier releases may still retain plaintext URLs.

- Restrict access to pre-upgrade database files and backups, and retire them when your retention policy allows.
- Keep `FAIR_BI_DATA_KEY` stored separately from database backups and back up both `<FAIR_BI_DB_PATH>` and `<FAIR_BI_DB_PATH>.metadata.duckdb` together.
- Rotate any previously plaintext incoming alert webhook URLs (via the edit action in **Automation → Schedules & Alerts** or `PATCH /api/alerts/:id`) and any credential-bearing connector URLs, API tokens, or database credentials (by recreating the connector in **Data → External Connectors** or via the API).

## Writing TypeScript Queries

```ts
import type { QueryContext } from "fair-bi/query";

export default async function query(ctx: QueryContext) {
  const sales = await ctx.df("sales_enriched");

  return sales
    .groupBy("region", (rows) => ({
      orders: rows.length,
      revenue: ctx.math.round(ctx.math.sum(rows.map((r) => Number(r.revenue))), 2),
      profit: ctx.math.round(ctx.math.sum(rows.map((r) => Number(r.profit))), 2),
    }))
    .sortBy("revenue", "desc");
}
```

**Run in Bun & Persist** executes the query in QuickJS and materializes the result in DuckDB. The sandbox can load the Fair BI query SDK. Use `ctx.table()`, `ctx.df()`, or `ctx.sql()` to read analytical data. For HTTP JSON, configure exact `FAIR_BI_TS_FETCH_ORIGINS` and use `ctx.fetchJson(url)` for a bounded GET. The sandbox caps memory, execution time, output and concurrent runs.
