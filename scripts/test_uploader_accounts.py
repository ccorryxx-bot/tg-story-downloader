"""Run from the repo root:  python -m unittest discover -s scripts -p "test_*.py" -v

All values are fake. Nothing here talks to Telegram.
"""

import unittest

from uploader_accounts import discover, find

S1, S2 = "1BVtsFAKESESSIONONE", "1BVtsFAKESESSIONTWO"


class DiscoverTests(unittest.TestCase):
    def test_nothing_configured(self):
        self.assertEqual(discover({}), ([], []))

    def test_two_bare_sessions_each_with_own_credentials(self):
        env = {
            "UPLOADER_SESSIONS": S1, "UPLOADER_TG_API_ID": "111", "UPLOADER_TG_API_HASH": "hash-a",
            "UPLOADER1_SESSIONS": S2, "UPLOADER1_TG_API_ID": "222", "UPLOADER1_TG_API_HASH": "hash-b",
        }
        accounts, problems = discover(env)
        self.assertEqual(problems, [])
        self.assertEqual([a.label for a in accounts], ["uploader", "uploader1"])
        self.assertEqual((accounts[0].api_id, accounts[0].api_hash, accounts[0].session), (111, "hash-a", S1))
        self.assertEqual((accounts[1].api_id, accounts[1].api_hash, accounts[1].session), (222, "hash-b", S2))

    def test_json_map_uses_shared_credentials(self):
        env = {
            "UPLOADER_SESSIONS": f'{{"main": "{S1}", "side": "{S2}"}}',
            "UPLOADER_TG_API_ID": "111", "UPLOADER_TG_API_HASH": "hash-a",
        }
        accounts, problems = discover(env)
        self.assertEqual(problems, [])
        self.assertEqual({a.label: a.api_id for a in accounts}, {"main": 111, "side": 111})

    def test_json_entry_can_carry_its_own_credentials(self):
        env = {
            "UPLOADER_SESSIONS": f'{{"x": {{"session": "{S1}", "api_id": 7, "api_hash": "h7"}}}}',
        }
        accounts, problems = discover(env)
        self.assertEqual(problems, [])
        self.assertEqual((accounts[0].api_id, accounts[0].api_hash), (7, "h7"))

    def test_bad_json_in_one_group_does_not_hide_the_other(self):
        env = {
            "UPLOADER_SESSIONS": '{"oops": ', "UPLOADER_TG_API_ID": "111", "UPLOADER_TG_API_HASH": "h",
            "UPLOADER1_SESSIONS": S2, "UPLOADER1_TG_API_ID": "222", "UPLOADER1_TG_API_HASH": "h2",
        }
        accounts, problems = discover(env)
        self.assertEqual([a.label for a in accounts], ["uploader1"])
        self.assertEqual(problems[0]["label"], "uploader")
        self.assertIn("not valid JSON", problems[0]["error"])

    def test_group_without_own_pair_falls_back_to_shared_pair(self):
        env = {"UPLOADER1_SESSIONS": S2, "UPLOADER_TG_API_ID": "111", "UPLOADER_TG_API_HASH": "hash-a"}
        accounts, problems = discover(env)
        self.assertEqual(problems, [])
        self.assertEqual((accounts[0].api_id, accounts[0].api_hash), (111, "hash-a"))

    def test_pair_is_never_mixed(self):
        env = {
            "UPLOADER1_SESSIONS": S2, "UPLOADER1_TG_API_ID": "222",  # hash missing on purpose
            "UPLOADER_TG_API_ID": "111", "UPLOADER_TG_API_HASH": "hash-a",
        }
        accounts, problems = discover(env)
        self.assertEqual(accounts, [])
        self.assertIn("UPLOADER1_TG_API_ID", problems[0]["error"])

    def test_non_numeric_api_id_is_a_problem(self):
        env = {"UPLOADER_SESSIONS": S1, "UPLOADER_TG_API_ID": "abc", "UPLOADER_TG_API_HASH": "h"}
        accounts, problems = discover(env)
        self.assertEqual(accounts, [])
        self.assertEqual(len(problems), 1)

    def test_pasted_quotes_and_newlines_are_cleaned(self):
        env = {"UPLOADER_SESSIONS": f'"{S1[:8]}\n{S1[8:]}"\n', "UPLOADER_TG_API_ID": "1", "UPLOADER_TG_API_HASH": "h"}
        accounts, _ = discover(env)
        self.assertEqual(accounts[0].session, S1)

    def test_same_label_in_two_secrets_is_kept_apart(self):
        env = {
            "UPLOADER_SESSIONS": f'{{"main": "{S1}"}}', "UPLOADER_TG_API_ID": "1", "UPLOADER_TG_API_HASH": "h",
            "UPLOADER1_SESSIONS": f'{{"Main": "{S2}"}}', "UPLOADER1_TG_API_ID": "2", "UPLOADER1_TG_API_HASH": "h2",
        }
        accounts, _ = discover(env)
        self.assertEqual([a.label for a in accounts], ["main", "Main-1"])

    def test_repr_never_shows_secrets(self):
        env = {"UPLOADER_SESSIONS": S1, "UPLOADER_TG_API_ID": "1", "UPLOADER_TG_API_HASH": "topsecrethash"}
        accounts, _ = discover(env)
        text = repr(accounts[0])
        self.assertNotIn(S1, text)
        self.assertNotIn("topsecrethash", text)

    def test_find_is_case_insensitive_and_never_guesses(self):
        env = {
            "UPLOADER_SESSIONS": S1, "UPLOADER_TG_API_ID": "1", "UPLOADER_TG_API_HASH": "h",
            "UPLOADER1_SESSIONS": S2, "UPLOADER1_TG_API_ID": "2", "UPLOADER1_TG_API_HASH": "h2",
        }
        accounts, _ = discover(env)
        self.assertEqual(find(accounts, "UPLOADER1").session, S2)
        self.assertIsNone(find(accounts, "acct-alpha"))
        self.assertIsNone(find(accounts, ""))


if __name__ == "__main__":
    unittest.main()
