"""Render BibTeX names for readers without rewriting authors or citation data."""

import re
import unicodedata
from functools import lru_cache


_MARKS = {
    "'": "\u0301", "\x60": "\u0300", '"': "\u0308", "^": "\u0302",
    "~": "\u0303", "=": "\u0304", ".": "\u0307", "u": "\u0306",
    "v": "\u030c", "H": "\u030b", "c": "\u0327", "k": "\u0328",
    "r": "\u030a", "d": "\u0323", "b": "\u0331",
}
_LETTERS = {
    "aa": "å", "AA": "Å", "o": "ø", "O": "Ø", "ss": "ß", "SS": "ẞ",
    "l": "ł", "L": "Ł", "ae": "æ", "AE": "Æ", "oe": "œ", "OE": "Œ",
    "dh": "ð", "DH": "Ð", "th": "þ", "TH": "Þ", "i": "ı", "j": "ȷ",
    "&": "&", "%": "%", "_": "_", "#": "#",
}
_ACCENT = re.compile(
    r"""\\(['"\x60^~=.]|[uvHckrdb](?![A-Za-z]))\s*(?:\{(\\[ij]|[A-Za-z])\}|(\\[ij]|[A-Za-z]))"""
)
_LETTER = re.compile(r"\\([A-Za-z]+|[&%_#])(?:\{\})?")


def _accent(match):
    letter = match[2] or match[3]
    return unicodedata.normalize("NFC", letter[-1] + _MARKS[match[1]])


def display(name):
    if not isinstance(name, str) or ("\\" not in name and "{" not in name and "~" not in name):
        return name
    return _decode(name)


@lru_cache(maxsize=2048)
def _decode(name):
    depth = 0
    for ch in name:
        depth += (ch == "{") - (ch == "}")
        if depth < 0:
            return name
    if depth:
        return name
    text = _ACCENT.sub(_accent, name)
    text = _LETTER.sub(lambda m: _LETTERS.get(m[1], m[0]), text)
    # Preserve unrecognized commands and their arguments verbatim.
    if "\\" in text:
        return name
    text = text.replace("{~n}", "ñ").replace("{~N}", "Ñ")
    return text.replace("{", "").replace("}", "").replace("~", " ")


def split(value):
    """Keep a protected organization such as {A and B} as one author."""
    authors = []
    start = depth = 0
    for match in re.finditer(r"[{}]|\s+and\s+|;", value):
        if match[0] == "{":
            depth += 1
        elif match[0] == "}":
            depth = max(0, depth - 1)
        elif depth == 0:
            authors.append(value[start:match.start()].strip())
            start = match.end()
    authors.append(value[start:].strip())
    return [name for name in authors if name]


def search_text(names):
    text = " ".join(names)
    if text.isascii():
        return text
    plain = "".join(ch for ch in unicodedata.normalize("NFD", text)
                    if not unicodedata.combining(ch))
    return text if plain == text else f"{text} {plain}"


def present(obj):
    """Project only bibliographic fields at read boundaries, never mutate a record."""
    if obj["kind"] == "person":
        return {**obj, "title": display(obj["title"])}
    if obj["kind"] != "work" or not obj["data"].get("authors"):
        return obj
    data = dict(obj["data"])
    data["authors"] = [display(name) for name in data["authors"]]
    if data.get("author_labels"):
        data["author_labels"] = {display(k): display(v) for k, v in data["author_labels"].items()}
    return {**obj, "data": data}
