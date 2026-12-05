// Seed data — only inserted when settings.seed_done is absent, so
// re-running migrations on a real DB never duplicates rows.

// Module scope in workerd is evaluated before the isolate clock is set, so a
// top-level `new Date()` yields the epoch. Everything below is computed lazily.
const now = () => new Date().toISOString();
const ago = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
const ahead = (minutes) => new Date(Date.now() + minutes * 60000).toISOString();
const agoDays = (days) => ago(days * 1440);
const minAgo = (minutes) => ago(minutes);

// 3 sources — one healthy, one stale (fail streak), one paused. Plain numbers
// only (no ago() calls) because module scope runs before the isolate clock is
// set; the loop below turns them into timestamps.
const SEED_SOURCES = [
  // handle, peer_id, active, poll_minutes, visibility, fail_streak, polled_min_ago, created_min_ago
  ["nightly_mood", 100200300, 1, 15, "public", 0, 4, 0],
  ["yangon_streets", 100200301, 1, 30, "friend_list", 4, 300, 4320],
  ["old_archive", 100200302, 0, 60, "public", 0, null, 12960],
];

export async function seedIfNeeded(db) {
  const done = await db
    .prepare("SELECT value FROM settings WHERE key = 'seed_done'")
    .first();
  if (done) return false;

  const stmts = [];

  for (const [handle, peerId, active, pollMinutes, visibility, streak, polled, created] of SEED_SOURCES) {
    stmts.push(
      db.prepare(
        `INSERT INTO sources (telegram_username, peer_id, active, poll_minutes, visibility, fail_streak, last_polled_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        handle, peerId, active, pollMinutes, visibility, streak,
        polled === null ? null : ago(polled), minAgo(created),
      ),
    );
  }

  stmts.push(
    db.prepare(
      `INSERT INTO pools (name, source_id, created_at) VALUES (?, 1, ?)`,
    ).bind("mood", now()),
  );
  stmts.push(
    db.prepare(
      `INSERT INTO pools (name, source_id, created_at) VALUES (?, 2, ?)`,
    ).bind("streets", now()),
  );

  stmts.push(
    db.prepare(
      `INSERT INTO uploaders (label, tg_user_id, status, cooldown_days, created_at)
       VALUES (?, ?, 'active', 7, ?)`,
    ).bind("acct-alpha", 900001001, now()),
  );
  stmts.push(
    db.prepare(
      `INSERT INTO uploaders (label, tg_user_id, status, cooldown_days, created_at)
       VALUES (?, ?, 'cooldown', 3, ?)`,
    ).bind("acct-beta", 900001002, now()),
  );

  stmts.push(
    db.prepare(`INSERT INTO uploader_pools (uploader_id, pool_id, weight) VALUES (1, 1, 3)`),
  );
  stmts.push(
    db.prepare(`INSERT INTO uploader_pools (uploader_id, pool_id, weight) VALUES (2, 2, 1)`),
  );

  stmts.push(
    db.prepare(
      `INSERT INTO schedules (uploader_id, times_local_json, tz, posts_per_day, jitter_seconds, mode, active, next_run_at)
       VALUES (1, ?, 'Asia/Yangon', 2, 300, 'approve', 1, ?)`,
    ).bind(JSON.stringify(["09:30", "20:00"]), ahead(120)),
  );

  // ~12 stories spread over the two active sources. Keys follow the real
  // ingest layout (`<username>/<story_id>.<ext>`) so the shape matches what a
  // download writes — only the bytes themselves are missing until one runs.
  const kinds = [
    ["video", 1080, 1920, 12.4, 2_400_000],
    ["photo", 1080, 1920, null, 380_000],
    ["video", 1080, 1920, 7.1, 1_300_000],
  ];
  // Derive the key prefix from the declarations above rather than querying —
  // the source INSERTs are only batched later, so a SELECT here would be empty
  // on a first seed.
  const handles = {};
  SEED_SOURCES.forEach((row, i) => {
    handles[i + 1] = row[0].toLowerCase();
  });
  for (let i = 0; i < 12; i++) {
    const sourceId = i < 8 ? 1 : 2;
    const [mediaType, w, h, dur, size] = kinds[i % kinds.length];
    const storyId = 1000 + i;
    const r2Key = `${handles[sourceId]}/${storyId}.${mediaType === "video" ? "mp4" : "jpg"}`;
    stmts.push(
      db.prepare(
        `INSERT INTO stories (source_id, story_id, media_type, r2_key, width, height, duration, size_bytes, caption, captured_at, expires_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready')`,
      ).bind(
        sourceId, storyId, mediaType, r2Key, w, h, dur, size,
        `seed #${storyId}`, ago(60 * (i + 1)), ahead(1440 - 60 * (i + 1)),
      ),
    );
  }

  // A few queue rows: one stalled pending (35 min old), one approved, one failed.
  stmts.push(
    db.prepare(
      `INSERT INTO posts (uploader_id, story_id, scheduled_for, status, attempts, created_at)
       VALUES (1, 1, ?, 'pending', 0, ?)`,
    ).bind(ago(35), ago(40)),
  );
  stmts.push(
    db.prepare(
      `INSERT INTO posts (uploader_id, story_id, scheduled_for, status, attempts, created_at)
       VALUES (2, 9, ?, 'pending', 0, ?)`,
    ).bind(ahead(90), now()),
  );
  stmts.push(
    db.prepare(
      `INSERT INTO posts (uploader_id, story_id, scheduled_for, status, attempts, error, created_at)
       VALUES (1, 3, ?, 'failed', 2, 'sendVideo: FILE_PART_INVALID', ?)`,
    ).bind(ago(180), ago(200)),
  );

  stmts.push(
    db.prepare(`INSERT INTO runs (kind, ref_id, status, detail, started_at, finished_at) VALUES ('download', 1, 'success', 'story 1000 downloaded', ?, ?)`)
      .bind(ago(70), ago(66)),
  );
  stmts.push(
    db.prepare(`INSERT INTO runs (kind, ref_id, status, detail, started_at, finished_at) VALUES ('download', 3, 'failed', 'Telegram: STORY_EXPIRED', ?, ?)`)
      .bind(ago(200), ago(198)),
  );

  stmts.push(
    db.prepare(`INSERT INTO settings (key, value) VALUES ('seed_done', ?)`).bind(now()),
  );

  await db.batch(stmts);
  return true;
}
