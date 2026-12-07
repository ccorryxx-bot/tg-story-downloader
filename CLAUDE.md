# tg-story-downloader — notes for every Claude session

## Active Claims
Add a row BEFORE you start editing, remove it in the push that finishes the work.

| Area | Who / session | Since | Notes |
|------|---------------|-------|-------|
| schedule UI + daily story count (migration 0006, scheduler.js fireSchedules, api.js schedulesRoute, app.js posting times/stories-per-day, style.css) | Claude (chat session, 2026-12-07) | 2026-12-07 | default 9 PM, 2-3 random stories/day, preset time chips |

## Rules that exist because they were broken once
- **Pull first, push always.** A push to `main` auto-deploys the Worker (Cloudflare Workers Builds, ~40 s) and
  replaces whatever was live. Never `wrangler deploy` from a tree that is not pushed: the scheduler was once
  deployed from a local folder only, the next push deleted it, and the source was lost.
- **Migrations are not auto-applied.** Commit the `.sql`, apply it to D1 (MCP `d1_query` or
  `wrangler d1 migrations apply`) BEFORE the push that needs it, and record it in `d1_migrations`.
- **Never print secrets** in workflows or scripts (a temp dump workflow once echoed `UPLOADER_SESSIONS`).
  Report errors by exception class name only.
- Commit author email: `ccorryxx@gmail.com`.

## How it fits together
- `worker/` — Cloudflare Worker: dashboard (static, `public/`), JSON API (`src/api.js`), Telegram bot (`src/bot.js`),
  cron brain (`src/scheduler.js`, every minute).
- `scripts/` + `.github/workflows/` — Telethon runners, started by the Worker through `workflow_dispatch`:
  `download_story.py` (source -> R2), `post_story.py` (R2 -> story), `sync_uploaders.py` (who is in the secret).
- Flow: Source --poll--> stories (R2) --pool--> Uploader --schedule slot--> Queue post --Post now / auto--> posted.
- **1 pool = 1 source account.** Creating a source auto-creates its pool (`pools.name` = `@username`, unique per source,
  index `idx_pools_one_per_source`); deleting a source deletes its pool + links. The dashboard shows the pool by the
  source's Telegram name (`sources.display_name`, reported by the downloader via `POST /api/ingest/source/:id/name`),
  else `@username` (API field `label`).
- **Story lifetime** is per uploader: `uploaders.story_hours` (6 | 12 | 24 | 48, default 12) → workflow input
  `period_hours` → `SendStory(period = hours * 3600)`. Non-24 h values are a Telegram Premium feature; sync stores
  `uploaders.is_premium` from Telethon's `me.premium` and the card warns if a non-Premium account is set off 24 h.
- API errors: `bad()` returns a Response and call sites `throw` it; `guarded()` in `index.js` returns it as-is.
- Uploader accounts come from GitHub secret groups, one per Telegram account, each with its own api id/hash:
  `UPLOADER_*` (label `uploader`), `UPLOADER1_*` (label `uploader1`) ... `UPLOADER5_*`. `*_SESSIONS` is a bare
  session or a JSON map `{"label": "session"}`. Logic + tests in `scripts/uploader_accounts.py`; both workflows
  list the groups by name (never `toJSON(secrets)`). Dashboard "Sync accounts" runs `sync-uploaders.yml`; new
  accounts start `paused`; the scheduler only posts for `active` uploaders whose `session_ok = 1`.
- The uploader **label** picks the account at post time. A label that matches no secret makes the post FAIL on
  purpose (never fall back to another account: that would post from the wrong one).
- Cooldown = the same uploader will not post the same story again within N days.
- Only one source download / one post is dispatched per cron tick, and sync never overlaps a post: GitHub keeps just
  one pending run per concurrency group, and a Telegram session must not be open from two runners at once.
- Auth: `AUTH_MODE=token`, password in the `DASH_DEV_TOKEN` Worker secret.
