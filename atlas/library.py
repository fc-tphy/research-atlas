"""Bibliographic identity, immutable file versions, evidence and batch organization."""

from __future__ import annotations

import difflib
import hashlib
import json
import re
import stat
import unicodedata
import xml.etree.ElementTree as ET
from functools import lru_cache
from pathlib import Path
from urllib.parse import unquote, urlsplit

import bibtexparser
from pypdf import PdfReader
from . import ai_permissions, author_names, pdf_input
from .store import (
    AtlasError,
    atomic,
    audit,
    create,
    data_path,
    decoded,
    dump,
    edges,
    get,
    link,
    now,
    require,
    remove_passage,
    setting,
    set_setting,
    sha,
    soft_delete,
    uid,
    update,
)

DOI = re.compile(r"10\.\d{4,9}/[^\s<>\x22]+", re.I)
ARXIV = re.compile(r"((?:\d{4}\.\d{4,5}|[a-z.\-]+/\d{7}))(v\d+)?", re.I)
KEY = re.compile(r"^[\w.:/+\-]+$")
DIMS = ("relevance", "reliability", "reuse", "learning_fit")


UNSPECIFIED_VERSION = "Unspecified version"


def identity(record):
    ids = {}
    for key, value in (record.get("ids") or {}).items():
        if value and key in {
            "doi",
            "arxiv",
            "inspire",
            "ads",
            "isbn",
            "zotero",
            "openalex",
            "orcid",
        }:
            ids[key] = str(value).strip()
    for key in ("doi", "arxiv", "isbn"):
        if record.get(key):
            ids[key] = str(record[key]).strip()
    url = urlsplit(str(record.get("url") or record.get("URL") or ""))
    path = unquote(url.path).lstrip("/")
    if url.hostname in ("doi.org", "dx.doi.org") and DOI.fullmatch(path):
        ids.setdefault("doi", path)
    if url.hostname in (
        "arxiv.org",
        "www.arxiv.org",
        "export.arxiv.org",
    ) and path.startswith(("pdf/", "abs/")):
        candidate = path.split("/", 1)[1].removesuffix(".pdf")
        if ARXIV.fullmatch(candidate):
            ids.setdefault("arxiv", candidate)
    version = record.get("version") or record.get("edition") or UNSPECIFIED_VERSION
    if "doi" in ids:
        match = DOI.search(ids["doi"])
        require(match, "DOI 格式无效")
        ids["doi"] = match.group().rstrip(".,").lower()
    if "arxiv" in ids:
        a = ARXIV.fullmatch(
            re.sub(
                r"^(https?://arxiv.org/(abs|pdf)/|arxiv:\s*)",
                "",
                ids["arxiv"],
                flags=re.I,
            ).removesuffix(".pdf")
        )
        require(a, "arXiv ID 格式无效")
        ids["arxiv"] = a[1].lower()
        if a[2]:
            version = "arXiv " + a[2].lower()
    if "isbn" in ids:
        ids["isbn"] = re.sub(r"[-\s]", "", ids["isbn"]).upper()
    return ids, str(version)


def authors_of(value):
    if isinstance(value, str):
        return author_names.split(value)
    return [
        x
        if isinstance(x, str)
        else x.get("literal")
        or " ".join(filter(None, [x.get("given"), x.get("family")]))
        for x in (value or [])
    ]


def norm(title):
    return "".join(
        x for x in unicodedata.normalize("NFKC", title).lower() if x.isalnum()
    )


def import_record(
    c,
    record,
    provider="manual",
    raw=None,
    work_id=None,
    *,
    ai_scope=None,
    analysis_policy=None,
    fetch_original=None,
    schedule_analysis=True,
):
    defaults = ai_permissions.defaults(c)
    if ai_scope is None:
        ai_scope = defaults["ai_scope"]
    if analysis_policy is None:
        analysis_policy = defaults["analysis_policy"]
    if fetch_original is None:
        fetch_original = defaults["fetch_original"]
    require(ai_scope in ("local", "selection", "full"), "无效 AI 资料范围")
    require(analysis_policy in ("local", "abstract", "full"), "AI 分析权限无效")
    ids, label = identity(record)
    title = str(record.get("title") or next(iter(ids.values()), "")).strip()
    require(title, "记录缺少题名或标识")
    hits = {
        r[0]
        for k, v in ids.items()
        for r in c.execute(
            "SELECT work FROM identifiers WHERE scheme=? AND value=?", (k, v)
        )
    }
    if work_id:
        hits.add(get(c, work_id, "work")["id"])
    require(len(hits) <= 1, "多个精确标识指向不同作品，请核对合并", 409)
    authors = authors_of(record.get("authors", record.get("author")))
    attrs = {
        "authors": authors,
        "year": str(record.get("year", "")),
        "type": record.get("type", "article"),
        "abstract": record.get("abstract", ""),
        "library_state": "inbox",
        "reading": "unknown",
        "depth": None,
        "tags": [],
        "locked": [],
        "ids": ids,
        "auto_tags": [],
        "external_tags": record.get("tags", []),
        "ai_scope": ai_scope,
        "analysis_policy": analysis_policy,
        "title_origin": record.get("title_origin")
        or ("metadata" if record.get("title") else "identifier"),
        "url": record.get("url") or record.get("URL", ""),
        "open_url": record.get("open_url", ""),
    }
    raw_people = record.get("authors") or record.get("author") or []
    if isinstance(raw_people, list):
        labels = {
            full: a.get("literal") or a.get("family")
            for full, a in zip(authors, raw_people)
            if isinstance(a, dict) and (a.get("literal") or a.get("family"))
        }
        if labels:
            attrs["author_labels"] = labels
    journal = record.get("journal") or record.get("container-title")
    if journal:
        attrs["journal"] = journal[0] if isinstance(journal, list) else str(journal)
    for field in ("volume", "issue", "pages", "publisher", "journal_reference"):
        if record.get(field):
            attrs[field] = str(record[field])
    key = str(record.get("citekey", "")).strip()
    if key:
        require(KEY.fullmatch(key), "citekey 含有不支持的字符")
    existing = bool(hits)
    if hits:
        obj = get(c, hits.pop(), "work")
        wid = obj["id"]
        d = obj["data"]
        new = {**d, "ids": {**d.get("ids", {}), **ids}}
        for field in [
            "authors",
            "year",
            "abstract",
            "url",
            "open_url",
            "external_tags",
        ]:
            if field not in d.get("locked", []) and not d.get(field):
                new[field] = attrs[field]
        for key_name in ("author_labels", "journal", "volume", "issue", "pages", "publisher", "journal_reference"):
            if key_name in attrs and not new.get(key_name) and key_name not in d.get("locked", []):
                new[key_name] = attrs[key_name]
        source_title = obj["title"]
        if (
            (
                source_title in list(d.get("ids", {}).values())
                or d.get("title_origin") in ("filename", "identifier")
            )
            and record.get("title")
            and record.get("title_origin") != "filename"
            and "title" not in d.get("locked", [])
            and title not in ids.values()
        ):
            source_title = title
            new["title_origin"] = attrs["title_origin"]
        if new != d or source_title != obj["title"]:
            obj = update(c, wid, obj["rev"], title=source_title, data=new)
    else:
        wid = uid("work")
        similar = []
        for old in c.execute(
            "SELECT id,title FROM objects WHERE kind='work' AND deleted=0"
        ):
            if difflib.SequenceMatcher(None, norm(old[1]), norm(title)).ratio() >= 0.9:
                similar.append(dict(old))
        base = (
            key
            or re.sub(
                r"[^\w-]",
                "",
                (
                    (authors[0].split(",")[0].split()[-1] if authors else "work")
                    + str(attrs["year"])
                ),
            )
            or "work"
        )
        canonical = base
        n = 1
        while c.execute("SELECT 1 FROM citekeys WHERE key=?", (canonical,)).fetchone():
            canonical = f"{base}_{n}"
            n += 1
        attrs["citekey"] = canonical
        obj = create(c, "work", title, attrs, wid)
        c.execute("INSERT INTO citekeys VALUES(?,?)", (canonical, wid))
        for old in similar:
            q = create(
                c,
                "suggestion",
                "核对相近题名",
                {
                    "type": "duplicate",
                    "left": old["id"],
                    "right": wid,
                    "status": "proposed",
                    "reason": "题名相近，版本与作者待核对",
                },
            )
            link(c, q["id"], wid, "candidate")
            link(c, q["id"], old["id"], "candidate")
    if key and not c.execute("SELECT 1 FROM citekeys WHERE key=?", (key,)).fetchone():
        c.execute("INSERT INTO citekeys VALUES(?,?)", (key, wid))
    for k, v in ids.items():
        c.execute("INSERT OR IGNORE INTO identifiers VALUES(?,?,?)", (k, v, wid))
    # The label is part of the unique key. Reuse a legacy unlabelled edition.
    if existing and label == UNSPECIFIED_VERSION:
        previous = c.execute(
            "SELECT label FROM versions WHERE work=? AND label IN (?, '未注明版本') ORDER BY label=? DESC LIMIT 1",
            (wid, label, label),
        ).fetchone()
        if previous:
            label = previous[0]
    vid = uid("version")
    inserted = c.execute(
        "INSERT OR IGNORE INTO versions VALUES(?,?,?)", (vid, wid, label)
    ).rowcount
    if existing and inserted:
        from .knowledge import source_changed

        source_changed(
            c,
            wid,
            "New version " + label,
            provider,
        )
    vid = c.execute(
        "SELECT id FROM versions WHERE work=? AND label=?", (wid, label)
    ).fetchone()[0]
    source_id = str(
        record.get("external_id")
        or (ids.get(provider) if provider in ids else None)
        or sha(dump(raw if raw is not None else record).encode())
    )
    c.execute(
        "INSERT INTO sources VALUES(?,?,?,?,?,?) ON CONFLICT(provider,external_id) DO UPDATE SET raw=excluded.raw,remote_version=excluded.remote_version,fetched=excluded.fetched",
        (
            provider,
            source_id,
            wid,
            dump(raw if raw is not None else record),
            str(record.get("remote_version", "")),
            now(),
        ),
    )
    for name in authors:
        code = record.get("author_ids", {}).get(name)
        row = c.execute(
            "SELECT id FROM objects WHERE kind='person' AND json_extract(data,'$.identity')=? AND deleted=0",
            (code or (wid + ":" + name),),
        ).fetchone()
        person = (
            row[0]
            if row
            else create(
                c,
                "person",
                name,
                {
                    "identity": code or (wid + ":" + name),
                    "confirmed": False,
                    "disambiguation": "identified" if code else "pending",
                },
            )["id"]
        )
        link(c, person, wid, "authored")
    from . import catalog, appraisal, fulltext

    if catalog.has_schema(c):
        catalog.observed(c, wid, vid, provider, record, raw)
        if fetch_original and defaults["automatic_analysis"]:
            fulltext.request(c, wid, vid)
        if schedule_analysis:
            appraisal.schedule(c, wid, vid)
    return {"work": author_names.present(get(c, wid)), "version_id": vid}


def records_from(fmt, text):
    fmt = fmt.lower()
    if fmt in ("bib", "bibtex"):
        entries = bibtexparser.loads(text).entries
        require(entries, "未解析到 BibTeX 条目")
        return [
            (
                {
                    "title": r.get("title", "").replace("{", "").replace("}", ""),
                    "authors": r.get("author", ""),
                    "year": r.get("year", ""),
                    "doi": r.get("doi"),
                    "url": r.get("url", ""),
                    "arxiv": r.get("eprint")
                    if r.get("archiveprefix", "arxiv").lower() == "arxiv"
                    else None,
                    "citekey": r["ID"],
                    "type": r["ENTRYTYPE"],
                    "isbn": r.get("isbn"),
                    "edition": r.get("edition"),
                    "abstract": r.get("abstract", ""),
                },
                r,
            )
            for r in entries
        ]
    if fmt == "ris":
        results = []
        for block in re.split(r"(?m)^ER\s*-.*$", text):
            pairs = {}
            for k, v in re.findall(r"(?m)^([A-Z0-9]{2})\s+-\s*(.*)$", block):
                pairs.setdefault(k, []).append(v.strip())
            if pairs:
                results.append(
                    (
                        {
                            "title": (pairs.get("TI") or pairs.get("T1") or [""])[0],
                            "authors": pairs.get("AU", []),
                            "year": (pairs.get("PY") or pairs.get("Y1") or [""])[0][:4],
                            "doi": (pairs.get("DO") or [None])[0],
                            "open_url": (pairs.get("L1") or [""])[0],
                            "url": (pairs.get("UR") or [""])[0],
                            "abstract": (pairs.get("AB") or [""])[0],
                        },
                        pairs,
                    )
                )
        require(results, "未解析到 RIS 条目")
        return results
    if fmt in {"json", "csl", "digest"}:
        rows = json.loads(text)
        rows = (
            rows.get("items", rows.get("works", [rows]))
            if isinstance(rows, dict)
            else rows
        )
        require(isinstance(rows, list), "期望 JSON 数组")
        return [
            (
                {
                    **r,
                    "doi": r.get("doi") or r.get("DOI"),
                    "arxiv": r.get("arxiv") or r.get("arxiv_id"),
                    "year": r.get("year")
                    or (r.get("issued", {}).get("date-parts") or [[""]])[0][0],
                    "authors": authors_of(r.get("authors") or r.get("author")),
                    "citekey": r.get("citekey") or r.get("citation-key", ""),
                },
                r,
            )
            for r in rows
        ]
    if fmt in {"rss", "atom"}:
        from .catalog import atom_categories

        root = ET.fromstring(text)
        out = []
        for item in root.findall(".//item") + root.findall(".//{*}entry"):
            title = item.findtext("{*}title")
            url = item.findtext("{*}id") or item.findtext("{*}link") or ""
            a = ARXIV.search(url)
            out.append(
                (
                    {
                        "title": title,
                        "url": url,
                        "arxiv": a[0] if a else None,
                        "classifications": atom_categories(item) if a else [],
                        "authors": [
                            x.findtext("{*}name", "") for x in item.findall("{*}author")
                        ],
                        "abstract": item.findtext("{*}summary")
                        or item.findtext("{*}description")
                        or "",
                    },
                    ET.tostring(item, encoding="unicode"),
                )
            )
        return out
    if fmt in ("doi", "arxiv"):
        return [
            (
                {fmt: v.strip(), "title": v.strip(), "title_origin": "identifier"},
                v.strip(),
            )
            for v in text.splitlines()
            if v.strip()
        ]
    raise AtlasError("不支持的书目格式")


def _attachment_name(value):
    name = value.strip() if isinstance(value, str) else ""
    require(name not in ("", ".", "..") and len(name) <= 255
            and not re.search(r"[\\/\x00-\x1f]", name), "附件名称无效")
    return name


def _attachment_names(c, vid, exclude=""):
    # Finder may send decomposed accents. Compare display names across all
    # versions of this work without changing stored names or content paths.
    return {unicodedata.normalize("NFC", row[0]).casefold() for row in c.execute(
        "SELECT a.filename FROM assets a JOIN versions v ON a.version=v.id "
        "WHERE v.work=(SELECT work FROM versions WHERE id=?) AND a.id<>?", (vid, exclude))}


def attach(c, vid, filename, data, origin="upload", *, published=None, unique_name=False):
    require(
        c.execute("SELECT 1 FROM versions WHERE id=?", (vid,)).fetchone(),
        "版本不存在",
        404,
    )
    filename = _attachment_name(filename) if unique_name else Path(filename).name
    require(filename and (filename.lower().endswith(".pdf") or len(data) <= 64 * 1024**2), "文件过大或文件名为空")
    if filename.lower().endswith(".pdf"):
        require(data[:5] == b"%PDF-", "文件签名不是 PDF")
    digest = sha(data)
    rel = f"assets/{digest[:2]}/{digest}"
    old = c.execute(
        "SELECT * FROM assets WHERE version=? AND sha=?", (vid, digest)
    ).fetchone()
    if published is not None:
        # A library TeX build is already a physical file in a managed project.
        # Register that file in place, never mirror the resulting PDF in assets/.
        require(published.is_relative_to(data_path("projects")) and published.resolve() == published
                and published.suffix == ".pdf" and published.stat().st_nlink == 1,
                "Unexpected library build path", 409)
        rel = "projects/" + published.relative_to(data_path("projects")).as_posix()
        if old and old["rel"] != rel and old["origin"].startswith("build:"):
            c.execute("UPDATE assets SET rel=? WHERE id=?", (rel, old["id"]))
            old = c.execute("SELECT * FROM assets WHERE id=?", (old["id"],)).fetchone()
    elif (not old or old["rel"] == rel) and not data_path(rel).exists():
        atomic(data_path(rel), data)
        data_path(rel).chmod(0o400)
    from . import catalog, appraisal

    if old:
        if catalog.has_schema(c):
            c.execute(
                "INSERT OR IGNORE INTO asset_origins VALUES(?,?,?)",
                (old["id"], origin, filename),
            )
        return dict(old)
    if unique_name:
        # Resolve display-name collisions only after matching by content.
        names = _attachment_names(c, vid)
        original = Path(filename)
        index = 2
        while unicodedata.normalize("NFC", filename).casefold() in names:
            suffix = f"_{index}{original.suffix}"
            require(len(suffix) < 255, "附件名称无效")
            filename = original.stem[:255 - len(suffix)] + suffix
            index += 1
    # Reattaching the same bytes to the same version reconnects existing note
    # anchors. Never reuse an ID for a replacement document.
    detached = f"detached_asset:{vid}:{digest}"
    previous = setting(c, detached)
    aid = previous or uid("asset")
    if previous:
        c.execute("DELETE FROM settings WHERE key=?", (detached,))
    c.execute(
        "INSERT INTO assets VALUES(?,?,?,?,?,?,?, ?,NULL,NULL)",
        (aid, vid, filename, digest, len(data), rel, "verified", origin),
    )
    from .jobs import enqueue

    enqueue(c, "parse", {"asset": aid}, "parse:" + aid if not previous else None)
    if catalog.has_schema(c):
        c.execute(
            "INSERT OR IGNORE INTO asset_origins VALUES(?,?,?)", (aid, origin, filename)
        )
        appraisal.schedule(c, asset(c, aid)["work"], vid)
    return dict(c.execute("SELECT * FROM assets WHERE id=?", (aid,)).fetchone())


def asset(c, aid):
    row = c.execute(
        "SELECT a.*,v.work,v.label FROM assets a JOIN versions v ON v.id=a.version WHERE a.id=?",
        (aid,),
    ).fetchone()
    require(row, "附件不存在", 404)
    return dict(row)


def change_attachment(c, work, aid, action, filename="", *, actor="user"):
    """Manage a single version's reference without touching shared or project files."""
    from . import jobs, reading

    obj = get(c, work, "work")
    a = asset(c, aid)
    require(a["work"] == work, "指定附件不属于此文献", 409)
    if action == "rename":
        name = _attachment_name(filename)
        require(Path(name).suffix.lower() == Path(a["filename"]).suffix.lower(),
                "请保留原文件扩展名")
        require(unicodedata.normalize("NFC", name).casefold() not in _attachment_names(c, a["version"], aid),
                "此条目已有同名附件，请更换名称", 409)
        c.execute("UPDATE assets SET filename=? WHERE id=?", (name, aid))
        after = asset(c, aid)
    else:
        require(action == "remove", "无效操作")
        pending = c.execute(
            "SELECT id FROM jobs WHERE kind IN ('parse','ocr') AND status IN ('queued','running') "
            "AND json_extract(payload,'$.asset')=?", (aid,)
        ).fetchall()
        for job in pending:
            jobs.cancel(c, job["id"])
        for row in c.execute("SELECT id FROM passages WHERE asset=?", (aid,)).fetchall():
            remove_passage(c, row["id"])
        c.execute("DELETE FROM extraction_sections WHERE asset=?", (aid,))
        c.execute("DELETE FROM asset_origins WHERE asset=?", (aid,))
        c.execute("DELETE FROM reader_tabs WHERE asset=?", (aid,))
        c.execute("UPDATE library_members SET data=json_remove(data,'$.default_asset','$.default_version') "
                  "WHERE work=? AND json_extract(data,'$.default_asset')=?", (work, aid))
        if obj["data"].get("preferred_asset") == aid:
            obj["data"].pop("preferred_asset")
            update(c, work, obj["rev"], data=obj["data"])
        set_setting(c, f"detached_asset:{a['version']}:{a['sha']}", aid)
        c.execute("DELETE FROM assets WHERE id=?", (aid,))
        c.execute("UPDATE catalog_info SET revision=revision+1")
        set_setting(c, "reader_layout", reading.state(c)["layout"])
        after = None
    audit(c, "attachment", work, a, after, actor=actor)
    return {"action": action, "work": work, "asset": aid, "filename": after and after["filename"]}


@lru_cache(maxsize=128)
def _file_digest(path, identity):
    # The stat identity invalidates cached digests when a file changes or is replaced.
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verified_asset_path(asset):
    path = data_path(asset["rel"])
    try:
        info = path.stat()
        require(stat.S_ISREG(info.st_mode), "原件已移动，请在资料详情里重新定位", 410)
        identity = (info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns, info.st_size)
        require(_file_digest(path, identity) == asset["sha"], "原件内容已改变，请重新选择附件", 409)
    except FileNotFoundError as exc:
        raise AtlasError("原件已移动，请在资料详情里重新定位", 410) from exc
    return path


def asset_bytes(a):
    path = data_path(a["rel"])
    require(path.is_file(), "原版本待重新定位", 410)
    content = path.read_bytes()
    require(sha(content) == a["sha"], "原件哈希已变化", 409)
    return content


def parse_asset(c, aid):
    from . import formats

    a = asset(c, aid)
    return formats.index(c, a, formats.asset_sections(a))


def import_file(
    c,
    name,
    content,
    record=None,
    work_id=None,
    *,
    ai_scope=None,
    analysis_policy=None,
    fetch_original=None,
):
    original = Path(name).name
    suffix = Path(original).suffix.lower()
    if suffix in (".bib", ".ris", ".json", ".rss", ".atom") and not work_id:
        return [
            import_record(
                c,
                r,
                suffix[1:],
                raw,
                ai_scope=ai_scope,
                analysis_policy=analysis_policy,
                fetch_original=fetch_original,
            )
            for r, raw in records_from(suffix[1:], content.decode("utf-8-sig"))
        ]
    meta = dict(record or {})
    if not meta.get("title"):
        meta.update(title=Path(original).stem, title_origin="filename")
    digest = sha(content)
    if not work_id and not record:
        known = c.execute(
            "SELECT a.*,v.work FROM assets a JOIN versions v ON v.id=a.version JOIN objects w ON w.id=v.work WHERE a.sha=? AND w.deleted=0 ORDER BY a.rowid",
            (digest,),
        ).fetchall()
        if known and len({r["work"] for r in known}) == 1:
            row = known[0]
            return [
                {
                    "work": author_names.present(get(c, row["work"])),
                    "version_id": row["version"],
                    "asset": attach(c, row["version"], original, content),
                }
            ]
    if suffix == ".pdf":
        require(content[:5] == b"%PDF-", "无效 PDF 文件签名")
        try:
            with PdfReader(pdf_input.reader_input(content)) as reader:
                info = dict(reader.metadata or {})
            if (
                meta.get("title_origin") == "filename"
                and str(info.get("/Title") or "").strip()
            ):
                meta.update(title=str(info["/Title"]), title_origin="embedded")
            if info.get("/Author"):
                meta.setdefault("authors", str(info["/Author"]))
            for k in ("/doi", "/DOI", "/Subject"):
                m = DOI.search(str(info.get(k, "")))
                if m:
                    meta.setdefault("doi", m[0])
                    break
        except Exception:
            pass  # Parsing diagnostics are recorded by the extraction worker.
    result = import_record(
        c,
        meta,
        "file",
        {"filename": original, "sha256": digest, "metadata": meta},
        work_id,
        ai_scope=ai_scope,
        analysis_policy=analysis_policy,
        fetch_original=False,
    )
    result["asset"] = attach(c, result["version_id"], original, content)
    return [result]


def work_detail(c, ident):
    w = author_names.present(get(c, ident, "work"))
    return {
        **w,
        "versions": [
            dict(x) for x in c.execute("SELECT * FROM versions WHERE work=?", (ident,))
        ],
        "assets": [
            dict(x)
            for x in c.execute(
                "SELECT a.*,v.label FROM assets a JOIN versions v ON v.id=a.version WHERE v.work=?",
                (ident,),
            )
        ],
        "sources": [
            decoded(x, "raw")
            for x in c.execute("SELECT * FROM sources WHERE work=?", (ident,))
        ],
        "aliases": [
            x[0] for x in c.execute("SELECT key FROM citekeys WHERE work=?", (ident,))
        ],
        "edges": edges(c, ident),
    }


def anchor(c, p):
    a = asset(c, p["asset_id"])
    asset_bytes(a)
    page = int(p.get("section", p.get("pdf_page_index", 0)))
    require(0 <= page < (a["pages"] or 100000), "页序无效")
    quote = str(p.get("quote", ""))
    rects = p.get("rects", [])
    require(
        all(
            len(r) == 4 and all(isinstance(n, (int, float)) and 0 <= n <= 1 for n in r)
            for r in rects
        ),
        "选区坐标必须归一化",
    )
    attrs = {
        **p,
        "asset_sha256": a["sha"],
        "version_id": a["version"],
        "work_id": a["work"],
        "pdf_page_index": page,
        "quote": quote,
        "rects": rects,
        "extractor": p.get("extractor", "manual"),
        "location": p.get("location") or ("region" if rects else "page"),
        "preserved": True,
    }
    nearby = " ".join(
        r[0]
        for r in c.execute(
            "SELECT body FROM passages WHERE asset=? AND page=? ORDER BY rowid",
            (a["id"], page),
        )
    )
    clean = lambda t: " ".join(t.split())
    needle = clean(quote)
    haystack = clean(nearby)
    idx = haystack.find(needle) if needle else -1
    attrs.update(
        {
            "verification": "text_match" if idx >= 0 else "user_selection",
            "prefix": haystack[max(0, idx - 100) : idx]
            if idx >= 0
            else p.get("prefix", ""),
            "suffix": haystack[idx + len(needle) : idx + len(needle) + 100]
            if idx >= 0
            else p.get("suffix", ""),
            "printed_page_label": p.get("printed_page_label"),
        }
    )
    x = create(c, "anchor", quote[:90] or f"{a['filename']} · {page + 1}", attrs)
    link(c, x["id"], a["work"], "derived_from")
    return x


def make_annotation(c, p):
    style = p.get("style", "highlight")
    require(
        style in ("highlight", "underline", "area", "ink", "note", "text"),
        "批注工具无效",
    )
    color = p.get("color")
    if color is not None:
        require(
            isinstance(color, str) and re.fullmatch(r"#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?", color),
            "批注颜色无效",
        )
    body = p.get("body", "")
    require(isinstance(body, str), "批注内容无效")
    if style in ("text", "note"):
        require(body.strip(), "请输入批注内容")
    points = p.get("points", [])
    if style == "ink":
        require(
            isinstance(points, list) and 2 <= len(points) <= 12000 and all(
                isinstance(pt, list) and len(pt) == 2
                and all(type(v) in (int, float) and 0 <= v <= 1 for v in pt)
                for pt in points
            ), "笔迹坐标无效",
        )
    if p.get("anchor_id"):
        source = get(c, p["anchor_id"], "anchor")
    else:
        require(isinstance(p.get("anchor"), dict) and p["anchor"].get("asset_id"), "需要原文位置")
        source = anchor(c, p["anchor"])
    data = {"anchor_id": source["id"], "body": body, "style": style}
    if color:
        data["color"] = color
    if style == "ink":
        data["points"] = points
    obj = create(c, "annotation", p.get("title") or source["title"], data)
    link(c, obj["id"], source["id"], "derived_from", evidence_anchor_ids=[source["id"]])
    return obj


def erase_annotations(c, aid, marks):
    asset(c, aid)
    require(isinstance(marks, list) and marks, "需要批注")
    removed = []
    for mark in marks:
        require(isinstance(mark, dict) and isinstance(mark.get("id"), str)
                and type(mark.get("rev")) is int, "批注无效")
        obj = get(c, mark["id"], "annotation", deleted=True)
        anchor = get(c, obj["data"]["anchor_id"], "anchor", deleted=True)
        require(anchor["data"].get("asset_id") == aid, "批注不属于当前原件", 409)
        if not obj["deleted"]:
            soft_delete(c, obj, mark["rev"])
            removed.append(obj["id"])
    return {"removed": removed}


def asset_annotations(c, aid):
    asset(c, aid)
    rows = c.execute("""
        SELECT n.id, n.rev, n.data, a.data AS locator
        FROM objects n JOIN objects a ON a.id=json_extract(n.data,'$.anchor_id')
        WHERE n.kind='annotation' AND n.deleted=0 AND a.kind='anchor' AND a.deleted=0
          AND json_extract(a.data,'$.asset_id')=?
        ORDER BY json_extract(a.data,'$.pdf_page_index'), n.created, n.id
    """, (aid,))
    result = []
    for row in rows:
        data, loc = json.loads(row["data"]), json.loads(row["locator"])
        color = data.get("color") or loc.get("color")
        if not isinstance(color, str) or not re.fullmatch(r"#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?", color):
            color = "#ead179"
        result.append({
            "id": row["id"], "rev": row["rev"], "anchor_id": data["anchor_id"],
            "style": data.get("style", "highlight"), "color": color,
            "body": data.get("body", ""), "points": data.get("points", []),
            "asset_id": aid, "pdf_page_index": loc.get("pdf_page_index", 0),
            "rects": loc.get("rects", []), "coordinates": loc.get("coordinates"),
            "quote": loc.get("quote", ""), "printed_page_label": loc.get("printed_page_label"),
        })
    return result


def bibtex(c, ids):
    entries = []
    for wid in dict.fromkeys(ids):
        w = get(c, wid, "work")
        d = w["data"]
        e = {
            "ID": d["citekey"],
            "ENTRYTYPE": d.get("type")
            if d.get("type") in ("book", "inproceedings", "misc", "incollection")
            else "article",
            "title": w["title"],
            "author": " and ".join(d.get("authors", [])),
            "year": str(d.get("year", "")),
        }
        e.update({k: v for k, v in d.get("ids", {}).items() if k in ("doi", "isbn")})
        entries.append({k: v for k, v in e.items() if v})
    result = bibtexparser.bibdatabase.BibDatabase()
    result.entries = entries
    return bibtexparser.dumps(result)


def organize(c, items, scope="", actor="user", run=None):
    if scope:
        get(c, scope)
    require(items and len(items) <= 500, "请选择 1–500 个条目")
    require(len({x["id"] for x in items}) == len(items), "选择包含重复作品")
    before = []
    after = []
    for pos, item in enumerate(items, 1):
        w = get(c, item["id"], "work")
        d = w["data"]
        locks = d.get("locked", [])
        if "rev" in item:
            require(w["rev"] == item["rev"], "作品已有新修订", 409)
        scores = item.get("scores", {})
        require(
            all(
                k in DIMS and (v is None or type(v) is int and 1 <= v <= 5)
                for k, v in scores.items()
            ),
            "评分取值为 1–5 或未知",
        )
        evidence = item.get("evidence_level", "metadata")
        if evidence in ("metadata", "abstract", "abstract_only"):
            scores = {**scores, "reliability": None}
        prev = d.get("organization", {}).get(scope, {})
        fields = {
            "auto_tags": [
                t
                for t in item.get("tags", prev.get("auto_tags", []))
                if t not in d.get("rejected_tags", [])
            ],
            "groups": item.get("groups", prev.get("groups", [])),
            "scores": scores or prev.get("scores", {}),
            "position": item.get("position", pos),
            "role": item.get("role", prev.get("role", "")),
            "reason": item.get("reason", "用户所选顺序"),
            "range": item.get("range", ""),
            "evidence_level": evidence,
            "acceptance_actor": actor,
            "human_confirmed": False,
            "generated_by": "cli" if run else item.get("generated_by", "user"),
        }
        for k in locks + prev.get("locked", []):
            if k in fields:
                fields[k] = prev.get(k, d.get(k))
        edge = (
            c.execute(
                "SELECT id,data FROM edges WHERE source=? AND target=? AND kind='reading_assignment' AND scope=?",
                (scope, w["id"], scope),
            ).fetchone()
            if scope
            else None
        )
        before.append(
            {"id": w["id"], "fields": prev or None, "edge": decoded(edge, "data")}
        )
        d.setdefault("organization", {})[scope] = {**prev, **fields}
        if scope:
            link(c, scope, w["id"], "reading_assignment", scope, **fields)
        update(c, w["id"], w["rev"], data=d)
        after.append({"id": w["id"], "fields": d["organization"][scope]})
    from . import catalog

    if catalog.has_schema(c):
        for row in after:
            catalog.reflect_groups(c, row["id"], scope, row["fields"])
    change = audit(c, "organize", scope, before, after, actor=actor, run=run)
    return {"change_id": change, "updated": len(after), "skipped": 0, "failed": 0}


def undo_organization(c, ch):
    for pre, post in zip(ch["before"], ch["after"]):
        w = get(c, pre["id"])
        d = w["data"]
        scope = ch["scope"]
        current = d.get("organization", {}).get(scope, {})
        before = pre["fields"] or {}
        after = post["fields"]
        changed = {
            k
            for k in set(before) | set(after)
            if before.get(k) != after.get(k) or (k in before) != (k in after)
        }
        require(
            all(
                current.get(k) == after.get(k) and (k in current) == (k in after)
                for k in changed
            ),
            "后续修改涉及同一整理字段，请先比较",
            409,
        )
        restored = current.copy()
        for k in changed:
            if k in before:
                restored[k] = before[k]
            else:
                restored.pop(k, None)
        if not restored and pre["fields"] is None:
            d["organization"].pop(scope, None)
        else:
            d["organization"][scope] = restored
        if scope:
            if pre["edge"]:
                c.execute(
                    "UPDATE edges SET data=? WHERE id=?",
                    (dump(pre["edge"]["data"]), pre["edge"]["id"]),
                )
            else:
                c.execute(
                    "DELETE FROM edges WHERE source=? AND target=? AND kind='reading_assignment' AND scope=?",
                    (scope, w["id"], scope),
                )
        from . import catalog

        if catalog.has_schema(c):
            catalog.reflect_groups(c, w["id"], scope, restored)
        update(c, w["id"], w["rev"], data=d)


def import_lookup(c, rows, enabled=None):
    if not ai_permissions.defaults(c)["automatic_analysis"]:
        return []
    if enabled is None:
        enabled = ai_permissions.defaults(c)["lookup"]
    scheduled = []
    if enabled:
        for row in rows:
            wid = row["work"]["id"]
            set_setting(c, "lookup:" + wid, True)
            scheduled.extend(enrich_identity(c, wid, row["version_id"]))
    return scheduled


def enrich_identity(c, work, version, body=""):
    """Only send an explicitly enabled, verifiable public identifier to its provider."""
    from .jobs import enqueue
    from .store import setting

    if not setting(c, "lookup:" + work, False):
        return []
    w = get(c, work, "work")
    ids = w["data"].get("ids", {}).copy()
    front = re.split(r"(?im)^\s*(?:references|bibliography|参考文献)\s*$", body[:3500])[
        0
    ]
    for scheme, pattern in [
        (
            "doi",
            r"(?im)^\s*(?:doi\s*:\s*|https?://(?:dx\.)?doi\.org/)(10\.\d{4,9}/[^\s<>]+)",
        ),
        ("arxiv", r"(?im)^\s*arXiv\s*:\s*((?:\d{4}\.\d{4,5}|[a-z.-]+/\d{7})(?:v\d+)?)\b"),
    ]:
        matches = set(re.findall(pattern, front))
        if scheme not in ids and len(matches) == 1:
            ids[scheme] = matches.pop().rstrip(".,;)")
    scheduled = []
    for scheme, provider in (("doi", "crossref"), ("arxiv", "arxiv")):
        if not ids.get(scheme):
            continue
        key = identity({scheme: ids[scheme]})[0][scheme]
        query = ids[scheme]
        if scheme == "arxiv":
            label = c.execute(
                "SELECT label FROM versions WHERE id=? AND work=?", (version, work)
            ).fetchone()
            pin = label and re.fullmatch(r"arXiv (v\d+)", label[0], re.I)
            if pin:
                query = key + pin[1]
        scheduled.append(
            enqueue(
                c,
                "enrich",
                {
                    "provider": provider,
                    "scheme": scheme,
                    "query": query,
                    "expected": key,
                    "work": work,
                    "version": version,
                },
                "identity:" + version + ":" + scheme + ":" + query,
            )
        )
    return scheduled
