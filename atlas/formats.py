"""Read immutable originals by content, keeping format-specific source coordinates."""

import codecs
import html
import io
import json
import mimetypes
import posixpath
import re
import zipfile
from html.parser import HTMLParser
from pathlib import PurePosixPath
from urllib.parse import quote, unquote, urlsplit
from xml.etree import ElementTree as ET
from pypdf import PdfReader
from pypdf.errors import LimitReachedError, PdfReadError
from . import pdf_input, pdf_navigation
from .store import dump, require, passage, remove_passage, sha, data_path

VERSION = "atlas-structure-2"
IMAGE = {".png", ".jpg", ".jpeg", ".webp", ".gif"}


def kind(filename):
    ext = PurePosixPath(filename).suffix.lower()
    return (
        "image"
        if ext in IMAGE
        else {
            ".pdf": "pdf",
            ".epub": "epub",
            ".md": "markdown",
            ".markdown": "markdown",
            ".html": "html",
            ".htm": "html",
            ".xhtml": "html",
            ".tex": "tex",
            ".txt": "text",
            ".bib": "text",
            ".csv": "text",
        }.get(ext, "file")
    )


def text_bytes(raw):
    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        if raw[:2] in (b"\xff\xfe", b"\xfe\xff"):
            return raw.decode("utf-16")
        return raw.decode("utf-8", errors="replace")


def text_window(path, offset, size):
    """Slice by decoded characters, retaining original CR/LF and text_bytes semantics."""
    with path.open("rb") as source:
        header = source.read(4000)
        require(b"\0" not in header, "二进制附件须用适合的工具读取")

        def read(encoding, errors="strict"):
            source.seek(0)
            decoder = codecs.getincrementaldecoder(encoding)(errors=errors)
            skip, left = offset, size
            pieces = []
            while True:
                block = source.read(64 * 1024)
                chunk = decoder.decode(block, final=not block)
                if left and skip < len(chunk):
                    piece = chunk[skip : skip + left]
                    pieces.append(piece)
                    left -= len(piece)
                skip = max(0, skip - len(chunk))
                if not block or (not left and errors == "replace"):
                    return "".join(pieces)

        # BOM-marked input must be validated through EOF. A later invalid byte
        # changes how text_bytes handles a UTF-8 BOM, even on the first page.
        if header.startswith(codecs.BOM_UTF8):
            try:
                return read("utf-8-sig")
            except UnicodeDecodeError:
                pass
        if header.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
            return read("utf-16")
        return read("utf-8", "replace")


def archive(content):
    book = zipfile.ZipFile(io.BytesIO(content))
    require(
        len(book.infolist()) < 12000
        and sum(z.file_size for z in book.infolist()) <= 256 * 1024**2,
        "EPUB 展开大小超限",
    )
    return book


def relative(base, href):
    parts = urlsplit(href)
    if parts.scheme or parts.netloc:
        return None
    target = (
        posixpath.normpath(posixpath.join(posixpath.dirname(base), unquote(parts.path)))
        if parts.path
        else base
    )
    return (
        None
        if target.startswith(("../", "/")) or "\\" in target or target == ".."
        else target
    )


def spine(content):
    with archive(content) as z:
        container = ET.fromstring(z.read("META-INF/container.xml"))
        elem = container.find(".//{*}rootfile")
        require(elem is not None, "EPUB 缺少内容清单")
        opf = elem.get("full-path")
        root = ET.fromstring(z.read(opf))
        manifest = {i.get("id"): i for i in root.findall(".//{*}manifest/{*}item")}
        sp = root.find("{*}spine")
        require(sp is not None, "EPUB 缺少阅读顺序")
        out = []
        pack = (list(root).index(sp) + 1) * 2
        titles = {}
        for m in manifest.values():
            if (
                "nav" in m.get("properties", "").split()
                or m.get("media-type") == "application/x-dtbncx+xml"
            ):
                filename = relative(opf, m.get("href", ""))
                try:
                    nav = ET.fromstring(z.read(filename))
                    for a in nav.findall(".//{*}a"):
                        titles[relative(filename, a.get("href", ""))] = "".join(
                            a.itertext()
                        ).strip()
                    for pt in nav.findall(".//{*}navPoint"):
                        link = pt.find("{*}content")
                        name = pt.find("{*}navLabel/{*}text")
                        if link is not None and name is not None:
                            titles[relative(filename, link.get("src", ""))] = name.text
                except (KeyError, ET.ParseError):
                    pass
        for index, ref in enumerate(list(sp)):
            idref = ref.get("idref")
            m = manifest.get(idref)
            if m is None:
                continue
            path = relative(opf, m.get("href", ""))
            require(path in z.namelist(), "EPUB 章节缺失")
            # Package and content-document offsets are actual EPUB element steps.
            out.append(
                {
                    "key": path,
                    "title": titles.get(path) or f"Chapter {len(out) + 1}",
                    "base_cfi": f"/{pack}/{(index + 1) * 2}",
                    "html": text_bytes(z.read(path)),
                }
            )
        require(out, "EPUB 没有可读章节")
        return out


VOID = set("img br hr wbr area source input meta link embed col".split())
BLOCK = set(
    "h1 h2 h3 h4 h5 h6 p section div pre li tr blockquote figure figcaption".split()
)
SAFE = set(
    "a abbr article aside b bdi bdo blockquote br caption cite code col colgroup dd del details dfn div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img kbd li main mark nav ol p pre q rp rt ruby s samp section small span strong sub summary sup table tbody td th thead tr u ul var wbr math mrow mi mn mo mtext mspace msup msub msubsup mfrac msqrt mroot mtable mtr mtd mover munder munderover mfenced semantics annotation".split()
)


class Markup(HTMLParser):
    def __init__(self, asset, base, book=False):
        super().__init__(convert_charrefs=True)
        self.asset = asset
        self.base = base
        self.book = book
        self.stack = []
        self.out = []
        self.text = []
        self.headings = []
        self.dropped = set()

    def handle_starttag(self, tag, attrs):
        tag = tag.split(":")[-1].lower()
        a = dict(attrs)
        parent = self.stack[-1] if self.stack else None
        if parent:
            parent["count"] += 1
        path = (
            ""
            if tag == "html"
            else (parent["path"] if parent else "")
            + "/"
            + str(2 * (parent["count"] if parent else 1))
        )
        hidden = (parent and parent["hidden"]) or tag in (
            "script",
            "style",
            "head",
            "iframe",
            "object",
            "embed",
            "form",
            "svg",
        )
        tex_script = (
            tag == "script"
            and a.get("type", "").startswith("math/tex")
            and not (parent and parent["hidden"])
        )
        entry = {
            "tag": tag,
            "path": path,
            "count": 0,
            "hidden": hidden,
            "tex": tex_script,
        }
        if tex_script:
            self.out.append('<code class="source-math">')
        if tag not in VOID:
            self.stack.append(entry)
        if hidden:
            if tag in ("svg", "object", "iframe"):
                self.dropped.add(tag)
            return
        if tag not in SAFE:
            return
        attrs = {"data-cfi": path}
        if a.get("id"):
            attrs["id"] = a["id"]
        if tag == "img":
            src = a.get("src", "")
            target = relative(self.base, src)
            if src.startswith(
                (
                    "data:image/png;base64,",
                    "data:image/jpeg;base64,",
                    "data:image/webp;base64,",
                )
            ):
                attrs["src"] = src
            elif target:
                attrs["src"] = (
                    "/api/v1/literature/assets/"
                    + self.asset
                    + "/resource?path="
                    + quote(target, safe="")
                )
            else:
                self.dropped.add("external image")
            attrs["alt"] = a.get("alt") or "原文图片"
        if tag == "a" and a.get("href"):
            href = a["href"]
            u = urlsplit(href)
            if u.scheme in ("http", "https"):
                attrs.update(href=href, rel="noreferrer noopener", target="_blank")
            elif not u.scheme and not u.netloc:
                attrs["href"] = "#" + u.fragment
                attrs["data-chapter"] = relative(self.base, href) or ""
        for attr in ("display", "mathvariant", "rowspan", "colspan"):
            if a.get(attr):
                attrs[attr] = a[attr]
        self.out.append(
            "<"
            + tag
            + "".join(
                " " + k + '="' + html.escape(str(v), quote=True) + '"'
                for k, v in attrs.items()
            )
            + ">"
        )
        if tag in BLOCK:
            self.text.append("\n")
        if re.fullmatch(r"h[1-6]", tag):
            self.headings.append(
                {
                    "id": a.get("id") or path,
                    "path": path,
                    "title": "",
                    "level": int(tag[1]),
                }
            )

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in VOID:
            self.handle_endtag(tag)

    def handle_endtag(self, tag):
        tag = tag.split(":")[-1].lower()
        for i in range(len(self.stack) - 1, -1, -1):
            if self.stack[i]["tag"] == tag:
                closing = self.stack[i:]
                del self.stack[i:]
                for n in reversed(closing):
                    if n.get("tex"):
                        self.out.append("</code>")
                    if not n["hidden"] and n["tag"] in SAFE:
                        self.out.append("</" + n["tag"] + ">")
                if tag in BLOCK:
                    self.text.append("\n")
                break

    def handle_data(self, data):
        if self.stack and self.stack[-1]["hidden"] and not self.stack[-1].get("tex"):
            return
        self.out.append(html.escape(data))
        self.text.append(data)
        if self.headings and any(re.fullmatch(r"h[1-6]", n["tag"]) for n in self.stack):
            self.headings[-1]["title"] += data


def asset_sections(a, check=None):
    from . import library

    options = {"check": check} if check else {}
    if kind(a["filename"]) == "pdf":
        with library.verified_asset_path(a).open("rb") as stream:
            return sections(a, stream, **options)
    return sections(a, library.asset_bytes(a), **options)


def pdf_section(i, page):
    try:
        body, coordinates = pdf_navigation.page_text(page)
    except (PdfReadError, LimitReachedError, UnicodeError, KeyError, ValueError, IndexError, TypeError):
        # Keep the page number and let local OCR recover it independently of its neighbours.
        body, coordinates = "", {"reader_lines": [], "internal_links": 0, "needs_ocr": True, "weak_text": True}
    return {"key": str(i), "title": f"Page {i + 1}", "body": body,
            "data": {"format": "pdf", "page": i, **coordinates}}


def sections(a, raw, check=None):
    fmt = kind(a["filename"])
    if fmt == "pdf":
        parts = []
        with PdfReader(pdf_input.reader_input(raw)) as doc:
            for i, page in enumerate(doc.pages):
                if check:
                    check()
                parts.append(pdf_section(i, page))
        return parts
    if fmt in ("epub", "html"):
        parts = (
            spine(raw)
            if fmt == "epub"
            else [
                {"key": a["filename"], "title": a["filename"], "html": text_bytes(raw)}
            ]
        )
        out = []
        for sec in parts:
            markup = Markup(a["id"], sec["key"], fmt == "epub")
            markup.feed(sec["html"])
            markup.close()
            out.append(
                {
                    "key": sec["key"],
                    "title": (markup.headings[0]["title"] if markup.headings else "")
                    or sec["title"],
                    "body": "".join(markup.text).strip(),
                    "data": {
                        "format": fmt,
                        "html": "".join(markup.out),
                        "base_cfi": sec.get("base_cfi"),
                        "headings": markup.headings,
                        "degraded": sorted(markup.dropped),
                    },
                }
            )
        return out
    if fmt in ("markdown", "tex", "text"):
        body = text_bytes(raw)
        outline = []
        for i, line in enumerate(body.splitlines()):
            m = (
                re.match(r"^(#{1,6})\s+(.+)", line)
                if fmt == "markdown"
                else re.search(
                    r"\\(?:chapter|(?:sub)*section|label)\*?\{([^}]+)\}", line
                )
                if fmt == "tex"
                else None
            )
            if m:
                outline.append(
                    {
                        "title": m[m.lastindex],
                        "line": i + 1,
                        "level": len(m[1]) if fmt == "markdown" else 1,
                    }
                )
        return [
            {
                "key": a["filename"],
                "title": a["filename"],
                "body": body,
                "data": {"format": fmt, "headings": outline},
            }
        ]
    return []


def index(c, a, parts):
    previous = {
        r[0]: (r[1], json.loads(r[2]))
        for r in c.execute(
            "SELECT seq,body,data FROM extraction_sections WHERE asset=? AND (json_extract(data,'$.extractor')='Apple Vision OCR' OR json_extract(data,'$.ocr_attempted')=1)",
            (a["id"],),
        )
    }
    for i, s in enumerate(parts):
        if i in previous:
            prior_body, old = previous[i]
            if old.get("extractor") == "Apple Vision OCR" and (not s["body"].strip() or old.get("optical_preferred")):
                s["body"] = prior_body
                s["data"]["extractor"] = "Apple Vision OCR"
            for key in ("ocr_lines", "optical_preferred", "optical_uncertain", "ocr_attempted", "supplemental_lines"):
                if key in old:
                    s["data"][key] = old[key]
    for row in c.execute(
        "SELECT id FROM passages WHERE asset=?", (a["id"],)
    ).fetchall():
        remove_passage(c, row[0])
    c.execute("DELETE FROM extraction_sections WHERE asset=?", (a["id"],))
    for i, s in enumerate(parts):
        c.execute(
            "INSERT INTO extraction_sections VALUES(?,?,?,?,?,?)",
            (a["id"], i, s["key"], s["title"], s["body"], dump(s["data"])),
        )
        for j, start in enumerate(range(0, max(1, len(s["body"])), 1600)):
            passage(
                c,
                f"{a['id']}:{i}:{j}",
                a["work"],
                s["body"][start : start + 1800],
                "fulltext",
                a["id"],
                i,
            )
    state = "indexed" if parts else "verified"
    c.execute(
        "UPDATE assets SET pages=?,state=?,error=NULL WHERE id=?",
        (len(parts), state, a["id"]),
    )
    if kind(a["filename"]) == "pdf":
        pdf_navigation.build(c, a, [p["data"] for p in parts])
    if kind(a["filename"]) == "pdf" and any(wants_ocr(p["body"], p["data"]) for p in parts):
        from .jobs import enqueue

        enqueue(c, "ocr", {"asset": a["id"]}, "ocr:" + a["id"] + ":text-and-links")
    return {"asset": a["id"], "state": state, "pages": len(parts)}


def wants_ocr(body, data):
    return not data.get("ocr_attempted") and (not body.strip() or data.get("needs_ocr") or
           data.get("extractor") == "Apple Vision OCR" and not data.get("ocr_lines"))


def apply_ocr(c, asset, page, lines):
    original, data_json = c.execute("SELECT body,data FROM extraction_sections WHERE asset=? AND seq=?",
                                    (asset["id"], page)).fetchone()
    data = json.loads(data_json)
    body = "\n".join(line["text"] for line in lines)
    data["ocr_attempted"] = True
    if body.strip() and (not original.strip() or data.get("extractor") == "Apple Vision OCR" or
                         data.get("weak_text") and (not pdf_navigation.weak_text(body) or len(body) > len(original))):
        data.update(extractor="Apple Vision OCR", ocr_lines=lines, optical_preferred=True,
                    optical_uncertain=bool(data.get("needs_ocr") and pdf_navigation.weak_text(body)))
        original = body
        for row in c.execute("SELECT id FROM passages WHERE asset=? AND page=?", (asset["id"], page)).fetchall():
            remove_passage(c, row[0])
        for n, off in enumerate(range(0, len(body), 1600)):
            passage(c, f"{asset['id']}:{page}:{n}", asset["work"], body[off:off+1800], "fulltext", asset["id"], page)
    elif lines:
        data["supplemental_lines"] = lines
    c.execute("UPDATE extraction_sections SET body=?,data=? WHERE asset=? AND seq=?",
              (original, dump(data), asset["id"], page))


def outline(c, a):
    rows = c.execute(
        "SELECT seq,key,title,json_extract(data,'$.base_cfi') base_cfi,json_extract(data,'$.headings') headings FROM extraction_sections WHERE asset=? ORDER BY seq",
        (a["id"],),
    ).fetchall()
    return [
        {
            "seq": r[0],
            "key": r[1],
            "title": r[2],
            "base_cfi": r[3],
            "headings": json.loads(r[4] or "[]"),
        }
        for r in rows
    ]


def locator_status(c, d):
    from .library import asset

    a = asset(c, d["asset_id"])
    fmt = kind(a["filename"])
    seq = d.get("section", d.get("pdf_page_index", 0))
    if d.get("asset_sha256") != a["sha"]:
        return "orphaned"
    if not data_path(a["rel"]).is_file():
        return "orphaned"
    fragment = d.get("quote", "")
    if not fragment or fmt == "image":
        return "resolved"
    row = c.execute(
        "SELECT body FROM extraction_sections WHERE asset=? AND seq=?", (a["id"], seq)
    ).fetchone()
    if not row:
        body = " ".join(
            r[0]
            for r in c.execute(
                "SELECT body FROM passages WHERE asset=? AND page=? ORDER BY rowid",
                (a["id"], seq),
            )
        )
        row = (body,) if body else None
    if not row:
        return "resolved" if d.get("rects") and fmt == "pdf" else "unverified"
    clean = lambda x: " ".join(x.split())
    body = clean(row[0])
    frag = clean(fragment)
    occ = body.count(frag)
    if occ == 1:
        return "resolved"
    if occ > 1:
        if (
            d.get("rects")
            or (d.get("prefix") and body.count(clean(d["prefix"] + " " + frag)) == 1)
            or (
                d.get("start") is not None
                and row[0][int(d["start"]) : int(d["start"]) + len(fragment)]
                == fragment
            )
        ):
            return "resolved"
        return "ambiguous"
    hits = [
        r[0]
        for r in c.execute(
            "SELECT seq,body FROM extraction_sections WHERE asset=?", (a["id"],)
        )
        if frag in clean(r[1])
    ]
    return "relocated" if len(hits) == 1 else "ambiguous" if hits else "orphaned"


def embedded(c, a, raw, path):
    from . import library

    require(relative("", path) == path, "资源位置无效")
    media = mimetypes.guess_type(path)[0]
    require(
        media in ("image/png", "image/jpeg", "image/gif", "image/webp"),
        "仅提供本地静态图像",
    )
    if kind(a["filename"]) == "epub":
        with archive(raw) as book:
            require(path in book.namelist(), "书内资源不存在", 404)
            return book.read(path), media
    other = c.execute(
        "SELECT id FROM assets WHERE version=? AND filename=?",
        (a["version"], PurePosixPath(path).name),
    ).fetchone()
    require(other, "此快照未包含该图片", 404)
    return library.asset_bytes(library.asset(c, other[0])), media


def _vision(check):
    import os, sys, fcntl
    from .io_wait import run_process
    from .store import ROOT, data_path
    from pathlib import Path

    require(sys.platform == "darwin", "OCR 等待可用的本机识别器", 424)
    source = Path(__file__).with_name("ocr_vision.m")
    cache = ROOT / ".runtime" / "ocr"
    cache.mkdir(parents=True, exist_ok=True)
    from . import native_host
    binary = native_host.binary("vision") or cache / ("vision-" + sha(source.read_bytes())[:14])
    with (cache / "build.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not binary.is_file():
            run_process(
                [
                    "/usr/bin/clang",
                    "-fobjc-arc",
                    "-fmodules-cache-path=" + str(cache / "modules"),
                    "-framework",
                    "AppKit",
                    "-framework",
                    "Vision",
                    "-framework",
                    "PDFKit",
                    str(source),
                    "-o",
                    str(binary),
                ],
                check=check,
                env={**os.environ, "TMPDIR": str(cache)},
            ).check_returncode()
    env = {
        **os.environ,
        "TMPDIR": str(cache),
        "CFFIXED_USER_HOME": str(cache),
        "XDG_CACHE_HOME": str(cache),
    }
    return binary, env


def screen_text(png):
    """Give text-only CLI connections a local OCR transcript, never raw base64."""
    import subprocess
    from .io_wait import job_check
    binary, env = _vision(job_check.get())
    result = subprocess.run([str(binary), "-", "0"], input=png, env=env, capture_output=True)
    require(result.returncode == 0, "共享画面无效", 424)
    return "\n".join(r["text"] for r in json.loads(result.stdout))[:24000]


def ocr(a, pages, check):
    from .io_wait import run_process
    from .store import data_path
    binary, env = _vision(check)
    out = {}
    for page in pages:
        check()
        r = run_process(
            [str(binary), str(data_path(a["rel"])), str(page)],
            check=check,
            env=env,
        )
        # One damaged page must not discard successful recognition from the rest of the scan.
        out[page] = json.loads(r.stdout) if r.returncode == 0 else []
    return out
