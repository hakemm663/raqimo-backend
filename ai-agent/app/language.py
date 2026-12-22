"""Which language to answer in.

"Reply in the person's language" alone is not enough: the business data, the
catalog and earlier turns are often Arabic, and the model follows them even
when the person just wrote in English. So the agent decides the language in
code from the person's own words and pins it as the last instruction.
"""
from __future__ import annotations

import re
from typing import Iterable, Literal, Optional

Lang = Literal["ar", "en"]

_AR = re.compile(r"[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]")
_LATIN = re.compile(r"[A-Za-z]")
# Franco-Arabic ("3ayez", "ezayak", "7aga") is Arabic written in Latin letters.
_FRANCO = re.compile(r"\b\w*[2375689]\w*[a-z]\w*\b|\b(ezay|ezayak|ezayek|3ayez|3ayza|keda|kda|ana|enta|enty|mesh|msh|shokran|tamam|ahlan|7aga|ya3ni|leh|feen|fen|emta|bkam|bekam)\b", re.I)


def detect(text: Optional[str]) -> Optional[Lang]:
    """'ar', 'en', or None when the text has no letters (e.g. "?", "👍", "500")."""
    if not text:
        return None
    ar = len(_AR.findall(text))
    latin = len(_LATIN.findall(text))
    if ar == 0 and latin == 0:
        return None
    if ar >= latin:
        return "ar"
    if _FRANCO.search(text):
        return "ar"
    return "en"


def pick(latest: Optional[str], earlier: Iterable[Optional[str]] = (), hint: Optional[str] = None) -> Optional[Lang]:
    """Latest message first; if it has no letters, the person's earlier messages (newest first); then the hint."""
    lang = detect(latest)
    if lang:
        return lang
    for t in earlier:
        lang = detect(t)
        if lang:
            return lang
    return hint if hint in ("ar", "en") else None


def instruction(lang: Optional[Lang], *, dialect_note: bool = True) -> Optional[str]:
    """The final system message that pins the reply language, or None when unknown."""
    if lang == "en":
        return ("LANGUAGE: The person is writing in English. Write your entire reply in English, "
                "even if the business details, catalog, data or earlier messages are in Arabic. "
                "Keep product and people names as written.")
    if lang == "ar":
        tail = " Match their dialect (Egyptian Arabic stays Egyptian Arabic)." if dialect_note else ""
        return ("LANGUAGE: The person is writing in Arabic. Write your entire reply in Arabic, "
                f"even if the business details or data are in English.{tail}")
    return None
