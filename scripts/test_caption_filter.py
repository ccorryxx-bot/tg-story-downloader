"""Run from the repo root:  python -m unittest discover -s scripts -p "test_*.py" -v

A stored caption may be posted with the story only when it is clean plain
text: no URL/bare domain, no @username and no phone number anywhere in it.
The decision is whole-caption — a dirty caption is dropped entirely, never
"...the clean part is kept". The DB rows themselves are untouched by this.
"""

import unittest

from caption_filter import usable_caption


class UsableCaptionTests(unittest.TestCase):
    def assertRejected(self, raw):
        with self.subTest(raw=raw):
            self.assertEqual(usable_caption(raw), "")

    def test_clean_plain_text_is_kept(self):
        for text in [
            "hello world",
            "ဒီနေ့ အရမ်းပျော်တယ်",
            "Sunset from the river bank",
            "e.g. this one, our favourite",
            "3 photos from the 2024 trip",
            "Price 15000 Ks only",
            "It costs 19.99 dollars",
            "Meeting at 9:30 tomorrow",
            "၂၀၂၄ ခုနှစ်က ပုံများ",
        ]:
            with self.subTest(text=text):
                self.assertEqual(usable_caption(text), text)

    def test_surrounding_whitespace_is_trimmed(self):
        self.assertEqual(usable_caption("  hello world \n"), "hello world")

    def test_empty_inputs(self):
        for raw in [None, "", "   ", "\n\t "]:
            self.assertRejected(raw)

    def test_usernames_are_rejected(self):
        for text in [
            "@kira nice photo",
            "photo by @kira_99",
            "@username | https://xxxxx | 09xxxxxx",
            "＠kira photo",
        ]:
            self.assertRejected(text)

    def test_urls_and_bare_domains_are_rejected(self):
        for text in [
            "see https://example.com/story",
            "see http://example.com",
            "www.example.com",
            "t.me/kira/5",
            "example.com",
            "visit example.org today",
            "192.168.1.1",
        ]:
            self.assertRejected(text)

    def test_phone_numbers_are_rejected(self):
        for text in [
            "call 0945678901",
            "call 09 456 7890",
            "call 09-456-7890",
            "call 09 456 789",
            "call +95945678901",
            "call +95 9 456 7890",
            "call 95945678901",
            "ဖုန်း ၀၉၄၅၆၇၈၉၀၁",
            "097654321",
        ]:
            self.assertRejected(text)

    def test_short_numbers_in_plain_text_are_not_phones(self):
        for text in ["2024", "15000", "100 Ks", "room 101", "2 for 5000"]:
            with self.subTest(text=text):
                self.assertEqual(usable_caption(text), text)


if __name__ == "__main__":
    unittest.main()
