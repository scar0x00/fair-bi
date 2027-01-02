import { describe, expect, test } from "bun:test";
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
    expect(series.label.width).toBeGreaterThan(0);

    expect(series.minSize).toBe("20%");
    expect(series.maxSize).toBe("100%");

    expect(series.labelLine.show).toBe(true);
    expect(series.labelLine.length).toBeGreaterThan(0);
    expect(series.labelLine.lineStyle.width).toBe(1);
    expect(series.labelLine.lineStyle.color).not.toBe("#FFFFFF");
  });

  test("bounds funnel geometry so labels never clip off a narrow 300px container", () => {
    const series = asSeries(buildEChartsOption(makeFunnelVisual(), seededRows, []));
    const leftPct = Number.parseFloat(String(series.left));
    const widthPct = Number.parseFloat(String(series.width));

    expect(Number.isFinite(leftPct)).toBe(true);
    expect(Number.isFinite(widthPct)).toBe(true);
    expect(leftPct).toBeGreaterThanOrEqual(0);
    expect(leftPct + widthPct).toBeLessThan(70);

    // Worst case is the widest stage: funnel right edge + labelLine + 5px text offset + label width.
    for (const containerWidth of [300, 360, 480, 720]) {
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

  test("handles empty and single-stage data cleanly", () => {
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
  });
});
