"""Check every uploader session found in the secrets and report who each is.

Accounts come from the UPLOADER_* / UPLOADER1_* ... secret groups (see
uploader_accounts.py). GitHub secrets can't be read back through the API, so
this runner is the only place the sessions are visible. For each label it
connects with that account's own api id/hash, asks Telegram who the account
is, and sends the Worker ONLY public profile fields:

    {label, ok, user_id, username, name, error}

Session strings are never printed or sent. Errors are reported by exception
class name only. The Worker stores the result so the dashboard can list the
uploader accounts without anyone typing labels by hand.
"""

import asyncio
import os
import sys

import requests
from telethon import TelegramClient
from telethon.sessions import StringSession

from uploader_accounts import discover

INGEST_URL = os.environ.get("INGEST_URL", "").rstrip("/")
INGEST_SECRET = os.environ.get("INGEST_SECRET", "")


def die(message):
    print(f"❌ {message}", flush=True)
    sys.exit(1)


async def check(account):
    label = account.label
    client = None
    try:
        client = TelegramClient(StringSession(account.session), account.api_id, account.api_hash)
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
        premium = bool(getattr(me, "premium", False))  # Premium unlocks the non-24 h story lifetimes
        return {"label": label, "ok": True, "user_id": me.id, "username": username, "name": name, "premium": premium}
    except Exception as e:  # class name only: never echo anything session-related
        return {"label": label, "ok": False, "error": type(e).__name__}
    finally:
        if client is not None:
            try:
                await client.disconnect()
            except Exception:
                pass


async def main():
    if not (INGEST_URL and INGEST_SECRET):
        die("INGEST_URL / INGEST_SECRET not configured")
    accounts, problems = discover()
    if not accounts and not problems:
        die("no uploader secret found (expected UPLOADER_SESSIONS and/or UPLOADER1_SESSIONS ...)")

    results = []
    for problem in problems:  # secret exists but is unusable: show it on the dashboard, don't crash
        print(f"❌ {problem['label']} -> {problem['error']}", flush=True)
        results.append({"label": problem["label"], "ok": False, "error": problem["error"][:200]})

    for account in accounts:
        res = await check(account)
        if res["ok"]:
            print(f"✅ {res['label']} -> @{res.get('username') or '(no username)'} id {res['user_id']}"
                  f"{' ⭐ premium' if res.get('premium') else ''}", flush=True)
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
