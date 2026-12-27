"""Local exploration trees. File names come from disk, note IDs from the library."""

import base64
import binascii
import os
import re
import stat
from functools import lru_cache
from pathlib import Path

from . import exploration as xp, exploration_sources as sources, journal
from .managed_files import trash as trash_folder
from .research_explorer import available_name, exclusive_rename, identity, stamp
from .store import AtlasError, data_dir, now, require, set_setting, setting, sha, uid

TEXT = {".md", ".markdown", ".txt", ".tex", ".ltx", ".bib", ".csv", ".tsv",
        ".py", ".r", ".jl", ".wf", ".wl", ".wls", ".qmd", ".rmd", ".js", ".ts", ".c", ".cpp", ".h", ".sh",
        ".yaml", ".yml", ".json", ".toml", ".rst", ".org", ".log"}
RESERVED = {"atlas-project.id", "handoffs", "sources"}
SKIP = {"node_modules", "__pycache__", "site-packages"}
MAX_ENTRIES = 20000


def user_path(p, value, *, empty=False):
    name = xp.clean(value, empty)
    parts = name.casefold().split("/")
    require(parts[0] != "atlas-project.id" and (p.get("identity") or parts[0] not in RESERVED)
            and not SKIP.intersection(parts), "Choose a project file", 403)
    # Chat uploads share the folder with content-addressed note assets.
    if not p.get("identity"):
        require(not re.fullmatch(r"attachments/[0-9a-f]{64}\.[a-z0-9]+", name.casefold()),
                "Manage this attachment from its note", 403)
    return name


def resolve(p, name, *, slot=False, attachment=False):
    root = data_dir() / p["dir"]
    if slot:
        require(name.startswith("item_") and name.replace("_", "").isalnum(), "Invalid trash item")
        path = trash_folder(root) / name
    elif attachment:
        require(re.fullmatch(r"attachments/[0-9a-f]{64}\.[a-z0-9]+", name),
                "Not a project attachment", 403)
        path = root / name
    else:
        path = root / user_path(p, name)
    require(path.resolve() == path and not path.is_symlink(), "Linked paths are unavailable", 403)
    for parent in path.parents:
        if parent == root:
            break
        require(not xp.has_marker(parent), "Nested project", 403)
    return path


def scan(p, managed):
    root = data_dir() / p["dir"]
    files, folders = {}, {}
    # Ignore operational state, including local history, and never follow links.
    for base, dirs, names in os.walk(root):
        base = Path(base)
        # Share the relative prefix for all siblings. Still validate each
        # individual name and lstat the entry before listing it.
        prefix = "" if base == root else base.relative_to(root).as_posix() + "/"
        visible = []
        for name in dirs + names:
            if name.startswith(".") or name.casefold() in SKIP:
                continue
            path = base / name
            rel = prefix + name
            if rel in managed:
                continue
            try:
                rel = user_path(p, rel)
                info = path.lstat()
                if stat.S_ISDIR(info.st_mode):
                    if xp.has_marker(path):
                        continue
                    folders[rel] = xp.file_stamp(info)
                    visible.append(name)
                elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                    files[rel] = info
            except (OSError, AtlasError):
                continue
            require(len(files) + len(folders) <= MAX_ENTRIES,
                    "Choose a smaller exploration folder (20,000 entries maximum)", 413)
        dirs[:] = visible
    return files, folders


@lru_cache(maxsize=1024)
def _attachment_links(root, name, stamp_token):
    # Cache only references, keyed by the file identity and revision from scan().
    # Use the same no-follow reads as the editor. Never open a link destination.
    path = Path(root) / xp.clean(name)
    with xp.directory(str(path.parent)) as fd:
        raw = xp.read_at(fd, path.name, xp.MAX_TEXT)
    text = (raw or b"").decode("utf-8", "replace")
    ids = set()
    fence = ""
    for line in text.splitlines():
        code = re.match(r"^ {0,3}(\x60{3,}|~{3,})", line)
        if fence:
            if code and code[1].startswith(fence):
                fence = ""
            continue
        if code:
            fence = code[1]
            continue
        if "source_" not in line:
            continue
        line = re.sub(r"\x60[^\x60]*\x60", "", line)
        ids.update(re.findall(r"\]\(#(image|source)/(source_[a-f0-9]{8,20})(?=[)/]|[ \t]*$)", line))
    return tuple(ids)


def _attach_index(view):
    managed = {s["id"] for s in view["sources"] if s.get("file") and not s.get("local")}
    if not view["sources"] and not view.get("citationSources"):
        return
    # Older notes can contain a truncated image ID. Match the preview's
    # unique-prefix rule without changing the Markdown or duplicating files.
    images = [s["id"] for s in view["sources"] if s.get("format") == "image"]
    for note in view["notes"]:
        ids = {r["id"] for r in note.get("refs", [])} & managed
        if Path(note["name"]).suffix.lower() in {".md", ".markdown", ".txt"} and note.get("stamp"):
            try:
                links = _attachment_links(view["path"], note["name"], note["stamp"])
            except (AtlasError, OSError):
                links = ()
            citations = sorted(token for kind, token in links if kind == "source")
            if citations:
                note["citation_ids"] = citations
            for _, token in links:
                if token in managed:
                    ids.add(token)
                elif len(token) < 27:
                    matches = [i for i in images if i.startswith(token)]
                    if len(matches) == 1 and matches[0] in managed:
                        ids.add(matches[0])
        if ids:
            note["attachment_ids"] = sorted(ids)


def trash_batches(c, pid):
    # Older entries and single attachments each have a slot of their own.
    groups = {}
    for entry in setting(c, "explore.trash." + pid, []):
        key = entry.get("batch", entry["slot"])
        group = groups.setdefault(key, {**entry, "paths": []})
        group["paths"].append(entry.get("title") or entry["name"])
    return list(groups.values())


@lru_cache(maxsize=512)
def _editable(folder, name, file_stamp):
    """Only create an editable note when saving it as UTF-8 is lossless."""
    path = Path(folder) / name
    try:
        with xp.directory(str(path.parent)) as fd:
            raw = xp.read_at(fd, path.name, xp.MAX_TEXT)
        if raw is None or b"\0" in raw:
            return False
        raw.decode("utf-8")
        return True
    except (UnicodeDecodeError, OSError, AtlasError):
        return False


def listing(c, pid):
    p = xp.project(c, pid)
    refs = [s for s in xp.rows(c, "source", include_missing=True)
            if s["project"] == pid and not s.get("trash")]
    managed = {s["file"] for s in refs if s.get("file") and not s.get("local")}
    managed.update(h["file"] for h in xp.rows(c, "handoff") if h["project"] == pid)
    files, folders = scan(p, managed)
    notes = [n for n in xp.rows(c, "note", include_missing=True)
             if n["project"] == pid and not n.get("trash")]
    tracked = {n["name"]: n for n in notes if not n.get("missing")}
    # Preserve bookmarks across Finder renames. Inode alone can point to a
    # different file after deletion, so also require size and modification time.
    moved = {n["stamp"]: n for n in notes if n.get("stamp") and
             (n["name"] not in files or n.get("missing"))}
    indexed, other, stamps = set(), [], {}
    for name, info in files.items():
        token = xp.file_stamp(info)
        stamps[name] = token
        n = tracked.get(name) or moved.get(token)
        if (not n and Path(name).suffix.lower() in TEXT and info.st_size <= xp.MAX_TEXT
                and _editable(p["dir"], name, token)):
            n = {"id": uid("explore"), "project": pid, "refs": [], "links": [],
                 "version": "", "revision": "", "created": info.st_mtime, "updated": info.st_mtime}
        if n:
            indexed.add(n["id"])
            if n.get("stamp") != token or n.get("name") != name or n.get("missing"):
                n.pop("missing", None)
                xp.put(c, "note", {**n, "name": name, "stamp": token})
        else:
            other.append({"file": name, "stamp": token, "title": Path(name).name, "local": True,
                          "id": "disk:" + name, "format": sources.fmt(name)})
    for n in notes:
        if n["id"] not in indexed and not n.get("missing"):
            xp.put(c, "note", {**n, "missing": True})

    by_stamp = {s["stamp"]: s["file"] for s in other}
    opened = {}
    for ref in refs:
        if not ref.get("local"):
            continue
        name = by_stamp.get(ref.get("stamp"))
        if name:
            if ref.get("missing") or ref["file"] != name:
                ref.pop("missing", None)
                leaf = Path(name).name
                ref.update(file=name, path=name, title=leaf, filename=leaf, format=sources.fmt(name))
                xp.put(c, "source", ref)
            opened[name] = ref
        elif ref["file"] not in files and not ref.get("missing"):
            xp.put(c, "source", {**ref, "missing": True})

    view = xp.view(c, pid)
    _attach_index(view)
    # Hide the application's physical storage node only when it contains
    # nothing but managed files. A user's own attachments folder stays visible.
    if any(n.startswith("attachments/") for n in managed) and not any(
            n.startswith("attachments/") for n in [*files, *folders]):
        folders.pop("attachments", None)
    return {**view, "folders": sorted(folders), "stamps": {**folders, **stamps},
            "localFiles": [opened.get(s["file"], s) for s in other],
            "trash": trash_batches(c, pid)}


def check_local_source(path, source):
    from .project_outputs import digest

    require(path.is_file() and path.stat().st_nlink == 1 and digest(path) == source["sha"],
            "Source changed. Reopen it.", 409)


def open_file(c, p, payload):
    name = user_path(p, payload["name"])
    path = resolve(p, name)
    require(path.is_file(), "File no longer exists", 404)
    # An old tree entry opens today's file. Only a replacement during
    # the read needs a retry. Existing quotations retain their old version.
    from .project_outputs import digest as file_digest

    require(path.stat().st_nlink == 1, "Use a regular project file", 403)
    current = stamp(path)
    fmt = sources.fmt(name)
    if Path(name).suffix.lower() in TEXT and (
        path.stat().st_size > xp.MAX_TEXT or not _editable(p["dir"], name, current)
    ):
        fmt = "file"
    digest = file_digest(path)
    require(stamp(path) == current, "File changed during read. Reopen it.", 409)
    source = sources.install(c, p["id"], {
        "file": name, "filename": path.name, "title": path.name, "format": fmt,
        "sha": digest, "version": digest, "kind": "file", "local": True, "path": name,
    })
    return xp.put(c, "source", {**source, "format": fmt, "stamp": current})


def recover_move(entry):
    p = entry["explore_move"]
    xp.verify_folder(p)
    src = resolve(p, entry["src"], slot=entry["restore"], attachment=entry.get("attachment"))
    dst = resolve(p, entry["dst"], slot=entry["trash"], attachment=entry.get("attachment"))
    if src.exists() and identity(src) == entry["identity"]:
        return
    require(not src.exists() and dst.exists() and identity(dst) == entry["identity"],
            "The project folder changed", 409)
    exclusive_rename(dst, src)


def relocate(c, p, payload, *, batch=None, individual=False):
    pid, op = p["id"], payload["op"]
    trash_key = "explore.trash." + pid
    history = setting(c, trash_key, [])
    deleting, restoring = op in ("trash", "trash_attachment"), op == "restore"
    attachment = op == "trash_attachment"
    details = {"batch": batch} if batch else {}
    if restoring:
        item = next((r for r in history if r["slot"] == payload["slot"]), None)
        require(item, "Trash entry unavailable", 404)
        if item.get("batch") and not individual:
            for row in history:
                if row.get("batch") == item["batch"]:
                    result = relocate(c, p, {"op": "restore", "slot": row["slot"]}, individual=True)
            return result
        old, new = item["slot"], item["name"]
        history.remove(item)
        attachment = bool(item.get("sources"))
    elif attachment:
        # Only an Atlas-managed project copy may be trashed by source ID.
        # A catalog reference must never resolve to the original library asset.
        ref = xp.owned(c, pid, "source", payload["source"])
        require(ref.get("file") and not ref.get("local") and ref["kind"] in ("file", "web"),
                "Not a project attachment", 403)
        old, new = ref["file"], uid("item")
        ids = [s["id"] for s in xp.rows(c, "source")
               if s["project"] == pid and s.get("file") == old]
        details = {"sources": ids, "title": ref["title"]}
    else:
        old = user_path(p, payload["name"])
        new = uid("item") if deleting else user_path(p, payload["to"])
        if old == "attachments" and any(
                s.get("project") == pid and not s.get("local") and not s.get("trash")
                and (s.get("file") or "").startswith("attachments/")
                for s in xp.rows(c, "source", include_missing=True)):
            raise AtlasError("This folder also holds note attachments. Select the individual files.", 409)
    src = resolve(p, old, slot=restoring, attachment=attachment)
    dst = resolve(p, new, slot=deleting, attachment=attachment)
    require(src.exists() and (src.is_dir() or (src.is_file() and src.stat().st_nlink == 1)),
            "File is missing or linked", 409)
    if restoring:
        require(identity(src) == item["identity"], "Trash item changed", 409)
    elif attachment:
        token = stamp(src)
        sources.raw_data(c, ref)
        require(stamp(src) == token, "Attachment changed", 409)
    else:
        require(stamp(src) == payload["stamp"], "File changed. Refresh the tree.", 409)
    if deleting:
        dst.parent.mkdir(mode=0o700, exist_ok=True)
        history.insert(0, {"slot": new, "name": old, "identity": identity(src), "time": now(), **details})
    require(not dst.is_relative_to(src) and dst.parent.is_dir() and not dst.exists(),
            "Choose an existing destination folder and an unused name", 409)
    if src.is_dir():
        require(not xp.has_marker(src), "Nested project", 403)
    if not restoring and not attachment:
        for group in ("handoff", "source"):
            for row in xp.rows(c, group):
                if row["project"] == pid and row.get("file") and not row.get("local"):
                    require(not Path(row["file"]).is_relative_to(old), "This file is a managed source", 409)
    journal.record(c, {"explore_move": p, "src": old, "dst": new, "trash": deleting,
                       "restore": restoring, "attachment": attachment, "identity": identity(src)})
    try:
        exclusive_rename(src, dst)
    except OSError as exc:
        raise AtlasError("Could not move this file or folder", 409) from exc
    if deleting or restoring:
        set_setting(c, trash_key, history)
    for group, field in (("note", "name"), ("source", "file")):
        for row in list(xp.rows(c, group, include_missing=True)):
            if row["project"] != pid:
                continue
            if attachment:
                if group != "source" or row["id"] not in (item if restoring else details)["sources"]:
                    continue
            elif group == "source" and not row.get("local"):
                continue
            if restoring:
                if row.get("trash") != old:
                    continue
                row.pop("trash")
                row.pop("missing", None)
            else:
                name = row[field]
                if row.get("missing") or not (name == old or name.startswith(old + "/")):
                    continue
                if deleting:
                    row.update(missing=True, trash=new)
                else:
                    row[field] = new + name[len(old):]
                    if group == "source":
                        leaf = Path(row[field]).name
                        row.update(path=row[field], title=leaf, filename=leaf, format=sources.fmt(leaf))
            xp.put(c, group, row)
    return {"name": old if deleting else new, "trash": history}


def tree_action(c, p, payload):
    from . import workspace_files as tree

    pid = p["id"]
    root = data_dir() / p["dir"]
    view = listing(c, pid)
    jobs = tree.plan(root, view["stamps"], payload, lambda n: user_path(p, n))
    result = []
    batch = uid("batch") if payload["action"] == "trash" and len(jobs) > 1 else None
    for src, dst in jobs:
        name = src.relative_to(root).as_posix()
        to = dst.relative_to(root).as_posix() if dst else None
        if payload["action"] == "copy":
            location = {"exploration": pid, "root": str(root), "identity": p.get("identity")}
            tree.duplicate(c, root, location, src, dst, view["stamps"])
        else:
            relocate(c, p, {"op": "relocate" if dst else "trash", "name": name,
                            "to": to, "stamp": view["stamps"][name]}, batch=batch)
        if to:
            result.append(to)
    if payload["action"] == "copy":
        copies = {n["name"]: n for n in listing(c, pid)["notes"]}
        for path, (origin, _) in zip(result, jobs):
            src = origin.relative_to(root).as_posix()
            for old in view["notes"]:
                if tree.contains(src, old["name"]) and old.get("refs"):
                    new = copies.get(path + old["name"][len(src):])
                    if new:
                        new.pop("attachment_ids", None)
                        xp.put(c, "note", {**new, "refs": old["refs"]})
    return {"paths": result, "name": result[0] if result else ""}


def edit(c, p, payload):
    pid, op = p["id"], payload["op"]
    if op == "tree":
        return tree_action(c, p, payload)
    if op in ("relocate", "trash", "trash_attachment", "restore"):
        return relocate(c, p, payload)
    if op == "open_file":
        return open_file(c, p, payload)
    name = user_path(p, payload["name"])
    path = resolve(p, name)
    if op == "import_file" and path.exists():
        name = Path(name).with_name(available_name(path.parent, path.name)).as_posix()
        path = resolve(p, name)
    require(not path.exists(), "A file or folder already exists here", 409)
    if op == "folder":
        with xp.directory(path, True):
            pass
        return {"name": name}
    if op == "file":
        if not path.suffix:
            name += ".md"
        require(Path(name).suffix.lower() in TEXT, "Choose a text file extension", 422)
        return xp.save(c, pid, {"name": name, "text": ""}, exact_name=True)
    if op == "import_file":
        try:
            raw = base64.b64decode(payload["data"], validate=True)
        except (ValueError, binascii.Error) as exc:
            raise AtlasError("Invalid file contents", 422) from exc
        require(len(raw) <= 60 * 1024**2, "File too large", 413)
        xp.write(c, pid, name, raw)
        return {"name": name}
    raise AtlasError("Unknown file action")

