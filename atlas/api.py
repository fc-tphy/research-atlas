"""Versioned loopback API. All mutations enter one transaction per request."""

from __future__ import annotations

import base64
import contextlib
import json
import os
import secrets
import sqlite3
import time
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

from . import (
    actions,
    ai_permissions,
    analysis_queue,
    archives,
    assistant,
    author_names,
    budget,
    connectors,
    documents,
    job_activity,
    task_retention,
    jobs,
    knowledge,
    library,
    maintenance,
    theme_effects,
    theme_packs,
    themes,
)
from .store import (
    NAMES,
    RESOURCES,
    ROOT,
    AtlasError,
    audit,
    create,
    data_dir,
    data_path,
    db,
    decoded,
    dump,
    edges,
    get,
    graph,
    initialize,
    link,
    list_objects,
    now,
    preferences,
    require,
    search,
    set_setting,
    setting,
    soft_delete,
    sha,
)


@contextlib.asynccontextmanager
async def lifespan(app):
    initialize()
    try:
        with storage_backups.scheduler():
            yield
    finally:
        remote_ssh.shutdown()


app = FastAPI(
    title="Research Atlas",
    version="1.6.156",
    docs_url=None,
    redoc_url=None,
    lifespan=lifespan,
)
from .http_commands import AtlasRouter, request_key

api = AtlasRouter(prefix="/api/v1")
csrf = secrets.token_urlsafe(30)


@app.middleware("http")
async def boundary(req: Request, next_call):
    try:
        host = req.headers.get("host", "")
        parsed = urlsplit("//" + host)
        require(
            parsed.hostname in ("localhost", "127.0.0.1", "::1"), "只允许本机访问", 403
        )
        require(
            req.headers.get("sec-fetch-site") != "cross-site"
            or req.method == "GET"
            and req.url.path == "/",
            "只允许同源访问工作台",
            403,
        )
        origin = req.headers.get("origin")
        require(not origin or origin == "http://" + host, "来源校验失败", 403)
        if req.method not in ("GET", "HEAD", "OPTIONS"):
            require(
                secrets.compare_digest(req.headers.get("x-atlas-token", ""), csrf),
                "请刷新工作台以更新操作令牌",
                403,
            )
            require(
                int(req.headers.get("content-length", 0)) <= 92 * 1024**2,
                "请求过大",
                413,
            )
        key = req.headers.get("idempotency-key", "")
        require(len(key) <= 150, "幂等标识过长")
        token = request_key.set(key)
        try:
            result = await next_call(req)
        finally:
            request_key.reset(token)
        # Only a sandboxed HTML reply can use the isolated preview policy.
        if not (req.scope.get("endpoint") is reply_file
                and result.headers.get("Content-Security-Policy", "").startswith("sandbox ")):
            result.headers["Content-Security-Policy"] = (
                "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; "
                "img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:; frame-src 'self' blob:; "
                "connect-src 'self' blob:; object-src 'none'; frame-ancestors 'self'; base-uri 'none'"
            )
        result.headers.update(
            {
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "no-referrer",
                "X-Frame-Options": "SAMEORIGIN",
            }
        )
        return result
    except AtlasError as e:
        return JSONResponse({"detail": str(e)}, status_code=e.status)


@app.exception_handler(AtlasError)
async def error(req, exc):
    return JSONResponse(
        {"detail": str(exc), "context": exc.detail}, status_code=exc.status
    )


@app.exception_handler(KeyError)
@app.exception_handler(ValueError)
async def malformed(req, exc):
    return JSONResponse(
        {"detail": "参数或格式无效 · " + str(exc)[:220]}, status_code=422
    )


@app.exception_handler(sqlite3.IntegrityError)
async def conflict(req, exc):
    return JSONResponse({"detail": "记录冲突，请刷新后核对"}, status_code=409)


@api.get("/health")
def health():
    return {
        "status": "ok",
        "version": "1.6.156",
        "data": str(data_dir().relative_to(ROOT)),
    }


@api.get("/appearance.js", include_in_schema=False)
def initial_appearance():
    # Apply this library's preferences before the browser paints its first frame.
    with db() as c:
        prefs = preferences(c)
    theme = prefs.get("theme")
    if theme not in ("dark", "sage", "system"):
        theme = "light"
    lang = "zh-CN" if prefs["language"] == "zh" else "en"
    # Serialize only derived keys and hex colours. Never embed names or model output in script.
    css = ""
    if prefs.get("active_theme"):
        for raw in prefs.get("custom_themes", []):
            item = themes.recipe(raw)
            if item and themes.theme_id(item) == prefs["active_theme"]:
                design = themes.compile_theme(item)
                defaults = {k: v["mode"] for k, v in item.get("modules", {}).items() if "mode" in v}
                override = prefs.get("theme_mode")
                css = ("{const variants=" + json.dumps(design["mode_colors"]) +
                       ",defaults=" + json.dumps(defaults) +
                       ";let key=location.hash.slice(1).split(/[/?]/)[0];"
                       "if(key==='exploration')key='learning';"
                       "const mode=" + (json.dumps(override) if override in ("light", "dark", "sage", "system")
                                         else "(Object.hasOwn(defaults,key)?defaults[key]:" + json.dumps(item["mode"]) + ")") +
                       ";const colors=variants[mode==='system'?(matchMedia('(prefers-color-scheme: dark)').matches?"
                       "'dark':'light'):mode];document.documentElement.dataset.theme=mode;"
                       "for(const [k,v] of Object.entries(Object.hasOwn(colors,key)?colors[key]:colors.default))"
                       "document.documentElement.style.setProperty('--'+k,v);}")
                break
    size = prefs.get("icon_size", 100)
    if type(size) is int and size in themes.ICON_SIZES and size != 100:
        css += f"document.documentElement.style.setProperty('--ui-icon-scale','{size / 100}');"
    return Response(
        f'document.documentElement.dataset.theme="{theme}";document.documentElement.lang="{lang}";' + css,
        media_type="application/javascript",
        headers={"Cache-Control": "no-store"},
    )


@api.get("/theme-fonts")
def theme_fonts():
    from .desktop import font_families

    return font_families()


@api.get("/theme-art/{key}")
def theme_art(key: str, cutout: bool = False, upscale: bool = False,
              width: int = 0, height: int = 0, request: Request = None):
    box = theme_effects.preview_box(width, height)
    # Acquire before reading the blob so a burst of thumbnails doesn't keep
    # dozens of originals in RAM. Always re-check the source's permissions.
    with theme_effects.preview_slot if any(box) else contextlib.nullcontext():
        (raw, media, effects), saved = _render_theme_art(key, cutout, upscale, box)
    headers = {
        "X-Atlas-Effects": effects,
        "Cache-Control": "private, no-cache", "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
    }
    if request and any(box):
        # Stored artwork is addressed by its content and rendering options.
        # Do not cache a transient fallback if an effect was unavailable.
        if saved and effects == f"{int(cutout)}{int(upscale)}":
            headers["Cache-Control"] = "private, max-age=3600, immutable"
        headers["ETag"] = '"' + sha(raw) + '"'
        if request.headers.get("if-none-match") == headers["ETag"]:
            return Response(status_code=304, headers=headers)
    return Response(raw, media_type=media, headers=headers)


def _render_theme_art(key, cutout, upscale, box):
    saved = False
    with db() as c:
        if any(box):
            # Only saved, content-addressed images can skip reading the blob.
            # Project and chat files may have changed or lost access.
            digest = themes.image_reference(c, key)["sha256"]
            saved = themes.has_images(c) and c.execute(
                "SELECT 1 FROM theme_images WHERE digest=?", (digest,)
            ).fetchone() is not None
            if saved and not (cutout or upscale):
                cached = theme_effects.cached_preview(digest, box)
                if cached:
                    return (cached, "image/png", "00"), saved
        raw, media = themes.artwork(c, key)
    large = theme_packs.high_resolution(sha(raw)) if upscale else None
    if large:
        raw, media, effects = theme_effects.render(large, "image/png", cutout, False)
        effects = effects[0] + "1"
        rendered = raw, media, effects
    else:
        rendered = theme_effects.render(raw, media, cutout, upscale)
    return theme_effects.preview(rendered, box), saved


@api.get("/bootstrap")
def bootstrap():
    with db() as c:
        counts = {
            r[0]: r[1]
            for r in c.execute(
                "SELECT kind,count(*) FROM objects WHERE deleted=0 GROUP BY kind"
            )
        }
        return {
            "token": csrf,
            "counts": counts,
            "preferences": themes.public(preferences(c)),
            "workspaces": setting(c, "workspaces", {}),
            "templates": documents.TEMPLATES,
            "sample": data_dir().name == "demo",
            "data": str(data_dir().relative_to(ROOT)),
            "version": "1.6.156",
            "library_id": c.execute("SELECT id FROM catalog_info").fetchone()[0],
        }


@api.get("/objects")
def objects(kind: str | None = None, scope: str | None = None, limit: int = 300):
    with db() as c:
        return [author_names.present(o) for o in list_objects(c, kind, min(max(1, limit), 1000), scope)]


@api.get("/objects/{ident}")
def object_detail(ident: str):
    with db() as c:
        return {**author_names.present(get(c, ident)), "edges": edges(c, ident)}


@api.patch("/objects/{ident}")
def change_object(ident: str, p: dict):
    with db(True) as c:
        return actions.edit_object(c, ident, p)


@api.delete("/objects/{ident}")
def delete_object(ident: str, rev: int):
    with db(True) as c:
        return {"change_id": soft_delete(c, get(c, ident), rev)}



@api.post("/objects")
def add_object(p: dict):
    with db(True) as c:
        return actions.record_object(c, p["kind"], p)


@api.get("/works")
def works(queue_scope: str | None = None, choices: bool = False):
    if queue_scope is None and not choices:
        return objects("work")
    with db() as c:
        if choices:
            return [
                dict(r)
                for r in c.execute(
                    "SELECT id,title,rev FROM objects WHERE kind='work' AND deleted=0 ORDER BY title,id"
                )
            ]
        return [
            author_names.present(decoded(r, "data"))
            for r in c.execute(
                """SELECT o.* FROM objects o, json_each(o.data,'$.organization') org
               WHERE o.kind='work' AND o.deleted=0 AND org.key=?
               ORDER BY json_extract(org.value,'$.position'),o.title,o.id""",
                (queue_scope,),
            )
        ]


@api.get("/works/{ident}")
def work(ident: str):
    with db() as c:
        return library.work_detail(c, ident)


@api.post("/works/merge")
def merge(p: dict):
    with db(True) as c:
        return actions.merge(
            c, p["source"], p["target"], p["revisions"], p.get("preview", True)
        )


@api.post("/imports")
def imports(p: dict):
    with db(True) as c:
        idem = p.get("idempotency_key")
        digest = sha(dump(p).encode())
        if idem:
            old = c.execute(
                "SELECT * FROM receipts WHERE key=?", ("import:" + idem,)
            ).fetchone()
            if old:
                require(old["input_hash"] == digest, "导入标识已用于其他输入", 409)
                return json.loads(old["result"])
        defaults = ai_permissions.defaults(c)
        options = {k: p.get(k, defaults[k]) for k in ("ai_scope", "analysis_policy", "fetch_original")}
        for k in ("ai_scope", "analysis_policy"):
            require(options[k] in ai_permissions.CHOICES[k], "AI 权限设置无效")
        require(isinstance(options["fetch_original"], bool), "自动下载选项无效")
        if "base64" in p:
            rows = library.import_file(
                c,
                p["name"],
                base64.b64decode(p["base64"], validate=True),
                p.get("record"),
                p.get("work_id"),
                **options,
            )
        elif "record" in p:
            rows = [library.import_record(c, p["record"], **options)]
        else:
            rows = [
                library.import_record(c, r, p["format"], raw, **options)
                for r, raw in library.records_from(p["format"], p["text"])
            ]
        enrichment = library.import_lookup(c, rows, p.get("lookup", defaults["lookup"]) is True)
        if p.get("intent"):
            from . import appraisal

            for r in rows:
                appraisal.schedule(c, r["work"]["id"], r["version_id"], p["intent"])
        res = {"count": len(rows), "items": rows, "jobs": enrichment}
        if p.get("folder"):
            from . import directories

            directories.transfer(c, {"target": p["folder"], "library_id": p.get("library_id"),
                                     "mode": "copy", "works": [row["work"]["id"] for row in rows]})
        if idem:
            c.execute(
                "INSERT INTO receipts VALUES(?,?,?)",
                ("import:" + idem, digest, dump(res)),
            )
        return res


@api.post("/works/organize")
def organize(p: dict):
    with db(True) as c:
        return library.organize(c, p["items"], p.get("scope", ""))


@api.get("/assets/{aid}")
def get_asset(aid: str):
    with db() as c:
        return library.asset(c, aid)


@api.get("/assets/{aid}/file")
def asset_file(aid: str):
    with db() as c:
        a = library.asset(c, aid)
    typ = Path(a["filename"]).suffix.lower()
    # Stream large PDFs with HTTP range support. Verify the complete original
    # before any response, even if the client asks for just one page.
    if typ == ".pdf" and a["size"] >= 2 * 1024**2:
        return FileResponse(
            library.verified_asset_path(a), media_type="application/pdf",
            headers={"Cache-Control": "private, no-store"},
        )
    return Response(
        library.asset_bytes(a),
        media_type={
            ".pdf": "application/pdf",
            ".md": "text/plain",
            ".tex": "text/plain",
            ".txt": "text/plain",
            ".png": "image/png",
            ".jpg": "image/jpeg",
        }.get(typ, "application/octet-stream"),
    )


@api.post("/assets/{aid}/relocate")
def relocate(aid: str, p: dict):
    from .store import atomic

    with db(True) as c:
        a = library.asset(c, aid)
        content = base64.b64decode(p["base64"], validate=True)
        require(sha(content) == a["sha"], "所选文件与原件哈希不同")
        path = data_path(a["rel"])
        atomic(path, content)
        path.chmod(0o400)
        c.execute("UPDATE assets SET state='verified' WHERE id=?", (aid,))
        return {"job_id": jobs.enqueue(c, "parse", {"asset": aid})}


@api.post("/assets/download")
def download(p: dict):
    from . import fulltext

    with db(True) as c:
        return fulltext.request(c, p["work_id"], p.get("version_id"), retry=True, url=p.get("url"))


@api.post("/anchors")
def add_anchor(p: dict):
    with db(True) as c:
        return library.anchor(c, p)


@api.get("/anchors/{ident}/resolve")
def resolve_anchor(ident: str):
    with db() as c:
        a = get(c, ident, "anchor")
        asset = library.asset(c, a["data"]["asset_id"])
        library.asset_bytes(asset)
        return {
            **a,
            "url": "/api/v1/assets/" + asset["id"] + "/file",
            "page": a["data"]["pdf_page_index"] + 1,
        }


@api.get("/anchors/{ident}/candidates")
def anchor_candidates(ident: str):
    with db() as c:
        a = get(c, ident, "anchor")["data"]
        q = a["quote"].strip()
        if not q:
            return []
        return [
            dict(r)
            for r in c.execute(
                "SELECT id,asset,page,body FROM passages WHERE object=? AND asset IS NOT NULL AND asset<>? AND instr(body,?)>0 LIMIT 30",
                (a["work_id"], a["asset_id"], q),
            )
        ]


@api.post("/annotations")
def annotation(p: dict):
    with db(True) as c:
        return library.make_annotation(c, p)


@api.post("/notes")
def note(p: dict):
    with db(True) as c:
        return documents.make_note(
            c,
            p["title"],
            p.get("body", ""),
            p.get("kind", "note"),
            p.get("anchor_ids", []),
            p.get("targets", []),
            p.get("format", "md"),
            p.get("template", ""),
            p.get("data"),
        )


def study_note(c, owner, version):
    parent = get(c, owner)
    if version:
        require(
            c.execute(
                "SELECT 1 FROM versions WHERE id=? AND work=?", (version, owner)
            ).fetchone(),
            "版本无效",
        )
    if parent["kind"] == "understanding":
        return parent
    row = c.execute(
        """SELECT o.id FROM objects o JOIN edges e ON e.source=o.id AND e.target=?
                       WHERE o.kind='understanding' AND o.deleted=0
                       AND coalesce(json_extract(o.data,'$.study_version'),'') IN (?, '')
                       ORDER BY (json_extract(o.data,'$.study_version')=?) DESC, o.created LIMIT 1""",
        (owner, version, version),
    ).fetchone()
    return get(c, row[0]) if row else None


@api.get("/objects/{owner}/study-card")
def existing_study_card(owner: str, version: str = ""):
    with db() as c:
        return {"card": study_note(c, owner, version)}


@api.post("/objects/{owner}/study-card")
def create_study_card(owner: str, p: dict):
    with db(True) as c:
        version = p.get("version", "")
        existing = study_note(c, owner, version)
        if existing and (
            not p.get("separate_version")
            or not version
            or existing["data"].get("study_version") == version
        ):
            return {"card": existing}
        require(
            get(c, owner)["kind"] in ("work", "course", "unit", "concept", "outcome"),
            "不适用",
        )
        return {
            "card": documents.make_note(
                c,
                p["title"],
                p.get("body", ""),
                "understanding",
                targets=[owner],
                extra={"study_version": version},
            )
        }


@api.post("/manuscripts")
def manuscript(p: dict):
    with db(True) as c:
        return documents.make_manuscript(
            c,
            p["title"],
            p.get("entry", "main.tex"),
            p.get("files"),
            p.get("engine", "pdflatex"),
        )


@api.get("/documents/{owner}/files")
def files(owner: str):
    with db(True) as c:
        return documents.scan(c, owner)


@api.get("/documents/{owner}/file")
def file(owner: str, name: str, rev: int | None = None):
    with db(True) as c:
        documents.scan(c, owner)
        return documents.read_file(c, owner, name, rev)


@api.get("/documents/{owner}/revisions")
def revisions(owner: str, name: str):
    with db() as c:
        return [
            dict(r)
            for r in c.execute(
                "SELECT rev,actor,sha,created FROM revisions WHERE owner=? AND name=? ORDER BY rev DESC",
                (owner, name),
            )
        ]


@api.post("/documents/{owner}/changes")
def patch_file(owner: str, p: dict):
    with db(True) as c:
        result = documents.coordinate(c, owner, p["edits"])
    return JSONResponse(
        result, status_code=409 if result["status"] == "conflict" else 200
    )


@api.get("/manuscripts/{owner}/citations")
def citations(owner: str, version: str | None = None):
    with db(True) as c:
        if version:
            row = c.execute(
                "SELECT report FROM citation_scans WHERE owner=? AND digest=?",
                (owner, version),
            ).fetchone()
            require(row, "引用扫描快照不存在", 404)
            return json.loads(row[0])
        return documents.citations(c, owner)


@api.post("/manuscripts/{owner}/citation-check")
def citation_check(owner: str, p: dict):
    with db(True) as c:
        report = documents.citations(c, owner)
        found = next((x for x in report["occurrences"] if x["id"] == p["id"]), None)
        require(found, "稿件引用位置已变化，请重新核对", 409)
        anchors = p.get("anchor_ids", [])
        for a in anchors:
            get(c, a, "anchor")
        require(anchors and p.get("purpose"), "核对论断支持需要来源位置和引用用途")
        c.execute(
            "INSERT OR REPLACE INTO citation_checks VALUES(?,?,?,?,?,?,?)",
            (
                p["id"],
                owner,
                p["purpose"],
                dump(anchors),
                "user",
                "support_checked",
                now(),
            ),
        )
        return documents.citations(c, owner)


@api.post("/manuscripts/{owner}/citations")
def insert(owner: str, p: dict):
    with db(True) as c:
        return actions.insert_citation(c, owner, p)


@api.post("/builds")
def build(p: dict):
    with db(True) as c:
        return documents.request_build(c, p["owner"])


@api.get("/builds")
def builds(owner: str):
    with db() as c:
        return [
            decoded(r, "manifest", "args", "dependencies")
            for r in c.execute(
                "SELECT * FROM builds WHERE owner=? ORDER BY seq DESC LIMIT 30",
                (owner,),
            )
        ]


@api.get("/builds/{ident}/pdf")
def pdf(ident: str):
    from .project_outputs import build_pdf

    with db() as c:
        path, name = build_pdf(c, ident)
    return FileResponse(
        path, media_type="application/pdf", filename=name, content_disposition_type="inline",
    )


@api.get("/file-preview")
def file_preview(kind: str, id: str, path: str = "", folder_key: str = "", source: str = "", media: bool = False):
    from .file_preview import render

    return render(dict(kind=kind, id=id, path=path, folder_key=folder_key, source=source), media)


@api.post("/file-preview")
def show_quick_look(kind: str, id: str, path: str = "", folder_key: str = "", source: str = ""):
    from .file_preview import quick_look

    return quick_look(dict(kind=kind, id=id, path=path, folder_key=folder_key, source=source))


@api.post("/share-file/attachments")
def share_attachments(p: dict):
    from . import file_sharing

    return file_sharing.attachment_choices(p.get("works"))


@api.post("/share-file")
def share_file(p: dict, download: bool = False):
    from . import file_sharing

    if download:
        require("items" not in p, "请选择文件")
        path, name = file_sharing.saved_file(p)
        return FileResponse(path, filename=name, media_type="application/octet-stream",
                            headers={"Cache-Control": "private, no-store"})
    return file_sharing.show(file_sharing.saved_files(p.get("items", [p])))


@api.get("/change-sets")
def changes(scope: str | None = None):
    with db() as c:
        return [
            decoded(r, "before", "after")
            for r in c.execute(
                "SELECT * FROM changes WHERE (? IS NULL OR scope=?) ORDER BY created DESC LIMIT 100",
                (scope, scope),
            )
        ]


@api.post("/change-sets/{ident}/undo")
def undo(ident: str):
    with db(True) as c:
        return actions.undo(c, ident)


@api.get("/graph")
def network(id: str, depth: int = 1):
    with db() as c:
        result = graph(c, id, depth)
        result["nodes"] = [author_names.present(n) for n in result["nodes"]]
        return result


@api.post("/relations")
def relation(p: dict):
    with db(True) as c:
        return {
            "id": link(
                c,
                p["source"],
                p["target"],
                p["kind"],
                p.get("scope", ""),
                **p.get("data", {}),
            )
        }


@api.delete("/relations/{ident}")
def unlink(ident: str):
    with db(True) as c:
        return {"removed": c.execute("DELETE FROM edges WHERE id=?", (ident,)).rowcount}


@api.get("/search")
def find(
    q: str = "",
    scope: str | None = None,
    kind: str | None = None,
    mode: str = "keyword",
):
    with db() as c:
        allowed = [n["id"] for n in graph(c, scope)["nodes"]] if scope else None
        rows = [author_names.present(r) for r in search(c, q, allowed, [kind] if kind else None)]
        if not scope and not kind and q.strip():
            from .exploration import search_notes
            from itertools import islice
            rows += [{**n, "object": n["id"],"category":"markdown","body":n["excerpt"]}
                     for n in islice(search_notes(c,q),50)]
        if mode == "hybrid":
            model = setting(c, "preferences", {}).get("embedding_model")
            require(model, "尚未配置 embedding 模型")
            rows += maintenance.semantic(c, q, model, allowed)
        return list({x["id"]: x for x in rows}.values())


@api.post("/discovery")
def discovery(p: dict):
    with db(True) as c:
        providers = p.get("providers", ["inspire", "crossref"])
        require(all(x in connectors.PROVIDERS for x in providers), "来源无效")
        local = search(c, p["query"], kinds=["work"])
        ids = list(dict.fromkeys(x["object"] for x in local))
        return {
            "local": [library.work_detail(c, w) for w in ids],
            "jobs": [
                jobs.enqueue(
                    c,
                    "discover",
                    {"query": p["query"], "provider": s, "limit": p.get("limit", 12)},
                    scope=p.get("scope"),
                )
                for s in providers
            ],
        }


@api.post("/discovery/results")
def candidates(p: dict):
    with db() as c:
        rows = []
        coverage = []
        for ident in p["jobs"]:
            j = jobs.job(c, ident)
            require(j["kind"] == "discover", "任务类型无效")
            batch = j["result"] or []
            coverage.append(
                {
                    "provider": j["payload"]["provider"],
                    "status": j["status"],
                    "count": len(batch),
                    "error": j["error"],
                }
            )
            rows.extend(
                {**cand, "job_id": ident, "index": i} for i, cand in enumerate(batch)
            )
        return {
            "items": connectors.decorate(c, rows, p.get("scope", "")),
            "coverage": coverage,
        }


@api.post("/discovery/import")
def accept(p: dict):
    with db(True) as c:
        return actions.accept_candidates(c, p["job_id"], p["indexes"], p.get("scope"))


@api.get("/connectors")
def providers():
    return [
        {
            "id": x,
            "configured": not connectors.SECRETS.get(x)
            or bool(os.getenv(connectors.SECRETS[x])),
            "secret_ref": connectors.SECRETS.get(x),
            "mode": "只读检索",
        }
        for x in connectors.PROVIDERS
    ]


@api.get("/connectors/codex")
def cli():
    return assistant.probe()


@api.get("/workspaces")
def workspaces():
    with db() as c:
        return setting(c, "workspaces", {})


@api.get("/workspaces/{workspace}")
def workspace_target(workspace: str):
    """Restore the selected module and its saved targets in one read snapshot."""
    require(workspace in NAMES, "无效工作区")
    with db() as c:
        if not c.in_transaction:
            c.execute("BEGIN")
        state = setting(c, "workspaces", {}).get(workspace) or {}

        def detail(ident):
            if not ident:
                return None
            try:
                obj = get(c, ident)
            except AtlasError as exc:
                if exc.status == 404:
                    return None  # The saved document can have been deleted elsewhere.
                raise
            return {**author_names.present(obj), "edges": edges(c, ident)}

        root = state.get("root")
        current = state.get("object")
        return {
            "state": state,
            "root": detail(root),
            "object": detail(current) if current != root else None,
        }


@api.patch("/workspaces/{workspace}")
def workspace_state(workspace: str, p: dict):
    require(workspace in NAMES, "无效工作区")
    with db(True) as c:
        state = setting(c, "workspaces", {})
        state[workspace] = {**state.get(workspace, {}), **p}
        set_setting(c, "workspaces", state)
        return state[workspace]


@api.get("/conversations")
def conversations(workspace: str, scope: str = ""):
    with db() as c:
        return [
            dict(x)
            for x in c.execute(
                "SELECT * FROM conversations WHERE workspace=? AND scope=? ORDER BY created DESC",
                (workspace, scope),
            )
        ]


@api.post("/conversations")
def converse(p: dict):
    with db(True) as c:
        return {"id": assistant.conversation(c, p["workspace"], p.get("scope", ""))}


@api.post("/agent-runs")
@api.post("/ai/runs")
def submit(p: dict):
    with db(True) as c:
        return assistant.submit(c, p)


@api.get("/agent-runs")
def runs(conversation: str):
    with db() as c:
        return [
            decoded(r, "snapshot", "usage")
            for r in c.execute(
                "SELECT * FROM runs WHERE conversation=? ORDER BY created",
                (conversation,),
            )
        ]


@api.get("/agent-runs/{ident}/events")
def run_events(ident: str, after: int = 0):
    with db() as c:
        return [
            decoded(r, "data")
            for r in c.execute(
                "SELECT * FROM events WHERE run=? AND cursor>? ORDER BY cursor LIMIT 500",
                (ident, after),
            )
        ]


@api.get("/agent-runs/{ident}/stream")
def stream(ident: str, after: int = 0):
    def events():
        cursor = after
        while True:
            with db() as c:
                r = c.execute("SELECT status FROM runs WHERE id=?", (ident,)).fetchone()
                batch = [
                    decoded(x, "data")
                    for x in c.execute(
                        "SELECT * FROM events WHERE run=? AND cursor>? ORDER BY cursor",
                        (ident, cursor),
                    )
                ]
            for e in batch:
                cursor = e["cursor"]
                yield "id: " + str(cursor) + "\ndata: " + dump(e) + "\n\n"
            if not r or r[0] not in ("running", "queued", "waiting"):
                break
            time.sleep(0.4)

    return StreamingResponse(events(), media_type="text/event-stream")


@api.post("/agent-runs/{ident}/cancel")
def cancel_run(ident: str):
    with db(True) as c:
        r = c.execute(
            "SELECT id FROM jobs WHERE idem=?", ("agent:" + ident,)
        ).fetchone()
        require(r, "运行不存在", 404)
        return jobs.cancel(c, r[0])


@api.get("/approvals/pending")
def pending_approvals():
    from .web_access import pending
    with db() as c:
        return JSONResponse(pending(c), headers={"Cache-Control": "no-store"})


@api.put("/approvals/{ident}/website")
def approve_website(ident: str, p: dict):
    from .web_access import respond
    return respond(ident, p)


@api.put("/approvals/{ident}/action")
def approve_action(ident: str, p: dict):
    from .agent_authority import respond
    return respond(ident, p)


@api.put("/site-transfers/{ident}/cancel")
def cancel_transfer(ident: str):
    from .site_transfers import cancel
    return cancel(ident)


@api.get("/site-accounts")
def site_accounts(owner: str):
    from .site_accounts import describe
    return JSONResponse(describe(owner), headers={"Cache-Control": "no-store"})


@api.put("/site-accounts")
def manage_site_account(p: dict):
    from .site_accounts import manage
    return JSONResponse(manage(p), headers={"Cache-Control": "no-store"})


@api.get("/action-grants")
def action_grants(owner: str):
    from .agent_authority import describe
    with db() as c:
        return JSONResponse(describe(c, owner), headers={"Cache-Control": "no-store"})


@api.get("/action-grants/folder")
def current_git_folder(owner: str):
    from .agent_authority import workspace_root
    with db() as c:
        root = workspace_root(c, owner)
        return JSONResponse({"path": str(root) if root.is_dir() else ""}, headers={"Cache-Control": "no-store"})


@api.put("/action-grants")
def save_action_grant(p: dict):
    from .agent_authority import save_rule
    with db(True) as c:
        return save_rule(c, p)


@api.delete("/action-grants/{ident}")
def delete_action_grant(ident: str):
    from .agent_authority import revoke
    with db(True) as c:
        return revoke(c, ident)


@api.post("/approvals/{ident}")
def approval(ident: str, p: dict):
    from . import approval_memory as memory
    require(p["decision"] in ("accept", "decline"), "审批决定无效")
    scope = p.get("scope", "once")
    require(scope in ("once", *memory.SCOPES), "授权范围无效")
    with db(True) as c:
        if p["decision"] == "accept" and scope != "once":
            row = c.execute("""SELECT a.method,a.request,r.snapshot,r.conversation
                FROM approvals a JOIN runs r ON a.run=r.id WHERE a.id=? AND a.decision IS NULL
                AND r.status IN ('running','waiting')""", (ident,)).fetchone()
            require(row, "此授权请求已结束", 409)
            spec = memory.native(row[0], json.loads(row[1]), json.loads(row[2]))
            memory.remember(c, spec, row[3], scope)
        return {
            "updated": c.execute(
                """UPDATE approvals SET decision=? WHERE id=? AND decision IS NULL
                   AND (method NOT IN ('use_local_path','request_file_download','website_access','agent_action') OR ?='decline')""",
                (p["decision"], ident, p["decision"]),
            ).rowcount
        }


@api.get("/jobs")
def task_list(group: str = "all"):
    where = job_activity.group_filter(group)
    with db() as c:
        return [
            decoded(r, "payload")
            for r in c.execute(
                f"""SELECT id,kind,payload,scope,status,stage,attempt,error,progress,created,updated
                    FROM jobs LEFT JOIN job_history h ON h.job=jobs.id
                    WHERE ({where}) AND h.job IS NULL ORDER BY created DESC,jobs.rowid DESC LIMIT 120"""
            )
        ]


@api.get("/jobs/overview")
def task_overview(group: str = "background", bucket: str = "auto", offset: int = 0,
                  limit: int = 12, selected: str | None = None, repeated: str | None = None):
    with db() as c:
        c.execute("BEGIN")  # Counts and both lists describe the same instant without blocking writers.
        return job_activity.overview(c, group, bucket, offset, limit, selected, repeated)


@api.patch("/jobs/retention")
def task_settings(p: dict):
    with db(True) as c:
        return task_retention.configure(c, p.get("group"), p.get("changes"))


@api.post("/jobs/cleanup")
def task_cleanup(p: dict):
    return task_retention.cleanup(p.get("group"), p.get("bucket", "due"), p.get("ids"), p.get("token"))


@api.get("/jobs/{ident}")
def task(ident: str):
    with db() as c:
        return jobs.job(c, ident)


@api.post("/jobs/analysis/recover")
def recover_analyses():
    """Explicitly resume prior recoverable reviews, excluding cancellations and invalid results."""
    with db(True) as c:
        return analysis_queue.recover(c)


@api.post("/jobs/analysis/retry-now")
def retry_analyses_now():
    """Allow a single pending job to check the selected connection before its deadline."""
    with db(True) as c:
        return analysis_queue.retry_now(c)


@api.post("/jobs/{ident}/{action}")
def job_action(ident: str, action: str, p: dict | None = None):
    require(action in ("retry", "cancel"), "操作无效")
    with db(True) as c:
        if action == "retry" and p and "bucket" in p:
            # A selection may outlive its page. Revalidate within this write
            # transaction, then return only the id needed by the bulk action.
            group, bucket = p.get("group"), p.get("bucket")
            require(group in task_retention.GROUPS and bucket in ("attention", "cancelled"), "任务选择无效")
            require(c.execute(f"""SELECT 1 FROM jobs LEFT JOIN job_history h ON h.job=jobs.id
                    WHERE jobs.id=? AND h.job IS NULL AND status=? AND ({task_retention.group_filter(group)})""",
                    (ident, "failed" if bucket == "attention" else "cancelled")).fetchone(),
                    "任务已变化，请刷新后重新选择", 409)
            result = jobs.retry(c, ident)
            return {"id": result.get("job_id") or result.get("id") or ident}
        return (jobs.retry if action == "retry" else jobs.cancel)(c, ident)


@api.post("/indexes")
def index(p: dict):
    with db(True) as c:
        model = setting(c, "preferences", {}).get("embedding_model")
        return {
            "job_id": jobs.enqueue(
                c,
                "embedding" if p.get("semantic") and model else "reindex",
                {"model": model},
            )
        }


@api.get("/exports")
def exports():
    return [
        {"id": p.stem, "filename": p.name, "size": p.stat().st_size}
        for p in sorted(
            data_path("backups").glob("export_*.zip"), key=lambda x: -x.stat().st_mtime
        )
    ]


@api.post("/exports")
def export(p: dict):
    return archives.backup(
        p.get("mode", "full"),
        p.get("scope"),
        p.get("private", False),
        p.get("attachments", True),
        request_key.get(),
    )


@api.get("/exports/{ident}/download")
def archive_file(ident: str):
    import re

    require(re.fullmatch(r"export_[a-f0-9]{20}", ident), "无效归档 ID")
    path = data_path("backups/" + ident + ".zip")
    require(path.is_file(), "归档不存在", 404)
    return FileResponse(path, media_type="application/zip", filename=path.name)


@api.get("/bibliography")
def bibliography(ids: str, format: str = "bib"):
    with db() as c:
        work_ids = ids.split(",") if ids else []
        if format == "csl":
            return [
                {
                    "id": w["data"]["citekey"],
                    "type": "article-journal",
                    "title": w["title"],
                    "author": [{"literal": author_names.display(a)} for a in w["data"]["authors"]],
                    "DOI": w["data"]["ids"].get("doi"),
                    "issued": {"date-parts": [[w["data"]["year"]]]},
                }
                for w in (get(c, i, "work") for i in work_ids)
            ]
        return Response(library.bibtex(c, work_ids), media_type="text/plain")


@api.get("/settings")
def prefs():
    with db() as c:
        return themes.public(preferences(c))


@api.get("/ai-permissions")
def get_ai_permissions():
    with db() as c:
        return ai_permissions.display(c)


@api.patch("/ai-permissions")
def set_ai_permissions(p: dict):
    with db(True) as c:
        return ai_permissions.save(c, p)


@api.get("/ai-permissions/resources")
def permission_resources(q: str = "", kind: str | None = None, offset: int = 0, limit: int = 40):
    order = "title COLLATE NOCASE, id" if kind else "updated DESC, id"
    with db() as c:
        return [dict(row) for row in c.execute(
            f"""SELECT id,kind,title FROM objects WHERE deleted=0 AND (? IS NULL OR kind=?)
               AND (instr(lower(title),lower(?)) OR id=?)
               ORDER BY {order} LIMIT ? OFFSET ?""",
            (kind, kind, q.strip(), q.strip(), min(200, max(1, limit)), max(0, offset)),
        )]


@api.get("/usage/api-budget")
def api_budget_status():
    with db() as c:
        return budget.summary(c)


@api.patch("/settings")
def set_prefs(p: dict):
    allowed = {
        "theme",
        "custom_theme",
        "theme_mode",
        "save_theme",
        "replace_theme",
        "remove_theme",
        "pdf_paper",
        "icon_size",
        "library_name",
        "language",
        "exploration",
        "concurrency",
        "codex_model",
        "ollama_model",
        "api_model",
        "api_budget",
        "embedding_model",
        "onboarded",
        "weights",
        "profile",
        "tag_prefixes",
        "notes_subfolder",
        "manuscripts_subfolder",
    }
    require(set(p) <= allowed, "设置字段无效")
    if "library_name" in p:
        title = p["library_name"]
        require(isinstance(title, str) and 0 < len(title.strip()) <= 200, "标题无效")
        p = {**p, "library_name": title.strip()}
    if "theme" in p:
        require(p["theme"] in ("light", "dark", "sage", "system"), "界面主题无效")
    if "icon_size" in p:
        require(type(p["icon_size"]) is int and p["icon_size"] in themes.ICON_SIZES,
                "界面图标大小无效")
    if "pdf_paper" in p:
        require(p["pdf_paper"] in ("auto", "original", "sepia", "sage", "night"), "PDF 纸色无效")
    if "language" in p:
        require(p["language"] in ("en", "zh"), "语言设置无效")
    if "api_budget" in p:
        budget.validate(p["api_budget"])
    for k in ("notes_subfolder", "manuscripts_subfolder"):
        if k in p:
            documents.active_subfolder(p[k])
    if "concurrency" in p:
        require(
            type(p["concurrency"]) is int and 2 <= p["concurrency"] <= 6, "并发范围 2–6"
        )
    if "exploration" in p:
        require(0 <= p["exploration"] <= 100, "比例无效")
    with db(True) as c:
        previous = preferences(c)
        d = themes.update(c, previous, p)
        set_setting(c, "preferences", d)
        if "api_budget" in p:
            from . import analysis_queue
            analysis_queue.clear_limit(c, "api")
        # Older clients can still set these fields. Keep the connection authoritative.
        for ident in ("codex", "api", "ollama"):
            key = ident + "_model"
            if key in p:
                from . import model_connections
                model_connections.save(c, ident, {"model": p[key] or ""})
        public = themes.public(preferences(c))
    if "language" in p:
        from . import native_host
        native_host.language_changed(p["language"])
    return public


def kind_list(kind):
    def view(scope: str | None = None):
        return objects(kind, scope)

    return view


def kind_create(kind):
    def command(p: dict):
        with db(True) as c:
            if kind == "project":
                from . import research_space
                return research_space.start(c,p)
            return actions.record_object(c, kind, p)

    return command


for group, kind in {
    "projects": "project",
    "courses": "course",
    "notes": "note",
    "manuscripts": "manuscript",
    "anchors": "anchor",
    "annotations": "annotation",
    "suggestions": "suggestion",
    "authors": "person",
}.items():
    api.add_api_route(
        "/" + group, kind_list(kind), methods=["GET"], name="list_" + group
    )
    if group in ("projects", "courses", "suggestions"):
        api.add_api_route(
            "/" + group, kind_create(kind), methods=["POST"], name="create_" + kind
        )


@api.get("/library/stats")
def library_stats():
    with db() as c:
        return {
            "assets": c.execute("SELECT count(*) FROM assets").fetchone()[0],
            "reading": c.execute(
                "SELECT count(*) FROM objects WHERE kind='work' AND deleted=0 AND json_extract(data,'$.reading')='reading'"
            ).fetchone()[0],
        }


@api.get("/recommendations")
def recommendations(scope: str = "", limit: int = 30):
    with db() as c:
        return knowledge.recommend(c, scope, limit)


@api.post("/recommendations/feedback")
def recommend_feedback(p: dict):
    with db(True) as c:
        return knowledge.feedback(c, p)


@api.post("/works/{ident}/scores")
def score(ident: str, p: dict):
    with db(True) as c:
        return knowledge.personal_scores(c, ident, p)


@api.get("/authors/lookup")
def author_lookup(q: str):
    return knowledge.author_search(q)


@api.post("/authors/confirm")
def authorship(p: dict):
    with db(True) as c:
        return knowledge.claim_author(c, p)


@api.get("/authors/{ident}")
def author(ident: str):
    with db() as c:
        return knowledge.author_detail(c, ident)


@api.post("/suggestions/{ident}")
def review(ident: str, p: dict):
    with db(True) as c:
        return knowledge.suggestion(c, ident, p)


@api.get("/collections/{ident}/works")
def collection_works(ident: str):
    with db() as c:
        return knowledge.collection_members(c, ident)


@api.post("/research/{ident}/comparison")
def comparison(ident: str, p: dict):
    with db(True) as c:
        o = get(c, ident, "comparison")
        row = p["row"]
        require(
            isinstance(row.get("title"), str) and row["title"].strip(), "缺少比较材料名"
        )
        if row.get("anchor"):
            get(c, row["anchor"], "anchor")
            link(
                c,
                ident,
                row["anchor"],
                "derived_from",
                evidence_anchor_ids=[row["anchor"]],
            )
        return actions.edit_object(
            c,
            ident,
            {"rev": p["rev"], "data": {"rows": o["data"].get("rows", []) + [row]}},
        )


@api.post("/learning/{ident}/assessment")
def assessment(ident: str, p: dict):
    with db(True) as c:
        o = get(c, ident, "outcome")
        require(
            p["mastery"]
            in ("unknown", "learning", "can_explain", "can_derive", "can_apply"),
            "掌握等级无效",
        )
        evidence = actions.record_object(
            c,
            "learning_evidence",
            {
                "title": o["title"] + " · Learning evidence",
                "data": {"body": p["body"], "source": p["source"]},
                "targets": [ident],
                "relation": "assesses",
            },
        )
        obj = actions.edit_object(
            c, ident, {"rev": p["rev"], "data": {"mastery": p["mastery"]}}
        )
        return {"outcome": obj, "evidence": evidence}


from .literature_api import router as literature_router

from .chat_api import reply_file, router as chat_router

from .research_api import router as research_router

from .writing_api import router as writing_router
from .exploration_api import router as exploration_router
from . import library_storage, remote_ssh, storage_projects, storage_admin, storage_backups
app.include_router(remote_ssh.router)
app.include_router(library_storage.router)
app.include_router(storage_admin.router)
app.include_router(storage_projects.router)
app.include_router(storage_backups.router)
app.include_router(exploration_router)
app.include_router(writing_router)
app.include_router(research_router)
app.include_router(chat_router)
app.include_router(literature_router)
app.include_router(api)
dist = RESOURCES / "web" / "dist"
if dist.exists():
    @app.get("/", include_in_schema=False)
    @app.head("/", include_in_schema=False)
    @app.get("/index.html", include_in_schema=False)
    @app.head("/index.html", include_in_schema=False)
    def workbench():
        # The HTML chooses the hashed application bundle. Embedded browsers must
        # consult this entry again when reopening or reloading the workspace.
        return FileResponse(dist / "index.html", media_type="text/html",
                            headers={"Cache-Control": "no-store"})

    app.mount("/", StaticFiles(directory=dist, html=True), name="web")
