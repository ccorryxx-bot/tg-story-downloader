import test from "node:test";
import assert from "node:assert/strict";
import { isLiveRun, hasActiveRun } from "../src/github.js";

const now = Date.parse("2026-12-09T00:00:00Z");

test("a recent run is live, a ghost is not", () => {
  assert.equal(isLiveRun({ created_at: "2026-12-08T23:50:00Z" }, now), true);
  assert.equal(isLiveRun({ created_at: "2026-12-07T19:15:02Z" }, now), false);
});

test("hasActiveRun ignores a stale queued run", async (t) => {
  t.mock.method(globalThis, "fetch", async () => ({
    ok: true,
    json: async () => ({ total_count: 1, workflow_runs: [{ created_at: "2020-01-01T00:00:00Z" }] }),
  }));
  assert.equal(await hasActiveRun({ GH_PAT: "x", GITHUB_REPO: "a/b" }), false);
});
