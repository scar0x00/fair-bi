import { describe, expect, test } from "bun:test";
import * as echarts from "echarts";
import type { VisualConfig } from "@shared/types";
import {
  buildEChartsOption,
  contrastRatio,
  HEATMAP_COLOR_STOPS,
  interpolateHexColor,
  PALETTES,
  pickReadableLabelColor,
} from "./echartsBuilder";

function makeFunnelVisual(overrides: Partial<VisualConfig> = {}): VisualConfig {
  return {
    id: "vis_saas_funnel",
    pageId: "pg_saas_overview",
    title: "Acquisition & Activation Funnel",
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
    ...overrides,
  };
}

type FunnelSeries = {
  type: string;
  left: string | number;
  width: string | number;
  minSize: string;
  maxSize: string;
  sort: string;
  data: { name: string; value: number }[];
  label: {
    show: boolean;
    position: string;
    color: string;
    fontFamily: string;
    fontSize: number;
    fontWeight: number;
    width: number;
    overflow: string;
    formatter: (input: unknown) => string;
  };
  labelLine: {
    show: boolean;
    length: number;
    lineStyle: { color: string; width: number };
  };
};

type FunnelTooltip = {
  formatter: (input: unknown) => string;
};

function asSeries(option: ReturnType<typeof buildEChartsOption>): FunnelSeries {
  return (option.series as FunnelSeries[])[0];
}

describe("buildEChartsOption funnel (issue #22)", () => {
  const seededRows = [
    { x: "Website Visitors", y_0: 1627000 },
    { x: "Workspace Signups", y_0: 386960 },
    { x: "Connected DuckDB Source", y_0: 184680 },
    { x: "Paid Subscriptions", y_0: 87960 },
    { x: "Expanded Annual Accounts", y_0: 36540 },
  ];

  test("renders high-contrast outside labels with a subtle labelLine and sensible minSize", () => {
    const option = buildEChartsOption(makeFunnelVisual(), seededRows, []);
    const series = asSeries(option);

    expect(series.type).toBe("funnel");
    expect(series.label.show).toBe(true);
    expect(series.label.position).toBe("right");
    expect(series.label.color).toBe("#111813");
    expect(series.label.position).not.toBe("inside");
    expect(series.label.color).not.toBe("#FFFFFF");
    expect(series.label.fontFamily).toContain("Plus Jakarta Sans");
    expect(series.label.fontSize).toBeLessThanOrEqual(12);
    expect(series.label.overflow).toBe("break");
    expect(typeof series.label.width).toBe("number");
    expect(series.label.width).toBeGreaterThan(0);

    expect(series.minSize).toBe("20%");
    expect(series.maxSize).toBe("100%");

    expect(series.labelLine.show).toBe(true);
    expect(series.labelLine.length).toBeGreaterThan(0);
    expect(series.labelLine.lineStyle.width).toBe(1);
    expect(series.labelLine.lineStyle.color).not.toBe("#FFFFFF");
  });

  test("bounds funnel geometry so labels never clip off narrow desktop or mobile containers", () => {
    const series = asSeries(buildEChartsOption(makeFunnelVisual(), seededRows, []));
    const leftPct = Number.parseFloat(String(series.left));
    const widthPct = Number.parseFloat(String(series.width));

    expect(Number.isFinite(leftPct)).toBe(true);
    expect(Number.isFinite(widthPct)).toBe(true);
    expect(leftPct).toBeGreaterThanOrEqual(0);
    expect(leftPct + widthPct).toBeLessThan(70);

    // Worst case is a non-tapering top stage: funnel right edge + labelLine + 5px text offset + label width.
    // Includes 276px (1024px desktop lg grid for a w=5 card) as well as 300px+ mobile/desktop containers.
    for (const containerWidth of [276, 300, 360, 480, 720]) {
      const funnelRight = ((leftPct + widthPct) / 100) * containerWidth;
      const labelRight = funnelRight + series.labelLine.length + 5 + series.label.width;
      expect(labelRight).toBeLessThanOrEqual(containerWidth);
    }
  });

  test("formats stage labels and values as plain text without HTML escaping or injection", () => {
    const option = buildEChartsOption(makeFunnelVisual(), seededRows, []);
    const series = asSeries(option);
    const label = series.label.formatter({
      name: "Connected DuckDB Source",
      value: 184680,
    });

    expect(label).toBe("Connected DuckDB Source\n184,680");

    const unsafeName = 'Stage <img src=x onerror="alert(1)"> & <b>bold</b>';
    expect(series.label.formatter({ name: unsafeName, value: 1234 })).toBe(`${unsafeName}\n1,234`);
    expect(series.label.formatter({ name: "R&D <1>", value: 1 })).toBe("R&D <1>\n1");
  });

  test("handles null, undefined, NaN, and non-numeric values safely without emitting NaN or literal null/undefined", () => {
    const option = buildEChartsOption(
      makeFunnelVisual(),
      [
        { x: null, y_0: null },
        { x: undefined, y_0: undefined },
        { x: "Non-numeric", y_0: "abc" },
        { x: "Infinity", y_0: Number.POSITIVE_INFINITY },
      ],
      []
    );
    const series = asSeries(option);
    const tooltip = option.tooltip as FunnelTooltip;

    expect(series.data).toEqual([
      { name: "Stage", value: 0 },
      { name: "Stage", value: 0 },
      { name: "Non-numeric", value: 0 },
      { name: "Infinity", value: 0 },
    ]);

    expect(series.label.formatter({ name: "Stage A", value: null })).toBe("Stage A\n—");
    expect(series.label.formatter({ name: "Stage A", value: undefined })).toBe("Stage A\n—");
    expect(series.label.formatter({ name: "Stage A", value: Number.NaN })).toBe("Stage A\n—");
    expect(series.label.formatter({ name: "Stage A", value: Number.POSITIVE_INFINITY })).toBe("Stage A\n—");
    expect(series.label.formatter({ name: "Stage A", value: "N/A" })).toBe("Stage A\nN/A");
    expect(series.label.formatter({ name: null, value: 42 })).toBe("42");
    expect(series.label.formatter({ name: undefined, value: 42 })).toBe("42");
    expect(series.label.formatter(null)).toBe("—");

    expect(tooltip.formatter({ name: "Stage A", value: Number.NaN })).toContain("—");
    expect(tooltip.formatter({ name: "Stage A", value: Number.NaN })).not.toContain("NaN");
  });

  test("keeps escaped HTML in the tooltip while labels stay plain text", () => {
    const option = buildEChartsOption(makeFunnelVisual(), seededRows, []);
    const series = asSeries(option);
    const tooltip = option.tooltip as FunnelTooltip;
    const unsafeName = "R&D <1>";

    expect(series.label.formatter({ name: unsafeName, value: 1627000 })).toBe("R&D <1>\n1,627,000");
    const tooltipHtml = tooltip.formatter({ name: unsafeName, value: 1627000 });
    expect(tooltipHtml).toContain("R&amp;D &lt;1&gt;");
    expect(tooltipHtml).toContain("1,627,000");
    expect(tooltipHtml).not.toContain(`${unsafeName}<`);
  });

  test("respects the visual number format in labels and tooltips", () => {
    const option = buildEChartsOption(
      makeFunnelVisual({ numberFormat: "currency" }),
      [{ x: "Paid Subscriptions", y_0: 87960 }],
      []
    );
    const series = asSeries(option);
    const tooltip = option.tooltip as FunnelTooltip;

    expect(series.label.formatter({ name: "Paid Subscriptions", value: 87960 })).toBe(
      "Paid Subscriptions\n$87,960"
    );
    expect(tooltip.formatter({ name: "Paid Subscriptions", value: 87960 })).toContain("$87,960");
  });

  test("handles empty, single-stage, zero, negative, and unsorted funnel stages", () => {
    const empty = asSeries(buildEChartsOption(makeFunnelVisual(), [], []));
    expect(empty.data).toEqual([]);
    expect(empty.minSize).toBe("20%");
    expect(empty.label.position).toBe("right");

    const single = asSeries(
      buildEChartsOption(makeFunnelVisual(), [{ x: "Website Visitors", y_0: 42 }], [])
    );
    expect(single.data).toEqual([{ name: "Website Visitors", value: 42 }]);
    expect(single.label.formatter({ name: "Website Visitors", value: 42 })).toBe(
      "Website Visitors\n42"
    );

    const zeros = asSeries(
      buildEChartsOption(
        makeFunnelVisual(),
        [
          { x: "Stage A", y_0: 0 },
          { x: "Stage B", y_0: 0 },
        ],
        []
      )
    );
    expect(zeros.data).toEqual([
      { name: "Stage A", value: 0 },
      { name: "Stage B", value: 0 },
    ]);

    const negatives = asSeries(
      buildEChartsOption(
        makeFunnelVisual(),
        [
          { x: "Gross", y_0: 100 },
          { x: "Churn", y_0: -30 },
        ],
        []
      )
    );
    expect(negatives.data).toEqual([
      { name: "Gross", value: 100 },
      { name: "Churn", value: -30 },
    ]);
    expect(negatives.label.formatter({ name: "Churn", value: -30 })).toBe("Churn\n-30");

    const unsortedDefault = asSeries(
      buildEChartsOption(
        makeFunnelVisual({ sortBy: undefined }),
        [
          { x: "Step 1", y_0: 100 },
          { x: "Step 2", y_0: 500 },
        ],
        []
      )
    );
    expect(unsortedDefault.sort).toBe("descending");

    const categoryOrdered = asSeries(
      buildEChartsOption(
        makeFunnelVisual({ sortBy: "x_asc" }),
        [
          { x: "1. Visits", y_0: 500 },
          { x: "2. Signup", y_0: 800 },
          { x: "3. Paid", y_0: 100 },
        ],
        []
      )
    );
    expect(categoryOrdered.sort).toBe("none");

    const ascendingOrdered = asSeries(
      buildEChartsOption(
        makeFunnelVisual({ sortBy: "y_asc" }),
        [
          { x: "Paid", y_0: 100 },
          { x: "Visits", y_0: 500 },
        ],
        []
      )
    );
    expect(ascendingOrdered.sort).toBe("ascending");
  });

  test("renders cleanly in ECharts 6 SVG without NaN coordinates or clipped labels", () => {
    const cases: { rows: Record<string, unknown>[]; sortBy?: VisualConfig["sortBy"]; width: number; height: number }[] = [
      { rows: seededRows, sortBy: "y_desc", width: 443, height: 242 },
      { rows: seededRows, sortBy: "y_desc", width: 276, height: 242 },
      { rows: seededRows, sortBy: "y_desc", width: 370, height: 222 },
      {
        rows: [
          { x: "1. Visits", y_0: 500 },
          { x: "2. Signup", y_0: 800 },
          { x: "3. Paid", y_0: 100 },
        ],
        sortBy: "x_asc",
        width: 360,
        height: 222,
      },
      {
        rows: [
          { x: "Gross", y_0: 100 },
          { x: "Zero", y_0: 0 },
          { x: "Churn", y_0: -30 },
          { x: "Bad", y_0: "abc" },
        ],
        sortBy: "y_desc",
        width: 360,
        height: 222,
      },
    ];

    for (const c of cases) {
      const chart = echarts.init(null, null, {
        renderer: "svg",
        ssr: true,
        width: c.width,
        height: c.height,
      });
      try {
        chart.setOption(buildEChartsOption(makeFunnelVisual({ sortBy: c.sortBy }), c.rows, []));
        const svg = chart.renderToSVGString();
        expect(svg).not.toContain("NaN");
        expect(svg).toContain('fill="#111813"');

        // Verify category-ordered funnel preserves input top-to-bottom order
        if (c.sortBy === "x_asc") {
          const yVisits = Number(svg.match(/y="([^"]+)"[^>]*>1\. Visits<\/text>/)?.[1]);
          const ySignup = Number(svg.match(/y="([^"]+)"[^>]*>2\. Signup<\/text>/)?.[1]);
          const yPaid = Number(svg.match(/y="([^"]+)"[^>]*>3\. Paid<\/text>/)?.[1]);
          expect(yVisits).toBeLessThan(ySignup);
          expect(ySignup).toBeLessThan(yPaid);
        }
      } finally {
        chart.dispose();
      }
    }
  });
});

describe("buildEChartsOption dynamic label contrast & motion (issue #2 F1/F6/F9)", () => {
  test("pickReadableLabelColor guarantees WCAG AA contrast (>= 4.5:1) across all palette tiles and heatmap stops", () => {
    for (const colors of Object.values(PALETTES)) {
      for (const hex of colors) {
        const fg = pickReadableLabelColor(hex);
        expect(contrastRatio(hex, fg)).toBeGreaterThanOrEqual(4.5);
      }
    }
    for (const stop of HEATMAP_COLOR_STOPS) {
      const fg = pickReadableLabelColor(stop);
      expect(contrastRatio(stop, fg)).toBeGreaterThanOrEqual(4.5);
    }
    // Every interpolated stop along the heatmap gradient must remain WCAG AA >= 4.5:1
    for (let i = 0; i <= 100; i++) {
      const bg = interpolateHexColor(HEATMAP_COLOR_STOPS, i / 100);
      const fg = pickReadableLabelColor(bg);
      expect(contrastRatio(bg, fg)).toBeGreaterThanOrEqual(4.5);
    }
    // Mid-tone dead zone where neither #FFFFFF nor #122B05 hits 4.5:1 falls back to #000000
    expect(pickReadableLabelColor("#4C8F56")).toBe("#000000");
    expect(contrastRatio("#4C8F56", "#000000")).toBeGreaterThanOrEqual(4.5);
    // Specifically verify the two previously failing F1 cases:
    expect(pickReadableLabelColor("#163300")).toBe("#FFFFFF");
    expect(pickReadableLabelColor("#3B7A57")).toBe("#FFFFFF");
    expect(pickReadableLabelColor("#87DB48")).toBe("#122B05");
    expect(pickReadableLabelColor("#D97706")).toBe("#122B05");
    expect(pickReadableLabelColor("#F1F7EA")).toBe("#122B05");
  });

  test("interpolateHexColor maps normalized ratios cleanly across heatmap stops", () => {
    expect(interpolateHexColor(HEATMAP_COLOR_STOPS, 0)).toBe("#F1F7EA");
    expect(interpolateHexColor(HEATMAP_COLOR_STOPS, 0.5)).toBe("#7BCB52");
    expect(interpolateHexColor(HEATMAP_COLOR_STOPS, 1)).toBe("#163300");
    expect(interpolateHexColor(HEATMAP_COLOR_STOPS, -0.5)).toBe("#F1F7EA");
    expect(interpolateHexColor(HEATMAP_COLOR_STOPS, 2)).toBe("#163300");
  });

  test("applies per-tile readable label colors on Treemap visuals", () => {
    const treemapVisual: VisualConfig = {
      id: "vis_tm",
      pageId: "pg_1",
      title: "Revenue by Category",
      type: "treemap",
      tableName: "sales",
      x: 0,
      y: 0,
      w: 6,
      h: 4,
      xField: "category",
      yFields: [{ field: "revenue", agg: "sum", format: "currency" }],
      palette: "forest",
      numberFormat: "currency",
    };
    const rows = [
      { x: "Forest Dark", y_0: 500 },
      { x: "Forest Mid", y_0: 400 },
      { x: "Bright Lime", y_0: 300 },
      { x: "Cobalt Blue", y_0: 250 },
      { x: "Amber Gold", y_0: 200 },
    ];
    const option = buildEChartsOption(treemapVisual, rows, []);
    const series = (option.series as Array<{ data: Array<{ itemStyle: { color: string }; label: { color: string } }> }>)[0];
    expect(series.data[0].label.color).toBe("#FFFFFF");
    expect(series.data[2].label.color).toBe("#122B05");
    expect(series.data[4].label.color).toBe("#122B05");
    for (const item of series.data) {
      expect(contrastRatio(item.itemStyle.color, item.label.color)).toBeGreaterThanOrEqual(4.5);
    }
  });

  test("applies per-cell readable label colors on Heatmap visuals", () => {
    const heatmapVisual: VisualConfig = {
      id: "vis_hm",
      pageId: "pg_1",
      title: "Support Heatmap",
      type: "heatmap",
      tableName: "tickets",
      x: 0,
      y: 0,
      w: 6,
      h: 4,
      xField: "priority",
      legendField: "queue",
      yFields: [{ field: "tickets", agg: "count", format: "integer" }],
      palette: "forest",
      numberFormat: "integer",
    };
    const rows = [
      { x: "Low", series: "Billing", y_0: 5 },
      { x: "Med", series: "Billing", y_0: 50 },
      { x: "High", series: "Billing", y_0: 100 },
    ];
    const option = buildEChartsOption(heatmapVisual, rows, []);
    const series = (option.series as Array<{ data: Array<{ value: [number, number, number]; label: { color: string } }> }>)[0];
    expect(series.data[0].label.color).toBe("#122B05");
    expect(series.data[1].label.color).toBe("#122B05");
    expect(series.data[2].label.color).toBe("#FFFFFF");
  });

  test("sets tuned cubicOut durations and honors reducedMotion flag", () => {
    const colVisual: VisualConfig = {
      id: "vis_col",
      pageId: "pg_1",
      title: "Sales",
      type: "column",
      tableName: "sales",
      x: 0,
      y: 0,
      w: 6,
      h: 4,
      xField: "region",
      yFields: [{ field: "revenue", agg: "sum", format: "currency" }],
      palette: "forest",
      numberFormat: "currency",
    };
    const normal = buildEChartsOption(colVisual, [{ x: "EU", y_0: 100 }], []);
    expect(normal.animation).toBe(true);
    expect(normal.animationDuration).toBe(320);
    expect(normal.animationDurationUpdate).toBe(200);
    expect(normal.animationEasing).toBe("cubicOut");

    const reduced = buildEChartsOption(colVisual, [{ x: "EU", y_0: 100 }], [], undefined, { reducedMotion: true });
    expect(reduced.animation).toBe(false);
    expect(reduced.animationDuration).toBe(0);
    expect(reduced.animationDurationUpdate).toBe(0);
  });
});
