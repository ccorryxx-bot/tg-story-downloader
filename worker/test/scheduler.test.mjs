// Run:  node --test worker/test/
import test from "node:test";
import assert from "node:assert/strict";
import { dayTarget, slotPlan, nextSlotMs } from "../src/scheduler.js";

const TZ = "Asia/Yangon"; // UTC+6:30, no DST
const yangon = (iso) => Date.parse(`${iso}+06:30`);

test("dayTarget: fixed when min = max", () => {
  for (let d = 1; d <= 28; d++) assert.equal(dayTarget({ id: 1, posts_min: 3, posts_max: 3 }, 2026, 12, d), 3);
});

test("dayTarget: random stays inside [min, max], hits both ends, is stable per day", () => {
  const sc = { id: 7, posts_min: 2, posts_max: 3 };
  const seen = new Set();
  for (let d = 1; d <= 28; d++) {
    const n = dayTarget(sc, 2026, 12, d);
    assert.ok(n === 2 || n === 3, `got ${n}`);
    assert.equal(n, dayTarget(sc, 2026, 12, d), "same day must give the same number");
    seen.add(n);
  }
  assert.deepEqual([...seen].sort(), [2, 3]);
});

test("dayTarget: schedules differ, bad values are clamped", () => {
  const a = Array.from({ length: 30 }, (_, i) => dayTarget({ id: 1, posts_min: 1, posts_max: 5 }, 2026, 12, i + 1));
  const b = Array.from({ length: 30 }, (_, i) => dayTarget({ id: 2, posts_min: 1, posts_max: 5 }, 2026, 12, i + 1));
  assert.notDeepEqual(a, b);
  assert.ok(a.every((n) => n >= 1 && n <= 5));
  assert.equal(dayTarget({ id: 1, posts_min: 0, posts_max: 0 }, 2026, 12, 1), 1);
  assert.equal(dayTarget({ id: 1, posts_min: 4, posts_max: 2 }, 2026, 12, 1), 4);
});

test("slotPlan: single 9 PM slot, due a few minutes late (jitter)", () => {
  const due = yangon("2026-12-07T21:03:00");
  const p = slotPlan(["21:00"], TZ, due);
  assert.deepEqual([p.y, p.m, p.d], [2026, 12, 7]);
  assert.equal(p.slotsLeft, 1);
  assert.equal(p.dayStartMs, yangon("2026-12-07T00:00:00"));
  assert.equal(p.dayEndMs, yangon("2026-12-08T00:00:00"));
});

test("slotPlan: slotsLeft counts the current slot and the ones after it", () => {
  const times = ["09:00", "15:00", "21:00"];
  assert.equal(slotPlan(times, TZ, yangon("2026-12-07T09:02:00")).slotsLeft, 3);
  assert.equal(slotPlan(times, TZ, yangon("2026-12-07T15:00:30")).slotsLeft, 2);
  assert.equal(slotPlan(times, TZ, yangon("2026-12-07T21:04:00")).slotsLeft, 1);
});

test("slotPlan: jitter that crosses midnight still belongs to the slot's own day", () => {
  const p = slotPlan(["23:58"], TZ, yangon("2026-12-08T00:03:00"));
  assert.deepEqual([p.y, p.m, p.d], [2026, 12, 7]);
  assert.equal(p.dayEndMs, yangon("2026-12-08T00:00:00"));
});

test("slotPlan: month/year rollover day bounds", () => {
  const p = slotPlan(["21:00"], TZ, yangon("2026-12-31T21:01:00"));
  assert.equal(p.dayEndMs, yangon("2027-01-01T00:00:00"));
});

// The scheduler asks each slot for ceil(remaining / slotsLeft) stories.
function share(total, slots) {
  const out = [];
  let remaining = total;
  for (let left = slots; left >= 1; left--) {
    const n = Math.min(remaining, Math.ceil(remaining / left));
    out.push(n);
    remaining -= n;
  }
  return out;
}
test("sharing the day's stories across slots", () => {
  assert.deepEqual(share(3, 1), [3]);
  assert.deepEqual(share(3, 2), [2, 1]);
  assert.deepEqual(share(2, 3), [1, 1, 0]);
  assert.deepEqual(share(5, 3), [2, 2, 1]);
});

test("nextSlotMs still finds tonight's 9 PM", () => {
  const after = yangon("2026-12-07T10:00:00");
  assert.equal(nextSlotMs(["21:00"], TZ, after), yangon("2026-12-07T21:00:00"));
  assert.equal(nextSlotMs(["21:00"], TZ, yangon("2026-12-07T21:00:00")), yangon("2026-12-08T21:00:00"));
});
