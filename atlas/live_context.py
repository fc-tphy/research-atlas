"""Read live editor and computation state only for a foreground Atlas chat.

The HTTP server owns the buffers, ptys and kernels. The model worker receives
small pages over a private, per-service loopback channel. No browser can supply
a command, file path, session token or kernel expression through this channel.
"""

import base64
import http.client
import json
import os
import re
import secrets
import struct
import threading
from collections import OrderedDict
from urllib.parse import urlencode

from . import ai_permissions
from .store import AtlasError, data_dir, db, require, sha

_key = secrets.token_urlsafe(32)
_parent = None
_lock = threading.Lock()
_buffers = OrderedDict()
_size = 0
MAX_BYTES = 64 * 1024**2
PAGE = 12000


def worker_env(port):
    return {"_ATLAS_LIVE_CONTEXT": f"{port}:{_key}"}


def connect_worker():
    global _parent
    channel = os.environ.pop("_ATLAS_LIVE_CONTEXT", "")
    if channel:
        port, key = channel.split(":", 1)
        _parent = int(port), key


def _put(run, kind, content):
    global _size
    token = sha(content)[:24]
    key = (data_dir(), run, kind, token)
    with _lock:
        for old in list(_buffers):
            if old == key or (kind in ("editor", "work", "ssh") and old[:3] == key[:3]):
                _size -= len(_buffers.pop(old))
        _buffers[key] = content
        _size += len(content)
        while _size > MAX_BYTES:
            _size -= len(_buffers.popitem(last=False)[1])
    return token


def _get(run, kind, token):
    with _lock:
        value = _buffers.get((data_dir(), run, kind, token))
    require(value is not None, "实时内容已失效，请重新发送消息。", 409)
    return value


def purge(run=None, kind=None):
    global _size
    with _lock:
        for key in list(_buffers):
            if key[0] == data_dir() and (not run or key[1] == run) and (not kind or key[2] == kind):
                _size -= len(_buffers.pop(key))


def discard_finished():
    with _lock:
        active = {key[1] for key in _buffers if key[0] == data_dir()}
    if active:
        with db() as c:
            for row in c.execute("SELECT id FROM runs WHERE status IN ('queued','running','waiting')"):
                active.discard(row[0])
        for run in active:
            purge(run)


def is_live_tool(name, args):
    if name == "read_atlas" and isinstance(args,dict):
        return args.get("kind") in ("current","note","research","writing")
    return name == "read_workspace_record" and isinstance(args, dict) and str(args.get("id", "")).startswith(
        ("current-screen:editor", "current-screen:terminal", "current-screen:variables", "current-screen:variable:",
         "current-screen:ssh", "current-screen:work", "current-screen:draft:", "current-screen:kernel:", "current-screen:run:")
    )


def capture(c, snapshot, raw, screen):
    run = snapshot.get("run_id")
    if not run or not snapshot.get("screen_client") or snapshot.get("analysis_only"):
        return
    module = snapshot["workspace_type"]
    if module in ("research", "writing") and screen.get("workspace", {}).get("id") != snapshot.get("workspace_id"):
        return
    flags = ai_permissions.defaults(c)
    live = {}
    file = screen.get("file", {})
    path = file.get("path") if module == "research" else file.get("name") if module == "writing" and screen.get("manuscript_version") else None
    draft = raw.get("editor_text")
    if module == "research" and raw.get("editor_folder") != screen.get("project_folder", {}).get("key"):
        draft = None
    if path and flags["share_editor"] and isinstance(draft, str):
        content = draft.encode()
        require(len(content) <= MAX_BYTES // 2, "未保存的正文过大，请保存后再试。", 413)
        live.update(editor="current-screen:editor", characters=len(draft),
                    version=_put(run, "editor", content))
    elif not isinstance(draft, str):
        purge(run, "editor")
    if module == "research" and screen.get("project_folder"):
        from . import work_context
        live["work"] = "current-screen:work"
        version = work_context.capture(c, snapshot["workspace_id"], run, raw, screen["project_folder"]["key"],
                                       flags["share_editor"])
        if version:
            live["work_version"] = version
        if flags["share_terminal"]:
            live["terminal"] = "current-screen:terminal"
        if flags["share_variables"] and path:
            live["variables"] = "current-screen:variables"
    if module == "research":
        from . import ssh_context
        ssh_context.capture(run, raw.get("ssh_views"), live, flags)
    # A frame is provided only for a user-initiated message, never by screen polling.
    frame = raw.get("desktop_png")
    if frame:
        require(isinstance(frame, str) and frame.startswith("data:image/png;base64,")
                and len(frame) <= 12_000_000, "共享画面无效", 422)
        try:
            png = base64.b64decode(frame.partition(",")[2], validate=True)
        except ValueError as exc:
            raise AtlasError("共享画面无效", 422) from exc
        require(len(png) >= 33 and png.startswith(b"\x89PNG\r\n\x1a\n") and png[12:16] == b"IHDR"
                and all(0 < x <= 2560 for x in struct.unpack(">II", png[16:24])), "共享画面无效", 422)
        live["desktop"] = _put(run, "desktop", png)
    if live:
        screen["live"] = live


def allowed(c, screen):
    if not screen or "live" not in screen:
        return screen
    flags = ai_permissions.defaults(c)
    live = dict(screen["live"])
    for key in ("editor", "terminal", "variables"):
        if not flags["share_" + key]:
            live.pop(key, None)
    if "editor" not in live:
        live.pop("version", None)
        live.pop("characters", None)
    return {**screen, "live": live}


def page(body, offset, name):
    chunk = body[offset:offset + PAGE]
    result = {"text": chunk, "offset": offset, "total": len(body)}
    if offset + len(chunk) < len(body):
        result["next"] = "current-screen:" + name + ":" + str(offset + len(chunk))
    return result


def redact(text):
    text = re.sub(r"(?i)\b((?:[\w-]*(?:token|password|passwd|secret|api[_-]?key)|authorization)\s*[=:]\s*)(?:bearer\s+)?[^\s]+", r"\1[redacted]", text)
    return re.sub(r"\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{15,}|github_pat_\w+|AIza[\w-]{28,})", "[redacted]", text)


def _local(c, s, resource):
    from . import chat_screen, research_access as access, research_terminal, work_context
    if resource.startswith("page:"):
        _, ident, token = resource.split(":", 2)
        run = s["run_id"]
        require(c.execute("""SELECT 1 FROM approvals WHERE id=? AND method='website_access'
                             AND run=? AND decision=?""", (ident, run, "page:" + token)).fetchone(),
                "此授权请求已结束", 409)
        return json.loads(_get(run, "page:" + ident, token))
    require(s.get("module_chat") and s.get("screen_client") and not s.get("analysis_only"), "仅限当前对话", 403)
    run = s["run_id"]
    if resource.startswith("exploration:"):
        from . import exploration_ai
        return {"text":exploration_ai.buffer(c,s,resource.partition(":")[2])}
    if resource.startswith("desktop:"):
        frame = _get(run, "desktop", resource.partition(":")[2])
        return {"png": base64.b64encode(frame).decode("ascii")}
    screen = chat_screen.current(c, s, full=True) or {}
    live = screen.get("live", {})
    parts = resource.split(":")
    kind = parts[0]
    if kind == "ssh":
        from . import ssh_context
        require(s["workspace_type"] == "research" and
                screen.get("workspace", {}).get("id") == s.get("workspace_id"), "仅限当前研究对话", 403)
        if not live.get("ssh_version") and len(parts) == 1:
            return {"servers": [], "active": None,
                    "message": "No SSH folders currently shared. Use atlas_ui read with filter SSH "
                               "to check the connection dialog or the Remote SSH button in Research."}
        require(live.get("ssh_version"), "此远程会话已关闭或未共享", 403)
        return ssh_context.read(run, live, parts, ai_permissions.defaults(c))
    if kind in ("editor", "terminal"):
        require(live.get(kind), "未共享此内容，请检查 AI 权限和当前文件。", 403)
    else:
        require(s["workspace_type"] == "research" and live.get("work") and
                screen.get("workspace", {}).get("id") == s["workspace_id"], "仅限当前课题", 403)
        binding = access.snapshot_binding(c, s)
        access.check_folder(binding, screen["project_folder"]["key"])
        return work_context.read(c, s, screen, binding, parts)
    require(len(parts) <= (3 if kind == "terminal" else 2)
            and all(re.fullmatch(r"[0-9]{1,9}", x) for x in parts[1:]), "位置超出范围")
    offset = int(parts[-1]) if len(parts) > 1 else 0
    if kind == "editor":
        body = _get(run, "editor", live["version"]).decode()
        return {"file": screen["file"], "unsaved": True, **page(body, offset, kind)}
    require(s["workspace_type"] == "research", "仅限当前课题", 403)
    binding = access.snapshot_binding(c, s)
    pid, folder = s["workspace_id"], access.folder_key(binding)
    require(folder == screen["project_folder"]["key"], "课题文件夹已切换，请重新打开", 409)
    require(access.visible(access.policy(binding), "", True), "未开放终端记录", 403)
    sessions = research_terminal.scrollback(pid, folder, binding)
    result = {"sessions": [{"index": i, "shell": label, "id": f"current-screen:terminal:{i}"}
                           for i, (label, _, _) in enumerate(sessions)]}
    if sessions:
        index = int(parts[1]) if len(parts) > 1 else 0
        require(index < len(sessions), "终端已关闭", 409)
        _, text, truncated = sessions[index]
        text = redact(text)
        start = offset if len(parts) > 2 else max(0, len(text) - 4000)
        result.update(index=index, truncated=truncated, **page(text, start, f"terminal:{index}"))
        if start:
            result["from_start"] = f"current-screen:terminal:{index}:0"
    return result


def serve(key, run, resource):
    require(key and secrets.compare_digest(key, _key), "仅限当前对话", 403)
    with db() as c:
        row = c.execute("SELECT snapshot FROM runs WHERE id=? AND status IN ('queued','running','waiting')", (run,)).fetchone()
        require(row, "仅限当前对话", 403)
        if resource.startswith("transfer-update:"):
            from .site_transfers import worker_progress
            return worker_progress(c, run, resource)
        if resource.startswith("authorized-secret:"):
            from .agent_authority import credential
            return credential(c, run, resource.partition(":")[2])
        if resource.startswith("authorized-page:"):
            from .web_access import saved_page
            return saved_page(c, run, resource.partition(":")[2])
        if resource.startswith("authorized-interface:"):
            from .atlas_controls import perform
            return perform(c, run, resource.partition(":")[2])
        if resource.startswith("authorized-browser:"):
            from .site_accounts import browse
            return browse(c, run, resource.partition(":")[2])
        return _local(c, json.loads(row[0]), resource)


def action_credential(c, snapshot, ident):
    if not _parent:
        from .agent_authority import credential
        return credential(c, snapshot["run_id"], ident)
    return _from_parent(snapshot, "authorized-secret:" + ident)


def authorized_page(c, snapshot, ident):
    if not _parent:
        from .web_access import saved_page
        return saved_page(c, snapshot["run_id"], ident)
    return _from_parent(snapshot, "authorized-page:" + ident)


def browser_action(c, snapshot, ident):
    if not _parent:
        from .site_accounts import browse
        return browse(c, snapshot["run_id"], ident)
    return _from_parent(snapshot, "authorized-browser:" + ident)


def interface_action(c, snapshot, ident):
    if not _parent:
        from .atlas_controls import perform
        return perform(c, snapshot["run_id"], ident)
    return _from_parent(snapshot, "authorized-interface:" + ident)


def read(c, snapshot, resource):
    require(not resource.startswith(("authorized-secret:", "authorized-browser:", "authorized-interface:", "authorized-page:", "transfer-update:")), "此内容不对模型开放", 403)
    if not _parent:
        return _local(c, snapshot, resource)
    return _from_parent(snapshot, resource)


def _from_parent(snapshot, resource):
    port, key = _parent
    timeout = None if resource.startswith(("authorized-browser:", "authorized-page:")) else 60 if resource.startswith("authorized-secret:") else 8
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        args = urlencode({"run": snapshot["run_id"], "resource": resource})
        connection.request("GET", "/api/v1/chat/live-context?" + args, headers={"X-Atlas-Live": key})
        response = connection.getresponse()
        data = json.loads(response.read())
        require(response.status == 200, data.get("detail", "实时内容已失效，请重新发送消息。"), response.status)
        return data
    except (OSError, ValueError, http.client.HTTPException) as exc:
        raise AtlasError("实时内容已失效，请重新发送消息。", 409) from exc
    finally:
        connection.close()


def frame(snapshot, screen=None):
    token = (screen or snapshot.get("screen") or {}).get("live", {}).get("desktop")
    if token:
        with db() as c:
            return read(c, snapshot, "desktop:" + token)["png"]
