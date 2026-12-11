// Dashboard JSON API. Every route is auth-gated by the caller (router).

import { HttpError, json, bad, notFound, pick, str, int, oneOf, bool01, idFromParam, HHMM_RE, USERNAME_RE } from "./http.js";
import { seedIfNeeded } from "./seed.js";
import { dispatchDownload, dispatchPost, dispatchSync } from "./github.js";
import { notifyAdmin } from "./bot.js";
import { uploadNow } from "./scheduler.js";

function nowIso() {
  return new Date().toISOString();
}

async function one(db, sql, ...params) {
  const row = await db.prepare(sql).bind(...params).first();
  if (!row) throw notFound();
  return row;
}

export async function handleApi(request, url, env) {
  const db = env.DB;
  const path = url.pathname.replace(/\/+$/, "") || "/api";
  const method = request.method;

  if (path === "/api/session") {
    return json({ mode: env.AUTH_MODE || "open", dispatchEnabled: env.DISPATCH_ENABLED === "true" });
  }

  // The downloader asks which story ids are already in R2 so it fetches only new ones.
  const ingestKnown = path.match(/^\/api\/ingest\/source\/(\d+)\/known$/);
  if (ingestKnown) {
    if (method !== "GET") return methodNotAllowed(method);
    const rows = await db
      .prepare("SELECT story_id FROM stories WHERE source_id = ? AND status = 'stored'")
      .bind(idFromParam(ingestKnown[1]))
      .all();
    return json({ ids: rows.results.map((r) => r.story_id) });
  }

  // The downloader reports the source's Telegram name every run, even when nothing is new.
  const ingestName = path.match(/^\/api\/ingest\/source\/(\d+)\/name$/);
  if (ingestName) {
    if (method !== "POST") return methodNotAllowed(method);
    return ingestSourceName(db, request, idFromParam(ingestName[1]));
  }

  // The downloader reports what a whole-account run saw, so Sources can say "up to date".
  const ingestSync = path.match(/^\/api\/ingest\/source\/(\d+)\/sync$/);
  if (ingestSync) {
    if (method !== "POST") return methodNotAllowed(method);
    return ingestSourceSync(db, request, idFromParam(ingestSync[1]));
  }

  // The runner reports its lifecycle (running -> done | failed) for the Sources page.
  const ingestRun = path.match(/^\/api\/ingest\/source\/(\d+)\/run$/);
  if (ingestRun) {
    if (method !== "POST") return methodNotAllowed(method);
    return ingestSourceRun(db, request, idFromParam(ingestRun[1]));
  }

  const ingest = path.match(/^\/api\/ingest\/source\/(\d+)$/);
  if (ingest) {
    if (method !== "POST") return methodNotAllowed(method);
    return ingestStory(db, env, request, url, idFromParam(ingest[1]));
  }

  // The post runner fetches the stored caption here (never via workflow
  // inputs, which are visible in Actions run metadata).
  const ingestMeta = path.match(/^\/api\/ingest\/story\/(\d+)\/meta$/);
  if (ingestMeta) {
    if (method !== "GET") return methodNotAllowed(method);
    return ingestStoryMeta(db, idFromParam(ingestMeta[1]));
  }

  // The upload runner pulls the stored media and reports the outcome back.
  const ingestStoryMatch = path.match(/^\/api\/ingest\/story\/(\d+)$/);
  if (ingestStoryMatch) {
    if (method !== "GET") return methodNotAllowed(method);
    return ingestStoryMedia(env, idFromParam(ingestStoryMatch[1]));
  }

  const ingestPost = path.match(/^\/api\/ingest\/post\/(\d+)$/);
  if (ingestPost) {
    if (method !== "POST") return methodNotAllowed(method);
    return ingestPostResult(db, env, request, idFromParam(ingestPost[1]));
  }

  // The sync runner reports which accounts live in the UPLOADER_SESSIONS secret.
  if (path === "/api/ingest/uploaders") {
    if (method !== "POST") return methodNotAllowed(method);
    return ingestUploaders(db, request);
  }

  await seedIfNeeded(db);

  if (path === "/api/stats") return stats(db);

  if (path === "/api/uploaders/sync") {
    if (method !== "POST") return methodNotAllowed(method);
    return uploadersSync(db, env);
  }

  const m = path.match(/^\/api\/(sources|pools|uploaders|schedules)(?:\/(\d+)(\/\w+)?)?$/);
  if (m) {
    const [, resource, rawId, sub] = m;
    const routes = { sources: sourcesRoute, pools: poolsRoute, uploaders: uploadersRoute, schedules: schedulesRoute };

    if (!rawId) {
      if (method === "GET") return routes[resource](db, env);
      if (method === "POST") return routes[resource](db, env, null, "post", request);
      return methodNotAllowed(method);
    }

    const id = idFromParam(rawId);
    if (sub) {
      if (method !== "POST" && method !== "PUT") return methodNotAllowed(method);
      if (resource === "sources" && sub === "/download") return sourceDownload(db, env, id);
      return subRoute(db, env, request, resource, id, sub.slice(1));
    }
    if (method === "PATCH") return routes[resource](db, env, id, "patch", request);
    if (method === "DELETE") return routes[resource](db, env, id, "delete");
    if (method === "GET") return routes[resource](db, env, id, "get");
    return methodNotAllowed(method);
  }

  if (path === "/api/posts") {
    if (method === "GET") return posts(db, url);
    return methodNotAllowed(method);
  }

  const pm = path.match(/^\/api\/posts\/(\d+)\/(post-now|retry|skip)$/);
  if (pm) {
    if (method !== "POST") return methodNotAllowed(method);
    return postAction(db, env, idFromParam(pm[1]), pm[2]);
  }

  if (path === "/api/runs") {
    if (method === "GET") return runs(db);
    return methodNotAllowed(method);
  }

  throw notFound("Unknown API route");
}

function methodNotAllowed(method) {
  return json({ error: `Method ${method} not allowed` }, 405);
}

// POST /api/sources/:id/download — pull this source's stories now.
// A queued/running row older than this is stale (job timeout is 20 min): a lost runner
// must never block Download now for good.
const RUN_STALE_MS = 25 * 60 * 1000;

function runActive(source) {
  if (source.run_state !== "queued" && source.run_state !== "running") return false;
  const t = Date.parse(source.run_started_at);
  return Number.isFinite(t) && Date.now() - t < RUN_STALE_MS;
}

async function sourceDownload(db, env, id, opts = {}) {
  const source = await one(db, "SELECT * FROM sources WHERE id = ?", id);
  if (!source) return notFound("source not found");
  // Never stack a second run on a source that is still queued/downloading.
  if (runActive(source)) {
    const what = source.run_state === "running" ? "downloading" : "queued";
    return json({ ok: true, dispatch: { ok: false, detail: `@${source.telegram_username} is already ${what}` } });
  }
  const result = await dispatchDownload(env, {
    storyLink: `https://t.me/${source.telegram_username}`,
    chatId: String(env.ADMIN_ID || "").trim(),
    kind: "download-source",
    refId: id,
    peerId: source.peer_id,
    quiet: opts.quiet === true,
  });
  const status = result.ok ? "dispatched" : result.queued ? "queued" : "failed";
  await db.prepare("INSERT INTO runs (kind, ref_id, status, detail, started_at) VALUES ('download-source', ?, ?, ?, ?)")
    .bind(id, status, result.detail, nowIso())
    .run();
  await db.prepare("UPDATE sources SET last_polled_at = ? WHERE id = ?").bind(nowIso(), id).run();
  if (result.ok) {
    await db
      .prepare("UPDATE sources SET run_state = 'queued', run_detail = NULL, run_started_at = ?, run_finished_at = NULL WHERE id = ?")
      .bind(nowIso(), id)
      .run();
  } else if (!result.queued) {
    // dispatch itself failed (GitHub/secret problem): nothing will run, say so
    await db
      .prepare("UPDATE sources SET run_state = 'failed', run_detail = ?, run_started_at = ?, run_finished_at = ? WHERE id = ?")
      .bind(String(result.detail || "dispatch failed").slice(0, 200), nowIso(), nowIso(), id)
      .run();
  }
  if (result.queued) {
    await notifyAdmin(env, `⚪ Dashboard: download requested for @${source.telegram_username} (workflow dispatch is off).`);
  }
  return json({ ok: true, dispatch: result });
}

// POST /api/ingest/source/:id — the Actions runner pushes one downloaded file.
// Raw body is the media; metadata rides in the query string. Auth is
// X-Ingest-Secret (checked by the router), not the dashboard cookie.
const INGEST_MAX_BYTES = 100 * 1024 * 1024;
const MEDIA_EXT = { video: "mp4", photo: "jpg" };

async function ingestSourceName(db, request, id) {
  let body = null;
  try {
    body = await request.json();
  } catch {
    return bad("Body must be JSON, e.g. {\"name\":\"Cristiano Ronaldo\"}");
  }
  const name = str(body && body.name, "name", { max: 120 });
  const peerId = body && body.peer_id ? int(body.peer_id, "peer_id", { min: 1 }) : null;
  if (!name && !peerId) return json({ ok: true, updated: 0 });
  // peer_id is trust-on-first-use: the runner never overwrites a stored one.
  const res = await db
    .prepare("UPDATE sources SET display_name = COALESCE(?, display_name), peer_id = COALESCE(peer_id, ?) WHERE id = ?")
    .bind(name || null, peerId, id)
    .run();
  return json({ ok: true, updated: res.meta.changes || 0 });
}

// POST /api/ingest/source/:id/sync {seen, new, missing} — outcome of one whole-account run.
// missing > 0 means some visible stories failed to store; 0 means the source is up to date.
async function ingestSourceSync(db, request, id) {
  let body = null;
  try {
    body = await request.json();
  } catch {
    return bad("Body must be JSON, e.g. {\"seen\":61,\"new\":0,\"missing\":0}");
  }
  const seen = int(body && body.seen, "seen", { required: true, min: 0, max: 100000 });
  const fresh = int(body && body.new, "new", { min: 0, max: 100000 }) ?? 0;
  const missing = int(body && body.missing, "missing", { min: 0, max: 100000 }) ?? 0;
  const res = await db
    .prepare("UPDATE sources SET last_seen_count = ?, last_new_count = ?, last_missing_count = ?, last_synced_at = ? WHERE id = ?")
    .bind(seen, fresh, missing, nowIso(), id)
    .run();
  return json({ ok: true, updated: res.meta.changes || 0 });
}

// POST /api/ingest/source/:id/run {state: running|done|failed, detail?} — runner lifecycle.
// done resets fail_streak, failed bumps it (the Overview alerts at 3+).
async function ingestSourceRun(db, request, id) {
  let body = null;
  try {
    body = await request.json();
  } catch {
    return bad('Body must be JSON, e.g. {"state":"done","detail":"3 new stories stored"}');
  }
  const state = oneOf(body && body.state, "state", ["running", "done", "failed"]);
  const detail = str(body && body.detail, "detail", { max: 200 }) || null;
  const now = nowIso();
  let res;
  if (state === "running") {
    res = await db
      .prepare("UPDATE sources SET run_state = 'running', run_detail = NULL, run_started_at = ?, run_finished_at = NULL WHERE id = ?")
      .bind(now, id)
      .run();
  } else {
    res = await db
      .prepare(`UPDATE sources SET run_state = ?, run_detail = ?, run_finished_at = ?,
                  fail_streak = CASE WHEN ? = 'failed' THEN COALESCE(fail_streak, 0) + 1 ELSE 0 END
                WHERE id = ?`)
      .bind(state, detail, now, state, id)
      .run();
    if (state === "failed" && body.pause === true) {
      await db.prepare("UPDATE sources SET active = 0 WHERE id = ?").bind(id).run();
    }
  }
  return json({ ok: true, updated: res.meta.changes || 0 });
}

async function ingestStory(db, env, request, url, id) {
  if (!env.MEDIA) throw new HttpError(500, "R2 not bound");
  const source = await one(db, "SELECT id, telegram_username FROM sources WHERE id = ?", id);
  if (!source) return notFound("source not found");

  const q = url.searchParams;
  const storyId = int(q.get("story_id"), "story_id", { required: true, min: 1 });
  const mediaType = oneOf(q.get("media_type") || "photo", "media_type", ["video", "photo"]);
  const caption = str(q.get("caption"), "caption", { max: 1024 }) || null;
  const capturedAt = str(q.get("captured_at"), "captured_at", { max: 40 }) || nowIso();

  const length = Number(request.headers.get("content-length") || 0);
  if (length > INGEST_MAX_BYTES) {
    return json({ error: `file too large (max ${INGEST_MAX_BYTES} bytes)` }, 413);
  }
  if (!request.body) return bad("empty body");

  // Keys are lowercased so a Mixed-Case username still resolves through
  // /media/<key> without any normalisation at read time.
  const folder = (source.telegram_username.replace(/[^a-zA-Z0-9_.-]/g, "") || "source").toLowerCase();
  const key = `${folder}/${storyId}.${MEDIA_EXT[mediaType]}`;
  const contentType = mediaType === "video" ? "video/mp4" : "image/jpeg";

  await env.MEDIA.put(key, request.body, { httpMetadata: { contentType } });
  const stored = length || (await env.MEDIA.head(key))?.size || 0;

  await db
    .prepare(
      `INSERT INTO stories (source_id, story_id, media_type, r2_key, size_bytes, caption, captured_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'stored')
       ON CONFLICT(source_id, story_id) DO UPDATE SET
         media_type = excluded.media_type,
         r2_key = excluded.r2_key,
         size_bytes = excluded.size_bytes,
         caption = excluded.caption,
         captured_at = excluded.captured_at,
         status = 'stored'`,
    )
    .bind(id, storyId, mediaType, key, stored, caption, capturedAt)
    .run();
  await db.prepare("UPDATE sources SET last_polled_at = ? WHERE id = ?").bind(nowIso(), id).run();

  return json({ ok: true, key, size: stored });
}

// GET /api/ingest/story/:id — stream the stored media to the post runner.
async function ingestStoryMedia(env, id) {
  if (!env.MEDIA) throw new HttpError(500, "R2 not bound");
  const story = await one(env.DB, "SELECT r2_key, media_type FROM stories WHERE id = ?", id);
  if (!story) return notFound("story not found");
  if (!story.r2_key) return notFound("story has no media");

  // Local R2 rejects (rather than returning null) on a miss, so treat both
  // as "missing" instead of letting a 500 escape.
  let object = null;
  try {
    object = await env.MEDIA.get(story.r2_key);
  } catch {
    object = null;
  }
  if (!object) throw notFound("media object missing");

  return new Response(object.body, {
    headers: {
      "content-type": object.httpMetadata?.contentType || "application/octet-stream",
      "content-length": String(object.size),
      "cache-control": "no-store",
    },
  });
}

// GET /api/ingest/story/:id/meta — stored caption (+ media type) for the post runner.
// The DB row is returned exactly as stored; the runner posts the caption only
// when it is clean plain text (scripts/caption_filter.py).
async function ingestStoryMeta(db, id) {
  const story = await one(db, "SELECT caption, media_type FROM stories WHERE id = ?", id);
  return json({ caption: story.caption || "", media_type: story.media_type || "photo" });
}

// POST /api/ingest/post/:id — the runner reports the send result.
async function ingestPostResult(db, env, request, id) {
  const post = await one(db, "SELECT id, story_id FROM posts WHERE id = ?", id);
  if (!post) return notFound("post not found");

  let body = {};
  try {
    body = await request.json();
  } catch {
    return bad("invalid JSON body");
  }
  const ok = body.ok === true;
  const error = str(body.error, "error", { max: 500 }) || null;
  const tgStoryId = body.tg_story_id ? int(body.tg_story_id, "tg_story_id", { min: 1 }) : null;

  await db
    .prepare("UPDATE posts SET status = ?, error = ?, tg_story_id = ? WHERE id = ?")
    .bind(ok ? "posted" : "failed", ok ? null : (error || "post failed"), tgStoryId, id)
    .run();

  if (ok) {
    await db.prepare("UPDATE stories SET used_count = used_count + 1, last_used_at = ? WHERE id = ?")
      .bind(nowIso(), post.story_id).run();
  } else {
    await notifyAdmin(env, `❌ Post #${id} failed: ${error || "unknown error"}`);
  }
  return json({ ok: true, status: ok ? "posted" : "failed" });
}

// ── uploader ↔ pool links ────────────────────────────────────────────

// PUT /api/uploaders/:id/pools — replace the uploader's pool links.
async function setUploaderPools(db, request, id) {
  await one(db, "SELECT id FROM uploaders WHERE id = ?", id);
  let body;
  try {
    body = await request.json();
  } catch {
    throw bad("Body must be JSON, e.g. {\"pools\":[1,2]} or {\"pools\":[{\"pool_id\":1,\"weight\":2}]}");
  }
  const raw = Array.isArray(body) ? body : body && body.pools;
  if (!Array.isArray(raw)) throw bad("pools must be an array");
  if (raw.length > 50) throw bad("too many pools (max 50)");

  const links = [];
  for (const entry of raw) {
    const poolId = int(typeof entry === "object" && entry !== null ? entry.pool_id : entry, "pool_id", {
      required: true,
      min: 1,
    });
    const weight = typeof entry === "object" && entry !== null && entry.weight !== undefined
      ? int(entry.weight, "weight", { min: 1, max: 100 })
      : 1;
    if (links.some((l) => l.poolId === poolId)) throw bad(`pool ${poolId} listed twice`);
    await one(db, "SELECT id FROM pools WHERE id = ?", poolId);
    links.push({ poolId, weight });
  }

  const statements = [db.prepare("DELETE FROM uploader_pools WHERE uploader_id = ?").bind(id)];
  for (const link of links) {
    statements.push(
      db.prepare("INSERT INTO uploader_pools (uploader_id, pool_id, weight) VALUES (?, ?, ?)").bind(id, link.poolId, link.weight),
    );
  }
  await db.batch(statements);

  const rows = await db
    .prepare(`SELECT up.pool_id, up.weight, p.name FROM uploader_pools up
              JOIN pools p ON p.id = up.pool_id WHERE up.uploader_id = ? ORDER BY p.name`)
    .bind(id)
    .all();
  return json({ ok: true, items: rows.results });
}

async function subRoute(db, env, request, resource, id, sub) {
  if (resource === "uploaders" && sub === "pools") {
    if (request.method !== "PUT") return methodNotAllowed(request.method);
    return setUploaderPools(db, request, id);
  }
  if (resource === "schedules" && sub === "run") {
    if (request.method !== "POST") return methodNotAllowed(request.method);
    if (env.DISPATCH_ENABLED !== "true") return bad("workflow dispatch is off");
    const out = await uploadNow(db, id);
    return out.error ? bad(out.error) : json({ ok: true, ...out });
  }
  throw notFound(`Unknown sub-route ${resource}/${id}/${sub}`);
}

// ── stats ────────────────────────────────────────────────────────────

async function stats(db) {
  const results = await db.batch([
    db.prepare("SELECT COUNT(*) n FROM sources"),
    db.prepare("SELECT COUNT(*) n FROM sources WHERE active = 1"),
    db.prepare("SELECT COUNT(*) n FROM stories"),
    db.prepare("SELECT COUNT(*) n FROM posts WHERE status = 'pending'"),
    db.prepare("SELECT COUNT(*) n FROM posts WHERE status = 'failed'"),
    db.prepare("SELECT COUNT(*) n FROM uploaders"),
    db.prepare("SELECT COUNT(*) n FROM uploaders WHERE status = 'active'"),
    db.prepare("SELECT COUNT(*) n FROM posts WHERE status = 'pending' AND datetime(scheduled_for) < datetime('now', '-30 minutes')"),
    db.prepare("SELECT COUNT(*) n FROM uploaders WHERE status != 'active'"),
    db.prepare("SELECT id, telegram_username, fail_streak FROM sources WHERE fail_streak >= 3 ORDER BY fail_streak DESC LIMIT 10"),
    db.prepare("SELECT COUNT(*) n FROM runs WHERE datetime(started_at) >= datetime('now', '-1 day')"),
  ]);

  // workerd hands the batch results back as an array whose prototype is not
  // Array.prototype (esbuild's __name shim clobbers it in dev), so index
  // positionally and never rely on array helpers here in the router.
  const count = (i) => (results[i] && results[i].results[0] ? results[i].results[0].n : 0);
  const alerts = [];

  const failing = (results[9] && results[9].results) || [];
  for (const s of failing) {
    alerts.push({ kind: "sources", message: `source @${s.telegram_username} failing (${s.fail_streak}x)` });
  }
  if (count(7) > 0) alerts.push({ kind: "queue", message: `${count(7)} post(s) stalled for over 30 minutes` });
  if (count(8) > 0) alerts.push({ kind: "uploaders", message: `${count(8)} uploader(s) not active` });

  return json({
    counts: {
      sources: count(0),
      sourcesActive: count(1),
      stories: count(2),
      postsPending: count(3),
      postsFailed: count(4),
      uploaders: count(5),
      uploadersActive: count(6),
      runs24h: count(10),
    },
    alerts,
  });
}

async function sourcesRoute(db, env, id, mode, request) {
  if (!id && mode !== "post") {
    const rows = await db
      .prepare(`SELECT s.*, (SELECT COUNT(*) FROM stories st WHERE st.source_id = s.id) AS story_count
                FROM sources s ORDER BY s.active DESC, s.telegram_username LIMIT 100`)
      .all();
    return json({ items: rows.results });
  }

  if (mode === "delete") {
    await one(db, "SELECT id FROM sources WHERE id = ?", id);
    await db.batch([
      // queued posts of this source's stories would point at nothing once the stories are gone
      db.prepare("DELETE FROM posts WHERE story_id IN (SELECT id FROM stories WHERE source_id = ?)").bind(id),
      db.prepare("DELETE FROM stories WHERE source_id = ?").bind(id),
      // a pool is one source's stories, so it goes with the source
      db.prepare("UPDATE schedules SET pool_id = NULL WHERE pool_id IN (SELECT id FROM pools WHERE source_id = ?)").bind(id),
      db.prepare("DELETE FROM uploader_pools WHERE pool_id IN (SELECT id FROM pools WHERE source_id = ?)").bind(id),
      db.prepare("DELETE FROM pools WHERE source_id = ?").bind(id),
      db.prepare("DELETE FROM sources WHERE id = ?").bind(id),
    ]);
    return json({ ok: true });
  }

  if (mode === "get") return json(await one(db, "SELECT * FROM sources WHERE id = ?", id));

  const body = await pick(request, mode, ["telegram_username", "peer_id", "active", "poll_minutes", "visibility"]);
  const sets = [];
  const vals = [];
  if (body.telegram_username !== undefined) {
    sets.push("telegram_username = ?");
    vals.push(str(body.telegram_username, "telegram_username", { required: true, max: 32, pattern: USERNAME_RE }));
  }
  if (body.peer_id !== undefined) {
    sets.push("peer_id = ?");
    vals.push(body.peer_id === null || body.peer_id === "" ? null : int(body.peer_id, "peer_id"));
  }
  if (body.active !== undefined) {
    sets.push("active = ?");
    vals.push(bool01(body.active, "active"));
  }
  if (body.poll_minutes !== undefined) {
    sets.push("poll_minutes = ?");
    vals.push(int(body.poll_minutes, "poll_minutes", { min: 30, max: 1440 }));
  }
  if (body.visibility !== undefined) {
    sets.push("visibility = ?");
    vals.push(str(body.visibility, "visibility", { max: 40 }));
  }

  if (mode === "patch") {
    await one(db, "SELECT id FROM sources WHERE id = ?", id);
    await db.prepare(`UPDATE sources SET ${sets.join(", ")} WHERE id = ?`).bind(...vals, id).run();
    const updated = await db.prepare("SELECT * FROM sources WHERE id = ?").bind(id).first();
    if (body.telegram_username !== undefined && updated) {
      await db.prepare("UPDATE pools SET name = ? WHERE source_id = ?").bind(`@${updated.telegram_username}`, id).run();
    }
    return json(updated);
  }

  if (!sets.includes("telegram_username = ?")) throw bad("telegram_username is required");
  try {
    const res = await db
      .prepare(`INSERT INTO sources (telegram_username, peer_id, active, poll_minutes, visibility, created_at)
                VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(
        body.telegram_username.trim(),
        body.peer_id ? Number(body.peer_id) : null,
        body.active === undefined ? 1 : bool01(body.active, "active"),
        body.poll_minutes ? Number(body.poll_minutes) : 180,
        body.visibility || "public",
        nowIso(),
      )
      .run();
    // every source gets its own pool (1 pool = 1 source account)
    await db
      .prepare("INSERT OR IGNORE INTO pools (name, source_id, created_at) VALUES (?, ?, ?)")
      .bind(`@${body.telegram_username.trim()}`, res.meta.last_row_id, nowIso())
      .run();
    return json(await db.prepare("SELECT * FROM sources WHERE id = ?").bind(res.meta.last_row_id).first(), 201);
  } catch (e) {
    if (String(e.message).includes("UNIQUE")) return bad("That username is already tracked");
    throw e;
  }
}

// ── pools ────────────────────────────────────────────────────────────

async function poolsRoute(db, env, id, mode, request) {
  if (!id && mode !== "post") {
    const rows = await db
      .prepare(`SELECT p.*, s.telegram_username, s.display_name,
                       COALESCE(NULLIF(TRIM(s.display_name), ''), '@' || s.telegram_username, p.name) AS label,
                       (SELECT COUNT(*) FROM stories st WHERE st.source_id = p.source_id AND st.status = 'stored') AS story_count,
                       (SELECT COUNT(*) FROM uploader_pools up WHERE up.pool_id = p.id) AS uploader_count
                FROM pools p LEFT JOIN sources s ON s.id = p.source_id
                ORDER BY label COLLATE NOCASE LIMIT 100`)
      .all();
    return json({ items: rows.results });
  }

  if (mode === "delete") {
    await one(db, "SELECT id FROM pools WHERE id = ?", id);
    await db.batch([
      db.prepare("UPDATE schedules SET pool_id = NULL WHERE pool_id = ?").bind(id),
      db.prepare("DELETE FROM uploader_pools WHERE pool_id = ?").bind(id),
      db.prepare("DELETE FROM pools WHERE id = ?").bind(id),
    ]);
    return json({ ok: true });
  }

  if (mode === "get") return json(await one(db, "SELECT * FROM pools WHERE id = ?", id));

  // A pool is "everything one source account posted": the only input is the
  // source, and the pool is named after it (its label shows the Telegram name).
  const body = await pick(request, mode, ["source_id"]);
  if (body.source_id === undefined || body.source_id === null || body.source_id === "") {
    throw bad("source_id is required — a pool is one source account's stories");
  }
  const sourceId = int(body.source_id, "source_id", { min: 1 });
  const source = await one(db, "SELECT id, telegram_username FROM sources WHERE id = ?", sourceId);
  const name = `@${source.telegram_username}`;
  const exists = "That source already has a pool";

  if (mode === "patch") {
    await one(db, "SELECT id FROM pools WHERE id = ?", id);
    try {
      await db.prepare("UPDATE pools SET name = ?, source_id = ? WHERE id = ?").bind(name, sourceId, id).run();
    } catch (e) {
      if (String(e.message).includes("UNIQUE")) return bad(exists);
      throw e;
    }
    return json(await db.prepare("SELECT * FROM pools WHERE id = ?").bind(id).first());
  }

  try {
    const res = await db
      .prepare("INSERT INTO pools (name, source_id, created_at) VALUES (?, ?, ?)")
      .bind(name, sourceId, nowIso())
      .run();
    return json(await db.prepare("SELECT * FROM pools WHERE id = ?").bind(res.meta.last_row_id).first(), 201);
  } catch (e) {
    if (String(e.message).includes("UNIQUE")) return bad(exists);
    throw e;
  }
}

// ── uploaders ────────────────────────────────────────────────────────

const UPLOADER_STATUSES = ["active", "cooldown", "paused"];
const POST_VISIBILITIES = ["public", "contacts", "close_friends"];
// How long a posted story stays up, in hours (Telegram's own choices).
const STORY_HOURS = [6, 12, 24, 48];

async function uploadersRoute(db, env, id, mode, request) {
  if (!id && mode !== "post") {
    const rows = await db
      .prepare(`SELECT u.*,
                       (SELECT group_concat(p.name, ', ') FROM uploader_pools up JOIN pools p ON p.id = up.pool_id WHERE up.uploader_id = u.id) AS pools,
                       (SELECT group_concat(up.pool_id) FROM uploader_pools up WHERE up.uploader_id = u.id) AS pool_ids
                FROM uploaders u ORDER BY u.label LIMIT 100`)
      .all();
    return json({ items: rows.results });
  }

  if (mode === "delete") {
    await one(db, "SELECT id FROM uploaders WHERE id = ?", id);
    // schedules.uploader_id is a real FOREIGN KEY, so everything that points at
    // the uploader goes first (children before parent, in one batch).
    await db.batch([
      db.prepare("DELETE FROM posts WHERE uploader_id = ?").bind(id),
      db.prepare("DELETE FROM schedules WHERE uploader_id = ?").bind(id),
      db.prepare("DELETE FROM uploader_pools WHERE uploader_id = ?").bind(id),
      db.prepare("DELETE FROM uploaders WHERE id = ?").bind(id),
    ]);
    return json({ ok: true });
  }

  if (mode === "get") return json(await one(db, "SELECT * FROM uploaders WHERE id = ?", id));

  const body = await pick(request, mode, ["label", "tg_user_id", "status", "cooldown_days", "post_visibility", "story_hours"]);
  const sets = [];
  const vals = [];
  if (body.label !== undefined) {
    sets.push("label = ?");
    vals.push(str(body.label, "label", { required: true, max: 60 }));
  }
  if (body.tg_user_id !== undefined) {
    sets.push("tg_user_id = ?");
    vals.push(body.tg_user_id === null || body.tg_user_id === "" ? null : int(body.tg_user_id, "tg_user_id"));
  }
  if (body.status !== undefined) {
    if (!UPLOADER_STATUSES.includes(body.status)) throw bad(`status must be one of: ${UPLOADER_STATUSES.join(", ")}`);
    sets.push("status = ?");
    vals.push(body.status);
  }
  if (body.cooldown_days !== undefined) {
    sets.push("cooldown_days = ?");
    vals.push(int(body.cooldown_days, "cooldown_days", { min: 0, max: 90 }));
  }
  if (body.post_visibility !== undefined) {
    if (!POST_VISIBILITIES.includes(body.post_visibility)) throw bad(`post_visibility must be one of: ${POST_VISIBILITIES.join(", ")}`);
    sets.push("post_visibility = ?");
    vals.push(body.post_visibility);
  }
  if (body.story_hours !== undefined) {
    const hours = Number(body.story_hours);
    if (!STORY_HOURS.includes(hours)) throw bad(`story_hours must be one of: ${STORY_HOURS.join(", ")}`);
    sets.push("story_hours = ?");
    vals.push(hours);
  }

  if (mode === "patch") {
    await one(db, "SELECT id FROM uploaders WHERE id = ?", id);
    await db.prepare(`UPDATE uploaders SET ${sets.join(", ")} WHERE id = ?`).bind(...vals, id).run();
    return json(await db.prepare("SELECT * FROM uploaders WHERE id = ?").bind(id).first());
  }

  if (!sets.includes("label = ?")) throw bad("label is required");
  try {
    const res = await db
      .prepare("INSERT INTO uploaders (label, tg_user_id, status, cooldown_days, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(
        body.label.trim(),
        body.tg_user_id ? Number(body.tg_user_id) : null,
        body.status || "active",
        body.cooldown_days === undefined ? 7 : Number(body.cooldown_days),
        nowIso(),
      )
      .run();
    return json(await db.prepare("SELECT * FROM uploaders WHERE id = ?").bind(res.meta.last_row_id).first(), 201);
  } catch (e) {
    if (String(e.message).includes("UNIQUE")) return bad("That label is already used");
    throw e;
  }
}

// ── schedules ────────────────────────────────────────────────────────

async function schedulesRoute(db, env, id, mode, request) {
  if (!id && mode !== "post") {
    const rows = await db
      .prepare(`SELECT sc.*, u.label AS uploader_label FROM schedules sc
                LEFT JOIN uploaders u ON u.id = sc.uploader_id
                ORDER BY sc.active DESC, sc.id LIMIT 100`)
      .all();
    return json({ items: rows.results.map(withTimes) });
  }

  if (mode === "delete") {
    await one(db, "SELECT id FROM schedules WHERE id = ?", id);
    await db.prepare("DELETE FROM schedules WHERE id = ?").bind(id).run();
    return json({ ok: true });
  }

  if (mode === "get") return json(withTimes(await one(db, "SELECT * FROM schedules WHERE id = ?", id)));

  const body = await pick(request, mode, ["uploader_id", "times", "tz", "posts_per_day", "posts_min", "posts_max", "jitter_seconds", "mode", "active"]);
  const sets = [];
  const vals = [];
  if (body.uploader_id !== undefined) {
    const uid = int(body.uploader_id, "uploader_id", { required: true });
    await one(db, "SELECT id FROM uploaders WHERE id = ?", uid);
    sets.push("uploader_id = ?");
    vals.push(uid);
  }
  if (body.times !== undefined) {
    const times = parseTimes(body.times);
    sets.push("times_local_json = ?");
    vals.push(JSON.stringify(times));
  }
  const range = postsRange(body.posts_min, body.posts_max, null);
  if (range) {
    sets.push("posts_min = ?", "posts_max = ?", "posts_per_day = ?");
    vals.push(range[0], range[1], range[1]);
  }
  if (body.tz !== undefined) {
    sets.push("tz = ?");
    vals.push(str(body.tz, "tz", { required: true, max: 64 }));
  }
  if (body.posts_per_day !== undefined && !range) {
    sets.push("posts_per_day = ?");
    vals.push(int(body.posts_per_day, "posts_per_day", { min: 1, max: 24 }));
  }
  if (body.jitter_seconds !== undefined) {
    sets.push("jitter_seconds = ?");
    vals.push(int(body.jitter_seconds, "jitter_seconds", { min: 0, max: 3600 }));
  }
  if (body.mode !== undefined) {
    sets.push("mode = ?");
    vals.push(oneOfMode(body.mode));
  }
  if (body.active !== undefined) {
    sets.push("active = ?");
    vals.push(bool01(body.active, "active"));
  }

  if (mode === "patch") {
    await one(db, "SELECT id FROM schedules WHERE id = ?", id);
    // times / timezone / jitter / on-off changed => let the scheduler recompute the next slot
    if (["times", "tz", "jitter_seconds", "active"].some((k) => body[k] !== undefined)) sets.push("next_run_at = NULL");
    await db.prepare(`UPDATE schedules SET ${sets.join(", ")} WHERE id = ?`).bind(...vals, id).run();
    return json(withTimes(await db.prepare("SELECT * FROM schedules WHERE id = ?").bind(id).first()));
  }

  if (!sets.includes("uploader_id = ?")) throw bad("uploader_id is required");
  const [lo, hi] = postsRange(body.posts_min, body.posts_max, [DEFAULT_POSTS_MIN, DEFAULT_POSTS_MAX]);
  const res = await db
    .prepare(`INSERT INTO schedules (uploader_id, times_local_json, tz, posts_per_day, posts_min, posts_max, jitter_seconds, mode, active)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(
      Number(body.uploader_id),
      JSON.stringify(parseTimes(body.times ?? [DEFAULT_POST_TIME])),
      body.tz || "Asia/Yangon",
      hi,
      lo,
      hi,
      body.jitter_seconds === undefined ? 300 : Number(body.jitter_seconds),
      body.mode ? oneOfMode(body.mode) : "approve",
      body.active === undefined ? 1 : bool01(body.active, "active"),
    )
    .run();
  return json(withTimes(await db.prepare("SELECT * FROM schedules WHERE id = ?").bind(res.meta.last_row_id).first()), 201);
}

// Daily story count: a fixed number (min = max) or a random pick in [min, max].
const DEFAULT_POST_TIME = "21:00";
const DEFAULT_POSTS_MIN = 2;
const DEFAULT_POSTS_MAX = 3;

function postsRange(rawMin, rawMax, fallback) {
  if (rawMin === undefined && rawMax === undefined) return fallback;
  if (rawMin === undefined || rawMax === undefined) throw bad("posts_min and posts_max go together");
  const lo = int(rawMin, "posts_min", { min: 1, max: 10 });
  const hi = int(rawMax, "posts_max", { min: 1, max: 10 });
  if (lo > hi) throw bad("posts_min can't be bigger than posts_max");
  return [lo, hi];
}

function withTimes(row) {
  let times = [];  try {
    const parsed = JSON.parse(row.times_local_json || "[]");
    if (Array.isArray(parsed)) times = parsed;
  } catch { /* keep empty */ }
  return { ...row, times };
}

function parseTimes(value) {
  if (!Array.isArray(value)) throw bad("times must be an array of HH:MM strings");
  const seen = new Set();
  const times = [];
  for (const t of value) {
    if (typeof t !== "string" || !HHMM_RE.test(t)) throw bad(`Invalid time "${t}" — expected HH:MM`);
    if (!seen.has(t)) {
      seen.add(t);
      times.push(t);
    }
  }
  return times.sort();
}

function oneOfMode(value) {
  if (value !== "auto" && value !== "approve") throw bad("mode must be auto or approve");
  return value;
}

// ── posts / runs ─────────────────────────────────────────────────────

const POST_STATUSES = ["pending", "approved", "posting", "posted", "failed", "skipped"];

async function posts(db, url) {
  const status = url.searchParams.get("status");
  const base = `SELECT p.*, st.caption, st.media_type, st.thumb_key, st.r2_key, st.status AS story_status,
                       u.label AS uploader_label, s.telegram_username
                FROM posts p
                LEFT JOIN stories st ON st.id = p.story_id
                LEFT JOIN uploaders u ON u.id = p.uploader_id
                LEFT JOIN sources s ON s.id = st.source_id`;
  const rows = status
    ? await (POST_STATUSES.includes(status)
        ? db.prepare(`${base} WHERE p.status = ? ORDER BY p.scheduled_for LIMIT 100`).bind(status).all()
        : Promise.resolve({ results: [] }))
    : await db.prepare(`${base} ORDER BY p.scheduled_for DESC LIMIT 100`).all();
  return json({ items: rows.results });
}

async function postAction(db, env, id, action) {
  const post = await one(db, "SELECT * FROM posts WHERE id = ?", id);

  if (action === "skip") {
    await db.prepare("UPDATE posts SET status = 'skipped' WHERE id = ?").bind(id).run();
    return json({ ok: true, status: "skipped" });
  }

  if (action === "retry") {
    await db.prepare("UPDATE posts SET status = 'pending', error = NULL, scheduled_for = ? WHERE id = ?")
      .bind(nowIso(), id).run();
    return json({ ok: true, status: "pending" });
  }

  // post-now: fetch the stored media, mark it posting, then dispatch.
  const story = await one(
    db,
    `SELECT st.id, st.r2_key, st.caption, st.media_type, st.story_id, s.telegram_username
       FROM stories st JOIN sources s ON s.id = st.source_id WHERE st.id = ?`,
    post.story_id,
  );
  if (!story) return notFound("story not found");
  if (!story.r2_key) return bad("story has no media in R2 — download its source first");

  const uploader = await one(db, "SELECT id, label, tg_user_id, post_visibility, story_hours FROM uploaders WHERE id = ?", post.uploader_id);
  if (!uploader) return notFound("uploader not found");

  await db.prepare("UPDATE posts SET status = 'posting', attempts = attempts + 1, error = NULL WHERE id = ?")
    .bind(id).run();

  const result = await dispatchPost(env, {
    postId: id,
    storyId: story.id,
    label: uploader.label,
    mediaType: story.media_type,
    chatId: String(env.ADMIN_ID || "").trim(),
    visibility: uploader.post_visibility,
    periodHours: uploader.story_hours,
  });
  if (!result.ok) {
    await db.prepare("UPDATE posts SET status = ?, error = ? WHERE id = ?")
      .bind(result.queued ? "approved" : "pending", result.detail, id).run();
  }
  if (env.DB) {
    await env.DB.prepare("INSERT INTO runs (kind, ref_id, status, detail, started_at) VALUES ('post-now', ?, ?, ?, ?)")
      .bind(id, result.ok ? "dispatched" : result.queued ? "queued" : "failed", result.detail, nowIso())
      .run();
  }
  if (result.queued) {
    await notifyAdmin(env, `⚪ Dashboard: post #${id} approved. Workflow dispatch is off — story link: ${"https://t.me/" + story.telegram_username + "/s/" + story.story_id}`);
  }
  return json({ ok: true, status: result.ok ? "posting" : "approved", dispatch: result });
}

async function runs(db) {
  const rows = await db
    .prepare("SELECT * FROM runs ORDER BY datetime(started_at) DESC LIMIT 100")
    .all();
  return json({ items: rows.results });
}

export { one, postAction, sourceDownload };


// ── uploader sync (accounts come from the GitHub secret) ─────────────

// POST /api/uploaders/sync — ask the runner to check every session now.
async function uploadersSync(db, env) {
  // A session must never be open from two runners at once (Telegram would kill it).
  const busyPost = await db
    .prepare("SELECT 1 AS x FROM runs WHERE kind = 'post-now' AND started_at > ? LIMIT 1")
    .bind(new Date(Date.now() - 4 * 60 * 1000).toISOString())
    .first();
  if (busyPost) return bad("post တစ်ခု အခုလေးတင်ပဲ စတင်ထားတယ် — ၄ မိနစ်လောက်နေမှ Sync ပြန်နှိပ်ပါ");
  const result = await dispatchSync(env);
  const status = result.ok ? "dispatched" : result.queued ? "queued" : "failed";
  await db.prepare("INSERT INTO runs (kind, ref_id, status, detail, started_at) VALUES ('sync-uploaders', NULL, ?, ?, ?)")
    .bind(status, result.detail, nowIso())
    .run();
  return json({ ok: true, dispatch: result });
}

// POST /api/ingest/uploaders — runner result: [{label, ok, user_id, username, name, error}].
// Only public profile fields ever arrive here, never session strings.
// New accounts start `paused` so nothing posts until a human switches it on.
async function ingestUploaders(db, request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return bad("invalid JSON body");
  }
  const accounts = Array.isArray(body.accounts) ? body.accounts.slice(0, 50) : [];
  const stamp = nowIso();
  const checked = []; // { id, userId, ok }
  let added = 0;

  for (const a of accounts) {
    const label = str(a.label, "label", { required: true, max: 60 });
    const ok = a.ok === true ? 1 : 0;
    const userId = a.user_id ? int(a.user_id, "user_id", { min: 1 }) : null;
    const username = a.username ? str(a.username, "username", { max: 64 }) : null;
    const name = a.name ? str(a.name, "name", { max: 120 }) : null;
    const error = ok ? null : (str(a.error, "error", { max: 200 }) || "session check failed");
    // null = unknown (session check failed): keep whatever we knew before
    const premium = a.premium === true ? 1 : a.premium === false ? 0 : null;

    let id;
    const existing = await db.prepare("SELECT id FROM uploaders WHERE lower(label) = lower(?)").bind(label).first();
    if (existing) {
      await db
        .prepare(
          `UPDATE uploaders SET tg_user_id = COALESCE(?, tg_user_id), username = ?, display_name = ?,
                  session_ok = ?, session_error = ?, checked_at = ?, secret_missing = 0, dup_of = NULL,
                  is_premium = COALESCE(?, is_premium) WHERE id = ?`,
        )
        .bind(userId, username, name, ok, error, stamp, premium, existing.id)
        .run();
      id = existing.id;
    } else {
      const res = await db
        .prepare(
          `INSERT INTO uploaders (label, tg_user_id, status, cooldown_days, created_at,
                                  username, display_name, session_ok, session_error, checked_at, secret_missing, is_premium)
           VALUES (?, ?, 'paused', 7, ?, ?, ?, ?, ?, ?, 0, ?)`,
        )
        .bind(label, userId, stamp, username, name, ok, error, stamp, premium)
        .run();
      id = res.meta.last_row_id;
      added += 1;
    }
    checked.push({ id, userId, ok });
  }

  // One Telegram account may sit under several secret keys. Keep a single
  // canonical row per account (prefer the one that already has configuration)
  // and point the extra key rows at it, so each real account is listed once.
  const groups = new Map();
  for (const c of checked) {
    if (!c.ok || !c.userId) continue;
    if (!groups.has(c.userId)) groups.set(c.userId, []);
    groups.get(c.userId).push(c);
  }
  let duplicates = 0;
  for (const rows of groups.values()) {
    if (rows.length < 2) continue;
    let best = rows[0];
    let bestScore = -1;
    for (const r of rows) {
      const { score } = await db
        .prepare(
          `SELECT (SELECT COUNT(*) FROM schedules WHERE uploader_id = ?1)
                + (SELECT COUNT(*) FROM uploader_pools WHERE uploader_id = ?1)
                + (SELECT status = 'active' FROM uploaders WHERE id = ?1) AS score`,
        )
        .bind(r.id)
        .first();
      if (score > bestScore) {
        best = r;
        bestScore = score;
      }
    }
    for (const r of rows) {
      if (r === best) continue;
      await db.prepare("UPDATE uploaders SET dup_of = ? WHERE id = ?").bind(best.id, r.id).run();
      duplicates += 1;
    }
  }

  // Only a complete listing may flag the rest as "gone from the secret".
  let missing = 0;
  if (body.complete === true && checked.length) {
    const res = await db
      .prepare(`UPDATE uploaders SET secret_missing = 1 WHERE id NOT IN (${checked.map(() => "?").join(",")})`)
      .bind(...checked.map((c) => c.id))
      .run();
    missing = res.meta.changes || 0;
  }

  await db.prepare("INSERT INTO runs (kind, ref_id, status, detail, started_at, finished_at) VALUES ('sync-uploaders', NULL, 'success', ?, ?, ?)")
    .bind(`${accounts.length} key(s) checked, ${added} new, ${duplicates} duplicate key(s), ${missing} missing from secret`, stamp, stamp)
    .run();
  return json({ ok: true, checked: accounts.length, added, duplicates, missing });
}
