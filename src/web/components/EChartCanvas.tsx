import { useEffect, useImperativeHandle, useRef, forwardRef } from "react";
import * as echarts from "echarts";
import type { ECharts, EChartsOption } from "echarts";
import { getEChartsStructureSignature, shouldUseNotMerge } from "@web/lib/uiHelpers";
import { usePrefersReducedMotion } from "@web/lib/usePrefersReducedMotion";

export interface EChartCanvasHandle {
  exportPng: (filename: string) => void;
}

interface EChartCanvasProps {
  option: EChartsOption;
  onItemClick?: (categoryValue: string) => void;
  className?: string;
}

export const EChartCanvas = forwardRef<EChartCanvasHandle, EChartCanvasProps>(function EChartCanvas(
  { option, onItemClick, className },
  ref
) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<ECharts | null>(null);
  const prevSigRef = useRef<string | null>(null);
  const clickHandlerRef = useRef(onItemClick);
  clickHandlerRef.current = onItemClick;
  const reducedMotion = usePrefersReducedMotion();

  useImperativeHandle(ref, () => ({
    exportPng(filename: string) {
      const chart = chartRef.current;
      if (!chart) return;
      const url = chart.getDataURL({
        type: "png",
        pixelRatio: 2,
        backgroundColor: "#FFFFFF",
      });
      const a = document.createElement("a");
      a.href = url;
      a.download = filename.endsWith(".png") ? filename : `${filename}.png`;
      a.click();
    },
  }));

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const instance = echarts.init(el, undefined, { renderer: "canvas" });
    chartRef.current = instance;
    prevSigRef.current = null;

    instance.on("click", (params) => {
      const label = params.name;
      if (label !== undefined && label !== "" && clickHandlerRef.current) {
        clickHandlerRef.current(String(label));
      }
    });

    let resizeFrame = 0;
    const ro = new ResizeObserver(() => {
      if (resizeFrame) return;
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0;
        instance.resize();
      });
    });
    ro.observe(el);

    return () => {
      if (resizeFrame) cancelAnimationFrame(resizeFrame);
      ro.disconnect();
      instance.dispose();
      chartRef.current = null;
      prevSigRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const nextSig = getEChartsStructureSignature(option);
    const notMerge = shouldUseNotMerge(prevSigRef.current, nextSig);
    prevSigRef.current = nextSig;

    const resolvedOption: EChartsOption = {
      ...option,
      animation: reducedMotion ? false : (option.animation ?? true),
      animationDuration: reducedMotion ? 0 : (option.animationDuration ?? 320),
      animationDurationUpdate: reducedMotion ? 0 : (option.animationDurationUpdate ?? 200),
      animationEasing: option.animationEasing ?? "cubicOut",
      animationEasingUpdate: option.animationEasingUpdate ?? "cubicOut",
    };

    chart.setOption(resolvedOption, { notMerge, lazyUpdate: false });
  }, [option, reducedMotion]);

  return <div ref={containerRef} className={className ?? "h-full w-full"} />;
});
