# tg-story-downloader — notes for every Claude session

## Active Claims
Add a row BEFORE you start editing, remove it in the push that finishes the work.

| Area | Who / session | Since | Notes |
|------|---------------|-------|-------|
| _(none)_ | | | |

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
- **Posting times + stories per day** (per uploader schedule). Times default to 9 PM (`21:00`, Asia/Yangon); the card
  shows preset toggle pills + a custom time. `schedules.posts_min/posts_max` (default 2-3; equal = fixed) is how many
  stories go out per local day: `dayTarget()` picks a stable random number per schedule+day (hash, no stored state);
  each slot queues `ceil(remaining / slotsLeft)` posts, `BURST_GAP_MS` (5 min) apart, so one 9 PM slot = 2-3 stories
  in a row and several slots share the day's total. Already-queued posts count (`scheduled_for` inside that local day,
  not `skipped`). Known edge: a burst from a slot within minutes of midnight counts toward the next day.
  Tests: `node --test worker/test/scheduler.test.mjs`.
- **Source sync badge.** After every whole-account run `download_story.py` POSTs `{seen, new, missing}` to
  `/api/ingest/source/:id/sync` -> `sources.last_seen_count / last_new_count / last_missing_count / last_synced_at`
  (migration 0007). `seen` = stories visible on Telegram (live + pinned only; expired un-pinned ones can never be
  fetched), `missing` = visible but failed to store. The Sources card shows "Up to date" when `missing = 0`, a warning
  when `missing > 0`, "Not checked yet" while `last_synced_at` is NULL. Single-story links never report. Re-clicking
  Download now never double-downloads: the runner asks `/known` first and fetches only unknown story ids.
- **Source run status** (`sources.run_state`: queued -> running -> done | failed, plus `run_detail`,
  `run_started_at`, `run_finished_at`; migration 0008). The Worker sets `queued` when it dispatches the workflow; the
  runner POSTs `/api/ingest/source/:id/run` with `running` at start and `done` / `failed` at exit (`run_cli()` in
  `download_story.py` always reports, even on a crash; notes carry exception class names only). `failed` bumps
  `fail_streak`, `done` resets it (Overview alerts at 3+). A whole-account run that sees no stories at all is `done`
  ("no stories visible"), not a failure; a fetch exception, a missing single story, no session or nothing
  downloadable is `failed`. A queued/running row older than 25 min is **stale** (job timeout is 20 min): the card shows
  "No response" and Download now works again; while a run is active the Worker refuses a second dispatch for that
  source. The Sources page re-fetches its cards every 4 s only while a run is active (the add form is never rebuilt).
  Tests: `python -m unittest discover -s scripts -p "test_*.py"` (needs `pip install telethon requests`).
- **Story video size.** SendStory answered `MEDIA_FILE_INVALID` for 13-19 MB videos (Telegram documents 30 MB).
  Correct attributes, a thumbnail and a faststart remux did not help; re-encoding did. `post_story.py` re-encodes
  only files over 10 MB (`shrink_if_needed`, ffmpeg from `imageio-ffmpeg`).
- **Ghost runs.** GitHub can leave a run `queued` with no jobs; `hasActiveRun()` ignores runs older than 25 min.
- **Source identity.** The first resolve stores `sources.peer_id`; later a different id behind the same username
  fails the run and pauses the source (username taken over). Never overwrite a stored id automatically.
- **One alert per failed post**, sent by the Worker as plain text; the runner only alerts if its report fails.
- API errors: `bad()` returns a Response and call sites `throw` it; `guarded()` in `index.js` returns it as-is.
- Uploader accounts come from GitHub secret groups, one per Telegram account, each with its own api id/hash:
  `UPLOADER_*` (label `uploader`), `UPLOADER1_*` (label `uploader1`) ... `UPLOADER5_*`. `*_SESSIONS` is a bare
  session or a JSON map `{"label": "session"}`. Logic + tests in `scripts/uploader_accounts.py`; both workflows
  list the groups by name (never `toJSON(secrets)`). Dashboard "Sync accounts" runs `sync-uploaders.yml`; new
  accounts start `paused`; the scheduler only posts for `active` uploaders whose `session_ok = 1`.
- The uploader **label** picks the account at post time. A label that matches no secret makes the post FAIL on
  purpose (never fall back to another account: that would post from the wrong one).
- **Upload now** (`POST /api/schedules/:id/run` -> `uploadNow()`): queues today's `dayTarget()` count as `approved`, due now; cron sends them
  `POST_GAP_MS` apart. Counts toward the day, so a later slot only tops up. Test: `worker/test/upload_now.test.mjs`.
- **Story caption on posting.** The DB caption stays exactly as stored (contact-style captions with usernames/links/phones
  included). `GET /api/ingest/story/:id/meta` (ingest-secret only, never a workflow input) hands it to `post_story.py`;
  `usable_caption()` (`scripts/caption_filter.py`) is the single gate before `SendStoryRequest` — the caption is attached only
  when it is plain text with no URL/bare domain, no `@username` and no phone number (Myanmar `09…`/`+95…`, spaced/dashed,
  Myanmar digits included), otherwise the story posts with `caption=""`. A rejected caption is never logged.
  Tests: `scripts/test_caption_filter.py`, `worker/test/story_meta.test.mjs`.
- Cooldown = the same uploader will not post the same story again within N days.
- Only one source download / one post is dispatched per cron tick, and sync never overlaps a post: GitHub keeps just
  one pending run per concurrency group, and a Telegram session must not be open from two runners at once.
- Auth: `AUTH_MODE=token`, password in the `DASH_DEV_TOKEN` Worker secret.
