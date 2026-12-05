# tg-story-downloader

Give it a Telegram Story link → it downloads and sends it straight back.
No S3/e2 storage, no presigned links, no second-repo chain — story videos
are short, so the file goes straight from Telethon download to a Telegram
`sendVideo`/`sendPhoto` call in one job.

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
              ▼
        sendVideo/sendPhoto straight back to chat_id
```

## Required secrets

**GitHub repo secrets** (Settings → Secrets and variables → Actions):
- `TG_API_ID`, `TG_API_HASH`, `TG_STRING_SESSION` — Telethon user session
- `MASTER_BOT_TOKEN` — Telegram bot token

**Cloudflare Worker secrets** (`wrangler secret put <name>`, from `worker/`):
- `MASTER_BOT_TOKEN` — same bot token
- `GH_PAT` — GitHub PAT with `repo` + `workflow` scope
- `GITHUB_REPO` — `ccorryxx-bot/tg-story-downloader`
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

## Dashboard
The Worker also serves an admin dashboard at `/` (static assets, same
Worker). It is the primary control surface: sources, pools, uploaders,
schedules, the post queue and recent runs. The bot stays as a thin ops
channel.

- API is `/api/*` (JSON), media is served from R2 at `/media/:key`. Both
  are auth-gated; only `/tg/webhook` is exempt.
- Auth mode comes from the `AUTH_MODE` var:
  - `open` — no check (fine for the first deploy)
  - `access` — Cloudflare Access; verifies `CF-Access-Jwt-Assertion`
    against the team JWKS, requires `aud === ACCESS_AUD`, and allows only
    emails listed in `DASH_ALLOWED_EMAILS` (comma-separated). Also set
    `ACCESS_TEAM_DOMAIN` (e.g. `myteam.cloudflareaccess.com`).
  - `token` — constant-time compare of the `x-dash-token` header or the
    `dash_token` cookie against `DASH_DEV_TOKEN`. Visit `/api/login` to
    set the cookie.
- Set `DISPATCH_ENABLED="true"` once `.github/workflows/download-story.yml`
  exists; while it is `false` the UI still works but nothing is dispatched.
- Storage is D1 (`DB`) for metadata and R2 (`MEDIA`) for files. Apply
  migrations with `npx wrangler d1 migrations apply tg-story-downloader
  --remote`, and seed data lands on first request.

## Deploy
```
cd worker
npx wrangler deploy
npx wrangler d1 migrations apply tg-story-downloader --remote
```
Set the deployed Worker's webhook:
```
https://api.telegram.org/bot<TOKEN>/setWebhook?url=<WORKER_URL>/tg/webhook
```
`POST /` still works as a legacy webhook alias.
