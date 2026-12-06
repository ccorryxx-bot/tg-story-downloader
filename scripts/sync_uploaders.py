"""Check every session in the UPLOADER_SESSIONS secret and report who each is.

GitHub secrets can't be read back through the API, so this runner is the only
place the sessions are visible. For each label it connects, asks Telegram who
the account is, and sends the Worker ONLY public profile fields:

    {label, ok, user_id, username, name, error}

Session strings are never printed or sent. Errors are reported by exception
class name only. The Worker stores the result so the dashboard can list the
uploader accounts without anyone typing labels by hand.
"""

import asyncio
import json
import os
import sys

import requests
from telethon import TelegramClient
from telethon.sessions import StringSession

INGEST_URL = os.environ.get("INGEST_URL", "").rstrip("/")
INGEST_SECRET = os.environ.get("INGEST_SECRET", "")


def die(message):
    print(f"❌ {message}", flush=True)
    sys.exit(1)


async def check(api_id, api_hash, label, session):
    client = TelegramClient(StringSession(session), api_id, api_hash)
    try:
        await asyncio.wait_for(client.connect(), timeout=30)
        if not await client.is_user_authorized():
            return {"label": label, "ok": False, "error": "session not authorized (revoked or expired)"}
        me = await client.get_me()
        name = " ".join(x for x in (me.first_name, me.last_name) if x) or None
        username = me.username
        if not username:  # accounts whose public usernames are all "collectible"
            for u in getattr(me, "usernames", None) or []:
                if getattr(u, "active", True) and getattr(u, "username", None):
                    username = u.username
                    break
        return {"label": label, "ok": True, "user_id": me.id, "username": username, "name": name}
    except Exception as e:  # class name only: never echo anything session-related
        return {"label": label, "ok": False, "error": type(e).__name__}
    finally:
        try:
            await client.disconnect()
        except Exception:
            pass


async def main():
    if not (INGEST_URL and INGEST_SECRET):
        die("INGEST_URL / INGEST_SECRET not configured")
    api_id = os.environ.get("UPLOADER_TG_API_ID", "").strip()
    api_hash = os.environ.get("UPLOADER_TG_API_HASH", "").strip()
    if not (api_id and api_hash):
        die("UPLOADER_TG_API_ID / UPLOADER_TG_API_HASH missing")

    raw = os.environ.get("UPLOADER_SESSIONS", "").strip()
    if not raw:
        die("UPLOADER_SESSIONS secret is empty")
    try:
        sessions = json.loads(raw)
    except ValueError:
        die("UPLOADER_SESSIONS is not valid JSON (expected {\"label\": \"session\", ...})")
    if not isinstance(sessions, dict) or not sessions:
        die("UPLOADER_SESSIONS must be a non-empty JSON object")

    results = []
    for label, session in sessions.items():
        session = str(session or "").strip()
        if not session:
            results.append({"label": str(label), "ok": False, "error": "empty session value"})
            continue
        res = await check(int(api_id), api_hash, str(label), session)
        if res["ok"]:
            print(f"✅ {res['label']} -> @{res.get('username') or '(no username)'} id {res['user_id']}", flush=True)
        else:
            print(f"❌ {res['label']} -> {res['error']}", flush=True)
        results.append(res)
        await asyncio.sleep(1)

    try:
        r = requests.post(
            f"{INGEST_URL}/api/ingest/uploaders",
            json={"accounts": results, "complete": True},
            headers={"x-ingest-secret": INGEST_SECRET},
            timeout=20,
        )
    except Exception as e:
        die(f"could not reach the Worker: {type(e).__name__}")
    if r.status_code != 200:
        die(f"Worker answered HTTP {r.status_code}")
    print(f"Reported {len(results)} account(s) to the Worker.", flush=True)


if __name__ == "__main__":
    asyncio.run(main())
