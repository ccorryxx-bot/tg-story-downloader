import os
import re
import sys
import asyncio
import requests
from telethon.sync import TelegramClient
from telethon.sessions import StringSession
from telethon import functions

# ── Env ───────────────────────────────────────────────────────────────────────
API_ID          = int(os.environ.get("TG_API_ID", 0))
API_HASH        = os.environ.get("TG_API_HASH", "")
STRING_SESSION  = os.environ.get("TG_STRING_SESSION", "")
BOT_TOKEN       = os.environ.get("MASTER_BOT_TOKEN", "")

# ── Workflow inputs ───────────────────────────────────────────────────────────
STORY_LINK      = os.environ.get("STORY_LINK", "")
CHAT_ID         = os.environ.get("CHAT_ID", "")

STORY_LINK_RE = re.compile(r"https?://t\.me/([a-zA-Z0-9_]+)/s/(\d+)", re.I)


def send_message(text):
    if not BOT_TOKEN or not CHAT_ID:
        print(text)
        return
    try:
        requests.post(
            f"https://api.telegram.org/bot{BOT_TOKEN}/sendMessage",
            json={"chat_id": CHAT_ID, "text": text},
            timeout=10,
        )
    except Exception as e:
        print(f"[WARN] send_message: {e}")


def send_video(local_path, caption=""):
    with open(local_path, "rb") as f:
        r = requests.post(
            f"https://api.telegram.org/bot{BOT_TOKEN}/sendVideo",
            data={"chat_id": CHAT_ID, "caption": caption},
            files={"video": f},
            timeout=120,
        )
    return r.status_code == 200


def send_photo(local_path, caption=""):
    with open(local_path, "rb") as f:
        r = requests.post(
            f"https://api.telegram.org/bot{BOT_TOKEN}/sendPhoto",
            data={"chat_id": CHAT_ID, "caption": caption},
            files={"photo": f},
            timeout=120,
        )
    return r.status_code == 200


async def main():
    match = STORY_LINK_RE.search(STORY_LINK)
    if not match:
        send_message(f"❌ Invalid story link: {STORY_LINK}")
        sys.exit(1)

    username, story_id = match.group(1), int(match.group(2))

    send_message(f"📡 Session connecting — @{username}/{story_id}...")
    client = TelegramClient(
        StringSession(STRING_SESSION), API_ID, API_HASH,
        connection_retries=None, request_retries=5,
    )
    await client.connect()
    if not await client.is_user_authorized():
        send_message("❌ Session not authorized — TG_STRING_SESSION check ပါ")
        sys.exit(1)

    try:
        result = await client(
            functions.stories.GetStoriesByIDRequest(peer=username, id=[story_id])
        )
    except Exception as e:
        send_message(f"❌ Story fetch failed (privacy/expired?): {e}")
        await client.disconnect()
        sys.exit(1)

    if not result.stories:
        send_message("❌ Story not found — expired or private (friend-list only)")
        await client.disconnect()
        sys.exit(1)

    story = result.stories[0]
    if not story.media:
        send_message("❌ Story has no downloadable media")
        await client.disconnect()
        sys.exit(1)

    local_path = f"/tmp/story_{story_id}"
    send_message("📥 Downloading story media...")
    await client.download_media(story.media, file=local_path)
    await client.disconnect()

    # Figure out which file got written (Telethon appends the right extension)
    import glob
    matches = glob.glob(local_path + "*")
    if not matches:
        send_message("❌ Download failed — no file written")
        sys.exit(1)
    file_path = matches[0]

    send_message("☁️ Sending back to Telegram...")
    is_video = file_path.lower().endswith((".mp4", ".mov", ".webm"))
    ok = send_video(file_path, caption=f"@{username} story") if is_video \
        else send_photo(file_path, caption=f"@{username} story")

    os.remove(file_path)

    if ok:
        send_message("✅ Done!")
    else:
        send_message("❌ Send back to Telegram failed")
        sys.exit(1)


if __name__ == "__main__":
    asyncio.run(main())
