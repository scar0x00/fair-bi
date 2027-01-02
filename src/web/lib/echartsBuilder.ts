import type { EChartsOption } from "echarts";
import type { Measure, VisualConfig, VisualPalette } from "@shared/types";
import { escapeHtml, formatAxisNumber, formatValue } from "./format";

export const PALETTES: Record<VisualPalette, string[]> = {
  forest: ["#163300", "#3B7A57", "#87DB48", "#2563EB", "#D97706", "#E11D48", "#64748B"],
  pastel: ["#2A6F4E", "#4A90D9", "#D99B26", "#C85A8B", "#6D5BD0", "#388E8E", "#5C6B73"],
  ocean: ["#0F3D5E", "#2563EB", "#0EA5E9", "#14B8A6", "#6366F1", "#64748B", "#0D9488"],
  warm: ["#163300", "#C2410C", "#D97706", "#65A30D", "#BE123C", "#7C2D12", "#57534E"],
};

const FONT = '"Plus Jakarta Sans Variable", "Plus Jakarta Sans", -apple-system, sans-serif';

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
  activeValues?: Set<string>
): EChartsOption {
  const colors = PALETTES[visual.palette ?? "forest"] ?? PALETTES.forest;
  const fmt = visual.numberFormat ?? visual.yFields[0]?.format ?? "number";
  const showGrid = visual.showGrid !== false;

  const baseTooltip: EChartsOption["tooltip"] = {
    trigger: visual.type === "pie" || visual.type === "donut" || visual.type === "treemap" || visual.type === "funnel" || visual.type === "scatter" || visual.type === "heatmap"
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
            valueAnimation: true,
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
      color: colors,
      textStyle: { fontFamily: FONT },
      tooltip: {
        ...baseTooltip,
        formatter: (params: unknown) => {
          const p = params as { name: string; value: number; percent: number; marker: string };
          return `<div style="font-weight:600;margin-bottom:4px">${escapeHtml(p.name)}</div>
                  <div style="font-variant-numeric:tabular-nums">${escapeHtml(formatValue(p.value, fmt))} <span style="color:#69756C">(${escapeHtml(p.percent)}%)</span></div>`;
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
                fill: "#69756C",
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
            scale: true,
            scaleSize: 5,
          },
          data,
        },
      ],
    };
  }

  // --- TREEMAP ---
  if (visual.type === "treemap") {
    const data = rows.map((r, idx) => ({
      name: String(r.x ?? `Item ${idx + 1}`),
      value: Math.max(0, Number(r.y_0 ?? 0)),
      itemStyle: {
        color: colors[idx % colors.length],
        borderRadius: 8,
        borderColor: "#FFFFFF",
        borderWidth: 3,
      },
    }));
    return {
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
    const vals = rows.map((r) => Number(r.y_0 ?? 0));
    const minVal = vals.length ? Math.min(...vals) : 0;
    const maxVal = vals.length ? Math.max(...vals) : 100;

    const matrix = rows.map((r) => [
      xCats.indexOf(String(r.x ?? "")),
      yCats.indexOf(String(r.series ?? "All")),
      Math.round(Number(r.y_0 ?? 0)),
    ]);

    return {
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
        max: maxVal || 1,
        inRange: {
          color: ["#F1F7EA", "#C9F84A", "#7BCB52", "#3B7A57", "#163300"],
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
            color: "#111813",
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
      legend: groups.size > 1 ? { bottom: 0, icon: "circle", itemWidth: 8, textStyle: { color: "#515D54", fontSize: 11 } } : undefined,
      grid: { top: 16, right: 20, bottom: groups.size > 1 ? 38 : 26, left: 54 },
      xAxis: {
        type: "value",
        splitLine: { show: showGrid, lineStyle: { color: "#ECEFE9" } },
        axisLabel: { color: "#69756C", fontSize: 11 },
      },
      yAxis: {
        type: "value",
        splitLine: { show: showGrid, lineStyle: { color: "#ECEFE9" } },
        axisLabel: { color: "#69756C", fontSize: 11, formatter: (v: number) => formatAxisNumber(v, fmt) },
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
      color: "#69756C",
      fontSize: 11,
      fontFamily: FONT,
      formatter: (v: number) => formatAxisNumber(v, fmt),
    },
  };

  return {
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
                color: "#69756C",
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
