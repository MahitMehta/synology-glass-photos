/**
 * Fixed-budget thumbnail store on the Origin Private File System. Worker only.
 *
 * Thumbnails share one data file, so a hit is one synchronous read at a known offset. Each
 * has a fixed-size slot in an index file (position, last use, micro preview), so opening the
 * store is one sequential read. When the budget is full, the least recently used thumbnails
 * give up their space, which is then reused in place. Pinned entries are never evicted.
 */

/** Previews are tiny RGB squares, small enough to keep one per thumbnail. */
export const MICRO = 10;
const MICRO_BYTES = MICRO * MICRO * 3;
const HEAD = 24;
const REC = HEAD + MICRO_BYTES;
/** Every blob starts with its own key, so stale positions can never show the wrong photo. */
const TAG = 8;
const PINNED = 1;

export interface SyncHandle {
  read(buf: ArrayBufferView, o?: { at: number }): number;
  write(buf: ArrayBufferView, o?: { at: number }): number;
  getSize(): number;
  truncate(n: number): void;
  flush(): void;
  close(): void;
}

interface Entry {
  slot: number;
  off: number;
  /** Includes the tag. */
  len: number;
  used: number;
  pinned: boolean;
  micro: Uint8Array;
}

/** 53-bit string hash (cyrb53). Fits a JS number, so Map lookups stay cheap. */
export function hash(s: string): number {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return 4294967296 * (2097151 & b) + (a >>> 0);
}

const putHash = (dv: DataView, at: number, h: number) => {
  dv.setUint32(at, Math.floor(h / 4294967296), true);
  dv.setUint32(at + 4, h >>> 0, true);
};
const getHash = (dv: DataView, at: number) => dv.getUint32(at, true) * 4294967296 + dv.getUint32(at + 4, true);

export class LruStore {
  /** Unpinned entries, least recently used first. */
  private lru = new Map<number, Entry>();
  private pinned = new Map<number, Entry>();
  /** Reusable gaps in the data file: sorted, never adjacent, never at the end. */
  private gaps: { off: number; len: number }[] = [];
  private end = 0;
  private slots = 0;
  private freeSlots: number[] = [];
  private clock = 0;
  private touched = new Set<Entry>();
  private data: SyncHandle;
  private index: SyncHandle;
  private cap: number;

  constructor(data: SyncHandle, index: SyncHandle, cap: number) {
    this.data = data;
    this.index = index;
    this.cap = cap;
    this.load();
    this.setCap(cap);
  }

  private load() {
    this.slots = Math.floor(this.index.getSize() / REC);
    const buf = new Uint8Array(this.slots * REC);
    this.index.read(buf, { at: 0 });
    const dv = new DataView(buf.buffer);
    const size = this.data.getSize();
    const found: [number, Entry][] = [];
    for (let slot = 0; slot < this.slots; slot++) {
      const p = slot * REC;
      const off = dv.getUint32(p + 8, true);
      const len = dv.getUint32(p + 12, true);
      if (len <= TAG || off + len > size) {
        this.freeSlots.push(slot);
        continue;
      }
      const used = dv.getUint32(p + 16, true);
      this.clock = Math.max(this.clock, used);
      const pinned = (dv.getUint32(p + 20, true) & PINNED) !== 0;
      found.push([getHash(dv, p), { slot, off, len, used, pinned, micro: buf.subarray(p + HEAD, p + REC) }]);
    }
    // Rebuild the gaps from what's in use. Overlaps can only follow a crash: keep the first.
    let at = 0;
    const kept: [number, Entry][] = [];
    for (const f of found.sort((a, b) => a[1].off - b[1].off)) {
      const e = f[1];
      if (e.off < at) {
        this.freeSlots.push(e.slot);
        this.clearSlot(e.slot);
        continue;
      }
      if (e.off > at) this.gaps.push({ off: at, len: e.off - at });
      at = e.off + e.len;
      kept.push(f);
    }
    this.end = at;
    for (const [h, e] of kept.sort((a, b) => a[1].used - b[1].used)) (e.pinned ? this.pinned : this.lru).set(h, e);
  }

  private find(h: number) {
    return this.lru.get(h) ?? this.pinned.get(h);
  }

  private get indexBytes() {
    return this.slots * REC;
  }

  has(h: number) {
    return this.lru.has(h) || this.pinned.has(h);
  }

  micro(h: number): Uint8Array | null {
    return this.find(h)?.micro ?? null;
  }

  /** Read a thumbnail and mark it as just used. */
  get(h: number): Uint8Array<ArrayBuffer> | null {
    const e = this.find(h);
    if (!e) return null;
    const buf = new Uint8Array(e.len);
    if (this.data.read(buf, { at: e.off }) !== e.len || getHash(new DataView(buf.buffer), 0) !== h) {
      this.delete(h);
      return null;
    }
    e.used = ++this.clock;
    this.touched.add(e);
    if (this.lru.delete(h)) this.lru.set(h, e);
    return buf.subarray(TAG);
  }

  put(h: number, bytes: Uint8Array, micro: Uint8Array, pinned = false): boolean {
    this.delete(h);
    const len = bytes.length + TAG;
    // The index counts towards the budget too, so near the limit reuse a slot, don't add one.
    if (!this.freeSlots.length && this.end + this.indexBytes + REC > this.cap && !this.evict()) return false;
    const slot = this.freeSlots.pop() ?? this.slots++;
    const off = this.allocate(len);
    if (off < 0) {
      this.freeSlots.push(slot);
      this.clearSlot(slot);
      return false;
    }
    const buf = new Uint8Array(len);
    putHash(new DataView(buf.buffer), 0, h);
    buf.set(bytes, TAG);
    // Data first, index second: a crash in between only leaves unreferenced bytes.
    this.data.write(buf, { at: off });
    const e: Entry = { slot, off, len, used: ++this.clock, pinned, micro: micro.slice(0, MICRO_BYTES) };
    this.writeSlot(h, e);
    (pinned ? this.pinned : this.lru).set(h, e);
    return true;
  }

  /** Find room for `len` bytes: a gap, then the end of the file, then by evicting. */
  private allocate(len: number): number {
    for (;;) {
      const i = this.gaps.findIndex((g) => g.len >= len);
      if (i >= 0) {
        const g = this.gaps[i];
        const off = g.off;
        g.off += len;
        g.len -= len;
        if (!g.len) this.gaps.splice(i, 1);
        return off;
      }
      if (this.end + len + this.indexBytes <= this.cap) {
        this.end += len;
        return this.end - len;
      }
      if (!this.evict()) return -1;
    }
  }

  private evict() {
    const oldest = this.lru.keys().next();
    if (!oldest.done) this.delete(oldest.value);
    return !oldest.done;
  }

  delete(h: number) {
    const e = this.find(h);
    if (!e) return;
    this.lru.delete(h);
    this.pinned.delete(h);
    this.touched.delete(e);
    this.clearSlot(e.slot);
    this.freeSlots.push(e.slot);
    this.release(e.off, e.len);
  }

  private release(off: number, len: number) {
    let lo = 0;
    let hi = this.gaps.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.gaps[mid].off < off) lo = mid + 1;
      else hi = mid;
    }
    this.gaps.splice(lo, 0, { off, len });
    const join = (i: number) => {
      const [a, b] = [this.gaps[i], this.gaps[i + 1]];
      if (a && b && a.off + a.len === b.off) {
        a.len += b.len;
        this.gaps.splice(i + 1, 1);
      }
    };
    join(lo);
    join(lo - 1);
    const last = this.gaps[this.gaps.length - 1];
    if (last && last.off + last.len === this.end) {
      this.end = last.off;
      this.gaps.pop();
    }
  }

  /** Delete unless pinned. */
  drop(h: number) {
    if (this.lru.has(h)) this.delete(h);
  }

  pin(h: number) {
    const e = this.lru.get(h);
    if (e) this.setPinned(h, e, true);
  }

  /** Pin exactly these keys. Anything pinned before becomes ordinary and can age out. */
  pinOnly(keys: Set<number>) {
    for (const [h, e] of [...this.pinned]) if (!keys.has(h)) this.setPinned(h, e, false);
    for (const h of keys) {
      const e = this.lru.get(h);
      if (e) this.setPinned(h, e, true);
    }
  }

  private setPinned(h: number, e: Entry, pinned: boolean) {
    e.pinned = pinned;
    e.used = ++this.clock;
    this.lru.delete(h);
    this.pinned.delete(h);
    (pinned ? this.pinned : this.lru).set(h, e);
    this.writeSlot(h, e);
  }

  /** Change the budget. Shrinking evicts, then moves survivors down so the file really shrinks. */
  setCap(cap: number) {
    this.cap = cap;
    const used = () => {
      let n = this.end + this.indexBytes;
      for (const g of this.gaps) n -= g.len;
      return n;
    };
    if (this.end + this.indexBytes > cap) {
      let n = used();
      for (const [h, e] of [...this.lru]) {
        if (n <= cap) break;
        n -= e.len;
        this.delete(h);
      }
      const limit = cap - this.indexBytes;
      // Oldest first, so relative order survives the rewrite.
      for (const [h, e] of [...this.pinned, ...this.lru]) {
        if (e.off + e.len <= limit || !this.has(h)) continue;
        const bytes = this.get(h);
        if (bytes) this.put(h, bytes, e.micro, e.pinned);
      }
    }
    if (this.data.getSize() > this.end) this.data.truncate(this.end);
  }

  private writeSlot(h: number, e: Entry) {
    const rec = new Uint8Array(REC);
    const dv = new DataView(rec.buffer);
    putHash(dv, 0, h);
    dv.setUint32(8, e.off, true);
    dv.setUint32(12, e.len, true);
    dv.setUint32(16, e.used, true);
    dv.setUint32(20, e.pinned ? PINNED : 0, true);
    rec.set(e.micro, HEAD);
    this.index.write(rec, { at: e.slot * REC });
  }

  private clearSlot(slot: number) {
    this.index.write(new Uint8Array(HEAD), { at: slot * REC });
  }

  /** Persist recent use, batched so reads stay read-only. */
  flush() {
    const b = new Uint32Array(1);
    for (const e of this.touched) {
      b[0] = e.used;
      this.index.write(b, { at: e.slot * REC + 16 });
    }
    this.touched.clear();
    this.data.flush();
    this.index.flush();
  }

  stats() {
    return { count: this.lru.size + this.pinned.size, bytes: this.end + this.indexBytes, cap: this.cap };
  }

  /** Empty the store. Pinned entries stay unless `all`. */
  clear(all: boolean) {
    const keep = all ? [] : [...this.pinned].map(([h, e]) => [h, this.get(h), e.micro] as const);
    this.lru.clear();
    this.pinned.clear();
    this.touched.clear();
    this.gaps = [];
    this.freeSlots = [];
    this.end = this.slots = 0;
    this.data.truncate(0);
    this.index.truncate(0);
    for (const [h, bytes, micro] of keep) if (bytes) this.put(h, bytes, micro, true);
    this.flush();
  }
}

export const STORE_DIR = "thumbs-v2";

export async function openLruStore(cap: number) {
  const root = await navigator.storage.getDirectory();
  // The previous format kept large originals.
  await root.removeEntry("thumbs-v1", { recursive: true }).catch(() => {});
  const dir = await root.getDirectoryHandle(STORE_DIR, { create: true });
  const open = async (name: string) => {
    const f = await dir.getFileHandle(name, { create: true });
    return (f as unknown as { createSyncAccessHandle(): Promise<SyncHandle> }).createSyncAccessHandle();
  };
  return new LruStore(await open("data"), await open("index"), cap);
}
