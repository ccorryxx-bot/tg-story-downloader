// Cron brain (every minute, see [triggers] in wrangler.toml).
//
//   1. pollSources    — dispatch ONE overdue source download per tick
//   2. fireSchedules  — when a schedule's slot arrives, pick an eligible story
//                       and queue a post (auto => approved, approve => pending)
//   3. dispatchApproved — send ONE approved post to the runner per few minutes
//
// "One at a time" is deliberate: both GitHub workflows share a concurrency
// group, and GitHub drops all but the newest pending run in a group.

import { sourceDownload, postAction } from "./api.js";
import { hasActiveRun } from "./github.js";
import { notifyAdmin } from "./bot.js";

const DEFAULT_TZ = "Asia/Yangon";
const MISSED_MS = 10 * 60 * 1000;      // a slot older than this is skipped, not fired late
const DOWNLOAD_GAP_MS = 90 * 1000;     // min gap between source download dispatches
const POST_GAP_MS = 3 * 60 * 1000;     // min gap between post dispatches
const SYNC_GAP_MS = 4 * 60 * 1000;     // hold posts back while a session sync runs
const BURST_GAP_MS = 5 * 60 * 1000;    // stories queued by one slot go out this far apart

export async function runScheduled(env) {
  if (!env.DB) return;
  const now = new Date();
  for (const step of [pollSources, fireSchedules, dispatchApproved]) {
    try {
      await step(env.DB, env, now);
    } catch (e) {
      console.log(`SCHEDULER ${step.name} failed:`, e && e.stack ? e.stack : e);
    }
  }
}

// ── 1. sources ───────────────────────────────────────────────────────

async function pollSources(db, env, now) {
  const recent = await db
    .prepare("SELECT 1 AS x FROM runs WHERE kind = 'download-source' AND started_at > ? LIMIT 1")
    .bind(new Date(now.getTime() - DOWNLOAD_GAP_MS).toISOString())
    .first();
  if (recent) return;
  // A previous download still queued/running => wait; never stack runs.
  if (env.DISPATCH_ENABLED === "true" && (await hasActiveRun(env))) return;

  const due = await db
    .prepare(
      `SELECT id FROM sources
        WHERE active = 1
          AND (last_polled_at IS NULL
               OR (julianday('now') - julianday(last_polled_at)) * 1440 >= poll_minutes)
        ORDER BY COALESCE(last_polled_at, '') LIMIT 1`,
    )
    .first();
  // quiet: scheduled polls skip chat chatter; the runner also fetches only new stories.
  if (due) await sourceDownload(db, env, due.id, { quiet: true });
}

// ── 2. schedules ─────────────────────────────────────────────────────

async function fireSchedules(db, env, now) {
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const rows = (
    await db
      .prepare(
        `SELECT sc.*, u.label AS u_label, u.status AS u_status, u.session_ok AS u_session_ok,
                u.secret_missing AS u_missing, u.dup_of AS u_dup, u.cooldown_days AS u_cooldown
           FROM schedules sc JOIN uploaders u ON u.id = sc.uploader_id
          WHERE sc.active = 1 ORDER BY sc.id`,
      )
      .all()
  ).results;

  for (const sc of rows) {
    const times = parseTimes(sc.times_local_json);
    if (!times.length) continue;
    const tz = safeTz(sc.tz);
    const jitterMs = Math.max(0, Number(sc.jitter_seconds) || 0) * 1000;
    const upcomingAfter = (afterMs) => {
      const base = nextSlotMs(times, tz, afterMs);
      return base === null ? null : new Date(base + Math.floor(Math.random() * (jitterMs + 1))).toISOString();
    };

    if (!sc.next_run_at) {
      await db.prepare("UPDATE schedules SET next_run_at = ? WHERE id = ? AND next_run_at IS NULL")
        .bind(upcomingAfter(nowMs), sc.id).run();
      continue;
    }
    const dueMs = Date.parse(sc.next_run_at);
    if (!(dueMs <= nowMs)) continue;

    // Claim the slot first (compare-and-set) so an overlapping tick can't double-fire.
    const claim = await db
      .prepare("UPDATE schedules SET next_run_at = ? WHERE id = ? AND next_run_at = ?")
      .bind(upcomingAfter(nowMs), sc.id, sc.next_run_at)
      .run();
    if (!claim.meta.changes) continue;

    if (nowMs - dueMs > MISSED_MS) {
      await setError(db, sc.id, "missed slot skipped (worker was offline)");
      continue;
    }

    const blocked = uploaderBlock(sc);
    if (blocked) {
      await setError(db, sc.id, blocked.text);
      if (blocked.log) await logRun(db, sc.id, "skipped", `${sc.u_label}: ${blocked.text}`);
      continue;
    }

    // How many stories today? A fixed number, or a stable random pick in [min, max]
    // (same answer on every tick of the day). Slots share what is still owed today.
    const plan = slotPlan(times, tz, dueMs);
    const target = dayTarget(sc, plan.y, plan.m, plan.d);
    const made = (
      await db
        .prepare(
          `SELECT COUNT(*) AS n FROM posts
            WHERE uploader_id = ? AND scheduled_for >= ? AND scheduled_for < ? AND status <> 'skipped'`,
        )
        .bind(sc.uploader_id, new Date(plan.dayStartMs).toISOString(), new Date(plan.dayEndMs).toISOString())
        .first()
    ).n;
    const remaining = target - made;
    if (remaining <= 0) {
      await logRun(db, sc.id, "skipped", `${sc.u_label}: today's ${target} stories are already queued`);
      continue;
    }
    const want = Math.min(remaining, Math.ceil(remaining / plan.slotsLeft));

    const status = sc.mode === "auto" ? "approved" : "pending";
    const queued = [];
    for (let i = 0; i < want; i++) {
      const story = await pickStory(db, sc);
      if (!story) break;
      const when = i === 0 ? sc.next_run_at : new Date(dueMs + i * BURST_GAP_MS).toISOString();
      const ins = await db
        .prepare(
          `INSERT OR IGNORE INTO posts (uploader_id, story_id, scheduled_for, status, attempts, created_at)
           VALUES (?, ?, ?, ?, 0, ?)`,
        )
        .bind(sc.uploader_id, story.id, when, status, nowIso)
        .run();
      if (ins.meta.changes) queued.push(ins.meta.last_row_id);
    }

    if (!queued.length) {
      const text = "တင်လို့ရမယ့် story မရှိဘူး (pool/source မရွေးရသေးလား၊ cooldown ကြောင့်လား၊ story မရှိသေးလား)";
      await setError(db, sc.id, text);
      await logRun(db, sc.id, "skipped", `${sc.u_label}: ${text}`);
      if (sc.mode === "auto") await notifyAdmin(env, `⚠️ ${sc.u_label}: auto slot ရောက်ပေမဲ့ တင်စရာ story မရှိဘူး`);
      continue;
    }

    await db.prepare("UPDATE schedules SET last_fired_at = ?, last_error = NULL WHERE id = ?").bind(nowIso, sc.id).run();
    const short = queued.length < want ? ` (${want} လိုပေမဲ့ story မလောက်ဘူး)` : "";
    await logRun(db, sc.id, "success", `${queued.length} post(s) queued (${status}) for ${sc.u_label}, today ${made + queued.length}/${target}${short}`);
    if (status === "pending") {
      await notifyAdmin(env, `🟡 ${sc.u_label}: post ${queued.length} ပုဒ် အတည်ပြုဖို့ စောင့်နေတယ် (Dashboard → Queue → Post now)`);
    }
  }
}

function uploaderBlock(sc) {
  if (sc.u_dup) return { text: "secret ထဲမှာ key ထပ်နေတဲ့ row — မူလ account row ကိုပဲ သုံးပါ", log: false };
  if (sc.u_status !== "active") return { text: `uploader က ${sc.u_status} ဖြစ်နေတယ်`, log: false };
  if (sc.u_missing) return { text: "uploader ရဲ့ session က GitHub secret ထဲ မရှိတော့ဘူး", log: true };
  if (sc.u_session_ok !== 1) return { text: "session မစစ်ရသေးဘူး/သေနေတယ် — Uploaders မှာ Sync accounts နှိပ်ပါ", log: true };
  return null;
}

async function pickStory(db, sc) {
  return db
    .prepare(
      `SELECT st.id FROM stories st
        WHERE st.status = 'stored' AND st.r2_key IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM uploader_pools up JOIN pools p ON p.id = up.pool_id
             WHERE up.uploader_id = ?1
               AND (p.source_id IS NULL OR p.source_id = st.source_id)
               AND (?2 IS NULL OR p.id = ?2))
          AND NOT EXISTS (
            SELECT 1 FROM posts po
             WHERE po.uploader_id = ?1 AND po.story_id = st.id
               AND (po.status IN ('pending', 'approved', 'posting')
                    OR (po.status = 'posted' AND julianday('now') - julianday(po.scheduled_for) < ?3)))
          AND (SELECT COUNT(*) FROM posts pf WHERE pf.uploader_id = ?1 AND pf.story_id = st.id AND pf.status = 'failed') < 2
        ORDER BY (SELECT COUNT(*) FROM posts p2
                   WHERE p2.story_id = st.id AND p2.status IN ('pending', 'approved', 'posting', 'posted')) ASC,
                 st.captured_at DESC, st.id DESC
        LIMIT 1`,
    )
    .bind(sc.uploader_id, sc.pool_id ?? null, Number(sc.u_cooldown) || 0)
    .first();
}

// ── manual "Upload now" ──────────────────────────────────────────────

// Queue one day's worth of stories (the saved "Stories per day") as due now.
// The cron tick sends them; dispatching here too could post the same one twice.
export async function uploadNow(db, scheduleId, now = new Date()) {
  const sc = await db
    .prepare(
      `SELECT sc.*, u.label AS u_label, u.status AS u_status, u.session_ok AS u_session_ok,
              u.secret_missing AS u_missing, u.dup_of AS u_dup, u.cooldown_days AS u_cooldown
         FROM schedules sc JOIN uploaders u ON u.id = sc.uploader_id WHERE sc.id = ?`,
    )
    .bind(scheduleId)
    .first();
  if (!sc) return { error: "schedule not found" };
  const blocked = uploaderBlock(sc);
  if (blocked) return { error: blocked.text };

  const nowMs = now.getTime();
  const busyRow = await db
    .prepare(
      `SELECT 1 AS x FROM posts WHERE uploader_id = ? AND status IN ('approved', 'posting')
          AND scheduled_for > ? AND scheduled_for <= ? LIMIT 1`,
    )
    .bind(sc.uploader_id, new Date(nowMs - 3600000).toISOString(), new Date(nowMs + 3600000).toISOString())
    .first();
  if (busyRow) return { error: "ဒီ account မှာ တင်နေဆဲ post ရှိသေးတယ် — Queue မှာ ကြည့်ပါ" };

  const { y, m, d } = localYmd(nowMs, safeTz(sc.tz));
  const want = dayTarget(sc, y, m, d);
  let queued = 0;
  for (let i = 0; i < want; i++) {
    const story = await pickStory(db, sc);
    if (!story) break;
    // 1 ms apart: (uploader_id, scheduled_for) is unique.
    const ins = await db
      .prepare(
        `INSERT OR IGNORE INTO posts (uploader_id, story_id, scheduled_for, status, attempts, created_at)
         VALUES (?, ?, ?, 'approved', 0, ?)`,
      )
      .bind(sc.uploader_id, story.id, new Date(nowMs - want + i).toISOString(), now.toISOString())
      .run();
    queued += ins.meta.changes;
  }
  if (!queued) return { error: "တင်လို့ရမယ့် story မရှိဘူး (pool / cooldown စစ်ပါ)" };
  await db.prepare("UPDATE schedules SET last_fired_at = ?, last_error = NULL WHERE id = ?").bind(now.toISOString(), sc.id).run();
  await logRun(db, sc.id, "success", `${sc.u_label}: upload now queued ${queued}/${want}`);
  return { queued, want };
}

// ── 3. send approved (auto-mode) posts to the runner ─────────────────

async function dispatchApproved(db, env, now) {
  if (env.DISPATCH_ENABLED !== "true") return;
  const recent = await db
    .prepare(
      `SELECT 1 AS x FROM runs
        WHERE (kind = 'post-now' AND started_at > ?1) OR (kind = 'sync-uploaders' AND status = 'dispatched' AND started_at > ?2)
        LIMIT 1`,
    )
    .bind(new Date(now.getTime() - POST_GAP_MS).toISOString(), new Date(now.getTime() - SYNC_GAP_MS).toISOString())
    .first();
  if (recent) return;
  const next = await db
    .prepare("SELECT id FROM posts WHERE status = 'approved' AND scheduled_for <= ? ORDER BY scheduled_for LIMIT 1")
    .bind(now.toISOString())
    .first();
  if (next) await postAction(db, env, next.id, "post-now");
}

// ── helpers ──────────────────────────────────────────────────────────

async function setError(db, id, text) {
  await db.prepare("UPDATE schedules SET last_error = ? WHERE id = ?").bind(text.slice(0, 300), id).run();
}

async function logRun(db, refId, status, detail) {
  await db
    .prepare("INSERT INTO runs (kind, ref_id, status, detail, started_at, finished_at) VALUES ('schedule', ?, ?, ?, ?, ?)")
    .bind(refId, status, detail.slice(0, 300), new Date().toISOString(), new Date().toISOString())
    .run();
}

function parseTimes(raw) {
  try {
    const v = JSON.parse(raw || "[]");
    return Array.isArray(v) ? v.filter((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t)) : [];
  } catch {
    return [];
  }
}

function safeTz(tz) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return DEFAULT_TZ;
  }
}

// Offset (ms) of `tz` from UTC at the instant `ms`.
function tzOffsetMs(tz, ms) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const p = {};
  for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000;
}

function localYmd(ms, tz) {
  const [y, m, d] = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(ms)).split("-").map(Number);
  return { y, m, d };
}

function localToUtcMs(y, m, d, hh, mm, tz) {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  return guess - tzOffsetMs(tz, guess - tzOffsetMs(tz, guess));
}

// FNV-1a: a tiny stable hash, so "random per day" needs no stored state.
function hash32(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// Stories wanted on local day y-m-d: fixed when min = max, otherwise a random
// number in [min, max] that stays the same for the whole day.
export function dayTarget(sc, y, m, d) {
  const lo = Math.max(1, Number(sc.posts_min) || 1);
  const hi = Math.max(lo, Number(sc.posts_max) || lo);
  return lo + (hi === lo ? 0 : hash32(`${sc.id}:${y}-${m}-${d}`) % (hi - lo + 1));
}

// Which slot of which local day is `dueMs` (a slot plus its jitter)?
// Returns that day (y, m, d), its UTC bounds, and how many slots are left today
// counting this one, so the day's remaining stories can be shared out evenly.
export function slotPlan(times, tz, dueMs) {
  let base = null;
  for (let add = -1; add <= 1; add++) {
    const { y, m, d } = localYmd(dueMs + add * 86400000, tz);
    for (const t of times) {
      const [hh, mm] = t.split(":").map(Number);
      const utc = localToUtcMs(y, m, d, hh, mm, tz);
      if (utc <= dueMs && (base === null || utc > base.utc)) base = { utc, y, m, d };
    }
  }
  if (!base) {
    const { y, m, d } = localYmd(dueMs, tz);
    base = { utc: dueMs, y, m, d };
  }
  const slots = times
    .map((t) => {
      const [hh, mm] = t.split(":").map(Number);
      return localToUtcMs(base.y, base.m, base.d, hh, mm, tz);
    })
    .sort((a, b) => a - b);
  const idx = Math.max(0, slots.indexOf(base.utc));
  return {
    y: base.y, m: base.m, d: base.d,
    slotsLeft: Math.max(1, slots.length - idx),
    dayStartMs: localToUtcMs(base.y, base.m, base.d, 0, 0, tz),
    dayEndMs: localToUtcMs(base.y, base.m, base.d + 1, 0, 0, tz),
  };
}

// Earliest slot (UTC ms) strictly after `afterMs`, looking up to 3 local days ahead.
export function nextSlotMs(times, tz, afterMs) {
  let best = null;
  for (let add = 0; add <= 2; add++) {
    const { y, m, d } = localYmd(afterMs + add * 86400000, tz);
    for (const t of times) {
      const [hh, mm] = t.split(":").map(Number);
      const utc = localToUtcMs(y, m, d, hh, mm, tz);
      if (utc > afterMs && (best === null || utc < best)) best = utc;
    }
  }
  return best;
}
