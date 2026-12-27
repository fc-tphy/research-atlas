"""User grants for local paths, shared by interactive Atlas workspaces."""

import json
import os
import stat
import time
from pathlib import Path

from . import chat_approval
from . import research_access as access, research_space as space
from .store import AtlasError, NAMES, data_dir, db, dump, get, require, set_setting, sha, uid

TOOL = "use_local_path"
SCOPES = ("once", "conversation", "project", "permanent")
PREFIX = "research.access-grant."


def owner(snapshot):
    module, scope = snapshot["workspace_type"], snapshot.get("workspace_id") or ""
    if module == "research" and snapshot.get("research_folder"):
        return scope
    # A literature selection is a paper, not a new grant scope.
    return "@" + module + (":" + scope if scope and module in ("writing", "learning") else "")


def binding(c, pid):
    if not pid.startswith("@"):
        return space.binding(c, pid)
    module, _, scope = pid[1:].partition(":")
    require(module in NAMES and (not scope or module in ("writing", "learning")), "无效的模块", 404)
    if scope:
        get(c, scope, NAMES[module])
    return {"folder_key": pid, "module": module, "root": str(data_dir()),
            "ai_files": {"default": "none", "rules": {}, "revision": 0}}


def snapshot_binding(c, snapshot):
    require(snapshot.get("module_chat") and not snapshot.get("analysis_only"), "工具超出会话权限", 403)
    pid = owner(snapshot)
    from .approval_memory import conversation
    b = binding(c, pid) if pid.startswith("@") else access.snapshot_binding(c, snapshot)
    return {**b, "_conversation": conversation(c, snapshot.get("run_id"))}


def location(value):
    require(
        isinstance(value, str)
        and 0 < len(value) < 4096
        and not any(ord(ch) < 32 for ch in value),
        "请选择本地绝对路径",
    )
    path = Path(value).expanduser()
    require(path.is_absolute() and ".." not in path.parts, "请选择本地绝对路径")
    return path.resolve()


def external(path, binding):
    require(not path.is_relative_to(data_dir()), "该位置是 Atlas 内部资料")
    require(
        not path.is_relative_to(Path(binding["root"])), "课题内的位置请使用课题文件权限"
    )


def visible(c, pid, binding, *, manage=False):
    rows = c.execute(
        "SELECT value FROM settings WHERE key GLOB ? ORDER BY rowid", (PREFIX + "*",)
    )
    return [
        g
        for row in rows
        if ((g := json.loads(row[0]))["scope"] == "permanent"
            and (g.get("all_modules") or binding.get("module", "research") == "research"))
        or (g["project"] == pid and g["folder"] == access.folder_key(binding)
            and (g["scope"] != "conversation" or manage or
                 (g.get("conversation") and g["conversation"] == binding.get("_conversation"))))
    ]


def put(c, pid, binding, path, mode, duration, *, fixed=None, request="", all_modules=True, conversation=""):
    require(mode in access.MODES and duration in SCOPES, "权限设置无效")
    if duration == "conversation":
        require(conversation, "No active conversation", 409)
        binding = {**binding, "_conversation": conversation}
    external(path, binding)
    directory = path.is_dir()
    parent = path if directory else path.parent
    require(parent.is_dir(), "工作目录不存在", 404)
    info = parent.stat()
    shared = duration == "permanent" and all_modules
    existing = next(
        (
            g
            for g in visible(c, pid, binding)
            if duration != "once" and g["scope"] == duration and g["path"] == str(path)
            and bool(g.get("all_modules")) == shared
        ),
        None,
    )
    if existing and request and not fixed:
        mode = ("none", "read", "write_only", "write")[
            int(access.readable(mode) or access.readable(existing["mode"]))
            + 2
            * int(
                access.writeable_mode(mode) or access.writeable_mode(existing["mode"])
            )
        ]
    ident = fixed or (existing and existing["id"]) or uid("location")
    grant = {
        "id": ident,
        "path": str(path),
        "directory": directory,
        "anchor": [info.st_dev, info.st_ino],
        "mode": mode,
        "scope": duration,
        **({"conversation": conversation} if duration == "conversation" else {}),
        "all_modules": shared,
        "project": pid,
        "folder": access.folder_key(binding),
        "used": False,
        "request": request,
    }
    set_setting(c, PREFIX + ident, grant)
    return grant


def eligible(c, pid, binding, path, read, write, call_id, *, active_once=None):
    candidates = []
    for g in visible(c, pid, binding):
        base = Path(g["path"])
        if path != base and not (g["directory"] and path.is_relative_to(base)):
            continue
        if (g["used"] and g["id"] != active_once) or (
            g["scope"] == "once" and g["request"] and g["request"] != call_id
        ):
            continue
        candidates.append(g)
    if not candidates:
        return None
    # A specific file can override a containing directory. Project settings
    # override a permanent rule for the same path, and a one-off can override both.
    tier = lambda g: (
        len(Path(g["path"]).parts),
        {"permanent": 0, "project": 1, "conversation": 2, "once": 3}[g["scope"]],
    )
    priority = max(map(tier, candidates))
    for g in reversed(candidates):
        if (
            tier(g) != priority
            or (read and not access.readable(g["mode"]))
            or (write and not access.writeable_mode(g["mode"]))
        ):
            continue
        base = Path(g["path"])
        try:
            info = (base if g["directory"] else base.parent).stat()
        except OSError:
            continue
        if [info.st_dev, info.st_ino] == g["anchor"] and base.resolve() == base:
            return g
    return None


def decide(c, pid, binding, ident, duration, mode):
    row = c.execute(
        """SELECT a.request,r.conversation FROM approvals a JOIN runs r ON r.id=a.run
        WHERE a.id=? AND a.method=? AND a.decision IS NULL AND r.status IN ('running','waiting')""",
        (ident, TOOL),
    ).fetchone()
    require(row, "此授权请求已结束", 409)
    req = json.loads(row[0])
    require(
        req["project"] == pid and req["folder"] == access.folder_key(binding),
        "课题文件夹已切换，请重新打开",
        409,
    )
    if duration == "decline":
        decision = "decline"
    else:
        require(mode == req["mode"], "权限设置无效")
        p = location(req["path"])
        require(str(p) == req["path"], "保存位置已改变", 409)
        g = put(c, pid, binding, p, mode, duration, request=ident, conversation=row[1])
        decision = g["id"]
    c.execute("UPDATE approvals SET decision=? WHERE id=?", (decision, ident))


def request_details(method, payload):
    if method in (TOOL, "request_file_download", "website_access", "agent_action"):
        return payload
    return {
        k: v
        for k, v in {
            "path": payload.get("grantRoot") or payload.get("cwd"),
            "reason": payload.get("reason"),
            "command": payload.get("command"),
        }.items()
        if isinstance(v, str) and v
    }


def overview(c, pid, binding):
    from . import ai_permissions
    pending = []
    for row in c.execute(
        """SELECT a.id,a.method,a.request FROM approvals a JOIN runs r ON r.id=a.run
        WHERE a.method IN ('use_local_path','request_file_download','item/commandExecution/requestApproval',
        'item/fileChange/requestApproval') AND a.decision IS NULL
        AND r.status IN ('running','waiting') AND
        coalesce(json_extract(r.snapshot,'$.access_owner'),json_extract(r.snapshot,'$.workspace_id'))=?
        AND coalesce(json_extract(r.snapshot,'$.access_key'),json_extract(r.snapshot,'$.research_folder'))=?
        ORDER BY a.rowid""",
        (pid, access.folder_key(binding)),
    ):
        pending.append(
            {
                **request_details(row["method"], json.loads(row["request"])),
                "id": row["id"],
                "method": row["method"],
            }
        )
    locations = visible(c, pid, binding, manage=True)
    for g in locations:
        if g.get("conversation"):
            title = c.execute("SELECT title FROM conversations WHERE id=?", (g["conversation"],)).fetchone()
            if title:
                g["conversation_title"] = title[0]
    return {
        "locations": locations,
        "pending": pending,
        "chat_mode": ai_permissions.display(c)["chat_mode"],
        "ai_files": access.policy(binding),
    }


def use(snapshot, p, key, check, *, on_read=None):
    from . import assistant, formats, research_downloads

    pid = owner(snapshot)
    run = snapshot["run_id"]
    action = p.get("action")
    require(
        action in ("list", "read", "write", "mkdir", "download", "command"),
        "文件操作无效",
    )
    mode = (
        p.get("access")
        if action == "command"
        else "read"
        if action in ("list", "read")
        else "write_only"
    )
    require(mode in ("read", "write_only", "write"), "权限设置无效")
    reading, writing = access.readable(mode), access.writeable_mode(mode)
    require(
        snapshot["mode"] == "agent" or not writing and action != "command",
        "当前轮次为只读",
        403,
    )
    path = location(p.get("path"))
    ident = "local_" + sha(dump([run, key]).encode())[:32]
    request = {
        "path": str(path),
        "mode": mode,
        "action": action,
        "reason": str(p.get("reason", ""))[:500],
        "project": pid,
        "folder": pid if pid.startswith("@") else snapshot.get("research_folder"),
    }
    if action == "download":
        request["url"] = p.get("url")
        require(
            isinstance(request["url"], str) and request["url"].startswith("https://"),
            "请输入公开 HTTPS 下载地址",
        )
    if action == "command":
        command = p.get("command")
        require(
            isinstance(command, str) and 0 < len(command.strip()) <= 20000,
            "命令为空或过长",
        )
        request["command"] = command
    signature = sha(dump(p).encode())
    receipt = "location:" + ident

    def current(c):
        check(c)
        b = snapshot_binding(c, snapshot)
        require(path.resolve() == path, "保存位置已改变", 409)
        external(path, b)
        return b

    while True:
        with db(True) as c:
            binding = current(c)
            old = c.execute(
                "SELECT input_hash,result FROM receipts WHERE key=?", (receipt,)
            ).fetchone()
            if old:
                require(old[0] == signature, "同一操作的输入已改变", 409)
                return json.loads(old[1])
            pending = c.execute(
                "SELECT decision FROM approvals WHERE id=?", (ident,)
            ).fetchone()
            if pending and pending[0] in ("superseded", "cancelled"):
                return chat_approval.skipped()
            if pending and pending[0] == "decline":
                return {"status": "declined"}
            g = eligible(c, pid, binding, path, reading, writing, ident)
            if g:
                if g["scope"] == "once":
                    set_setting(c, PREFIX + g["id"], {**g, "used": True})
                c.execute(
                    "INSERT INTO receipts VALUES(?,?,?)",
                    (receipt, signature, dump({"status": "started"})),
                )
                if pending and not pending[0]:
                    c.execute(
                        "UPDATE approvals SET decision=? WHERE id=?", (g["id"], ident)
                    )
                break
            if not pending:
                if not request["reason"]:
                    original = c.execute(
                        "SELECT prompt FROM runs WHERE id=?", (run,)
                    ).fetchone()
                    if original and original[0]:
                        request["task"] = original[0][:320]
                c.execute(
                    "INSERT INTO approvals VALUES(?,?,?,?,NULL)",
                    (ident, run, TOOL, dump(request)),
                )
                assistant.event(
                    c,
                    run,
                    "approval",
                    {"id": ident, "method": TOOL, "request": request},
                )
            elif pending[0]:
                raise AtlasError("此授权请求已结束", 409)
        # Waiting for a person must leave the writer available to chat, notes and jobs.
        while True:
            time.sleep(0.3)
            chat_approval.poll(check, ident)
            with db() as c:
                binding = current(c)
                decision = c.execute(
                    "SELECT decision FROM approvals WHERE id=?", (ident,)
                ).fetchone()
                require(decision, "此授权请求已结束", 409)
                if decision[0] or eligible(
                    c, pid, binding, path, reading, writing, ident
                ):
                    break

    def recheck():
        with db() as c:
            binding = current(c)
            existing = eligible(
                c, pid, binding, path, reading, writing, ident, active_once=g["id"]
            )
            require(
                existing
                and all(
                    existing[k] == g[k]
                    for k in ("id", "scope", "path", "mode", "anchor")
                ),
                "此授权请求已结束",
                403,
            )

    result = {"status": "failed"}
    try:
        recheck()
        if action == "command":
            from . import chat_shell

            with db() as c:
                policy = command_profile(c, pid, current(c), path, mode, ident)

            def check_command():
                recheck()
                with db() as c:
                    require(
                        command_profile(c, pid, current(c), path, mode, ident)
                        == policy,
                        "此授权请求已结束",
                        403,
                    )

            result = chat_shell.execute(
                snapshot["workspace_type"],
                command,
                check_command,
                snapshot=snapshot,
                location_profile=policy,
                authorized_environment=path if reading else None,
            )
        elif action == "list":
            require(path.is_dir(), "工作目录不存在", 404)
            items = browse(path)
            with db() as c:
                binding = current(c)
                # Listing can show the names of write-only files, but exclude
                # entries explicitly hidden by a more specific rule.
                restricted = {v["path"] for v in visible(c, pid, binding)
                              if v["path"] != str(path) and not v["used"]}
                result = {"items": [
                    item for item in items if item["path"] not in restricted
                    or (allowed := eligible(c, pid, binding, Path(item["path"]), False, False, ident, active_once=g["id"]))
                    and allowed["mode"] != "none"
                ]}
        elif action == "read":
            page = max(0, int(p.get("section", 0)))
            offset = max(0, int(p.get("offset", 0)))
            parent_fd = open_directory(path.parent)
            try:
                fd = os.open(
                    path.name,
                    os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                    dir_fd=parent_fd,
                )
            finally:
                os.close(parent_fd)
            with os.fdopen(fd, "rb") as f:
                info = os.fstat(f.fileno())
                require(
                    stat.S_ISREG(info.st_mode) and (
                        on_read is not None or path.suffix.lower() == ".pdf" or info.st_size <= 100 * 1024**2
                    ),
                    "文件不存在或过大",
                )
                recheck()
                if on_read is not None:
                    result = on_read(f, recheck)
                    return result
                if path.suffix.lower() == ".pdf":
                    from pypdf import PdfReader

                    doc = PdfReader(f)
                    pages = len(doc.pages)
                    require(page < pages, "页码超出范围")
                    body = doc.pages[page].extract_text() or ""
                else:
                    contents = f.read()
                    require(
                        b"\0" not in contents[:4000], "二进制附件须用适合的工具读取"
                    )
                    body, pages = formats.text_bytes(contents), 1
            result = {
                "path": str(path),
                "section": page,
                "sections": pages,
                "text": body[offset : offset + 14000],
                "next_offset": offset + 14000 if offset + 14000 < len(body) else None,
            }
        elif action == "mkdir":
            parent_fd = open_directory(path.parent)
            try:
                recheck()
                try:
                    os.mkdir(path.name, dir_fd=parent_fd)
                except FileExistsError:
                    require(
                        stat.S_ISDIR(
                            os.stat(
                                path.name, dir_fd=parent_fd, follow_symlinks=False
                            ).st_mode
                        ),
                        "工作目录不存在",
                    )
            finally:
                os.close(parent_fd)
            result = {"status": "created", "path": str(path)}
        else:
            choice = {
                "path": str(path),
                "directory": research_downloads.identity(path.parent)[:2],
                "previous": research_downloads.identity(path),
            }
            if action == "write":
                require(isinstance(p.get("text"), str), "请输入文件内容")
                raw = p["text"].encode()
                require(len(raw) <= space.MAX_EDIT, "文件过大或不是文本")
            else:
                raw = None
            result = research_downloads.save(
                request.get("url"), choice, recheck, content=raw
            )
        recheck()
        if action == "mkdir" and not g["directory"] and g["path"] == str(path):
            info = path.stat()
            with db(True) as c:
                check(c)
                saved = next(
                    (v for v in visible(c, pid, current(c)) if v["id"] == g["id"]), None
                )
                if saved and saved["anchor"] == g["anchor"]:
                    set_setting(
                        c,
                        PREFIX + g["id"],
                        {
                            **saved,
                            "directory": True,
                            "anchor": [info.st_dev, info.st_ino],
                        },
                    )
        return result
    except OSError as exc:
        raise AtlasError(str(exc), 409) from exc
    finally:
        with db(True) as c:
            c.execute(
                "UPDATE receipts SET result=? WHERE key=?", (dump(result), receipt)
            )


def open_directory(path):
    """Open each component of an already canonical absolute path without following links."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(path.anchor, flags)
    try:
        for name in path.parts[1:]:
            child = os.open(name, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def browse(path):
    fd = open_directory(path)
    try:
        with os.scandir(fd) as entries:
            return sorted(
                [
                    {
                        "name": f.name,
                        "path": str(path / f.name),
                        "dir": f.is_dir(follow_symlinks=False),
                    }
                    for f in entries
                    if not f.is_symlink()
                    and not (path / f.name).is_relative_to(data_dir())
                ],
                key=lambda f: (not f["dir"], f["name"].casefold()),
            )
    finally:
        os.close(fd)


def command_profile(c, pid, binding, path, mode, call_id):
    """Grant only the named location to this invocation, with narrower child rules."""
    from .store import ROOT

    rules = [(path, mode)]
    nested = {}
    for g in visible(c, pid, binding):
        p = Path(g["path"])
        if (
            p == path
            or not p.is_relative_to(path)
            or g["used"]
            or (g["scope"] == "once" and g["request"] != call_id)
        ):
            continue
        if p not in nested or SCOPES.index(g["scope"]) < SCOPES.index(
            nested[p]["scope"]
        ):
            nested[p] = g
    rules.extend(
        (p, access.intersect(mode, g["mode"]))
        for p, g in sorted(nested.items(), key=lambda v: len(v[0].parts))
    )
    profile = []
    for p, mask in rules:
        scope = f"({'subpath' if p.is_dir() else 'literal'} {json.dumps(str(p), ensure_ascii=False)})"
        profile.append(
            f"({'allow' if access.readable(mask) else 'deny'} file-read-data {scope})"
        )
        profile.append(
            f"({'allow' if access.writeable_mode(mask) else 'deny'} file-write* {scope})"
        )
        # Keep a denied child rule from being bypassed by renaming a parent.
        for parent in (p, *p.parents):
            if parent.is_relative_to(path):
                profile.append(
                    f"(deny file-write-unlink (literal {json.dumps(str(parent), ensure_ascii=False)}))"
                )
    for internal in (data_dir(), ROOT):
        if internal.is_relative_to(path):
            profile.append(
                f"(deny file-write* file-read-data (subpath {json.dumps(str(internal), ensure_ascii=False)}))"
            )
    return "".join(profile)
