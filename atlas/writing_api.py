"""Manuscript API. Snapshots, documents and the local build queue are shared with Atlas."""

import base64
import json
import mimetypes
from pathlib import Path
from urllib.parse import quote

from fastapi import APIRouter
from fastapi.responses import Response

from . import (
    catalog,
    desktop,
    jobs,
    project_links,
    project_library,
)
from . import (
    writing as w,
)
from . import (
    writing_build as build,
)
from . import (
    writing_exchange as exchange,
)
from . import project_outputs
from . import writing_review as review
from . import writing_sources as sources
from .store import AtlasError, db, dump, get, require, setting, sha, update

router = APIRouter(prefix="/api/v1/writing", tags=["Writing"])


def view(c, mid, s, since=None, result=None):
    builds = build.summaries(c, mid, s)
    roots = project_library.folders(c, mid)
    data = get(c, mid)["data"]
    from .workspace_files import disk_entries
    root = w.docs.manuscript_folder(c, mid)
    entries, folders = disk_entries(root)
    extra = sorted(entries.keys() - set(folders) - s["files"].keys() - set(builds["outputs"]))
    builds["outputs"].extend(extra)
    tree = {"stamps": entries, "folders": folders, "unindexed": extra,
            "loose": setting(c, "writing.loose." + mid, []),
            "trash": [{"id": b["id"], "paths": [r["name"] for r in b["items"]], "time": b["time"]}
                      for b in setting(c, "writing.trash." + mid, [])]}
    access = {"tree": tree, "ai_scope": data.get("ai_scope", "local"), "ai_read_only": data.get("ai_read_only", False),
              "literature_revision": catalog.info(c)["revision"] if roots else None,
              "literature_folders": roots, "unresolved_keys":
              setting(c, project_library.SYNC + mid, {}).get("unresolved", []) if roots else []}
    if since and since == s["head"]:
        return {"head": since, "builds": builds, "unchanged": True, **access}
    texts = {}
    for name, ref in s["files"].items():
        if ref["text"] and ref["size"] <= 4_000_000:
            try:
                texts[name] = w.text(c, mid, name, ref)
            except AtlasError:
                pass
    device = setting(c, "writing.device." + mid + "." + s["active"], {})
    return {
        **s,
        "title": get(c, mid)["title"],
        "folder": str(w.docs.manuscript_folder(c, mid)),
        "external": bool(setting(c, "writing.folder." + mid)),
        **access,
        "builds": builds,
        "texts": texts,
        "read_order": sources.source_order(c, mid, s, texts)[0],
        "device": device,
        "result": result,
    }


@router.get("")
def projects():
    with db() as c:
        return {"items": w.projects(c), "research": sources.projects(c)}


@router.post("/choose-parent")
def choose_parent():
    from .research_api import select_local_folder

    selected = select_local_folder()
    if selected.get("cancelled"):
        return selected
    with db(True) as c:
        return w.choose_parent(c, selected["path"])


@router.put("")
def create(p: dict):
    if p.get("invite"):
        from .writing_sync import join

        return join(p)
    files = None
    report = ""
    folders = []
    if p.get("filename"):
        raw = base64.b64decode(p["data"], validate=True)
        parent = None
        if p.get("folder_token"):
            with db() as c:
                parent = w.selected_parent(c, p)
        files, report = exchange.ingest(p["filename"], raw, folders, parent=parent)
        p["template"] = Path(p["filename"]).name
    with db(True) as c:
        if p.get("copy"):
            s = w.refresh(c, p["copy"])
            files = w.files_at(c, p["copy"], s)
            p.update(research=s["research"], template=s.get("template", ""))
        obj = w.make(c, p, files)
        if not p.get("open"):
            mid = obj["id"]
            meta = setting(c, "writing." + mid)
            for d in folders:
                w.directory(c, mid, d).mkdir(parents=True, exist_ok=True)
            if p.get("copy"):
                ids = {r["id"]: meta["files"][n]["id"] for n, r in s["files"].items()}
                meta["targets"] = [
                    {**t, "resource": ids[t["resource"]]}
                    for t in s["targets"]
                    if t["resource"] in ids
                ]
                meta["active"] = s["active"]
                meta["pinned_target"] = s.get("pinned_target", "")
                meta["sources"] = [
                    {
                        **r,
                        "resource": ids.get(r.get("resource")),
                        "adopted_id": w.uid("source"),
                    }
                    for r in s.get("sources", [])
                ]
                meta["bindings"] = {
                    k: {**i, "resource": ids[i["resource"]]}
                    for k, i in s["bindings"].items()
                    if i["resource"] in ids
                }
                for d in s["folders"]:
                    w.directory(c, mid, d).mkdir(parents=True, exist_ok=True)
            meta["import_report"] = report
            meta["template_version"] = sha(raw) if p.get("filename") else "1"
            w.refresh(c, mid, meta, "user", message="Created")
        return obj


@router.get("/links/{kind}/{owner}")
def links(kind: str, owner: str):
    with db() as c:
        return {"items": project_links.projects(c, kind, owner)}


@router.put("/links/{kind}/{owner}")
def set_link(kind: str, owner: str, p: dict):
    with db(True) as c:
        return {"items": project_links.change(c, kind, owner, p["target"], p["linked"])}


@router.get("/links/{kind}/{owner}/{target}")
def linked_files(kind: str, owner: str, target: str, path: str = "", file: bool = False):
    with db() as c:
        result = project_links.browse(c, kind, owner, target, path, file=file)
        if not file:
            return {"items": result}
        require(result.stat().st_size <= 100 * 1024 * 1024, "File too large to preview", 413)
        return download(result.read_bytes(), result.name, True)


@router.get("/{mid}")
def manuscript(mid: str, since: str = "", known: str | None = None):
    with db(True) as c:
        result = view(c, mid, w.refresh(c, mid, polling=bool(since)), since)
    # File stamps, builds and permissions can change independently of the source head.
    # Compare after releasing the writer, and keep the old response for other clients.
    if known is not None and result.get("unchanged"):
        snapshot = sha(dump(result).encode())
        if known == snapshot:
            return {"head": since, "unchanged": True, "same_snapshot": True}
        result["snapshot"] = snapshot
    return result


@router.put("/{mid}")
def mutate(mid: str, p: dict):
    op = p["op"]
    if op == "tools":
        return build.environments(p.get("bin", ""))
    if op == "reveal":
        with db() as c:
            get(c, mid, "manuscript")
            if not p.get("name"):
                path = w.docs.manuscript_folder(c, mid)
            elif p.get("directory"):
                path = w.directory(c, mid, p["name"])
            elif p.get("output"):
                from .workspace_files import visible_path
                path = visible_path(w.docs.manuscript_folder(c, mid), p["name"])
            else:
                path = w.docs.filepath(c, mid, p["name"])
        if p.get("open_folder"):
            return {"opened": desktop.open_folder(path)}
        return desktop.reveal_file(path)
    if op == "connect":
        from .writing_connect import action

        return action(mid, p)
    if op == "share":
        from .writing_sync import action

        return action(mid, p)
    if op == "figures":
        from . import writing_figures

        prepared = writing_figures.prepare(mid, p)
    with db(True) as c:
        s = w.refresh(c, mid)
        result = None
        if op not in ("save", "build", "stop", "message", "reply") and p.get("head"):
            require(
                s["head"] == p["head"],
                "The manuscript has changed. Review the current version first.",
                409,
            )
        session = setting(c, "writing.session." + mid, {})
        author = session.get("name", "user")
        role = session.get("role", "owner")
        if role in ("reviewer", "viewer"):
            require(
                op not in ("accept", "reject", "track")
                and (
                    role != "viewer"
                    or op not in ("reply", "resolve", "message", "comment", "propose")
                ),
                "This action requires an editor",
                403,
            )
        if p.get("into_bundle"):
            from .workspace_files import writing_tree
            require(role in ("owner", "editor"), "This action requires an editor", 403)
            dest = p["into_bundle"]
            name = w.valid_dir(dest["path"])
            folder, _, leaf = name.rpartition("/")
            require(leaf.startswith("Build files") and not leaf[len("Build files"):].replace(" · TeX", ""),
                    "Invalid build folder")
            if op == "tree":
                require(p.get("target") == name and p["action"] in ("move", "copy"),
                        "Choose a destination folder")
            else:
                require(op in ("mkdir", "save", "upload"), "Choose a file action")
                files = [p] if op == "mkdir" else p["edits" if op == "save" else "items"]
                require(files and all(f["name"].rpartition("/")[0] == name for f in files),
                        "Choose a name in this folder")
            writing_tree(c, mid, s, {"action": "rename", "bundle": folder, "name": name,
                                     "items": dest["items"]}, author)
        if op == "save":
            w.save(
                c,
                mid,
                s,
                p["edits"],
                author,
                p.get("origin", "code"),
                role == "reviewer",
            )
        elif op == "figures":
            require(role in ("owner", "editor"), "This action requires an editor", 403)
            result = writing_figures.insert(c, mid, s, p, prepared, author)
        elif op == "upload":
            result = {"paths": []}
            w.change_files(c, mid, s, p, uploaded=result["paths"])
        elif op in ("mkdir", "rename", "move", "remove"):
            w.change_files(c, mid, s, p)
        elif op == "tree":
            from .workspace_files import writing_tree
            require(role in ("owner", "editor"), "This action requires an editor", 403)
            result = writing_tree(c, mid, s, p, author)
        elif op == "remove_output":
            require(role in ("owner", "editor"), "This action requires an editor", 403)
            project_outputs.remove_pdf(c, mid, p["name"], p.get("expected"))
        elif op == "target":
            build.configure(c, mid, s, p)
        elif op == "sync":
            return build.sync(c, mid, p, s)
        elif op == "build":
            # The editor sends the pane's filename as a hint. Resolve it against
            # the latest saved settings, then return that exact state to the UI.
            result = build.request(
                c, mid, clean=p.get("clean", False),
                entry=None if s.get("pinned_target") else p.get("entry"),
                state=s,
            )
        elif op == "stop":
            row = c.execute(
                "SELECT id FROM jobs WHERE id=? AND kind='build' AND json_extract(payload,'$.id') IN (SELECT id FROM builds WHERE owner=?)",
                (p["job"], mid),
            ).fetchone()
            require(row, "Build job not found", 404)
            jobs.cancel(c, row[0])
        elif op == "state":
            require(p["state"] in ("active", "archived", "trash"), "Invalid state")
            s["state"] = p["state"]
            w.snapshot(c, mid, s, author, p["state"])
        elif op == "title":
            obj = get(c, mid)
            update(c, mid, obj["rev"], title=p["title"])
            w.snapshot(c, mid, s, author, "Rename")
        elif op == "restore":
            w.restore(c, mid, s, w.history(c, mid, p["version"]), p.get("name"))
        elif op == "access":
            require(p["scope"] in ("local", "read", "full"), "Invalid access mode")
            obj = get(c, mid)
            update(c, mid, obj["rev"], data={**obj["data"],
                "ai_scope": "local" if p["scope"] == "local" else "full",
                "ai_read_only": p["scope"] == "read"})
            s.pop("all_research", None)
            w.snapshot(c, mid, s, author, "Access")
        elif op == "bib-refresh":
            result = sources.refresh_entry(c, mid, s, p["work"])
        elif op == "link":
            for pid in p["research"]:
                get(c, pid, "project")
            s["research"] = list(dict.fromkeys(p["research"]))
            w.snapshot(c, mid, s, author, "Research links")
        elif op == "bind":
            result = sources.bind(c, mid, s, p["work"], p.get("filename"))
        elif op == "adopt":
            result = sources.adopt(c, mid, s, p)
        else:
            review.apply(c, mid, s, p, author)
        return view(c, mid, s, result=result)


@router.get("/{mid}/inspect")
def inspect(mid: str, kind: str, q: str = "", other: str = ""):
    with db() as c:
        get(c, mid, "manuscript")
        s = setting(c, "writing." + mid)
        require(s, "Open the manuscript first", 404)
        if kind == "history":
            return review.versions(c, mid)
        if kind == "diff":
            return review.compare(
                c, mid, w.history(c, mid, q), w.history(c, mid, other) if other else s
            )
        if kind == "materials":
            return (
                sources.read_material(c, s, q)[0]
                if q
                else {"items": sources.materials(c, s), "projects": sources.projects(c)}
            )
        if kind == "references":
            return sources.references(c, mid, s, q, other)
        if kind == "coverage":
            return [
                json.loads(r[0])
                for r in c.execute(
                    "SELECT value FROM settings WHERE key GLOB ? ORDER BY rowid DESC LIMIT 10",
                    ("writing.coverage." + mid + ".*",),
                )
            ]
        if kind == "log":
            r = c.execute(
                "SELECT * FROM builds WHERE owner=? AND id=?", (mid, q)
            ).fetchone()
            require(r, "Unknown build", 404)
            return {
                "log": r["log"],
                "diagnostics": build.diagnostic(
                    r["log"] or "", json.loads(r["manifest"])
                ),
            }
        if kind == "share":
            session = setting(c, "writing.session." + mid, {})
            return {
                k: session[k]
                for k in ("url", "role", "name", "room", "generation", "published")
                if k in session
            }
        raise AtlasError("Unknown query")


def download(raw, name, inline=False):
    mime = mimetypes.guess_type(name)[0] or "application/octet-stream"
    disp = (
        "inline"
        if inline
        and mime
        in {"image/png", "image/gif", "image/jpeg", "image/webp", "image/avif", "image/bmp", "image/svg+xml", "application/pdf"}
        else "attachment"
    )
    return Response(
        raw,
        media_type=mime,
        headers={
            "Content-Disposition": disp
            + "; filename*=UTF-8''"
            + quote(Path(name).name),
            "Content-Security-Policy": "sandbox; default-src 'none'",
            "Cache-Control": "no-store",
        },
    )


@router.get("/{mid}/file")
def resource(mid: str, name: str = "", version: str = "", material: str = ""):
    with db() as c:
        get(c, mid, "manuscript")
        s = w.history(c, mid, version) if version else setting(c, "writing." + mid)
        if material:
            item, raw = sources.read_material(c, s, material)
            return download(raw, item["name"], True)
        if not version and s:
            # The live tab may be a poll behind a Finder edit. Historical
            # URLs below still resolve to their exact revision.
            if name in s["files"] or (name in setting(c, project_outputs.key(mid), {})
                                      and Path(name).suffix.lower() in w.docs.BINARY):
                path = w.docs.filepath(c, mid, name)
            else:
                from .workspace_files import visible_path
                path = visible_path(w.docs.manuscript_folder(c, mid), name)
            from .exploration import directory, read_at
            require(path.is_file(), "Unknown file", 404)
            with directory(path.parent) as fd:
                raw = read_at(fd, path.name, path.stat().st_size)
            require(raw is not None, "Unknown file", 404)
            return download(raw, name, True)
        require(s and name in s["files"], "Unknown file", 404)
        return download(w.body(c, mid, name, s["files"][name]["rev"]), name, True)


@router.put("/{mid}/export")
def package(mid: str, p: dict):
    with db() as c:
        get(c, mid, "manuscript")
        s = (
            w.history(c, mid, p["version"])
            if p.get("version")
            else setting(c, "writing." + mid)
        )
        raw, report = exchange.export(c, mid, s, p["kind"], p.get("verify", False))
        return {
            "report": report,
            "data": base64.b64encode(raw).decode(),
            "version": s.get("head", s.get("id")),
        }
