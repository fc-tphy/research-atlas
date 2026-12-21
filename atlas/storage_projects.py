"""Local project inventory. Project bindings are the only source of locations."""
import json
import os
from pathlib import Path
import stat
import zipfile

from fastapi import APIRouter
from .store import (AtlasError, require, db, data_dir, data_path, get, sha,
                    setting, set_setting, atomic_writer, uid)

router = APIRouter(prefix="/api/v1/storage")
PREFIX = {"project": "research.project.", "manuscript": "writing.folder.", "course": "explore.project."}
MODULE = {"project": "research", "manuscript": "writing", "course": "learning"}
HIDDEN = "storage.detached."


def location(c, kind, ident, binding):
    if kind == "course":
        return data_dir() / binding["dir"] if binding else None
    if binding:
        return Path(binding["root"])
    if kind == "manuscript":
        from .documents import manuscript_folder
        return manuscript_folder(c, ident)


def is_online(kind, binding, path):
    try:
        if not path.is_dir() or path.resolve() != path:
            return False
        if kind == "course":
            from .exploration import verify_folder
            verify_folder(binding)
        if kind == "manuscript" and binding:
            return path.stat().st_ino == binding["inode"]
        return True
    except (OSError, AtlasError):
        return False


def project_rows(c):
    for row in c.execute("""SELECT id,kind,title,updated,deleted FROM objects
                            WHERE kind IN ('project','manuscript','course')
                            ORDER BY updated DESC"""):
        ident, kind = row["id"], row["kind"]
        if row["deleted"]:
            entry = setting(c, HIDDEN + ident)
            if entry:
                yield {**dict(row), "path": entry["path"], "module": MODULE[kind],
                       "external": True, "detached": True, "online": False}
            continue
        b = setting(c, PREFIX[kind] + ident)
        path = location(c, kind, ident, b)
        if not path:
            continue
        yield {**dict(row), "module": MODULE[kind], "path": str(path),
               "external": not path.is_relative_to(data_dir()),
               "online": is_online(kind, b, path), "detached": False}


@router.get("/projects")
def projects():
    with db() as c:
        return {"items": list(project_rows(c))}


def project_files(root, *, portable=False):
    """Do not follow links, cross mount points or enter the library recursively."""
    device = root.stat().st_dev
    for folder, dirs, files in os.walk(root, onerror=_error):
        current = Path(folder)
        require(current.resolve() == current, "Project folder changed", 409)
        for name in dirs.copy():
            path = current / name
            if (path == data_dir() or path.is_symlink() or path.stat().st_dev != device or
                    portable and (name.startswith(".") or name in ("__pycache__", "node_modules"))):
                dirs.remove(name)
        for name in files:
            path = current / name
            if portable and (name.startswith(".") or "\\" in str(path.relative_to(root))):
                continue
            if stat.S_ISREG(path.lstat().st_mode):
                yield path


def _error(error):
    raise error


@router.post("/measure")
def measure():
    with db() as c:
        items = list(project_rows(c))
    sizes, errors, seen, total = {}, [], set(), 0
    for item in items:
        if not item["online"]:
            continue
        ident = item["id"]
        try:
            size = 0
            for path in project_files(Path(item["path"])):
                info = path.lstat()
                size += info.st_size
                key = (info.st_dev, info.st_ino)
                if item["external"] and key not in seen:
                    seen.add(key)
                    total += info.st_size
            sizes[ident] = size
        except (OSError, AtlasError):
            errors.append(ident)
    return {"sizes": sizes, "external": total, "errors": errors}


def _idle(c, pid):
    from . import research_terminal as terminals, research_kernels as kernels
    with terminals.registry:
        terminal = any(k[:2] == (data_dir(), pid) and s.code is None for k, s in terminals.sessions.items())
    with kernels._lock:
        kernel = any(k[:2] == (data_dir(), pid) for k in kernels._sessions)
    require(not (terminal or kernel
                 or c.execute("SELECT 1 FROM jobs WHERE scope=? AND status IN ('queued','running')", (pid,)).fetchone()
                 or c.execute("SELECT 1 FROM runs WHERE status IN ('queued','running','waiting') AND instr(snapshot,?)", (pid,)).fetchone()),
            "End active sessions or tasks before unlinking this folder", 409)


def detach(c, ident):
    obj = get(c, ident)
    kind = obj["kind"]
    require(kind in PREFIX, "Unknown project")
    key = PREFIX[kind] + ident
    b = setting(c, key)
    path = location(c, kind, ident, b)
    require(path and b and path.is_absolute() and not path.is_relative_to(data_dir()),
            "Only external folders can be unlinked")
    _idle(c, ident)
    identity = None
    if is_online(kind, b, path):
        info = path.stat()
        identity = [info.st_dev, info.st_ino]
    set_setting(c, HIDDEN + ident, {"path": str(path), "binding": b, "identity": identity, "kind": kind})
    c.execute("DELETE FROM settings WHERE key=?", (key,))
    if kind == "project":
        c.execute("DELETE FROM settings WHERE key=?", ("research.location." + sha(str(path).encode()),))
    # Hide from the normal project lists and revoke resolution via get(). Keep
    # the id, links, history and documents for the next explicit open.
    c.execute("UPDATE objects SET deleted=1,rev=rev+1 WHERE id=?", (ident,))
    state = setting(c, "workspaces", {})
    current = state.get(MODULE[kind]) or {}
    if ident in (current.get("root"), current.get("object")):
        state[MODULE[kind]] = {}
        set_setting(c, "workspaces", state)


def _bind(c, ident, entry, path):
    kind, b = entry["kind"], entry["binding"]
    require(path.is_dir() and path.resolve() == path and path not in (Path("/"), Path.home())
            and not path.is_relative_to(data_dir()) and not data_dir().is_relative_to(path),
            "Choose an external project folder", 409)
    for row in project_rows(c):
        if row["id"] == ident or row["detached"] or row["kind"] != kind:
            continue
        other = Path(row["path"])
        require(other != path and (kind != "course" or
                not (path.is_relative_to(other) or other.is_relative_to(path))),
                "This location belongs to another project", 409)
    info = path.stat()
    previous = entry.get("identity")
    if previous:
        require(previous == [info.st_dev, info.st_ino], "Choose the original project folder", 409)
    if kind == "project":
        b.update(root=str(path), folder_key=uid("folder"))
        set_setting(c, "research.location." + sha(str(path).encode()), ident)
    elif kind == "manuscript":
        require(info.st_ino == b["inode"], "Choose the original manuscript folder", 409)
        b.update(root=str(path))
    else:
        b.update(dir=str(path), epoch=uid("grant"))
        require(is_online(kind, b, path), "Choose the original notes folder", 409)
    set_setting(c, PREFIX[kind] + ident, b)
    c.execute("DELETE FROM settings WHERE key=?", (HIDDEN + ident,))
    c.execute("UPDATE objects SET deleted=0,rev=rev+1 WHERE id=? AND kind=?", (ident, kind))
    return get(c, ident, kind)


def reopen(c, kind, path):
    """Reconnect only after a folder was explicitly selected through a native picker."""
    for key, raw in c.execute("SELECT key,value FROM settings WHERE key GLOB 'storage.detached.*'"):
        entry = json.loads(raw)
        if entry["kind"] != kind:
            continue
        info = path.stat()
        if str(path) == entry["path"] or [info.st_dev, info.st_ino] == entry["identity"]:
            return _bind(c, key[len(HIDDEN):], entry, path)


def project_zip(row, root):
    from .desktop import choose_destination
    dest = choose_destination(Path(row["title"]).name + ".zip", "Export project files", extension="zip")
    if not dest:
        return {"cancelled": True}
    require(dest.suffix.lower() == ".zip" and not dest.resolve().is_relative_to(root)
            and not dest.resolve().is_relative_to(data_dir()), "Save outside the project and library")
    count = 0
    with atomic_writer(dest, mode=0o600, create_parents=False) as out:
        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
            for path in project_files(root, portable=True):
                z.write(path, path.relative_to(root).as_posix())
                count += 1
    return {"saved": str(dest), "files": count}


@router.post("/project")
def project_action(p: dict):
    ident, op = str(p.get("id", "")), p.get("op")
    if op == "forget":
        # Only discard the saved reconnect entry. The folder may be offline
        # or shared by another module. Never traverse or delete it here.
        with db(True) as c:
            entry = setting(c, HIDDEN + ident)
            require(entry and entry["kind"] in PREFIX and c.execute(
                "SELECT 1 FROM objects WHERE id=? AND kind=? AND deleted=1",
                (ident, entry["kind"])).fetchone(), "Project has changed", 409)
            c.execute("DELETE FROM settings WHERE key=?", (HIDDEN + ident,))
        return {}
    with db() as c:
        row = next((r for r in project_rows(c) if r["id"] == ident), None)
    require(row, "Unknown project", 404)
    path = Path(row["path"])
    if op == "detach":
        with db(True) as c:
            detach(c, ident)
    elif op == "locate":
        from .research_api import select_local_folder
        require(row["external"], "Only external folders can be relinked")
        pick = select_local_folder()
        if pick.get("cancelled"):
            return pick
        with db(True) as c:
            if not row["detached"]:
                detach(c, ident)
            entry = setting(c, HIDDEN + ident)
            require(entry, "Project has changed", 409)
            _bind(c, ident, entry, Path(pick["path"]))
    elif op in ("show", "export"):
        require(row["online"], "Folder offline", 404)
        if op == "export":
            return project_zip(row, path)
        from .desktop import open_folder
        open_folder(path)
    else:
        raise AtlasError("Invalid project action")
    return {}


def pack_locations(c, snapshot, contents, missing, include_external):
    """A restored project must never silently acquire a path on the old host."""
    snapshot.execute("""DELETE FROM settings WHERE key GLOB 'research.location.*'
                      OR key GLOB 'research.folder.*' OR key GLOB 'chat.consent.*' OR key GLOB 'research.access-grant.*'
                      OR key GLOB 'chat.site-account.*'
                      OR key GLOB 'research.project.*' OR key GLOB 'storage.detached.*'""")
    for row in project_rows(c):
        if row["detached"]:
            continue
        ident = row["id"]
        kind = row["kind"]
        root = Path(row["path"])
        if row["external"] and not include_external:
            continue
        if not row["online"]:
            if row["external"]:
                missing.append(ident)
            continue
        if kind == "project":
            b = setting(c, PREFIX[kind] + ident)
            dest = ("workspace-files/research/" + ident if row["external"]
                    else root.relative_to(data_dir()).as_posix())
            set_setting(snapshot, "storage.research." + ident, {
                "dir": dest, "node": b.get("node", ""), "ai_files": b.get("ai_files"),
            })
        elif kind == "course":
            dest = ("notes/exploration/" + ident if row["external"]
                    else root.relative_to(data_dir()).as_posix())
        else:
            dest = "projects/" + ident if row["external"] else root.relative_to(data_dir()).as_posix()
        if not row["external"] and kind == "project":
            continue
        try:
            for path in project_files(root, portable=True):
                contents.setdefault(dest + "/" + path.relative_to(root).as_posix(), path)
        except OSError:
            missing.append(ident)


def restore_locations(c, stage, target):
    from .store import within
    # Pre-1.6.69 backups could contain absolute paths from a different Mac.
    # A file-only archive has no entry for an empty project. Recreate its
    # managed directory under the restore target, never the old absolute path.
    for key, raw in c.execute("SELECT key,value FROM settings WHERE key GLOB 'research.project.*'").fetchall():
        ident = key[len("research.project."):]
        binding = json.loads(raw)
        root = Path((binding or {}).get("root", ""))
        if root.name != ident and not root.name.endswith("-" + ident[-8:]):
            continue
        for i in range(len(root.parts) - 2):
            if root.parts[i:i+2] != ("workspace-files", "research"):
                continue
            rel = Path(*root.parts[i:]).as_posix()
            if within(stage, rel).is_dir() or (i + 3 == len(root.parts) and not within(stage, rel).exists()):
                set_setting(c, "storage.research." + ident, {"dir": rel, "node": binding.get("node", ""),
                            "ai_files": binding.get("ai_files")})
                break
    c.execute("""DELETE FROM settings WHERE key GLOB 'research.location.*'
                 OR key GLOB 'research.project.*' OR key GLOB 'research.folder.*'
                 OR key GLOB 'chat.consent.*' OR key GLOB 'research.access-grant.*' OR key GLOB 'chat.site-account.*'""")
    for key, raw in c.execute("SELECT key,value FROM settings WHERE key GLOB 'storage.research.*'").fetchall():
        ident = key[len("storage.research."):]
        b = json.loads(raw)
        rel = b.pop("dir")
        require(rel.startswith("workspace-files/research/") and ".." not in Path(rel).parts,
                "Invalid project location")
        within(stage, rel).mkdir(parents=True, exist_ok=True)
        root = str(within(target, rel))
        set_setting(c, "research.project." + ident, {**b, "root": root, "folder_key": uid("folder")})
        set_setting(c, "research.location." + sha(root.encode()), ident)
        c.execute("DELETE FROM settings WHERE key=?", (key,))


@router.post("/add-folder")
def add_folder(p: dict):
    from . import exploration, research_api, research_space, writing
    kind = p.get("kind")
    require(kind in PREFIX, "Choose a module")
    choice = research_api.select_local_folder()
    if choice.get("cancelled"):
        return choice
    folder = Path(choice["path"])
    with db(True) as c:
        if kind == "course":
            obj = exploration.open_folder(c, exploration.choose_parent(c, folder)["folder_token"])
        else:
            token = uid("folder")
            set_setting(c, "research.folder." + token, str(folder))
            options = {"open": True, "folder_token": token, "title": folder.name, "create_directory": False}
            obj = (research_space.start(c, options) if kind == "project" else writing.make(c, options))
            c.execute("DELETE FROM settings WHERE key=?", ("research.folder." + token,))
        return {"id": obj["id"], "kind": kind}
