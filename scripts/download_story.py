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
PEER_ID         = os.environ.get("PEER_ID", "").strip()

STORY_LINK_RE = re.compile(
    r"(?:https?://)?(?:www\.)?t\.me/([a-zA-Z0-9_]+)(?:/s/(\d+))?", re.I
)
BARE_USERNAME_RE = re.compile(r"^@?([a-zA-Z0-9_]{3,32})$")


def parse_source(raw):
    """Accept a story link, a bare channel link, or just a username/@username."""
    hit = STORY_LINK_RE.search(raw)
    if hit:
        return hit.group(1), hit.group(2)
    hit = BARE_USERNAME_RE.match(raw.strip())
    if hit:
        return hit.group(1), None
    return None, None


class Source:
    """One story to pull: a peer plus an optional single story id."""

    def __init__(self, username, story_id, peer_id=None):
        self.username = username
        self.story_id = story_id
        self.peer_id = peer_id

    @property
    def peer(self):
        # A numeric peer id survives username changes and works for
        # channels whose handle the session can't resolve.
        if self.peer_id:
            try:
                return int(self.peer_id)
            except ValueError:
                pass
        return self.username

    @property
    def label(self):
        return f"@{self.username}" + (f"/{self.story_id}" if self.story_id else "")

    @property
    def single(self):
        return self.story_id is not None


def send_message(text):
    # Always mirror to stdout: the Actions log is the only place to debug a
    # run after the fact, so the Telegram path must never be the only sink.
    print(text, flush=True)
    if not BOT_TOKEN or not CHAT_ID:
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


async def resolve_peer(client, source):
    """Turn the source into an input entity Telethon can actually use.

    A bare numeric id has no access_hash, so it only works once the session
    has cached the peer — the username is therefore tried first and the id
    kept as a fallback for handles that have since changed.
    """
    if source.username:
        try:
            return await client.get_input_entity(source.username)
        except Exception as e:
            print(f"[WARN] username resolve failed ({e}); trying peer id", flush=True)
    if source.peer_id:
        return await client.get_input_entity(source.peer)
    raise ValueError(f"cannot resolve {source.label}")


async def fetch_stories(client, source):
    """Resolve the story (or the whole active story set) for a source."""
    try:
        peer = await resolve_peer(client, source)
        if source.single:
            result = await client(
                functions.stories.GetStoriesByIDRequest(peer=peer, id=[source.story_id])
            )
            return list(result.stories)
        result = await client(functions.stories.GetPeerStoriesRequest(peer=peer))
        items = result.stories
        # Depending on the telethon version this is either a plain list or a
        # Stories container wrapping a vector.
        print(f"[INFO] peer-stories type={type(items).__name__} n={len(items) if hasattr(items, '__len__') else '?'}", flush=True)
        if hasattr(items, "stories"):
            items = items.stories
        print(f"[INFO] unwrapped n={len(items)} ids={[getattr(s, 'id', None) for s in items]}", flush=True)
        # Deleted/skipped items carry no media; drop them early.
        return [s for s in items if getattr(s, "media", None)]
    except Exception as e:
        send_message(f"❌ Story fetch failed for {source.label} (privacy/expired?): {e}")
        return []


async def send_story(client, story, label):
    """Download one story, send it back, and return True on success."""
    if not story.media:
        return False

    local_path = f"/tmp/story_{story.id}"
    await client.download_media(story.media, file=local_path)

    # Figure out which file got written (Telethon appends the right extension)
    import glob
    matches = glob.glob(local_path + "*")
    if not matches:
        send_message(f"❌ Download failed for {label}/{story.id} — no file written")
        return False
    file_path = matches[0]

    is_video = file_path.lower().endswith((".mp4", ".mov", ".webm"))
    ok = send_video(file_path, caption=f"{label} story") if is_video \
        else send_photo(file_path, caption=f"{label} story")

    os.remove(file_path)

    if not ok:
        send_message(f"❌ Send back to Telegram failed for {label}/{story.id}")
    return ok


async def main():
    username, story_id = parse_source(STORY_LINK)
    if not username:
        send_message(f"❌ Invalid story link or username: {STORY_LINK}")
        sys.exit(1)

    source = Source(username, int(story_id) if story_id else None, PEER_ID)

    send_message(f"📡 Session connecting — {source.label}...")
    if not source.single:
        send_message("📚 No story id in the link — pulling every active story")
    client = TelegramClient(
        StringSession(STRING_SESSION), API_ID, API_HASH,
        connection_retries=None, request_retries=5,
    )
    await client.connect()
    if not await client.is_user_authorized():
        send_message("❌ Session not authorized — TG_STRING_SESSION check ပါ")
        sys.exit(1)

    stories = await fetch_stories(client, source)
    if not stories:
        send_message(f"❌ No story found for {source.label} — expired, private, or empty")
        await client.disconnect()
        sys.exit(1)

    send_message(f"📥 Downloading {len(stories)} story item(s): {[s.id for s in stories][:20]}")
    sent = 0
    for story in stories:
        try:
            if await send_story(client, story, f"@{source.username}"):
                sent += 1
        except Exception as e:
            send_message(f"❌ Story @{source.username}/{story.id} failed: {e}")
    await client.disconnect()

    if not sent:
        send_message("❌ Nothing could be downloaded")
        sys.exit(1)

    send_message(f"✅ Done — {sent}/{len(stories)} sent")


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except SystemExit:
        raise
    except Exception:
        import traceback
        traceback.print_exc()
        sys.exit(1)
