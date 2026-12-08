import os
import re
import sys
import asyncio
import requests
from concurrent.futures import ThreadPoolExecutor
from telethon.sync import TelegramClient
from telethon.sessions import StringSession
from telethon import functions, types, utils

# ── Env ───────────────────────────────────────────────────────────────────────
API_ID          = int(os.environ.get("TG_API_ID", 0))
API_HASH        = os.environ.get("TG_API_HASH", "")
STRING_SESSION  = os.environ.get("TG_STRING_SESSION", "")
BOT_TOKEN       = os.environ.get("MASTER_BOT_TOKEN", "")

# ── Workflow inputs ───────────────────────────────────────────────────────────
STORY_LINK      = os.environ.get("STORY_LINK", "")
CHAT_ID         = os.environ.get("CHAT_ID", "")
PEER_ID         = os.environ.get("PEER_ID", "").strip()
SOURCE_ID       = os.environ.get("SOURCE_ID", "").strip()
# QUIET=1 (scheduled polls): no per-run chatter and no copies sent back to the admin chat.
QUIET           = os.environ.get("QUIET", "0").strip() == "1"
INGEST_URL      = os.environ.get("INGEST_URL", "").rstrip("/")
INGEST_SECRET   = os.environ.get("INGEST_SECRET", "")

# Outcome of this run, reported to the dashboard at exit (see report_run). Never put
# secrets or raw exception text in the note: class names only.
RUN = {"state": "done", "note": "", "fetch_failed": ""}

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


class SourceIdentityError(Exception):
    """The username now points at a different Telegram account than before."""


def normalize_peer_id(value):
    """Bare positive id from "123", -100123 or None."""
    text = str(value or "").strip()
    if text.startswith("-100"):
        text = text[4:]
    text = text.lstrip("-")
    return int(text) if text.isdigit() else None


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


def note(text):
    """Progress chatter: always in the Actions log, in Telegram only when not QUIET."""
    if QUIET:
        print(text, flush=True)
    else:
        send_message(text)


def known_story_ids():
    """Story ids this source already has in R2, so a poll only fetches what is new.
    Any failure returns an empty set, i.e. the old download-everything behaviour."""
    try:
        r = requests.get(
            f"{INGEST_URL}/api/ingest/source/{SOURCE_ID}/known",
            headers={"x-ingest-secret": INGEST_SECRET},
            timeout=20,
        )
        if r.status_code == 200:
            return {int(i) for i in r.json().get("ids", [])}
        print(f"[WARN] known ids: HTTP {r.status_code}", flush=True)
    except Exception as e:
        print(f"[WARN] known ids: {type(e).__name__}", flush=True)
    return set()


def report_run(state, detail=""):
    """Tell the Worker where this run is (running / done / failed): the Sources page
    shows it live. Best effort: a failure here must never change the run's outcome."""
    if not ingest_ready():
        return
    payload = {"state": state, "detail": (detail or "")[:200]}
    if state == "failed" and RUN.get("pause"):
        payload["pause"] = True
    try:
        r = requests.post(
            f"{INGEST_URL}/api/ingest/source/{SOURCE_ID}/run",
            json=payload,
            headers={"x-ingest-secret": INGEST_SECRET},
            timeout=20,
        )
        if r.status_code != 200:
            print(f"[WARN] run report: HTTP {r.status_code}", flush=True)
    except Exception as e:
        print(f"[WARN] run report: {type(e).__name__}", flush=True)


def report_sync(seen, new, missing):
    """Tell the Worker what this whole-account run saw (the Sources page badge).
    Best effort: a failure just leaves the previous badge in place."""
    if not ingest_ready():
        return
    try:
        r = requests.post(
            f"{INGEST_URL}/api/ingest/source/{SOURCE_ID}/sync",
            json={"seen": seen, "new": new, "missing": missing},
            headers={"x-ingest-secret": INGEST_SECRET},
            timeout=20,
        )
        if r.status_code != 200:
            print(f"[WARN] sync report: HTTP {r.status_code}", flush=True)
    except Exception as e:
        print(f"[WARN] sync report: {type(e).__name__}", flush=True)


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


def entity_display_name(entity):
    """Telegram name of a user (first + last) or of a channel/chat (title)."""
    name = getattr(entity, "title", None) or " ".join(
        x for x in (getattr(entity, "first_name", None), getattr(entity, "last_name", None)) if x
    )
    return (name or "").strip()[:120]


def report_source_name(name, peer_id=None):
    """Tell the Worker this source's Telegram name (the Pools page shows it).
    Best effort: any failure just leaves the @username as the label."""
    if not ((name or peer_id) and ingest_ready()):
        return
    try:
        r = requests.post(
            f"{INGEST_URL}/api/ingest/source/{SOURCE_ID}/name",
            json={"name": name, "peer_id": peer_id},
            headers={"x-ingest-secret": INGEST_SECRET},
            timeout=20,
        )
        if r.status_code != 200:
            print(f"[WARN] source name: HTTP {r.status_code}", flush=True)
    except Exception as e:
        print(f"[WARN] source name: {type(e).__name__}", flush=True)


async def resolve_peer(client, source):
    """Turn the source into an input entity Telethon can actually use.

    `get_input_entity("name")` only works for peers the session already
    cached, so a fresh handle must be resolved over the network. The raw
    ResolveUsername call is used because Telethon's get_entity() gives up
    with "No user has ... as username" even when the peer is a channel.
    """
    expected = normalize_peer_id(source.peer_id)
    if source.username:
        try:
            found = await client(
                functions.contacts.ResolveUsernameRequest(username=source.username.lstrip("@"))
            )
        except Exception as e:
            print(f"[WARN] username resolve failed ({type(e).__name__}); trying peer id", flush=True)
        else:
            for entity in list(found.chats or []) + list(found.users or []):
                # A freed username can be taken by a stranger: never download theirs.
                if expected and entity.id != expected:
                    raise SourceIdentityError(source.label)
                report_source_name(entity_display_name(entity), entity.id)
                return utils.get_input_peer(entity)
            print("[WARN] resolve returned no entity", flush=True)
    if expected:
        # A fresh StringSession has no entity cache; the dialog list is the one
        # place a renamed channel/contact can still be found by id.
        async for dialog in client.iter_dialogs():
            if getattr(dialog.entity, "id", None) == expected:
                report_source_name(entity_display_name(dialog.entity), expected)
                return utils.get_input_peer(dialog.entity)
    raise ValueError(f"cannot resolve {source.label} (username changed or removed?)")


async def collect_stories(client, peer):
    """Live stories plus the pinned archive, keyed by story id."""
    found = {}
    try:
        live = await client(functions.stories.GetPeerStoriesRequest(peer=peer))
        items = live.stories
        if hasattr(items, "stories"):  # Stories container in some versions
            items = items.stories
        for story in items or []:
            found[story.id] = story
        print(f"[INFO] active stories: {len(found)}", flush=True)
    except Exception as e:
        print(f"[WARN] GetPeerStories failed: {e}", flush=True)

    offset = 0
    while True:
        page = await client(
            functions.stories.GetPinnedStoriesRequest(peer=peer, offset_id=offset, limit=100)
        )
        batch = list(page.stories or [])
        if not batch:
            break
        for story in batch:
            found.setdefault(story.id, story)
        offset = batch[-1].id
        if len(batch) < 100:
            break
    return found


async def join_channel(client, peer):
    """Join a channel so its story state becomes visible. True on success."""
    try:
        await client(functions.channels.JoinChannelRequest(channel=peer))
        print("[INFO] joined channel — retrying", flush=True)
    except Exception as e:
        if "AlreadyParticipant" not in type(e).__name__:
            print(f"[WARN] join failed: {e}", flush=True)
            return False
        print("[INFO] already joined — retrying", flush=True)
    await asyncio.sleep(3)
    return True


async def fetch_stories(client, source):
    """Resolve the story (or the whole story set) for a source."""
    try:
        peer = await resolve_peer(client, source)
        if source.single:
            result = await client(
                functions.stories.GetStoriesByIDRequest(peer=peer, id=[source.story_id])
            )
            return list(result.stories)

        me = await client.get_me()
        print(f"[INFO] session account: id={getattr(me,'id',None)} @{getattr(me,'username',None)}", flush=True)
        print(f"[INFO] peer={type(peer).__name__}", flush=True)

        found = await collect_stories(client, peer)
        if not found and isinstance(peer, types.InputPeerChannel):
            # A channel the session never joined exposes no story state at all
            # (GetPeerStories answers 0 and the archive is empty), so join it
            # once — the downloader account is disposable, and staying joined
            # makes every later run cheaper.
            if await join_channel(client, peer):
                found = await collect_stories(client, peer)
        print(f"[INFO] total stories incl. archive: {len(found)}", flush=True)

        # Deleted/skipped items carry no media; drop them early.
        return [found[k] for k in sorted(found) if getattr(found[k], "media", None)]
    except SourceIdentityError:
        send_message(
            f"🚨 {source.label}: username ကို တခြား account ယူထားပုံရတယ် (ID မကိုက်)။ "
            "Download ရပ်ပြီး source ကို pause လုပ်လိုက်တယ်။"
        )
        RUN.update(fetch_failed="SourceIdentityError", pause=True)
        return []
    except Exception as e:
        send_message(f"❌ Story fetch failed for {source.label} (privacy/expired?): {e}")
        RUN["fetch_failed"] = type(e).__name__
        return []


async def send_story(client, story, label):
    """Download one story, send it back, and return (sent_ok, path, is_video)."""
    if not story.media:
        return False, None, False

    local_path = f"/tmp/story_{story.id}"
    await client.download_media(story.media, file=local_path)

    # Figure out which file got written (Telethon appends the right extension)
    import glob
    matches = glob.glob(local_path + "*")
    if not matches:
        send_message(f"❌ Download failed for {label}/{story.id} — no file written")
        return False, None, False
    file_path = matches[0]

    is_video = file_path.lower().endswith((".mp4", ".mov", ".webm"))
    if QUIET:  # R2 is the archive; don't flood the admin chat on every poll
        return True, file_path, is_video
    ok = send_video(file_path, caption=f"{label} story") if is_video \
        else send_photo(file_path, caption=f"{label} story")

    if not ok:
        send_message(f"❌ Send back to Telegram failed for {label}/{story.id}")
    return ok, file_path, is_video


def ingest_ready():
    return bool(INGEST_URL and INGEST_SECRET and SOURCE_ID)


def store_and_cleanup(story, file_path, is_video):
    """Store one file, then always drop the local copy. Never raises."""
    try:
        return store_file(story, file_path, is_video)
    finally:
        try:
            os.remove(file_path)
        except OSError:
            pass


def store_file(story, file_path, is_video):
    """Push one finished file to the Worker so it lands in R2. Never raises."""
    params = {
        "story_id": story.id,
        "media_type": "video" if is_video else "photo",
        "caption": (getattr(story, "caption", "") or "")[:1024],
        "captured_at": story.date.isoformat() if getattr(story, "date", None) else "",
    }
    try:
        with open(file_path, "rb") as body:
            # The file object streams in chunks, so a 40-story run never holds
            # more than one file in memory.
            r = requests.post(
                f"{INGEST_URL}/api/ingest/source/{SOURCE_ID}",
                params=params,
                data=body,
                headers={
                    "x-ingest-secret": INGEST_SECRET,
                    "content-type": "video/mp4" if is_video else "image/jpeg",
                },
                timeout=120,
            )
        if r.status_code != 200:
            print(f"[WARN] store {story.id} failed: HTTP {r.status_code} {r.text[:200]}", flush=True)
            return False
        return True
    except Exception as e:
        print(f"[WARN] store {story.id} failed: {e}", flush=True)
        return False


async def main():
    username, story_id = parse_source(STORY_LINK)
    if not username:
        send_message(f"❌ Invalid story link or username: {STORY_LINK}")
        RUN.update(state="failed", note="invalid story link or username")
        sys.exit(1)

    source = Source(username, int(story_id) if story_id else None, PEER_ID)
    track_sync = ingest_ready() and not source.single
    RUN["pause"] = False
    report_run("running")

    note(f"📡 Session connecting — {source.label}...")
    if not source.single:
        note("📚 No story id in the link — pulling every active story")
    client = TelegramClient(
        StringSession(STRING_SESSION), API_ID, API_HASH,
        connection_retries=None, request_retries=5,
    )
    await client.connect()
    if not await client.is_user_authorized():
        send_message("❌ Session not authorized — TG_STRING_SESSION check ပါ")
        RUN.update(state="failed", note="downloader session not authorized")
        sys.exit(1)

    stories = await fetch_stories(client, source)
    if not stories:
        if source.single or RUN["fetch_failed"]:
            reason = f"story fetch failed ({RUN['fetch_failed']})" if RUN["fetch_failed"] else "story not found"
            RUN.update(state="failed", note=reason)
            if not RUN.get("pause"):  # the identity alert already said why
                send_message(f"❌ No story found for {source.label} — expired, private, or empty")
            await client.disconnect()
            sys.exit(1)
        # Whole-account run that simply sees nothing right now (none posted / all expired /
        # private): that is a finished check, not a failure.
        if track_sync:
            report_sync(0, 0, 0)
        RUN.update(state="done", note="no stories visible on Telegram right now")
        note(f"ℹ️ {source.label}: Telegram မှာ story မမြင်ရဘူး (မရှိသေးဘူး / expire / private)")
        await client.disconnect()
        return

    # Whole-account runs only fetch what R2 doesn't have yet (a single-story
    # link is an explicit request, so that one is always fetched).
    seen_total = len(stories)
    if track_sync:
        known = known_story_ids()
        fresh = [s for s in stories if s.id not in known]
        print(f"[INFO] {len(stories)} on Telegram, {len(known)} already stored, {len(fresh)} new", flush=True)
        if not fresh:
            report_sync(seen_total, 0, 0)
            RUN.update(state="done", note=f"no new stories · {seen_total} already stored")
            note(f"ℹ️ {source.label}: story အသစ်မရှိဘူး — {len(stories)} ခုလုံး သိမ်းပြီးသား")
            await client.disconnect()
            return
        stories = fresh

    note(f"📥 Downloading {len(stories)} story item(s): {[s.id for s in stories][:20]}")
    sent = 0
    stored = 0
    attempted = len(stories)
    # Uploads run off the event loop, a few at a time: the Telegram sends stay
    # in order but the run no longer pays one full round trip per file.
    pool = ThreadPoolExecutor(max_workers=4) if ingest_ready() else None
    pending = []
    for story in stories:
        try:
            ok, file_path, is_video = await send_story(client, story, f"@{source.username}")
            if ok:
                sent += 1
            if not file_path:
                continue
            if pool:
                # Store even when the send failed — R2 is the archive, and a
                # store miss must not fail the run.
                pending.append(pool.submit(store_and_cleanup, story, file_path, is_video))
            else:
                os.remove(file_path)
        except Exception as e:
            send_message(f"❌ Story @{source.username}/{story.id} failed: {e}")
    for future in pending:
        if future.result():
            stored += 1
    if pool:
        pool.shutdown()
    await client.disconnect()

    if track_sync:
        report_sync(seen_total, stored, max(0, attempted - stored))

    if not sent:
        RUN.update(state="failed", note="nothing could be downloaded")
        send_message("❌ Nothing could be downloaded")
        sys.exit(1)
    if attempted and stored < attempted:
        RUN.update(state="failed", note=f"{attempted - stored} of {attempted} not stored")
    else:
        RUN.update(state="done", note=f"{stored} new stories stored")

    if QUIET:
        if stored:
            send_message(f"🆕 {source.label}: story အသစ် {stored} ခု သိမ်းပြီးပြီ")
    elif ingest_ready():
        send_message(f"✅ Done — sent {sent}/{attempted}, stored {stored}/{attempted}")
    else:
        send_message(f"✅ Done — {sent}/{attempted} sent")


def run_cli():
    """Run main() and always tell the dashboard how it ended (done / failed)."""
    try:
        asyncio.run(main())
    except SystemExit as e:
        if e.code not in (None, 0) and RUN["state"] != "failed":
            RUN.update(state="failed", note=RUN["note"] or "stopped early")
        report_run(RUN["state"], RUN["note"])
        raise
    except Exception as e:
        import traceback
        traceback.print_exc()
        report_run("failed", f"crashed: {type(e).__name__}")
        sys.exit(1)
    else:
        report_run(RUN["state"], RUN["note"])


if __name__ == "__main__":
    run_cli()
