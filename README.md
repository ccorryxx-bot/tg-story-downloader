# tg-story-downloader

Give it a Telegram Story link → it downloads and sends it straight back.
No S3/e2 storage, no presigned links, no second-repo chain — story videos
are short, so the file goes straight from Telethon download to a Telegram
`sendVideo`/`sendPhoto` call in one job.

## Two ways to ask for a download
| Input | Behaviour |
| --- | --- |
| `https://t.me/<username>/s/<id>` | one story |
| `https://t.me/<username>` | all active stories, one message each |

A numeric peer id (dashboard `peer_id`) is preferred over the username when
`PEER_ID` is set — it survives handle changes and works for channels the
session can't resolve by handle.

A channel the session never joined exposes no story state at all, so a fully
empty result is retried once after `channels.joinChannel` (the downloader
account is disposable, and staying joined makes later runs cheaper).

## Why Telethon (not Bot API)
Telegram's Bot API cannot access story media at all — a forwarded story
only exposes `{chat, id}`, no `file_id`. Downloading story content requires
a real user session (MTProto via Telethon), and only for stories the poster
has made visible to that account (public, friend-list, or open privacy).
This is a Telegram-side limit, not something the code can work around.

## Architecture
```
Telegram → worker/ (Cloudflare Worker, webhook)
              │  parses story link, gate by ADMIN_ID
              ▼
        GitHub Actions (workflow_dispatch, same repo)
              │  scripts/download_story.py — Telethon
              ├─▶ sendVideo/sendPhoto straight back to chat_id
              └─▶ POST /api/ingest/source/:id — file lands in R2
```

Downloads are stored in R2 as `<username>/<story_id>.<ext>` (lowercased)
as well as sent to Telegram, so the dashboard queue has real thumbnails.
A store failure is counted separately and never fails the run — the
Telegram send stays the delivery path.

## Required secrets

**GitHub repo secrets** (Settings → Secrets and variables → Actions):
- `TG_API_ID`, `TG_API_HASH`, `TG_STRING_SESSION` — Telethon user session
- `MASTER_BOT_TOKEN` — Telegram bot token
- `INGEST_SECRET` — shared with the Worker; authenticates the R2 upload
- **Uploader accounts — one secret group per Telegram account** (keep them
  separate from `TG_API_*` so the downloader throwaway can never post):

  | Group | Secrets | Label |
  |-------|---------|-------|
  | account 1 | `UPLOADER_SESSIONS`, `UPLOADER_TG_API_ID`, `UPLOADER_TG_API_HASH` | `uploader` |
  | account 2 | `UPLOADER1_SESSIONS`, `UPLOADER1_TG_API_ID`, `UPLOADER1_TG_API_HASH` | `uploader1` |
  | accounts 3-6 | `UPLOADER2_*` ... `UPLOADER5_*` | `uploader2` ... |

  `*_SESSIONS` holds a bare StringSession (label = the group label above) **or**
  a JSON map `{"my-label": "1BVts..."}` (labels = the keys). A group without its
  own `*_TG_API_ID/HASH` pair uses the `UPLOADER_TG_API_*` pair; a pair is never
  mixed. Logic: `scripts/uploader_accounts.py` (tests: `python -m unittest discover -s scripts`).
  A 7th group needs `UPLOADER6_*` added to both uploader workflows and `GROUPS`.
- The **label** is what the dashboard stores per uploader and what Post Story
  receives to pick the account. If a label matches no secret the post FAILS
  (it never falls back to another account). Run "Sync accounts" after changing secrets.
- Legacy single-account chain, used only when no `UPLOADER*_SESSIONS` secret exists:
  `UPLOADER_SESSION_<SLUG>` → `UPLOADER_SESSION_MAIN` → `UPLOADER_TG_STRING_SESSION`.

**Cloudflare Worker secrets** (`wrangler secret put <name>`, from `worker/`):
- `MASTER_BOT_TOKEN` — same bot token
- `GH_PAT` — GitHub PAT with `repo` + `workflow` scope
- `GITHUB_REPO` — `ccorryxx-bot/tg-story-downloader`
- `INGEST_SECRET` — same value as the repo secret above
- `ADMIN_ID` — seed admin(s), comma-separated Telegram user ids
  (e.g. `111111111,222222222`). These can't be removed via
  `/removeadmin` — edit the secret directly to remove a seed admin.

## Multi-admin
- `ADMIN_ID` secret holds the permanent "seed" admins.
- Any current admin can run `/addadmin <id>` / `/removeadmin <id>` /
  `/admins` at runtime — extra admins are stored in the `ADMINS_KV`
  namespace (bound in `wrangler.toml`), since secrets can't be edited
  from inside a request.
- Every admin who requests a story gets replies in their own chat —
  `chat_id` is passed through per-request, not hardcoded.

## Admin dashboard
The same Worker serves a web dashboard (`worker/public/`) — bot commands are
the fallback, the dashboard is the primary surface.
It manages sources, pools, uploaders, schedules and the post queue, and warns
about sources that keep failing, stalled posts and inactive uploaders.

Routes:
- `POST /tg/webhook` — Telegram bot webhook (`POST /` still works as an alias)
- `/api/*` — JSON API, auth-gated
- `POST /api/ingest/source/:id` — raw-body media upload from Actions
  (`X-Ingest-Secret`, the only `/api` route outside the dashboard cookie)
- `GET /api/ingest/story/:id` — media stream for the post runner
- `POST /api/ingest/post/:id` — post result callback (`{ok, error, tg_story_id}`)
- `/media/:key` — R2 object stream, inline (thumbnails)
- everything else — dashboard assets

`DISPATCH_ENABLED` (var) gates the GitHub dispatch on `Download now` /
`Post now`. It is `true`; set it to `false` to run the UI in record-only mode.

### Auth modes (`AUTH_MODE` var in `wrangler.toml`)
- `open` — no login, used by the first deploy
- `access` — verify the `CF-Access-Jwt-Assertion` token against the team's
  JWKS, require `aud === ACCESS_AUD` and an email in `DASH_ALLOWED_EMAILS`.
  Put the Worker behind Cloudflare Access (Zero Trust → Access → Applications).
- `token` — shared password checked against `DASH_DEV_TOKEN`, stored as a
  cookie by the sign-in form

`/tg/webhook` is exempt from auth so Telegram can still post updates.

### Storage
- D1 `tg-story-downloader` (`DB` binding) — metadata, `worker/migrations/`
- R2 `tg-story-media` (`MEDIA` binding) — story media and thumbnails

Apply migrations before first use:
```
cd worker
npx wrangler d1 migrations apply DB --remote
```

A first boot seeds demo sources/uploaders/posts so the dashboard is not empty.
The seeded stories have `r2_key`s but no objects yet, so their queue thumbs
404 and a Post now on them fails at the media fetch until a real
`Download now` has stored files under the matching keys.

## Deploy
Create the D1 database and R2 bucket once, then paste their names/ids into
`wrangler.toml`:
```
cd worker
npx wrangler d1 create tg-story-downloader
npx wrangler r2 bucket create tg-story-media
npx wrangler deploy
```
Point the bot at the `/tg/webhook` path:
```
https://api.telegram.org/bot<TOKEN>/setWebhook?url=<WORKER_URL>/tg/webhook
```
