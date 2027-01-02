import { useEffect, useState } from "react";
import { Shield, X } from "lucide-react";
import type { ActiveFilter, EmbedLink, Measure, Report } from "@shared/types";
import { api } from "@web/lib/api";
import { VisualCard } from "./VisualCard";

export function EmbedReportView({ token }: { token: string }) {
  const [embed, setEmbed] = useState<EmbedLink | null>(null);
  const [role, setRole] = useState<{ id: string; name: string; permission: string } | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [measures, setMeasures] = useState<Measure[]>([]);
  const [activePageId, setActivePageId] = useState("");
  const [filters, setFilters] = useState<ActiveFilter[]>([]);
  const [slicerOptions, setSlicerOptions] = useState<Record<string, (string | number)[]>>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .resolveEmbed(token)
      .then((res) => {
        setEmbed(res.embed);
        setRole(res.role);
        setReport(res.report);
        setMeasures(res.measures);
        setActivePageId(res.report.pages[0]?.id ?? "");
      })
      .catch((err) => setError(err instanceof Error ? err.message : "Invalid embed link"));
  }, [token]);

  const activePage = report?.pages.find((p) => p.id === activePageId) ?? report?.pages[0];

  useEffect(() => {
    if (!activePage || !embed?.allowFilters) return;
    Promise.all(
      activePage.slicers.map(async (s) => {
        try {
          const { values } = await api.getEmbedSlicerValues(s.id, token);
          return [s.id, values] as const;
        } catch {
          return [s.id, []] as const;
        }
      })
    ).then((entries) => setSlicerOptions(Object.fromEntries(entries)));
  }, [activePage, token, embed?.allowFilters]);

  if (error) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#F6F7F5] p-6">
        <div className="max-w-md rounded-2xl border border-[#E4E8E0] bg-white p-6 text-center">
          <h1 className="text-[16px] font-bold text-[#111813]">Embed Unavailable</h1>
          <p className="mt-1 text-[13px] text-[#515D54]">{error}</p>
        </div>
      </div>
    );
  }

  if (!report || !activePage) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#F6F7F5] text-sm text-[#515D54]">
        Loading embedded report...
      </div>
    );
  }

  const toggleFilter = (tableName: string, column: string, val: string | number, sourceVisualId?: string) => {
    if (!embed?.allowFilters) return;
    setFilters((prev) => {
      const idx = prev.findIndex((f) => f.tableName === tableName && f.column === column && f.sourceVisualId === sourceVisualId);
      if (idx === -1) return [...prev, { tableName, column, values: [val], sourceVisualId }];
      const cur = prev[idx];
      const exists = cur.values.some((v) => String(v) === String(val));
      const nextVals = exists ? cur.values.filter((v) => String(v) !== String(val)) : [...cur.values, val];
      if (!nextVals.length) return prev.filter((_, i) => i !== idx);
      const copy = [...prev];
      copy[idx] = { ...cur, values: nextVals };
      return copy;
    });
  };

  return (
    <div className="flex min-h-screen flex-col bg-[#F6F7F5] text-[#111813]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E4E8E0] bg-white px-4 py-3 sm:px-5">
        <div className="flex items-center gap-2.5">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#163300]">
            <svg viewBox="0 0 24 24" className="h-4 w-4" aria-hidden="true">
              <rect x="3" y="13" width="4" height="8" rx="2" fill="#9FE870" />
              <rect x="10" y="8" width="4" height="13" rx="2" fill="#C9F84A" />
              <rect x="17" y="3" width="4" height="18" rx="2" fill="#FFFFFF" />
            </svg>
          </div>
          <h1 className="text-[15px] font-bold text-[#111813]">{report.name}</h1>
          {role && (
            <span className="inline-flex items-center gap-1 rounded-full bg-[#E0F0FF] px-2.5 py-0.5 text-[11px] font-semibold text-[#0B3359]">
              <Shield className="h-3 w-3" /> {role.name}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {report.pages.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => { setActivePageId(p.id); setFilters([]); }}
              className={`pressable tap-pill rounded-full px-3 py-1 text-[12px] font-semibold ${
                p.id === activePage.id ? "bg-[#111813] text-white" : "bg-[#F1F3EE] text-[#515D54]"
              }`}
            >
              {p.name}
            </button>
          ))}
        </div>
      </div>

      {embed?.allowFilters && (activePage.slicers.length > 0 || filters.length > 0) && (
        <div className="no-scrollbar flex items-center gap-3 overflow-x-auto border-b border-[#E4E8E0] bg-[#FAFBF9] px-4 py-2 sm:px-5">
          {activePage.slicers.map((s) => {
            const vals = slicerOptions[s.id] ?? [];
            const activeF = filters.find((f) => f.tableName === s.tableName && f.column === s.column && !f.sourceVisualId);
            return (
              <div key={s.id} className="flex shrink-0 items-center gap-1.5">
                <span className="text-[11px] font-semibold text-[#515D54]">{s.label}</span>
                {vals.slice(0, 6).map((v) => {
                  const active = activeF?.values.some((item) => String(item) === String(v));
                  return (
                    <button
                      key={String(v)}
                      type="button"
                      onClick={() => toggleFilter(s.tableName, s.column, v)}
                      className={`pressable tap-pill shrink-0 rounded-full px-3 py-1 text-[12px] font-medium ${
                        active ? "bg-[#111813] text-white" : "border border-[#E4E8E0] bg-white text-[#515D54]"
                      }`}
                    >
                      {String(v)}
                    </button>
                  );
                })}
              </div>
            );
          })}
          {filters.length > 0 && (
            <button
              type="button"
              onClick={() => setFilters([])}
              className="ml-auto inline-flex shrink-0 items-center gap-1 rounded-full bg-[#C9F84A] px-2.5 py-1 text-[11px] font-bold text-[#122B05]"
            >
              <X className="h-3 w-3" /> Clear
            </button>
          )}
        </div>
      )}

      <div className="flex-1 p-4 sm:p-5">
        <div className="fair-report-grid">
          {activePage.visuals.map((vis) => (
            <div
              key={vis.id}
              data-kpi={vis.type === "kpi" ? "true" : "false"}
              style={
                {
                  "--col-span": Math.min(12, Math.max(2, vis.w)),
                  "--row-span": Math.min(8, Math.max(2, vis.h)),
                } as React.CSSProperties
              }
              className="fair-grid-item min-w-0"
            >
              <VisualCard
                visual={vis}
                filters={filters}
                measures={measures}
                embedToken={token}
                editMode={false}
                selected={false}
                refreshNonce={0}
                onSelect={() => {}}
                onCrossFilter={(t, c, v, src) => toggleFilter(t, c, v, src)}
                onExpand={() => {}}
                onDelete={() => {}}
                onResize={() => {}}
              />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
