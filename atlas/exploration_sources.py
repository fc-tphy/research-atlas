"""Versioned references and exploration-owned reading overlays. Never mutate originals."""

import json
import mimetypes
import re
from pathlib import Path
from urllib.parse import unquote, urljoin, urlsplit

from . import (
    author_names,
    catalog,
    connectors,
    formats,
    library,
    public_web,
    research_access,
    research_space,
    writing,
)
from . import exploration as xp
from .preview_content import EXTRA
from .store import AtlasError, get, now, require, set_setting, setting, sha, uid

IMAGE = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"}
TYPES = IMAGE | {".pdf", ".epub", ".md", ".markdown", ".txt", ".html", ".htm", ".tex"}


def fmt(name):
    return "image" if Path(name).suffix.lower() in IMAGE else formats.kind(name)


def book(c, wid, asset="", version="", ai=False):
    obj = get(c, wid, "work")
    data = obj["data"]
    scope = data.get("ai_scope", "local")
    if ai:
        require(
            scope in ("metadata", "full", "abstract", "summary"),
            "Library access restricted",
            403,
        )
    r = catalog.resolver(c, wid, asset or None, version or None)
    a = r["asset"]
    if asset:
        a = next((x for x in r["choices"] if x["id"] == asset), None)
        require(
            a and (not version or version == a["version"]),
            "Attachment version mismatch",
            409,
        )
    if not a and not version:
        versions = c.execute("SELECT id FROM versions WHERE work=?", (wid,)).fetchall()
        if len(versions) == 1:
            version = versions[0][0]
    label = (
        a["label"]
        if a
        else (
            c.execute("SELECT label FROM versions WHERE id=?", (version,)).fetchone()[0]
            if version
            else ""
        )
    )
    ids = data.get("ids", {})
    return {
        "kind": "work",
        "work": wid,
        "title": obj["title"],
        "authors": [author_names.display(name) for name in data.get("authors", [])],
        "year": data.get("year"),
        "doi": ids.get("doi"),
        "isbn": ids.get("isbn") or data.get("isbn"),
        "edition": data.get("edition"),
        "url": data.get("url"),
        "record_rev": obj["rev"],
        "asset": a["id"] if a else "",
        "version": a["version"] if a else version,
        "label": label if label not in ("未注明版本", library.UNSPECIFIED_VERSION) else "",
        "sha": a["sha"] if a else "",
        "format": fmt(a["filename"]) if a and a["readable"] else "metadata",
        "filename": a["filename"] if a else "",
        "full": scope == "full",
    }


def books(c, q="", ai=False, offset=0, *, node=""):
    result = []
    allowed = None
    if node:
        allowed = set(catalog.query(c, {"node": node, "recursive": True, "table": True})["result_ids"])
    query = q.strip().lower()
    tokens = re.sub(r"[\s-]", "", query)
    for row in c.execute(
        "SELECT id,title,data FROM objects WHERE kind='work' AND deleted=0 ORDER BY updated DESC"
    ):
        if allowed is not None and row["id"] not in allowed:
            continue
        d = json.loads(row["data"])
        fields = " ".join(
            [
                row["title"],
                author_names.search_text(map(author_names.display, d.get("authors", []))),
                *map(
                    str,
                    [d.get(k) for k in ("ids", "isbn", "year", "edition")],
                ),
            ]
        ).lower()
        if query and query not in fields and tokens not in re.sub(r"[\s-]", "", fields):
            continue
        if ai and d.get("ai_scope") not in ("metadata", "full", "abstract", "summary"):
            continue
        if offset:
            offset -= 1
            continue
        choices = catalog.resolver(c, row["id"])["choices"]
        for a in choices:
            result.append(book(c, row["id"], a["id"], ai=ai))
        present = {a["version"] for a in choices}
        for (version,) in c.execute(
            "SELECT id FROM versions WHERE work=?", (row["id"],)
        ):
            if version not in present:
                result.append(book(c, row["id"], version=version, ai=ai))
        if len(result) >= 75:
            break
    return result


def _activate(c, source):
    if source.pop("detached", False):
        xp.put(c, "source", source)
    return source


def detach(c, pid, sid):
    """Remove the project link, keeping the stable version for inline citations."""
    source = xp.owned(c, pid, "source", sid)
    require(not source.get("local") and not source.get("file"),
            "Only linked sources can be removed here", 422)
    affected = 0
    for note in xp.rows(c, "note", include_missing=True):
        if note["project"] != pid:
            continue
        refs = [r for r in note["refs"] if r["id"] != sid]
        if len(refs) != len(note["refs"]):
            xp.put(c, "note", {**note, "refs": refs})
            affected += 1
    xp.put(c, "source", {**source, "detached": True})
    return {"source": sid, "notes": affected}


def install(c, pid, info):
    xp.project(c, pid)
    identity = (
        "kind",
        "work",
        "asset",
        "version",
        "sha",
        "url",
        "owner",
        "path",
        "note",
    )
    for ref in xp.rows(c, "source"):
        if ref["project"] == pid and all(ref.get(k) == info.get(k) for k in identity):
            return _activate(c, ref)
    info = {k: v for k, v in info.items() if k != "detached"}
    return xp.put(
        c, "source", {**info, "id": uid("source"), "project": pid, "created": now()}
    )


def original(c, pid, p, ai=False):
    kind = p.get("kind", "work")
    if kind == "work":
        info = book(c, p["work"], p.get("asset", ""), p.get("version", ""), ai)
    elif kind == "note":
        n = xp.find(c, "note", p["note"])
        xp.project(c, n["project"], ai=ai)
        current = xp.read_note(c, n["project"], n["id"])
        info = {
            "kind": kind,
            "note": n["id"],
            "title": n["name"],
            "version": current["version"],
            "format": "markdown",
        }
    elif kind == "source" and not ai:
        source = xp.find(c, "source", p["source"])
        if source["project"] == pid:
            return _activate(c, source)
        if source.get("file"):
            return upload(
                c, pid, source["filename"], raw_data(c, source), source.get("url", "")
            )
        info = source
    else:
        info, _ = atlas_file(c, kind, p["owner"], p.get("path", ""), ai)
    return install(c, pid, info)


def atlas_file(c, kind, owner, path, ai=False):
    obj = get(c, owner)
    if ai:
        require(
            obj["data"].get("ai_scope", "full" if kind == "research" else "local")
            == "full",
            "Restricted record",
            403,
        )
    if kind == "research":
        require(obj["kind"] == "project" and path, "Choose a research file")
        b = research_space.binding(c, owner)
        if ai:
            research_access.check(b, path)
            require(
                not re.search(
                    r"(?i)(^|/)(?:\.env(?:\..*)?|\.ssh|\.aws|credentials(?:\.\w+)?|id_rsa|.*\.(?:key|pem|p12))($|/)",
                    path,
                ),
                "Sensitive files are excluded",
                403,
            )
        item = research_space.path_for(c, owner, path)
        require(
            item.is_file()
            and item.stat().st_size <= 64 * 1024**2
            and item.stat().st_nlink == 1,
            "Unavailable file",
        )
        raw = item.read_bytes()
        version = sha(raw)
    elif kind == "writing":
        require(
            obj["kind"] == "manuscript"
            and (not ai or obj["data"].get("ai_scope") == "full"),
            "Restricted manuscript",
            403,
        )
        s = setting(c, "writing." + owner, {})
        ref = s.get("files", {}).get(path)
        require(ref, "Choose a manuscript file", 404)
        raw = writing.body(c, owner, path, ref["rev"])
        version = s["head"]
    else:
        require(
            kind == "record" and obj["kind"] not in ("work", "manuscript", "project"),
            "Choose a readable record",
        )
        raw = (
            obj["data"].get("body")
            or obj["data"].get("goal")
            or json.dumps(obj["data"], ensure_ascii=False, indent=2)
        ).encode()
        version = str(obj["rev"])
    format_name = fmt(path) if Path(path).suffix.lower() in TYPES else "text"
    if format_name == "text" and (
        b"\0" in raw or path.lower().endswith((".nb", ".mat", ".docx"))
    ):
        format_name = "unavailable"
    return {
        "kind": kind,
        "owner": owner,
        "path": path,
        "title": obj["title"] + (" / " + path if path else ""),
        "version": version,
        "filename": path or "record.txt",
        "sha": sha(raw),
        "format": format_name,
    }, raw


def download(url):
    for _ in range(7):
        raw, h = connectors.fetch(url, limit=60 * 1024**2, public=True, web=True)
        if not raw and h.get("location"):
            url = urljoin(url, h["location"])
            continue
        require(raw, "Empty response", 422)
        name = Path(unquote(urlsplit(url).path)).name or "page"
        mime = h.get("content-type", "").split(";")[0].lower()
        if raw.startswith(b"%PDF"):
            mime = "application/pdf"
        ext = mimetypes.guess_extension(mime) or ""
        if mime in ("text/html", "application/xhtml+xml"):
            ext = ".html"
        if ext in TYPES and Path(name).suffix.lower() != ext:
            name += ext
        return name, raw, url
    raise AtlasError("Too many redirects", 502)


class WebMeta(public_web.Page):
    def __init__(self):
        super().__init__()
        self.meta = {}

    def handle_starttag(self, tag, attrs):
        super().handle_starttag(tag, attrs)
        item = dict(attrs)
        if tag == "meta":
            self.meta[item.get("name") or item.get("property")] = item.get(
                "content", ""
            )[:512]


def upload(c, pid, name, raw, url="", *, ai=False):
    suffix = Path(name).suffix.lower()
    require(
        suffix in TYPES | EXTRA and 0 < len(raw) <= 60 * 1024**2,
        "Unsupported file or file too large",
        422,
    )
    if suffix == ".pdf":
        require(b"%PDF-" in raw[:1024], "Invalid PDF", 422)
    digest = sha(raw)
    for a in c.execute(
        "SELECT a.id, v.work FROM assets a JOIN versions v ON a.version=v.id "
        "JOIN objects o ON v.work=o.id WHERE a.sha=? AND o.deleted=0",
        (digest,),
    ):
        try:
            ref = book(c, a["work"], a["id"], ai=ai)
            if ref["format"] != "metadata":
                return install(c, pid, ref)
        except AtlasError:
            continue
    for old in xp.rows(c, "source"):
        if (
            old["project"] == pid
            and old.get("sha") == digest
            and old.get("file")
            and old.get("url", "") == url
        ):
            return old
    path = "attachments/" + digest + suffix
    info = {
        "kind": "web" if url else "file",
        "filename": Path(name).name,
        "title": Path(name).name,
        "format": fmt(name),
        "file": path,
        "version": digest,
        "sha": digest,
        "url": url,
        "retrieved": now(),
    }
    if suffix in (".html", ".htm"):
        parser = WebMeta()
        parser.feed(raw.decode("utf-8", "replace"))
        meta = parser.meta
        info.update(
            title="".join(parser.title).strip()[:500] or info["title"],
            authors=[meta.get("author") or meta.get("citation_author") or ""],
            published=meta.get("article:published_time")
            or meta.get("citation_publication_date"),
        )
    if any(x.get("file") == path and x["project"] == pid for x in xp.rows(c, "source")):
        require(sha(xp.content(c, pid, path)) == digest, "Attachment changed", 409)
    else:
        xp.write(c, pid, path, raw)
    return install(c, pid, info)


def raw_data(c, s, *, ai=False):
    pid = s["project"]
    xp.project(c, pid, ai=ai)
    if s["kind"] == "work":
        info = book(c, s["work"], s["asset"], s["version"], ai)
        require(
            not ai or info["full"], "Only bibliographic information is authorized", 403
        )
        require(s["asset"], "No original is attached", 404)
        raw = library.asset_bytes(library.asset(c, s["asset"]))
    elif s["kind"] == "note":
        n = xp.find(c, "note", s["note"])
        xp.project(c, n["project"], ai=ai)
        raw = xp.content(c, n["project"], n["name"])
    elif "file" in s:
        raw = xp.content(c, pid, s["file"])
    else:
        _, raw = atlas_file(c, s["kind"], s["owner"], s["path"], ai)
    require(
        sha(raw) == (s.get("sha") or s["version"]),
        "Source changed. The saved quotation still refers to the original version.",
        409,
    )
    return raw


def section(c, s, index=0, *, ai=False):
    raw = raw_data(c, s, ai=ai)
    require(s["format"] not in ("unavailable", "image"), "No readable text", 422)
    if s.get("asset"):
        parts = list(
            c.execute(
                "SELECT title,body FROM extraction_sections WHERE asset=? ORDER BY seq",
                (s["asset"],),
            )
        )
    else:
        parts = []
    if not parts:
        if s["format"] == "text":
            try:
                parts = [{"title": s["title"], "body": raw.decode()}]
            except UnicodeError:
                raise AtlasError("No readable text", 422)
        else:
            try:
                parts = formats.sections(
                    {"filename": s.get("filename") or "note.md", "id": s["id"]}, raw
                )
            except Exception as exc:
                raise AtlasError("Cannot decode this source", 422) from exc
    require(0 <= index < len(parts), "Page or chapter unavailable", 404)
    return {
        "section": index,
        "outline": [r["title"] for r in parts],
        "text": parts[index]["body"],
        "version": s["version"],
        "source": s["id"],
    }


def associate(c, pid, nid, p):
    n = xp.owned(c, pid, "note", nid)
    source = xp.owned(c, pid, "source", p["source"])
    sid = source["id"]
    current = next((r for r in n["refs"] if r["id"] == sid), {"id": sid})
    n["refs"] = [r for r in n["refs"] if r["id"] != sid]
    if not p.get("unlink"):
        _activate(c, source)
        current["location"] = str(p.get("location", current.get("location", "")))[:512]
        n["refs"].insert(0 if p.get("primary") else len(n["refs"]), current)
    return xp.put(c, "note", n)


def reverse(c, pid, sid="", nid="", all_projects=False):
    s = xp.owned(c, pid, "source", sid) if sid else None
    if nid:
        xp.owned(c, pid, "note", nid)
    keys = {
        r["id"]
        for r in xp.rows(c, "source")
        if (
            s
            and (
                r["id"] == sid
                or (s.get("work") and r.get("work") == s["work"])
                or (not s.get("work") and s.get("sha") and r.get("sha") == s["sha"])
            )
        )
        or (nid and r.get("note") == nid)
    }
    matches = []
    for n in xp.rows(c, "note"):
        if n["project"] != pid and not all_projects:
            continue
        if nid in n.get("links", []) or any(r["id"] in keys for r in n["refs"]):
            matches.append(n)
    return matches


def copy_refs(c, n, target, text):
    for src in list(xp.rows(c, "source")):
        key = src["id"]
        if src["project"] != n["project"] or not (
            any(r["id"] == key for r in n["refs"]) or key in text
        ):
            continue
        dest = (
            upload(c, target, src["filename"], raw_data(c, src), src.get("url", ""))
            if src.get("file")
            else install(c, target, src)
        )
        for r in n["refs"]:
            if r["id"] == key:
                r["id"] = dest["id"]
        text = text.replace("#source/" + key, "#source/" + dest["id"]).replace(
            "#image/" + key, "#image/" + dest["id"]
        )
    return text


def overlay(c, pid, sid, p):
    src = xp.owned(c, pid, "source", sid)
    key = xp.PREFIX + "marks." + sid
    marks = setting(c, key, [])
    if p.get("erase"):
        remove = {(m["id"], m["rev"]) for m in p["erase"]}
        require(
            remove <= {(m["id"], m["rev"]) for m in marks}, "Annotation changed", 409
        )
        set_setting(c, key, [m for m in marks if (m["id"], m["rev"]) not in remove])
        return {"removed": len(remove)}
    a = p["anchor"]
    color = p.get("color") or "#ead179"
    require(re.fullmatch(r"#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?", color), "Invalid color")
    m = {
        "id": uid("mark"),
        "rev": 1,
        "asset_id": sid,
        "version": src["version"],
        "style": p.get("style", "highlight"),
        "color": color,
        "body": str(p.get("body", ""))[:30000],
        "points": p.get("points", []),
        "created": now(),
        **{
            k: a[k]
            for k in (
                "pdf_page_index",
                "rects",
                "quote",
                "coordinates",
                "printed_page_label",
                "section",
                "offset",
            )
            if k in a
        },
    }
    require(len(json.dumps(m)) < 1000000, "Annotation too large")
    set_setting(c, key, [*marks, m])
    return m


def alternatives(c, src):
    """Resolve the live identity without changing the evidence pinned in any note."""
    kind = src["kind"]
    if kind == "work":
        choices = catalog.resolver(c, src["work"])["choices"]
        result = [book(c, src["work"], a["id"]) for a in choices]
        attached = {a["version"] for a in choices}
        for (vid,) in c.execute("SELECT id FROM versions WHERE work=?", (src["work"],)):
            if vid not in attached:
                result.append(book(c, src["work"], version=vid))
        return result
    if kind == "note":
        row = xp.find(c, "note", src["note"])
        n = xp.read_note(c, row["project"], row["id"])
        return [
            {"kind": kind, "title": n["name"], "note": n["id"], "version": n["version"]}
        ]
    if kind in ("research", "writing", "record"):
        current, _ = atlas_file(c, kind, src["owner"], src["path"])
        return [current]
    return [
        s
        for s in xp.rows(c, "source")
        if s["project"] == src["project"]
        and (s["id"] == src["id"] or (src.get("url") and s.get("url") == src["url"]))
    ]
