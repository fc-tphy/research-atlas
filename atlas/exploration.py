"""Portable Exploration workspaces. A course ID remains the stable project identity."""

import base64
import json
import os
import re
import stat
import unicodedata
from contextlib import contextmanager
from pathlib import Path

from . import author_names, journal
from .documents import is_markdown
from .store import (
    AtlasError,
    create,
    data_dir,
    get,
    list_objects,
    now,
    require,
    set_setting,
    setting,
    sha,
    uid,
)

MAX_TEXT = 4 * 1024**2
PREFIX = "explore."


def rows(c, group, *, include_missing=False):
    for row in c.execute(
        "SELECT value FROM settings WHERE key GLOB ?", (PREFIX + group + ".*",)
    ):
        item = json.loads(row[0])
        if item and (include_missing or not item.get("missing")):
            yield item


def find(c, group, key):
    require(
        isinstance(key, str) and re.fullmatch(r"[a-zA-Z0-9_-]+", key),
        "Invalid reference",
        422,
    )
    item = setting(c, PREFIX + group + "." + key)
    require(item and not item.get("missing"), "Reference not found", 404)
    return item


def put(c, group, item):
    set_setting(c, PREFIX + group + "." + item["id"], item)
    return item


def owned(c, pid, group, key):
    item = find(c, group, key)
    require(item["project"] == pid, "This item belongs to another exploration", 403)
    return item


def clean(value, empty=False):
    require(isinstance(value, str), "Enter a relative name")
    value = unicodedata.normalize("NFC", value.strip())
    if empty and not value:
        return ""
    parts = value.split("/")
    require(
        len(value.encode()) < 850
        and len(parts) <= 24
        and all(
            x
            and x == x.strip()
            and not x.startswith(".")
            and len(x.encode()) <= 210
            and not re.search(r"[:\\\x00-\x1f]", x)
            for x in parts
        ),
        "Choose a path inside this project",
        403,
    )
    return value


def note_name(value):
    value = clean(value)
    require(
        value.split("/")[0].casefold()
        not in ("attachments", "sources", "handoffs", "atlas-project.id"),
        "Choose a notes folder",
    )
    return clean(value if is_markdown(value) else value + ".md")


@contextmanager
def directory(rel, create_dirs=False):
    """Resolve each component at open time. No symlinks, paths or file handles supplied by AI."""
    path = Path(rel)
    root = path.anchor or data_dir()
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for name in path.parts[1 if path.anchor else 0:]:
            require(name not in ("", ".", ".."), "Invalid folder", 403)
            if create_dirs:
                try:
                    os.mkdir(name, 0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            nxt = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = nxt
        yield fd
    except OSError as e:
        raise AtlasError("Check the project location and file permissions", 409) from e
    finally:
        os.close(fd)


def read_at(fd, name, limit=64 * 1024**2):
    try:
        handle = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    except FileNotFoundError:
        return None
    with os.fdopen(handle, "rb") as f:
        info = os.fstat(handle)
        require(
            stat.S_ISREG(info.st_mode) and info.st_nlink == 1,
            "Use a regular project file",
            403,
        )
        require(info.st_size <= limit, "File is too large", 413)
        # read(limit + 1) reserved 64 MiB even for a small Markdown note.
        # Size the read from the opened descriptor and reject a concurrent edit.
        raw = f.read(info.st_size + 1)
        end = os.fstat(handle)
        require(
            len(raw) == info.st_size == end.st_size
            and (info.st_mtime_ns, info.st_ctime_ns) == (end.st_mtime_ns, end.st_ctime_ns),
            "External edit detected",
            409,
        )
        return raw


def has_marker(folder):
    return (os.path.lexists(folder / "atlas-project.id") or
            not (folder / ".atlas").is_symlink() and os.path.lexists(folder / ".atlas/project.id"))


def verify_folder(p):
    with directory(p["dir"]) as fd:
        info = os.fstat(fd)
        if p.get("identity"):
            valid = [info.st_dev, info.st_ino] == p["identity"]
        else:
            marker = read_at(fd, "atlas-project.id", 200)
            if marker is None:
                with directory(Path(p["dir"]) / ".atlas") as meta:
                    marker = read_at(meta, "project.id", 200)
            valid = marker == p["id"].encode()
        require(valid, "Project folder has changed", 409)


def project(c, pid, *, ai=False):
    obj = get(c, pid, "course")
    p = find(c, "project", pid)
    if ai:
        require(
            p["access"] and obj["data"].get("ai_scope", "full") == "full",
            "Exploration access has changed",
            403,
        )
    verify_folder(p)
    return p


def content(c, pid, name):
    p = project(c, pid)
    path = Path(p["dir"]) / clean(name)
    with directory(str(path.parent)) as fd:
        data = read_at(fd, path.name)
        require(data is not None, "Source moved or unavailable", 410)
        return data


def file_stamp(info):
    return f"{info.st_dev}:{info.st_ino}:{info.st_mtime_ns}:{info.st_size}"


def write(c, pid, name, raw, expected=None):
    p = project(c, pid)
    path = Path(p["dir"]) / clean(name)
    with directory(str(path.parent), True) as fd:
        before = read_at(fd, path.name)
        require(
            (sha(before) if before is not None else None) == expected,
            "The file changed. Compare versions before saving.",
            409,
        )
        if before is not None and raw == before:
            return file_stamp(os.stat(path.name, dir_fd=fd, follow_symlinks=False))
        mode = (os.stat(path.name, dir_fd=fd, follow_symlinks=False).st_mode & 0o777
                if before is not None else 0o600)
        entry = {"file": str(path)}
        if path.is_absolute():
            entry = {"exploration": pid, "root": p["dir"], "file": clean(name),
                     "identity": p.get("identity")}
        journal.record(c, {**entry, "mode": mode, "after": sha(raw) if raw is not None else None}, before)
        if raw is None:
            os.unlink(path.name, dir_fd=fd)
            return
        tmp = "." + uid("draft")
        with os.fdopen(
            os.open(
                tmp,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                0o600,
                dir_fd=fd,
            ),
            "wb",
        ) as f:
            f.write(raw)
            f.flush()
            os.fchmod(f.fileno(), mode)
            os.fsync(f.fileno())
            written = file_stamp(os.fstat(f.fileno()))
        try:
            require(read_at(fd, path.name) == before, "External edit detected", 409)
            os.replace(tmp, path.name, src_dir_fd=fd, dst_dir_fd=fd)
            return written
        finally:
            try:
                os.unlink(tmp, dir_fd=fd)
            except FileNotFoundError:
                pass


def choose_parent(c, parent):
    """A user-picked parent authorizes one new project, never access to its siblings."""
    parent = Path(parent).resolve(strict=True)
    require(parent.is_dir() and not parent.is_relative_to(data_dir()), "Choose a folder outside Atlas data")
    token = uid("folder")
    info = parent.stat()
    set_setting(c, PREFIX + "parent." + token, [str(parent), info.st_dev, info.st_ino])
    return {"folder_token": token, "path": str(parent)}


def selected_folder(c, token):
    key = PREFIX + "parent." + str(token)
    parent = setting(c, key)
    require(isinstance(parent, list) and len(parent) == 3, "Choose the local folder again", 403)
    with directory(parent[0]) as fd:
        info = os.fstat(fd)
        require([info.st_dev, info.st_ino] == parent[1:], "The selected folder changed", 409)
    set_setting(c, key, None)
    return Path(parent[0]), parent[1:]


def open_folder(c, token):
    """Bind an existing folder without writing a marker or copying its contents."""
    root, identity = selected_folder(c, token)
    from .storage_projects import reopen
    if restored := reopen(c, "course", root):
        return project(c, restored["id"])
    require(root.name and not data_dir().is_relative_to(root), "Choose a project folder", 403)
    previous = None
    for item in rows(c, "project"):
        saved = data_dir() / item["dir"]
        if saved == root:
            return project(c, item["id"])
        if item.get("identity") == identity:
            previous = item
            continue
        require(not root.is_relative_to(saved) and not saved.is_relative_to(root),
                "Projects cannot be nested", 403)
    if previous:
        # Rebind only the directory the user picked. The former path may
        # have been reused for another folder since it was last opened.
        return put(c, "project", {**previous, "dir": str(root)})
    require(not has_marker(root),
            "This folder belongs to another exploration", 409)
    pid = uid("course")
    create(c, "course", root.name, {"ai_scope": "full", "exploration": True}, pid)
    return put(c, "project", {
        "id": pid, "dir": str(root), "identity": identity, "inbox": False,
        "access": True, "epoch": uid("grant"), "folders": [],
    })


def start(c, title, location="", existing=None, inbox=False, *, folder_token=None):
    pid = existing or uid("course")
    if existing:
        get(c, pid, "course")
        if setting(c, PREFIX + "project." + pid):
            return project(c, pid)
    else:
        create(c, "course", title, {"ai_scope": "full", "exploration": True}, pid)
    sub = clean(location or "", True)
    require(
        not any(re.fullmatch("course_[0-9a-f]+", x, re.I) for x in sub.split("/")),
        "Projects cannot be nested",
        403,
    )
    rel = str(Path("notes/exploration") / sub / pid)
    if folder_token:
        parent, identity = selected_folder(c, folder_token)
        name = clean(title)
        require(not sub and "/" not in name, "Use a single folder name")
        require(not any((parent / name).is_relative_to(data_dir() / i["dir"]) for i in rows(c, "project")),
                "Projects cannot be nested", 403)
        require(not has_marker(parent), "Projects cannot be nested", 403)
        with directory(parent) as fd:
            info = os.fstat(fd)
            require([info.st_dev, info.st_ino] == identity, "The selected folder changed", 409)
            try:
                os.stat("atlas-project.id", dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                pass
            else:
                raise AtlasError("Projects cannot be nested", 403)
            try:
                os.mkdir(name, 0o700, dir_fd=fd)
            except FileExistsError as exc:
                raise AtlasError("A folder or file with this name already exists", 409) from exc
        rel = str(parent / name)
    with directory(rel, not folder_token) as fd:
        require(not os.listdir(fd), "Choose an empty location", 409)
    with directory(Path(rel) / ".atlas", True) as fd:
        with os.fdopen(
            os.open(
                "project.id",
                os.O_WRONLY | os.O_CREAT | os.O_EXCL,
                0o600,
                dir_fd=fd,
            ),
            "wb",
        ) as f:
            f.write(pid.encode())
    return put(
        c,
        "project",
        {
            "id": pid,
            "dir": rel,
            "inbox": inbox,
            "access": True,
            "epoch": uid("grant"),
            "folders": [],
        },
    )


def project_title(obj, inbox):
    # Old libraries stored the initial Quick notes title as "Inbox". Keep that
    # display name without overriding a user's explicit rename (even to Inbox).
    if inbox and obj["rev"] == 1 and obj["title"] == "Inbox":
        return "Quick notes"
    return obj["title"]


def shelf(c):
    default = setting(c, PREFIX + "inbox")
    choices = list_objects(c, "course", limit=10000)
    if not any(r["id"] == default for r in choices):
        default = start(c, "Quick notes", inbox=True)["id"]
        set_setting(c, PREFIX + "inbox", default)
        choices = list_objects(c, "course", limit=10000)
    return {
        "default": default,
        "items": [
            {
                "id": o["id"],
                "title": project_title(o, o["id"] == default),
                "rev": o["rev"],
                "inbox": o["id"] == default,
                "legacy": not o["data"].get("exploration"),
            }
            for o in choices
        ],
    }


def view(c, pid):
    p = project(c, pid)
    sources = [s for s in rows(c, "source") if s["project"] == pid]
    for source in sources:
        if source.get("kind") == "work" and isinstance(source.get("authors"), list):
            source["authors"] = [author_names.display(name) for name in source["authors"]]
    legacy = []
    obj = get(c, pid)
    if not obj["data"].get("exploration"):
        legacy = [
            obj,
            *(o for o in list_objects(c, scope=pid, limit=10000) if o["id"] != pid),
        ]
    return {
        **p,
        "title": project_title(obj, p["inbox"]),
        "rev": obj["rev"],
        "restricted": obj["data"].get("ai_scope", "full") != "full",
        "path": str(data_dir() / p["dir"]),
        "legacy": [{k: x[k] for k in ("id", "title", "kind")} for x in legacy],
        "notes": [x for x in rows(c, "note") if x["project"] == pid],
        "sources": [s for s in sources if not s.get("detached")],
        "citationSources": [s for s in sources if s.get("detached")],
        "handoffs": [x for x in rows(c, "handoff") if x["project"] == pid],
    }


def read_note(c, pid, nid, *, since="", revision=""):
    note = owned(c, pid, "note", nid)
    raw = content(c, pid, note["name"])
    version = sha(raw)
    if since == version and revision == note["revision"]:
        return {"unchanged": True}
    try:
        text = raw.decode()
    except UnicodeDecodeError:
        raise AtlasError("Use UTF-8 for text files", 409)
    return {
        **note,
        "text": text,
        "version": version,
        "external": note["version"] != version,
    }


def remember(c, n, text, actor, run=""):
    from . import project_history

    rid = uid("revision")
    root = Path(project(c, n["project"])["dir"])
    raw = text.encode()
    digest = sha(raw)
    if root.is_absolute():
        project_history.save(c, root, raw, digest, n.get("version"))
        content = {"local": True}
    else:
        compressed = project_history.compact(raw)
        content = ({"packed": base64.b64encode(compressed).decode("ascii")}
                   if len(compressed) * 4 < len(raw) * 3 else {"text": text})
    put(
        c,
        "history",
        {
            "id": rid,
            "note": n["id"],
            "project": n["project"],
            "name": n["name"],
            "time": now(),
            **content,
            "version": digest,
            "actor": actor,
            "run": run,
        },
    )
    n["revision"] = rid


def save(c, pid, payload, run="", *, exact_name=False):
    project(c, pid, ai=bool(run))
    text = payload["text"]
    require(
        isinstance(text, str) and len(text.encode()) <= MAX_TEXT,
        "Note is too large",
        413,
    )
    nid = payload.get("id")
    if not nid:
        title = next(
            (x.strip("# ") for x in text.splitlines() if x.strip("# ")), "Untitled"
        )
        title = re.sub(r"[/\\:\x00-\x1f]", " ", title).strip(". ")[:40] or "Note"
        name = clean(payload["name"]) if exact_name else note_name(payload.get("name") or title)
        if not payload.get("name") or payload.get("source"):
            names = {
                x["name"].casefold() for x in rows(c, "note") if x["project"] == pid
            }
            stem, extension = name.rsplit(".", 1)
            suffix = 2
            while name.casefold() in names:
                name = note_name(f"{stem} ({suffix}).{extension}")
                suffix += 1
        n = {
            "id": uid("explore"),
            "project": pid,
            "name": name,
            "created": now(),
            "refs": [],
            "links": [],
        }
        if payload.get("capture"):
            n["capture"] = {"time": n["created"], "origin": payload.get("origin", {})}
        if payload.get("source"):
            source = owned(c, pid, "source", payload["source"])
            if source.pop("detached", False):
                put(c, "source", source)
            n["refs"].append(
                {"id": source["id"], "location": str(payload.get("location", ""))[:512]}
            )
        old = None
    else:
        n = read_note(c, pid, nid)
        old = n["version"]
        if old != payload.get("version"):
            raise AtlasError(
                "The file changed. Compare versions before saving.", 409, n
            )
        require(
            not payload.get("revision") or n["revision"] == payload["revision"],
            "Note changed",
            409,
        )
        external = n.pop("external")
        if external:
            remember(c, n, n["text"], "external")
        n.pop("text")
    if run:
        from .managed_files import check_agent_file
        check_agent_file(data_dir() / project(c, pid)["dir"] / n["name"])
    if nid and not external and old == sha(text.encode()) and n.get("revision"):
        return {**n, "text": text}
    n["stamp"] = write(c, pid, n["name"], text.encode(), old)
    remember(c, n, text, "AI" if run else "user", run)
    n.update(
        version=sha(text.encode()),
        updated=now(),
        links=sorted(set(re.findall(r"\]\(#note/(explore_[a-f0-9]+)", text))),
    )
    put(c, "note", n)
    return {**n, "text": text}


def move(c, pid, payload, *, run=""):
    target = payload.get("target") or pid
    require(
        not run or target == pid, "Cross-project move requires the project manager", 403
    )
    project(c, target, ai=bool(run))
    n = read_note(c, pid, payload["id"])
    require(not run or not n.get("locked"), "The author locked the file name", 403)
    require(n["version"] == payload["version"], "Note changed", 409)
    name = note_name(payload["name"])
    if not is_markdown(n["name"]) and Path(payload["name"]).suffix == Path(n["name"]).suffix:
        name = clean(payload["name"])
    require(target != pid or name != n["name"], "Enter a new path")
    before, data = n["name"], n.pop("text")
    n.pop("external")
    remember(c, n, data, "AI" if run else "user", run)
    if target != pid:
        from .exploration_sources import copy_refs

        data = copy_refs(c, n, target, data)
    n["stamp"] = write(c, target, name, data.encode())
    write(c, pid, before, None, n["version"])
    n.update(project=target, name=name, version=sha(data.encode()), updated=now())
    remember(c, n, data, "AI" if run else "user", run)
    put(c, "note", n)
    return {**n, "text": data}


def history(c, pid, nid, revision=""):
    owned(c, pid, "note", nid)
    if revision:
        r = find(c, "history", revision)
        require(r["note"] == nid, "Version mismatch", 409)
        if "packed" in r:
            from . import project_history
            packed = base64.b64decode(r.pop("packed"), validate=True)
            r["text"] = project_history.expand(packed, r["version"]).decode()
        elif r.get("local"):
            from . import project_history

            root = data_dir() / project(c, r["project"])["dir"]
            r["text"] = project_history.read(root, r["version"]).decode()
        return r
    # Only materialize the selected note's metadata. A single selected
    # revision above still returns its full, unmodified text.
    return [
        json.loads(row[0])
        for row in c.execute(
            """SELECT json_remove(value,'$.text','$.packed') FROM settings
               WHERE key GLOB ? AND json_extract(value,'$.note')=?
               ORDER BY json_extract(value,'$.time') DESC, key""",
            (PREFIX + "history.*", nid),
        )
    ]


def search_notes(c, q, ai=False, exact=False, *, owner="", folder=""):
    for n in rows(c, "note"):
        pid = n["project"]
        if (owner and owner != pid) or (folder and not n["name"].startswith(folder + "/")):
            continue
        try:
            p = project(c, pid, ai=ai)
            text = content(c, pid, n["name"]).decode()
        except (AtlasError, UnicodeError):
            continue
        i = text.find(q) if exact else text.lower().find(q.lower())
        if (
            q
            and i < 0
            and (q not in n["name"] if exact else q.lower() not in n["name"].lower())
        ):
            continue
        yield {
            "kind": "exploration-note",
            "id": n["id"],
            "project": p["id"],
            "title": n["name"],
            "excerpt": text[max(0, i - 60) : max(i, 0) + 160],
            "version": sha(text.encode()),
        }
