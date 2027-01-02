# Fair BI — Design System

## Visual Direction
Daylight-first modern consumer-grade clarity applied to serious analytics (inspired by Wise exchange charts, editorial coworking chips, and airy pastel nutrition KPI tiles).

## Palette
- **Ground:** `#F6F7F5` (soft daylight mist)
- **Surface (cards & panels):** `#FFFFFF` with `1px solid #E4E8E0` (single elevation language: hairline border, never border + heavy shadow)
- **Recessed surface (chart wells, inputs):** `#F1F3EE`
- **Primary Ink:** `#111813` (deep forest-charcoal)
- **Secondary Ink:** `#515D54` (WCAG AA ≥ 4.5:1 on white and mist)
- **Muted Ink:** `#5E6961` (labels, axis ticks — WCAG AA ≥ 4.5:1 on white, mist, and recessed wells)
- **Primary Active Control:** `#111813` background with `#FFFFFF` text (pill chips, active nav)
- **Signature Accent:** `#9FE870` (Wise lime) and `#C9F84A` (electric chartreuse) always paired with `#122B05` deep forest text (≥ 10:1 contrast)
- **Pastel KPI Tints:**
  - Mint: `#E5F7D4` / `#163300`
  - Butter: `#FEF3BA` / `#3C2F00`
  - Sky: `#E0F0FF` / `#0B3359`
  - Blush: `#FCE8F3` / `#4F1436`
- **ECharts Data Series (Forest & Lime default):** `#163300`, `#3B7A57`, `#87DB48`, `#2563EB`, `#D97706`, `#E11D48`, `#64748B`

## Typography
- **UI & Data:** `Plus Jakarta Sans` (self-hosted variable 400–800), `font-variant-numeric: tabular-nums` on all metrics, tables, and axes.
- **Code & Schema:** `JetBrains Mono` (self-hosted variable 400–600) strictly for the TypeScript Query Studio, expressions, and column type badges.
- **Scale:** Fixed rem Operate scale (`0.75rem`, `0.8125rem`, `0.875rem`, `1rem`, `1.25rem`, `1.75rem`). Headings use `text-wrap: balance`, tight tracking `-0.02em`.

## Radii & Rhythm
- Cards & visual containers: `16px` (`rounded-2xl`)
- Inner wells & stat tiles: `12px` (`rounded-xl`)
- Filter chips, tabs, action buttons: full pill (`9999px`)
- Inputs & selects: `10px` (`rounded-lg`)
- Icons: `lucide-react`, consistent `1.75` stroke width, zero emoji icons.
