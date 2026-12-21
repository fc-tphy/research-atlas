"""Canonical INSPIRE BibTeX, cached by public identity, with a labelled local fallback."""
import re
import httpx
import bibtexparser

from . import connectors
from .store import AtlasError, db, get, set_setting, setting


def local_entry(work):
    data = work["data"]
    ids = data.get("ids", {})
    kind = data.get("type") if data.get("type") in ("book", "incollection", "inproceedings", "misc") else "article"
    fields = {"author": " and ".join(data.get("authors", [])), "title": "{" + work["title"] + "}",
              "eprint": ids.get("arxiv"), "archivePrefix": "arXiv" if ids.get("arxiv") else None,
              "doi": ids.get("doi"), "journal": data.get("journal"), "volume": data.get("volume"),
              "number": data.get("issue"), "pages": data.get("pages"), "publisher": data.get("publisher"),
              "year": data.get("year")}
    def value(s):
        return " ".join(str(s).split()).replace('"', "{\\textquotedbl}")
    rows = [f'    {key} = "{value(text)}"' for key, text in fields.items() if text]
    return "@" + kind + "{" + data["citekey"] + ",\n" + ",\n".join(rows) + "\n}"


def preview(wid):
    with db() as c:
        work = get(c, wid, "work")
        ids = work["data"].get("ids", {})
        ident = str(ids.get("inspire") or "")
        key = "inspire-bib:" + "|".join(str(ids.get(k) or "") for k in ("inspire", "doi", "arxiv"))
        saved = setting(c, key)
        if saved:
            return saved
    try:
        if not ident.isdigit():
            ident = ""
            for scheme in ("doi", "arxiv"):
                value = ids.get(scheme)
                if not value:
                    continue
                hits = connectors.query_provider("inspire", scheme + " " + value, 3)
                field = "dois" if scheme == "doi" else "arxiv_eprints"
                matches = {str(h["raw"]["id"]) for h in hits if any(
                    entry.get("value", "").casefold() == value.casefold() for entry in h["raw"]["metadata"].get(field, []))}
                if len(matches) == 1:
                    ident = matches.pop()
                    break
        if ident.isdigit():
            raw, _ = connectors.fetch("https://inspirehep.net/api/literature/" + ident, {"format": "bibtex"})
            text = raw.decode("utf-8").strip()
            if re.match(r"^@\w+\s*\{", text) and len(bibtexparser.loads(text).entries) == 1:
                result = {"text": text, "source": "INSPIRE", "record": ident}
                with db(True) as c:
                    set_setting(c, key, result)
                return result
    except (AtlasError, connectors.Temporary, httpx.RequestError, OSError, ValueError):
        pass
    return {"text": local_entry(work), "source": "local"}
