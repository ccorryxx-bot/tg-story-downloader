"""Find the uploader accounts that the workflows expose as env vars.

Secret naming (one "group" per Telegram account, each with its own app creds):

    UPLOADER_SESSIONS   UPLOADER_TG_API_ID   UPLOADER_TG_API_HASH    -> label "uploader"
    UPLOADER1_SESSIONS  UPLOADER1_TG_API_ID  UPLOADER1_TG_API_HASH   -> label "uploader1"
    UPLOADER2_* ... UPLOADER5_*                                       -> label "uploader2" ...

The value of `<GROUP>_SESSIONS` may be either
  * a bare Telethon StringSession  -> one account, label = the group label above
  * a JSON object                  -> {"my-label": "SESSION", ...} or
                                      {"my-label": {"session": "...", "api_id": 1, "api_hash": "..."}}

API id/hash come from the group's own `*_TG_API_ID/HASH` pair; a group that sets
neither falls back to the shared `UPLOADER_TG_API_*` pair. A pair is never mixed
(id from one place, hash from another). A JSON entry may override both itself.

The label is what the Worker stores per uploader and sends back as the `label`
input of Post Story, so `find(accounts, label)` is how a post picks its account.

Nothing in here ever prints a session or an api hash, and `Account.__repr__`
hides them too. Problems carry only env var names and fixed phrases.
"""

import json
import os
import re
from dataclasses import dataclass, field

# Keep in sync with the env blocks of sync-uploaders.yml and post-story.yml:
# a GitHub secret only reaches the script if the workflow names it.
GROUPS = ("", "1", "2", "3", "4", "5")

MAX_LABEL = 60  # the Worker rejects longer labels


@dataclass(frozen=True)
class Account:
    label: str
    api_id: int
    session: str = field(repr=False)
    api_hash: str = field(repr=False)
    origin: str = ""  # env var the session came from (a name, not a secret)


def _env(env, name):
    return (env.get(name) or "").strip()


def _clean_session(value):
    """Drop whitespace/newlines and wrapping quotes that sneak in when pasting."""
    return re.sub(r"\s+", "", str(value or "")).strip("\"'")


def _api_id(value):
    try:
        number = int(str(value).strip())
    except (TypeError, ValueError):
        return None
    return number if number > 0 else None


def _entries(raw, group_label):
    """Split one `<GROUP>_SESSIONS` value into [(label, session, api_id, api_hash)]."""
    if raw[0] in "{[":
        try:
            data = json.loads(raw)
        except ValueError:
            return [], "not valid JSON"
        if not isinstance(data, dict) or not data:
            return [], 'JSON must be a non-empty object like {"label": "session"}'
        out = []
        for key, value in data.items():
            label = str(key).strip()[:MAX_LABEL]
            if not label:
                continue
            if isinstance(value, dict):
                out.append((label, _clean_session(value.get("session")), value.get("api_id"), value.get("api_hash")))
            else:
                out.append((label, _clean_session(value), None, None))
        if not out:
            return [], "JSON object has no usable label"
        return out, None
    return [(group_label, _clean_session(raw), None, None)], None


def discover(env=None):
    """Return (accounts, problems).

    accounts: usable Account objects, labels unique (case-insensitive).
    problems: [{"label", "error"}] for secrets that exist but cannot be used.
    """
    env = os.environ if env is None else env
    accounts, problems, seen = [], [], set()

    for g in GROUPS:
        sessions_var = f"UPLOADER{g}_SESSIONS"
        raw = _env(env, sessions_var)
        if not raw:
            continue
        group_label = f"uploader{g}"
        id_var, hash_var = f"UPLOADER{g}_TG_API_ID", f"UPLOADER{g}_TG_API_HASH"
        if _env(env, id_var) or _env(env, hash_var):
            group_id, group_hash = _env(env, id_var), _env(env, hash_var)
            pair_vars = f"{id_var} / {hash_var}"
        else:
            group_id, group_hash = _env(env, "UPLOADER_TG_API_ID"), _env(env, "UPLOADER_TG_API_HASH")
            pair_vars = "UPLOADER_TG_API_ID / UPLOADER_TG_API_HASH"

        entries, error = _entries(raw, group_label)
        if error:
            problems.append({"label": group_label, "error": f"{sessions_var}: {error}"})
            continue

        for label, session, own_id, own_hash in entries:
            if not session:
                problems.append({"label": label, "error": f"{sessions_var}: empty session value"})
                continue
            if own_id or own_hash:
                api_id, api_hash = _api_id(own_id), str(own_hash or "").strip()
            else:
                api_id, api_hash = _api_id(group_id), group_hash
            if api_id is None or not api_hash:
                problems.append({"label": label, "error": f"API id/hash missing or invalid (set {pair_vars})"})
                continue
            if label.lower() in seen:  # same label in two secrets: keep both, tell them apart
                label = f"{label}-{g or '0'}"[:MAX_LABEL]
            seen.add(label.lower())
            accounts.append(Account(label=label, api_id=api_id, session=session, api_hash=api_hash, origin=sessions_var))

    return accounts, problems


def find(accounts, label):
    want = (label or "").strip().lower()
    for account in accounts:
        if account.label.lower() == want:
            return account
    return None
