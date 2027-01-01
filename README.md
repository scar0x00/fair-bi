# Fair BI

Open-source web Business Intelligence studio built as a modern Power BI alternative — powered by **Bun**, **TypeScript queries**, **DuckDB persistence**, and **Apache ECharts**.

## Key Features

- **Report Canvas (Apache ECharts):** Multi-page interactive dashboards with 15 visual types (KPI tiles, Line, Area, Column, Bar, Stacked Bar, Combo, Donut, Pie, Treemap, Funnel, Scatter, Heatmap, Gauge, and interactive Data Tables), live cross-filtering across visuals, pill slicers, Focus Mode, CSV/PNG export, and JSON report import/export.
- **TypeScript Query Studio (Bun Runtime):** Author data transformations, joins, window calculations, and web connectors in TypeScript using the built-in `ctx` SDK (`ctx.table()`, `ctx.df()`, `ctx.fetchJson()`, `ctx.math`, `ctx.date`, `ctx.params`). Every query executes inside an isolated Bun runtime and persists strongly typed results directly into **DuckDB**.
- **DuckDB Persistence Layer:** All query results, uploaded CSV/JSON datasets, query run telemetry, relationships, measures, and report definitions persist in a single DuckDB database file (`FAIR_BI_DB_PATH`).
- **Data Explorer & Profiler:** Browse every persisted DuckDB table with instant column profiling (distinct count, null count, min/max/avg), full-text search, sorting, pagination, CSV/JSON upload, and export.
- **Semantic Model & Data Lineage:** Interactive visual ER diagram to link tables (`1:N`, `N:1`, `1:1`) for model-wide cross-filtering, automatic end-to-end **Data Lineage DAG** (`Sources → Bun TS Queries → DuckDB Tables → Measures → Reports`), topological refresh ordering, and reusable TypeScript/DuckDB calculated measures.
- **Built-in MCP Server (`/mcp` + stdio):** Full Model Context Protocol server (22 tools, 3 resources, 2 agent playbooks) over Streamable HTTP (`/mcp`) and local stdio (`bun run mcp:stdio`), complete with an in-browser MCP Tool Playground and live Agent Audit Log.
- **External Data Connectors:** Sync PostgreSQL, MySQL, S3 / Cloudflare R2 / MinIO Parquet, HTTP Parquet URLs, REST JSON APIs, and remote CSVs straight into DuckDB tables.
- **RBAC, Row-Level Security (RLS) & Signed Embeds:** Server-enforced row filters per role with "View As" preview and HMAC-signed read-only `/embed/:token` URLs & `<iframe>` snippets.
- **Natural-Language Ask Data (LiteLLM & Multi-Provider):** Ask plain-English questions and pin generated ECharts visuals directly to any report page. Supports LiteLLM Proxy (`docker compose --profile litellm up -d`), OpenRouter, OpenAI, Google Gemini, Anthropic, Ollama, plus a zero-key built-in DuckDB NL engine.
- **Bookmarks, Schedules, Threshold Alerts & Command Palette (`⌘K`):** Save and switch filter views, schedule recurring Bun TS query refreshes, configure KPI threshold alerts with webhook notifications, and navigate anything with `Cmd+K` / `Ctrl+K`.

## Connect AI Agents via MCP

Streamable HTTP (works directly against your Docker container or Tailscale instance):

```json
{
  "mcpServers": {
    "fair-bi": {
      "type": "streamable-http",
      "url": "http://localhost:3000/mcp"
    }
  }
}
```

Set `FAIR_BI_MCP_TOKEN` to require `Authorization: Bearer <token>` on `/mcp`. For local stdio agents, run `bun run mcp:stdio`.

## Run with Docker (Recommended)

```bash
docker compose up -d --build
```

Then open **http://localhost:3000**. Query outputs and reports persist in the `fair-bi-data` Docker volume (`/data/fair-bi.duckdb`).

Or run directly with `docker`:

```bash
docker build -t fair-bi .
docker run -d -p 3000:3000 -v fair-bi-data:/data --name fair-bi fair-bi
```

## Run Locally with Bun

```bash
bun install
bun run build
bun run start
```

For hot-reloading development (Bun API on `:3000` + Vite on `:5173`):

```bash
bun run dev
```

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

Clicking **Run in Bun & Persist** executes the module in an isolated Bun subprocess and materializes the result as a real DuckDB table immediately available to all visuals and downstream queries.
