"""User file-tree operations on a verified project root. No shell or AI paths."""
import os
from pathlib import Path

from . import journal
from .research_explorer import contains, copy_name, exclusive_rename, identity, internal, stamp
from .store import AtlasError, now, require, set_setting, setting, uid, within


def checked(root, name):
    require(isinstance(name, str) and name and not Path(name).is_absolute() and
            Path(name).as_posix() == name and ".." not in Path(name).parts, "Invalid file path")
    path = root / name
    require(not path.is_symlink() and within(root, name) == path, "Linked path", 403)
    return path


def _move(c, root, src, dst):
    require(dst.parent.is_dir() and not os.path.lexists(dst) and not dst.is_relative_to(src),
            "Choose an unused destination outside the selection", 409)
    journal.record(c, {"workspace_move": str(root), "root_id": identity(root),
                       "src": src.relative_to(root).as_posix(), "dst": dst.relative_to(root).as_posix(),
                       "identity": identity(src)})
    try:
        exclusive_rename(src, dst)
    except OSError as exc:
        raise AtlasError("File changed. Refresh the tree.", 409) from exc


def recover(entry):
    root = Path(entry["workspace_move"])
    require(root.resolve() == root and identity(root) == entry["root_id"], "Project changed", 409)
    if "copy" in entry:
        dest = checked(root, entry["copy"])
        require(identity(dest) == entry["identity"], "Copy changed", 409)
        dest.unlink()
        return
    src, dst = checked(root, entry["src"]), checked(root, entry["dst"])
    if src.exists() and identity(src) == entry["identity"]:
        return
    require(not src.exists() and dst.exists() and identity(dst) == entry["identity"], "File changed", 409)
    exclusive_rename(dst, src)


def plan(root, entries, request, validate, *, bundle=None):
    """Validate the entire selection before changing any file."""
    op = request["action"]
    require(op in ("rename", "move", "copy", "trash"), "Unknown file action")
    items = request.get("items")
    require(isinstance(items, list) and items and all(isinstance(r, dict) for r in items), "Select files")
    selected = {}
    for item in items:
        name = item["path"]
        require(name in entries and item.get("stamp") == entries[name] == stamp(checked(root, name)),
                "File changed. Refresh the tree.", 409)
        if not any(contains(a, name) for a in selected):
            selected = {a: v for a, v in selected.items() if not contains(name, a)}
            selected[name] = item
    require(op != "rename" or len(selected) == 1 or bundle, "Rename one item at a time")
    target = request.get("target", "")
    if target:
        require(target in entries and checked(root, target).is_dir(), "Unknown destination", 409)
    dest = root / target
    if bundle and op != "trash":
        dest = checked(root, validate(bundle))
        require(not os.path.lexists(dest) and dest.parent.is_dir(), "Folder already exists", 409)
    jobs, reserved = [], set()
    for name in selected:
        src = checked(root, name)
        dst = None
        if op != "trash":
            leaf = copy_name(dest, src, reserved) if op == "copy" else src.name
            reserved.add(leaf.casefold())
            value = request["name"] if op == "rename" and not bundle else (dest / leaf).relative_to(root).as_posix()
            dst = checked(root, validate(value))
            require(not os.path.lexists(dst) and (dst.parent == dest or dst.parent.is_dir())
                    and not dst.is_relative_to(src), "Choose an unused name or a different folder", 409)
        jobs.append((src, dst))
    return jobs


def visible_name(name):
    return (name.casefold() not in {".atlas", ".git", ".atlas-trash", ".atlas-history", ".ds_store"}
            and not name.startswith((".atlas-tex-", ".atlas-cmd-", ".atlas-terminal-")))


def disk_entries(root):
    """Include unindexed files in the explorer without ingesting them into source history."""
    stamps, folders = {}, []
    stack = [root]
    while stack:
        directory = stack.pop()
        try:
            with os.scandir(directory) as children:
                for item in children:
                    if not visible_name(item.name) or item.is_symlink():
                        continue
                    path = Path(item.path)
                    name = str(path.relative_to(root))
                    try:
                        if item.is_dir(follow_symlinks=False):
                            folders.append(name)
                            stack.append(path)
                        elif not item.is_file(follow_symlinks=False):
                            continue
                        stamps[name] = stamp(path)
                    except FileNotFoundError:
                        continue
        except (FileNotFoundError, PermissionError):
            continue
    return stamps, sorted(folders)


def visible_path(root, name):
    path = checked(root, name)
    require(all(visible_name(part) for part in Path(name).parts) and path.is_file(),
            "Unknown file", 404)
    return path


def members(root, src, entries):
    stack = [src]
    while stack:
        path = stack.pop()
        name = path.relative_to(root).as_posix()
        # Finder may add display metadata after a folder is opened. A rename
        # carries it with the folder. A copy only includes user-visible files.
        if path != src and path.name == ".DS_Store" and not path.is_symlink() and path.is_file():
            continue
        require(name in entries and checked(root, name) == path and stamp(path) == entries[name],
                "Folder contains other or changed files. Refresh before continuing.", 409)
        if path.is_dir():
            stack.extend(path.iterdir())
        else:
            require(path.is_file() and path.stat().st_nlink == 1, "Linked files cannot be copied", 403)
        yield path


def mkdir(c, root, location, name):
    journal.record(c, {**location, "file": name, "directory": True})
    checked(root, name).mkdir()


def duplicate(c, root, location, src, dst, entries):
    for path in members(root, src, entries):
        new = dst / path.relative_to(src)
        name = new.relative_to(root).as_posix()
        require(not os.path.lexists(checked(root, name)), "Destination already exists", 409)
        if path.is_dir():
            mkdir(c, root, location, name)
        else:
            # Stream large files directly, avoiding an in-memory project copy.
            with path.open("rb") as source, new.open("xb") as target:
                import shutil
                import stat
                try:
                    os.fchmod(target.fileno(), stat.S_IMODE(path.stat().st_mode) & 0o777)
                    shutil.copyfileobj(source, target, length=1024 * 1024)
                    target.flush()
                    journal.record(c, {"workspace_move": str(root), "root_id": identity(root),
                                       "copy": name, "identity": identity(new)})
                except Exception:
                    new.unlink(missing_ok=True)
                    raise


def writing_tree(c, mid, state, p, author):
    from . import documents, project_outputs as products, writing as w

    root = documents.manuscript_folder(c, mid)
    registry = products.key(mid)
    known = setting(c, registry, {})
    history_key = "writing.trash." + mid
    history = setting(c, history_key, [])
    outputs = products.visible(c, mid)
    loose = set(setting(c, "writing.loose." + mid, []))
    entries, _ = disk_entries(root)
    location = {"root": str(root), "manuscript": mid}
    op = p["action"]
    moved, mapping, changes = {}, {}, []
    if op == "restore":
        batch = next((b for b in history if b["id"] == p["batch"]), None)
        require(batch and batch["root"] == identity(root), "Trash entry unavailable", 404)
        for row in batch["items"]:
            src = internal(root, row["slot"])
            require(src.exists() and not src.is_symlink() and identity(src) == row["id"], "Trash entry changed", 409)
            _move(c, root, src, checked(root, row["name"]))
            changes.append(row["name"])
        known.update(batch["products"])
        loose.update(batch.get("loose", []))
        history.remove(batch)
        set_setting(c, history_key, history)
    else:
        group = None
        if "bundle" in p:
            folder = p["bundle"]
            actual = {n for n in outputs if n.rpartition("/")[0] == folder and n not in loose and not n.endswith(".pdf")}
            require(actual and actual == {r["path"] for r in p["items"]}, "Build changed. Refresh first.", 409)
            group = p["name"] if op == "rename" else str(Path(p.get("target", "")) / "Build files")
            if op == "copy":
                dest = checked(root, w.valid_dir(group))
                group = str(Path(p.get("target", "")) / copy_name(dest.parent, dest, set()))
        jobs = plan(root, entries, p, w.valid_dir, bundle=group)
        if group and op != "trash":
            require(documents.source_directory(Path(group).name), "Choose a project folder")
            mkdir(c, root, location, group)
        batch = {"id": uid("batch"), "root": identity(root), "items": [], "products": {}, "loose": [], "time": now()}
        for src, dst in jobs:
            old = src.relative_to(root).as_posix()
            if dst:
                changes.append(dst.relative_to(root).as_posix())
            for path in members(root, src, entries):
                prev = path.relative_to(root).as_posix()
                new = (dst / path.relative_to(src)).relative_to(root).as_posix() if dst else None
                if path.is_dir():
                    if new:
                        require(documents.source_directory(Path(new).name), "Choose a project folder")
                    continue
                if prev in state["files"]:
                    if new:
                        documents.safe_name(new)
                    if op != "copy":
                        mapping[prev] = new
                        if new:
                            moved[new] = prev
                elif prev in known:
                    if not new:
                        batch["products"][prev] = known[prev]
                        if prev in loose:
                            batch["loose"].append(prev)
                    elif Path(new).suffix.lower() not in documents.TEXT | documents.BINARY:
                        known[new] = known[prev]
                        loose.add(new)
                    if op != "copy":
                        known.pop(prev)
                        loose.discard(prev)
            if op == "copy":
                duplicate(c, root, location, src, dst, entries)
            else:
                if op == "trash":
                    slot = uid("item")
                    batch["items"].append({"slot": slot, "name": old, "id": identity(src)})
                    dst = internal(root, slot)
                _move(c, root, src, dst)
        if group and op != "trash":
            changes = [group]
        if batch["items"]:
            set_setting(c, history_key, [batch, *history])
        if p.get("references") and mapping:
            for name, ref in state["files"].items():
                out = mapping.get(name, name)
                if out and out.lower().endswith(".tex"):
                    path = checked(root, out)
                    data = path.read_bytes()
                    updated = w.adjust_paths(data, mapping)
                    if updated != data:
                        journal.replace(c, path, updated, location={**location, "file": out})
    set_setting(c, registry, known)
    set_setting(c, "writing.loose." + mid, sorted(loose & known.keys()))
    w.refresh(c, mid, state, author, moved=moved, message=op)
    return {"paths": changes}

