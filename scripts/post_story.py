"""Post one stored story from R2 as a story, using an uploader account.

The account is picked by the `label` input, which is the label the Worker
stored when "Sync accounts" ran (see uploader_accounts.py): `uploader`,
`uploader1`, ... for the UPLOADER_* / UPLOADER1_* secret groups, or the keys of
a JSON map. Each account is used with its own api id/hash. If the label matches
nothing this run FAILS instead of falling back to some other account, so a
story can never go out from the wrong account.

Only when no UPLOADER*_SESSIONS secret exists at all does the old single-account
chain apply: `UPLOADER_SESSION_<LABEL>`, `UPLOADER_SESSION_MAIN`, then
`UPLOADER_TG_STRING_SESSION`. The downloader throwaway in `TG_STRING_SESSION` is
never used to post.

Result is reported back to the Worker so the queue row leaves `posting`.
"""

import os
import re
import sys
import asyncio
import subprocess
import requests
import imageio_ffmpeg
from telethon.sync import TelegramClient
from telethon.sessions import StringSession
from telethon import functions, types
from hachoir.metadata import extractMetadata
from hachoir.parser import createParser

from caption_filter import usable_caption
from uploader_accounts import discover, find


POST_ID      = os.environ.get("POST_ID", "").strip()
STORY_ID     = os.environ.get("STORY_ID", "").strip()
LABEL        = os.environ.get("LABEL", "").strip()
MEDIA_TYPE   = os.environ.get("MEDIA_TYPE", "photo").strip()
VISIBILITY   = (os.environ.get("VISIBILITY", "public").strip() or "public")
PERIOD_HOURS = (os.environ.get("PERIOD_HOURS", "12").strip() or "12")
STORY_HOURS_ALLOWED = (6, 12, 24, 48)  # Telegram's story lifetimes (non-24 h ones need Premium)
# SendStory rejected 13+ MB uploads (MEDIA_FILE_INVALID) although Telegram documents 30 MB;
# the same clip re-encoded below 10 MB was accepted.
MAX_VIDEO_BYTES = 10 * 1024 * 1024
INGEST_URL   = os.environ.get("INGEST_URL", "").rstrip("/")
INGEST_SECRET = os.environ.get("INGEST_SECRET", "")

BOT_TOKEN    = os.environ.get("MASTER_BOT_TOKEN", "")
CHAT_ID      = os.environ.get("CHAT_ID", "")


def video_metadata(path):
    """(duration_seconds, width, height) read from the file; zeros when unreadable."""
    try:
        parser = createParser(path)
        if parser is None:
            return 0, 0, 0
        with parser:
            meta = extractMetadata(parser)
        duration = meta.get("duration").total_seconds() if meta.has("duration") else 0
        width = meta.get("width") if meta.has("width") else 0
        height = meta.get("height") if meta.has("height") else 0
        return duration, width, height
    except Exception as e:
        print(f"[WARN] video metadata unreadable: {type(e).__name__}", flush=True)
        return 0, 0, 0


def shrink_if_needed(path, duration, limit=MAX_VIDEO_BYTES):
    """Return `path`, or a re-encoded copy that fits under `limit` bytes."""
    if os.path.getsize(path) <= limit:
        return path
    seconds = duration or 60  # unreadable length: assume the story maximum
    audio_kbps = 96
    # Aim at 90 % of the limit so container overhead and rate spikes still fit.
    video_kbps = max(200, int(limit * 0.9 * 8 / seconds / 1000) - audio_kbps)
    video_kbps = min(video_kbps, 2500)
    out = f"{path}.small.mp4"
    subprocess.run(
        [imageio_ffmpeg.get_ffmpeg_exe(), "-v", "error", "-y", "-i", path,
         "-vf", "scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2",
         "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-g", "30",
         "-b:v", f"{video_kbps}k", "-maxrate", f"{video_kbps}k", "-bufsize", f"{video_kbps}k",
         "-c:a", "aac", "-b:a", f"{audio_kbps}k", "-movflags", "+faststart", out],
        check=True, timeout=600,
    )
    if os.path.getsize(out) > limit:
        raise ValueError("video is still too large after re-encoding")
    return out


def fail(message):
    """Report a failure to the Worker, to Telegram, and exit non-zero."""
    print(f"❌ {message}", flush=True)
    # The Worker alerts the admin when it receives the report; only speak up here
    # if it never got it, so one failure means one message.
    delivered = report(False, error=message)
    if not delivered and BOT_TOKEN and CHAT_ID:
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
        return False
    try:
        r = requests.post(
            f"{INGEST_URL}/api/ingest/post/{POST_ID}",
            json={"ok": ok, "error": error, "tg_story_id": tg_story_id},
            headers={"x-ingest-secret": INGEST_SECRET},
            timeout=15,
        )
        return r.status_code == 200
    except Exception as e:
        print(f"[WARN] result report failed: {type(e).__name__}", flush=True)
        return False


def fetch_story_caption():
    """Raw stored caption for STORY_ID, fetched over the ingest channel.

    The caption is never a workflow input (dispatch inputs are visible in
    Actions run metadata) and is never printed here. Any failure returns ""
    so the story still posts, just without a caption; whether the caption
    may be posted at all is usable_caption()'s call at SendStory time.
    """
    try:
        r = requests.get(
            f"{INGEST_URL}/api/ingest/story/{STORY_ID}/meta",
            headers={"x-ingest-secret": INGEST_SECRET},
            timeout=15,
        )
        if r.status_code != 200:
            print(f"[WARN] story meta fetch HTTP {r.status_code}", flush=True)
            return ""
        data = r.json()
    except Exception as e:
        print(f"[WARN] story meta fetch failed: {type(e).__name__}", flush=True)
        return ""
    caption = data.get("caption") if isinstance(data, dict) else None
    return caption if isinstance(caption, str) else ""


def label_slug(label):
    return re.sub(r"[^A-Za-z0-9]+", "_", label).strip("_").upper()


def legacy_credentials():
    """Old single-account chain, used only when no UPLOADER*_SESSIONS secret exists."""
    api_id = os.environ.get("UPLOADER_TG_API_ID", "").strip()
    api_hash = os.environ.get("UPLOADER_TG_API_HASH", "").strip()
    slug = label_slug(LABEL) if LABEL else ""
    keys = ([f"UPLOADER_SESSION_{slug}"] if slug and slug != "MAIN" else []) + [
        "UPLOADER_SESSION_MAIN",
        "UPLOADER_TG_STRING_SESSION",
    ]
    for key in keys:
        value = os.environ.get(key, "").strip()
        if value:
            print(f"[INFO] using {key}", flush=True)
            if not (api_id and api_hash):
                fail("UPLOADER_TG_API_ID / UPLOADER_TG_API_HASH missing")
            return api_id, api_hash, value
    fail(f"uploader credentials missing for label {LABEL!r} (looked in {', '.join(keys)})")


def resolve_credentials():
    """Return (api_id, api_hash, session) for LABEL, or fail. Never guesses an account."""
    accounts, problems = discover()
    if not accounts and not problems:
        return legacy_credentials()
    account = find(accounts, LABEL)
    if account:
        print(f"[INFO] using uploader account {account.label!r} ({account.origin})", flush=True)
        return account.api_id, account.api_hash, account.session
    broken = next((p for p in problems if p["label"].lower() == LABEL.lower()), None)
    if broken:
        fail(f"uploader {LABEL!r} cannot be used: {broken['error']}")
    known = ", ".join(a.label for a in accounts) or "none"
    fail(
        f"no uploader account with label {LABEL!r} in the secrets (known labels: {known}). "
        "Run Sync accounts on the dashboard."
    )


async def main():
    if not POST_ID or not STORY_ID:
        fail("POST_ID / STORY_ID input missing")
    if not (INGEST_URL and INGEST_SECRET):
        fail("INGEST_URL / INGEST_SECRET not configured")

    api_id, api_hash, session = resolve_credentials()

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

    raw_caption = fetch_story_caption()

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
        hours = int(PERIOD_HOURS)
    except ValueError:
        hours = 0
    if hours not in STORY_HOURS_ALLOWED:
        fail(f"story hours {PERIOD_HOURS!r} is not one of {', '.join(map(str, STORY_HOURS_ALLOWED))}")
    print(f"[INFO] story stays up for {hours} h", flush=True)

    try:
        # upload_file returns a bare InputFile; SendStory needs InputMedia, so
        # the upload has to be wrapped per media type.
        upload_path = local_path
        if MEDIA_TYPE == "video":
            upload_path = shrink_if_needed(local_path, video_metadata(local_path)[0])
            duration, width, height = video_metadata(upload_path)
            size_mb = os.path.getsize(upload_path) / 1048576
            print(f"[INFO] video {size_mb:.1f} MB, {width}x{height}, {duration:.1f} s", flush=True)
        uploaded = await client.upload_file(upload_path)
        if MEDIA_TYPE == "video":
            media = types.InputMediaUploadedDocument(
                mime_type="video/mp4",
                file=uploaded,
                attributes=[
                    types.DocumentAttributeVideo(
                        duration=duration, w=width, h=height, supports_streaming=True
                    )
                ],
            )
        else:
            media = types.InputMediaUploadedPhoto(file=uploaded)
        # Single caption gate: clean plain text only, otherwise no caption.
        caption = usable_caption(raw_caption)
        print(f"[INFO] story caption: {'attached' if caption else 'none'}", flush=True)
        result = await client(
            functions.stories.SendStoryRequest(
                peer=types.InputPeerSelf(),
                media=media,
                privacy_rules=[rule()],
                caption=caption,
                period=hours * 3600,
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
