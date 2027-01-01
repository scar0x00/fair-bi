# syntax=docker/dockerfile:1

FROM oven/bun:1.5.0-debian@sha256:5093ee12bc622d7a9bff71ead39a6f248e68d4161646ed6a208daa9464464709 AS builder
WORKDIR /app

COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile

COPY tsconfig.json vite.config.ts ./
COPY src ./src
RUN bun run build

FROM oven/bun:1.5.0-debian@sha256:5093ee12bc622d7a9bff71ead39a6f248e68d4161646ed6a208daa9464464709 AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    FAIR_BI_DB_PATH=/data/fair-bi.duckdb

COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile --production
# Verify the pinned DuckDB binary includes the approved JSON and Parquet
# readers. Connectors use application clients, so no network extensions ship.
RUN bun -e 'import { DuckDBInstance } from "@duckdb/node-api"; const db = await DuckDBInstance.create(":memory:", { enable_external_access: "false", autoload_known_extensions: "false", autoinstall_known_extensions: "false" }); const conn = await db.connect(); const result = await conn.runAndReadAll("SELECT DISTINCT function_name FROM duckdb_functions() WHERE function_name IN (\x27read_json\x27, \x27read_parquet\x27)"); const names = new Set(result.getRows().flat()); if (!names.has("read_json") || !names.has("read_parquet")) process.exit(1); conn.closeSync(); db.closeSync();'

COPY tsconfig.json ./
COPY src/server ./src/server
COPY src/shared ./src/shared
COPY --from=builder /app/dist ./dist
RUN install -d -m 0750 -o bun -g bun /data
USER bun

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["bun", "-e", "import https from 'node:https'; import net from 'node:net'; import tls from 'node:tls'; const cert = process.env.FAIR_BI_TLS_CERT_FILE?.trim(); const caFile = process.env.FAIR_BI_TLS_CA_FILE?.trim(); const port = Number(process.env.PORT ?? '3000'); if (!cert) { const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(3000) }); process.exit(res.ok ? 0 : 1); } const origin = process.env.FAIR_BI_PUBLIC_ORIGIN?.trim(); const parsedOrigin = origin ? new URL(origin) : null; const originHost = parsedOrigin ? parsedOrigin.hostname.replace(/^\\[|\\]$/g, '') : ''; const sni = originHost && net.isIP(originHost) === 0 ? { servername: originHost } : {}; const ca = [...tls.rootCertificates, await Bun.file(cert).text(), ...(caFile ? [await Bun.file(caFile).text()] : [])]; const ok = await new Promise((resolve) => { const req = https.request({ hostname: '127.0.0.1', port, path: '/api/health', ...sni, headers: { host: parsedOrigin ? parsedOrigin.host : `127.0.0.1:${port}` }, ca, timeout: 3000 }, (res) => { res.resume(); resolve((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300); }); req.on('error', () => resolve(false)); req.on('timeout', () => { req.destroy(); resolve(false); }); req.end(); }); process.exit(ok ? 0 : 1);"]

CMD ["bun", "run", "src/server/index.ts"]
