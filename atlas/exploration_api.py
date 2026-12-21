"""Local UI surface. Project selection, trusted moves and delivery are never model tools."""

import base64
import itertools
from pathlib import Path

from fastapi import Response
from fastapi.responses import FileResponse

from . import desktop, research_space
from . import exploration as xp
from . import exploration_exchange as exchange
from . import exploration_sources as sources
from .http_commands import AtlasRouter
from . import exploration_files as files
from .store import data_dir, db, get, require, set_setting, setting, uid, update

router = AtlasRouter(prefix="/api/v1/exploration")


@router.put("/projects")
def projects():
    with db(True) as c:
        return {**xp.shelf(c), "base": str(data_dir() / "notes/exploration")}


@router.post("/choose-folder")
def choose_folder(project: str = ""):
    from .research_api import select_local_folder

    # Don't keep a database transaction open while the user browses.
    if project:
        with db() as c:
            initial = data_dir() / xp.project(c, project)["dir"]
        result = select_local_folder(initial)
    else:
        result = select_local_folder()
    if result.get("cancelled"):
        return result
    with db(True) as c:
        return xp.choose_parent(c, result["path"])


@router.post("/projects")
def create_project(p: dict):
    with db(True) as c:
        if p.get("open"):
            return xp.open_folder(c, p.get("folder_token"))
        return xp.start(c, p["title"], p.get("location", ""), folder_token=p.get("folder_token"))


def directory(names, path):
    """Browse one level without loading the contents of other documents."""
    prefix = path + "/" if path else ""
    entries = {}
    for name in names:
        if name.startswith(prefix):
            leaf, sep, _ = name[len(prefix):].partition("/")
            if leaf and leaf not in (".", ".."):
                entries[leaf] = {"name": leaf, "path": prefix + leaf, "dir": bool(sep)}
    return sorted(entries.values(), key=lambda r: (not r["dir"], r["name"].casefold()))


@router.get("/find")
def find(
    q: str = "", kind: str = "notes", owner: str = "", path: str = "", offset: int = 0,
    browse: bool = False,
):
    with db() as c:
        require(offset >= 0, "Invalid offset")
        if kind == "notes":
            if browse and not owner:
                default = setting(c, xp.PREFIX + "inbox")
                return [{"id": r["id"], "title": xp.project_title(r, r["id"] == default),
                         "inbox": r["id"] == default} for r in c.execute(
                    "SELECT id,title,rev FROM objects WHERE deleted=0 AND kind='course' ORDER BY updated DESC"
                )]
            if browse:
                xp.project(c, owner)
                names = (r["name"] for r in xp.rows(c, "note") if r["project"] == owner)
                return directory(names, path)
            notes = (
                n for n in xp.search_notes(c, q, owner=owner, folder=path)
            )
            return list(itertools.islice(notes, offset, offset + 100))
        if kind == "work":
            return sources.books(c, q, offset=offset, node=path)
        require(kind in ("research", "writing"), "Choose a module")
        if owner:
            if kind == "research":
                return research_space.children(c, owner, path)
            get(c, owner, "manuscript")
            s = setting(c, "writing." + owner, {})
            if browse:
                return directory(s.get("files", {}), path)
            return [
                {"name": key, "path": key, "head": s.get("head"), "text": v.get("text")}
                for key, v in s.get("files", {}).items()
            ]
        return [
            dict(r)
            for r in c.execute(
                "SELECT id,title FROM objects WHERE deleted=0 AND kind=? "
                "ORDER BY updated DESC",
                ("project" if kind == "research" else "manuscript",),
            )
            if q.lower() in r["title"].lower()
        ]


@router.get("/links/{nid}")
def linked_note(nid: str):
    with db() as c:
        n = xp.find(c, "note", nid)
        return xp.read_note(c, n["project"], nid)


@router.put("/{pid}/open")
def open_project(pid: str):
    with db(True) as c:
        xp.start(c, "", existing=pid)
        return files.listing(c, pid)


@router.get("/{pid}")
def current(pid: str):
    with db(True) as c:
        return files.listing(c, pid)


@router.get("/{pid}/notes/{nid}")
def note(pid: str, nid: str, since: str = "", revision: str = ""):
    with db() as c:
        return xp.read_note(c, pid, nid, since=since, revision=revision)


@router.get("/{pid}/history/{nid}")
def history(pid: str, nid: str, revision: str = ""):
    with db() as c:
        return xp.history(c, pid, nid, revision)


@router.get("/{pid}/reverse")
def reverse(pid: str, source: str = "", note: str = "", all_projects: bool = False):
    with db() as c:
        return sources.reverse(c, pid, source, note, all_projects)


@router.post("/{pid}/edit")
def edit(pid: str, p: dict):
    with db(True) as c:
        op = p["op"]
        pr = (
            xp.start(c, "", existing=pid)
            if op == "save" and p.get("capture")
            else xp.project(c, pid)
        )
        if op == "rename":
            title = p.get("title")
            require(isinstance(title, str) and 0 < len(title.strip()) <= 200, "标题无效")
            return update(c, pid, p["rev"], title=title.strip())
        if op == "lock":
            n = xp.owned(c, pid, "note", p["id"])
            require(type(p.get("locked")) is bool, "Invalid lock")
            return xp.put(c, "note", {**n, "locked": p["locked"]})
        if op == "access":
            require(type(p.get("enabled")) is bool, "Invalid permission")
            return xp.put(
                c, "project", {**pr, "access": p["enabled"], "epoch": uid("grant")}
            )
        if op in ("tree", "file", "folder", "open_file", "relocate", "trash", "trash_attachment", "restore", "import_file"):
            return files.edit(c, pr, p)
        if op == "move":
            if p.get("target") and p["target"] != pid:
                xp.start(c, "", existing=p["target"])
            return xp.move(c, pid, p)
        if op == "save":
            key = p.get("capture")
            if key:
                require(
                    isinstance(key, str) and 1 <= len(key) <= 100, "Invalid capture ID"
                )
                token = xp.PREFIX + "capture." + pid + "." + key
                old = setting(c, token)
                if old:
                    existing = xp.read_note(c, pid, old)
                    require(
                        existing["text"] == p.get("text"),
                        "Another version was saved. Your draft is still available.",
                        409,
                    )
                    return existing
            if p.get("origin"):
                p["source"] = sources.original(c, pid, p["origin"])["id"]
            n = xp.save(c, pid, p)
            if key:
                set_setting(c, token, n["id"])
            # Autosave already has the exact submitted bytes. Keep the idempotent
            # reply small instead of storing a second copy of every Markdown revision.
            if p.get("metadata_only") and p.get("id") and not key:
                n.pop("text")
            return n
        if op == "source":
            r = sources.original(c, pid, p)
            if p.get("new"):
                return xp.save(
                    c,
                    pid,
                    {
                        "text": p.get("text", ""),
                        "name": p.get("name"),
                        "source": r["id"],
                        "location": p.get("location", ""),
                    },
                )
            if p.get("id"):
                sources.associate(c, pid, p["id"], {**p, "source": r["id"]})
            return r
        if op == "link":
            return sources.associate(c, pid, p["id"], p)
        if op == "detach_source":
            return sources.detach(c, pid, p["source"])
        if op == "mark":
            return sources.overlay(c, pid, p["source"], p)
        if op == "status":
            n = xp.owned(c, pid, "note", p["id"])
            require(
                p["status"] in ("", "read", "question", "unread"),
                "Choose a reading status",
            )
            return xp.put(c, "note", {**n, "status": p["status"]})
        if op == "prepare":
            return exchange.prepare(c, pid, p)
        require(False, "Unknown action")


@router.put("/{pid}/reveal")
def reveal(pid: str, p: dict):
    with db() as c:
        project = xp.project(c, pid)
        root = data_dir() / project["dir"]
        if p.get("open_folder"):
            return {"opened": desktop.open_folder(root)}
        if p.get("source"):
            source = xp.owned(c, pid, "source", p["source"])
            require(source.get("file"), "No project file", 404)
            root = files.resolve(project, source["file"], attachment=not source.get("local"))
        elif p.get("name"):
            root = files.resolve(project, p["name"])
        elif p.get("id"):
            n = xp.read_note(c, pid, p["id"])
            root = root / n["name"]
        return {"revealed": desktop.reveal_file(root)}


@router.put("/{pid}/import")
def add_file(pid: str, p: dict):
    with db(True) as c:
        xp.start(c, "", existing=pid)
    if p.get("url"):
        name, raw, url = sources.download(p["url"])
    else:
        name, raw, url = p["name"], base64.b64decode(p["data"], validate=True), ""
    with db(True) as c:
        return sources.upload(c, pid, name, raw, url)


@router.get("/{pid}/sources/{sid}/versions")
def versions(pid: str, sid: str):
    with db() as c:
        return sources.alternatives(c, xp.owned(c, pid, "source", sid))


@router.get("/{pid}/sources/{sid}/file")
def data(pid: str, sid: str):
    with db() as c:
        s = xp.owned(c, pid, "source", sid)
        suffix = Path(s.get("filename", "")).suffix.lower()
        mime = (
            "application/pdf"
            if suffix == ".pdf"
            else sources.mimetypes.guess_type("image" + suffix)[0]
            if suffix in sources.IMAGE
            else "application/octet-stream"
        )
        headers = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
        if s.get("local"):
            path = files.resolve(xp.project(c, pid), s["file"])
            # Keep small files on the original byte response. Larger PDFs and
            # downloads support range requests without a whole-file allocation.
            if path.is_file() and path.stat().st_size > 4 * 1024**2:
                files.check_local_source(path, s)
                return FileResponse(path, media_type=mime, headers=headers)
        return Response(sources.raw_data(c, s), media_type=mime, headers=headers)


@router.get("/{pid}/sources/{sid}/section")
def read(pid: str, sid: str, index: int = 0):
    with db() as c:
        return sources.section(c, xp.owned(c, pid, "source", sid), index)


@router.get("/{pid}/sources/{sid}/marks")
def marks(pid: str, sid: str):
    with db() as c:
        xp.owned(c, pid, "source", sid)
        return setting(c, xp.PREFIX + "marks." + sid, [])


@router.get("/{pid}/drafts/{hid}")
def draft(pid: str, hid: str):
    with db() as c:
        h = xp.owned(c, pid, "handoff", hid)
        return {
            **h,
            "text": xp.content(c, pid, h["file"]).decode(),
            "receipts": [r for r in xp.rows(c, "receipt") if r["handoff"] == hid],
        }


@router.post("/{pid}/drafts/{hid}/receive")
def receive(pid: str, hid: str, p: dict):
    with db(True) as c:
        return exchange.deliver(c, pid, hid, p)


@router.get("/{pid}/export")
def export(pid: str, attachments: bool = True):
    with db() as c:
        return Response(
            exchange.export(c, pid, attachments),
            media_type="application/zip",
            headers={"Content-Disposition": 'attachment; filename="Exploration.zip"'},
        )
