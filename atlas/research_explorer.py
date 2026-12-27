"""User-operated file tree actions scoped to a bound research folder."""

import base64
import binascii
import ctypes
import errno
import fcntl
import os
import re
import shutil
import stat
import sys
from pathlib import Path

from . import jobs, journal
from . import research_access as access
from . import research_space as space
from .managed_files import trash as trash_folder
from .research_environments import file_setting
from .store import AtlasError, db, dump, now, require, set_setting, setting, sha, uid

TRASH = ".atlas/trash"


def stamp(path):
    info = path.lstat()
    return f"{info.st_dev}:{info.st_ino}:{info.st_mtime_ns}:{info.st_size}"


def contains(parent, child):
    return child == parent or child.startswith(parent + "/")


def leaf(value):
    require(
        isinstance(value, str)
        and value.strip()
        and value not in (".", "..")
        and "/" not in value
        and access.relative(value) == value,
        "文件名无效",
    )
    return value


def history_key(pid, root):
    return "research.explorer-trash." + sha(dump([pid, str(root)]).encode())


def trash_history(c, pid, root):
    return [
        {"id": e["id"], "paths": [p["path"] for p in e["entries"]], "time": e["time"],
         "purging": e.get("purging", False)}
        for e in reversed(setting(c, history_key(pid, root), []))
    ]


def purge_trash(pid, folder_key, batch_id):
    require(re.fullmatch(r"trash_[a-f0-9]{20}", batch_id), "删除记录不存在", 404)
    result = {"op": "purge", "batch": batch_id, "changes": []}
    # Commit the owner's decision before unlinking anything. On interruption,
    # the same batch can finish purging, even if some slots are already gone.
    with db(True) as c:
        binding = space.binding(c, pid)
        require(folder_key and folder_key == access.folder_key(binding), "课题文件夹已切换，请重新打开", 409)
        root = space.path_for(c, pid, write=True)
        key = history_key(pid, root)
        history = setting(c, key, [])
        batch = next((item for item in history if item["id"] == batch_id), None)
        if batch is None:
            return result
        slots = [(internal(root, e["slot"]).name, e["identity"]) for e in batch["entries"]]
        batch["purging"] = True
        set_setting(c, key, history)
    # Large outputs can take time to unlink. Serialize purges on this trash
    # directory while allowing unrelated database operations to continue.
    try:
        dir_fd = os.open(trash_folder(root), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            fcntl.flock(dir_fd, fcntl.LOCK_EX)
            for slot, expected in slots:
                try:
                    info = os.stat(slot, dir_fd=dir_fd, follow_symlinks=False)
                except FileNotFoundError:
                    continue
                require([info.st_dev, info.st_ino] == expected and not stat.S_ISLNK(info.st_mode),
                        "文件已在其他位置更改", 409)
                if stat.S_ISDIR(info.st_mode):
                    shutil.rmtree(slot, dir_fd=dir_fd)
                else:
                    os.unlink(slot, dir_fd=dir_fd)
        finally:
            os.close(dir_fd)
    except OSError as exc:
        raise AtlasError("清除未完成，可以继续永久删除", 409) from exc
    with db(True) as c:
        history = setting(c, key, [])
        set_setting(c, key, [entry for entry in history if entry["id"] != batch_id])
    return result


def find(c, pid, query, skip=0, limit=80):
    needle = query.strip().casefold()
    require(
        needle and len(needle) <= 512 and 0 <= skip and 1 <= limit <= 200,
        "搜索条件无效",
    )
    root = space.path_for(c, pid)
    results = []
    for directory, dirs, files in os.walk(root):
        base = Path(directory)
        dirs[:] = sorted(
            (
                n
                for n in dirs
                if n.casefold() not in space.EXCLUDED_NAMES
                and not (base / n).is_symlink()
            ),
            key=str.casefold,
        )
        for names, is_dir in ((dirs, True), (sorted(files, key=str.casefold), False)):
            for name in names:
                full = base / name
                rel = full.relative_to(root).as_posix()
                if (
                    needle not in rel.casefold()
                    or name.casefold() in space.EXCLUDED_NAMES
                    or full.is_symlink()
                ):
                    continue
                try:
                    if not is_dir and not full.is_file():
                        continue
                    identity_stamp = stamp(full)
                except FileNotFoundError:
                    continue
                if skip:
                    skip -= 1
                    continue
                if len(results) == limit:
                    return {"items": results, "more": True}
                results.append(
                    {
                        "path": rel,
                        "name": name,
                        "dir": is_dir,
                        "type": full.suffix.lower(),
                        "stamp": identity_stamp,
                    }
                )
    return {"items": results, "more": False}


def internal(root, name):
    # Only server-generated slots can serve as journal endpoints.
    require(re.fullmatch(r"item_[a-f0-9]+", name) is not None, "恢复位置无效")
    folder = trash_folder(root)
    require(not folder.is_symlink(), "恢复位置无效")
    folder.mkdir(mode=0o700, exist_ok=True)
    require(folder.is_dir(), "恢复位置无效")
    return folder / name


def endpoint(c, pid, loc, *, trash_move=False):
    if "slot" in loc:
        return internal(space.path_for(c, pid), loc["slot"])
    require(bool(loc.get("path")), "不能更改课题根目录")
    if trash_move:
        # The owner may remove and recover snapshots. Use the same containment
        # and symlink checks as a read, without allowing edits to the snapshot.
        return space.path_for(c, pid, loc["path"])
    require(access.canonical(loc["path"]) != "runs", "此位置用于存放课题运行记录", 403)
    return space.path_for(c, pid, loc["path"], write=True)


def exclusive_rename(src, dst):
    # Keep Finder and terminal changes safe even between checking and renaming.
    if sys.platform == "darwin" or sys.platform.startswith("linux"):
        libc = ctypes.CDLL(None, use_errno=True)
        if sys.platform == "darwin":
            status = libc.renamex_np(
                os.fsencode(src), os.fsencode(dst), 4
            )  # RENAME_EXCL
        else:
            status = libc.renameat2(
                -100, os.fsencode(src), -100, os.fsencode(dst), 1
            )  # RENAME_NOREPLACE
        if status:
            number = ctypes.get_errno()
            raise OSError(number, os.strerror(number), str(dst))
    else:
        # Windows rename fails if the destination exists.
        src.rename(dst)


def identity(path):
    info = path.lstat()
    return [info.st_dev, info.st_ino]


def relocate(c, pid, key, source, destination, *, trash_move=False):
    src, dst = (endpoint(c, pid, loc, trash_move=trash_move) for loc in (source, destination))
    record = {
        "explorer": "move",
        "project": pid,
        "folder_key": key,
        "source": source,
        "destination": destination,
        "identity": identity(src),
        "trash_move": trash_move,
    }
    journal.record(c, record)
    exclusive_rename(src, dst)


def recover_entry(c, entry):
    pid = entry["project"]
    access.check_folder(space.binding(c, pid), entry["folder_key"])
    if entry["explorer"] == "stage":
        path = endpoint(c, pid, entry["destination"])
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path)
        else:
            path.unlink(missing_ok=True)
        return
    src, dst = (endpoint(c, pid, entry[k], trash_move=entry.get("trash_move", False))
                for k in ("source", "destination"))
    if src.exists() and identity(src) == entry["identity"]:
        return
    require(
        not src.exists()
        and not src.is_symlink()
        and dst.exists()
        and identity(dst) == entry["identity"],
        "文件已在其他位置更改",
        409,
    )
    exclusive_rename(dst, src)


def stage(c, pid, key):
    loc = {"slot": uid("item")}
    journal.record(
        c, {"explorer": "stage", "project": pid, "folder_key": key, "destination": loc}
    )
    return loc, endpoint(c, pid, loc)


def available_name(folder, name, reserved=(), *, directory=False):
    """Choose a leaf name without colliding with disk or an earlier item in the batch."""
    leaf = Path(name)
    stem, ext = (name, "") if directory else (leaf.stem, leaf.suffix)
    index = 1
    while os.path.lexists(folder / name) or access.canonical(name) in reserved:
        # BibTeX may use the job name in \bibdata. Only sanitize generated copies.
        number = f"_{index}" if index > 1 else ""
        name = re.sub(r"\s+", "_", f"{stem}_copy{number}{ext}")
        index += 1
    return name


def copy_name(folder, source, reserved):
    return available_name(folder, source.name, reserved, directory=source.is_dir())


def editable_files(source):
    if source.is_file():
        yield source
        return
    for directory, dirs, files in os.walk(source):
        base = Path(directory)
        dirs[:] = [
            d
            for d in dirs
            if d.casefold() not in space.EXCLUDED_NAMES and not (base / d).is_symlink()
        ]
        for name in files:
            if (
                name.casefold() not in space.EXCLUDED_NAMES
                and not (base / name).is_symlink()
            ):
                yield base / name


def metadata(c, pid, root, path, grants, overrides):
    runtimes = {}
    if overrides:
        for file in editable_files(root / path):
            rel = file.relative_to(root).as_posix()
            key = file_setting(pid, root, rel)
            if key in overrides:
                runtimes[rel[len(path) :]] = setting(c, key)
    anchor = access.canonical(path)
    depth = len(path.split("/"))
    rules = {
        "/".join(k.split("/")[depth:]): mode
        for k, mode in grants["rules"].items()
        if contains(anchor, access.canonical(k))
    }
    return {
        "rules": rules,
        "parent_mode": access.effective(grants, path.rpartition("/")[0]),
        "inherited": access.effective(grants, path),
        "runtimes": runtimes,
    }


def transfer_metadata(c, pid, root, grants, path, new, info, remove):
    rules = grants["rules"]
    if remove:
        for name in list(rules):
            if contains(access.canonical(path), access.canonical(name)):
                del rules[name]
        for suffix in info["runtimes"]:
            c.execute(
                "DELETE FROM settings WHERE key=?",
                (file_setting(pid, root, path + suffix),),
            )
    if new is None:
        return
    original = {**grants, "rules": dict(rules)}
    for suffix, mode in {"": info["inherited"], **info["rules"]}.items():
        name = new + ("/" + suffix if suffix else "")
        dest_mode = access.effective(original, name)
        allowed = (
            mode
            if dest_mode == info["parent_mode"]
            else access.intersect(mode, dest_mode)
        )
        if suffix in info["rules"] or allowed != dest_mode:
            rules[name] = allowed
    for suffix, value in info["runtimes"].items():
        set_setting(c, file_setting(pid, root, new + suffix), value)


def sources(c, pid, items, *, trash=False):
    require(isinstance(items, list) and items, "请选择文件或文件夹")
    found = {}
    for row in items:
        require(isinstance(row, dict), "课题文件路径无效")
        name = access.relative(row.get("path"))
        require(name, "不能更改课题根目录")
        path = space.path_for(c, pid, name)
        require(path.is_dir() or path.is_file(), "文件不存在", 404)
        actual = stamp(path)
        supplied = row.get("stamp")
        # A running calculation writes logs and adds outputs while its menu
        # is open. Permit those changes only on the same selected inode.
        archive = name.casefold() == "runs" or access.is_run_snapshot(name)
        require(supplied == actual or (
            trash and archive and isinstance(supplied, str)
            and supplied.split(":")[:2] == actual.split(":")[:2]
        ), "文件已更改，请刷新目录后重试", 409)
        found[name] = path
    return {
        n: p
        for n, p in found.items()
        if not any(str(a) in found for a in Path(n).parents)
    }


def import_files(c, pid, key, folder, entries):
    require(isinstance(entries, list) and entries, "请选择文件或文件夹")
    root = space.path_for(c, pid)
    roots = {}
    directories = {}
    reserved = set()
    seen = set()
    total = 0
    for entry in entries:
        require(isinstance(entry, dict), "课题文件路径无效")
        name = access.relative(entry.get("path"))
        require(name, "课题文件路径无效")
        parts = Path(name).parts
        require(
            all(p.casefold() not in space.EXCLUDED_NAMES for p in parts),
            "课题文件路径无效",
        )
        # Each explicit root starts a separate drop item. Descendants follow
        # that root's chosen name, including when two dropped folders match.
        original = parts[0]
        top = directories.get(original) if len(parts) > 1 else None
        if top is None:
            space.path_for(c, pid, (folder / original).relative_to(root).as_posix(), write=True)
            directory = len(parts) > 1 or bool(entry.get("directory"))
            top = available_name(folder, original, reserved, directory=directory)
            reserved.add(access.canonical(top))
            if directory:
                directories[original] = top
            roots[top] = stage(c, pid, key)
        name = Path(top, *parts[1:]).as_posix()
        require(name not in seen, "位置已存在", 409)
        loc, base = roots[top]
        path = base.joinpath(*parts[1:])
        if entry.get("directory"):
            path.mkdir(parents=True, exist_ok=True)
        else:
            data = entry.get("data")
            require(
                isinstance(data, str) and len(data) <= 89_478_488,
                "导入文件每批最多 64 MiB",
            )
            try:
                raw = base64.b64decode(data, validate=True)
            except (ValueError, binascii.Error):
                raise AtlasError("模板文件无效")
            total += len(raw)
            require(total <= 64 * 1024**2, "导入文件每批最多 64 MiB")
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("xb") as out:
                out.write(raw)
        seen.add(name)
    changes = []
    for top, (loc, _) in roots.items():
        name = (folder / top).relative_to(root).as_posix()
        relocate(c, pid, key, loc, {"path": name})
        changes.append({"from": None, "to": name})
    return {"op": "import", "changes": changes}


def archive_writers(c, pid, root, selected):
    paths = [access.canonical(p) for p in selected
             if p.casefold() == "runs" or access.is_run_snapshot(p)]
    if not paths:
        return []
    rows = c.execute(
        """SELECT id,status,json_extract(payload,'$.run') AS run FROM jobs
           WHERE kind='research_run' AND scope=?
           AND (json_extract(payload,'$.folder') IS NULL OR json_extract(payload,'$.folder')=?)
           AND (status IN ('queued','running') OR (status='cancelled' AND stage='stopping' AND expires>unixepoch()))""",
        (pid, sha(str(root).encode())),
    )
    return [r for r in rows if r["run"] and any(
        p == "runs" or contains("runs/" + r["run"], p) for p in paths
    )]


def stop_archive_writers(c, pid, root, selected, approved):
    affected = archive_writers(c, pid, root, selected)
    active = [r["id"] for r in affected if r["status"] != "cancelled"]
    if active and (not isinstance(approved, list) or not all(i in approved for i in active)):
        return {"op": "confirm_stop", "jobs": active, "changes": []}
    for ident in active:
        jobs.cancel(c, ident)
    if any(r["status"] != "queued" for r in affected):
        # Return now so cancellation commits before the worker checks its lease.
        return {"op": "stopping", "changes": []}


def sync_deleted_runs(c, pid, root, paths):
    names = {access.canonical(p) for p in paths}
    records = set()
    for name in names:
        if access.is_run_snapshot(name):
            _, ident, *rest = name.split("/")
            if not rest or rest == ["run.json"]:
                records.add(ident)
    if "runs" not in names and not records:
        return
    rows = c.execute(
        """SELECT id,json_extract(payload,'$.run') AS run,
                  json_extract(payload,'$.archive_deleted') AS removed
           FROM jobs WHERE scope=? AND kind='research_run'
           AND (json_extract(payload,'$.folder') IS NULL OR json_extract(payload,'$.folder')=?)""",
        (pid, sha(str(root).encode())),
    ).fetchall()
    for row in rows:
        if "runs" not in names and row["run"] not in records:
            continue
        present = next(space.existing_runs(root, [row]), None) is not None
        if present and row["removed"]:
            c.execute("UPDATE jobs SET payload=json_remove(payload,'$.archive_deleted') WHERE id=?", (row["id"],))
        elif not present and not row["removed"]:
            c.execute("UPDATE jobs SET payload=json_set(payload,'$.archive_deleted',1) WHERE id=?", (row["id"],))


def apply(c, pid, p):
    b = space.binding(c, pid)
    key = p.get("folder_key")
    require(key and key == access.folder_key(b), "课题文件夹已切换，请重新打开", 409)
    root = space.path_for(c, pid, "", write=True)
    operation = p.get("op")
    require(
        operation in ("move", "copy", "rename", "trash", "restore", "import"),
        "文件操作无效",
    )
    history_id = history_key(pid, root)
    history = setting(c, history_id, []) if operation in ("restore", "trash") else []
    grants = {**access.policy(b), "rules": dict(access.policy(b)["rules"])}
    changes = []
    batch = None
    try:
        if operation == "restore":
            batch = next((e for e in history if e["id"] == p.get("batch")), None)
            require(batch, "删除记录不存在", 404)
            require(not batch.get("purging"), "正在永久删除此批文件", 409)
            for item in batch["entries"]:
                name = item["path"]
                dest = endpoint(c, pid, {"path": name}, trash_move=True)
                require(dest.parent.is_dir(), "请先恢复或创建原父目录", 409)
                require(not os.path.lexists(dest), "位置已存在", 409)
                original = endpoint(c, pid, {"slot": item["slot"]})
                require(
                    not original.is_symlink()
                    and original.exists()
                    and identity(original) == item["identity"],
                    "文件已在其他位置更改",
                    409,
                )
                relocate(c, pid, key, {"slot": item["slot"]}, {"path": name}, trash_move=True)
                transfer_metadata(
                    c, pid, root, grants, name, name, item["metadata"], False
                )
                changes.append({"from": None, "to": name})
            history.remove(batch)
        else:
            dest = space.path_for(c, pid, p.get("target", ""), write=True)
            require(dest.is_dir(), "文件夹不存在", 404)
            if operation == "import":
                return import_files(c, pid, key, dest, p.get("entries"))
            selected = sources(c, pid, p.get("items"), trash=operation == "trash")
            if operation == "trash":
                pending = stop_archive_writers(c, pid, root, selected, p.get("stop_jobs"))
                if pending:
                    return pending
            if operation in ("move", "rename"):
                require(not archive_writers(c, pid, root, selected),
                        "正在计算，请先停止再移动文件。", 409)
            require(operation != "rename" or len(selected) == 1, "请选择一个位置重命名")
            batch = (
                {"id": uid("trash"), "time": now(), "entries": []}
                if operation == "trash"
                else None
            )
            reserved = set()
            overrides = {
                r[0]
                for r in c.execute(
                    "SELECT key FROM settings WHERE key GLOB 'research.file-environment.*'"
                )
            }
            for name, path in selected.items():
                # Owners can move a finished archive out of runs. Its old location
                # and the destination still receive the project containment checks.
                archive = name.casefold() == "runs" or access.is_run_snapshot(name)
                if operation not in ("copy", "trash") and not archive:
                    space.path_for(c, pid, name, write=True)
                loc = {"path": name}
                new = None
                info = metadata(c, pid, root, name, grants, overrides)
                if operation == "trash":
                    slot = uid("item")
                    original_id = identity(path)
                    relocate(c, pid, key, loc, {"slot": slot}, trash_move=True)
                    batch["entries"].append(
                        {
                            "path": name,
                            "slot": slot,
                            "identity": original_id,
                            "metadata": info,
                        }
                    )
                else:
                    target = (
                        path.parent / leaf(p.get("name"))
                        if operation == "rename"
                        else dest / path.name
                    )
                    if operation == "copy" and (
                        path.parent == dest or p.get("duplicate")
                    ):
                        target = dest / copy_name(dest, path, reserved)
                    new = target.relative_to(root).as_posix()
                    into_runs = new.casefold() == "runs"
                    if into_runs:
                        require(path.is_dir() and not archive_writers(c, pid, root, [new]),
                                "Choose an unused folder for the run archive", 409)
                    target = space.path_for(c, pid, new, write=True)
                    if new == name and operation != "copy":
                        continue
                    require(
                        not path.is_dir()
                        or not target.parent.resolve().is_relative_to(path.resolve()),
                        "不能将文件夹放入自身或其子目录",
                    )
                    case_rename = (
                        operation == "rename"
                        and target.exists()
                        and path.samefile(target)
                        and access.canonical(name) == access.canonical(new)
                        and target.name not in os.listdir(target.parent)
                    )
                    require(
                        case_rename or not os.path.lexists(target), "位置已存在", 409
                    )
                    if operation == "copy":
                        tmp, where = stage(c, pid, key)
                        if path.is_dir():
                            shutil.copytree(path, where, symlinks=True)
                        else:
                            shutil.copy2(path, where)
                        relocate(c, pid, key, tmp, {"path": new}, trash_move=into_runs)
                    elif case_rename:
                        tmp = {"slot": uid("item")}
                        relocate(c, pid, key, loc, tmp, trash_move=archive)
                        relocate(c, pid, key, tmp, {"path": new}, trash_move=into_runs)
                    else:
                        relocate(c, pid, key, loc, {"path": new}, trash_move=archive or into_runs)
                    reserved.add(access.canonical(target.name))
                transfer_metadata(
                    c, pid, root, grants, name, new, info, operation != "copy"
                )
                changes.append({"from": name, "to": new})
            if batch:
                history.append(batch)
        if operation in ("rename", "move", "copy"):
            changed = [v for change in changes for k, v in change.items()
                       if v and (k == "to" or operation != "copy")]
            sync_deleted_runs(c, pid, root, changed)
        if batch:
            sync_deleted_runs(c, pid, root, (item["path"] for item in batch["entries"]))
            set_setting(c, history_id, history)
        if grants["rules"] != access.policy(b)["rules"]:
            grants["revision"] += 1
            set_setting(c, "research.project." + pid, {**b, "ai_files": grants})
        return {
            "op": operation,
            "changes": changes,
            "batch": batch["id"] if batch else None,
        }
    except FileExistsError as exc:
        raise AtlasError("位置已存在", 409) from exc
    except PermissionError as exc:
        raise AtlasError("系统不允许更改此位置", 403) from exc
    except OSError as exc:
        raise AtlasError(
            "无法跨磁盘移动此位置"
            if exc.errno == errno.EXDEV
            else "文件操作失败，请刷新目录后重试",
            409,
        ) from exc
