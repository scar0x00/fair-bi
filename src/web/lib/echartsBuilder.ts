import type { EChartsOption } from "echarts";
import type { Measure, VisualConfig, VisualPalette } from "@shared/types";
import { escapeHtml, formatAxisNumber, formatValue } from "./format";

export const PALETTES: Record<VisualPalette, string[]> = {
  forest: ["#163300", "#3B7A57", "#87DB48", "#2563EB", "#D97706", "#E11D48", "#64748B"],
  pastel: ["#2A6F4E", "#4A90D9", "#D99B26", "#B94A7C", "#6D5BD0", "#2C7A7B", "#5C6B73"],
  ocean: ["#0F3D5E", "#2563EB", "#0EA5E9", "#14B8A6", "#4F46E5", "#64748B", "#0F766E"],
  warm: ["#163300", "#C2410C", "#D97706", "#65A30D", "#BE123C", "#7C2D12", "#57534E"],
};

export const HEATMAP_COLOR_STOPS = ["#F1F7EA", "#C9F84A", "#7BCB52", "#3B7A57", "#163300"] as const;

const FONT = '"Plus Jakarta Sans Variable", "Plus Jakarta Sans", -apple-system, sans-serif';

export interface BuildEChartsOptions {
  reducedMotion?: boolean;
}

export function parseHexColor(hex: string): [number, number, number] | null {
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length === 3) {
    const r = Number.parseInt(clean[0] + clean[0], 16);
    const g = Number.parseInt(clean[1] + clean[1], 16);
    const b = Number.parseInt(clean[2] + clean[2], 16);
    return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : [r, g, b];
  }
  if (clean.length === 6) {
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : [r, g, b];
  }
  return null;
}

function srgbChannelToLinear(channel255: number): number {
  const c = channel255 / 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function relativeLuminance(hex: string): number {
  const rgb = parseHexColor(hex);
  if (!rgb) return 0.5;
  return (
    0.2126 * srgbChannelToLinear(rgb[0]) +
    0.7152 * srgbChannelToLinear(rgb[1]) +
    0.0722 * srgbChannelToLinear(rgb[2])
  );
}

export function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Picks a WCAG AA (>= 4.5:1) foreground for a given fill color, preferring Fair BI
 * brand inks (#FFFFFF vs #122B05) and falling back to #000000 on mid-tone stops
 * where neither brand ink meets 4.5:1 (e.g. interpolated heatmap cells).
 */
export function pickReadableLabelColor(bgHex: string): "#FFFFFF" | "#122B05" | "#000000" {
  const whiteContrast = contrastRatio(bgHex, "#FFFFFF");
  const forestContrast = contrastRatio(bgHex, "#122B05");
  if (Math.max(whiteContrast, forestContrast) >= 4.5) {
    return whiteContrast >= forestContrast ? "#FFFFFF" : "#122B05";
  }
  const blackContrast = contrastRatio(bgHex, "#000000");
  return whiteContrast >= blackContrast ? "#FFFFFF" : "#000000";
}

/**
 * Interpolates a hex color along an ordered list of hex color stops for normalized t in [0, 1].
 */
export function interpolateHexColor(stops: readonly string[], t: number): string {
  if (stops.length === 0) return "#FFFFFF";
  if (stops.length === 1) return stops[0];
  const clamped = Number.isFinite(t) ? Math.min(1, Math.max(0, t)) : 0;
  const scaled = clamped * (stops.length - 1);
  const idx = Math.min(stops.length - 2, Math.floor(scaled));
  const localT = scaled - idx;
  const c0 = parseHexColor(stops[idx]) ?? [255, 255, 255];
  const c1 = parseHexColor(stops[idx + 1]) ?? [255, 255, 255];
  const r = Math.round(c0[0] + (c1[0] - c0[0]) * localT);
  const g = Math.round(c0[1] + (c1[1] - c0[1]) * localT);
  const b = Math.round(c0[2] + (c1[2] - c0[2]) * localT);
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`.toUpperCase();
}

function seriesLabel(visual: VisualConfig, idx: number, measures: Measure[]): string {
  const yf = visual.yFields[idx];
  if (!yf) return `Series ${idx + 1}`;
  if (yf.label) return yf.label;
  if (yf.agg === "measure") {
    const m = measures.find((item) => item.id === yf.field);
    return m?.name ?? yf.field;
  }
  return yf.field.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export function buildEChartsOption(
  visual: VisualConfig,
  rows: Record<string, unknown>[],
  measures: Measure[],
  activeValues?: Set<string>,
  options?: BuildEChartsOptions
): EChartsOption {
  const colors = PALETTES[visual.palette ?? "forest"] ?? PALETTES.forest;
  const fmt = visual.numberFormat ?? visual.yFields[0]?.format ?? "number";
  const showGrid = visual.showGrid !== false;
  const reducedMotion = Boolean(options?.reducedMotion);

  const motionConfig: Pick<
    EChartsOption,
    "animation" | "animationDuration" | "animationDurationUpdate" | "animationEasing" | "animationEasingUpdate"
  > = {
    animation: !reducedMotion,
    animationDuration: reducedMotion ? 0 : 320,
    animationDurationUpdate: reducedMotion ? 0 : 200,
    animationEasing: "cubicOut",
    animationEasingUpdate: "cubicOut",
  };

  const baseTooltip: EChartsOption["tooltip"] = {
    trigger:
      visual.type === "pie" ||
      visual.type === "donut" ||
      visual.type === "treemap" ||
      visual.type === "funnel" ||
      visual.type === "scatter" ||
      visual.type === "heatmap"
        ? "item"
        : "axis",
    backgroundColor: "#FFFFFF",
    borderColor: "#E4E8E0",
    borderWidth: 1,
    padding: [10, 14],
    textStyle: {
      color: "#111813",
      fontFamily: FONT,
      fontSize: 12,
    },
    extraCssText: "border-radius: 12px; box-shadow: 0 8px 24px -6px rgba(17,24,19,0.12);",
  };

  // --- GAUGE ---
  if (visual.type === "gauge") {
    const val = Number(rows[0]?.y_0 ?? 0);
    const maxVal = visual.kpiTarget ?? 100;
    return {
      ...motionConfig,
      color: colors,
      textStyle: { fontFamily: FONT },
      series: [
        {
          type: "gauge",
          startAngle: 205,
          endAngle: -25,
          min: 0,
          max: maxVal,
          radius: "92%",
          center: ["50%", "60%"],
          progress: {
            show: true,
            roundCap: true,
            width: 16,
            itemStyle: { color: "#163300" },
          },
          axisLine: {
            roundCap: true,
            lineStyle: { width: 16, color: [[1, "#E5F7D4"]] },
          },
          pointer: { show: false },
          axisTick: { show: false },
          splitLine: { show: false },
          axisLabel: { show: false },
          title: {
            show: true,
            offsetCenter: [0, "26%"],
            color: "#515D54",
            fontSize: 12,
            fontWeight: 500,
          },
          detail: {
            valueAnimation: !reducedMotion,
            offsetCenter: [0, "-4%"],
            fontSize: 28,
            fontWeight: 700,
            color: "#111813",
            formatter: (v: number) => formatValue(v, fmt),
          },
          data: [{ value: Math.round(val * 10) / 10, name: seriesLabel(visual, 0, measures) }],
        },
      ],
    };
  }

  // --- PIE / DONUT ---
  if (visual.type === "pie" || visual.type === "donut") {
    const isDonut = visual.type === "donut";
    const data = rows.map((r) => {
      const name = String(r.x ?? "Other");
      const dimmed = activeValues && activeValues.size > 0 && !activeValues.has(name);
      return {
        name,
        value: Number(r.y_0 ?? 0),
        itemStyle: dimmed ? { opacity: 0.28 } : undefined,
      };
    });
    const total = data.reduce((acc, d) => acc + d.value, 0);

    return {
      ...motionConfig,
      color: colors,
      textStyle: { fontFamily: FONT },
      tooltip: {
        ...baseTooltip,
        formatter: (params: unknown) => {
          const p = params as { name: string; value: number; percent: number; marker: string };
          return `<div style="font-weight:600;margin-bottom:4px">${escapeHtml(p.name)}</div>
                  <div style="font-variant-numeric:tabular-nums">${escapeHtml(formatValue(p.value, fmt))} <span style="color:#5E6961">(${escapeHtml(p.percent)}%)</span></div>`;
        },
      },
      legend: {
        bottom: 0,
        icon: "circle",
        itemWidth: 8,
        itemHeight: 8,
        itemGap: 14,
        textStyle: { color: "#515D54", fontSize: 12, fontFamily: FONT },
      },
      graphic: isDonut
        ? [
            {
              type: "text",
              left: "center",
              top: "40%",
              style: {
                text: formatValue(total, fmt),
                fill: "#111813",
                fontSize: 18,
                fontWeight: 700,
                fontFamily: FONT,
                align: "center",
              },
            },
            {
              type: "text",
              left: "center",
              top: "51%",
              style: {
                text: "Total",
                fill: "#5E6961",
                fontSize: 11,
                fontWeight: 500,
                fontFamily: FONT,
                align: "center",
              },
            },
          ]
        : undefined,
      series: [
        {
          type: "pie",
          radius: isDonut ? ["56%", "78%"] : ["0%", "74%"],
          center: ["50%", "44%"],
          avoidLabelOverlap: true,
          itemStyle: {
            borderRadius: 6,
            borderColor: "#FFFFFF",
            borderWidth: 3,
          },
          label: { show: false },
          emphasis: {
            scale: !reducedMotion,
            scaleSize: 5,
          },
          data,
        },
      ],
    };
  }

  // --- TREEMAP ---
  if (visual.type === "treemap") {
    const data = rows.map((r, idx) => {
      const tileColor = colors[idx % colors.length];
      return {
        name: String(r.x ?? `Item ${idx + 1}`),
        value: Math.max(0, Number(r.y_0 ?? 0)),
        itemStyle: {
          color: tileColor,
          borderRadius: 8,
          borderColor: "#FFFFFF",
          borderWidth: 3,
        },
        label: {
          color: pickReadableLabelColor(tileColor),
        },
      };
    });
    return {
      ...motionConfig,
      textStyle: { fontFamily: FONT },
      tooltip: {
        ...baseTooltip,
        formatter: (params: unknown) => {
          const p = params as { name: string; value: number };
          return `<div style="font-weight:600">${escapeHtml(p.name)}</div><div style="font-variant-numeric:tabular-nums">${escapeHtml(formatValue(p.value, fmt))}</div>`;
        },
      },
      series: [
        {
          type: "treemap",
          roam: false,
          nodeClick: false,
          breadcrumb: { show: false },
          left: 4,
          right: 4,
          top: 4,
          bottom: 4,
          label: {
            show: true,
            color: "#FFFFFF",
            fontSize: 12,
            fontWeight: 600,
            fontFamily: FONT,
            formatter: (params: unknown) => {
              const p = params as { name: string; value: number };
              return `${p.name}\n${formatAxisNumber(p.value, fmt)}`;
            },
          },
          data,
        },
      ],
    };
  }

  // --- FUNNEL ---
  if (visual.type === "funnel") {
    const data = rows.map((r) => {
      const numeric = Number(r.y_0 ?? 0);
      return {
        name: String(r.x ?? "Stage"),
        value: Number.isFinite(numeric) ? numeric : 0,
      };
    });
    const funnelSort: "descending" | "ascending" | "none" =
      visual.sortBy === "y_asc"
        ? "ascending"
        : visual.sortBy === "x_asc" || visual.sortBy === "x_desc"
          ? "none"
          : "descending";
    const formatFunnelValue = (val: unknown): string => {
      if (val === null || val === undefined || val === "") return "—";
      if (typeof val === "number" && !Number.isFinite(val)) return "—";
      return formatValue(val, fmt);
    };
    return {
      ...motionConfig,
      color: colors,
      textStyle: { fontFamily: FONT },
      tooltip: {
        ...baseTooltip,
        formatter: (params: unknown) => {
          const p = (params ?? {}) as { name?: unknown; value?: unknown; marker?: string };
          return `<div style="font-weight:600">${escapeHtml(p.name)}</div><div>${escapeHtml(formatFunnelValue(p.value))}</div>`;
        },
      },
      series: [
        {
          type: "funnel",
          left: "4%",
          top: 12,
          bottom: 12,
          width: "42%",
          minSize: "20%",
          maxSize: "100%",
          gap: 6,
          sort: funnelSort,
          itemStyle: { borderColor: "#FFFFFF", borderWidth: 2, borderRadius: 6 },
          label: {
            show: true,
            position: "right",
            color: "#111813",
            fontFamily: FONT,
            fontSize: 11,
            fontWeight: 600,
            lineHeight: 15,
            width: 128,
            overflow: "break",
            formatter: (params: unknown) => {
              const p = (params ?? {}) as { name?: unknown; value?: unknown };
              const name = p.name === null || p.name === undefined ? "" : String(p.name);
              const formatted = formatFunnelValue(p.value);
              return name ? `${name}\n${formatted}` : formatted;
            },
          },
          labelLine: {
            show: true,
            length: 10,
            lineStyle: { color: "#B5BDB6", width: 1 },
          },
          data,
        },
      ],
    };
  }

  // --- HEATMAP ---
  if (visual.type === "heatmap") {
    const xCats = Array.from(new Set(rows.map((r) => String(r.x ?? ""))));
    const yCats = Array.from(new Set(rows.map((r) => String(r.series ?? "All"))));
    const vals = rows.map((r) => {
      const n = Number(r.y_0 ?? 0);
      return Number.isFinite(n) ? n : 0;
    });
    const minVal = vals.length ? Math.min(...vals) : 0;
    const maxVal = vals.length ? Math.max(...vals) : 100;
    const effectiveMax = maxVal === minVal ? minVal + 1 : maxVal;

    const matrix = rows.map((r) => {
      const rawVal = Number(r.y_0 ?? 0);
      const cellVal = Number.isFinite(rawVal) ? Math.round(rawVal) : 0;
      const ratio = effectiveMax > minVal ? (cellVal - minVal) / (effectiveMax - minVal) : 0;
      const fillHex = interpolateHexColor(HEATMAP_COLOR_STOPS, ratio);
      return {
        value: [xCats.indexOf(String(r.x ?? "")), yCats.indexOf(String(r.series ?? "All")), cellVal] as [
          number,
          number,
          number,
        ],
        label: {
          color: pickReadableLabelColor(fillHex),
        },
      };
    });

    return {
      ...motionConfig,
      textStyle: { fontFamily: FONT },
      tooltip: {
        ...baseTooltip,
        formatter: (params: unknown) => {
          const p = params as { value: [number, number, number] };
          return `<div style="font-weight:600;margin-bottom:2px">${escapeHtml(yCats[p.value[1]])} · ${escapeHtml(xCats[p.value[0]])}</div>
                  <div style="font-variant-numeric:tabular-nums">${escapeHtml(formatValue(p.value[2], fmt))}</div>`;
        },
      },
      grid: { top: 10, right: 16, bottom: 32, left: 100 },
      xAxis: {
        type: "category",
        data: xCats,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: "#515D54", fontSize: 11, fontFamily: FONT },
      },
      yAxis: {
        type: "category",
        data: yCats,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: "#515D54", fontSize: 11, fontFamily: FONT },
      },
      visualMap: {
        show: false,
        min: minVal,
        max: effectiveMax,
        inRange: {
          color: [...HEATMAP_COLOR_STOPS],
        },
      },
      series: [
        {
          type: "heatmap",
          data: matrix,
          itemStyle: {
            borderColor: "#FFFFFF",
            borderWidth: 3,
            borderRadius: 6,
          },
          label: {
            show: true,
            fontSize: 11,
            fontWeight: 600,
            fontFamily: FONT,
            color: "#122B05",
            formatter: (params: unknown) => {
              const p = params as { value: [number, number, number] };
              return formatAxisNumber(p.value[2], fmt);
            },
          },
        },
      ],
    };
  }

  // --- SCATTER ---
  if (visual.type === "scatter") {
    const groups = new Map<string, [number, number, number][]>();
    for (const r of rows) {
      const grp = String(r.series ?? "Points");
      const list = groups.get(grp) ?? [];
      list.push([Number(r.x ?? 0), Number(r.y ?? 0), Number(r.size ?? 12)]);
      groups.set(grp, list);
    }

    return {
      ...motionConfig,
      color: colors,
      textStyle: { fontFamily: FONT },
      tooltip: {
        ...baseTooltip,
        formatter: (params: unknown) => {
          const p = params as { seriesName: string; value: [number, number, number]; marker: string };
          return `<div style="font-weight:600">${escapeHtml(p.seriesName)}</div>
                  <div>X: ${escapeHtml(formatValue(p.value[0], "number"))} · Y: ${escapeHtml(formatValue(p.value[1], fmt))}</div>`;
        },
      },
      legend:
        groups.size > 1
          ? { bottom: 0, icon: "circle", itemWidth: 8, textStyle: { color: "#515D54", fontSize: 11 } }
          : undefined,
      grid: { top: 16, right: 20, bottom: groups.size > 1 ? 38 : 26, left: 54 },
      xAxis: {
        type: "value",
        splitLine: { show: showGrid, lineStyle: { color: "#ECEFE9" } },
        axisLabel: { color: "#5E6961", fontSize: 11 },
      },
      yAxis: {
        type: "value",
        splitLine: { show: showGrid, lineStyle: { color: "#ECEFE9" } },
        axisLabel: { color: "#5E6961", fontSize: 11, formatter: (v: number) => formatAxisNumber(v, fmt) },
      },
      series: Array.from(groups.entries()).map(([name, pts]) => ({
        name,
        type: "scatter",
        symbolSize: (val: number[]) => Math.min(28, Math.max(8, Math.sqrt(Math.abs(val[2] || 10)) * 2.5)),
        data: pts,
        itemStyle: { opacity: 0.85 },
      })),
    };
  }

  // --- CARTESIAN CHARTS: LINE / AREA / COLUMN / BAR / STACKED_BAR / COMBO ---
  const hasLegendSplit = Boolean(visual.legendField && rows.some((r) => r.series !== undefined));
  const categories = Array.from(new Set(rows.map((r) => String(r.x ?? ""))));
  const isHorizontal = visual.type === "bar";
  const isStacked = visual.type === "stacked_bar" || Boolean(visual.stacked);
  const isCombo = visual.type === "combo";

  const seriesList: EChartsOption["series"] = [];

  if (hasLegendSplit) {
    const splitNames = Array.from(new Set(rows.map((r) => String(r.series ?? "Other"))));
    const lookup = new Map<string, number>();
    for (const r of rows) {
      lookup.set(`${r.series}__${r.x}`, Number(r.y_0 ?? 0));
    }

    splitNames.forEach((sName) => {
      const vals = categories.map((cat) => lookup.get(`${sName}__${cat}`) ?? 0);
      const isLineLike = visual.type === "line" || visual.type === "area";
      seriesList.push({
        name: sName,
        type: isLineLike ? "line" : "bar",
        stack: isStacked ? "total" : undefined,
        smooth: visual.smooth ? 0.32 : false,
        showSymbol: false,
        symbolSize: 7,
        lineStyle: isLineLike ? { width: 2.5 } : undefined,
        areaStyle: visual.type === "area" ? { opacity: 0.14 } : undefined,
        barMaxWidth: 34,
        itemStyle: isLineLike ? undefined : { borderRadius: isStacked ? 0 : isHorizontal ? [0, 6, 6, 0] : [6, 6, 0, 0] },
        data: vals,
      });
    });
  } else {
    const yCount = Math.max(1, visual.yFields.length);
    for (let idx = 0; idx < yCount; idx++) {
      const yf = visual.yFields[idx];
      const name = seriesLabel(visual, idx, measures);
      const seriesType: "line" | "bar" = isCombo
        ? yf?.chartType ?? (idx === 0 ? "bar" : "line")
        : visual.type === "line" || visual.type === "area"
          ? "line"
          : "bar";

      const dataPoints = categories.map((cat, cIdx) => {
        const row = rows.find((r) => String(r.x ?? "") === cat);
        const value = Number(row?.[`y_${idx}`] ?? 0);
        const dimmed = activeValues && activeValues.size > 0 && !activeValues.has(cat);

        // Wise-style terminal dot on the final point of a line chart!
        if (seriesType === "line" && idx === 0 && cIdx === categories.length - 1) {
          return {
            value,
            symbol: "circle",
            symbolSize: 9,
            itemStyle: {
              color: colors[0],
              borderColor: "#FFFFFF",
              borderWidth: 2,
            },
          };
        }

        return {
          value,
          itemStyle: dimmed ? { opacity: 0.28 } : undefined,
        };
      });

      seriesList.push({
        name,
        type: seriesType,
        yAxisIndex: isCombo ? (yf?.yAxisIndex ?? (idx === 1 ? 1 : 0)) : 0,
        stack: isStacked && seriesType === "bar" ? "total" : undefined,
        smooth: seriesType === "line" ? (visual.smooth !== false ? 0.34 : false) : undefined,
        showSymbol: seriesType === "line" ? false : undefined,
        showAllSymbol: false,
        lineStyle: seriesType === "line" ? { width: idx === 0 ? 2.75 : 2 } : undefined,
        areaStyle:
          visual.type === "area"
            ? {
                opacity: idx === 0 ? 0.16 : 0.08,
              }
            : undefined,
        barMaxWidth: 36,
        itemStyle:
          seriesType === "bar"
            ? {
                borderRadius: isStacked ? [0, 0, 0, 0] : isHorizontal ? [0, 8, 8, 0] : [8, 8, 0, 0],
              }
            : undefined,
        data: dataPoints,
      });
    }
  }

  const needsDualAxis = isCombo && visual.yFields.length > 1;
  const secondaryFmt = visual.yFields[1]?.format ?? "number";
  const showLegend = seriesList.length > 1;

  const categoryAxis = {
    type: "category" as const,
    data: categories,
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: {
      color: "#515D54",
      fontSize: 11,
      fontFamily: FONT,
      margin: 10,
      width: isHorizontal ? 96 : undefined,
      overflow: "truncate" as const,
    },
  };

  const valueAxis = {
    type: "value" as const,
    splitNumber: 4,
    axisLine: { show: false },
    axisTick: { show: false },
    splitLine: {
      show: showGrid,
      lineStyle: { color: "#ECEFE9", width: 1 },
    },
    axisLabel: {
      color: "#5E6961",
      fontSize: 11,
      fontFamily: FONT,
      formatter: (v: number) => formatAxisNumber(v, fmt),
    },
  };

  return {
    ...motionConfig,
    color: colors,
    textStyle: { fontFamily: FONT },
    tooltip: {
      ...baseTooltip,
      axisPointer: {
        type: visual.type === "line" || visual.type === "area" ? "line" : "shadow",
        lineStyle: { color: "#CFD6CA", type: "dashed" },
        shadowStyle: { color: "rgba(22, 51, 0, 0.04)" },
      },
      formatter: (params: unknown) => {
        const items = Array.isArray(params) ? params : [params];
        const title = (items[0] as { axisValueLabel?: string })?.axisValueLabel ?? "";
        const lines = items.map((item) => {
          const p = item as { seriesName: string; value: number | { value: number }; marker: string; seriesIndex: number };
          const rawVal = typeof p.value === "object" && p.value !== null ? p.value.value : p.value;
          const itemFmt = visual.yFields[p.seriesIndex]?.format ?? fmt;
          return `<div style="display:flex;align-items:center;justify-content:space-between;gap:16px;margin-top:4px">
            <span style="color:#515D54">${escapeHtml(p.seriesName)}</span>
            <span style="font-weight:600;font-variant-numeric:tabular-nums">${escapeHtml(formatValue(rawVal, itemFmt))}</span>
          </div>`;
        });
        return `<div style="font-weight:600;color:#111813;margin-bottom:4px">${escapeHtml(title)}</div>${lines.join("")}`;
      },
    },
    legend: showLegend
      ? {
          top: 0,
          right: 4,
          icon: "circle",
          itemWidth: 8,
          itemHeight: 8,
          itemGap: 14,
          textStyle: { color: "#515D54", fontSize: 12, fontFamily: FONT },
        }
      : undefined,
    grid: {
      top: showLegend ? 34 : 14,
      right: needsDualAxis ? 54 : 18,
      bottom: 26,
      left: isHorizontal ? 108 : 56,
    },
    xAxis: isHorizontal ? valueAxis : categoryAxis,
    yAxis: isHorizontal
      ? { ...categoryAxis, inverse: true }
      : needsDualAxis
        ? [
            valueAxis,
            {
              type: "value",
              splitLine: { show: false },
              axisLabel: {
                color: "#5E6961",
                fontSize: 11,
                fontFamily: FONT,
                formatter: (v: number) => formatAxisNumber(v, secondaryFmt),
              },
            },
          ]
        : valueAxis,
    series: seriesList,
  };
}
