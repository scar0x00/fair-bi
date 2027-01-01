# Fair BI — Product Context

## What Fair BI is
Fair BI is a self-hosted, web-native Business Intelligence studio built as an open alternative to Power BI. Analysts and teams ingest datasets, author data transformations and semantic measures in **TypeScript** executed by the **Bun** runtime, persist query results directly as typed **DuckDB** tables, model table relationships, and build interactive multi-page reports with **Apache ECharts** visuals, cross-filtering, and slicers.

## Users and environment
- **Primary users:** Data analysts, analytics engineers, founders, and ops leads working in desktop browsers during daytime work sessions.
- **Deployment:** Single-container Bun TypeScript service (`docker compose up`) with persistent DuckDB storage on a mounted volume.
- **Surface mode:** Operate mode — calm, crisp daylight clarity, zero corporate clutter, immediate scanability, and direct manipulation.

## Core workspaces
1. **Report Canvas:** Multi-page interactive dashboards with drag/resize grid, 15 Apache ECharts visual types, live cross-filtering across charts, pill slicers, focus mode, CSV/PNG export, and visual field inspector.
2. **TS Query Studio:** Full TypeScript query authoring in CodeMirror, isolated Bun execution engine, DuckDB materialization, schema profiling, console diagnostics, and run history.
3. **Data Explorer:** Browse every persisted DuckDB table, inspect column profiles (types, nulls, distincts, min/max), upload CSV/JSON, and export tables.
4. **Semantic Model:** Interactive visual ER diagram of DuckDB tables and relationships (`1:N`, `N:1`, `1:1`) plus reusable TypeScript/DuckDB calculated measures.
