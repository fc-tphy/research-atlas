"""Module-wide conversation and attachment endpoints used by the Codex panel."""

import asyncio
import base64
import json
from threading import Event

from fastapi import Request, Response
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse

from . import (
    assistant,
    themes,
    theme_assets,
    chat_models,
    chat_questions,
    chat_recovery,
    chat_screen,
    chat_sessions,
    chat_steering,
    chat_transcript,
    chat_usage,
    cli_setup,
    connection_usage,
    connection_protocols,
    jobs,
    model_connections,
    module_chat,
)
from .http_commands import AtlasRouter
from .store import AtlasError, data_path, db, dump, require, set_setting, setting, sha

router = AtlasRouter(prefix="/api/v1/chat")


@router.get("/live-context", include_in_schema=False)
def read_live_context(request: Request, run: str, resource: str):
    from . import live_context
    result = live_context.serve(request.headers.get("x-atlas-live", ""), run, resource)
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@router.get("/usage")
def usage(refresh: bool = False, connection: str = "api"):
    from . import budget

    with db() as c:
        saved = setting(c, "chat.cli_limits", {})
        conn = model_connections.definition(c, connection)
        meter = budget.summary(c, prefix=budget.month_prefix(connection))
    result = {"cli": saved, "connection": connection, "api_model": conn.get("model") or "", "api_month": meter}
    if refresh and connection in ("api", "codex"):
        base = data_path("runtime/usage")
        base.mkdir(parents=True, exist_ok=True)
        try:
            rpc = assistant.RPC(base, "account-usage")
            try:
                rpc.init()
                raw = rpc.request("account/rateLimits/read", {})
            finally:
                rpc.close()
            with db(True) as c:
                result["cli"] = chat_usage.save_limits(c, raw)
        except (assistant.AtlasError, OSError) as e:
            result["error"] = str(e)[:400]
    return result


@router.get("/connections")
def connections(workspace: str = ""):
    with db() as c:
        return model_connections.listing(c, workspace)


@router.get("/network")
def model_network_settings():
    from . import model_network

    with db() as c:
        return model_network.describe(c)


@router.put("/network")
async def repair_model_network(p: dict):
    from . import model_network

    return await model_network.update(p)


@router.put("/protocols/probe")
async def probe_protocols(p: dict):
    if p.get("kind") == "cli":
        return {"items": await asyncio.to_thread(connection_protocols.cli_protocols, p.get("command"))}
    require(p.get("kind") == "api", "模型协议无效")
    try:
        return {"items": await asyncio.wait_for(connection_protocols.api_protocols(p.get("url")), 8)}
    except asyncio.TimeoutError:
        return {"items": []}


@router.get("/local-clis")
def local_clis():
    with db() as c:
        return model_connections.local_clis(c)


def _cli_models(conn, check=None):
    return connection_protocols.cli_models(conn, check)


def _test_cli(target, check, sign_in):
    try:
        if sign_in:
            from . import provider_cli
            if provider_cli.is_agy(target) or target["protocol"] == "gemini-cli":
                require(not target.get("cli_profile"), "不支持此 CLI")
                return provider_cli.discover(target, check, sign_in=True)
            connection_protocols.login(target, check)
        return _cli_models(target, check)
    except (OSError, KeyError, ValueError, TypeError, AttributeError) as exc:
        raise assistant.AtlasError("无法连接，请检查 CLI 协议、程序路径和登录状态", 424) from exc


def check_manual_cli(p, check=lambda: None):
    with db() as c:
        old, target = cli_setup.candidate(c, p)
        replacing = bool(old and model_connections.registered(c, old)
                         and model_connections.cli_program(old) != target["cli_path"])
    stamp = cli_setup.fingerprint(target)
    items = _test_cli(target, check, p.get("sign_in") is True)
    check()
    return {**cli_setup.remember(old, target, stamp, items), "replacing": replacing}


def sign_in_saved_cli(ident, check):
    import time
    with db() as c:
        conn = model_connections.definition(c, ident)
        require(conn["protocol"] in model_connections.CLI_PROTOCOLS and
                model_connections.registered(c, conn), "请先连接此 CLI", 409)
        command = model_connections.cli_program(conn)
    require(command, "请先安装并登录此 CLI", 424)
    target = {**conn, "cli_path": command}
    stamp = cli_setup.fingerprint(target)
    items = _test_cli(target, check, True)
    check()
    require(cli_setup.fingerprint(target) == stamp, "CLI 路径已变化，请重新检测", 409)
    with db(True) as c:
        require(model_connections.definition(c, ident) == conn, "模型连接已更改，请重试", 409)
        model_connections.remember_catalog(c, ident, items, time.time())
        return model_connections.status(c, model_connections.definition(c, ident))


async def _watch_cli(request, action, value):
    # A program with the wrong protocol can wait on stdin indefinitely.
    # Closing the picker or cancelling the test stops it without a time limit.
    cancelled = Event()

    def check():
        require(not cancelled.is_set(), "已取消", 499)

    async def watch_client():
        while (await request.receive())["type"] != "http.disconnect":
            pass
        cancelled.set()

    watcher = asyncio.create_task(watch_client())
    try:
        return await asyncio.to_thread(action, value, check)
    finally:
        cancelled.set()
        watcher.cancel()
        await asyncio.gather(watcher, return_exceptions=True)


@router.put("/local-clis/manual/test")
async def test_manual_cli(p: dict, request: Request):
    return await _watch_cli(request, check_manual_cli, p)


@router.put("/connections/{ident}/login")
async def login_saved_cli(ident: str, request: Request):
    return await _watch_cli(request, sign_in_saved_cli, ident)


@router.put("/local-clis/manual/add")
def add_manual_cli(p: dict):
    with db(True) as c:
        return cli_setup.add(c, p)


@router.put("/local-clis/{ident}")
def connect_cli(ident: str, p: dict):
    connected = p.get("connected")
    require(type(connected) is bool, "不支持此 CLI")
    with db() as c:
        conn = model_connections.definition(c, ident)
        require(conn["protocol"] in model_connections.CLI_PROTOCOLS, "不支持此 CLI")
        if connected and model_connections.registered(c, conn):
            return model_connections.status(c, conn)
    items = None
    if connected:
        binary = model_connections.cli_program(conn)
        require(binary, "请先安装并登录此 CLI", 424)
        # A path from the client is only a consistency check, never an executable argument.
        require(p.get("path", binary) == binary, "CLI 路径已变化，请重新检测", 409)
        try:
            items = _cli_models(conn)
        except OSError as exc:
            raise assistant.AtlasError("无法启动此 CLI，请检查安装和登录状态", 424) from exc
    with db(True) as c:
        return model_connections.set_cli_connection(c, conn, connected, items)


@router.put("/connections/module/{workspace}")
def choose_connection(workspace: str, p: dict):
    with db(True) as c:
        return model_connections.select(c, workspace, p.get("connection"))


@router.put("/connections/{ident}/model-efforts")
def inspect_model_efforts(ident: str, p: dict):
    """Check a visible batch without adding models or changing the user's selection."""
    import time
    from . import model_efforts, provider_api

    names = p.get("models")
    validate = p.get("validate") is True
    require(isinstance(names, list) and 0 < len(names) <= (1 if validate else 8)
            and all(isinstance(n, str) for n in names), "模型名称无效")
    key = model_connections.catalog_key(ident)
    with db() as c:
        conn = model_connections.definition(c, ident)
        require(conn["protocol"] in model_connections.PROTOCOLS and not conn.get("disconnected")
                and conn["url"] == p.get("url"), "模型连接已更改，请重试", 409)
        cached = setting(c, key, {})
    before = {m["id"]: m for m in cached.get("items", [])}
    require(all(n in before for n in names), "模型名称无效")
    now = time.time()
    selected = []
    for name in dict.fromkeys(names):
        entry = dict(before[name])
        if model_efforts.repair_cached_controls(conn, entry) or (
                entry.get("effort_source") not in ("provider", "manual")
                and (validate or now - entry.get("effort_checked_at", 0) > 86400)):
            selected.append(entry)
    if not selected:
        return {"changed": False}
    provider_api.detect_efforts(conn, selected, [m["id"] for m in selected], validate=validate)
    with db(True) as c:
        current = model_connections.definition(c, ident)
        latest = setting(c, key, {})
        if (not model_connections.same_endpoint(current, conn)
                or latest.get("time") != cached.get("time") or current.get("disconnected")):
            return {"changed": False}
        entries = {m["id"]: m for m in latest.get("items", [])}
        changed = False
        active_changed = False
        enabled = current.get("enabled_models")
        for item in selected:
            name = item["id"]
            if entries.get(name) != before[name]:
                continue
            if any(item.get(k) != before[name].get(k) for k in model_efforts.FIELDS):
                changed = True
                active_changed |= enabled is None or name in enabled
            entries[name] = {**item, "effort_checked_at": now}
        # Only enabled model changes can affect chat and scheduled jobs.
        if active_changed and not latest.get("failed"):
            model_connections.remember_catalog(c, ident, list(entries.values()), latest.get("time", 0))
        else:
            set_setting(c, key, {**latest, "items": list(entries.values())})
    return {"changed": changed}


@router.put("/connections/{ident}")
def save_connection(ident: str, p: dict):
    from . import ai_permissions, provider_api

    name = p.get("model_id")
    checked = None
    if p.get("model_action") == "add" and name and ai_permissions.valid_model(name) and not p.get("efforts"):
        key = model_connections.catalog_key(ident)
        with db() as c:
            conn = model_connections.definition(c, ident)
            require(p.get("url", conn["url"]) == conn["url"], "模型连接已更改，请重试", 409)
            cached = setting(c, key, {})
        if conn["protocol"] in model_connections.PROTOCOLS:
            # Do not hold a database transaction over network I/O.
            candidates = [m.copy() for m in cached.get("items", []) if m["id"] == name]
            details = provider_api.detect_efforts(conn, candidates, [name], validate=True)
            if details:
                checked = details[0]
    with db(True) as c:
        if checked:
            latest = setting(c, key, {})
            current = model_connections.definition(c, ident)
            require(model_connections.same_endpoint(current, conn)
                    and latest.get("time") == cached.get("time") and not current.get("disconnected"),
                    "模型连接已更改，请重试", 409)
            entries = {item["id"]: item for item in latest.get("items", [])}
            if entries.get(name, {}).get("effort_source") != "provider":
                entries[name] = checked
            set_setting(c, key, {**latest, "items": list(entries.values())})
        return model_connections.save(c, ident, p)


@router.delete("/connections/{ident}")
def remove_connection(ident: str):
    with db(True) as c:
        return model_connections.remove(c, ident)


@router.get("/connections/{ident}/usage")
def connection_meter(ident: str):
    with db() as c:
        return connection_usage.panel(c, model_connections.definition(c, ident))


@router.put("/connections/{ident}/usage")
def connection_limit(ident: str, p: dict):
    with db(True) as c:
        return connection_usage.save(c, model_connections.definition(c, ident), p)


@router.get("/models")
def models(cached_only: bool = False, workspace: str = "", connection: str = "codex", refresh: bool = False, manage: bool = False):
    import time

    if workspace:
        module_chat.workspace(workspace)
    with db() as c:
        conn = model_connections.definition(c, connection)
        if conn.get("disconnected"):
            # An open picker can re-read its previous connection while a disconnect propagates.
            require(not refresh, "请先连接此 CLI", 409)
            return {"items": [], "candidates": [], "default": "", "effort": "", "fresh": False}
        result = model_connections.catalog(c, conn, manage)
        defaults = setting(c, "chat.model_defaults." + workspace, {}) if workspace and connection == "codex" else {}
    if not cached_only and (refresh or not result["fresh"]):
        try:
            if connection == "codex" and not (refresh and manage):
                base = data_path("runtime/model-list")
                base.mkdir(parents=True, exist_ok=True)
                rpc = assistant.RPC(base, "model-list", cli_path=conn.get("cli_path", ""))
                try:
                    rpc.init()
                    chat_models.refresh(rpc)
                finally:
                    rpc.close()
            else:
                from . import provider_api

                items = provider_api.discover(conn)
                enabled = conn.get("enabled_models", [conn["model"], *conn.get("extra_models", [])])
                provider_api.detect_efforts(conn, items, enabled, validate=refresh)
                with db(True) as c:
                    require(model_connections.definition(c, connection) == conn, "模型连接已更改，请重试", 409)
                    model_connections.remember_catalog(c, connection, items, time.time())
        except Exception:
            # Keep the last usable list. Do not persist provider errors or credentials.
            with db(True) as c:
                if model_connections.definition(c, connection) == conn:
                    key = model_connections.catalog_key(connection)
                    set_setting(c, key, {**setting(c, key, {}), "failed": True})
            raise
        with db() as c:
            result = model_connections.catalog(c, model_connections.definition(c, connection), manage)
    return {**result, "effort": defaults.get("model_reasoning_effort", "")}


@router.get("/{name}/conversations")
def history(name: str, q: str = "", archived: bool = False, offset: int = 0):
    with db() as c:
        return module_chat.history(c, name, q, archived, offset)


def _current(c, name):
    module_chat.workspace(name)
    cid = setting(c, "chat.active." + name, "")
    if cid:
        try:
            session = module_chat.state(c, name, cid)
        except AtlasError as error:
            if error.status != 404:
                raise
        else:
            if not session["archived"]:
                return session
    return None


@router.get("/{name}/active-conversation")
def active_conversation(name: str):
    """Restore a current chat without ranking history or persisting another draft receipt."""
    with db() as c:
        if not c.in_transaction:
            c.execute("BEGIN")
        return _current(c, name)


@router.post("/{name}/conversations")
def create(name: str, p: dict):
    with db(True) as c:
        module_chat.workspace(name)
        if p.get("initial"):
            current = _current(c, name)
            if current:
                return current
            history = module_chat.history(c, name)
            if history["items"]:
                return module_chat.edit_chat(c, name, history["items"][0]["id"], {"select": True})
        cid = assistant.conversation(c, name, "")
        return module_chat.edit_chat(c, name, cid, {"select": True})


@router.get("/{name}/conversations/{cid}")
def chat(name: str, cid: str):
    with db() as c:
        return module_chat.state(c, name, cid)


@router.patch("/{name}/conversations/{cid}")
def edit(name: str, cid: str, p: dict):
    with db(True) as c:
        return module_chat.edit_chat(c, name, cid, p)


@router.delete("/{name}/conversations/{cid}")
def delete_conversation(name: str, cid: str):
    with db(True) as c:
        return module_chat.delete_chat(c, name, cid)


@router.post("/{name}/files")
def attach(name: str, p: dict):
    raw = p.get("base64", "")
    require(isinstance(raw, str) and len(raw) <= 67_108_864, "附件过大")
    try:
        content = base64.b64decode(raw, validate=True)
    except ValueError:
        require(False, "附件数据无效")
    return module_chat.upload_file(name, p["name"], content, scope=p.get("scope_id") or "")


@router.get("/{name}/files")
def download(name: str, path: str):
    f = module_chat.file_path(name, path)
    require(f.is_file(), "文件不存在", 404)
    return FileResponse(
        f,
        filename=f.name,
        media_type="application/octet-stream",
        headers={"X-Content-Type-Options": "nosniff"},
    )


@router.get("/{name}/conversations/{cid}/turns/{run}/selection")
def sent_region(name: str, cid: str, run: str, index: int, steer: str = ""):
    with db() as c:
        module_chat.chat(c, name, cid)
        row = c.execute("SELECT snapshot FROM runs WHERE conversation=? AND id=?", (cid,run)).fetchone()
        require(row, "Message not found",404)
        if steer:
            row = c.execute("SELECT payload FROM turn_steers WHERE id=? AND run=?", (steer,run)).fetchone()
            require(row, "Message not found",404)
            snap = json.loads(row[0]).get("context") or {}
        else:
            snap = json.loads(row[0])
        images = list(module_chat.selection_images(snap))
        require(0 <= index < len(images), "Image not found",404)
        path, pic = images[index]
        require(path.is_file(), "Image unavailable",404)
        raw = path.read_bytes()
        require(sha(raw)==pic["sha256"], "Image changed",409)
        return Response(raw, media_type="image/png", headers={"Cache-Control":"private, no-store"})


@router.post("/{name}/conversations/{cid}/turns/{run}/file-action")
def reply_file_action(name: str, cid: str, run: str, p: dict):
    """Resolve against the original turn, including when another project is open."""
    from . import desktop, native_host, project_attachments

    action = p.get("action")
    require(action in ("locate", "reveal", "quickLook", "defaultApp") and isinstance(p.get("path"), str),
            "Invalid file action", 422)
    with db() as c:
        f = module_chat.linked_file(c, name, cid, run, p["path"])
        if action == "locate":
            snap = json.loads(c.execute("SELECT snapshot FROM runs WHERE id=? AND conversation=?",
                                        (run, cid)).fetchone()[0])
            owner = snap.get("workspace_id")
            result = {"path": str(f), "module": name}
            if owner and (name == "writing" or (name == "research" and snap.get("research_folder"))
                          or (name == "learning" and snap.get("exploration"))):
                root, _ = project_attachments.directory(c, name, owner, snap)
                if f.is_relative_to(root):
                    result.update(owner=owner, relative=f.relative_to(root).as_posix())
            return result
    if action == "reveal":
        return {"revealed": desktop.reveal_file(f)}
    require(f.is_file() and not f.is_symlink(), "File unavailable", 404)
    if action == "defaultApp":
        require(f.suffix.lower() in {".pdf", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"},
                "Unsupported file type", 422)
        require(native_host.call("documentOpen", path=str(f)), "Could not open document", 503)
        return {"opened": True}
    require(native_host.call("quickLook", path=str(f), filename=f.name), "File unavailable", 404)
    return {"preview": True}


@router.get("/{name}/conversations/{cid}/turns/{run}/file")
def reply_file(name: str, cid: str, run: str, path: str):
    from fastapi.responses import PlainTextResponse
    from .store import AtlasError, preferences

    headers = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
               "Cross-Origin-Resource-Policy": "same-origin"}
    with db() as c:
        try:
            f = module_chat.linked_file(c, name, cid, run, path)
        except (AtlasError, OSError) as error:
            status = error.status if isinstance(error, AtlasError) else 404
            zh = preferences(c)["language"] == "zh"
            if status == 404:
                text = "原消息或文件已移动或删除。" if zh else "The original message or file was moved or deleted."
            elif status == 409:
                text = ("文件或项目已变更，无法确认原始预览。请从项目目录打开原文件。" if zh else
                        "The file or project changed. Open the original file from the project folder.")
            else:
                text = ("这个链接不在原对话可访问的项目范围内。" if zh else
                        "This link is outside the original conversation's accessible project.")
            return PlainTextResponse(text, status_code=status, headers=headers)
    # Standalone previews can draw their embedded images and export a PNG,
    # but have an opaque origin, no Atlas storage and no network access.
    media = {
        ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
        ".gif": "image/gif", ".avif": "image/avif", ".pdf": "application/pdf",
        ".txt": "text/plain", ".md": "text/plain", ".html": "text/html", ".htm": "text/html",
    }.get(f.suffix.lower())
    if media == "text/html":
        headers["Content-Security-Policy"] = (
            "sandbox allow-scripts allow-downloads; default-src 'none'; "
            "script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; "
            "font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
        )
    return FileResponse(f, filename=f.name, headers=headers, media_type=media or "application/octet-stream",
                        content_disposition_type="inline" if media else "attachment")


def history_revision(c, cid):
    """Fingerprint settled turns without loading their snapshots, passages or receipts."""
    state = [tuple(r) for r in c.execute(
        """SELECT id,status,ended,(SELECT max(cursor) FROM events WHERE run=r.id)
           FROM runs r WHERE conversation=? ORDER BY r.created,r.rowid""", (cid,)
    )]
    if any(row[1] in ("queued", "running", "waiting") for row in state):
        return ""
    changes = [tuple(r) for r in c.execute(
        """SELECT id,status FROM changes WHERE run IN
           (SELECT id FROM runs WHERE conversation=?) ORDER BY rowid""", (cid,)
    )] if state else []
    # The visible provider name can change without a new message.
    labels = [tuple(r) for r in c.execute(
        """SELECT key,value FROM settings WHERE key IN ('model.connections','chat.models')
           OR key GLOB 'model.catalog.*' ORDER BY key"""
    )] if state else []
    # Refresh already-open transcripts when the presentation of stored replies changes.
    return sha(dump([3, cid, state, changes, labels]).encode())


@router.get("/{name}/conversations/{cid}/turns")
def turns(name: str, cid: str, live: str = "", sync: str = "", response: Response = None):
    with db() as c:
        if (sync or live) and not c.in_transaction:
            # The revision and the returned rows must describe the same SQLite snapshot.
            c.execute("BEGIN")
        module_chat.chat(c, name, cid)
        if sync and not live:
            revision = history_revision(c, cid)
            if response is not None:
                response.headers["X-Atlas-History"] = revision
            if revision and sync == revision:
                return {"unchanged": True}
        rows = []
        theme_contexts = {}
        thread_totals = {}
        scope = "r.conversation=?"
        args = [cid]
        if live:
            scope += " AND r.id=? AND r.status IN ('queued','running','waiting')"
            args.append(live)
        fork_parents = dict(c.execute(
            f"""SELECT e.run,json_extract(e.data,'$.previous_thread')
                FROM runs r JOIN events e ON e.run=r.id
                WHERE {scope} AND e.type='continuity' AND json_extract(e.data,'$.history')='fork'""",
            args,
        ))
        # Load receipts once for the requested conversation, including the live-turn scope.
        # Older libraries have no index on changes.run.
        receipts = {}
        for change in c.execute(
            f"""SELECT run,id,kind,status,substr(diff,1,10000) diff FROM changes
                WHERE run IN (SELECT r.id FROM runs r WHERE {scope})
                AND (kind<>'directory' OR after<>'[]') ORDER BY created,rowid""", args
        ):
            entry = dict(change)
            receipts.setdefault(entry.pop("run"), []).append(entry)
        labels = {}
        for row in c.execute(
            f"""SELECT r.rowid,r.id,r.prompt,r.answer,r.status,r.backend,r.thread,r.usage,r.created,r.error,r.snapshot
                FROM runs r WHERE {scope} ORDER BY r.created,r.rowid""", args
        ):
            r = dict(row)
            rowid = r.pop("rowid")
            s = json.loads(r.pop("snapshot"))
            answer = r["answer"] or ""
            r["snapshot"] = {
                "anchor_ids": s.get("anchor_ids", []),
                "current_object_id": s.get("current_object_id"),
                "anchors": s.get("anchors", {}),
                "resources": {
                    k: {"kind": v["kind"], "title": v["title"]}
                    for k, v in s["resources"].items()
                },
                "passages": {
                    k: [
                        {"id": p["id"], "asset": p.get("asset"), "page": p.get("page")}
                        for p in v
                        if p["id"] in answer
                    ]
                    for k, v in s.get("passages", {}).items()
                },
            }
            r.update(
                activity=[],
                files=[],
                changes=[],
                stream="",
                sent_files=s.get("initial_workspace_files", s.get("workspace_files", [])),
                sent_text=s.get("initial_selection", s.get("selection", "")),
                crops=sum(1 for _ in module_chat.selection_images(s, r["id"])),
                originals=s.get(
                    "initial_library_sources", s.get("library_sources", [])
                ),
            )
            r["steers"] = []
            boundaries = []
            if s.get("message_quotes"):
                r["message_quotes"] = s["message_quotes"]
            for msg in c.execute(
                "SELECT id,prompt,state,reason,payload,created FROM turn_steers WHERE run=? ORDER BY rowid",
                (r["id"],),
            ):
                payload = json.loads(msg["payload"])
                boundaries.append((msg["id"], payload.get("after_cursor"), msg["created"]))
                r["steers"].append(
                    {
                        **{k: msg[k] for k in ("id", "prompt", "state", "reason")},
                        **({"deferred_approval": True} if payload.get("deferred_approval") else {}),
                        "originals": payload["library_sources"],
                        "files": payload["workspace_files"],
                        "sent_text": (payload.get("context") or {}).get("selection",""),
                        "crops": sum(1 for _ in module_chat.selection_images(payload.get("context") or {})),
                        **({"message_quotes": payload["message_quotes"]} if payload.get("message_quotes") else {}),
                    }
                )
            active = r["status"] in ("running", "queued", "waiting")
            if active and s.get("screen_client"):
                r["screen_client"] = s["screen_client"]
            if s.get("module_chat") and r["backend"] == "codex" and r["prompt"].strip() == "/compact":
                r["operation"] = "compact"
            if active:
                # Completed message boundaries separate progress updates from the live reply.
                raw_stream = r["stream"] = chat_recovery.last_progress(c, r["id"])
                if s.get("module_chat"):
                    stage = c.execute(
                        """SELECT CASE WHEN type='text' THEN 'replying' ELSE json_extract(data,'$.phase') END,
                                  created, json_extract(data,'$.since'), json_extract(data,'$.tool')
                           FROM events WHERE run=? AND type IN ('chat_phase','text')
                           ORDER BY cursor DESC LIMIT 1""",
                        (r["id"],),
                    ).fetchone()
                    r["phase"] = stage[0] if stage else "replying" if r["stream"] else "preparing"
                    if stage:
                        r["signal_at"] = stage[1]
                        r["phase_since"] = stage[2] or stage[1]
                        if stage[3]:
                            r["active_tool"] = stage[3]
                if r["status"] == "queued":
                    r["phase"] = "chat_capacity" if jobs.chat_at_capacity(c, r["id"]) else "preparing"
            if r["status"] in chat_recovery.INTERRUPTED:
                from . import provider_stream
                if provider_stream.output_limit(r.get("error")):
                    r["error"] = provider_stream.OUTPUT_LIMIT
                r["partial"] = chat_recovery.last_progress(c, r["id"])
                if not s.get("module_chat"):
                    job = c.execute(
                        "SELECT id FROM jobs WHERE idem=?", ("agent:" + r["id"],)
                    ).fetchone()
                    if job:
                        r["retry_job"] = job[0]
            if r["backend"] == "codex":
                last = c.execute(
                    "SELECT data FROM events WHERE run=? AND type='usage' ORDER BY cursor DESC LIMIT 1",
                    (r["id"],),
                ).fetchone()
                r["usage"] = last[0] if last else r["usage"]
            if r["backend"] == "api":
                bill = c.execute(
                    "SELECT data FROM events WHERE run=? AND type='api_cost' ORDER BY cursor DESC LIMIT 1",
                    (r["id"],),
                ).fetchone()
                if bill:
                    r["cost"] = json.loads(bill[0])
                else:
                    ledger = c.execute(
                        "SELECT value FROM settings WHERE key GLOB ?",
                        ("api_cost:*:" + r["id"],),
                    ).fetchone()
                    if ledger:
                        legacy = json.loads(ledger[0])
                        if legacy["status"] == "metered":
                            r["cost"] = {**legacy, "usd": legacy["amount"] / 1_000_000}
            r["usage"] = json.loads(r["usage"]) if r["usage"] else None
            if r["backend"] == "codex" and r["thread"]:
                total = chat_usage.token_counts((r["usage"] or {}).get("total"))
                parent = fork_parents.get(r["id"])
                previous = thread_totals.get(parent) if parent else thread_totals.get(r["thread"], {})
                if live and total:
                    # The response omits older turns. Read just the previous native counter
                    # so the collapsed usage details agree with a full history snapshot.
                    prior = c.execute(
                        """SELECT coalesce((SELECT data FROM events WHERE run=p.id AND type='usage'
                                            ORDER BY cursor DESC LIMIT 1),p.usage)
                           FROM runs p WHERE p.conversation=? AND p.backend='codex' AND p.thread=?
                           AND (p.created,p.rowid)<(?,?) ORDER BY p.created DESC,p.rowid DESC LIMIT 1""",
                        (cid, parent or r["thread"], r["created"], rowid),
                    ).fetchone()
                    if prior:
                        previous = chat_usage.token_counts((json.loads(prior[0] or "{}") or {}).get("total")) or None
                if total and previous is not None:
                    delta = chat_usage.counter_delta(total, previous)
                    if delta:
                        r["turn_usage"] = delta
                thread_totals[r["thread"]] = total or None
            from .operation_status import annotate
            failures = {}
            # Large search/job receipts are fetched by cursor only when opened.
            sql = """SELECT cursor,type, CASE WHEN type='tool' AND json_extract(data,'$.name')='workspace_job'
                AND json_extract(data,'$.receipt.status') IN ('queued','running')
                THEN json_object('name','workspace_job','job',json_extract(data,'$.receipt.id'),
                                 'stage',json_extract(data,'$.receipt.stage'),'status',json_extract(data,'$.receipt.status'))
                WHEN type='tool' AND
                coalesce(json_extract(data,'$.receipt.service'),'') <> 'browser' AND
                json_extract(data,'$.name') NOT IN ('run_workspace_command','list_workspace_files','open_workspace_item',
                    'create_workspace_record','git_workspace','forge_request','online_request','site_browser','atlas_ui') AND
                json_type(data,'$.receipt.open') IS NULL AND
                (json_extract(data,'$.name') <> 'import_workspace_file' OR
                    coalesce(json_array_length(data,'$.receipt.items'),0) <> 1) AND
                json_extract(data,'$.receipt.exit_code') IS NULL AND
                coalesce(json_extract(data,'$.receipt.status'),'') NOT IN ('declined','failed','error','started') AND
                coalesce(json_extract(data,'$.receipt.status'),'') <> 'needs_attachment'
                THEN json_object('name',json_extract(data,'$.name')) ELSE data END AS data
                FROM events WHERE run=? AND (type IN ('tool','tool_error','approval','model','continuity','reply_delivery','message')
                OR (? AND type='diagnostic')) ORDER BY cursor"""
            job_checks = {}
            public = []
            for e in c.execute(sql, (r["id"], active)):
                d = json.loads(e["data"])
                kind = e["type"]
                if kind == "message":
                    if d.get("text"):
                        job_checks.clear()
                        public.append((e["cursor"], d))
                    continue
                if kind == "model":
                    r["model"] = d.get("model") or s.get("model")
                    r["effort"] = d.get("reasoningEffort") or s.get("effort")
                    continue
                if kind == "reply_delivery":
                    r["single_reply"] = bool(d.get("single"))
                    continue
                if kind == "diagnostic":
                    r["progress"] = d.get("message", "")
                    continue
                entry = {
                    "cursor": e["cursor"],
                    "kind": kind,
                    "name": d.get("name") or d.get("method") or kind,
                }
                if d.get("job"):
                    state = (d["job"], d["status"], d["stage"])
                    if state in job_checks:
                        previous = job_checks[state]
                        previous["count"] = previous.get("count", 1) + 1
                        continue
                    job_checks[state] = entry
                if isinstance(d.get("command"), str) and d["command"]:
                    entry["command"] = d["command"]
                if kind == "tool_error":
                    entry["error"] = d.get("message")
                if kind == "approval":
                    approval = c.execute(
                        "SELECT decision FROM approvals WHERE id=?", (d["id"],)
                    ).fetchone()
                    entry.update(id=d["id"], decision=approval[0] if approval else None)
                    if d.get("method") in ("use_local_path", "request_file_download", "website_access", "agent_action",
                                           "item/commandExecution/requestApproval", "item/fileChange/requestApproval"):
                        from .research_locations import request_details
                        entry.update(method=d["method"], request=request_details(d["method"], d["request"]),
                                     decision=bool(approval and approval[0]))
                        if not entry["decision"] and d["method"] == "website_access" and entry["request"].get("verification"):
                            from .web_access import window_state
                            entry["request"].update(window_state(d["id"]))
                result = d.get("receipt") or {}
                annotate(entry, result, failures)
                if (
                    isinstance(result, dict)
                    and result.get("status") == "needs_attachment"
                ):
                    entry["needs_attachment"] = result.get("originals", [])
                if entry["name"] == "list_workspace_files" and isinstance(result, dict):
                    r["files"] = [
                        f["path"] for f in result.get("items", [])
                        if not f.get("directory", f.get("dir")) and not f["path"].startswith("/")
                    ][:24]
                if isinstance(result, dict):
                    if entry["name"] in ("open_workspace_item", "literature_workflow") and result.get("open"):
                        entry["open"] = result["open"]
                    elif entry["name"] == "create_workspace_record" and result.get("kind") == "work" and result.get("id"):
                        entry["open"] = result
                    elif entry["name"] == "import_workspace_file":
                        items = result.get("items")
                        if isinstance(items, list) and len(items) == 1 and isinstance(items[0], dict) and items[0].get("id"):
                            entry["open"] = {"kind": "work", "id": items[0]["id"], "title": items[0].get("title")}
                            if result.get("asset_id"):
                                entry["open"]["location"] = {"asset_id": result["asset_id"]}
                r["activity"].append(entry)
            if active and any(e["kind"] == "approval" and not e.get("decision") for e in r["activity"]):
                r["phase"] = "approval"
            tail = r["stream"] or r.get("partial") or ""
            if (boundaries or len(public) > 1 or any(e["kind"] in ("tool", "tool_error") for e in r["activity"])
                    or (public and (tail or answer) and public[-1][1]["text"] != (tail or answer))):
                r["timeline"] = chat_transcript.timeline(
                    c, r["id"], boundaries, answer, activity=r["activity"], messages=public, tail=tail
                )
            r["changes"] = receipts.get(r["id"], [])
            r.setdefault("model", s.get("model"))
            r.update(model_connections.display_labels(c, s.get("connection") or r["backend"], r["model"], labels))
            if name == "learning":
                project = (s.get("workspace_id"), (s.get("exploration") or {}).get("epoch"))
                context = themes.decorate(r, s.get("theme_design"), theme_contexts.get(project),
                                          require_set=s.get("theme_format") == 2)
                if r["status"] == "succeeded" and context:
                    theme_contexts[project] = context
                    if not (s.get("theme_design") or {}).get("proposed") and project[0] and project[1]:
                        files = theme_assets.linked(answer)
                        if files:
                            r["theme_proposal"]["linked"] = {"run": r["id"], "roles": list(files)}
            if active:
                from .site_transfers import status
                if transfers := status(r["id"]):
                    r["transfers"] = transfers
                tip = c.execute("SELECT cursor,type FROM events WHERE run=? ORDER BY cursor DESC LIMIT 1",
                                (r["id"],)).fetchone()
                r["stream_cursor"] = tip["cursor"] if tip else 0
                # Never append raw deltas to a decorated theme, question or split transcript.
                r["stream_tail"] = bool(tip and tip["type"] == "text" and not boundaries
                                        and r["stream"].strip() and r["stream"] == raw_stream)
            chat_questions.history(c, r)
            rows.append(r)
        if rows:
            chat_questions.decorate(c, rows[-1])
        if (
            rows
            and rows[-1]["status"] in chat_recovery.INTERRUPTED
            and s.get("module_chat")
        ):
            rows[-1]["can_continue"] = rows[-1].get("operation") != "compact"
        return rows


def _live_events(cid, run, after):
    # The model worker is a separate process. Read only committed deltas, never
    # leave a SQLite snapshot open while waiting for the next piece or client.
    with db() as c:
        rows = c.execute("""
            SELECT r.status,e.cursor,e.type,
                   CASE WHEN e.type='text' THEN json_extract(e.data,'$.text') END, e.created
            FROM runs r LEFT JOIN events e ON e.run=r.id AND e.cursor>?
            WHERE r.id=? AND r.conversation=? ORDER BY e.cursor""", (after, run, cid)).fetchall()
    if not rows or rows[0][0] not in ("queued", "running", "waiting"):
        return None
    return rows


async def _turn_updates(name, cid, run):
    """One live turn. Reconcile message boundaries, approvals and steers through turns()."""
    row = None
    last_full = last_text = 0
    loop = asyncio.get_running_loop()
    while True:
        now = loop.time()
        if row:
            events = await asyncio.to_thread(_live_events, cid, run, row["stream_cursor"])
            if events is None:
                break
            changed = events[0][1] is not None or row["status"] != events[0][0]
            if not changed and now - last_full < 1.5:
                await asyncio.sleep(.05 if now - last_text < .6 else .10 if row["status"] == "running" else .25)
                continue
            if now - last_full < 1.5 and events[0][1] is not None and all(e[2] == "text" for e in events):
                last_text = now
                chunk = "".join(e[3] or "" for e in events)
                body = row["stream"] + chunk
                if (row["stream_tail"] and row["status"] == events[0][0]
                        and not (name == "learning" and themes.THEME_START.search(body))):
                    row["stream_cursor"] = events[-1][1]
                    row["stream"] = body
                    row["signal_at"] = row["phase_since"] = events[-1][4]
                    yield "data: " + dump({"append": chunk}) + "\n\n"
                    await asyncio.sleep(.05)
                    continue
        # Periodic reconciliation also catches changes without an event (e.g. an approval).
        rows = await asyncio.to_thread(turns, name, cid, run)
        if not rows:
            break
        if rows[0] != row:
            yield "data: " + dump({"turn": rows[0]}) + "\n\n"
        row = rows[0]
        last_full = now
        await asyncio.sleep(.05 if row["stream_tail"] else .10)
    yield 'data: {"done":true}\n\n'


@router.get("/{name}/conversations/{cid}/turns/{run}/stream", response_class=StreamingResponse,
            responses={200: {"content": {"text/event-stream": {"schema": {"type": "string"}}}}})
def stream_turn(name: str, cid: str, run: str):
    with db() as c:
        module_chat.chat(c, name, cid)
        require(c.execute("SELECT 1 FROM runs WHERE id=? AND conversation=?", (run, cid)).fetchone(),
                "找不到此轮对话", 404)
    return StreamingResponse(_turn_updates(name, cid, run), media_type="text/event-stream",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})


@router.post("/learning/turns/{run}/theme-assets")
def preview_linked_art(run: str, p: dict):
    # Only materialize links from this exact reply after the user asks to try them.
    with db(True) as c:
        row = c.execute("SELECT conversation,answer,snapshot FROM runs WHERE id=? AND status='succeeded'",
                        (run,)).fetchone()
        require(row, "Theme reply not found", 404)
        thread = turns("learning", row["conversation"])
        card = next((r.get("theme_proposal") for r in thread if r["id"] == run), None)
        require(card and card.get("linked"), "Theme preview not available", 404)
        files = theme_assets.linked(row["answer"])
        roles = p.get("roles")
        require(isinstance(roles, list) and 1 <= len(roles) <= 2
                and all(isinstance(r, str) and r in files for r in roles), "Invalid theme asset")
        return themes.linked_preview(c, json.loads(row["snapshot"]), card, {r: files[r] for r in roles})


@router.post("/{name}/conversations/{cid}/prepare")
def prepare(name: str, cid: str, p: dict):
    require(all(isinstance(p.get(k, ""), str) and len(p.get(k, "")) <= 160 for k in ("model", "effort")), "模型设置无效")
    with db(True) as c:
        chat_sessions.request_prepare(c, name, cid)
    return {"ok": True}


@router.post("/{name}/conversations/{cid}/turns/{run}/continue")
def resume(name: str, cid: str, run: str, p: dict | None = None):
    with db(True) as c:
        return chat_recovery.resume(c, name, cid, run, p)


@router.post("/{name}/conversations/{cid}/turns/{run}/reply")
def reply(name: str, cid: str, run: str, p: dict):
    with db(True) as c:
        return chat_questions.reply(c, name, cid, run, p)


@router.post("/{name}/conversations/{cid}/turns/{run}/steer")
def steer(name: str, cid: str, run: str, p: dict):
    with db(True) as c:
        return chat_steering.enqueue(c, name, cid, run, p)


@router.put("/{name}/conversations/{cid}/turns/{run}/screen")
def update_screen(name: str, cid: str, run: str, p: dict):
    with db(True) as c:
        return chat_screen.publish(c, name, cid, run, p)


@router.get("/{name}/conversations/{cid}/activity/{cursor}")
def activity(name: str, cid: str, cursor: int):
    import json

    with db() as c:
        module_chat.chat(c, name, cid)
        r = c.execute(
            "SELECT e.data FROM events e JOIN runs r ON r.id=e.run WHERE r.conversation=? AND e.cursor=?",
            (cid, cursor),
        ).fetchone()
        require(r, "记录不存在", 404)
        return json.loads(r[0])


@router.get("/{name}/workspace-files")
def workspace_files(name: str, path: str = "."):
    from . import module_tools

    with db() as c:
        return module_tools.execute(
            c,
            {"workspace_type": module_chat.workspace(name), "run_id": ""},
            "list_workspace_files",
            {"path": path},
        )


@router.get("/{name}/updates")
def updates(name: str, after: int = -1, checkpoint: bool = False):
    from . import exploration_ai, module_tools

    module_chat.workspace(name)
    # Changes and unclassified tools still invalidate other open workspaces.
    reads = sorted(assistant.READ | set(module_tools.READ_TOOLS) | set(exploration_ai.READ) | {"list_catalog", "list_directories", "get_reader_context"})
    slots = ",".join("?" for _ in reads)
    with db() as c:
        # Clients that already have the workspace open only need later mutations.
        # Capture the upper bound before scanning so concurrent writes are never skipped.
        end = c.execute("SELECT coalesce(max(cursor),0) FROM events").fetchone()[0]
        if checkpoint or after == end:
            return {"cursor": 0, "through": end}
        if after > end:
            after = -1
        row = c.execute(
            f"""SELECT COALESCE(max(e.cursor),0) cursor FROM events e JOIN runs r ON r.id=e.run JOIN conversations cv ON cv.id=r.conversation
        WHERE e.cursor>? AND e.cursor<=? AND cv.workspace=? AND (e.type='completed' OR (e.type='tool' AND
            coalesce(json_extract(e.data,'$.name'),'') NOT IN ({slots})))""",
            [after, end, name, *reads],
        ).fetchone()
        return {"cursor": row["cursor"], "through": end}
