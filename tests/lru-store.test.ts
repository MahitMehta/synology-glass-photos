import test from "node:test";
import assert from "node:assert/strict";
import { hash, LruStore, type SyncHandle } from "../lib/client/lru-store.ts";

class Mem implements SyncHandle {
  b = new Uint8Array(0);
  read(buf: ArrayBufferView, o?: { at: number }) {
    const s = this.b.subarray(o?.at ?? 0, (o?.at ?? 0) + buf.byteLength);
    new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).set(s);
    return s.length;
  }
  write(buf: ArrayBufferView, o?: { at: number }) {
    const at = o?.at ?? 0;
    if (at + buf.byteLength > this.b.length) {
      const n = new Uint8Array(at + buf.byteLength);
      n.set(this.b);
      this.b = n;
    }
    this.b.set(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), at);
    return buf.byteLength;
  }
  getSize() { return this.b.length; }
  truncate(n: number) { this.b = this.b.slice(0, n); }
  flush() {}
  close() {}
}
const fill = (n: number, v: number) => new Uint8Array(n).fill(v);
const micro = (v: number) => fill(300, v);
const files = () => [new Mem(), new Mem()] as const;
const k = (i: number | string) => hash(`k${i}`);

test("round-trips, survives reopening, and keeps use order across restarts", () => {
  const [d, x] = files();
  const a = new LruStore(d, x, 1e6);
  for (let i = 0; i < 50; i++) a.put(k(i), fill(100 + i, i), micro(i));
  a.get(k(0));
  a.flush();
  const b = new LruStore(d, x, 1e6);
  for (let i = 0; i < 50; i++) assert.deepEqual(new Uint8Array(b.micro(k(i))!), micro(i));
  b.setCap(49 * 324 + 5000);
  assert.ok(b.has(k(0)), "recently used should outlive older entries");
  assert.ok(!b.has(k(1)));
});
test("evicts the least recently used, not the oldest", () => {
  const s = new LruStore(...files(), 20_000);
  for (let i = 0; i < 200; i++) {
    s.put(k(i), fill(500, i), micro(i));
    if (i) assert.ok(s.get(k(0)), `k0 lost at ${i}`);
  }
  assert.ok(!s.has(k(1)));
  assert.ok(s.has(k(199)));
});
test("pinned entries survive everything until unpinned", () => {
  const s = new LruStore(...files(), 20_000);
  s.put(k("cover"), fill(700, 7), micro(7), true);
  for (let i = 0; i < 300; i++) s.put(k(i), fill(400 + (i % 9) * 40, i), micro(i));
  s.clear(false);
  s.setCap(5000);
  assert.deepEqual(new Uint8Array(s.get(k("cover"))!), fill(700, 7));
  s.pinOnly(new Set());
  for (let i = 0; i < 50; i++) s.put(k(i), fill(400, i), micro(i));
  assert.ok(!s.has(k("cover")));
});
test("lowering the limit shrinks the file and keeps the newest", () => {
  const [d, x] = files();
  const s = new LruStore(d, x, 1e6);
  for (let i = 0; i < 400; i++) s.put(k(i), fill(1000, i), micro(i));
  s.setCap(250_000);
  assert.ok(d.getSize() + x.getSize() <= 250_000, `${d.getSize() + x.getSize()}`);
  assert.ok(s.has(k(399)) && !s.has(k(0)));
  for (let i = 0; i < 400; i++) { const b = s.get(k(i)); if (b) assert.equal(b[0], i & 255); }
});
test("random use never breaks the budget or returns the wrong photo", () => {
  const [d, x] = files();
  const cap = 60_000;
  let s = new LruStore(d, x, cap);
  let seed = 5;
  const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  for (let n = 0; n < 20_000; n++) {
    const i = rnd(300);
    const r = rnd(100);
    if (r < 45) s.put(k(i), fill(50 + rnd(1500), i), micro(i), r < 2);
    else if (r < 95) { const b = s.get(k(i)); if (b) assert.ok(b.every((v) => v === (i & 255)), `wrong bytes for ${i}`); }
    else if (r < 98) s.delete(k(i));
    else if (r === 98) s.pinOnly(new Set([k(rnd(300)), k(rnd(300))]));
    else { s.flush(); s = new LruStore(d, x, cap); }
    assert.ok(s.stats().bytes <= cap, `over budget at ${n}`);
  }
});
test("a stale position is detected instead of showing another photo", () => {
  const [d, x] = files();
  const s = new LruStore(d, x, 1e6);
  s.put(k(1), fill(100, 1), micro(1));
  d.write(fill(8, 9), { at: 0 });
  assert.equal(s.get(k(1)), null);
  assert.ok(!s.has(k(1)));
});
test("hash has no collisions across a large library", () => {
  const seen = new Set<number>();
  for (let i = 0; i < 300_000; i++) seen.add(hash(`${i}/${i}_17${i}/sm`));
  assert.equal(seen.size, 300_000);
});
