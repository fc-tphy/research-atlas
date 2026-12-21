"""The user's per-project grants for tools operating on local files."""

import json
import os
import re
import unicodedata
from pathlib import Path

from .store import data_dir, require, set_setting, setting, sha


MODES = ("none", "read", "write_only", "write")

# store.uid("run") supplies the 20 hexadecimal digits. The macOS path filter
# uses the same expression, including for records created after a shell starts.
_RUNS_DIR = "[Rr][Uu][Nn][Ss]"
_RUN_RECORD = _RUNS_DIR + "/[Rr][Uu][Nn]_" + "[0-9A-Fa-f]" * 20 + "(/|$)"
_RUN_PATH = re.compile(_RUN_RECORD)


def is_run_snapshot(path):
    return _RUN_PATH.match(path) is not None


def run_archive_profile(root):
    base = f'(regex-quote {json.dumps(str(root), ensure_ascii=False)})'
    container = f'(regex (string-append "^" {base} "/{_RUNS_DIR}$"))'
    records = f'(regex (string-append "^" {base} "/{_RUN_RECORD}"))'
    return f"(deny file-write-unlink {container})(deny file-write* {records})"


def readable(mode):
    return mode in ("read", "write")


def writeable_mode(mode):
    return mode in ("write_only", "write")


def intersect(a, b):
    return ("none", "read", "write_only", "write")[
        int(readable(a) and readable(b)) + 2 * int(writeable_mode(a) and writeable_mode(b))
    ]


def relative(name):
    require(
        isinstance(name, str) and not any(ord(ch) < 32 for ch in name),
        "课题文件路径无效",
    )
    path = Path(name)
    require(not path.is_absolute() and ".." not in path.parts, "课题文件路径无效")
    return path.as_posix() if path.parts else ""


def canonical(name):
    # Finder can address the same filename using different case / Unicode forms.
    return unicodedata.normalize("NFC", relative(name)).casefold()


def folder_key(binding):
    return binding.get("folder_key") or sha(binding["root"].encode())


def selected_folder(c, token):
    selected = setting(c, "research.folder." + str(token))
    require(isinstance(selected, str), "请重新选择本地文件夹")
    folder = Path(selected)
    require(folder.is_dir() and folder.resolve() == folder, "课题文件夹已移动", 404)
    require(
        folder not in (Path(folder.anchor), Path.home())
        and not data_dir().is_relative_to(folder)
        and (
            not folder.is_relative_to(data_dir())
            or (
                folder != data_dir() / "workspace-files/research"
                and folder.is_relative_to(data_dir() / "workspace-files/research")
            )
        ),
        "请选择具体的课题文件夹",
    )
    return folder


def writable(folder):
    return folder.is_dir() and os.access(folder, os.W_OK | os.X_OK)


def policy(binding):
    return binding.get("ai_files") or {"default": "write", "rules": {}, "revision": 0}


def effective(grants, name):
    path = canonical(name)
    rules = {canonical(k): v for k, v in grants["rules"].items()}
    while path:
        if path in rules:
            return rules[path]
        path = path.rpartition("/")[0]
    return grants["default"]


def visible(grants, name, directory=False):
    if readable(effective(grants, name)):
        return True
    base = canonical(name)
    prefix = base + "/" if base else ""
    return directory and any(
        canonical(k).startswith(prefix) and readable(v)
        for k, v in grants["rules"].items()
    )


def check(binding, name, *, write=False, directory=False):
    grants = policy(binding)
    allowed = (
        writeable_mode(effective(grants, name))
        if write
        else visible(grants, name, directory)
    )
    require(allowed, "此位置的 AI 文件权限不允许该操作", 403)


def command_profile(binding):
    """Overlay the project grants on a macOS sandbox already confined to this root."""
    root = Path(binding["root"])
    grants = policy(binding)
    rules = [
        ("", grants["default"]),
        *sorted(grants["rules"].items(), key=lambda item: len(Path(item[0]).parts)),
    ]
    profile = []
    protect = {root}
    for name, mode in rules:
        path = root / relative(name)
        scope = "(subpath " + json.dumps(str(path), ensure_ascii=False) + ")"
        profile.append(
            f"({'allow' if readable(mode) else 'deny'} file-read-data {scope})"
        )
        profile.append(
            f"({'allow' if writeable_mode(mode) else 'deny'} file-write* {scope})"
        )
        # An exception must keep the same path identity, including its parents.
        if name:
            protect.update(p for p in path.parents if p.is_relative_to(root))
    for path in protect:
        profile.append(
            "(deny file-write-unlink (literal " + json.dumps(str(path), ensure_ascii=False) + "))"
        )
    for area in (".atlas-trash", ".atlas/trash", ".atlas/history", ".atlas/builds", ".atlas/tmp", ".atlas/project.id"):
        hidden = json.dumps(str(root / area), ensure_ascii=False)
        profile.append(f"(deny file-read* file-write* (subpath {hidden}))")
    return "".join(profile)


def can_run(binding, name):
    grants = policy(binding)
    return readable(effective(grants, name)) and effective(grants, "runs") == "write"


def check_folder(binding, expected):
    if expected is not None:
        require(expected == folder_key(binding), "课题文件夹已切换，请重新打开", 409)


def update(c, pid, p):
    from . import research_space as space

    b = space.binding(c, pid)
    check_folder(b, p.get("folder_key"))
    current = policy(b)
    require(p.get("revision") == current["revision"], "权限已更新，请重新载入", 409)
    path = relative(p.get("path", ""))
    mode = p.get("mode")
    require(mode in MODES or path and mode == "inherit", "请选择有效的文件权限")
    new = {
        **current,
        "rules": dict(current["rules"]),
        "revision": current["revision"] + 1,
    }
    if path:
        key = next((k for k in new["rules"] if canonical(k) == canonical(path)), path)
        if mode == "inherit":
            new["rules"].pop(key, None)
        else:
            require(space.path_for(c, pid, path).exists(), "文件不存在", 404)
            new["rules"][key] = mode
    else:
        new["default"] = mode
    set_setting(c, "research.project." + pid, {**b, "ai_files": new})
    return new


def snapshot_binding(c, snapshot):
    from .research_space import binding

    pid = snapshot.get("workspace_id")
    require(
        pid and snapshot.get("workspace_type") == "research", "请先打开一个课题", 409
    )
    b = binding(c, pid)
    require(
        not (
            snapshot.get("run_id")
            and "research_folder" not in snapshot
            and "folder_key" in b
        ),
        "课题文件夹已切换，请重新打开",
        409,
    )
    check_folder(b, snapshot.get("research_folder"))
    return b


def shared_exclusions(c, root):
    """Older versions kept project roots in the module's shared chat folder."""
    return [
        Path(row[0])
        for row in c.execute(
            "SELECT json_extract(value,'$.root') FROM settings WHERE key LIKE 'research.project.%'"
        )
        if row[0] and Path(row[0]).is_relative_to(root)
    ]
