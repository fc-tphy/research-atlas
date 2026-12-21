"""Project chat uploads live beside the files they refer to."""

import hashlib
import os
import re
import stat
from pathlib import Path

from . import exploration, project_links, research_access, research_space
from .store import data_dir, dump, require, set_setting, setting, sha

PREFIX = "@project/"
LIMIT = 48 * 1024**2


def directory(c, module, owner, snapshot=None, *, write=False):
    from . import documents

    if snapshot is not None:
        require(snapshot["workspace_type"] == module and snapshot.get("workspace_id") == owner,
                "This attachment belongs to a different project", 403)
    if module == "writing":
        project_links.manuscript(c, owner, ai=True)
        project_links.check_ai_access(c, owner, write=write)
        if write:
            require(setting(c, "writing.session." + owner, {}).get("role", "owner") in ("owner", "editor"),
                    "This action requires an editor", 403)
        root = documents.manuscript_folder(c, owner)
        return root, str(root.stat().st_ino)
    if module == "research":
        b = research_access.snapshot_binding(c, snapshot) if snapshot else research_space.binding(c, owner)
        return research_space.path_for(c, owner, write=write), research_access.folder_key(b)
    require(module == "learning", "Choose a project", 409)
    p = exploration.project(c, owner, ai=True)
    if snapshot is not None:
        require(snapshot.get("exploration", {}).get("epoch") == p["epoch"], "Project access changed", 403)
    return data_dir() / p["dir"], p["id"]


def check(c, module, owner, name, *, write=False):
    if module == "research":
        research_access.check(research_space.binding(c, owner), name, write=write)
        research_space.path_for(c, owner, name, write=write)


def _reference(c, module, owner, binding, name, digest, size):
    item = {"module": module, "owner": owner, "binding": binding, "file": name, "sha": digest}
    key = sha(dump(item).encode())[:24]
    set_setting(c, "chat.attachment." + key, item)
    return {"name": PREFIX + key + "/" + name, "path": name, "bytes": size}


def pdf_selection(c, snapshot, source):
    """Authorize a user-provided crop, never read the whole PDF into chat."""
    from . import module_chat

    module, owner = snapshot["workspace_type"], snapshot["workspace_id"]
    require(isinstance(source, dict) and module == "writing" and owner
            and source.get("owner") == owner, "Select a PDF in the current manuscript", 403)
    root, _ = directory(c, module, owner, snapshot)
    name, page, rect = source.get("path"), source.get("page"), source.get("rect")
    require(isinstance(name, str) and 0 < len(name) <= 2048 and name.lower().endswith(".pdf")
            and not Path(name).is_absolute() and ".." not in Path(name).parts and "\x00" not in name
            and type(page) is int and page >= 1 and isinstance(rect, list) and len(rect) == 4
            and all(type(n) in (int, float) and 0 <= n <= 1 for n in rect)
            and rect[0] < rect[2] and rect[1] < rect[3], "Invalid PDF selection")
    build = source.get("build")
    if build:
        require(isinstance(build, str) and c.execute(
            "SELECT 1 FROM builds WHERE owner=? AND id=? AND status='succeeded'", (owner, build)
        ).fetchone(), "PDF does not belong to this manuscript", 403)
    else:
        require(module_chat.project_path(root, name).is_file(), "PDF unavailable", 404)
    return {"owner": owner, "path": name, "page": page, "rect": rect, "build": build or ""}


def _digest(path):
    # Existing files can be large. Pin the parent and hash in bounded chunks,
    # refusing link substitutions and edits during a read, including on steer.
    with exploration.directory(path.parent) as fd:
        handle = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        with os.fdopen(handle, "rb") as stream:
            info = os.fstat(handle)
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1,
                    "Use a regular project file", 403)
            # The upload cap is for base64 requests. Existing project files
            # are hashed in chunks and use the workspace reader's size limit.
            require(info.st_size <= 100 * 1024**2, "File is larger than 100 MiB", 413)
            digest = hashlib.sha256()
            remaining = info.st_size
            while remaining:
                block = stream.read(min(remaining, 256 * 1024))
                require(block, "File changed during read", 409)
                digest.update(block)
                remaining -= len(block)
            end = os.fstat(handle)
            require((info.st_size, info.st_mtime_ns, info.st_ctime_ns) ==
                    (end.st_size, end.st_mtime_ns, end.st_ctime_ns),
                    "File changed during read", 409)
            return digest.hexdigest(), info.st_size


def bind_files(c, snapshot, names):
    """Bind existing project files after the editor flush, with no upload or copy."""
    from . import module_chat

    require(isinstance(names, list) and len(names) <= 40 and
            all(isinstance(n, str) for n in names), "Invalid attachments")
    module = snapshot["workspace_type"]
    bound = []
    for ref in dict.fromkeys(names):
        if ref.startswith(PREFIX):
            # A new send uses the file currently at this path. Older turns
            # keep their own digest, even after a Finder replacement.
            item, path = _registered(c, module, ref, snapshot)
            fresh = _reference(c, module, item["owner"], item["binding"], item["file"], *_digest(path))
            bound.append(fresh["name"])
            continue
        if not ref.startswith("@current/"):
            require(module_chat.file_path(module, ref, c=c, snapshot=snapshot).is_file(),
                    "附件已移动或不存在")
            bound.append(ref)
            continue
        owner, _, name = ref[len("@current/"):].partition("/")
        require(owner and name and "\x00" not in name and "\n" not in name
                and Path(name).as_posix() == name and ".." not in Path(name).parts,
                "Invalid project file")
        root, binding = directory(c, module, owner, snapshot)
        path = module_chat.project_path(root, name)
        check(c, module, owner, name)
        item = _reference(c, module, owner, binding, name, *_digest(path))
        bound.append(item["name"])
    return list(dict.fromkeys(bound))


def upload(c, module, owner, filename, raw):
    root, binding = directory(c, module, owner)
    digest = sha(raw)
    base = Path(filename)

    def reference(name):
        return _reference(c, module, owner, binding, name, digest, len(raw))

    # Dragging an existing file into chat must not produce another edition.
    candidates = [filename, "attachments/" + filename]
    if module == "writing":
        candidates.extend(row[0] for row in c.execute(
            "SELECT name FROM files WHERE owner=? AND sha=?", (owner, digest)
        ) if Path(row[0]).name == filename)
    for name in dict.fromkeys(candidates):
        path = root / name
        if not path.is_file() or path.resolve() != path or path.stat().st_size != len(raw):
            continue
        check(c, module, owner, name)
        with exploration.directory(path.parent) as fd:
            if exploration.read_at(fd, path.name, LIMIT) == raw:
                return reference(name)

    directory(c, module, owner, write=True)
    check(c, module, owner, "attachments/" + filename, write=True)
    with exploration.directory(root / "attachments", True) as fd:
        for n in range(1000):
            leaf = filename if not n else f"{base.stem} ({n}){base.suffix}"
            name = "attachments/" + leaf
            check(c, module, owner, name, write=True)
            try:
                handle = os.open(leaf, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                                 0o600, dir_fd=fd)
            except FileExistsError:
                check(c, module, owner, name)
                if exploration.read_at(fd, leaf, LIMIT) == raw:
                    return reference(name)
                continue
            try:
                with os.fdopen(handle, "wb") as stream:
                    stream.write(raw)
                    stream.flush()
                    os.fsync(stream.fileno())
                return reference(name)
            except BaseException:
                os.unlink(leaf, dir_fd=fd)
                raise
    require(False, "Choose another attachment name", 409)


def _registered(c, module, ref, snapshot):
    match = re.fullmatch(r"@project/([a-f0-9]{24})/(.+)", ref)
    require(snapshot and match, "Open the attachment in its project", 403)
    item = setting(c, "chat.attachment." + match[1])
    require(item and item["module"] == module and item["file"] == match[2],
            "Unknown project attachment", 404)
    root, binding = directory(c, module, item["owner"], snapshot)
    require(item["binding"] == binding, "Project folder changed", 409)
    check(c, module, item["owner"], item["file"])
    path = root / item["file"]
    require(path.is_relative_to(root) and path.resolve() == path, "Invalid attachment path", 403)
    return item, path


def resolve(c, module, ref, snapshot):
    item, path = _registered(c, module, ref, snapshot)
    require(_digest(path)[0] == item["sha"], "File moved or changed. Attach it again.", 409)
    return path
