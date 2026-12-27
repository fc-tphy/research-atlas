"""The shared library, directory, reader and research-card HTTP surface."""

import base64
import binascii
import json
import re
from fastapi.responses import Response
from . import (
    appraisal,
    assistant,
    catalog,
    directories,
    desktop,
    formats,
    fulltext,
    library,
    pdf_navigation,
    project_library,
    reading,
)
from .http_commands import AtlasRouter
from .store import audit, db, decoded, dump, get, in_transaction, preferences, require, update, setting, now

router = AtlasRouter(prefix="/api/v1/literature")


@router.post("/query")
def query(p: dict):
    with db(True) as c:
        if p.get("selection_only"):
            result = catalog.query(c, p, all_rows=True)
            return {
                "items": [
                    {k: row[k] for k in ("id", "kind", "title", "scope")}
                    for row in result["items"]
                ]
            }
        return catalog.query(c, p, previews=not p.get("table"))


@router.get("/project-folders")
def project_folders(owner: str = ""):
    with db() as c:
        return project_library.linked_tree(c, owner) if owner else project_library.index(c)


@router.get("/project-folders/{owner}/papers/{work}")
def project_paper(owner: str, work: str):
    with db() as c:
        return project_library.paper(c, owner, work)


@router.post("/project-folders")
def change_project_folders(p: dict):
    with db(True) as c:
        return project_library.change(c, p)


@router.get("/views")
def views(view: str | None = None, fallback: bool = False):
    with db(True) as c:
        catalog.synchronize_contexts(c)
        # Leave the writer available while computing large folder counts.
        if in_transaction.get() is None:
            c.commit()
            c.execute("BEGIN")
        schemes = [dict(r) for r in c.execute("SELECT * FROM library_views ORDER BY rowid")]
        if view is None or (fallback and not any(s["id"] == view for s in schemes)):
            view = catalog.default_view(c)
        return {
            **catalog.info(c),
            "view": view,
            "views": schemes,
            "nodes": catalog.counted_tree(c, view),
            "concepts": [
                decoded(r, "data")
                for r in c.execute("SELECT * FROM library_concepts ORDER BY rowid")
            ],
        }


@router.post("/filter")
def natural(p: dict):
    return catalog.natural_filter(p["text"])


@router.post("/folder-memberships")
def folder_memberships(p: dict):
    with db() as c:
        works = directories.selected_works(c, p)
        nodes = catalog.tree(c, p.get("view"))
        members = catalog.folder_members(c, nodes, works)
        return {"counts": {nid: len(ids) for nid, ids in members.items() if ids}}


@router.post("/transfers")
def transfer(p: dict):
    with db(True) as c:
        return directories.transfer(c, p)


@router.post("/batches")
def freeze(p: dict):
    with db(True) as c:
        snapshot = catalog.frozen_context(c, p, None)
        bid = directories.freeze(c, snapshot)
        return {
            "id": bid,
            "matched": snapshot["catalog"]["matched"],
            "revision": snapshot["catalog_revision"],
        }


@router.post("/batches/{bid}/apply")
def apply(bid: str, p: dict):
    with db(True) as c:
        return directories.apply(c, bid, p["operations"])


@router.post("/batches/{bid}/undo")
def undo(bid: str):
    with db(True) as c:
        return directories.undo_batch(c, bid)


@router.get("/receipts")
def receipts():
    with db() as c:
        rows = [
            decoded(r, "before", "after")
            for r in c.execute(
                """SELECT ch.id,ch.kind,ch.before,ch.after,ch.actor,ch.status,ch.created,b.batch,c.state batch_state
               FROM changes ch LEFT JOIN catalog_batch_changes b ON b.change_id=ch.id LEFT JOIN catalog_batches c ON c.id=b.batch
               WHERE ch.kind IN ('directory','organize','taxonomy') ORDER BY ch.rowid DESC LIMIT 40"""
            )
        ]
        subjects = {}
        for row in rows:
            ids = set()
            for entry in row["after"]:
                ids.update(entry.get("address", [])[1:3])
                ids.add(entry.get("id"))
                for key in ("before", "after"):
                    if isinstance(entry.get(key), dict):
                        ids.add(entry[key].get("parent"))
            subjects[row["id"]] = {i for i in ids if i}
        ids = sorted(set().union(*subjects.values()))
        titles = {}
        for offset in range(0, len(ids), 400):
            group = ids[offset : offset + 400]
            placeholders = ",".join("?" for _ in group)
            for sql in (
                "SELECT id,title FROM objects",
                "SELECT id,json_extract(data,'$.title') FROM library_nodes",
                "SELECT id,title FROM library_views",
            ):
                titles.update(
                    c.execute(sql + " WHERE id IN (" + placeholders + ")", group)
                )
        for row in rows:
            row["names"] = {k: titles[k] for k in subjects[row["id"]] if k in titles}
        return rows


@router.get("/history")
def catalog_history(before: int | None = None):
    """Compact timeline of catalog edits. Each entry covers one complete calendar minute."""
    with db() as c:
        rows = c.execute(
            """SELECT CAST(created/60 AS INTEGER)*60 AS minute, count(*) AS total,
                      sum(status='undone') AS undone, sum(kind='directory') AS directory,
                      sum(kind='organize') AS organize, sum(kind='taxonomy') AS taxonomy
               FROM changes WHERE kind IN ('directory','organize','taxonomy')
                 AND (? IS NULL OR created < ?) AND after != '[]'
               GROUP BY minute ORDER BY minute DESC LIMIT 9""",
            (before, before),
        ).fetchall()
        return {
            "items": [dict(row) for row in rows[:8]],
            "next": rows[7]["minute"] if len(rows) > 8 else None,
        }


@router.get("/taxonomy")
def concepts():
    with db() as c:
        return [
            decoded(r, "data")
            for r in c.execute("SELECT * FROM library_concepts ORDER BY rowid")
        ]


@router.patch("/taxonomy/{term}")
def change_term(term: str, p: dict):
    with db(True) as c:
        old = decoded(
            c.execute("SELECT * FROM library_concepts WHERE id=?", (term,)).fetchone(),
            "data",
        )
        require(old and old["rev"] == p["rev"], "概念已变更", 409)
        values = {
            k: p[k]
            for k in ("zh", "en", "aliases", "parent", "related", "scope", "locked")
            if k in p
        }
        require(
            all(
                isinstance(values.get(k, []), list)
                and all(isinstance(x, str) and len(x) < 500 for x in values.get(k, []))
                for k in ("aliases", "related", "locked")
            ),
            "概念关系或别名无效",
        )
        d = {**old["data"], **values}
        require(d["zh"].strip() and d["en"].strip(), "概念名称为空")
        parent = d.get("parent")
        seen = {term}
        while parent:
            require(parent not in seen, "概念不能形成循环")
            seen.add(parent)
            r = c.execute(
                "SELECT data FROM library_concepts WHERE id=?", (parent,)
            ).fetchone()
            require(r, "上位概念不存在")
            parent = json.loads(r[0]).get("parent")
        if d["zh"] != old["data"]["zh"]:
            d["aliases"] = list(dict.fromkeys([*d["aliases"], old["data"]["zh"]]))
        c.execute(
            "UPDATE library_concepts SET data=?,rev=rev+1 WHERE id=?", (dump(d), term)
        )
        c.execute(
            "UPDATE library_nodes SET data=json_set(data,'$.title',?),rev=rev+1 WHERE id=? AND COALESCE(json_extract(data,'$.locks'),'[]') NOT LIKE '%title%'",
            (d["zh"], "concept_" + term),
        )
        catalog.bump(c)
        return {"id": term, "rev": old["rev"] + 1, "data": d}


def analysis_details(c, wid, version, scope):
    lanes = []
    for record in c.execute(
        "SELECT * FROM literature_jobs WHERE work=? AND version=? AND scope=?",
        (wid, version, scope),
    ):
        lane = decoded(record, "data")
        data = lane["data"]
        status = data["status"]
        task = c.execute(
            "SELECT status,error FROM jobs WHERE id=?", (data.get("job_id"),)
        ).fetchone()
        if (
            status == "queued"
            and task
            and task["status"] in ("running", "failed", "needs_review", "cancelled")
        ):
            status = task["status"]
            lane["task_error"] = task["error"]
        lane["display_status"] = status
        lane["can_withdraw"] = status != "withdrawn" and bool(
            c.execute(
                "SELECT 1 FROM changes WHERE id IN (?,?) AND status='applied' AND json_array_length(after)>0",
                (data.get("receipt"), data.get("local_receipt")),
            ).fetchone()
        )
        lanes.append(lane)
    return lanes


@router.get("/works/{wid}")
def detail(wid: str, scope: str = "", version: str = "", language: str = ""):
    with db() as c:
        r = library.work_detail(c, wid)
        test = c.execute(
            "SELECT 1 FROM versions WHERE id=? AND work=?", (version, wid)
        ).fetchone()
        require(not version or test, "版本无效")
        resolved = catalog.resolver(c, wid, version_id=version or None)
        version = (
            version
            or (resolved.get("asset") or {}).get("version")
            or (r["versions"][-1]["id"] if r["versions"] else "")
        )
        cards = [
            decoded(x, "data")
            for x in c.execute(
                "SELECT * FROM literature_cards WHERE work=? AND scope=? AND (?='' OR version=?) ORDER BY rowid DESC",
                (wid, scope, version, version),
            )
        ]
        translation = None
        if language:
            from . import review_language
            require(language in review_language.LANGUAGES, "语言设置无效")
            for card in cards:
                if card["actor"] == "model":
                    card["data"], translation = review_language.display(c, wid, version, scope, card["data"], language)
        scientific_review = next(
            (
                card["data"]["scientific_review"]
                for card in cards
                if isinstance(card["data"].get("scientific_review"), dict)
                and card["data"]["scientific_review"].get("version") == version
                and card["data"]["scientific_review"].get("scope", "") == scope
            ),
            None,
        )
        return {
            **r,
            "resolution": resolved,
            "selected_version": version,
            "download": fulltext.progress(c, wid, version),
            "classifications": [
                decoded(x, "data")
                for x in c.execute(
                    "SELECT * FROM library_assertions WHERE work=? AND (?='' OR version=?)",
                    (wid, version, version),
                )
            ],
            "cards": cards,
            "scientific_review": scientific_review,
            "review_translation": translation,
            "analysis": analysis_details(c, wid, version, scope),
            "memberships": [
                decoded(x, "data")
                for x in c.execute(
                    """SELECT m.*,json_extract(n.data,'$.title') title,n.view FROM library_members m JOIN library_nodes n ON m.node=n.id WHERE work=? AND COALESCE(json_extract(n.data,'$.deleted'),0)=0""",
                    (wid,),
                )
            ],
        }


@router.post("/works/{wid}/rating")
def rating(wid: str, p: dict):
    with db(True) as c:
        v = p["version"]
        scope = p.get("scope", "")
        catalog.resolver(c, wid, version_id=v)
        if scope:
            get(c, scope)
        addr = ["rating", wid, v, scope, "human"]
        old = directories.read(c, addr)
        if "base" in p:
            require((p["base"] or {}) == (old or {}), "资料已更新", 409)
        value = {
            **old,
            **appraisal.validate_rating(p),
            "target": scope,
            "version": v,
            "actor": "human",
        }
        directories.write(c, addr, value)
        return {
            "change_id": audit(
                c,
                "directory",
                "framework",
                [],
                [{"address": addr, "before": old, "after": value}],
            )
        }


@router.post("/works/{wid}/analysis")
def analysis(wid: str, p: dict):
    with db(True) as c:
        return appraisal.control(c, wid, p["version"], p.get("scope", ""), p)


@router.post("/works/{wid}/feedback")
def feedback(wid: str, p: dict):
    with db(True) as c:
        w = get(c, wid, "work")
        require(p.get("rev", w["rev"]) == w["rev"], "资料已更新", 409)
        field = p["field"]
        require(
            field
            in (
                "tags",
                "locked",
                "rejected_tags",
                "favorite",
                "preferred_asset",
                "reading",
                "ai_scope",
                "analysis_policy",
            ),
            "手工字段无效",
        )
        v = p["value"]
        if field in ("tags", "locked", "rejected_tags"):
            require(
                isinstance(v, list)
                and all(isinstance(t, str) and len(t) <= 180 for t in v),
                "标签或锁无效",
            )
            v = list(dict.fromkeys(v))
        if field == "analysis_policy":
            require(v in ("local", "abstract", "full"), "未知资料授权")
        if field == "ai_scope":
            require(v in ("local", "selection", "full"), "权限无效")
        if field == "preferred_asset" and v:
            catalog.resolver(c, wid, v)
        if field == "tags":
            for row in c.execute(
                "SELECT id FROM versions WHERE work=?", (wid,)
            ).fetchall():
                c.execute(
                    "DELETE FROM library_assertions WHERE work=? AND version=? AND origin='curated' AND source='user'",
                    (wid, row[0]),
                )
                for tag in v:
                    c.execute(
                        "INSERT INTO library_assertions VALUES(?,?,?,?,?,?)",
                        (
                            wid,
                            row[0],
                            "curated",
                            tag,
                            "user",
                            dump({"origin": "curated", "name": tag, "created": now()}),
                        ),
                    )
        if field == "rejected_tags":
            for tag in v:
                for term in c.execute(
                    "SELECT id,data FROM library_concepts"
                ).fetchall():
                    d = json.loads(term["data"])
                    if tag not in (term["id"], d["zh"], d["en"], *d["aliases"]):
                        continue
                    for m in c.execute(
                        "SELECT node,work FROM library_members WHERE work=? AND node=? AND source LIKE 'automatic:%'",
                        (wid, "concept_" + term["id"]),
                    ).fetchall():
                        directories.write(
                            c,
                            ["membership", m["node"], wid, "manual"],
                            {
                                "mode": "exclude",
                                "reason": "人工否定分类",
                                "locked": True,
                            },
                        )
        changed = update(c, wid, w["rev"], data={**w["data"], field: v})
        if field == "analysis_policy" and v != w["data"].get(field, "local"):
            appraisal.pause_out_of_scope(c, wid, v)
        return changed


@router.post("/works/{wid}/attachments")
def manage_attachment(wid: str, p: dict):
    with db(True) as c:
        if p.get("action") != "add":
            return library.change_attachment(c, wid, p.get("asset"), p.get("action"), p.get("filename"))
        get(c, wid, "work")
        version = p.get("version")
        if not version:
            version = c.execute("SELECT id FROM versions WHERE work=? ORDER BY rowid DESC LIMIT 1",
                                (wid,)).fetchone()
            version = version and version[0]
        require(version and c.execute("SELECT 1 FROM versions WHERE id=? AND work=?",
                                     (version, wid)).fetchone(), "指定版本不属于此文献", 409)
        try:
            data = base64.b64decode(p.get("base64", ""), validate=True)
        except (ValueError, TypeError, binascii.Error):
            data = b""
        require(data, "读取附件失败")
        a = library.attach(c, version, p.get("filename"), data, unique_name=True)
        library.verified_asset_path(a)
        return {"asset": a["id"], "version": a["version"]}


@router.post("/resolve")
def resolve(p: dict):
    with db() as c:
        return catalog.resolver(
            c, p["work"], p.get("asset"), p.get("version"), p.get("node")
        )


@router.get("/works/{wid}/citation")
def citation_preview(wid: str):
    from .citations import preview
    return preview(wid)


@router.post("/assets/{aid}/reveal")
def reveal_local(aid: str):
    with db() as c:
        original = library.asset(c, aid)
    return {"asset": aid, "selected": desktop.reveal_file(library.verified_asset_path(original))}


@router.post("/assets/{aid}/save-pdf")
def save_pdf(aid: str):
    with db() as c:
        original = library.asset(c, aid)
        language = preferences(c)["language"]
    return {"asset": aid, "saved": desktop.save_pdf(original, language)}


@router.post("/assets/{aid}/open-local", include_in_schema=False)
def open_local(aid: str):
    # Existing browser sessions may still call the earlier menu endpoint.
    reveal_local(aid)
    return {"asset": aid, "opened": True}


@router.post("/assets/{aid}/annotations/erase")
def erase_annotations(aid: str, p: dict):
    with db(True) as c:
        return library.erase_annotations(c, aid, p.get("marks"))


@router.get("/assets/{aid}/annotations")
def asset_annotations(aid: str):
    with db() as c:
        return library.asset_annotations(c, aid)


@router.get("/assets/{aid}/outline")
def outline(aid: str):
    with db(True) as c:
        a = library.asset(c, aid)
        sections = formats.outline(c, a)
        fmt = formats.kind(a["filename"])
        if (
            not sections
            and a["state"] == "indexed"
            and fmt in ("epub", "markdown", "text", "html", "tex")
        ):
            from .jobs import enqueue

            enqueue(
                c, "parse", {"asset": aid}, "structure:" + formats.VERSION + ":" + aid
            )
        return {
            "asset": a,
            "format": fmt,
            "sections": sections,
            "jobs": [
                dict(r)
                for r in c.execute(
                    "SELECT id,kind,status,error FROM jobs WHERE kind IN ('parse','ocr') AND json_extract(payload,'$.asset')=? ORDER BY rowid DESC",
                    (aid,),
                )
            ],
        }


def _navigation_job(c, aid):
    return c.execute("""SELECT kind FROM jobs WHERE kind IN ('parse','ocr','pdf_navigation')
                        AND status IN ('queued','running') AND json_extract(payload,'$.asset')=? LIMIT 1""",
                     (aid,)).fetchone()


@router.post("/assets/{aid}/navigation")
def prepare_reading_navigation(aid: str):
    # A cancelled browser request cannot interrupt a Python PDF parser. Only
    # schedule work here, with the recheck and claim in one short transaction.
    from .jobs import enqueue
    with db(True) as c:
        a = library.asset(c, aid)
        require(formats.kind(a["filename"]) == "pdf", "资料不是 PDF")
        if pdf_navigation.cached(c, a):
            return {"pending": False}
        if not _navigation_job(c, aid):
            enqueue(c, "pdf_navigation", {"asset": aid, "sha": a["sha"]})
        return {"pending": True}


@router.get("/assets/{aid}/navigation")
def pdf_reading_navigation(aid: str, cached_only: bool = False):
    with db() as c:
        a = library.asset(c, aid)
        require(formats.kind(a["filename"]) == "pdf", "资料不是 PDF")
        index = pdf_navigation.cached(c, a)
        pending = _navigation_job(c, aid)
        if not index and not pending and cached_only:
            return {"asset": aid, "deferred": True}
        lane = appraisal.lane(c, a["work"], a["version"], "")
        analyzing = lane and lane["data"].get("status") in ("analyzing", "queued", "waiting_parse")
        if index or pending:
            return {**(index or {"asset": aid, "sha": a["sha"], "targets": [], "ocr": {}}),
                    "pending": bool(pending or analyzing),
                    **({"rebuilding": True} if pending and pending["kind"] == "pdf_navigation" else {})}
    # Synchronous callers outside the interactive reader still get a full index.
    parts = pdf_navigation.coordinates(a)
    with db(True) as c:
        index, pending = pdf_navigation.install_coordinates(c, a, parts)
        return {**index, "pending": bool(pending or analyzing)}


@router.get("/assets/{aid}/sections/{seq}")
def section(aid: str, seq: int):
    with db() as c:
        a = library.asset(c, aid)
        r = decoded(
            c.execute(
                "SELECT * FROM extraction_sections WHERE asset=? AND seq=?", (aid, seq)
            ).fetchone(),
            "data",
        )
        if not r:
            require(
                formats.kind(a["filename"])
                in ("epub", "markdown", "text", "tex", "html"),
                "章节尚未提取",
                404,
            )
            parts = formats.asset_sections(a)
            require(0 <= seq < len(parts), "章节不存在", 404)
            r = {**parts[seq], "seq": seq, "asset": aid}
        return r


@router.get("/assets/{aid}/resource")
def resource(aid: str, path: str):
    with db() as c:
        a = library.asset(c, aid)
        raw, media = formats.embedded(c, a, library.asset_bytes(a), path)
        return Response(raw, media_type=media)


@router.get("/anchors/{ident}")
def anchor(ident: str, asset: str = ""):
    with db() as c:
        a = get(c, ident, "anchor")
        d = a["data"]
        origin = library.asset(c, d["asset_id"])
        target = library.asset(c, asset) if asset else origin
        require(target["work"] == origin["work"], "目标附件属于其他文献", 409)
        if target["id"] == origin["id"]:
            status = formats.locator_status(c, d)
            if status != "relocated":
                return {**a, "status": status, "target": d}
        needle = " ".join(d.get("quote", "").split())
        spots = []
        if needle:
            for r in c.execute(
                "SELECT seq,key,body FROM extraction_sections WHERE asset=? ORDER BY seq",
                (target["id"],),
            ):
                body = " ".join(r["body"].split())
                spots.extend(
                    [{"section": r["seq"], "key": r["key"]}]
                    * min(2, body.count(needle))
                )
        status = (
            "relocated" if len(spots) == 1 else "ambiguous" if spots else "orphaned"
        )
        dest = (
            {
                **d,
                "asset_id": target["id"],
                "version_id": target["version"],
                "asset_sha256": target["sha"],
                "rects": [],
                "cfi": None,
                **spots[0],
                "pdf_page_index": spots[0]["section"],
            }
            if len(spots) == 1
            else None
        )
        return {**a, "status": status, "target": dest, "candidates": spots}


@router.get("/reader")
def state(private_view: str = ""):
    with db() as c:
        return reading.task_reader(c, private_view) if private_view else reading.state(c)


@router.post("/reader")
def reader(p: dict, private_view: str = ""):
    with db(not private_view) as c:
        return reading.task_reader(c, private_view, p) if private_view else reading.command(c, p)


@router.post("/binding")
def binding(p: dict):
    with db() as c:
        key = catalog.binding_key(p.get("reader"), p.get("catalog_query"))
        conversations = [
            dict(r)
            for r in c.execute(
                "SELECT c.id,c.title,c.thread FROM conversations c JOIN reader_threads t ON t.conversation=c.id WHERE t.binding=? ORDER BY c.created DESC",
                (key,),
            )
        ]
        draft = decoded(
            c.execute("SELECT * FROM reader_drafts WHERE binding=?", (key,)).fetchone(),
            "data",
        )
        return {"key": key, "conversations": conversations, "draft": draft}


@router.post("/conversations")
def new_conversation(p: dict):
    with db(True) as c:
        key = catalog.binding_key(p.get("reader"), p.get("catalog_query"))
        return {
            "id": assistant.conversation(
                c, "literature", "", p.get("title"), key
            )
        }


@router.post("/draft")
def draft(p: dict):
    with db(True) as c:
        key = catalog.binding_key(p.get("reader"), p.get("catalog_query"))
        data = p["data"]
        require(len(dump(data)) <= 80000, "草稿过长")
        prev = c.execute(
            "SELECT rev FROM reader_drafts WHERE binding=?", (key,)
        ).fetchone()
        if "rev" in p:
            require(
                p["rev"] == (prev[0] if prev else 0),
                "另一窗口已保存更新草稿，本地副本仍保留",
                409,
            )
        c.execute(
            "INSERT INTO reader_drafts VALUES(?,?,1) ON CONFLICT(binding) DO UPDATE SET data=excluded.data,rev=rev+1",
            (key, dump(data)),
        )
        return {"key": key, "rev": (prev[0] if prev else 0) + 1}


@router.post("/backfill")
def backfill(p: dict):
    with db(True) as c:
        return appraisal.backfill(c, p)


@router.get("/backfill")
def batches():
    with db() as c:
        return [
            dict(r)
            for r in c.execute(
                "SELECT id,state,created,json_array_length(data,'$.versions') versions FROM catalog_batches WHERE json_extract(data,'$.type')='backfill' ORDER BY created DESC LIMIT 30"
            )
        ]


@router.post("/assets/{aid}/compile")
def compile_source(aid: str, p: dict):
    from . import documents
    from .store import link, set_setting

    with db(True) as c:
        a = library.asset(c, aid)
        require(formats.kind(a["filename"]) == "tex", "编译入口需要 TeX 原件")
        engine = p.get("engine", "pdflatex")
        require(
            engine in ("pdflatex", "xelatex", "lualatex")
            and documents.tool_path(engine),
            "编译器不可用，可继续阅读 TeX 源码",
            424,
        )
        key = "source_manuscript:" + aid + ":" + engine
        owner = setting(c, key)
        if not owner:
            files = {a["filename"]: formats.text_bytes(library.asset_bytes(a))}
            for other in c.execute(
                "SELECT id,filename FROM assets WHERE version=? AND id<>?",
                (a["version"], aid),
            ):
                if other["filename"].endswith((".tex", ".bib", ".sty", ".cls")):
                    files.setdefault(
                        other["filename"],
                        formats.text_bytes(
                            library.asset_bytes(library.asset(c, other["id"]))
                        ),
                    )
            man = documents.make_manuscript(
                c,
                "Reading copy · " + get(c, a["work"])["title"],
                a["filename"],
                files,
                engine,
            )
            owner = man["id"]
            link(c, owner, a["work"], "uses_resource", owner, source_asset=aid)
            set_setting(c, key, owner)
        build = documents.request_build(c, owner)
        set_setting(
            c, "reader_build:" + build["id"], {"asset": aid, "version": a["version"]}
        )
        return {**build, "manuscript": owner}


@router.get("/works/{wid}/evidence")
def evidence(wid: str):
    with db() as c:
        get(c, wid, "work")
        return [
            {
                "id": r["id"],
                "title": r["title"],
                "locator": json.loads(r["data"]),
                "notes": [
                    dict(n)
                    for n in c.execute(
                        """SELECT o.id,o.kind,o.title FROM edges e JOIN objects o ON o.id=CASE WHEN e.source=? THEN e.target ELSE e.source END WHERE (e.source=? OR e.target=?) AND o.kind IN ('note','annotation','understanding') AND o.deleted=0""",
                        (r["id"], r["id"], r["id"]),
                    )
                ],
            }
            for r in c.execute(
                "SELECT id,title,data FROM objects WHERE kind='anchor' AND deleted=0 AND json_extract(data,'$.work_id')=? ORDER BY updated DESC",
                (wid,),
            )
        ]


@router.get("/works/{wid}/notes")
def reading_notes(wid: str):
    with db() as c:
        get(c, wid, "work")
        return _linked_notes(c, wid)


def _linked_notes(c, wid):
    return [dict(row) for row in c.execute("""
            WITH sources(id) AS (
                SELECT ? UNION ALL SELECT id FROM objects WHERE kind='anchor'
                AND deleted=0 AND json_extract(data,'$.work_id')=?
            ), linked(id) AS (
                SELECT target FROM edges JOIN sources ON source=sources.id
                UNION SELECT source FROM edges JOIN sources ON target=sources.id
            )
            SELECT o.id,o.title,f.name FROM linked JOIN objects o ON o.id=linked.id
            JOIN files f ON f.owner=o.id AND f.name IN ('note.md','note.tex')
            WHERE o.deleted=0 AND o.kind IN ('note','understanding')
            ORDER BY o.created DESC,o.id""", (wid, wid))]


@router.post("/works/{wid}/notes")
def create_reading_note(wid: str, p: dict):
    from . import documents
    from .store import set_setting
    with db(True) as c:
        get(c, wid, "work")
        token, body, title = p.get("draft_id"), p.get("body"), p.get("title")
        require(isinstance(token, str) and re.fullmatch(r"[a-zA-Z0-9-]{16,64}", token), "草稿标识无效")
        require(isinstance(body, str) and 0 < len(body) <= 4_000_000 and isinstance(title, str)
                and 0 < len(title.strip()) <= 256, "笔记内容无效")
        key = "reading-note:" + wid + ":" + token
        previous = setting(c, key)
        if previous:
            obj = get(c, previous, "note")
        else:
            obj = documents.make_note(c, title.strip(), body, targets=[wid])
            set_setting(c, key, obj["id"])
        file = documents.read_file(c, obj["id"], "note.md")
        return {"id": obj["id"], "title": obj["title"], "name": "note.md",
                "body": file["body"], "rev": file["rev"]}


def _notebook(c, wid, sync=False):
    from . import documents
    from .store import sha
    get(c, wid, "work")
    owner = setting(c, "paper-notebook:" + wid)
    if owner and c.execute("SELECT 1 FROM objects WHERE id=? AND deleted=0", (owner,)).fetchone():
        if sync:
            documents.scan(c, owner)
        f = documents.read_file(c, owner, "note.md")
        body = re.sub(r"\A---\r?\n.*?\r?\n---(?:\r?\n){1,2}", "", f["body"], count=1, flags=re.S)
        return {"id": owner, "base": f"{owner}:{f['rev']}", "body": body, "legacy": []}
    notes = list(reversed(_linked_notes(c, wid)))
    sections, revisions = [], []
    for n in notes:
        if sync:
            documents.scan(c, n["id"])
        f = documents.read_file(c, n["id"], n["name"])
        tex = n["name"].endswith(".tex")
        content = re.sub(r"\A% atlas-id:[^\n]*\n" if tex else r"\A---\r?\n.*?\r?\n---(?:\r?\n){1,2}",
                         "", f["body"], count=1, flags=re.S)
        revisions.append([n["id"], f["rev"]])
        if content.strip():
            if tex:
                content = chr(96)*3 + "latex\n" + content + "\n" + chr(96)*3
            sections.append(("## " + n["title"] + "\n\n" if len(notes) > 1 else "") + content)
    return {"id": None, "base": "legacy:" + sha(dump(revisions).encode()), "body": "\n\n".join(sections),
            "legacy": [n["id"] for n in notes]}


@router.get("/works/{wid}/notebook")
def paper_notebook(wid: str):
    with db() as c:
        return _notebook(c, wid)


@router.post("/works/{wid}/notebook")
def save_paper_notebook(wid: str, p: dict):
    from . import documents
    from .store import set_setting
    with db(True) as c:
        current = _notebook(c, wid, sync=True)
        body = p.get("body")
        require(isinstance(body, str) and len(body) <= 3_999_000, "笔记内容无效")
        if current["body"] == body:
            return current
        if p.get("base") != current["base"]:
            return {**current, "conflict": True}
        if current["id"]:
            owner = current["id"]
            f = documents.read_file(c, owner, "note.md")
            prefix = f["body"][:len(f["body"]) - len(current["body"])]
            change = documents.coordinate(c, owner, [{"name":"note.md", "base_revision":f["rev"], "body":prefix + body}])
            require(change["status"] == "applied", "笔记已被修改", 409)
        else:
            owner = documents.make_note(c, get(c, wid, "work")["title"], body, targets=[wid])["id"]
            set_setting(c, "paper-notebook:" + wid, owner)
        return _notebook(c, wid)


@router.post("/works/{wid}/note-excerpts")
def note_excerpt(wid: str, p: dict):
    from .documents import excerpt_path
    from .journal import replace
    from .module_chat import selection_png
    from .store import sha
    with db(True) as c:
        loc = p.get("locator")
        require(isinstance(loc, dict) and loc.get("asset_id"), "需要原文位置")
        asset = library.asset(c, loc["asset_id"])
        require(asset["work"] == wid and loc.get("asset_sha256", asset["sha"]) == asset["sha"],
                "选区不属于当前原件", 409)
        image = p.get("image")
        kind = p.get("kind") or ("text" if loc.get("quote") else "region")
        require(kind in ("text","region","equation","figure","table"), "需要原文选区")
        label = str(p.get("label") or "")[:120]
        a = library.anchor(c, {**loc, "source_kind":kind, "source_label":label})
        if image is not None:  # Retain compatibility with existing clients and saved PNG notes.
            ext, raw, math_body = "png", selection_png(image), None
        else:
            from . import note_sources
            ext, raw, math_body = note_sources.cite(c, asset, a["data"], kind, label)
        if raw:
            replace(c, excerpt_path(a["id"], ext), raw)
            update(c, a["id"], a["rev"], data={**a["data"], "excerpt_sha256":sha(raw), "excerpt_extension":ext})
        from .formats import kind as file_kind
        unit = {"pdf": "page", "epub": "chapter"}.get(file_kind(asset["filename"]), "section")
        return {"id": a["id"], "page": a["data"]["printed_page_label"] or a["data"]["pdf_page_index"] + 1, "unit":unit,
                "quote": a["data"]["quote"], "file":ext, "math":math_body, "image":bool(raw and ext != "pdf")}


@router.get("/anchors/{ident}/original")
def note_original(ident: str):
    from .documents import excerpt_path
    from .store import sha
    with db() as c:
        location = get(c, ident, "anchor")["data"]
        ext = location.get("excerpt_extension", "png")
        path = excerpt_path(ident, ext)
        require(location.get("excerpt_sha256") and path.is_file(), "此选区没有图像", 404)
        raw = path.read_bytes()
        require(sha(raw) == location["excerpt_sha256"], "选区图像已改变", 409)
        return Response(raw, media_type={"pdf":"application/pdf","png":"image/png","jpg":"image/jpeg"}[ext],
                        headers={"Content-Disposition":f'inline; filename="{ident}.{ext}"', "Cache-Control":"private, max-age=86400"})



@router.get("/anchors/{ident}/image")
def note_excerpt_image(ident: str):
    from .documents import excerpt_path
    from .store import sha
    with db() as c:
        location = get(c, ident, "anchor")["data"]
        path = excerpt_path(ident)
        require(location.get("excerpt_sha256") and path.is_file(), "此选区没有图像", 404)
        raw = path.read_bytes()
        require(sha(raw) == location["excerpt_sha256"], "选区图像已改变", 409)
        return Response(raw, media_type="image/png", headers={"Cache-Control": "private, max-age=86400"})


@router.get("/assets/{aid}/build")
def build_result(aid: str):
    with db() as c:
        library.asset(c, aid)
        for engine in ("pdflatex", "xelatex", "lualatex"):
            owner = setting(c, "source_manuscript:" + aid + ":" + engine)
            if owner:
                row = c.execute(
                    "SELECT id,status,log FROM builds WHERE owner=? ORDER BY seq DESC LIMIT 1",
                    (owner,),
                ).fetchone()
                if row:
                    return {
                        **dict(row),
                        "log": row["log"][-1000:],
                        "attachment": setting(c, "compiled_asset:" + row["id"]),
                        "manuscript": owner,
                    }
        return {}


@router.post("/taxonomy/import")
def taxonomy_import(p: dict):
    """Import a versioned local vocabulary, keeping stable concept IDs and references."""
    rows = p["concepts"]
    require(isinstance(rows, list) and 0 < len(rows) <= 2000, "术语数量无效")
    from .store import sha

    with db(True) as c:
        seen = set()
        changed = []
        skipped = []
        for entry in rows:
            ident = entry["id"]
            require(
                isinstance(ident, str) and 0 < len(ident) <= 120 and ident not in seen,
                "稳定概念 ID 无效",
            )
            seen.add(ident)
            data = entry.get("data", entry)
            require(
                all(
                    isinstance(data.get(k), str) and data[k].strip()
                    for k in ("zh", "en", "scheme_version")
                ),
                "缺少名称或体系版本",
            )
            require(
                all(
                    isinstance(data.get(k, []), list)
                    and all(isinstance(v, str) for v in data.get(k, []))
                    for k in ("aliases", "related", "mapping")
                ),
                "别名或映射无效",
            )
            old = decoded(
                c.execute(
                    "SELECT * FROM library_concepts WHERE id=?", (ident,)
                ).fetchone(),
                "data",
            )
            value = {
                k: data.get(k, [] if k in ("aliases", "related", "mapping") else "")
                for k in (
                    "zh",
                    "en",
                    "scheme_version",
                    "scope",
                    "aliases",
                    "parent",
                    "related",
                    "mapping",
                    "source",
                )
            }
            if old:
                for field in old["data"].get("locked", []):
                    value[field] = old["data"].get(field)
                value = {**old["data"], **value}
            if old and value == old["data"]:
                skipped.append(ident)
                continue
            c.execute(
                "INSERT INTO library_concepts VALUES(?,?,1) ON CONFLICT(id) DO UPDATE SET data=excluded.data,rev=library_concepts.rev+1",
                (ident, dump(value)),
            )
            changed.append(ident)
        terms = {
            r[0]: json.loads(r[1])
            for r in c.execute("SELECT id,data FROM library_concepts")
        }
        for ident in seen:
            path = set()
            current = ident
            while current:
                require(
                    current in terms and current not in path, "上位概念缺失或形成循环"
                )
                path.add(current)
                current = terms[current].get("parent")
        if changed:
            catalog.bump(c)
        return {
            "updated": changed,
            "skipped": skipped,
            "digest": sha(dump(rows).encode()),
        }


@router.get("/trash")
def trash():
    with db() as c:
        return [
            dict(r)
            for r in c.execute(
                """SELECT w.id,w.title,(SELECT id FROM changes WHERE scope=w.id AND kind='object' AND status='applied' ORDER BY rowid DESC LIMIT 1) change_id FROM objects w WHERE w.kind='work' AND w.deleted=1 AND EXISTS(SELECT 1 FROM changes WHERE scope=w.id AND kind='object' AND json_extract(after,'$.deleted')=1 AND status='applied') ORDER BY w.updated DESC"""
            )
        ]


@router.post("/analyze-selection")
def analyze_selection(p: dict):
    from .ai_permissions import defaults
    from .store import set_setting
    ids = p.get("works")
    require(isinstance(ids,list) and ids and all(isinstance(w,str) for w in ids), "Select papers")
    with db(True) as c:
        options = defaults(c)
        count = 0
        for w in dict.fromkeys(ids):
            work = get(c, w, "work")
            if work["data"].get("analysis_policy","local") == "local":
                continue
            asset = catalog.resolver(c,w).get("asset") or {}
            vid = asset.get("version") or c.execute("SELECT id FROM versions WHERE work=? ORDER BY rowid DESC LIMIT 1",(w,)).fetchone()[0]
            old = appraisal.lane(c,w,vid,"")
            if old and old["data"].get("status") in ("queued","waiting_parse","waiting_original","analyzing"):
                for jid in (old["data"].get("job_id"),old["data"].get("model_job")):
                    c.execute("UPDATE jobs SET payload=json_set(payload,'$.manual',1) WHERE id=? AND status='queued'", (jid,))
                appraisal.save_lane(c, old, {**old["data"],"manual":True}, old["run"])
            else:
                if not asset and options["fetch_original"]:
                    fulltext.request(c,w,vid,retry=True)
                if options["lookup"]:
                    set_setting(c, "lookup:"+w, True)
                    library.enrich_identity(c,w,vid)
                appraisal.schedule(c,w,vid,retry=True,manual=True)
            count += 1
        c.wake_worker = True
        return {"scheduled":count}
