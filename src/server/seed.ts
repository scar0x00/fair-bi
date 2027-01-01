import { FairBIDatabase, escapeSqlLiteral } from "./db/duckdb";
import { BunQueryEngine } from "./engine/bunQueryEngine";
import type { Report } from "@shared/types";

function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export async function seedDemoWorkspaceIfEmpty(db: FairBIDatabase, engine: BunQueryEngine): Promise<void> {
  const existing = await db.queryOne<{ cnt: number }>(`SELECT COUNT(*)::BIGINT AS cnt FROM _bi_reports`);
  if (Number(existing?.cnt ?? 0) > 0) return;

  console.log("[fair-bi] Seeding initial Verdant Commerce workspace into DuckDB...");

  const rand = mulberry32(20260420);

  const products = [
    { product_id: "PRD-01", product_name: "Solstice Standing Desk", category: "Workspace", unit_price: 740, unit_cost: 375 },
    { product_id: "PRD-02", product_name: "Kanso Ergonomic Chair", category: "Workspace", unit_price: 580, unit_cost: 290 },
    { product_id: "PRD-03", product_name: "Lumen Monitor Lightbar", category: "Lighting", unit_price: 135, unit_cost: 48 },
    { product_id: "PRD-04", product_name: "Arc Matte Desk Lamp", category: "Lighting", unit_price: 185, unit_cost: 74 },
    { product_id: "PRD-05", product_name: "Tactile 75 Mechanical Board", category: "Peripherals", unit_price: 210, unit_cost: 92 },
    { product_id: "PRD-06", product_name: "Glide Precision Trackpad", category: "Peripherals", unit_price: 145, unit_cost: 61 },
    { product_id: "PRD-07", product_name: "Pulse USB-C Thunderbolt Dock", category: "Peripherals", unit_price: 260, unit_cost: 118 },
    { product_id: "PRD-08", product_name: "SoundField ANC Studio Cans", category: "Audio", unit_price: 340, unit_cost: 149 },
    { product_id: "PRD-09", product_name: "Aria Condenser Podcast Mic", category: "Audio", unit_price: 195, unit_cost: 84 },
    { product_id: "PRD-10", product_name: "Merino Felt Desk Mat", category: "Workspace", unit_price: 78, unit_cost: 22 },
    { product_id: "PRD-11", product_name: "Halo Ambient Wall Sconce", category: "Lighting", unit_price: 220, unit_cost: 95 },
    { product_id: "PRD-12", product_name: "Wave Wireless DAC Amp", category: "Audio", unit_price: 290, unit_cost: 136 },
  ];

  const regions = ["North America", "Europe", "Asia Pacific", "Latin America"] as const;
  const regionWeights = [0.41, 0.31, 0.19, 0.09];
  const channels = ["Direct Web", "Organic Search", "Paid Social", "Partner", "Enterprise"] as const;
  const segments = ["Consumer", "Studio Team", "Enterprise"] as const;

  const pickWeighted = <T,>(items: readonly T[], weights: number[]): T => {
    const r = rand();
    let acc = 0;
    for (let i = 0; i < items.length; i++) {
      acc += weights[i];
      if (r <= acc) return items[i];
    }
    return items[items.length - 1];
  };

  // Generate 540 realistic orders across 12 months (2026-01 .. 2026-12) with upward seasonality
  const orders: Record<string, unknown>[] = [];
  let orderSeq = 1001;
  for (let m = 1; m <= 12; m++) {
    const seasonalFactor = 0.82 + m * 0.045 + (m === 11 || m === 12 ? 0.24 : 0);
    const ordersInMonth = Math.round(36 * seasonalFactor);
    const monthStr = String(m).padStart(2, "0");

    for (let i = 0; i < ordersInMonth; i++) {
      const day = String(1 + Math.floor(rand() * 28)).padStart(2, "0");
      const prod = products[Math.floor(rand() * products.length)];
      const region = pickWeighted(regions, regionWeights);
      const channel = channels[Math.floor(rand() * channels.length)];
      const segment = segments[Math.floor(rand() * segments.length)];
      const baseQty = segment === "Enterprise" ? 3 + Math.floor(rand() * 8) : segment === "Studio Team" ? 1 + Math.floor(rand() * 4) : 1 + Math.floor(rand() * 2);
      const discount = rand() < 0.28 ? Number((0.05 + rand() * 0.12).toFixed(2)) : 0;
      const status = rand() < 0.045 ? "Cancelled" : rand() < 0.06 ? "Returned" : "Completed";

      orders.push({
        order_id: `ORD-${orderSeq++}`,
        order_date: `2026-${monthStr}-${day}`,
        product_id: prod.product_id,
        region,
        channel,
        customer_segment: segment,
        quantity: baseQty,
        unit_price: prod.unit_price,
        discount,
        status,
      });
    }
  }

  // Generate marketing spend per month x channel
  const marketingSpend: Record<string, unknown>[] = [];
  const channelBaseSpend: Record<string, number> = {
    "Direct Web": 4200,
    "Organic Search": 6100,
    "Paid Social": 11500,
    Partner: 5400,
    Enterprise: 8800,
  };
  for (let m = 1; m <= 12; m++) {
    const month = `2026-${String(m).padStart(2, "0")}`;
    for (const ch of channels) {
      const spend = Math.round(channelBaseSpend[ch] * (0.88 + rand() * 0.34) * (1 + m * 0.02));
      const clicks = Math.round(spend * (1.2 + rand() * 1.1));
      const leads = Math.round(clicks * (0.045 + rand() * 0.035));
      marketingSpend.push({
        month,
        channel: ch,
        ad_spend: spend,
        clicks,
        leads,
      });
    }
  }

  await db.persistRowsToTable("raw_products", products, { displayName: "Products Catalog", sourceType: "seed" });
  await db.persistRowsToTable("raw_orders", orders, { displayName: "Raw Orders", sourceType: "seed" });
  await db.persistRowsToTable("raw_marketing_spend", marketingSpend, {
    displayName: "Marketing Spend",
    sourceType: "seed",
  });

  const now = new Date().toISOString();

  const tsQueries = [
    {
      id: "qry_sales_enriched",
      name: "Enriched Sales Fact Table",
      description: "Joins completed orders with product catalog, computes net revenue, COGS, profit, and time buckets.",
      targetTable: "sales_enriched",
      code: `import type { QueryContext } from "fair-bi/query";

export default async function query(ctx: QueryContext) {
  const orders = await ctx.table("raw_orders");
  const products = await ctx.table("raw_products");

  const productMap = new Map(products.map((p) => [p.product_id, p]));

  const enriched = orders
    .filter((o) => o.status === "Completed")
    .map((o) => {
      const prod = productMap.get(o.product_id);
      const qty = Number(o.quantity);
      const price = Number(o.unit_price);
      const discount = Number(o.discount ?? 0);
      const unitCost = Number(prod?.unit_cost ?? price * 0.5);

      const grossRevenue = qty * price;
      const revenue = ctx.math.round(grossRevenue * (1 - discount), 2);
      const cogs = ctx.math.round(qty * unitCost, 2);
      const profit = ctx.math.round(revenue - cogs, 2);
      const marginPct = revenue > 0 ? ctx.math.round((profit / revenue) * 100, 1) : 0;

      return {
        order_id: String(o.order_id),
        order_date: String(o.order_date),
        month: ctx.date.month(String(o.order_date)),
        quarter: ctx.date.quarter(String(o.order_date)),
        product_id: String(o.product_id),
        product_name: String(prod?.product_name ?? "Unknown"),
        category: String(prod?.category ?? "Other"),
        region: String(o.region),
        channel: String(o.channel),
        customer_segment: String(o.customer_segment),
        quantity: qty,
        discount_pct: ctx.math.round(discount * 100, 1),
        revenue,
        cogs,
        profit,
        margin_pct: marginPct,
      };
    });

  console.log(\`Processed \${enriched.length} completed orders across \${productMap.size} SKUs\`);
  return enriched;
}
`,
    },
    {
      id: "qry_monthly_performance",
      name: "Monthly Revenue & Growth Rollup",
      description: "Aggregates monthly revenue, profit, orders, MoM growth %, and cumulative revenue in pure TypeScript.",
      targetTable: "monthly_performance",
      code: `import type { QueryContext } from "fair-bi/query";

export default async function query(ctx: QueryContext) {
  const sales = await ctx.df("sales_enriched");

  const monthly = sales
    .groupBy("month", (rows) => {
      const revenue = ctx.math.round(ctx.math.sum(rows.map((r) => Number(r.revenue))), 2);
      const profit = ctx.math.round(ctx.math.sum(rows.map((r) => Number(r.profit))), 2);
      const orders = rows.length;
      return {
        revenue,
        profit,
        orders,
        avg_order_value: orders > 0 ? ctx.math.round(revenue / orders, 2) : 0,
        margin_pct: revenue > 0 ? ctx.math.round((profit / revenue) * 100, 1) : 0,
      };
    })
    .sortBy("month", "asc")
    .toArray();

  let cumulative = 0;
  return monthly.map((row, idx) => {
    const rev = Number(row.revenue);
    cumulative = ctx.math.round(cumulative + rev, 2);
    const prevRev = idx > 0 ? Number(monthly[idx - 1].revenue) : rev;
    return {
      ...row,
      mom_growth_pct: idx === 0 ? 0 : ctx.math.pctChange(rev, prevRev),
      cumulative_revenue: cumulative,
    };
  });
}
`,
    },
    {
      id: "qry_channel_roi",
      name: "Channel Attribution & ROAS",
      description: "Combines marketing ad spend with completed sales revenue per channel to calculate ROAS and CAC.",
      targetTable: "channel_roi",
      code: `import type { QueryContext } from "fair-bi/query";

export default async function query(ctx: QueryContext) {
  const sales = await ctx.table("sales_enriched");
  const spendRows = await ctx.table("raw_marketing_spend");

  const salesByChannel = new Map<string, { revenue: number; profit: number; orders: number }>();
  for (const s of sales) {
    const ch = String(s.channel);
    const cur = salesByChannel.get(ch) ?? { revenue: 0, profit: 0, orders: 0 };
    cur.revenue += Number(s.revenue);
    cur.profit += Number(s.profit);
    cur.orders += 1;
    salesByChannel.set(ch, cur);
  }

  const spendByChannel = new Map<string, { ad_spend: number; clicks: number; leads: number }>();
  for (const sp of spendRows) {
    const ch = String(sp.channel);
    const cur = spendByChannel.get(ch) ?? { ad_spend: 0, clicks: 0, leads: 0 };
    cur.ad_spend += Number(sp.ad_spend);
    cur.clicks += Number(sp.clicks);
    cur.leads += Number(sp.leads);
    spendByChannel.set(ch, cur);
  }

  const out = [];
  for (const [channel, s] of salesByChannel.entries()) {
    const sp = spendByChannel.get(channel) ?? { ad_spend: 0, clicks: 0, leads: 0 };
    const roas = sp.ad_spend > 0 ? ctx.math.round(s.revenue / sp.ad_spend, 2) : 0;
    const cac = s.orders > 0 ? ctx.math.round(sp.ad_spend / s.orders, 2) : 0;
    out.push({
      channel,
      revenue: ctx.math.round(s.revenue, 2),
      profit: ctx.math.round(s.profit, 2),
      orders: s.orders,
      ad_spend: ctx.math.round(sp.ad_spend, 2),
      leads: sp.leads,
      roas,
      cac,
    });
  }

  return out.sort((a, b) => b.revenue - a.revenue);
}
`,
    },
    {
      id: "qry_product_leaderboard",
      name: "Product Margin Leaderboard",
      description: "Ranks every SKU by revenue, units sold, gross profit, and average margin.",
      targetTable: "product_leaderboard",
      code: `import type { QueryContext } from "fair-bi/query";

export default async function query(ctx: QueryContext) {
  const sales = await ctx.df("sales_enriched");

  return sales
    .groupBy(["product_id", "product_name", "category"], (rows) => {
      const revenue = ctx.math.round(ctx.math.sum(rows.map((r) => Number(r.revenue))), 2);
      const profit = ctx.math.round(ctx.math.sum(rows.map((r) => Number(r.profit))), 2);
      const units = ctx.math.sum(rows.map((r) => Number(r.quantity)));
      return {
        units_sold: units,
        revenue,
        profit,
        margin_pct: revenue > 0 ? ctx.math.round((profit / revenue) * 100, 1) : 0,
        orders: rows.length,
      };
    })
    .sortBy("revenue", "desc");
}
`,
    },
  ];

  // Save and execute each TS query in Bun so results are truly persisted in DuckDB
  for (const q of tsQueries) {
    await db.exec(`
      INSERT OR REPLACE INTO _bi_queries (id, name, description, target_table, code, params_json, last_status, created_at, updated_at)
      VALUES (
        ${escapeSqlLiteral(q.id)},
        ${escapeSqlLiteral(q.name)},
        ${escapeSqlLiteral(q.description)},
        ${escapeSqlLiteral(q.targetTable)},
        ${escapeSqlLiteral(q.code)},
        '{}',
        'idle',
        ${escapeSqlLiteral(now)},
        ${escapeSqlLiteral(now)}
      )
    `);
    const res = await engine.execute({
      queryId: q.id,
      code: q.code,
      targetTable: q.targetTable,
      displayName: q.name,
      persist: true,
    });
    if (res.status !== "success") {
      console.error(`[fair-bi] Seed query ${q.id} failed:`, res.error);
    }
  }

  // Seed semantic relationships
  const relationships = [
    {
      id: "rel_orders_products",
      fromTable: "raw_orders",
      fromColumn: "product_id",
      toTable: "raw_products",
      toColumn: "product_id",
      cardinality: "many-to-one",
    },
    {
      id: "rel_sales_products",
      fromTable: "sales_enriched",
      fromColumn: "product_id",
      toTable: "raw_products",
      toColumn: "product_id",
      cardinality: "many-to-one",
    },
    {
      id: "rel_sales_channel_roi",
      fromTable: "sales_enriched",
      fromColumn: "channel",
      toTable: "channel_roi",
      toColumn: "channel",
      cardinality: "many-to-one",
    },
    {
      id: "rel_sales_monthly",
      fromTable: "sales_enriched",
      fromColumn: "month",
      toTable: "monthly_performance",
      toColumn: "month",
      cardinality: "many-to-one",
    },
  ];

  for (const r of relationships) {
    await db.exec(`
      INSERT OR REPLACE INTO _bi_relationships (id, from_table, from_column, to_table, to_column, cardinality, active)
      VALUES (
        ${escapeSqlLiteral(r.id)},
        ${escapeSqlLiteral(r.fromTable)},
        ${escapeSqlLiteral(r.fromColumn)},
        ${escapeSqlLiteral(r.toTable)},
        ${escapeSqlLiteral(r.toColumn)},
        ${escapeSqlLiteral(r.cardinality)},
        TRUE
      )
    `);
  }

  // Seed reusable measures (TypeScript & DuckDB expressions)
  const measures = [
    {
      id: "msr_gross_margin_pct",
      name: "Gross Margin %",
      tableName: "sales_enriched",
      kind: "ts",
      expression: `(sum("revenue") > 0 ? (sum("profit") / sum("revenue")) * 100 : 0)`,
      format: "percent",
      description: "Total gross profit divided by net revenue across the active filter context.",
    },
    {
      id: "msr_aov",
      name: "Average Order Value",
      tableName: "sales_enriched",
      kind: "ts",
      expression: `(count() > 0 ? sum("revenue") / count() : 0)`,
      format: "currency",
      description: "Mean net revenue per completed order.",
    },
    {
      id: "msr_target_attainment",
      name: "Annual Target Attainment %",
      tableName: "sales_enriched",
      kind: "ts",
      expression: `Math.min(125, (sum("revenue") / 520000) * 100)`,
      format: "percent",
      description: "Progress toward the $520k annual revenue target.",
    },
    {
      id: "msr_blended_roas",
      name: "Blended ROAS",
      tableName: "channel_roi",
      kind: "duckdb",
      expression: `SUM(revenue) / NULLIF(SUM(ad_spend), 0)`,
      format: "number",
      description: "Return on ad spend computed across marketing channels.",
    },
  ];

  for (const m of measures) {
    await db.exec(`
      INSERT OR REPLACE INTO _bi_measures (id, name, table_name, kind, expression, format, description, created_at)
      VALUES (
        ${escapeSqlLiteral(m.id)},
        ${escapeSqlLiteral(m.name)},
        ${escapeSqlLiteral(m.tableName)},
        ${escapeSqlLiteral(m.kind)},
        ${escapeSqlLiteral(m.expression)},
        ${escapeSqlLiteral(m.format)},
        ${escapeSqlLiteral(m.description)},
        ${escapeSqlLiteral(now)}
      )
    `);
  }

  // Seed default 2-page interactive Power BI report
  const report: Report = {
    id: "rpt_verdant_exec",
    name: "Verdant Commerce Analytics",
    description: "Multi-page executive revenue, margin, and channel attribution workbook.",
    createdAt: now,
    updatedAt: now,
    pages: [
      {
        id: "pg_overview",
        reportId: "rpt_verdant_exec",
        name: "Executive Overview",
        orderIndex: 0,
        slicers: [
          {
            id: "slc_region",
            pageId: "pg_overview",
            label: "Region",
            tableName: "sales_enriched",
            column: "region",
            mode: "chips",
          },
          {
            id: "slc_category",
            pageId: "pg_overview",
            label: "Category",
            tableName: "sales_enriched",
            column: "category",
            mode: "chips",
          },
          {
            id: "slc_segment",
            pageId: "pg_overview",
            label: "Segment",
            tableName: "sales_enriched",
            column: "customer_segment",
            mode: "chips",
          },
        ],
        visuals: [
          {
            id: "vis_kpi_rev",
            pageId: "pg_overview",
            title: "Net Revenue",
            subtitle: "Completed orders FY26",
            type: "kpi",
            tableName: "sales_enriched",
            x: 0,
            y: 0,
            w: 3,
            h: 2,
            yFields: [{ field: "revenue", agg: "sum", label: "Revenue", format: "currency" }],
            kpiTint: "mint",
            kpiDeltaLabel: "+18.4% YoY",
            numberFormat: "currency",
          },
          {
            id: "vis_kpi_profit",
            pageId: "pg_overview",
            title: "Gross Profit",
            subtitle: "After product COGS",
            type: "kpi",
            tableName: "sales_enriched",
            x: 3,
            y: 0,
            w: 3,
            h: 2,
            yFields: [{ field: "profit", agg: "sum", label: "Profit", format: "currency" }],
            kpiTint: "sky",
            kpiDeltaLabel: "+21.2% YoY",
            numberFormat: "currency",
          },
          {
            id: "vis_kpi_margin",
            pageId: "pg_overview",
            title: "Gross Margin",
            subtitle: "TS Measure · Live context",
            type: "kpi",
            tableName: "sales_enriched",
            x: 6,
            y: 0,
            w: 3,
            h: 2,
            yFields: [{ field: "msr_gross_margin_pct", agg: "measure", label: "Margin %", format: "percent" }],
            kpiTint: "butter",
            kpiDeltaLabel: "+1.6 pts",
            numberFormat: "percent",
          },
          {
            id: "vis_kpi_orders",
            pageId: "pg_overview",
            title: "Completed Orders",
            subtitle: "Avg order value tracked",
            type: "kpi",
            tableName: "sales_enriched",
            x: 9,
            y: 0,
            w: 3,
            h: 2,
            yFields: [{ field: "order_id", agg: "count", label: "Orders", format: "integer" }],
            kpiTint: "blush",
            kpiDeltaLabel: "95.5% fulfillment",
            numberFormat: "integer",
          },
          {
            id: "vis_line_monthly",
            pageId: "pg_overview",
            title: "Monthly Revenue Trajectory",
            subtitle: "Click any month to cross-filter the report",
            type: "line",
            tableName: "sales_enriched",
            x: 0,
            y: 2,
            w: 8,
            h: 4,
            xField: "month",
            yFields: [
              { field: "revenue", agg: "sum", label: "Revenue", format: "currency" },
              { field: "profit", agg: "sum", label: "Gross Profit", format: "currency" },
            ],
            sortBy: "x_asc",
            palette: "forest",
            smooth: true,
            showGrid: true,
            numberFormat: "currency",
          },
          {
            id: "vis_donut_cat",
            pageId: "pg_overview",
            title: "Revenue by Category",
            subtitle: "Click slice to filter",
            type: "donut",
            tableName: "sales_enriched",
            x: 8,
            y: 2,
            w: 4,
            h: 4,
            xField: "category",
            yFields: [{ field: "revenue", agg: "sum", label: "Revenue", format: "currency" }],
            sortBy: "y_desc",
            palette: "forest",
            numberFormat: "currency",
          },
          {
            id: "vis_bar_region",
            pageId: "pg_overview",
            title: "Regional Performance",
            subtitle: "Net revenue & gross profit by market",
            type: "bar",
            tableName: "sales_enriched",
            x: 0,
            y: 6,
            w: 5,
            h: 4,
            xField: "region",
            yFields: [{ field: "revenue", agg: "sum", label: "Revenue", format: "currency" }],
            sortBy: "y_desc",
            palette: "forest",
            showGrid: true,
            numberFormat: "currency",
          },
          {
            id: "vis_table_products",
            pageId: "pg_overview",
            title: "SKU Margin Leaderboard",
            subtitle: "Persisted from TypeScript query product_leaderboard",
            type: "table",
            tableName: "product_leaderboard",
            x: 5,
            y: 6,
            w: 7,
            h: 4,
            xField: "revenue",
            yFields: [{ field: "revenue", agg: "sum", format: "currency" }],
            sortBy: "x_desc",
            limit: 12,
            numberFormat: "currency",
          },
        ],
      },
      {
        id: "pg_channels",
        reportId: "rpt_verdant_exec",
        name: "Channels & Product Mix",
        orderIndex: 1,
        slicers: [
          {
            id: "slc_ch_quarter",
            pageId: "pg_channels",
            label: "Quarter",
            tableName: "sales_enriched",
            column: "quarter",
            mode: "chips",
          },
          {
            id: "slc_ch_channel",
            pageId: "pg_channels",
            label: "Channel",
            tableName: "sales_enriched",
            column: "channel",
            mode: "chips",
          },
        ],
        visuals: [
          {
            id: "vis_combo_channel",
            pageId: "pg_channels",
            title: "Channel Revenue vs Ad Spend",
            subtitle: "Dual-series comparison from channel_roi",
            type: "combo",
            tableName: "channel_roi",
            x: 0,
            y: 0,
            w: 8,
            h: 4,
            xField: "channel",
            yFields: [
              { field: "revenue", agg: "sum", label: "Revenue", format: "currency", chartType: "bar", yAxisIndex: 0 },
              { field: "roas", agg: "avg", label: "ROAS (x)", format: "number", chartType: "line", yAxisIndex: 1 },
            ],
            sortBy: "y_desc",
            palette: "forest",
            showGrid: true,
            numberFormat: "currency",
          },
          {
            id: "vis_gauge_target",
            pageId: "pg_channels",
            title: "Annual Target Attainment",
            subtitle: "Goal: $520,000 FY26",
            type: "gauge",
            tableName: "sales_enriched",
            x: 8,
            y: 0,
            w: 4,
            h: 4,
            yFields: [{ field: "msr_target_attainment", agg: "measure", label: "Attainment", format: "percent" }],
            kpiTarget: 100,
            palette: "forest",
            numberFormat: "percent",
          },
          {
            id: "vis_heatmap_reg_cat",
            pageId: "pg_channels",
            title: "Region × Category Revenue Matrix",
            subtitle: "Cross-tab intensity map",
            type: "heatmap",
            tableName: "sales_enriched",
            x: 0,
            y: 4,
            w: 6,
            h: 4,
            xField: "category",
            legendField: "region",
            yFields: [{ field: "revenue", agg: "sum", label: "Revenue", format: "currency" }],
            palette: "forest",
            numberFormat: "currency",
          },
          {
            id: "vis_treemap_prod",
            pageId: "pg_channels",
            title: "Product Revenue Share",
            subtitle: "Proportional SKU contribution",
            type: "treemap",
            tableName: "sales_enriched",
            x: 6,
            y: 4,
            w: 6,
            h: 4,
            xField: "product_name",
            yFields: [{ field: "revenue", agg: "sum", label: "Revenue", format: "currency" }],
            sortBy: "y_desc",
            palette: "pastel",
            numberFormat: "currency",
          },
        ],
      },
    ],
  };

  await db.exec(`
    INSERT OR REPLACE INTO _bi_reports (id, name, description, definition_json, created_at, updated_at)
    VALUES (
      ${escapeSqlLiteral(report.id)},
      ${escapeSqlLiteral(report.name)},
      ${escapeSqlLiteral(report.description)},
      ${escapeSqlLiteral(JSON.stringify(report))},
      ${escapeSqlLiteral(now)},
      ${escapeSqlLiteral(now)}
    )
  `);

  // === ADDITIONAL FAKE DATASETS & REPORTS FOR MULTI-REPORT EXPLORATION ===

  // 2) SaaS Growth & Cohort Retention datasets
  const saasPlans = [
    { plan: "Starter", arpa: 49, targetNrr: 102 },
    { plan: "Growth", arpa: 199, targetNrr: 114 },
    { plan: "Scale", arpa: 649, targetNrr: 126 },
    { plan: "Enterprise", arpa: 2100, targetNrr: 134 },
  ] as const;
  const saasMonths = Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}`);
  const saasRaw: Record<string, unknown>[] = [];
  for (let mIdx = 0; mIdx < saasMonths.length; mIdx++) {
    const month = saasMonths[mIdx];
    for (const p of saasPlans) {
      const baseAccts = p.plan === "Starter" ? 185 : p.plan === "Growth" ? 96 : p.plan === "Scale" ? 38 : 14;
      const activeAccounts = Math.round(baseAccts * (1 + mIdx * 0.055 + rand() * 0.04));
      const newAccounts = Math.max(2, Math.round(activeAccounts * (0.075 + rand() * 0.03)));
      const churnedAccounts = Math.max(1, Math.round(activeAccounts * (p.plan === "Starter" ? 0.038 : p.plan === "Enterprise" ? 0.009 : 0.02)));
      const expansionMrr = Math.round(activeAccounts * p.arpa * (0.04 + rand() * 0.05));
      const mrr = activeAccounts * p.arpa + expansionMrr;
      const churnedMrr = churnedAccounts * p.arpa;
      const nrrPct = Number((p.targetNrr - 3 + rand() * 7).toFixed(1));
      saasRaw.push({
        month,
        plan: p.plan,
        active_accounts: activeAccounts,
        new_accounts: newAccounts,
        churned_accounts: churnedAccounts,
        mrr,
        arr: mrr * 12,
        expansion_mrr: expansionMrr,
        churned_mrr: churnedMrr,
        nrr_pct: nrrPct,
      });
    }
  }
  await db.persistRowsToTable("raw_saas_subscriptions", saasRaw, {
    displayName: "SaaS Subscriptions",
    sourceType: "seed",
  });

  // 3) Support & Ops SLA Pulse datasets
  const queues = ["Billing & Plans", "API & Webhooks", "Data Connectors", "Onboarding", "Security & SSO"] as const;
  const priorities = ["Urgent", "High", "Normal", "Low"] as const;
  const tickets: Record<string, unknown>[] = [];
  for (let i = 1; i <= 320; i++) {
    const m = 1 + Math.floor(rand() * 12);
    const day = 1 + Math.floor(rand() * 28);
    const queue = queues[Math.floor(rand() * queues.length)];
    const priority = priorities[Math.floor(rand() * priorities.length)];
    const targetMins = priority === "Urgent" ? 30 : priority === "High" ? 90 : priority === "Normal" ? 240 : 480;
    const responseMins = Math.round(targetMins * (0.35 + rand() * 0.85));
    const slaMet = responseMins <= targetMins ? 1 : 0;
    const csat = Number((slaMet ? 4.3 + rand() * 0.7 : 3.1 + rand() * 1.1).toFixed(2));
    tickets.push({
      ticket_id: `TCK-${4000 + i}`,
      created_date: `2026-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
      month: `2026-${String(m).padStart(2, "0")}`,
      queue,
      priority,
      first_response_mins: responseMins,
      sla_met: slaMet,
      csat_score: csat,
      status: rand() < 0.88 ? "Resolved" : "Open",
    });
  }
  await db.persistRowsToTable("raw_support_tickets", tickets, {
    displayName: "Support Tickets",
    sourceType: "seed",
  });

  // Additional TS queries executed in Bun -> DuckDB
  const extraQueries = [
    {
      id: "qry_saas_funnel",
      name: "SaaS Acquisition Funnel",
      description: "Models trial-to-enterprise funnel progression from subscription metrics in TypeScript.",
      targetTable: "saas_funnel",
      code: `import type { QueryContext } from "fair-bi/query";

export default async function query(ctx: QueryContext) {
  const subs = await ctx.table("raw_saas_subscriptions");
  const totalNew = ctx.math.sum(subs.map((s) => Number(s.new_accounts)));
  const totalActive = ctx.math.sum(subs.filter((s) => s.month === "2026-12").map((s) => Number(s.active_accounts)));

  return [
    { stage: "Website Visitors", accounts: Math.round(totalNew * 18.5), conversion_pct: 100 },
    { stage: "Workspace Signups", accounts: Math.round(totalNew * 4.4), conversion_pct: 23.8 },
    { stage: "Connected DuckDB Source", accounts: Math.round(totalNew * 2.1), conversion_pct: 11.4 },
    { stage: "Paid Subscriptions", accounts: Math.round(totalNew), conversion_pct: 5.4 },
    { stage: "Expanded Annual Accounts", accounts: Math.round(totalActive * 0.42), conversion_pct: 2.3 },
  ];
}
`,
    },
    {
      id: "qry_support_sla_summary",
      name: "Support Queue SLA Rollup",
      description: "Calculates SLA attainment %, median response minutes, and CSAT per support queue in Bun.",
      targetTable: "support_sla_summary",
      code: `import type { QueryContext } from "fair-bi/query";

export default async function query(ctx: QueryContext) {
  const tickets = await ctx.df("raw_support_tickets");

  return tickets
    .groupBy("queue", (rows) => {
      const met = ctx.math.sum(rows.map((r) => Number(r.sla_met)));
      const slaPct = rows.length > 0 ? ctx.math.round((met / rows.length) * 100, 1) : 0;
      return {
        tickets: rows.length,
        open_tickets: rows.filter((r) => r.status === "Open").length,
        median_response_mins: ctx.math.round(ctx.math.median(rows.map((r) => Number(r.first_response_mins))), 0),
        sla_attainment_pct: slaPct,
        avg_csat: ctx.math.round(ctx.math.avg(rows.map((r) => Number(r.csat_score))), 2),
      };
    })
    .sortBy("tickets", "desc");
}
`,
    },
  ];

  for (const q of extraQueries) {
    await db.exec(`
      INSERT OR REPLACE INTO _bi_queries (id, name, description, target_table, code, params_json, last_status, created_at, updated_at)
      VALUES (
        ${escapeSqlLiteral(q.id)},
        ${escapeSqlLiteral(q.name)},
        ${escapeSqlLiteral(q.description)},
        ${escapeSqlLiteral(q.targetTable)},
        ${escapeSqlLiteral(q.code)},
        '{}',
        'idle',
        ${escapeSqlLiteral(now)},
        ${escapeSqlLiteral(now)}
      )
    `);
    await engine.execute({
      queryId: q.id,
      code: q.code,
      targetTable: q.targetTable,
      displayName: q.name,
      persist: true,
    });
  }

  // Additional SaaS & Support Measures
  const extraMeasures = [
    {
      id: "msr_saas_nrr",
      name: "Avg Net Dollar Retention %",
      tableName: "raw_saas_subscriptions",
      kind: "ts",
      expression: `avg("nrr_pct")`,
      format: "percent",
      description: "Average net revenue retention across selected plans and months.",
    },
    {
      id: "msr_support_sla",
      name: "Overall SLA Attainment %",
      tableName: "raw_support_tickets",
      kind: "ts",
      expression: `count() > 0 ? (sum("sla_met") / count()) * 100 : 0`,
      format: "percent",
      description: "Percentage of support tickets answered within SLA targets.",
    },
  ];
  for (const m of extraMeasures) {
    await db.exec(`
      INSERT OR REPLACE INTO _bi_measures (id, name, table_name, kind, expression, format, description, created_at)
      VALUES (
        ${escapeSqlLiteral(m.id)},
        ${escapeSqlLiteral(m.name)},
        ${escapeSqlLiteral(m.tableName)},
        ${escapeSqlLiteral(m.kind)},
        ${escapeSqlLiteral(m.expression)},
        ${escapeSqlLiteral(m.format)},
        ${escapeSqlLiteral(m.description)},
        ${escapeSqlLiteral(now)}
      )
    `);
  }

  // Report 2: SaaS Growth & Cohort Retention
  const saasReport: Report = {
    id: "rpt_saas_growth",
    name: "SaaS Growth & Retention",
    description: "MRR expansion, plan mix, acquisition funnel, and net dollar retention metrics.",
    createdAt: now,
    updatedAt: now,
    pages: [
      {
        id: "pg_saas_overview",
        reportId: "rpt_saas_growth",
        name: "ARR & Subscription Health",
        orderIndex: 0,
        slicers: [
          {
            id: "slc_saas_plan",
            pageId: "pg_saas_overview",
            label: "Plan Tier",
            tableName: "raw_saas_subscriptions",
            column: "plan",
            mode: "chips",
          },
        ],
        visuals: [
          {
            id: "vis_saas_mrr",
            pageId: "pg_saas_overview",
            title: "Cumulative Billed MRR",
            subtitle: "All active plan cohorts",
            type: "kpi",
            tableName: "raw_saas_subscriptions",
            x: 0,
            y: 0,
            w: 3,
            h: 2,
            yFields: [{ field: "mrr", agg: "sum", label: "MRR", format: "currency" }],
            kpiTint: "mint",
            kpiDeltaLabel: "+28.6% YoY",
            numberFormat: "currency",
          },
          {
            id: "vis_saas_exp",
            pageId: "pg_saas_overview",
            title: "Expansion MRR",
            subtitle: "Seat & tier upgrades",
            type: "kpi",
            tableName: "raw_saas_subscriptions",
            x: 3,
            y: 0,
            w: 3,
            h: 2,
            yFields: [{ field: "expansion_mrr", agg: "sum", label: "Expansion", format: "currency" }],
            kpiTint: "sky",
            kpiDeltaLabel: "Strong upsell",
            numberFormat: "currency",
          },
          {
            id: "vis_saas_nrr",
            pageId: "pg_saas_overview",
            title: "Net Dollar Retention",
            subtitle: "TS Measure · Live context",
            type: "kpi",
            tableName: "raw_saas_subscriptions",
            x: 6,
            y: 0,
            w: 3,
            h: 2,
            yFields: [{ field: "msr_saas_nrr", agg: "measure", label: "NRR %", format: "percent" }],
            kpiTint: "butter",
            kpiDeltaLabel: "Top decile",
            numberFormat: "percent",
          },
          {
            id: "vis_saas_new",
            pageId: "pg_saas_overview",
            title: "New Paid Accounts",
            subtitle: "FY26 additions",
            type: "kpi",
            tableName: "raw_saas_subscriptions",
            x: 9,
            y: 0,
            w: 3,
            h: 2,
            yFields: [{ field: "new_accounts", agg: "sum", label: "New Accounts", format: "integer" }],
            kpiTint: "blush",
            kpiDeltaLabel: "Low churn",
            numberFormat: "integer",
          },
          {
            id: "vis_saas_area",
            pageId: "pg_saas_overview",
            title: "Monthly MRR & Expansion Trend",
            subtitle: "Area progression across 2026",
            type: "area",
            tableName: "raw_saas_subscriptions",
            x: 0,
            y: 2,
            w: 7,
            h: 4,
            xField: "month",
            yFields: [
              { field: "mrr", agg: "sum", label: "Total MRR", format: "currency" },
              { field: "expansion_mrr", agg: "sum", label: "Expansion MRR", format: "currency" },
            ],
            sortBy: "x_asc",
            palette: "forest",
            smooth: true,
            showGrid: true,
            numberFormat: "currency",
          },
          {
            id: "vis_saas_funnel",
            pageId: "pg_saas_overview",
            title: "Acquisition & Activation Funnel",
            subtitle: "Materialized from TS query saas_funnel",
            type: "funnel",
            tableName: "saas_funnel",
            x: 7,
            y: 2,
            w: 5,
            h: 4,
            xField: "stage",
            yFields: [{ field: "accounts", agg: "sum", label: "Accounts", format: "integer" }],
            sortBy: "y_desc",
            palette: "forest",
            numberFormat: "integer",
          },
          {
            id: "vis_saas_stacked",
            pageId: "pg_saas_overview",
            title: "MRR Composition by Plan Tier",
            subtitle: "Stacked monthly revenue by tier",
            type: "stacked_bar",
            tableName: "raw_saas_subscriptions",
            x: 0,
            y: 6,
            w: 8,
            h: 4,
            xField: "month",
            legendField: "plan",
            yFields: [{ field: "mrr", agg: "sum", label: "MRR", format: "currency" }],
            sortBy: "x_asc",
            palette: "pastel",
            stacked: true,
            showGrid: true,
            numberFormat: "currency",
          },
          {
            id: "vis_saas_donut",
            pageId: "pg_saas_overview",
            title: "MRR Share by Plan",
            subtitle: "Click any plan to cross-filter",
            type: "donut",
            tableName: "raw_saas_subscriptions",
            x: 8,
            y: 6,
            w: 4,
            h: 4,
            xField: "plan",
            yFields: [{ field: "mrr", agg: "sum", label: "MRR", format: "currency" }],
            sortBy: "y_desc",
            palette: "forest",
            numberFormat: "currency",
          },
        ],
      },
    ],
  };

  // Report 3: Support & Ops SLA Pulse
  const opsReport: Report = {
    id: "rpt_ops_sla",
    name: "Operations & Support SLA Pulse",
    description: "Real-time service desk volume, SLA attainment, response speed, and CSAT tracking.",
    createdAt: now,
    updatedAt: now,
    pages: [
      {
        id: "pg_ops_main",
        reportId: "rpt_ops_sla",
        name: "Service Desk & SLA",
        orderIndex: 0,
        slicers: [
          {
            id: "slc_ops_queue",
            pageId: "pg_ops_main",
            label: "Queue",
            tableName: "raw_support_tickets",
            column: "queue",
            mode: "chips",
          },
          {
            id: "slc_ops_prio",
            pageId: "pg_ops_main",
            label: "Priority",
            tableName: "raw_support_tickets",
            column: "priority",
            mode: "chips",
          },
        ],
        visuals: [
          {
            id: "vis_ops_total",
            pageId: "pg_ops_main",
            title: "Total Tickets",
            subtitle: "Across all queues",
            type: "kpi",
            tableName: "raw_support_tickets",
            x: 0,
            y: 0,
            w: 3,
            h: 2,
            yFields: [{ field: "ticket_id", agg: "count", label: "Tickets", format: "integer" }],
            kpiTint: "sky",
            kpiDeltaLabel: "320 tracked",
            numberFormat: "integer",
          },
          {
            id: "vis_ops_sla",
            pageId: "pg_ops_main",
            title: "SLA Attainment",
            subtitle: "TS Measure · Target ≥ 85%",
            type: "kpi",
            tableName: "raw_support_tickets",
            x: 3,
            y: 0,
            w: 3,
            h: 2,
            yFields: [{ field: "msr_support_sla", agg: "measure", label: "SLA %", format: "percent" }],
            kpiTint: "mint",
            kpiDeltaLabel: "Healthy",
            numberFormat: "percent",
          },
          {
            id: "vis_ops_resp",
            pageId: "pg_ops_main",
            title: "Avg First Response",
            subtitle: "Minutes to first reply",
            type: "kpi",
            tableName: "raw_support_tickets",
            x: 6,
            y: 0,
            w: 3,
            h: 2,
            yFields: [{ field: "first_response_mins", agg: "avg", label: "Minutes", format: "number" }],
            kpiTint: "butter",
            kpiDeltaLabel: "Fast triage",
            numberFormat: "number",
          },
          {
            id: "vis_ops_csat",
            pageId: "pg_ops_main",
            title: "Average CSAT",
            subtitle: "Out of 5.00 scale",
            type: "kpi",
            tableName: "raw_support_tickets",
            x: 9,
            y: 0,
            w: 3,
            h: 2,
            yFields: [{ field: "csat_score", agg: "avg", label: "CSAT", format: "number" }],
            kpiTint: "blush",
            kpiDeltaLabel: "4.5+ goal",
            numberFormat: "number",
          },
          {
            id: "vis_ops_gauge",
            pageId: "pg_ops_main",
            title: "SLA Attainment Gauge",
            subtitle: "Live filter context",
            type: "gauge",
            tableName: "raw_support_tickets",
            x: 0,
            y: 2,
            w: 4,
            h: 4,
            yFields: [{ field: "msr_support_sla", agg: "measure", label: "SLA Attainment", format: "percent" }],
            kpiTarget: 100,
            palette: "forest",
            numberFormat: "percent",
          },
          {
            id: "vis_ops_heatmap",
            pageId: "pg_ops_main",
            title: "Priority × Queue Ticket Matrix",
            subtitle: "Click cells or slicers to drill down",
            type: "heatmap",
            tableName: "raw_support_tickets",
            x: 4,
            y: 2,
            w: 8,
            h: 4,
            xField: "priority",
            legendField: "queue",
            yFields: [{ field: "ticket_id", agg: "count", label: "Tickets", format: "integer" }],
            palette: "forest",
            numberFormat: "integer",
          },
          {
            id: "vis_ops_table",
            pageId: "pg_ops_main",
            title: "Queue SLA Leaderboard",
            subtitle: "Persisted from TS query support_sla_summary",
            type: "table",
            tableName: "support_sla_summary",
            x: 0,
            y: 6,
            w: 12,
            h: 4,
            xField: "tickets",
            yFields: [{ field: "tickets", agg: "sum", format: "integer" }],
            sortBy: "x_desc",
            limit: 20,
          },
        ],
      },
    ],
  };

  for (const r of [saasReport, opsReport]) {
    await db.exec(`
      INSERT OR REPLACE INTO _bi_reports (id, name, description, definition_json, created_at, updated_at)
      VALUES (
        ${escapeSqlLiteral(r.id)},
        ${escapeSqlLiteral(r.name)},
        ${escapeSqlLiteral(r.description)},
        ${escapeSqlLiteral(JSON.stringify(r))},
        ${escapeSqlLiteral(now)},
        ${escapeSqlLiteral(now)}
      )
    `);
  }

  // Seed starter Bookmarks
  const bookmarks = [
    {
      id: "bmk_eu_ent",
      reportId: "rpt_verdant_exec",
      pageId: "pg_overview",
      name: "Europe Enterprise Focus",
      filters: [
        { tableName: "sales_enriched", column: "region", values: ["Europe"] },
        { tableName: "sales_enriched", column: "customer_segment", values: ["Enterprise"] },
      ],
    },
    {
      id: "bmk_na_workspace",
      reportId: "rpt_verdant_exec",
      pageId: "pg_overview",
      name: "North America Workspace",
      filters: [
        { tableName: "sales_enriched", column: "region", values: ["North America"] },
        { tableName: "sales_enriched", column: "category", values: ["Workspace"] },
      ],
    },
    {
      id: "bmk_saas_ent",
      reportId: "rpt_saas_growth",
      pageId: "pg_saas_overview",
      name: "Enterprise & Scale Plans",
      filters: [{ tableName: "raw_saas_subscriptions", column: "plan", values: ["Enterprise", "Scale"] }],
    },
  ];
  for (const b of bookmarks) {
    await db.exec(`
      INSERT OR REPLACE INTO _bi_bookmarks (id, report_id, page_id, name, filters_json, created_at)
      VALUES (
        ${escapeSqlLiteral(b.id)},
        ${escapeSqlLiteral(b.reportId)},
        ${escapeSqlLiteral(b.pageId)},
        ${escapeSqlLiteral(b.name)},
        ${escapeSqlLiteral(JSON.stringify(b.filters))},
        ${escapeSqlLiteral(now)}
      )
    `);
  }

  // Seed starter Scheduled Refreshes & Threshold Alerts
  const nextHour = new Date(Date.now() + 60 * 60_000).toISOString();
  await db.exec(`
    INSERT OR REPLACE INTO _bi_schedules (id, query_id, name, interval_minutes, enabled, last_run_at, next_run_at, last_status, created_at)
    VALUES
      ('sch_sales_hourly', 'qry_sales_enriched', 'Hourly Enriched Sales Refresh', 60, TRUE, ${escapeSqlLiteral(now)}, ${escapeSqlLiteral(nextHour)}, 'success', ${escapeSqlLiteral(now)}),
      ('sch_support_sla', 'qry_support_sla_summary', '15m Support SLA Rollup', 15, TRUE, ${escapeSqlLiteral(now)}, ${escapeSqlLiteral(nextHour)}, 'success', ${escapeSqlLiteral(now)});

    INSERT OR REPLACE INTO _bi_alerts (id, name, table_name, field, agg, operator, threshold, webhook_url, enabled, last_status, created_at)
    VALUES
      ('alt_margin_floor', 'Gross Margin Floor (< 48%)', 'sales_enriched', 'msr_gross_margin_pct', 'measure', 'lt', 48, '', TRUE, 'idle', ${escapeSqlLiteral(now)}),
      ('alt_rev_milestone', 'Annual Revenue Milestone (> $400k)', 'sales_enriched', 'revenue', 'sum', 'gt', 400000, '', TRUE, 'idle', ${escapeSqlLiteral(now)}),
      ('alt_sla_watch', 'Support SLA Watch (< 85%)', 'raw_support_tickets', 'msr_support_sla', 'measure', 'lt', 85, '', TRUE, 'idle', ${escapeSqlLiteral(now)});
  `);

  // Seed Row-Level Security (RLS) Roles
  const rlsRoles = [
    {
      id: "role_eu_lead",
      name: "Europe Regional Lead",
      description: "Restricted to European sales & regional metrics.",
      permission: "viewer",
      rules: [{ tableName: "sales_enriched", column: "region", operator: "eq", values: ["Europe"] }],
    },
    {
      id: "role_enterprise_mgr",
      name: "Enterprise Segment Manager",
      description: "Sees only Enterprise customer accounts and Scale/Enterprise SaaS plans.",
      permission: "editor",
      rules: [
        { tableName: "sales_enriched", column: "customer_segment", operator: "eq", values: ["Enterprise"] },
        { tableName: "raw_saas_subscriptions", column: "plan", operator: "in", values: ["Enterprise", "Scale"] },
      ],
    },
    {
      id: "role_urgent_ops",
      name: "Urgent & High Support Triage",
      description: "Scoped to Urgent and High priority service desk tickets.",
      permission: "viewer",
      rules: [{ tableName: "raw_support_tickets", column: "priority", operator: "in", values: ["Urgent", "High"] }],
    },
  ];
  for (const role of rlsRoles) {
    await db.exec(`
      INSERT OR REPLACE INTO _bi_rls_roles (id, name, description, permission, rules_json, created_at)
      VALUES (
        ${escapeSqlLiteral(role.id)},
        ${escapeSqlLiteral(role.name)},
        ${escapeSqlLiteral(role.description)},
        ${escapeSqlLiteral(role.permission)},
        ${escapeSqlLiteral(JSON.stringify(role.rules))},
        ${escapeSqlLiteral(now)}
      )
    `);
  }

  // Seed sample External Connector (ready to configure or sync)
  await db.exec(`
    INSERT OR REPLACE INTO _bi_connectors (id, name, type, target_table, config_json, last_status, created_at)
    VALUES (
      'con_sample_fx',
      'Public Exchange Rates (REST JSON)',
      'http_json',
      'fx_rates_snapshot',
      ${escapeSqlLiteral(JSON.stringify({ url: "https://open.er-api.com/v6/latest/USD", jsonPath: "" }))},
      'idle',
      ${escapeSqlLiteral(now)}
    );

    INSERT INTO _bi_embeds (id, token, name, report_id, role_id, allow_filters, expires_at, created_at)
    VALUES (
      'emb_eu_board',
      'fbi_eu_board_demo_share',
      'Europe Executive Board Embed',
      'rpt_verdant_exec',
      'role_eu_lead',
      TRUE,
      NULL,
      ${escapeSqlLiteral(now)}
    )
    ON CONFLICT (id) DO NOTHING;
  `);

  console.log("[fair-bi] Demo workspace seeded successfully (3 reports, 6 TS queries, bookmarks, schedules, alerts & RLS roles).");
}
