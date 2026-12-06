# tg-story-downloader — notes for every Claude session

## Active Claims
Add a row BEFORE you start editing, remove it in the push that finishes the work.

| Area | Who / session | Since | Notes |
|------|---------------|-------|-------|
| uploader secrets (scripts/sync_uploaders.py, post_story.py, sync/post workflows, app.js hints) | Claude (chat session, 2026-12-07) | 2026-12-07 | read UPLOADER*/UPLOADER1* env groups, per-account api creds |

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
- Uploader accounts come from the GitHub secret `UPLOADER_SESSIONS` (JSON `{"label": "session"}`).
  Dashboard "Sync accounts" runs `sync-uploaders.yml`; new accounts start `paused`; the scheduler only posts for
  `active` uploaders whose `session_ok = 1`.
- Cooldown = the same uploader will not post the same story again within N days.
- Only one source download / one post is dispatched per cron tick, and sync never overlaps a post: GitHub keeps just
  one pending run per concurrency group, and a Telegram session must not be open from two runners at once.
- Auth: `AUTH_MODE=token`, password in the `DASH_DEV_TOKEN` Worker secret.
