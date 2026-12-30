import test from "node:test";
import assert from "node:assert/strict";
import { buildLayout, hitTest, rangesIn, rectOf, sectionOf, toMonths } from "../lib/layout.ts";

const days = [
  { y: 2026, m: 12, d: 29, n: 7 },
  { y: 2026, m: 12, d: 2, n: 4 },
  { y: 2026, m: 11, d: 30, n: 0 },
  { y: 2026, m: 10, d: 1, n: 1 },
  { y: 2025, m: 10, d: 9, n: 30 },
];
const l = buildLayout(toMonths(days), 1000, 200, 50);

test("groups days into months with contiguous indexes", () => {
  assert.deepEqual(l.sections.map((s) => [s.key, s.start, s.count]), [["2026-12", 0, 11], ["2026-10", 11, 1], ["2025-10", 12, 30]]);
  assert.equal(l.total, 42);
});
test("month signature reflects day counts", () => {
  const moved = toMonths([{ ...days[0], n: 6 }, { ...days[1], n: 5 }]);
  assert.equal(moved[0].count, 11);
  assert.notEqual(moved[0].sig, l.sections[0].sig);
});
test("hitTest inverts rectOf for every item", () => {
  for (let i = 0; i < l.total; i++) {
    const r = rectOf(l, i);
    assert.equal(hitTest(l, r.x + r.size / 2, r.y + r.size / 2), i);
  }
});
test("hitTest misses headers and empty trailing cells", () => {
  assert.equal(hitTest(l, 10, l.sections[0].top + 5), -1);
  const r = rectOf(l, 11);
  assert.equal(hitTest(l, r.x + r.size * 2, r.y + 5), -1);
});
test("rangesIn matches brute force at every scroll position", () => {
  for (let y = 0; y < l.height; y += 13) {
    const got = new Set(rangesIn(l, y, y + 300).flatMap(([a, b]) => Array.from({ length: b - a }, (_, i) => a + i)));
    for (let i = 0; i < l.total; i++) {
      const r = rectOf(l, i);
      if (r.y + r.size > y && r.y < y + 300) assert.ok(got.has(i), `missing ${i} at ${y}`);
    }
  }
});
test("handles an empty library and bounds", () => {
  const e = buildLayout([], 1000, 200);
  assert.deepEqual(rangesIn(e, 0, 500), []);
  assert.equal(hitTest(e, 5, 5), -1);
  assert.equal(sectionOf(l, 41), 2);
});
