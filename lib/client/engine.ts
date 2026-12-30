import { buildLayout, GAP, HEADER, hitTest, rangesIn, rectOf, sectionAt, type Layout } from "../layout";
import { pickSize, type Item, type ThumbSize } from "../types";
import type { Library } from "./library";
import type { Want } from "./protocol";
import { thumbKey, type Thumbs } from "./thumbs";

/** Target tile widths in CSS px, densest first. */
export const ZOOMS = [56, 96, 150, 220, 330];
const FADE = 180;
const ZOOM_MS = 260;
const TOP = 96;
const BOTTOM = 120;

const monthName = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric", timeZone: "UTC" });
export const monthLabel = (y: number, m: number) => monthName.format(Date.UTC(y, m - 1, 1));

export function formatDuration(ms: number) {
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(mm).padStart(2, "0")}:${ss}` : `${mm}:${ss}`;
}

export interface FrameStats {
  frames: number;
  slow: number;
  worst: number;
  total: number;
}

/**
 * Draws the visible part of the timeline on one viewport-sized canvas inside a native
 * scroller. Per frame it only blits ready-made bitmaps, so cost depends on what is on
 * screen and never on library size.
 */
export class Engine {
  layout: Layout = buildLayout([], 1000, 150);
  zoom: number;
  focus = -1;
  /** Hidden while the viewer animates out of it. */
  lifted = -1;
  stats: FrameStats = { frames: 0, slow: 0, worst: 0, total: 0 };
  onLayout = () => {};
  onScroll = (_y: number) => {};

  private ctx: CanvasRenderingContext2D;
  private raf = 0;
  /** Something other than an animation needs this frame, so what to load may differ. */
  private changed = true;
  private w = 0;
  private h = 0;
  private dpr = 1;
  private lastY = 0;
  private lastT = 0;
  private speed = 0;
  private dir = 1;
  private settle: ReturnType<typeof setTimeout> | undefined;
  private morph: { img: HTMLCanvasElement; t0: number; ratio: number; x: number; y: number } | null = null;
  private ro: ResizeObserver;
  private dark = matchMedia("(prefers-color-scheme: dark)");
  private calm = matchMedia("(prefers-reduced-motion: reduce)");

  constructor(
    private scroller: HTMLElement,
    private canvas: HTMLCanvasElement,
    private spacer: HTMLElement,
    private lib: Library,
    private thumbs: Thumbs,
    zoom: number,
  ) {
    this.zoom = zoom;
    this.ctx = canvas.getContext("2d", { alpha: false })!;
    thumbs.onChange = this.dirty;
    lib.onItems = this.dirty;
    this.ro = new ResizeObserver(() => this.relayout());
    this.ro.observe(scroller);
    scroller.addEventListener("scroll", this.scrolled, { passive: true });
    this.dark.addEventListener("change", this.dirty);
    this.relayout();
  }

  dispose() {
    cancelAnimationFrame(this.raf);
    clearTimeout(this.settle);
    this.ro.disconnect();
    this.scroller.removeEventListener("scroll", this.scrolled);
    this.dark.removeEventListener("change", this.dirty);
  }

  dirty = () => {
    this.changed = true;
    this.next();
  };

  private next() {
    if (!this.raf) this.raf = requestAnimationFrame(this.draw);
  }

  private scrolled = () => {
    const now = performance.now();
    const y = this.scroller.scrollTop;
    const dt = Math.max(1, now - this.lastT);
    this.dir = y >= this.lastY ? 1 : -1;
    this.speed = Math.abs(y - this.lastY) / dt;
    this.lastY = y;
    this.lastT = now;
    clearTimeout(this.settle);
    this.settle = setTimeout(() => {
      this.speed = 0;
      this.dirty();
    }, 90);
    this.dirty();
    this.onScroll(y);
  };

  /* ---------- geometry ---------- */

  /** Rebuild geometry, holding the item at (x, y) in the viewport still. */
  relayout(at?: { x: number; y: number }) {
    const w = this.scroller.clientWidth;
    const h = this.scroller.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(2, devicePixelRatio || 1);
    const y = this.scroller.scrollTop;
    const ax = at?.x ?? 0;
    const ay = at?.y ?? TOP;
    let anchor = y <= 4 && !at ? -1 : hitTest(this.layout, ax, y + ay);
    if (anchor < 0 && (y > 4 || at)) {
      // On a header or empty cell: use the nearest visible item instead.
      const r = rangesIn(this.layout, y + ay, y + h)[0];
      if (r) anchor = r[0];
    }
    // Follow the photo itself, not its index: new photos shift indexes.
    const old = anchor >= 0 ? rectOf(this.layout, anchor) : null;
    const month = anchor >= 0 ? this.layout.sections[sectionAt(this.layout, old!.y)] : null;

    this.layout = buildLayout(this.lib.months, w, ZOOMS[this.zoom], TOP, BOTTOM);
    this.spacer.style.height = `${this.layout.height}px`;
    if (w !== this.w || h !== this.h || dpr !== this.dpr) {
      [this.w, this.h, this.dpr] = [w, h, dpr];
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
      this.canvas.style.width = `${w}px`;
      this.canvas.style.height = `${h}px`;
    }
    if (month && old) {
      const s = this.layout.sections.find((x) => x.key === month.key);
      if (s) {
        const i = s.start + Math.min(s.count - 1, anchor - month.start);
        this.scroller.scrollTop = rectOf(this.layout, i).y - (old.y - y);
        this.lastY = this.scroller.scrollTop;
      }
    }
    this.onLayout();
    this.changed = true;
    this.draw();
  }

  setZoom(next: number, at?: { x: number; y: number }) {
    next = Math.max(0, Math.min(ZOOMS.length - 1, next));
    if (next === this.zoom) return;
    const p = at ?? { x: this.w / 2, y: this.h / 2 };
    const before = this.layout.tile;
    let img: HTMLCanvasElement | null = null;
    if (!this.calm.matches && this.w) {
      img = document.createElement("canvas");
      img.width = this.canvas.width;
      img.height = this.canvas.height;
      img.getContext("2d")!.drawImage(this.canvas, 0, 0);
    }
    this.zoom = next;
    this.relayout(p);
    if (img) this.morph = { img, t0: performance.now(), ratio: this.layout.tile / before, ...p };
    this.dirty();
  }

  /** Viewport rect of a tile. */
  rect(index: number) {
    const r = rectOf(this.layout, index);
    const box = this.scroller.getBoundingClientRect();
    return { x: r.x + box.left, y: r.y - this.scroller.scrollTop + box.top, size: r.size };
  }

  reveal(index: number) {
    const r = rectOf(this.layout, index);
    const y = this.scroller.scrollTop;
    if (r.y < y + TOP) this.scroller.scrollTop = r.y - TOP;
    else if (r.y + r.size > y + this.h - BOTTOM) this.scroller.scrollTop = r.y + r.size - this.h + BOTTOM;
  }

  hit(clientX: number, clientY: number) {
    const box = this.scroller.getBoundingClientRect();
    return hitTest(this.layout, clientX - box.left, clientY - box.top + this.scroller.scrollTop);
  }

  /* ---------- frame ---------- */

  private draw = () => {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (!this.w) return;
    const t0 = performance.now();
    const { ctx, layout: l, w, h, lib } = this;
    const y0 = this.scroller.scrollTop;
    const dark = this.dark.matches;
    const blank = dark ? "#1c1c1e" : "#ececee";
    let animating = false;

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = dark ? "#000" : "#fff";
    ctx.fillRect(0, 0, w, h);

    if (l.sections.length) {
      ctx.fillStyle = dark ? "#f5f5f7" : "#1d1d1f";
      ctx.font = `700 ${w < 600 ? 19 : 22}px -apple-system, BlinkMacSystemFont, "SF Pro Display", system-ui, sans-serif`;
      ctx.textBaseline = "alphabetic";
      for (let i = sectionAt(l, y0); i < l.sections.length && l.sections[i].top < y0 + h; i++)
        ctx.fillText(monthLabel(l.sections[i].y, l.sections[i].m), 16, l.sections[i].top - y0 + HEADER - 14);
    }

    const visible = rangesIn(l, y0, y0 + h);
    const px = Math.ceil(l.tile * this.dpr);
    const step = l.tile + GAP;
    const wants: Want[] = [];
    let shown = 0;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "low";

    for (const [from, to] of visible) {
      const s = l.sections[sectionAt(l, rectOf(l, from).y)];
      const top = s.top + HEADER - y0;
      for (let i = from; i < to; i++) {
        const n = i - s.start;
        const x = (n % l.cols) * step;
        const y = top + Math.floor(n / l.cols) * step;
        shown++;
        if (i === this.lifted) continue;
        const it = lib.items[i];
        if (!it) {
          ctx.fillStyle = blank;
          ctx.fillRect(x, y, l.tile, l.tile);
          continue;
        }
        const k = thumbKey(it);
        const tile = this.thumbs.tile(k);
        const age = tile ? (tile.at ? Math.min(1, (t0 - tile.at) / FADE) : 1) : 0;
        const micro = age < 1 ? this.thumbs.micro(k) : undefined;
        if (age < 1) {
          if (micro) ctx.drawImage(micro, x, y, l.tile, l.tile);
          else {
            ctx.fillStyle = blank;
            ctx.fillRect(x, y, l.tile, l.tile);
          }
        }
        if (tile) {
          if (age < 1) {
            ctx.globalAlpha = age;
            animating = true;
          }
          ctx.drawImage(tile.bmp, x, y, l.tile, l.tile);
          ctx.globalAlpha = 1;
        }
        if (it.k === "video" && l.tile > 70) this.badge(formatDuration(it.dur ?? 0), x + l.tile, y + l.tile);
        if (i === this.focus) {
          ctx.strokeStyle = "#0a84ff";
          ctx.lineWidth = 4;
          ctx.strokeRect(x + 2, y + 2, l.tile - 4, l.tile - 4);
        }
        this.enqueue(wants, it, k, px, false, !tile && !micro);
      }
    }

    if (this.morph) {
      const p = Math.min(1, (t0 - this.morph.t0) / ZOOM_MS);
      const e = 1 - (1 - p) ** 3;
      const m = this.morph;
      const k = 1 + (m.ratio - 1) * e;
      ctx.globalAlpha = 1 - e;
      ctx.drawImage(m.img, m.x - m.x * k, m.y - m.y * k, w * k, h * k);
      ctx.globalAlpha = 1;
      if (p < 1) animating = true;
      else this.morph = null;
    }

    if (this.changed) {
      this.changed = false;
      this.request(visible, wants, px, y0);
      this.thumbs.trim(shown * 2);
    }

    const cost = performance.now() - t0;
    const st = this.stats;
    st.frames++;
    st.total += cost;
    st.worst = Math.max(st.worst, cost);
    if (cost > 8) st.slow++;
    if (animating) this.next();
  };

  private badge(text: string, right: number, bottom: number) {
    const { ctx } = this;
    ctx.font = "600 12px -apple-system, system-ui, sans-serif";
    ctx.textAlign = "right";
    ctx.fillStyle = "rgba(0,0,0,.55)";
    ctx.fillText(text, right - 7, bottom - 7);
    ctx.fillStyle = "#fff";
    ctx.fillText(text, right - 8, bottom - 8);
    ctx.textAlign = "left";
  }

  private enqueue(out: Want[], it: Item, k: string, px: number, store: boolean, micro: boolean) {
    if (!it.ck) return;
    const ideal: ThumbSize = px > 512 ? "xl" : px > 240 ? "m" : "sm";
    const size = pickSize(it, ideal);
    if (!size) return;
    // An existing tile within 25% of the ideal resolution is good enough.
    if (!store && this.thumbs.peek(k) >= px * 0.75) return;
    out.push({ k, u: it.u, ck: it.ck, size, px, micro, store });
  }

  /** Visible first, then ahead of the scroll direction, then a little behind. */
  private request(visible: [number, number][], wants: Want[], px: number, y: number) {
    const { layout: l, h, lib } = this;
    // Past ~5 screens a second nothing lands in time: use the cache, spare the NAS.
    const fast = this.speed > (h * 5) / 1000;
    const ahead: [number, number] = this.dir > 0 ? [y + h, y + 2.5 * h] : [y - 1.5 * h, y];
    const add = (band: [number, number], store: boolean) => {
      const ranges = rangesIn(l, Math.max(0, band[0]), Math.max(0, band[1]));
      for (const [a, b] of ranges)
        for (let i = a; i < b; i++) {
          const it = lib.items[i];
          if (it) {
            const k = thumbKey(it);
            this.enqueue(wants, it, k, px, store, !this.thumbs.micro(k));
          }
        }
      return ranges;
    };
    // Even mid-fling, so previews from disk are here before their tiles are.
    const near = add(ahead, false);
    if (!fast) {
      const far: [number, number] = this.dir > 0 ? [y + 2.5 * h, y + 4 * h] : [y - 3 * h, y - 1.5 * h];
      const behind: [number, number] = this.dir > 0 ? [y - 0.5 * h, y] : [y + h, y + 1.5 * h];
      add(behind, false);
      // Look further ahead only once scrolling stops: until then it's likely to be wasted.
      const later = this.speed === 0 ? add(far, true) : [];
      lib.need(l, [...visible, ...near, ...later]);
    }
    this.thumbs.want(lib.space, wants, fast);
  }
}
