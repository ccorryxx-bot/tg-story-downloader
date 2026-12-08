"""Source identity check and video handling. Needs telethon, requests, hachoir, imageio-ffmpeg, ffmpeg (optional)."""

import asyncio
import os
import shutil
import subprocess
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

os.environ.setdefault("TG_API_ID", "1")

import download_story as dl  # noqa: E402
import post_story as ps  # noqa: E402


class ResolveClient:
    def __init__(self, entity):
        self.entity = entity

    async def __call__(self, request):
        return SimpleNamespace(chats=[], users=[self.entity])


class IdentityTests(unittest.TestCase):
    def resolve(self, stored_id, actual_id):
        entity = SimpleNamespace(id=actual_id, first_name="A", last_name=None)
        with mock.patch.object(dl, "report_source_name") as report, \
                mock.patch.object(dl.utils, "get_input_peer", lambda e: e.id):
            peer = asyncio.run(dl.resolve_peer(ResolveClient(entity), dl.Source("kira", None, stored_id)))
        return peer, report

    def test_first_run_reports_the_id(self):
        peer, report = self.resolve("", 42)
        self.assertEqual(peer, 42)
        report.assert_called_once_with("A", 42)

    def test_same_account_passes(self):
        self.assertEqual(self.resolve("-10042", 42)[0], 42)

    def test_username_taken_by_someone_else_is_refused(self):
        with self.assertRaises(dl.SourceIdentityError):
            self.resolve("42", 99)


@unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg not installed")
class VideoMetadataTests(unittest.TestCase):
    def check(self, codec):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "v.mp4")
            subprocess.run(
                ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=s=720x1280:d=3",
                 "-f", "lavfi", "-i", "sine=d=3", "-c:v", codec, "-pix_fmt", "yuv420p",
                 "-c:a", "aac", "-movflags", "+faststart", path],
                check=True, capture_output=True,
            )
            duration, width, height = ps.video_metadata(path)
        self.assertEqual((width, height), (720, 1280))
        self.assertAlmostEqual(duration, 3, delta=0.2)

    def test_large_video_is_shrunk_and_small_one_untouched(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "big.mp4")
            subprocess.run(
                ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=720x1280:d=6",
                 "-vf", "noise=alls=60:allf=t", "-c:v", "libx264", "-b:v", "6M", "-pix_fmt", "yuv420p", path],
                check=True, capture_output=True,
            )
            limit = 2 * 1024 * 1024
            self.assertGreater(os.path.getsize(path), limit)
            small = ps.shrink_if_needed(path, 6, limit)
            self.assertLessEqual(os.path.getsize(small), limit)
            self.assertEqual(ps.shrink_if_needed(small, 6, limit), small)

    def test_h264(self):
        self.check("libx264")

    def test_h265(self):
        self.check("libx265")


if __name__ == "__main__":
    unittest.main()
