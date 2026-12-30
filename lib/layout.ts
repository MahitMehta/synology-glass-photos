import type { Day } from "./types.ts";

export const GAP = 2;
export const HEADER = 60;

export interface Month {
  key: string;
  y: number;
  m: number;
  /** Global index of the month's first item, and how many it has. */
  start: number;
  count: number;
  /** Changes whenever any day in the month gains or loses items. */
  sig: string;
}

export interface Section extends Month {
  top: number;
  height: number;
}

export interface Layout {
  sections: Section[];
  cols: number;
  tile: number;
  width: number;
  height: number;
  total: number;
}

export function toMonths(days: Day[]): Month[] {
  const out: Month[] = [];
  let start = 0;
  for (const d of days) {
    if (!d.n) continue;
    const key = `${d.y}-${String(d.m).padStart(2, "0")}`;
    let cur = out[out.length - 1];
    if (!cur || cur.key !== key) {
      cur = { key, y: d.y, m: d.m, start, count: 0, sig: "" };
      out.push(cur);
    }
    cur.count += d.n;
    cur.sig += `${d.d}:${d.n},`;
    start += d.n;
  }
  return out;
}

/**
 * Exact geometry for the entire library from day counts alone. Tiles are square, so no
 * photo metadata is needed and nothing ever shifts as data arrives.
 */
export function buildLayout(months: Month[], width: number, target: number, topPad = 0, bottomPad = 0): Layout {
  const cols = Math.max(1, Math.round((width + GAP) / (target + GAP)));
  const tile = (width - GAP * (cols - 1)) / cols;
  let top = topPad;
  let total = 0;
  const sections = months.map((m) => {
    const height = HEADER + Math.ceil(m.count / cols) * (tile + GAP);
    const s = { ...m, top, height };
    top += height;
    total += m.count;
    return s;
  });
  return { sections, cols, tile, width, height: top + bottomPad, total };
}

/** Last section whose `field` is <= v. */
function search(sections: Section[], field: "top" | "start", v: number) {
  let lo = 0;
  let hi = sections.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (sections[mid][field] <= v) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export const sectionAt = (l: Layout, y: number) => search(l.sections, "top", y);
export const sectionOf = (l: Layout, index: number) => search(l.sections, "start", index);

export function rectOf(l: Layout, index: number) {
  const s = l.sections[sectionOf(l, index)];
  const n = index - s.start;
  const step = l.tile + GAP;
  return { x: (n % l.cols) * step, y: s.top + HEADER + Math.floor(n / l.cols) * step, size: l.tile };
}

/** Half-open index ranges [from, to) for tiles intersecting y0..y1, one per section. */
export function rangesIn(l: Layout, y0: number, y1: number): [number, number][] {
  const out: [number, number][] = [];
  if (!l.sections.length) return out;
  const step = l.tile + GAP;
  for (let i = sectionAt(l, y0); i < l.sections.length && l.sections[i].top < y1; i++) {
    const s = l.sections[i];
    const top = s.top + HEADER;
    const r0 = Math.max(0, Math.floor((y0 - top) / step));
    const r1 = Math.ceil((y1 - top) / step);
    const from = s.start + Math.min(s.count, r0 * l.cols);
    const to = s.start + Math.min(s.count, Math.max(0, r1 * l.cols));
    if (to > from) out.push([from, to]);
  }
  return out;
}

export function hitTest(l: Layout, x: number, y: number): number {
  if (!l.sections.length || x < 0 || x >= l.width) return -1;
  const s = l.sections[sectionAt(l, y)];
  const step = l.tile + GAP;
  const row = Math.floor((y - s.top - HEADER) / step);
  const col = Math.min(l.cols - 1, Math.floor(x / step));
  const n = row * l.cols + col;
  return row >= 0 && n < s.count ? s.start + n : -1;
}
