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

## Deploy
```
cd worker
npx wrangler deploy
```
Set the deployed Worker URL as the bot's webhook:
```
https://api.telegram.org/bot<TOKEN>/setWebhook?url=<WORKER_URL>
```
