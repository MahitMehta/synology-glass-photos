import { hash, MICRO, openLruStore, type LruStore } from "./lru-store";
import type { FromWorker, ToWorker, Want } from "./protocol";
import type { Space, ThumbSize } from "../types";

const post = (m: FromWorker, transfer: Transferable[] = []) =>
  (self as unknown as Worker).postMessage(m, transfer);

const MAX_DECODES = 12;
const MAX_BATCHES = 2;
const BATCH = 12;
const RETRY_MS = 20_000;
/** Longest short edge kept on disk. Enough for the largest grid tile. */
const KEEP_EDGE = 640;
const QUALITY = 0.75;

let limit = 500e6;
let quota = Infinity;
let store: LruStore | null = null;
/** Resolves once the store is open, or once it's clear another tab has it. */
let opened: () => void;
const ready = new Promise<void>((r) => (opened = r));
let space: Space = "personal";
let wants: Want[] = [];
let wanted = new Set<string>();
let cacheOnly = false;
let decodes = 0;
let batches = 0;
let signedOut = false;
let diskHits = 0;
let netHits = 0;
/** Decodes in flight, by variant and size. */
const busy = new Set<string>();
/** Downloads in flight, by variant, so a prefetch that scrolls into view isn't fetched twice. */
const fetching = new Set<string>();
/** Downloads being recompressed and saved. */
const storing = new Set<string>();
const failed = new Map<string, number>();
/** Jobs finished since the last list arrived. The page may not have dropped them yet. */
const done = new Set<string>();
/** Variants already pulled into the HTTP cache, when that stands in for the store. */
const warmed = new Set<string>();

const variant = (w: { u: number; ck: string; size: string }) => `${w.u}/${w.ck}/${w.size}`;
/**
 * One picture is kept once: a larger copy serves smaller requests, and replaces them.
 * Listed in order of preference for a wanted size.
 */
const AT_LEAST: Record<ThumbSize, ThumbSize[]> = { sm: ["sm", "m", "xl"], m: ["m", "xl"], xl: ["xl"] };
type Pic = { u: number; ck: string };
const key = (p: Pic, size: ThumbSize) => hash(variant({ ...p, size }));
const locate = (p: Pic, size: ThumbSize) => AT_LEAST[size].map((s) => key(p, s)).find((h) => store?.has(h));
const job = (w: Want) => `${variant(w)}/${w.store ? 0 : w.px}`;

/* ---------- persistence ---------- */

// Sync file handles are exclusive, so one tab owns the store. Other tabs use the HTTP cache
// (thumbnail URLs are immutable) and take over when the owner closes.
async function openStore() {
  if (!navigator.storage?.getDirectory || !navigator.locks) return;
  await navigator.locks.request("thumb-store", async () => {
    try {
      quota = ((await navigator.storage.estimate()).quota ?? Infinity) * 0.5;
      store = await openLruStore(Math.min(limit, quota));
    } catch (e) {
      console.warn("Persistent thumbnail cache unavailable", e);
      return;
    } finally {
      opened();
    }
    setInterval(() => store?.flush(), 5_000);
    sendMicros();
    pump();
    await new Promise(() => {}); // hold the lock for this worker's lifetime
  });
}

/* ---------- decode ---------- */

const mc = new OffscreenCanvas(MICRO, MICRO).getContext("2d", { willReadFrequently: true })!;

function makeMicro(src: ImageBitmap): Uint8Array<ArrayBuffer> {
  const s = Math.min(src.width, src.height);
  mc.imageSmoothingQuality = "medium";
  mc.drawImage(src, (src.width - s) / 2, (src.height - s) / 2, s, s, 0, 0, MICRO, MICRO);
  const px = mc.getImageData(0, 0, MICRO, MICRO).data;
  const out = new Uint8Array(MICRO * MICRO * 3);
  for (let i = 0, j = 0; i < px.length; i += 4) {
    out[j++] = px[i];
    out[j++] = px[i + 1];
    out[j++] = px[i + 2];
  }
  return out;
}

const sendMicro = (k: string, m: Uint8Array) => {
  const buf = m.slice().buffer as ArrayBuffer;
  post({ t: "micro", list: [[k, buf]] }, [buf]);
};

/** Centre-crop to the tile and shrink off the main thread; the grid then only blits. */
async function crop(full: ImageBitmap, px: number) {
  const s = Math.min(full.width, full.height);
  const to = Math.min(px, s);
  return createImageBitmap(full, (full.width - s) >> 1, (full.height - s) >> 1, s, s, {
    resizeWidth: to,
    resizeHeight: to,
    resizeQuality: "medium",
  });
}

/**
 * Shrink and recompress for keeping. The NAS's files are far larger than a tile needs: its
 * big size runs to 700 KB. The whole frame is kept, as the viewer opens with it.
 */
async function compress(full: ImageBitmap, original: Uint8Array<ArrayBuffer>) {
  const k = Math.min(1, KEEP_EDGE / Math.min(full.width, full.height));
  const c = new OffscreenCanvas(Math.max(1, Math.round(full.width * k)), Math.max(1, Math.round(full.height * k)));
  const ctx = c.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(full, 0, 0, c.width, c.height);
  let blob = await c.convertToBlob({ type: "image/webp", quality: QUALITY });
  // Browsers that can't write WebP quietly return PNG.
  if (blob.type !== "image/webp") blob = await c.convertToBlob({ type: "image/jpeg", quality: QUALITY });
  return blob.size < original.length ? new Uint8Array(await blob.arrayBuffer()) : original;
}

async function save(p: Pic, size: ThumbSize, full: ImageBitmap, original: Uint8Array<ArrayBuffer>, micro: Uint8Array, pin = false) {
  if (!store) return;
  const small = await compress(full, original);
  if (!store.put(key(p, size), small, micro, pin) || pin) return;
  for (const s of ["sm", "m"] as const) if (s !== size && AT_LEAST[s].includes(size)) store.drop(key(p, s));
}

async function fromDisk(w: Want, h: number, bytes: Uint8Array<ArrayBuffer>) {
  const j = job(w);
  busy.add(j);
  decodes++;
  try {
    const full = await createImageBitmap(new Blob([bytes]));
    const bmp = await crop(full, w.px);
    full.close();
    diskHits++;
    done.add(j);
    post({ t: "bmp", k: w.k, px: w.px, bmp, src: "disk" }, [bmp]);
  } catch {
    store?.delete(h); // corrupt: refetch
  } finally {
    decodes--;
    busy.delete(j);
    pump();
  }
}

async function fromNet(w: Want, bytes: Uint8Array<ArrayBuffer>) {
  storing.add(variant(w));
  try {
    const full = await createImageBitmap(new Blob([bytes]));
    const micro = makeMicro(full);
    netHits++;
    done.add(job(w));
    if (!store) warmed.add(variant(w));
    if (w.micro) sendMicro(w.k, micro);
    if (!w.store) {
      const bmp = await crop(full, w.px);
      post({ t: "bmp", k: w.k, px: w.px, bmp, src: "net" }, [bmp]);
    }
    // Saving comes last, so it never delays what's on screen.
    await save(w, w.size, full, bytes, micro);
    full.close();
  } catch {
    fail(w);
  } finally {
    storing.delete(variant(w));
  }
}

function fail(w: Want) {
  failed.set(variant(w), Date.now());
  post({ t: "fail", k: w.k });
}

/* ---------- network ---------- */

async function batch(list: Want[]) {
  batches++;
  const ac = new AbortController();
  // Drop the request once the user has scrolled past everything in it.
  const watch = setInterval(() => {
    if (!list.some((w) => wanted.has(variant(w)))) ac.abort();
  }, 150);
  const left = new Set(list.map((_, i) => i));
  const work: Promise<void>[] = [];
  try {
    const res = await fetch("/api/thumbs", {
      method: "POST",
      signal: ac.signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ space, items: list.map((w) => [w.u, w.ck, w.size]) }),
    });
    if (res.status === 401) return signOut();
    if (!res.ok || !res.body) throw new Error(String(res.status));
    const reader = res.body.getReader();
    let buf = new Uint8Array(0);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const joined = new Uint8Array(buf.length + value.length);
      joined.set(buf);
      joined.set(value, buf.length);
      buf = joined;
      while (buf.length >= 8) {
        const dv = new DataView(buf.buffer, buf.byteOffset);
        const i = dv.getUint32(0, true);
        const len = dv.getUint32(4, true);
        if (len === 0xffffffff) {
          ac.abort();
          return signOut();
        }
        if (buf.length < 8 + len) break;
        const w = list[i];
        left.delete(i);
        if (len) work.push(fromNet(w, buf.slice(8, 8 + len)));
        else fail(w);
        buf = buf.subarray(8 + len);
      }
    }
  } catch {
    if (!ac.signal.aborted) for (const i of left) fail(list[i]);
  } finally {
    clearInterval(watch);
    for (const w of list) fetching.delete(variant(w));
    batches--;
    pump();
    void Promise.all(work).then(pump);
  }
}

/** Without the persistent store, use cacheable single URLs instead of batches. */
async function single(w: Want) {
  batches++;
  try {
    const res = await fetch(thumbUrl(w));
    if (res.status === 401) return signOut();
    if (!res.ok) throw new Error();
    await fromNet(w, new Uint8Array(await res.arrayBuffer()));
  } catch {
    fail(w);
  } finally {
    fetching.delete(variant(w));
    batches--;
    pump();
  }
}

/** Album covers go through the store too, but pinned. */
async function cover(sp: Space, p: Pic): Promise<Blob | null> {
  await Promise.race([ready, new Promise((r) => setTimeout(r, 400))]);
  const h = locate(p, "m");
  const hit = h === undefined ? null : store!.get(h);
  if (hit) {
    store!.pin(h!);
    return new Blob([hit]);
  }
  const res = await fetch(thumbUrl({ ...p, size: "m" }, sp));
  if (res.status === 401) signOut();
  if (!res.ok) return null;
  const bytes = new Uint8Array(await res.arrayBuffer());
  const full = await createImageBitmap(new Blob([bytes]));
  await save(p, "m", full, bytes, makeMicro(full), true);
  full.close();
  return new Blob([bytes]);
}

const thumbUrl = (w: { u: number; ck: string; size: string }, sp: Space = space) =>
  `/api/thumb?space=${sp}&id=${w.u}&key=${encodeURIComponent(w.ck)}&size=${w.size}`;

function signOut() {
  if (signedOut) return;
  signedOut = true;
  post({ t: "auth" });
}

/* ---------- scheduling ---------- */

function pump() {
  if (signedOut) return;
  const now = Date.now();
  const net: Want[] = [];
  const maxNet = store ? BATCH * (MAX_BATCHES - batches) : 4 - batches;
  for (const w of wants) {
    if (decodes >= MAX_DECODES && net.length >= maxNet) break;
    const j = job(w);
    if (done.has(j) || busy.has(j) || fetching.has(variant(w)) || storing.has(variant(w))) continue;
    if (!store && w.store && warmed.has(variant(w))) continue;
    const h = locate(w, w.size);
    if (store && h !== undefined) {
      if (w.store || decodes >= MAX_DECODES) continue;
      const bytes = store.get(h);
      if (bytes) {
        void fromDisk(w, h, bytes);
        continue;
      }
    }
    if (cacheOnly || net.length >= maxNet) continue;
    if (now - (failed.get(variant(w)) ?? 0) < RETRY_MS) continue;
    net.push(w);
  }
  for (const w of net) fetching.add(variant(w));
  if (store) for (let i = 0; i < net.length; i += BATCH) void batch(net.slice(i, i + BATCH));
  else for (const w of net) void single(w);
}

function sendMicros() {
  if (!store) return;
  const list: [string, ArrayBuffer][] = [];
  for (const w of wants) {
    if (!w.micro) continue;
    let m: Uint8Array | null = null;
    for (const size of ["m", "sm", "xl"] as const) if ((m = store.micro(key(w, size)))) break;
    if (!m) continue;
    w.micro = false;
    list.push([w.k, m.slice().buffer as ArrayBuffer]);
  }
  if (list.length) post({ t: "micro", list }, list.map((l) => l[1]));
}

self.onmessage = async ({ data: m }: MessageEvent<ToWorker>) => {
  switch (m.t) {
    case "want":
      space = m.space;
      wants = m.list;
      cacheOnly = m.cacheOnly;
      done.clear();
      wanted = new Set(wants.map(variant));
      sendMicros();
      pump();
      break;
    case "blob": {
      const h = (["xl", "m", "sm"] as const).map((s) => key(m, s)).find((x) => store?.has(x));
      const bytes = h === undefined ? null : store!.get(h);
      post({ t: "reply", id: m.id, value: bytes && new Blob([bytes]) });
      break;
    }
    case "cover":
      post({ t: "reply", id: m.id, value: await cover(m.space, m).catch(() => null) });
      break;
    case "covers":
      await ready;
      store?.pinOnly(new Set(m.list.flatMap((p) => (["m", "xl"] as const).map((s) => key(p, s)))));
      break;
    case "limit":
      limit = m.bytes;
      store?.setCap(Math.min(limit, quota));
      break;
    case "stats":
      post({
        t: "reply",
        id: m.id,
        value: { persistent: !!store, count: 0, bytes: 0, cap: limit, ...store?.stats(), diskHits, netHits },
      });
      break;
    case "clear":
      store?.clear(m.all);
      failed.clear();
      done.clear();
      warmed.clear();
      post({ t: "reply", id: m.id, value: true });
      break;
  }
};

// Failed thumbnails become due again after a while, even if nobody scrolls.
setInterval(() => wants.length && pump(), 5_000);

void openStore();
