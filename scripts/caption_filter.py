"""Decide whether a stored story caption may be posted with the story.

Captions in the DB stay exactly as captured (many are contact-style, e.g.
"@username | https://... | 09..."). This module is the single gate at post
time: the whole caption is kept only when it is plain text — no URL or bare
domain, no @username and no phone number anywhere in it. Otherwise the story
is posted with an empty caption; the dirty parts are never stripped out and
the remainder kept. Callers must not log the caption itself.
"""

import re
import unicodedata

_USERNAME_RE = re.compile(r"[@＠][A-Za-z0-9_]+")
_URL_RE = re.compile(r"https?://|www\.|t\.me/|tg\.me/", re.IGNORECASE)
_DOMAIN_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9\-]*\.[A-Za-z]{2,}(?:\.[A-Za-z]{2,})*")
_IPV4_RE = re.compile(r"\b\d{1,3}(?:\.\d{1,3}){3}\b")
# A run of digits possibly spaced/dashed, e.g. "09 456-7890", "+95 9 456 7890".
_PHONE_CANDIDATE_RE = re.compile(r"\+?\d(?:[ \t\-().]*\d){5,}")


def _digits(text):
    """ASCII digits of `text`, folding e.g. Myanmar numerals to 0-9."""
    out = []
    for char in text:
        if unicodedata.category(char) == "Nd":
            out.append(str(unicodedata.digit(char)))
    return "".join(out)


def _looks_like_phone(match):
    digits = _digits(match)
    if match.startswith("+"):
        # An explicit '+' plus 7-15 digits is an international number.
        return 7 <= len(digits) <= 15
    if digits.startswith("09"):
        # Myanmar mobile: 09 + subscriber number (9-11 digits in total).
        return 8 <= len(digits) <= 11
    if digits.startswith("959") and len(digits) in (11, 12):
        # Myanmar international form without '+': 95 + 9xxxxxxxx(x).
        return True
    # Any other unbroken/spaced run of 9+ digits is not ordinary caption
    # text (years, prices and short counts stay well below this).
    return len(digits) >= 9


def usable_caption(raw):
    """Return the trimmed caption when it is clean plain text, else "".

    Empty/None/whitespace-only input also returns "". This is a
    whole-caption decision: one URL, @username or phone number anywhere
    rejects the entire caption.
    """
    if raw is None:
        return ""
    text = str(raw).strip()
    if not text:
        return ""
    if _USERNAME_RE.search(text) or _URL_RE.search(text):
        return ""
    if _DOMAIN_RE.search(text) or _IPV4_RE.search(text):
        return ""
    for match in _PHONE_CANDIDATE_RE.finditer(text):
        if _looks_like_phone(match.group(0)):
            return ""
    return text
