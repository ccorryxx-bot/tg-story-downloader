import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { uploadNow } from "../src/scheduler.js";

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

test("uploadNow queues the daily count once; a second click is refused", async () => {
  const x = d1();
  x.db.exec(`
    INSERT INTO sources (id, telegram_username) VALUES (1, 'old');
    INSERT INTO pools (id, name, source_id) VALUES (1, '@old', 1);
    INSERT INTO uploaders (id, label, status, session_ok) VALUES (1, 'uploader', 'active', 1);
    INSERT INTO uploader_pools (uploader_id, pool_id) VALUES (1, 1);
    INSERT INTO schedules (id, uploader_id, times_local_json, tz, posts_min, posts_max) VALUES (1, 1, '["18:00"]', 'Asia/Yangon', 3, 3);
  `);
  for (let i = 1; i <= 5; i++) x.db.exec(`INSERT INTO stories (source_id, story_id, r2_key, status) VALUES (1, ${i}, 'k${i}', 'stored')`);
  assert.deepEqual(await uploadNow(x, 1), { queued: 3, want: 3 });
  assert.ok((await uploadNow(x, 1)).error);
  assert.equal(x.db.prepare("SELECT COUNT(DISTINCT story_id) n FROM posts WHERE status = 'approved'").get().n, 3);
});
