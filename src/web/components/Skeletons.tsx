import type { VisualType } from "@shared/types";

/**
 * Content-matched skeleton for every Apache ECharts visual type so loading states
 * mirror final chart geometry with zero layout shift.
 */
export function VisualSkeleton({ type }: { type: VisualType }) {
  if (type === "donut" || type === "pie" || type === "gauge") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 rounded-xl bg-[#FAFBF9] p-4">
        <div className="relative flex h-32 w-32 items-center justify-center">
          <div className="fair-shimmer h-32 w-32 rounded-full" />
          {type !== "pie" && (
            <div className="absolute flex h-20 w-20 flex-col items-center justify-center gap-1 rounded-full bg-[#FAFBF9]">
              <div className="fair-shimmer h-4 w-12 rounded-md" />
              <div className="fair-shimmer h-2.5 w-8 rounded-md" />
            </div>
          )}
        </div>
        <div className="flex items-center gap-3">
          {[52, 44, 58].map((w, i) => (
            <div key={i} className="flex items-center gap-1.5">
              <div className="fair-shimmer h-2 w-2 rounded-full" />
              <div style={{ width: w }} className="fair-shimmer h-2.5 rounded-full" />
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (type === "line" || type === "area") {
    return (
      <div className="flex h-full flex-col justify-between rounded-xl bg-[#FAFBF9] p-4">
        <div className="relative flex flex-1 flex-col justify-between py-2">
          {[0, 1, 2, 3].map((row) => (
            <div key={row} className="flex items-center gap-3">
              <div className="fair-shimmer h-2.5 w-9 shrink-0 rounded-full" />
              <div className="h-px flex-1 bg-[#ECEFE9]" />
            </div>
          ))}
          <svg
            viewBox="0 0 320 110"
            preserveAspectRatio="none"
            className="pointer-events-none absolute inset-x-12 inset-y-3 h-[calc(100%-24px)] w-[calc(100%-48px)]"
            aria-hidden="true"
          >
            <path
              d="M0 84 C 35 76, 62 56, 98 62 C 138 68, 170 36, 212 42 C 254 48, 286 24, 320 18"
              fill="none"
              stroke="#DCE3D7"
              strokeWidth="3"
              strokeLinecap="round"
            />
            <circle cx="316" cy="18" r="4.5" fill="#CFD8C9" />
          </svg>
        </div>
        <div className="mt-2 flex justify-between pl-12 pr-2">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="fair-shimmer h-2.5 w-8 rounded-full" />
          ))}
        </div>
      </div>
    );
  }

  if (type === "bar") {
    const widths = [88, 72, 56, 42];
    return (
      <div className="flex h-full flex-col justify-center gap-3.5 rounded-xl bg-[#FAFBF9] p-4">
        {widths.map((w, i) => (
          <div key={i} className="flex items-center gap-3">
            <div className="fair-shimmer h-3 w-20 shrink-0 rounded-full" />
            <div className="flex-1">
              <div style={{ width: `${w}%` }} className="fair-shimmer h-6 rounded-r-lg" />
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (type === "heatmap" || type === "treemap") {
    return (
      <div className="grid h-full grid-cols-4 grid-rows-3 gap-2 rounded-xl bg-[#FAFBF9] p-4">
        {Array.from({ length: 12 }).map((_, i) => (
          <div key={i} className="fair-shimmer rounded-lg" />
        ))}
      </div>
    );
  }

  if (type === "funnel") {
    const widths = [92, 74, 58, 42, 28];
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 rounded-xl bg-[#FAFBF9] p-4">
        {widths.map((w, i) => (
          <div key={i} style={{ width: `${w}%` }} className="fair-shimmer h-7 rounded-lg" />
        ))}
      </div>
    );
  }

  if (type === "table") {
    return <TableSkeleton rows={5} cols={4} compact />;
  }

  // Default column / combo / stacked / scatter
  const heights = [44, 68, 52, 86, 62, 92, 58];
  return (
    <div className="flex h-full flex-col justify-end rounded-xl bg-[#FAFBF9] p-4">
      <div className="flex h-full items-end gap-2.5 sm:gap-3.5 pt-3">
        {heights.map((h, i) => (
          <div key={i} className="flex flex-1 flex-col items-center gap-2 h-full justify-end">
            <div style={{ height: `${h}%` }} className="fair-shimmer w-full rounded-t-lg" />
            <div className="fair-shimmer h-2 w-7 rounded-full" />
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Tabular data skeleton used across Data Explorer, TS Query output, and Report tables.
 */
export function TableSkeleton({ rows = 6, cols = 5, compact = false }: { rows?: number; cols?: number; compact?: boolean }) {
  const widths = ["78%", "52%", "64%", "46%", "70%", "58%"];
  return (
    <div className="h-full overflow-hidden rounded-xl border border-[#ECEFE9] bg-white">
      <div className="flex gap-3 border-b border-[#E4E8E0] bg-[#F6F7F5] px-3 py-2.5">
        {Array.from({ length: cols }).map((_, c) => (
          <div key={c} className="fair-shimmer h-3 flex-1 rounded-full" />
        ))}
      </div>
      <div className="divide-y divide-[#F1F3EE]">
        {Array.from({ length: rows }).map((_, r) => (
          <div key={r} className={`flex gap-3 px-3 ${compact ? "py-2" : "py-2.5"}`}>
            {Array.from({ length: cols }).map((_, c) => (
              <div key={c} className="flex-1">
                <div
                  style={{ width: widths[(r + c) % widths.length] }}
                  className="fair-shimmer h-3 rounded-full"
                />
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Column profile card strip skeleton for Data Explorer.
 */
export function ProfileStripSkeleton({ count = 5 }: { count?: number }) {
  return (
    <div className="no-scrollbar flex gap-2.5 overflow-x-auto border-b border-[#E4E8E0] bg-[#FAFBF9] px-4 py-2.5 sm:px-5">
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} className="min-w-[152px] shrink-0 rounded-xl border border-[#E4E8E0] bg-white px-3 py-2 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="fair-shimmer h-3 w-20 rounded-full" />
            <div className="fair-shimmer h-4 w-12 rounded" />
          </div>
          <div className="flex items-center justify-between">
            <div className="fair-shimmer h-2.5 w-12 rounded-full" />
            <div className="fair-shimmer h-2.5 w-10 rounded-full" />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * Ask Data inline thinking skeleton mirroring the answer + ECharts preview card.
 */
export function AskDataSkeleton() {
  return (
    <div className="fair-reveal mt-3 rounded-2xl border border-[#DCE5D5] bg-[#FAFBF9] p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex-1 space-y-2">
          <div className="flex items-center gap-2">
            <div className="fair-shimmer h-4 w-28 rounded-full" />
            <div className="fair-shimmer h-3 w-14 rounded-full" />
          </div>
          <div className="fair-shimmer h-3.5 w-3/4 rounded-full" />
        </div>
        <div className="fair-shimmer h-8 w-28 rounded-full" />
      </div>
      <div className="mt-3 h-52 rounded-xl border border-[#E4E8E0] bg-white p-3">
        <VisualSkeleton type="line" />
      </div>
    </div>
  );
}

/**
 * Initial full-workspace boot skeleton — prevents any "No report selected" flash
 * while DuckDB metadata & reports hydrate on first load.
 */
export function WorkspaceBootSkeleton() {
  const tints = ["bg-[#E5F7D4] border-[#D0EEB5]", "bg-[#E0F0FF] border-[#C4E1FC]", "bg-[#FEF3BA] border-[#F3E28C]", "bg-[#FCE8F3] border-[#F5CBE2]"];
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b border-[#E4E8E0] bg-white px-4 py-2.5 sm:px-5">
        <div className="flex items-center gap-2">
          <div className="fair-shimmer h-8 w-52 rounded-full" />
          <div className="fair-shimmer hidden h-8 w-28 rounded-full md:block" />
        </div>
        <div className="fair-shimmer h-8 w-24 rounded-full" />
      </div>

      <div className="border-b border-[#E4E8E0] bg-white px-4 py-2.5 sm:px-5">
        <div className="fair-shimmer h-9 w-full rounded-full" />
      </div>

      <div className="flex-1 overflow-hidden p-3.5 sm:p-5">
        <div className="fair-report-grid">
          {tints.map((tint, idx) => (
            <div
              key={idx}
              data-kpi="true"
              style={{ "--col-span": 3, "--row-span": 2 } as React.CSSProperties}
              className="fair-grid-item"
            >
              <div className={`flex h-full flex-col justify-between rounded-2xl border p-3.5 sm:p-4 ${tint}`}>
                <div className="flex items-center gap-2.5">
                  <div className="h-8 w-8 sm:h-9 sm:w-9 rounded-full bg-white/80" />
                  <div className="space-y-1.5 flex-1">
                    <div className="fair-shimmer-tinted h-3 w-20 rounded-full" />
                    <div className="fair-shimmer-tinted hidden h-2.5 w-28 rounded-full sm:block" />
                  </div>
                </div>
                <div className="mt-2.5 flex items-end justify-between">
                  <div className="fair-shimmer-tinted h-7 w-24 rounded-lg" />
                  <div className="fair-shimmer-tinted h-5 w-16 rounded-full" />
                </div>
              </div>
            </div>
          ))}

          <div
            data-kpi="false"
            style={{ "--col-span": 8, "--row-span": 4 } as React.CSSProperties}
            className="fair-grid-item"
          >
            <div className="flex h-full flex-col rounded-2xl border border-[#E4E8E0] bg-white p-4">
              <div className="mb-3 space-y-1.5">
                <div className="fair-shimmer h-4 w-44 rounded-full" />
                <div className="fair-shimmer h-3 w-60 rounded-full" />
              </div>
              <div className="min-h-0 flex-1">
                <VisualSkeleton type="line" />
              </div>
            </div>
          </div>

          <div
            data-kpi="false"
            style={{ "--col-span": 4, "--row-span": 4 } as React.CSSProperties}
            className="fair-grid-item"
          >
            <div className="flex h-full flex-col rounded-2xl border border-[#E4E8E0] bg-white p-4">
              <div className="mb-3 space-y-1.5">
                <div className="fair-shimmer h-4 w-36 rounded-full" />
                <div className="fair-shimmer h-3 w-28 rounded-full" />
              </div>
              <div className="min-h-0 flex-1">
                <VisualSkeleton type="donut" />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
