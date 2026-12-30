import test from "node:test";
import assert from "node:assert/strict";
import { Busy, Gate } from "../server/gate.ts";

const setup = () => {
  const clock = { t: 1000 };
  const gate = new Gate({ max: 5, slow: 800, pause: 5000, maxPause: 60000, now: () => clock.t });
  const take = (ms: number) => gate.run(async () => void (clock.t += ms), { failed: () => true });
  const fail = () => gate.run(async () => { clock.t += 10; throw new Error("timeout"); }, { failed: () => true }).catch((e) => e);
  return { clock, gate, take, fail };
};
const tick = () => new Promise((r) => setImmediate(r));

test("speeds up while the NAS is quick, but never past the cap", async () => {
  const { gate, take } = setup();
  for (let i = 0; i < 300; i++) await take(50);
  assert.equal(gate.limit, 5);
});
test("backs off to one request when answers turn slow", async () => {
  const { gate, take } = setup();
  for (let i = 0; i < 300; i++) await take(50);
  for (let i = 0; i < 4; i++) await take(2000);
  assert.equal(gate.limit, 1);
});
test("stops after a timeout, for longer each time, then recovers", async () => {
  const { clock, gate, take, fail } = setup();
  await fail();
  await assert.rejects(take(1), Busy);
  clock.t += 5001;
  await fail();
  clock.t += 5001;
  await assert.rejects(take(1), Busy);
  clock.t += 5000;
  await take(50);
  assert.equal(gate.paused, false);
});
test("never exceeds the limit, and urgent work goes first", async () => {
  const { gate } = setup();
  const release: (() => void)[] = [];
  const order: string[] = [];
  let running = 0;
  let peak = 0;
  const job = (n: string, urgent = false) =>
    gate.run(async () => {
      order.push(n);
      peak = Math.max(peak, ++running);
      await new Promise<void>((r) => release.push(r));
      running--;
    }, { urgent, failed: () => true });
  const all = [job("a"), job("b"), job("c"), job("d"), job("view", true)];
  await tick();
  while (release.length) {
    release.shift()!();
    await tick();
  }
  await Promise.all(all);
  assert.equal(peak, 2);
  assert.deepEqual(order.slice(0, 3), ["a", "b", "view"]);
  assert.equal(gate.active, 0);
});
test("queued work that is no longer wanted never reaches the NAS", async () => {
  const { gate } = setup();
  const release: (() => void)[] = [];
  const hold = () => gate.run(() => new Promise<void>((r) => release.push(r)), { failed: () => true });
  const held = [hold(), hold()];
  const ac = new AbortController();
  let ran = false;
  const stale = gate.run(async () => void (ran = true), { signal: ac.signal, failed: () => true });
  ac.abort();
  release.forEach((r) => r());
  await Promise.all(held);
  await assert.rejects(stale, Busy);
  assert.equal(ran, false);
  assert.equal(gate.active, 0);
});
