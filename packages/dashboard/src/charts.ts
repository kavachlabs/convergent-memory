/**
 * Hand-rolled SVG charts returning strings. Colours come from CSS classes (series tokens from @cm/ui-tokens),
 * series are labelled directly, and each chart has role="img" plus a text summary.
 *
 * The line chart takes an optional cursor (point index): it then draws a crosshair and point markers. The cursor
 * state lives in main.ts; the pure helpers at the bottom (stepCursor, pointReadout, chartKeydown, indexAtX) decide
 * how keys and the pointer move it and what the aria-live region announces, so they are unit-tested without a DOM.
 */
import { escapeHtml, formatCount } from "./format";

export interface BarItem {
  label: string;
  value: number;
  /** Optional preformatted value text (default: formatCount). */
  text?: string;
}

/** Horizontal bar chart with the value printed at the end of each bar. */
export function barChart(items: BarItem[], opts: { title: string; width?: number; cls?: string } = { title: "" }): string {
  const width = opts.width ?? 640;
  const rowH = 28;
  const labelW = 170;
  const valueW = 70;
  const height = Math.max(items.length, 1) * rowH + 8;
  const max = Math.max(1, ...items.map((i) => i.value));
  const plot = width - labelW - valueW;
  const summary = `${opts.title}: ${items.map((i) => `${i.label} ${i.text ?? formatCount(i.value)}`).join(", ") || "no data"}`;
  const rows = items
    .map((it, i) => {
      const y = 4 + i * rowH;
      const w = Math.max(it.value > 0 ? 2 : 0, (it.value / max) * plot);
      return (
        `<text class="lbl" x="${labelW - 8}" y="${y + 17}" text-anchor="end">${escapeHtml(it.label)}</text>` +
        `<rect class="bar ${escapeHtml(opts.cls ?? "s0")}" x="${labelW}" y="${y + 3}" width="${w.toFixed(1)}" height="${rowH - 10}" rx="3"><title>${escapeHtml(it.label)}: ${escapeHtml(it.text ?? String(it.value))}</title></rect>` +
        `<text class="val" x="${(labelW + w + 6).toFixed(1)}" y="${y + 17}">${escapeHtml(it.text ?? formatCount(it.value))}</text>`
      );
    })
    .join("");
  const empty = items.length === 0 ? `<text class="lbl" x="${labelW}" y="22">No data</text>` : "";
  return `<svg class="chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(summary)}" preserveAspectRatio="xMinYMin meet">${rows}${empty}</svg>`;
}

export interface LineSeries {
  name: string;
  /** s0, s1, s2, s3: series colour classes. */
  cls: string;
  values: number[];
}

export interface LineOpts {
  title: string;
  width?: number;
  height?: number;
  /** Index of the highlighted point (crosshair plus markers), or null/undefined for none. */
  cursor?: number | null;
}

export const LINE_MARGIN = { l: 40, r: 110, t: 12, b: 24 } as const;

/** Multi-series line chart with direct end-of-line labels (no legend), a zero baseline and a max gridline. */
export function lineChart(times: string[], series: LineSeries[], opts: LineOpts): string {
  const width = opts.width ?? 640;
  const height = opts.height ?? 220;
  const m = LINE_MARGIN;
  const n = Math.max(times.length, 1);
  const max = Math.max(1, ...series.flatMap((s) => s.values));
  const x = (i: number): number => m.l + (n === 1 ? 0 : (i / (n - 1)) * (width - m.l - m.r));
  const y = (v: number): number => height - m.b - (v / max) * (height - m.t - m.b);
  const summary = `${opts.title}: ${series.map((s) => `${s.name} latest ${formatCount(s.values[s.values.length - 1] ?? 0)}`).join(", ")}`;
  // Direct labels: nudge so they never overlap.
  const labels = series
    .map((s) => ({ s, y: y(s.values[s.values.length - 1] ?? 0) }))
    .sort((a, b) => a.y - b.y);
  for (let i = 1; i < labels.length; i++) {
    const prev = labels[i - 1]!;
    const cur = labels[i]!;
    if (cur.y - prev.y < 14) cur.y = prev.y + 14;
  }
  const lines = series
    .map((s) => {
      const pts = s.values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
      return `<polyline class="line ${escapeHtml(s.cls)}" points="${pts}" fill="none"/>`;
    })
    .join("");
  const lbl = labels
    .map(({ s, y: ly }) => `<text class="dl ${escapeHtml(s.cls)}" x="${width - m.r + 8}" y="${(ly + 4).toFixed(1)}">${escapeHtml(s.name)} ${formatCount(s.values[s.values.length - 1] ?? 0)}</text>`)
    .join("");
  const axis =
    `<line class="grid" x1="${m.l}" x2="${width - m.r}" y1="${y(max)}" y2="${y(max)}"/>` +
    `<line class="axis" x1="${m.l}" x2="${width - m.r}" y1="${y(0)}" y2="${y(0)}"/>` +
    `<text class="tick" x="${m.l - 6}" y="${y(max) + 4}" text-anchor="end">${formatCount(max)}</text>` +
    `<text class="tick" x="${m.l - 6}" y="${y(0) + 4}" text-anchor="end">0</text>` +
    (times.length > 0
      ? `<text class="tick" x="${m.l}" y="${height - 6}">${escapeHtml(times[0]!)}</text><text class="tick" x="${width - m.r}" y="${height - 6}" text-anchor="end">${escapeHtml(times[times.length - 1]!)}</text>`
      : "");
  let cursor = "";
  const c = opts.cursor;
  if (c !== null && c !== undefined && c >= 0 && c < times.length) {
    const cx = x(c).toFixed(1);
    cursor =
      `<g class="xhair" aria-hidden="true"><line x1="${cx}" x2="${cx}" y1="${m.t}" y2="${height - m.b}"/>` +
      series.map((s) => `<circle class="pt ${escapeHtml(s.cls)}" cx="${cx}" cy="${y(s.values[c] ?? 0).toFixed(1)}" r="4"/>`).join("") +
      `</g>`;
  }
  // data-* carry the plot geometry (viewBox units) so main.ts can map a pointer x to a point index.
  return (
    `<svg class="chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(summary)}" ` +
    `data-w="${width}" data-l="${m.l}" data-r="${width - m.r}" data-n="${times.length}">${axis}${lines}${lbl}${cursor}</svg>`
  );
}

// ---------------------------------------------------------------------------------------------
// Pure interaction helpers (keyboard and pointer), tested without a DOM.
// ---------------------------------------------------------------------------------------------

/**
 * Next cursor for a key press on a focused chart with n points. ArrowLeft/Right step by one, PageUp/PageDown by ten,
 * Home/End jump, Escape clears. From no cursor, ArrowLeft/End start at the newest point and ArrowRight/Home at the
 * oldest. Returns undefined for keys the chart does not handle (let them through).
 */
export function stepCursor(cur: number | null, key: string, n: number): number | null | undefined {
  if (n <= 0) return key === "Escape" ? null : undefined;
  const last = n - 1;
  const clamp = (i: number): number => Math.min(last, Math.max(0, i));
  switch (key) {
    case "ArrowLeft": return cur === null ? last : clamp(cur - 1);
    case "ArrowRight": return cur === null ? 0 : clamp(cur + 1);
    case "PageUp": return cur === null ? last : clamp(cur - 10);
    case "PageDown": return cur === null ? 0 : clamp(cur + 10);
    case "Home": return 0;
    case "End": return last;
    case "Escape": return null;
    default: return undefined;
  }
}

/** Text for the readout and the live region: "12:00:05 (point 3 of 24): Lookups 41, Stage writes 2". */
export function pointReadout(times: readonly string[], series: readonly LineSeries[], i: number): string {
  if (i < 0 || i >= times.length) return "";
  return `${times[i]} (point ${i + 1} of ${times.length}): ${series.map((s) => `${s.name} ${formatCount(s.values[i] ?? 0)}`).join(", ")}`;
}

/** One keyboard step: the new cursor and what the aria-live region should now say. null when the key is not ours. */
export function chartKeydown(
  cur: number | null,
  key: string,
  times: readonly string[],
  series: readonly LineSeries[],
): { cursor: number | null; live: string } | null {
  const next = stepCursor(cur, key, times.length);
  if (next === undefined) return null;
  return { cursor: next, live: next === null ? "Chart cursor cleared" : pointReadout(times, series, next) };
}

/** Pointer position (in viewBox units) to the nearest point index. */
export function indexAtX(xv: number, left: number, right: number, n: number): number | null {
  if (n <= 0) return null;
  if (n === 1) return 0;
  const f = (xv - left) / Math.max(1, right - left);
  return Math.min(n - 1, Math.max(0, Math.round(f * (n - 1))));
}
