import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleApi } from "../src/api.js";

// Same in-memory D1 shim as upload_now.test.mjs.
function d1() {
  const db = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of readdirSync(dir).sort()) db.exec(readFileSync(new URL(f, dir), "utf8"));
  const prepare = (sql) => {
    let args = [];
    const st = {
      bind: (...a) => ((args = a), st),
      first: async () => db.prepare(sql).get(...args) ?? null,
      run: async () => {
        const r = db.prepare(sql).run(...args);
        return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
      },
    };
    return st;
  };
  return { db, prepare };
}

async function meta(x, id) {
  const url = new URL(`https://worker.example/api/ingest/story/${id}/meta`);
  return handleApi(new Request(url), url, { DB: x });
}

test("story meta returns the stored caption untouched (filtering is the runner's job)", async () => {
  const x = d1();
  x.db.exec("INSERT INTO sources (id, telegram_username) VALUES (1, 'kira')");
  const dirty = "@username | https://xxxxx.example | 09123456789";
  x.db
    .prepare("INSERT INTO stories (source_id, story_id, media_type, r2_key, caption, status) VALUES (1, 101, 'video', 'k.mp4', ?, 'stored')")
    .run(dirty);
  x.db
    .prepare("INSERT INTO stories (source_id, story_id, media_type, r2_key, caption, status) VALUES (1, 102, 'photo', 'k.jpg', NULL, 'stored')")
    .run();

  const res1 = await meta(x, 1);
  assert.equal(res1.status, 200);
  assert.deepEqual(await res1.json(), { caption: dirty, media_type: "video" });

  const res2 = await meta(x, 2);
  assert.deepEqual(await res2.json(), { caption: "", media_type: "photo" });

  // The stored row still holds the dirty caption exactly as captured.
  assert.equal(x.db.prepare("SELECT caption FROM stories WHERE id = 1").get().caption, dirty);
});

test("story meta 404s for a missing story", async () => {
  const x = d1();
  await assert.rejects(meta(x, 999), (e) => e.status === 404);
});
