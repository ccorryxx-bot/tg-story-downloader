"""Run from the repo root:  python -m unittest discover -s scripts -p "test_*.py" -v

Checks what download_story.py tells the dashboard (/run and /sync) for each way a run can end.
Needs telethon + requests installed (same as the workflow). Nothing here talks to Telegram or
the Worker: the network, the Telegram client and the story helpers are all faked.
"""

import asyncio
import os
import unittest
from types import SimpleNamespace
from unittest import mock

os.environ.setdefault("TG_API_ID", "1")

import download_story as dl  # noqa: E402


class FakeClient:
    def __init__(self, *a, **k):
        pass

    async def connect(self):
        pass

    async def is_user_authorized(self):
        return True

    async def disconnect(self):
        pass


def stories(*ids):
    return [SimpleNamespace(id=i, media=object()) for i in ids]


class RunReportTests(unittest.TestCase):
    def run_cli(self, *, link="https://t.me/kira", visible=(), known=(), stored_ok=True,
                fetch_failed="", authorized=True, send_ok=True):
        """Run the whole CLI path; return (posts, exit_code)."""
        posts = []

        def fake_post(url, json=None, **kw):
            posts.append((url.rsplit("/", 1)[-1], json))
            return SimpleNamespace(status_code=200)

        async def fake_fetch(client, source):
            dl.RUN["fetch_failed"] = fetch_failed
            return stories(*visible)

        async def fake_send(client, story, label):
            return send_ok, f"/tmp/story_{story.id}", False

        class AuthClient(FakeClient):
            async def is_user_authorized(self_inner):
                return authorized

        dl.RUN.update(state="done", note="", fetch_failed="")
        patches = [
            mock.patch.object(dl, "STORY_LINK", link),
            mock.patch.object(dl, "SOURCE_ID", "5"),
            mock.patch.object(dl, "INGEST_URL", "https://w.example"),
            mock.patch.object(dl, "INGEST_SECRET", "s"),
            mock.patch.object(dl, "PEER_ID", ""),
            mock.patch.object(dl, "TelegramClient", AuthClient),
            mock.patch.object(dl, "fetch_stories", fake_fetch),
            mock.patch.object(dl, "known_story_ids", lambda: set(known)),
            mock.patch.object(dl, "send_story", fake_send),
            mock.patch.object(dl, "store_and_cleanup", lambda *a: stored_ok if not callable(stored_ok) else stored_ok(*a)),
            mock.patch.object(dl, "send_message", lambda *a, **k: None),
            mock.patch.object(dl.requests, "post", fake_post),
        ]
        for p in patches:
            p.start()
        try:
            code = 0
            try:
                dl.run_cli()
            except SystemExit as e:
                code = e.code
        finally:
            for p in patches:
                p.stop()
        return posts, code

    def test_nothing_visible_is_a_finished_check_not_a_failure(self):
        posts, code = self.run_cli(visible=())
        self.assertEqual(code, 0)
        self.assertEqual(posts[0], ("run", {"state": "running", "detail": ""}))
        self.assertIn(("sync", {"seen": 0, "new": 0, "missing": 0}), posts)
        self.assertEqual(posts[-1][1]["state"], "done")
        self.assertIn("no stories visible", posts[-1][1]["detail"])

    def test_everything_already_stored(self):
        posts, code = self.run_cli(visible=(1, 2, 3), known=(1, 2, 3))
        self.assertEqual(code, 0)
        self.assertIn(("sync", {"seen": 3, "new": 0, "missing": 0}), posts)
        self.assertEqual(posts[-1], ("run", {"state": "done", "detail": "no new stories · 3 already stored"}))

    def test_new_stories_stored(self):
        posts, code = self.run_cli(visible=(1, 2, 3), known=(1,))
        self.assertEqual(code, 0)
        self.assertIn(("sync", {"seen": 3, "new": 2, "missing": 0}), posts)
        self.assertEqual(posts[-1], ("run", {"state": "done", "detail": "2 new stories stored"}))

    def test_partial_store_is_reported_as_failed_with_missing_count(self):
        posts, code = self.run_cli(visible=(1, 2), known=(), stored_ok=lambda story, *a: story.id == 1)
        self.assertEqual(code, 0)
        self.assertIn(("sync", {"seen": 2, "new": 1, "missing": 1}), posts)
        self.assertEqual(posts[-1], ("run", {"state": "failed", "detail": "1 of 2 not stored"}))

    def test_fetch_error_is_failed_and_exits_1(self):
        posts, code = self.run_cli(visible=(), fetch_failed="FloodWaitError")
        self.assertEqual(code, 1)
        self.assertEqual(posts[-1], ("run", {"state": "failed", "detail": "story fetch failed (FloodWaitError)"}))

    def test_session_not_authorized(self):
        posts, code = self.run_cli(authorized=False)
        self.assertEqual(code, 1)
        self.assertEqual(posts[-1], ("run", {"state": "failed", "detail": "downloader session not authorized"}))

    def test_single_story_link_that_is_missing_fails_and_never_syncs(self):
        posts, code = self.run_cli(link="https://t.me/kira/s/9", visible=())
        self.assertEqual(code, 1)
        self.assertNotIn("sync", [p[0] for p in posts])
        self.assertEqual(posts[-1][1]["state"], "failed")

    def test_nothing_downloaded_is_failed(self):
        posts, code = self.run_cli(visible=(1,), known=(), send_ok=False)
        self.assertEqual(code, 1)
        self.assertEqual(posts[-1], ("run", {"state": "failed", "detail": "nothing could be downloaded"}))


if __name__ == "__main__":
    unittest.main()
