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


Dialect = Literal["eg", "gulf", "levant", "msa"]

# Words that mark a dialect. Egyptian is the common case for Raqimo's leads.
_EG = re.compile(r"(عايز|عاوز|عايزه|عاوزه|ازاي|إزاي|ازيك|إزيك|كده|كدا|دلوقتي|دلوقت|مش |بكام|ايه|إيه|اوي|أوي|خالص|فين|ليه|"
                 r"بتاع|بتاعت|حضرتك|يعني|لسه|برضه|كويس|ماشي|عشان|علشان|بقى|هو انا|ابعتلي|بيكلموني)")
_GULF = re.compile(r"(ابغى|أبغى|ابي |أبي |وش |ايش|إيش|شلون|زين|حيل|مب |وايد|الحين|يبه|عساك)")
_LEVANT = re.compile(r"(بدي|شو |هيك|هلق|هلأ|كتير|منيح|ليش|كيفك|شلونك|تبعك|مشان)")


def dialect(texts: Iterable[Optional[str]]) -> Optional[Dialect]:
    """Arabic dialect from the person's own messages (newest first), or None when not Arabic / unclear.

    Franco-Arabic (Latin letters + digits) is almost always Egyptian for Raqimo's users.
    """
    eg = gulf = lev = 0
    arabic = False
    for t in texts:
        if not t:
            continue
        if detect(t) != "ar":
            continue
        arabic = True
        if not _AR.search(t) and _FRANCO.search(t):
            eg += 2
            continue
        eg += len(_EG.findall(t))
        gulf += len(_GULF.findall(t))
        lev += len(_LEVANT.findall(t))
    if not arabic:
        return None
    best = max(eg, gulf, lev)
    if best == 0:
        return "msa"
    return "eg" if eg == best else ("gulf" if gulf == best else "levant")


_DIALECT_NOTE = {
    "eg": " Write in Egyptian Arabic (عامية مصرية), the way they write — friendly and natural, not formal Fusha.",
    "gulf": " Write in Gulf Arabic, matching how they write.",
    "levant": " Write in Levantine Arabic, matching how they write.",
    "msa": " Use clear Modern Standard Arabic unless they switch to a dialect.",
}


def instruction(lang: Optional[Lang], *, dialect_note: bool = True, dialect: Optional[str] = None) -> Optional[str]:
    """The final system message that pins the reply language (and Arabic dialect when known), or None when unknown."""
    if lang == "en":
        return ("LANGUAGE: The person is writing in English. Write your entire reply in English, "
                "even if the business details, catalog, data or earlier messages are in Arabic. "
                "Keep product and people names as written.")
    if lang == "ar":
        tail = ""
        if dialect_note:
            tail = _DIALECT_NOTE.get(dialect or "", " Match their dialect (Egyptian Arabic stays Egyptian Arabic).")
        return ("LANGUAGE: The person is writing in Arabic. Write your entire reply in Arabic, "
                f"even if the business details or data are in English.{tail}")
    return None
