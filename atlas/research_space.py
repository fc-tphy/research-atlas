"""Research projects share literature identities and keep editable files on disk."""

import base64
import binascii
import io
import os
from itertools import islice
from pathlib import Path

from . import catalog, journal, module_chat, project_library
from . import research_access as access
from .preview_content import ARCHIVE, MEDIA, NATIVE, OFFICE, RASTER
from .store import (
    create,
    data_dir,
    dump,
    get,
    link,
    require,
    set_setting,
    setting,
    sha,
    uid,
    update,
    within,
)

SKIP = {
    ".git",
    ".venv",
    ".DS_Store",
    "node_modules",
    "__pycache__",
    "venv",
    ".atlas-trash",
    ".atlas",
}
EXCLUDED_NAMES = {s.casefold() for s in SKIP}
IMAGES = {".png", ".jpg", ".jpeg", ".webp", ".gif"}
BINARY = IMAGES | RASTER | OFFICE | ARCHIVE | NATIVE | set(MEDIA) | {
    ".pdf",
    ".h5",
    ".hdf5",
    ".npy",
    ".epub",
    ".sqlite",
}
MAX_EDIT = 8 * 1024 * 1024


def binding(c, pid):
    get(c, pid, "project")
    value = setting(c, "research.project." + pid)
    require(value, "请先为此课题选择工作目录", 409)
    return value


def managed():
    return module_chat.folder("research")


def path_for(c, pid, name="", *, write=False, folder_key=None):
    b = binding(c, pid)
    access.check_folder(b, folder_key)
    base = Path(b["root"])
    require(base.is_dir() and base.resolve() == base, "课题文件夹已移动", 404)
    if write:
        require(access.writable(base), "此关联文件夹为只读", 403)
    rel = Path(access.relative(name))
    require(
        all(x.casefold() not in EXCLUDED_NAMES for x in rel.parts),
        "课题文件路径无效",
    )
    require(
        not any(
            (base / Path(*rel.parts[:i])).is_symlink()
            for i in range(1, len(rel.parts) + 1)
        ),
        "文件链接不能超出课题目录",
    )
    if write:
        require(not access.is_run_snapshot(rel.as_posix()), "运行快照为只读", 403)
    return base / rel


def schemes(c):
    return [
        dict(r)
        for r in c.execute("SELECT id,title,kind FROM library_views ORDER BY rowid")
    ]


def move_node(c, pid, view, title):
    require(
        c.execute("SELECT 1 FROM library_views WHERE id=?", (view,)).fetchone(),
        "请选择已有分类标准",
    )
    nid = catalog.key("node", pid)
    previous = c.execute("SELECT view FROM library_nodes WHERE id=?", (nid,)).fetchone()
    if previous:
        if previous["view"] != view:
            c.execute(
                """WITH RECURSIVE branch(id) AS (SELECT ? UNION SELECT n.id FROM library_nodes n JOIN branch b ON n.parent=b.id)
                     UPDATE library_nodes SET view=?,rev=rev+1 WHERE id IN branch""",
                (nid, view),
            )
        c.execute(
            "UPDATE library_nodes SET parent=NULL,data=json_set(json_remove(data,'$.deleted'),'$.title',?) WHERE id=?",
            (title, nid),
        )
    else:
        catalog.seed_node(
            c, nid, view, title, kind="hybrid", fact="relations", owner=pid, intent=pid
        )
    catalog.bump(c)
    return nid


def start(c, p, existing=None):
    options = schemes(c)
    fallback = (
        "work"
        if any(v["id"] == "work" for v in options)
        else next((v["id"] for v in options), "")
    )
    prev = setting(c, "research.last_view", fallback)
    view = p.get("view") or (
        prev if any(v["id"] == prev for v in options) else fallback
    )
    auto_folder = p.get("create_directory", True)
    require(type(auto_folder) is bool and (not auto_folder or any(v["id"] == view for v in options)), "请选择已有分类标准")
    request = p.get("request_id")
    request_key = (
        "research.create." + request
        if isinstance(request, str) and 0 < len(request) <= 80
        else ""
    )
    digest = sha(
        dump(
            [p.get("title"), view, p.get("location"), p.get("folder_token"), existing, auto_folder]
        ).encode()
    )
    receipt = setting(c, request_key) if request_key else None
    if receipt:
        require(receipt["hash"] == digest, "同一幂等标识已用于其他操作", 409)
        return get(c, receipt["id"], "project")
    pid = existing or uid("project")
    old = setting(c, "research.project." + pid)
    if old:
        return get(c, pid, "project")
    chosen = p.get("folder_token")
    folder = access.selected_folder(c, chosen) if chosen else None
    if folder and not existing:
        from .storage_projects import reopen
        if restored := reopen(c, "project", folder):
            return restored
    title = (
        get(c, pid, "project")["title"]
        if existing
        else str(p.get("title", folder.name[:200] if chosen else ""))
    ).strip()
    require(0 < len(title) <= 200, "请填写课题名称")
    if not chosen:
        parent = p.get("location") or ""
        require(
            isinstance(parent, str)
            and not Path(parent).is_absolute()
            and all(not x.startswith(".") for x in Path(parent).parts),
            "请输入课题区中的相对路径",
        )
        base = within(managed(), parent) if parent else managed()
        # A fresh directory per project, including projects with the same display name.
        label = (
            "".join(x if x.isalnum() or x in " -_" else "_" for x in title).strip()[:70]
            or "project"
        )
        folder = base / (label + "-" + pid[-8:])
    location_key = "research.location." + sha(str(folder).encode())
    previous = setting(c, location_key)
    if (
        previous
        and c.execute(
            "SELECT 1 FROM objects WHERE id=? AND kind='project' AND deleted=0",
            (previous,),
        ).fetchone()
    ):
        require(not existing or previous == existing, "此文件夹已关联其他课题", 409)
        return get(c, previous, "project")
    if not existing:
        create(c, "project", title, p.get("data") or {}, ident=pid)
    linked = setting(c, project_library.PREFIX + pid)
    if linked is not None:
        nid = next(iter(linked), "")
    elif auto_folder:
        nid = move_node(c, pid, view, title)
    else:
        nid = ""
        set_setting(c, project_library.PREFIX + pid, [])
    if not chosen:
        require(not folder.exists(), "课题位置已存在", 409)
        journal.record(c, {"file": folder.relative_to(data_dir()).as_posix(), "directory": True})
        folder.mkdir(parents=True)
    set_setting(
        c,
        "research.project." + pid,
        {"root": str(folder), "node": nid},
    )
    set_setting(c, location_key, pid)
    set_setting(c, "research.last_view", view)
    if request_key:
        set_setting(c, request_key, {"hash": digest, "id": pid})
    return get(c, pid, "project")


def change(c, pid, p):
    b = binding(c, pid)
    obj = get(c, pid, "project")
    node = c.execute(
        "SELECT view,json_extract(data,'$.title') AS title FROM library_nodes WHERE id=?",
        (b["node"],),
    ).fetchone()
    require(p.get("rev") == obj["rev"], "对象已有新修订，请刷新比较", 409)
    if p.get("folder_token"):
        folder = access.selected_folder(c, p["folder_token"])
        if str(folder) != b["root"]:
            location = "research.location." + sha(str(folder).encode())
            require(setting(c, location) in (None, pid), "此文件夹已关联其他课题", 409)
            require(
                not c.execute(
                    "SELECT 1 FROM jobs WHERE scope=? AND kind='research_run' AND "
                    "(status IN ('queued','running') OR (status='cancelled' AND stage='stopping' AND expires>unixepoch()))",
                    (pid,),
                ).fetchone(),
                "请等待课题计算结束后切换文件夹",
                409,
            )
            # Prior releases did not tag calculations with their physical folder.
            c.execute(
                "UPDATE jobs SET payload=json_set(payload,'$.folder',?) WHERE kind='research_run' AND scope=? AND json_extract(payload,'$.folder') IS NULL",
                (sha(b["root"].encode()), pid),
            )
            prefix = "research.folder-policy." + pid + "."
            previous_hash = sha(b["root"].encode())
            set_setting(c, prefix + previous_hash, access.policy(b))
            c.execute(
                "DELETE FROM settings WHERE key=?",
                ("research.location." + previous_hash,),
            )
            set_setting(c, location, pid)
            set_setting(
                c,
                "research.project." + pid,
                {
                    "node": b["node"],
                    "root": str(folder),
                    "folder_key": uid("folder"),
                    "ai_files": setting(c, prefix + sha(str(folder).encode())),
                },
            )
    title = str(p.get("title", obj["title"])).strip()
    require(0 < len(title) <= 200, "请填写课题名称")
    target = p.get("view") or (node["view"] if node else catalog.default_view(c))
    folder_title = node["title"] if node and node["title"] != obj["title"] else title
    if node and setting(c, project_library.PREFIX + pid) is None and target:
        if p.get("view") and target != node["view"]:
            move_node(c, pid, target, folder_title)
        elif folder_title != node["title"]:
            c.execute("UPDATE library_nodes SET data=json_set(data,'$.title',?),rev=rev+1 WHERE id=?",
                      (folder_title, b["node"]))
            catalog.bump(c)
    return update(c, pid, obj["rev"], title=title)


def children(c, pid, parent="", *, grants=None):
    from .research_explorer import stamp

    folder = path_for(c, pid, parent)
    require(folder.is_dir(), "文件夹不存在", 404)
    items = []
    for f in folder.iterdir():
        if f.name.casefold() in EXCLUDED_NAMES or f.name.startswith(".atlas-transfer-") or f.is_symlink():
            continue
        path = (Path(parent) / f.name).as_posix()
        try:
            directory = f.is_dir()
            if not directory and not f.is_file():
                continue
            if grants is not None and not access.visible(grants, path, directory):
                continue
            items.append(
                {
                    "name": f.name,
                    "path": path,
                    "dir": directory,
                    "type": f.suffix.lower(),
                    "stamp": stamp(f),
                }
            )
        except FileNotFoundError:
            continue  # Finder or a terminal moved this entry during enumeration.
    return sorted(items, key=lambda row: (not row["dir"], row["name"].casefold()))


def file_stamp(stat):
    return f"{stat.st_dev}:{stat.st_ino}:{stat.st_mtime_ns}:{stat.st_ctime_ns}:{stat.st_size}"


def file(c, pid, name, *, metadata=False, folder_key=None):
    f = path_for(c, pid, name, folder_key=folder_key)
    require(f.is_file(), "文件不存在", 404)
    kind = f.suffix.lower()
    stat = f.stat()
    out = {
        "name": f.name,
        "path": name,
        "location": str(f),
        "type": kind,
        "size": stat.st_size,
        "stamp": file_stamp(stat),
    }
    if not metadata and kind not in BINARY and out["size"] <= MAX_EDIT:
        raw = f.read_bytes()
        try:
            if b"\x00" not in raw:
                out.update(text=raw.decode("utf-8"), revision=sha(raw))
        except UnicodeDecodeError:
            pass
    return out


def save_file(c, pid, p):
    b = binding(c, pid)
    access.check_folder(b, p.get("folder_key"))
    name = access.relative(p.get("path", ""))
    require(bool(name), "请填写文件名")
    f = path_for(c, pid, name, write=True)
    root = Path(b["root"])
    start_dir = root
    if "create_in" in p:
        start_dir = path_for(c, pid, p["create_in"], write=True)
        require(start_dir in f.parents, "课题文件路径无效")
        require(start_dir.is_dir(), "目标文件夹已移动或删除，请重新选择", 409)
        require(access.writable(start_dir), "系统不允许更改此位置", 403)
    directory = p.get("directory") is True
    require(name.casefold() != "runs" or directory, "此位置用于存放课题运行记录", 409)
    require(
        not (f.exists() and (directory or not f.is_file() or not p.get("revision"))),
        "位置已存在",
        409,
    )
    body = p.get("text", "")
    require(
        isinstance(body, str) and len(body.encode()) <= MAX_EDIT and "\x00" not in body,
        "文件过大或不是文本",
    )
    raw = body.encode()
    if "template" in p:
        require(
            not f.exists() and not directory and not p.get("revision") and not body,
            "位置已存在",
            409,
        )
        encoded = p["template"]
        require(
            isinstance(encoded, str) and len(encoded) <= 89_478_488,
            "模板文件最多 64 MiB",
        )
        try:
            raw = base64.b64decode(encoded, validate=True)
        except (ValueError, binascii.Error):
            require(False, "模板文件无效")
    elif f.exists():
        current = file(c, pid, name)
        require("text" in current, "此文件格式不支持文本编辑")
        require(
            current["revision"] == p.get("revision"),
            "文件已更改，请重新打开后比较",
            409,
        )
    else:
        require(not p.get("revision"), "文件已更改，请重新打开后比较", 409)
        if not directory and f.suffix.lower() in BINARY:
            require(not body, "此文件格式不支持文本编辑")
            if f.suffix.lower() == ".pdf":
                from pypdf import PdfWriter

                writer = PdfWriter()
                writer.add_blank_page(width=595, height=842)
                stream = io.BytesIO()
                writer.write(stream)
                raw = stream.getvalue()
        if not directory and f.suffix.lower() == ".ipynb" and not body:
            raw = dump(
                {
                    "nbformat": 4,
                    "nbformat_minor": 5,
                    "metadata": {},
                    "cells": [{"id": uid("cell"), "cell_type": "code", "metadata": {}, "source": [],
                               "outputs": [], "execution_count": None}],
                }
            ).encode()
        elif not directory and f.suffix.lower() == ".cnb" and not body:
            raw = dump({"description": "Cadabra JSON notebook format", "version": 1.0,
                        "cells": [{"cell_origin": "client", "cell_type": "input", "source": ""}]}).encode()
        elif not directory and f.suffix.lower() == ".nb" and not body:
            raw = b'Notebook[{Cell[BoxData[""], "Input"]}]\n'
    def location(path):
        if root.is_relative_to(data_dir()):
            return {"file": path.relative_to(data_dir()).as_posix()}
        return {
            "file": path.relative_to(root).as_posix(),
            "project": pid,
            "folder_key": access.folder_key(b),
        }

    parent = start_dir
    for part in (f if directory else f.parent).relative_to(start_dir).parts:
        parent = parent / part
        if not parent.exists():
            journal.record(c, {**location(parent), "directory": True})
            parent.mkdir()
        require(parent.is_dir(), "文件夹不存在", 409)
    if directory:
        return {"path": name}
    if p.get("revision") and current["revision"] == sha(raw):
        return current
    journal.replace(c, f, raw, location=location(f))
    return file(c, pid, name)


def add(c, pid, work):
    get(c, work, "work")
    binding(c, pid)
    link(c, pid, work, "uses_resource", pid)
    # Explicit "include reference" only. Linking folders never backfills them.
    project_library.file_work(c, pid, work)
    roots = project_library.folders(c, pid)
    return {"work": work, "node": roots[0]["id"] if roots else "", "nodes": [r["id"] for r in roots]}


def paper_rows(c, node):
    n = c.execute(
        "SELECT view FROM library_nodes WHERE id=? AND COALESCE(json_extract(data,'$.deleted'),0)=0",
        (node,),
    ).fetchone()
    return (
        catalog.query(
            c, {"view": n["view"], "node": node, "table": True}, all_rows=True
        )["items"]
        if n
        else []
    )


def paper_directory(c, pid, folder=None):
    binding(c, pid)
    roots = project_library.folders(c, pid)
    if not folder and len(roots) != 1:
        return {
            "folders": [{"id": f["id"], "title": f["title"]} for f in roots],
            "papers": [] if roots else project_library.direct_papers(c, pid),
        }
    folder = folder or roots[0]["id"]
    require(any(folder in catalog.descendants(c, r["id"]) for r in roots), "目录不属于此课题", 404)
    parent = catalog.node(c, folder)
    folders = [
        dict(row)
        for row in c.execute(
            f"""SELECT n.id,json_extract(n.data,'$.title') AS title FROM library_nodes n
        WHERE n.parent=? AND n.view=? AND COALESCE(json_extract(n.data,'$.deleted'),0)=0
        AND (COALESCE(json_extract(n.data,'$.owner'),'')='' OR EXISTS
        (SELECT 1 FROM objects o WHERE o.id=json_extract(n.data,'$.owner') AND o.deleted=0))
        ORDER BY {catalog.FOLDER_ORDER}""",
            (folder, parent["view"]),
        )
    ]
    result = catalog.query(
        c, {"node": folder, "view": parent["view"], "recursive": False}, all_rows=True
    )
    return {
        "folders": folders,
        "papers": [{"id": r["id"], "title": r["title"]} for r in result["items"]],
    }


def owns_paper(c, snapshot, ident):
    b = setting(c, "research.project." + str(snapshot.get("workspace_id")))
    if not b:
        return False
    ident = str(ident).split(":", 1)[0]
    if ident.startswith(("asset_", "version_")):
        row = c.execute(
            "SELECT work FROM versions WHERE id=? UNION SELECT v.work FROM assets a JOIN versions v ON v.id=a.version WHERE a.id=?",
            (ident, ident),
        ).fetchone()
        ident = row[0] if row else None
    return any(r["id"] == ident for r in project_library.project_papers(c, snapshot["workspace_id"]))


def paper(c, pid, work):
    binding(c, pid)
    return project_library.paper(c, pid, work)


def existing_runs(root, rows):
    """Only an on-disk manifest represents an openable research record."""
    folder = root / "runs"
    if not folder.is_dir() or folder.is_symlink() or root.resolve() != root:
        return
    for row in rows:
        ident = row["run"]
        if not ident or "/" in ident or not access.is_run_snapshot("runs/" + ident):
            continue
        record = folder / ident
        manifest = record / "run.json"
        if not record.is_symlink() and not manifest.is_symlink() and manifest.is_file():
            yield row


def state(c, pid, *, ai=False):
    obj = get(c, pid, "project")
    b = setting(c, "research.project." + pid)
    if not b:
        return {"project": obj, "bound": False}
    roots = project_library.folders(c, pid)
    n = roots[0] if roots else None
    root = Path(b["root"])
    accessible = (
        root.is_dir() and root.resolve() == root and os.access(root, os.R_OK | os.X_OK)
    )
    policy = access.policy(b)
    rows = c.execute(
        """SELECT id,status,created,error,json_extract(payload,'$.name') AS name,
                  json_extract(payload,'$.run') AS run FROM jobs
           WHERE kind='research_run' AND scope=? AND (json_extract(payload,'$.folder') IS NULL
           OR json_extract(payload,'$.folder')=?) ORDER BY created DESC, rowid DESC""",
        (pid, sha(b["root"].encode())),
    )
    visible = (dict(r) for r in existing_runs(root, rows) if not ai or (
        access.readable(access.effective(policy, r["name"]))
        and access.readable(access.effective(policy, "runs/" + r["run"] + "/run.json"))
    ))
    return {
        "project": obj,
        "bound": True,
        **b,
        "readonly": not (accessible and access.writable(root)),
        "available": accessible,
        "ai_files": policy,
        "folder_key": access.folder_key(b),
        "legacy_layout": "folder_key" not in b,
        "view": n["view"] if n else catalog.default_view(c),
        "node": n["id"] if n else "",
        "directories": roots,
        "directory_missing": not n and bool(project_library.targets(c, pid)),
        "references": [
            {"id": r["id"], "title": r["title"]} for r in project_library.project_papers(c, pid)
        ],
        "files": children(c, pid, grants=policy if ai else None) if accessible else [],
        "runs": list(islice(visible, 80)) if accessible else [],
    }


def project_resources(c, pid):
    """Classify files by their role without changing their physical path."""
    root = path_for(c, pid)
    result = {"notes": [], "code": [], "conventions": [], "data": []}
    stack = [root]
    while stack:
        folder = stack.pop()
        try:
            items = sorted(folder.iterdir(), key=lambda f: f.name.casefold())
        except (FileNotFoundError, PermissionError):
            continue
        for f in items:
            rel = f.relative_to(root)
            if (f.is_symlink() or f.name.startswith(".") or f.name in SKIP
                    or access.is_run_snapshot(rel.as_posix())):
                continue
            if f.is_dir():
                stack.append(f)
                continue
            if not f.is_file():
                continue
            ext = f.suffix.lower()
            category = (
                "conventions"
                if rel.parts[0] == "conventions"
                else (
                    "notes"
                    if ext in (".md", ".markdown", ".qmd", ".rmd", ".tex", ".txt")
                    else "code"
                    if ext
                    in (
                        ".py",
                        ".sage",
                        ".wf",
                        ".wl",
                        ".wls",
                        ".cdb",
                        ".ipynb",
                        ".nb",
                        ".cnb",
                        ".mac",
                    )
                    else "data"
                )
            )
            result[category].append(
                {"name": f.name, "path": rel.as_posix(), "type": ext}
            )
    for items in result.values():
        items.sort(key=lambda item: item["path"].casefold())
    return result
