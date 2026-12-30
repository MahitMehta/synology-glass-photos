import type { Item, Space, ThumbSize } from "../types";
import type { CacheStats, FromWorker, ToWorker, Want } from "./protocol";

const MICRO = 10;
const MAX_MICROS = 40_000;

/** Choices for how much disk space thumbnails may use. */
export const LIMITS = [100e6, 250e6, 500e6, 1e9, 2e9];
const LIMIT_KEY = "cacheLimit";
export const readLimit = () => {
  const n = Number(localStorage.getItem(LIMIT_KEY));
  return LIMITS.includes(n) ? n : 500e6;
};
export const saveLimit = (n: number) => localStorage.setItem(LIMIT_KEY, String(n));

export interface Tile {
  bmp: ImageBitmap;
  px: number;
  /** When it arrived, for the fade. 0 = show at once. */
  at: number;
}

export const thumbKey = (i: Item) => `${i.u}/${i.ck}`;

export const thumbUrl = (space: Space, i: Item, size: ThumbSize) =>
  `/api/thumb?space=${space}&id=${i.u}&key=${encodeURIComponent(i.ck)}&size=${size}`;

/** Main-thread side of the cache: decoded tiles (LRU by bytes) and micro previews. */
export class Thumbs {
  private worker: Worker;
  private tiles = new Map<string, Tile>();
  private micros = new Map<string, ImageBitmap>();
  private bytes = 0;
  private budget: number;
  private seq = 0;
  private replies = new Map<number, (v: unknown) => void>();
  private last = "";
  onChange = () => {};
  onAuth = () => {};

  constructor() {
    const gb = (navigator as { deviceMemory?: number }).deviceMemory ?? 8;
    this.budget = (gb >= 8 ? 320 : gb >= 4 ? 192 : 96) * 1024 * 1024;
    this.worker = new Worker(new URL("./thumbs.worker.ts", import.meta.url), { type: "module" });
    this.setLimit(readLimit());
    this.worker.onmessage = (e: MessageEvent<FromWorker>) => this.receive(e.data);
  }

  private receive(m: FromWorker) {
    switch (m.t) {
      case "bmp": {
        const old = this.tiles.get(m.k);
        if (old) {
          this.bytes -= old.bmp.width * old.bmp.height * 4;
          old.bmp.close();
          this.tiles.delete(m.k);
        }
        this.tiles.set(m.k, { bmp: m.bmp, px: m.px, at: old || m.src === "disk" ? 0 : performance.now() });
        this.bytes += m.bmp.width * m.bmp.height * 4;
        this.onChange();
        break;
      }
      case "micro":
        for (const [k, buf] of m.list) this.addMicro(k, new Uint8Array(buf));
        this.onChange();
        break;
      case "auth":
        this.onAuth();
        break;
      case "reply":
        this.replies.get(m.id)?.(m.value);
        this.replies.delete(m.id);
        break;
    }
  }

  private addMicro(k: string, rgb: Uint8Array) {
    if (this.micros.has(k)) return;
    const c = new OffscreenCanvas(MICRO, MICRO);
    const ctx = c.getContext("2d")!;
    const img = ctx.createImageData(MICRO, MICRO);
    for (let i = 0, j = 0; j < rgb.length; i += 4) {
      img.data[i] = rgb[j++];
      img.data[i + 1] = rgb[j++];
      img.data[i + 2] = rgb[j++];
      img.data[i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    this.micros.set(k, c.transferToImageBitmap());
    if (this.micros.size > MAX_MICROS) {
      const [first, bmp] = this.micros.entries().next().value!;
      bmp.close();
      this.micros.delete(first);
    }
  }

  tile(k: string): Tile | undefined {
    const t = this.tiles.get(k);
    if (t) {
      // Re-insert so Map order is recency order.
      this.tiles.delete(k);
      this.tiles.set(k, t);
    }
    return t;
  }

  micro(k: string) {
    return this.micros.get(k);
  }

  peek(k: string) {
    return this.tiles.get(k)?.px ?? 0;
  }

  /** Replace the worker's queue. Order is priority. */
  want(space: Space, list: Want[], cacheOnly: boolean) {
    let sig = `${space}${cacheOnly}`;
    for (const w of list) sig += `|${w.k}${w.size}${w.px}${w.store ? 1 : 0}`;
    if (sig === this.last) return;
    this.last = sig;
    this.send({ t: "want", space, list, cacheOnly });
  }

  /** Evict only here, between frames, and never what the last frame drew. */
  trim(visible: number) {
    let spare = this.tiles.size - visible;
    for (const [k, t] of this.tiles) {
      if (this.bytes <= this.budget || spare-- <= 0) break;
      this.bytes -= t.bmp.width * t.bmp.height * 4;
      t.bmp.close();
      this.tiles.delete(k);
    }
  }

  private send(m: ToWorker) {
    this.worker.postMessage(m);
  }

  private ask<T>(make: (id: number) => ToWorker): Promise<T> {
    const id = ++this.seq;
    return new Promise((r) => {
      this.replies.set(id, r as (v: unknown) => void);
      this.send(make(id));
    });
  }

  /** Best thumbnail on disk for an item, uncropped. */
  blob(i: Item) {
    return this.ask<Blob | null>((id) => ({ t: "blob", id, u: i.u, ck: i.ck }));
  }
  cover(space: Space, c: { u: number; ck: string }) {
    return this.ask<Blob | null>((id) => ({ t: "cover", id, space, ...c }));
  }
  /** The complete current set of covers. Any other cover loses its protection. */
  keepCovers(list: { u: number; ck: string }[]) {
    this.send({ t: "covers", list });
  }
  setLimit(bytes: number) {
    this.send({ t: "limit", bytes });
  }
  stats() {
    return this.ask<CacheStats>((id) => ({ t: "stats", id }));
  }
  memory() {
    return this.bytes;
  }
  async clear(all = false) {
    this.last = "";
    for (const t of this.tiles.values()) t.bmp.close();
    this.tiles.clear();
    this.micros.clear();
    this.bytes = 0;
    await this.ask((id) => ({ t: "clear", id, all }));
    this.onChange();
  }
  dispose() {
    this.worker.terminate();
  }
}
