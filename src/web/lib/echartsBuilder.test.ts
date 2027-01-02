import { describe, expect, test } from "bun:test";
import * as echarts from "echarts";
import type { VisualConfig } from "@shared/types";
import { buildEChartsOption } from "./echartsBuilder";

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
