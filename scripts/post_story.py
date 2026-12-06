"""Post one stored story from R2 as a story, using an uploader account.

The uploader session is picked by label: `UPLOADER_SESSION_<LABEL>` (upper
cased), then `UPLOADER_SESSION_MAIN` (one-account default, whatever the label),
then `UPLOADER_TG_STRING_SESSION`. That keeps uploader and downloader accounts
separate — the downloader throwaway in `TG_STRING_SESSION` is never used to post.

Result is reported back to the Worker so the queue row leaves `posting`.
"""

import os
import re
import sys
import asyncio
import json
import requests
from telethon.sync import TelegramClient
from telethon.sessions import StringSession
from telethon import functions, types


POST_ID      = os.environ.get("POST_ID", "").strip()
STORY_ID     = os.environ.get("STORY_ID", "").strip()
LABEL        = os.environ.get("LABEL", "").strip()
MEDIA_TYPE   = os.environ.get("MEDIA_TYPE", "photo").strip()
VISIBILITY   = (os.environ.get("VISIBILITY", "public").strip() or "public")
INGEST_URL   = os.environ.get("INGEST_URL", "").rstrip("/")
INGEST_SECRET = os.environ.get("INGEST_SECRET", "")

BOT_TOKEN    = os.environ.get("MASTER_BOT_TOKEN", "")
CHAT_ID      = os.environ.get("CHAT_ID", "")


def fail(message):
    """Report a failure to the Worker, to Telegram, and exit non-zero."""
    print(f"❌ {message}", flush=True)
    report(False, error=message)
    if BOT_TOKEN and CHAT_ID:
        try:
            requests.post(
                f"https://api.telegram.org/bot{BOT_TOKEN}/sendMessage",
                json={"chat_id": CHAT_ID, "text": f"❌ Post #{POST_ID} failed: {message}"},
                timeout=10,
            )
        except Exception as e:
            print(f"[WARN] notify failed: {e}", flush=True)
    sys.exit(1)


def report(ok, error=None, tg_story_id=None):
    if not (INGEST_URL and INGEST_SECRET and POST_ID):
        return
    try:
        requests.post(
            f"{INGEST_URL}/api/ingest/post/{POST_ID}",
            json={"ok": ok, "error": error, "tg_story_id": tg_story_id},
            headers={"x-ingest-secret": INGEST_SECRET},
            timeout=15,
        )
    except Exception as e:
        print(f"[WARN] result report failed: {e}", flush=True)


def label_slug(label):
    return re.sub(r"[^A-Za-z0-9]+", "_", label).strip("_").upper()


def session_secret():
    """Resolve the session for this uploader label.

    Order: UPLOADER_SESSIONS JSON map, then UPLOADER_SESSION_<SLUG>, then
    UPLOADER_SESSION_MAIN, then the generic UPLOADER_TG_STRING_SESSION. The JSON
    map is the practical one for several accounts, since a label like
    "@nwaenwae_suh" is not a legal secret name and would otherwise need a
    workflow edit per account. A one-entry map is used for any label, so a
    single account does not have to match its key to the label.
    """
    slug = label_slug(LABEL) if LABEL else ""
    raw = os.environ.get("UPLOADER_SESSIONS", "").strip()
    if raw and LABEL:
        try:
            sessions = json.loads(raw)
        except ValueError:
            print("[WARN] UPLOADER_SESSIONS is not valid JSON", flush=True)
            sessions = {}
        if isinstance(sessions, dict):
            for key in (LABEL, LABEL.lower(), slug, slug.lower()):
                value = (sessions.get(key) or "").strip()
                if value:
                    print(f"[INFO] using UPLOADER_SESSIONS[{key}]", flush=True)
                    return value
            single = [str(v).strip() for v in sessions.values() if str(v).strip()]
            if len(single) == 1:
                keys = ", ".join(sessions)
                print(
                    f"[WARN] UPLOADER_SESSIONS has one entry ({keys}) and no key "
                    f"matches label {LABEL!r}; using it",
                    flush=True,
                )
                return single[0]
    if slug and slug != "MAIN":
        key = f"UPLOADER_SESSION_{slug}"
        value = os.environ.get(key, "").strip()
        if value:
            print(f"[INFO] using {key}", flush=True)
            return value
    value = os.environ.get("UPLOADER_SESSION_MAIN", "").strip()
    if value:
        print("[INFO] using UPLOADER_SESSION_MAIN", flush=True)
        return value
    value = os.environ.get("UPLOADER_TG_STRING_SESSION", "").strip()
    if value:
        print("[INFO] using UPLOADER_TG_STRING_SESSION", flush=True)
    return value


def credential_sources():
    """Human list of every place a session could have come from."""
    slug = label_slug(LABEL) if LABEL else ""
    seen = [f"UPLOADER_SESSIONS[{LABEL!r}]"]
    if slug and slug != "MAIN":
        seen.append(f"UPLOADER_SESSION_{slug}")
    seen += ["UPLOADER_SESSION_MAIN", "UPLOADER_TG_STRING_SESSION"]
    return seen


async def main():
    if not POST_ID or not STORY_ID:
        fail("POST_ID / STORY_ID input missing")
    if not (INGEST_URL and INGEST_SECRET):
        fail("INGEST_URL / INGEST_SECRET not configured")

    api_id = os.environ.get("UPLOADER_TG_API_ID", "").strip()
    api_hash = os.environ.get("UPLOADER_TG_API_HASH", "").strip()
    session = session_secret()
    if not (api_id and api_hash and session):
        missing = [
            name
            for name, value in (
                ("UPLOADER_TG_API_ID", api_id),
                ("UPLOADER_TG_API_HASH", api_hash),
                ("session", session),
            )
            if not value
        ]
        fail(
            f"uploader credentials missing for label {LABEL!r} "
            f"(missing: {', '.join(missing)}; looked in {', '.join(credential_sources())})"
        )

    # The media lives in R2; stream it down one file at a time. The extension
    # matters — without a video one Telegram treats the story as a document.
    suffix = "mp4" if MEDIA_TYPE == "video" else "jpg"
    local_path = f"/tmp/post_{STORY_ID}.{suffix}"
    try:
        with requests.get(
            f"{INGEST_URL}/api/ingest/story/{STORY_ID}",
            headers={"x-ingest-secret": INGEST_SECRET},
            stream=True,
            timeout=120,
        ) as r:
            if r.status_code != 200:
                fail(f"media fetch HTTP {r.status_code}")
            with open(local_path, "wb") as out:
                for chunk in r.iter_content(1024 * 256):
                    out.write(chunk)
    except Exception as e:
        fail(f"media fetch failed: {e}")

    client = TelegramClient(
        StringSession(session), int(api_id), api_hash,
        connection_retries=None, request_retries=5,
    )
    await client.connect()
    if not await client.is_user_authorized():
        fail("uploader session not authorized — check the secret value")

    # Who may see the story comes from the uploader's `post_visibility`.
    # If the Telethon build lacks the needed rule class we fail instead of
    # quietly falling back to something more public.
    rule_names = {
        "public": "InputPrivacyValueAllowAll",
        "contacts": "InputPrivacyValueAllowContacts",
        "close_friends": "InputPrivacyValueAllowCloseFriends",
    }
    rule = getattr(types, rule_names.get(VISIBILITY, ""), None)
    if rule is None:
        fail(f"visibility {VISIBILITY!r} is not supported by this Telethon build")
    print(f"[INFO] story visibility: {VISIBILITY}", flush=True)

    try:
        # upload_file returns a bare InputFile; SendStory needs InputMedia, so
        # the upload has to be wrapped per media type.
        uploaded = await client.upload_file(local_path)
        if MEDIA_TYPE == "video":
            media = types.InputMediaUploadedDocument(
                mime_type="video/mp4",
                file=uploaded,
                attributes=[
                    types.DocumentAttributeVideo(
                        duration=0, w=0, h=0, supports_streaming=True
                    )
                ],
            )
        else:
            media = types.InputMediaUploadedPhoto(file=uploaded)
        result = await client(
            functions.stories.SendStoryRequest(
                peer=types.InputPeerSelf(),
                media=media,
                privacy_rules=[rule()],
                caption="",
                period=86400,
            )
        )
    except Exception as e:
        await client.disconnect()
        os.path.exists(local_path) and os.remove(local_path)
        fail(f"SendStory failed: {e}")

    await client.disconnect()
    os.path.exists(local_path) and os.remove(local_path)

    # SendStory returns Updates, not a story object — the id lives in UpdateStoryID.
    tg_story_id = next(
        (u.id for u in getattr(result, "updates", []) if isinstance(u, types.UpdateStoryID)),
        getattr(result, "id", None),
    )
    print(f"✅ Post #{POST_ID} posted as story {tg_story_id}", flush=True)
    report(True, tg_story_id=tg_story_id)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except SystemExit:
        raise
    except Exception as e:
        import traceback
        traceback.print_exc()
        fail(str(e))
