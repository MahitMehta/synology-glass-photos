import { sectionOf, toMonths, type Layout, type Month } from "../layout";
import type { Day, Item, Space } from "../types";
import { idbGet, idbPrefix, idbSet } from "./idb";

const CHUNK = 400;
const MAX_LOADS = 2;

interface Chunk {
  sig: string;
  m: string;
  c: number;
  items: Item[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class SignedOut extends Error {}

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url);
  if (r.status === 401) throw new SignedOut();
  if (!r.ok) throw new Error((await r.json().catch(() => ({})))?.error ?? "failed");
  return r.json();
}

/**
 * Library metadata for one space. Cached data shows immediately, then is revalidated.
 *
 * Items load in chunks within a month, stamped with the month's day counts. New photos
 * only invalidate the months they land in, although every later offset shifts.
 */
export class Library {
  readonly space: Space;
  months: Month[] = [];
  total = 0;
  items: (Item | undefined)[] = [];
  status: "loading" | "ready" | "error" = "loading";
  error = "";
  private state = new Map<string, "busy" | "fresh" | number>();
  private loads = 0;
  private checked = 0;
  private live = true;
  private indexing = false;
  onItems = () => {};
  onTimeline = () => {};
  onAuth = () => {};

  constructor(space: Space) {
    this.space = space;
  }

  async start() {
    const cached = await idbGet<Day[]>(`tl:${this.space}`);
    if (cached?.length && this.status !== "ready") this.apply(cached);
    const chunks = idbPrefix<Chunk>(`it:${this.space}:`);
    await this.refresh();
    if (this.status !== "ready") return;
    // Everything seen before goes straight into memory, so even a fast fling has previews.
    const months = new Map(this.months.map((m) => [m.key, m]));
    for (const k of (await chunks) ?? []) {
      const m = months.get(k.m);
      if (m?.sig === k.sig && !this.items[m.start + k.c * CHUNK]) this.fill(m, k.c, k.items);
    }
    void this.index();
  }

  /**
   * Quietly fetch details for the rest of the library, newest first, one request at a time
   * and only while nothing on screen is waiting. After the first run only changed months remain.
   */
  private async index() {
    if (this.indexing) return;
    this.indexing = true;
    await sleep(1500);
    for (let i = 0; this.live && i < this.months.length; i++) {
      const m = this.months[i];
      for (let c = 0; c * CHUNK < m.count; c++) {
        while (this.live && (this.loads > 0 || document.visibilityState === "hidden")) await sleep(250);
        if (!this.live) return;
        const cur = this.months[i];
        if (cur !== m) break; // timeline changed; visible months still load on demand
        if (this.items[m.start + c * CHUNK] || this.state.has(`${m.key}:${c}`)) continue;
        const t0 = performance.now();
        await this.load(m, c);
        // Rest longer than each request took, so indexing never uses even half the NAS.
        await sleep(Math.max(200, 1.5 * (performance.now() - t0)));
      }
    }
    this.indexing = false;
  }

  dispose() {
    this.live = false;
  }

  async refresh() {
    this.checked = Date.now();
    try {
      const { days } = await getJson<{ days: Day[] }>(`/api/timeline?space=${this.space}`);
      if (!this.live) return;
      this.apply(days);
      void idbSet(`tl:${this.space}`, days);
    } catch (e) {
      if (!this.live) return;
      if (e instanceof SignedOut) return this.onAuth();
      if (this.status !== "ready") {
        this.status = "error";
        this.error = e instanceof Error ? e.message : "failed";
        this.onTimeline();
      }
    }
  }

  refreshIfStale(ms: number) {
    if (Date.now() - this.checked > ms) void this.refresh();
  }

  private apply(days: Day[]) {
    const months = toMonths(days);
    const same =
      this.status === "ready" &&
      months.length === this.months.length &&
      months.every((m, i) => m.key === this.months[i].key && m.sig === this.months[i].sig);
    if (same) return;
    const prev = new Map(this.months.map((m) => [m.key, m]));
    const total = months.reduce((n, m) => n + m.count, 0);
    const items = new Array<Item | undefined>(total);
    for (const m of months) {
      const p = prev.get(m.key);
      if (p?.sig === m.sig) for (let i = 0; i < m.count; i++) items[m.start + i] = this.items[p.start + i];
      else for (const k of this.state.keys()) if (k.startsWith(m.key + ":")) this.state.delete(k);
    }
    this.months = months;
    this.total = total;
    this.items = items;
    this.status = "ready";
    this.onTimeline();
  }

  /** Make sure items in these ranges are loaded, or loading. */
  need(layout: Layout, ranges: [number, number][]) {
    for (const [from, to] of ranges) {
      const m = layout.sections[sectionOf(layout, from)];
      for (let c = Math.floor((from - m.start) / CHUNK); m.start + c * CHUNK < to; c++) {
        if (this.loads >= MAX_LOADS) return;
        const s = this.state.get(`${m.key}:${c}`);
        if (s === undefined || (typeof s === "number" && Date.now() - s > 10_000)) void this.load(m, c);
      }
    }
  }

  private async load(m: Month, c: number) {
    const id = `${m.key}:${c}`;
    const key = `it:${this.space}:${id}`;
    this.state.set(id, "busy");
    this.loads++;
    try {
      const hit = await idbGet<Chunk>(key);
      if (hit?.sig === m.sig) this.fill(m, c, hit.items);
      const cur = this.months.find((x) => x.key === m.key);
      if (cur?.sig !== m.sig) return;
      const limit = Math.min(CHUNK, m.count - c * CHUNK);
      const { items } = await getJson<{ items: Item[] }>(
        `/api/items?space=${this.space}&offset=${cur.start + c * CHUNK}&limit=${limit}`,
      );
      if (!this.live) return;
      const now = this.months.find((x) => x.key === m.key);
      // The timeline moved while this was in flight, so the offset was wrong.
      if (now?.sig !== m.sig || now.start !== cur.start) return void this.state.delete(id);
      this.fill(m, c, items);
      void idbSet(key, { sig: m.sig, m: m.key, c, items } satisfies Chunk);
      this.state.set(id, "fresh");
    } catch (e) {
      if (e instanceof SignedOut) this.onAuth();
      this.state.set(id, Date.now());
      // Redraw once it may be retried, so it recovers without anyone scrolling.
      setTimeout(() => this.live && this.onItems(), 10_500);
    } finally {
      this.loads--;
      if (this.live) this.onItems();
    }
  }

  private fill(m: Month, c: number, items: Item[]) {
    const cur = this.months.find((x) => x.key === m.key);
    if (!cur || cur.sig !== m.sig) return;
    for (let i = 0; i < items.length && c * CHUNK + i < cur.count; i++) this.items[cur.start + c * CHUNK + i] = items[i];
    this.onItems();
  }
}
