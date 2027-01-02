import { useId } from "react";
import {
  Activity,
  AreaChart,
  BarChart2,
  BarChart3,
  CircleDot,
  Filter,
  Gauge,
  Grid,
  Hash,
  Layers,
  LayoutGrid,
  PieChart,
  Plus,
  ScatterChart,
  Table as TableIcon,
  Trash2,
  X,
} from "lucide-react";
import type {
  AggregationType,
  DatasetTable,
  KpiTint,
  Measure,
  NumberFormat,
  VisualConfig,
  VisualPalette,
  VisualType,
} from "@shared/types";
import {
  applyDatasetChange,
  applyVisualTypeChange,
  isScalarVisualType,
  supportsLegendField,
} from "./visualInspectorState";

interface VisualInspectorProps {
  visual: VisualConfig;
  datasets: DatasetTable[];
  measures: Measure[];
  onChange: (updated: VisualConfig) => void;
  onClose: () => void;
}

const VISUAL_TYPES: { type: VisualType; label: string; icon: typeof BarChart3 }[] = [
  { type: "kpi", label: "KPI Card", icon: Hash },
  { type: "line", label: "Line", icon: Activity },
  { type: "area", label: "Area", icon: AreaChart },
  { type: "column", label: "Column", icon: BarChart3 },
  { type: "bar", label: "Bar", icon: BarChart2 },
  { type: "stacked_bar", label: "Stacked", icon: Layers },
  { type: "combo", label: "Combo", icon: BarChart3 },
  { type: "donut", label: "Donut", icon: CircleDot },
  { type: "pie", label: "Pie", icon: PieChart },
  { type: "treemap", label: "Treemap", icon: LayoutGrid },
  { type: "funnel", label: "Funnel", icon: Filter },
  { type: "scatter", label: "Scatter", icon: ScatterChart },
  { type: "heatmap", label: "Heatmap", icon: Grid },
  { type: "gauge", label: "Gauge", icon: Gauge },
  { type: "table", label: "Table", icon: TableIcon },
];

const AGG_OPTIONS: { value: AggregationType; label: string }[] = [
  { value: "sum", label: "Sum" },
  { value: "avg", label: "Average" },
  { value: "count", label: "Count" },
  { value: "count_distinct", label: "Distinct Count" },
  { value: "min", label: "Min" },
  { value: "max", label: "Max" },
  { value: "measure", label: "TS Measure" },
];

const FORMAT_OPTIONS: { value: NumberFormat; label: string }[] = [
  { value: "currency", label: "Currency ($)" },
  { value: "number", label: "Number" },
  { value: "integer", label: "Integer" },
  { value: "percent", label: "Percent (%)" },
  { value: "compact", label: "Compact (1.2k)" },
];

export function VisualInspector({ visual, datasets, measures, onChange, onClose }: VisualInspectorProps) {
  const uid = useId();
  const dataset = datasets.find((d) => d.name === visual.tableName);
  const columns = dataset?.columns ?? [];
  const tableMeasures = measures.filter((m) => m.tableName === visual.tableName);

  const patch = (partial: Partial<VisualConfig>) => onChange({ ...visual, ...partial });

  return (
    <aside
      aria-label="Visual Inspector"
      className="flex h-full w-full shrink-0 flex-col border-l border-[#E4E8E0] bg-white md:w-80"
    >
      <div className="flex items-center justify-between border-b border-[#E4E8E0] px-4 py-3">
        <div>
          <h2 className="text-[14px] font-semibold text-[#111813]">Visual Inspector</h2>
          <p className="text-[11px] text-[#5E6961]">Bind DuckDB fields & formatting</p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close Visual Inspector"
          className="pressable tap-target flex h-8 w-8 items-center justify-center rounded-full bg-[#F1F3EE] text-[#515D54] hover:bg-[#E4E8E0] hover:text-[#111813]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 space-y-5 overflow-y-auto p-4 text-[12px]">
        {/* Visual Type Gallery */}
        <div>
          <span className="mb-2 block text-[11px] font-semibold text-[#515D54]">Visualization Type</span>
          <div className="grid grid-cols-5 gap-1.5" role="group" aria-label="Visualization Type">
            {VISUAL_TYPES.map((vt) => {
              const Icon = vt.icon;
              const active = visual.type === vt.type;
              return (
                <button
                  key={vt.type}
                  type="button"
                  title={vt.label}
                  aria-label={vt.label}
                  aria-pressed={active}
                  onClick={() => onChange(applyVisualTypeChange(visual, vt.type))}
                  className={`pressable flex flex-col items-center justify-center gap-1 rounded-xl border px-1 py-2 text-[10px] font-medium ${
                    active
                      ? "border-[#111813] bg-[#111813] text-white"
                      : "border-[#E4E8E0] bg-[#F8F9F7] text-[#515D54] hover:border-[#CFD6CA] hover:text-[#111813]"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                  <span className="truncate">{vt.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Title & Subtitle */}
        <div className="space-y-2.5">
          <div>
            <label htmlFor={`${uid}-title`} className="mb-1 block text-[11px] font-semibold text-[#515D54]">
              Title
            </label>
            <input
              id={`${uid}-title`}
              value={visual.title}
              onChange={(e) => patch({ title: e.target.value })}
              className="w-full rounded-lg border border-[#E4E8E0] bg-[#F8F9F7] px-3 py-1.5 text-[13px] text-[#111813] focus:border-[#163300] focus:bg-white focus:outline-none"
            />
          </div>
          <div>
            <label htmlFor={`${uid}-subtitle`} className="mb-1 block text-[11px] font-semibold text-[#515D54]">
              Subtitle
            </label>
            <input
              id={`${uid}-subtitle`}
              value={visual.subtitle ?? ""}
              onChange={(e) => patch({ subtitle: e.target.value })}
              placeholder="Optional description"
              className="w-full rounded-lg border border-[#E4E8E0] bg-[#F8F9F7] px-3 py-1.5 text-[12px] text-[#111813] focus:border-[#163300] focus:bg-white focus:outline-none"
            />
          </div>
        </div>

        {/* Dataset */}
        <div>
          <label htmlFor={`${uid}-dataset`} className="mb-1 block text-[11px] font-semibold text-[#515D54]">
            DuckDB Table / Query Output
          </label>
          <select
            id={`${uid}-dataset`}
            value={visual.tableName}
            onChange={(e) => onChange(applyDatasetChange(visual, e.target.value, datasets))}
            className="w-full rounded-lg border border-[#E4E8E0] bg-[#F8F9F7] px-3 py-1.5 text-[12px] font-medium text-[#111813]"
          >
            {datasets.map((d) => (
              <option key={d.name} value={d.name}>
                {d.displayName} ({d.name})
              </option>
            ))}
          </select>
        </div>

        {/* X Axis / Category */}
        {!isScalarVisualType(visual.type) && (
          <div>
            <label htmlFor={`${uid}-xfield`} className="mb-1 block text-[11px] font-semibold text-[#515D54]">
              {visual.type === "table" ? "Default Sort Column" : "X-Axis / Category"}
            </label>
            <select
              id={`${uid}-xfield`}
              value={visual.xField ?? ""}
              onChange={(e) => patch({ xField: e.target.value || undefined })}
              className="w-full rounded-lg border border-[#E4E8E0] bg-[#F8F9F7] px-3 py-1.5 text-[12px] text-[#111813]"
            >
              <option value="">None</option>
              {columns.map((c) => (
                <option key={c.name} value={c.name}>
                  {c.name} ({c.type})
                </option>
              ))}
            </select>
          </div>
        )}

        {/* Y Axis / Values */}
        {visual.type !== "table" && (
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-[11px] font-semibold text-[#515D54]">Values / Metrics</span>
              {!isScalarVisualType(visual.type) && (
                <button
                  type="button"
                  onClick={() => {
                    const fallbackCol = columns[0]?.name ?? "revenue";
                    patch({
                      yFields: [
                        ...visual.yFields,
                        { field: fallbackCol, agg: "sum", format: visual.numberFormat ?? "number" },
                      ],
                    });
                  }}
                  className="pressable inline-flex items-center gap-1 rounded-full bg-[#E5F7D4] px-2 py-0.5 text-[11px] font-semibold text-[#163300] hover:bg-[#9FE870]"
                >
                  <Plus className="h-3 w-3" /> Add Series
                </button>
              )}
            </div>

            <div className="space-y-2">
              {visual.yFields.map((yf, idx) => (
                <div key={idx} className="space-y-2 rounded-xl border border-[#E4E8E0] bg-[#F8F9F7] p-2.5">
                  <div className="flex items-center gap-1.5">
                    <select
                      aria-label={`Series ${idx + 1} aggregation`}
                      value={yf.agg}
                      onChange={(e) => {
                        const agg = e.target.value as AggregationType;
                        const next = [...visual.yFields];
                        next[idx] = {
                          ...yf,
                          agg,
                          field: agg === "measure" ? (tableMeasures[0]?.id ?? yf.field) : yf.field,
                        };
                        patch({ yFields: next });
                      }}
                      className="w-28 rounded-lg border border-[#E4E8E0] bg-white px-2 py-1 text-[11px] font-medium text-[#111813]"
                    >
                      {AGG_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>

                    <select
                      aria-label={`Series ${idx + 1} field`}
                      value={yf.field}
                      onChange={(e) => {
                        const next = [...visual.yFields];
                        next[idx] = { ...yf, field: e.target.value };
                        patch({ yFields: next });
                      }}
                      className="min-w-0 flex-1 rounded-lg border border-[#E4E8E0] bg-white px-2 py-1 text-[11px] text-[#111813]"
                    >
                      {yf.agg === "measure"
                        ? (tableMeasures.length ? tableMeasures : measures).map((m) => (
                            <option key={m.id} value={m.id}>
                              fx {m.name}
                            </option>
                          ))
                        : columns.map((c) => (
                            <option key={c.name} value={c.name}>
                              {c.name}
                            </option>
                          ))}
                    </select>

                    {visual.yFields.length > 1 && (
                      <button
                        type="button"
                        aria-label={`Remove series ${idx + 1}`}
                        onClick={() => patch({ yFields: visual.yFields.filter((_, i) => i !== idx) })}
                        className="pressable text-[#5E6961] hover:text-[#B42318]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>

                  <input
                    aria-label={`Series ${idx + 1} custom label`}
                    value={yf.label ?? ""}
                    onChange={(e) => {
                      const next = [...visual.yFields];
                      next[idx] = { ...yf, label: e.target.value || undefined };
                      patch({ yFields: next });
                    }}
                    placeholder="Custom series label"
                    className="w-full rounded-lg border border-[#E4E8E0] bg-white px-2 py-1 text-[11px] text-[#111813]"
                  />
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Legend / Split By */}
        {supportsLegendField(visual.type) && (
          <div>
            <label htmlFor={`${uid}-legend`} className="mb-1 block text-[11px] font-semibold text-[#515D54]">
              {visual.type === "heatmap" ? "Y-Axis Dimension" : "Legend / Split By"}
            </label>
            <select
              id={`${uid}-legend`}
              value={visual.legendField ?? ""}
              onChange={(e) => patch({ legendField: e.target.value || undefined })}
              className="w-full rounded-lg border border-[#E4E8E0] bg-[#F8F9F7] px-3 py-1.5 text-[12px] text-[#111813]"
            >
              <option value="">None</option>
              {columns.map((c) => (
                <option key={c.name} value={c.name}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
        )}

        {/* Formatting & Style */}
        <div className="space-y-3 border-t border-[#ECEFE9] pt-4">
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label htmlFor={`${uid}-format`} className="mb-1 block text-[11px] font-semibold text-[#515D54]">
                Number Format
              </label>
              <select
                id={`${uid}-format`}
                value={visual.numberFormat ?? "number"}
                onChange={(e) => patch({ numberFormat: e.target.value as NumberFormat })}
                className="w-full rounded-lg border border-[#E4E8E0] bg-[#F8F9F7] px-2.5 py-1.5 text-[12px]"
              >
                {FORMAT_OPTIONS.map((f) => (
                  <option key={f.value} value={f.value}>
                    {f.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor={`${uid}-sort`} className="mb-1 block text-[11px] font-semibold text-[#515D54]">
                Sort Order
              </label>
              <select
                id={`${uid}-sort`}
                value={visual.sortBy ?? "y_desc"}
                onChange={(e) => patch({ sortBy: e.target.value as VisualConfig["sortBy"] })}
                className="w-full rounded-lg border border-[#E4E8E0] bg-[#F8F9F7] px-2.5 py-1.5 text-[12px]"
              >
                <option value="y_desc">Value High → Low</option>
                <option value="y_asc">Value Low → High</option>
                <option value="x_asc">Category A → Z</option>
                <option value="x_desc">Category Z → A</option>
              </select>
            </div>
          </div>

          {visual.type === "kpi" ? (
            <>
              <div>
                <span className="mb-1.5 block text-[11px] font-semibold text-[#515D54]">Card Surface Tint</span>
                <div className="flex items-center gap-2" role="group" aria-label="Card Surface Tint">
                  {(["none", "mint", "sky", "butter", "blush"] as KpiTint[]).map((t) => (
                    <button
                      key={t}
                      type="button"
                      aria-pressed={(visual.kpiTint ?? "none") === t}
                      onClick={() => patch({ kpiTint: t })}
                      className={`pressable h-7 flex-1 rounded-full border text-[10px] font-semibold capitalize ${
                        t === "none"
                          ? "bg-white text-[#111813]"
                          : t === "mint"
                            ? "bg-[#E5F7D4] text-[#163300]"
                            : t === "sky"
                              ? "bg-[#E0F0FF] text-[#0B3359]"
                              : t === "butter"
                                ? "bg-[#FEF3BA] text-[#3C2F00]"
                                : "bg-[#FCE8F3] text-[#4F1436]"
                      } ${(visual.kpiTint ?? "none") === t ? "border-[#111813] ring-1 ring-[#111813]" : "border-[#E4E8E0]"}`}
                    >
                      {t}
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <label htmlFor={`${uid}-badge`} className="mb-1 block text-[11px] font-semibold text-[#515D54]">
                  Badge Note
                </label>
                <input
                  id={`${uid}-badge`}
                  value={visual.kpiDeltaLabel ?? ""}
                  onChange={(e) => patch({ kpiDeltaLabel: e.target.value })}
                  placeholder="e.g. +14.2% YoY"
                  className="w-full rounded-lg border border-[#E4E8E0] bg-[#F8F9F7] px-3 py-1.5 text-[12px]"
                />
              </div>
            </>
          ) : (
            <div>
              <span className="mb-1.5 block text-[11px] font-semibold text-[#515D54]">Color Palette</span>
              <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="Color Palette">
                {(["forest", "pastel", "ocean", "warm"] as VisualPalette[]).map((p) => (
                  <button
                    key={p}
                    type="button"
                    aria-pressed={(visual.palette ?? "forest") === p}
                    onClick={() => patch({ palette: p })}
                    className={`pressable rounded-full border px-3 py-1.5 text-[11px] font-semibold capitalize ${
                      (visual.palette ?? "forest") === p
                        ? "border-[#111813] bg-[#111813] text-white"
                        : "border-[#E4E8E0] bg-[#F8F9F7] text-[#515D54]"
                    }`}
                  >
                    {p}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Grid Width & Height */}
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label htmlFor={`${uid}-width`} className="mb-1 block text-[11px] font-semibold text-[#515D54]">
                Width (1–12 cols)
              </label>
              <input
                id={`${uid}-width`}
                type="number"
                min={2}
                max={12}
                value={visual.w}
                onChange={(e) => patch({ w: Math.min(12, Math.max(2, Number(e.target.value) || 4)) })}
                className="w-full rounded-lg border border-[#E4E8E0] bg-[#F8F9F7] px-2.5 py-1.5 text-[12px] tabular-nums"
              />
            </div>
            <div>
              <label htmlFor={`${uid}-height`} className="mb-1 block text-[11px] font-semibold text-[#515D54]">
                Height (rows)
              </label>
              <input
                id={`${uid}-height`}
                type="number"
                min={2}
                max={8}
                value={visual.h}
                onChange={(e) => patch({ h: Math.min(8, Math.max(2, Number(e.target.value) || 4)) })}
                className="w-full rounded-lg border border-[#E4E8E0] bg-[#F8F9F7] px-2.5 py-1.5 text-[12px] tabular-nums"
              />
            </div>
          </div>
        </div>
      </div>
    </aside>
  );
}
