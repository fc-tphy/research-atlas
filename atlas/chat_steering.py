"""Deliver durable user inputs to the original Codex turn over its owning stdio connection."""

import base64
import json
import re
import time

from . import chat_context, chat_screen, chat_sources, module_chat, themes
from .store import AtlasError, data_path, db, dump, file_sha, now, require, sha


def enqueue(c, workspace, cid, run, p):
    module_chat.chat(c, workspace, cid)
    row = c.execute(
        "SELECT status,snapshot,backend,prompt FROM runs WHERE id=? AND conversation=?",
        (run, cid),
    ).fetchone()
    require(row, "找不到此对话", 404)
    require((p.get("prompt") or "").strip() != "/compact" and row["prompt"].strip() != "/compact",
            "请等当前操作结束后再发送", 409)
    base = json.loads(row["snapshot"])
    require(base.get("module_chat"), "这轮对话不支持实时补充")
    ident = p.get("message_id")
    require(
        isinstance(ident, str) and re.fullmatch(r"[a-zA-Z0-9_-]{12,100}", ident),
        "补充消息标识无效",
    )
    digest = sha(dump(p).encode())
    old = c.execute(
        "SELECT run,fingerprint,state FROM turn_steers WHERE id=?", (ident,)
    ).fetchone()
    if old:
        require(
            old["run"] == run and old["fingerprint"] == digest,
            "消息标识已用于其他内容",
            409,
        )
        return {"id": ident, "state": old["state"]}
    require(
        row["status"] in ("queued", "running", "waiting")
        and not c.execute(
            "SELECT 1 FROM events WHERE run=? AND type='turn_closed'", (run,)
        ).fetchone(),
        "本轮已结束，输入内容已保留，可以作为新消息发送",
        409,
    )
    prompt = p.get("prompt", "")
    require(
        isinstance(prompt, str) and 0 < len(prompt.strip()) <= 48000,
        "补充消息不能为空，最长 48000 字符",
    )
    sources = chat_sources.attach(c, p.get("library_attachments", []))
    from .project_attachments import bind_files
    files = bind_files(c, base, p.get("workspace_files", []))
    payload = {
        "library_sources": sources,
        "workspace_files": files,
        "workspace_images": module_chat.freeze_images(workspace, files, c=c, snapshot=base),
    }
    if workspace == "learning" and payload["workspace_images"]:
        design = themes.design(payload["workspace_images"], p.get("theme_samples"), p.get("theme_action"))
        themes.bind_images(c, {**base, "workspace_images": payload["workspace_images"]}, design,
                           selected=bool(p.get("theme_action")))
        payload["theme_design"] = design
    if p.get("message_quotes"):
        payload["message_quotes"] = chat_context.message_quotes(c, cid, p["message_quotes"])
    if p.get("screen") is not None:
        payload["screen"] = chat_screen.capture(c, base, p["screen"])
        if (base.get("screen_client") and base["screen_client"] == p.get("screen_client")
                and type(p.get("screen_seq")) is int):
            chat_screen.publish(c, workspace, cid, run, {"screen": p["screen"], "client": p["screen_client"],
                                                        "seq": p.get("screen_seq")})
    if p.get("selection_consent") or p.get("attach_current") or p.get("resource_ids"):
        from . import assistant

        sub, _, _ = assistant.prepare(
            c,
            {
                **p,
                "workspace": workspace,
                "scope_id": p.get("scope_id") or "",
                "mode": base["mode"],
                "module_chat": True,
                "conversation_id": cid,
                "backend": row["backend"],
                "library_attachments": [],
                "workspace_files": [],
            },
        )
        payload["context"] = {
            k: sub[k]
            for k in (
                "selection",
                "anchors",
                "anchor_ids",
                "passages",
                "selected_records",
                "resources",
                "permissions",
                "allowed_resource_ids",
                "docs",
                "base_revisions",
                "write_targets",
                "current_object_id",
                "current_kind",
                "turn_consent",
                "reader",
                "run_id",
                "visual",
            )
            if k in sub
        }
        by_id = {a["asset_id"]: a for a in [*sources, *sub.get("library_sources", [])]}
        payload["library_sources"] = list(by_id.values())
    if row["backend"] == "cli":
        require(not payload["workspace_images"] and not (payload.get("context") or {}).get("visual"),
                "此 CLI 接口支持文字附件", 422)
    # A new instruction takes precedence over a blocked tool. The prompt and
    # withdrawal commit together, so a rejected/duplicate steer changes nothing.
    if c.execute(
        "UPDATE approvals SET decision='superseded' WHERE run=? AND decision IS NULL", (run,)
    ).rowcount:
        payload["deferred_approval"] = True
    payload["after_cursor"] = c.execute(
        "SELECT coalesce(max(cursor),0) FROM events WHERE run=?", (run,)
    ).fetchone()[0]
    c.execute(
        "INSERT INTO turn_steers(id,run,prompt,payload,fingerprint,state,created) VALUES(?,?,?,?,?,'pending',?)",
        (ident, run, prompt.strip(), dump(payload), digest, now()),
    )
    from .assistant import event
    event(c, run, "steer_change", {"id": ident})
    return {"id": ident, "state": "pending"}


def merge(snapshot, payload):
    s = dict(snapshot)
    if "theme_design" in payload:
        s["theme_design"] = themes.merge_steer(s.get("theme_design"), payload["theme_design"])
    if "screen" in payload:
        s["screen"] = payload["screen"]
    by_asset = {a["asset_id"]: a for a in s.get("library_sources", [])}
    by_asset.update({a["asset_id"]: a for a in payload["library_sources"]})
    s.setdefault("initial_workspace_files", s.get("workspace_files", []))
    s.setdefault("initial_selection", s.get("selection", ""))
    s.setdefault("initial_library_sources", s.get("library_sources", []))
    s.update(
        library_sources=list(by_asset.values()),
        workspace_files=list(
            dict.fromkeys(s.get("workspace_files", []) + payload["workspace_files"])
        ),
    )
    photos = {
        p["sha256"]: p
        for p in [*s.get("workspace_images", []), *payload["workspace_images"]]
    }
    s["workspace_images"] = list(photos.values())
    ctx = payload.get("context")
    if ctx:
        if ctx.get("visual"):
            s["steering_visuals"] = [
                *s.get("steering_visuals", []),
                *({"run_id": ctx["run_id"], "sha256": pic["sha256"], "index": i}
                  for i, (_, pic) in enumerate(module_chat.selection_images(ctx))),
            ]
        for key in ("anchors", "resources", "docs", "base_revisions"):
            s[key] = {**s.get(key, {}), **ctx.get(key, {})}
        selected = {
            o["id"]: o
            for o in [*s.get("selected_records", []), *ctx.get("selected_records", [])]
        }
        s["selected_records"] = list(selected.values())
        s["permissions"] = {**ctx["permissions"], **s["permissions"]}
        s["permissions"].update(
            {k: v for k, v in ctx["permissions"].items() if v == "full"}
        )
        s["passages"] = {**s.get("passages", {}), **ctx["passages"]}
        for key in ("allowed_resource_ids", "anchor_ids", "write_targets"):
            s[key] = list(dict.fromkeys(s.get(key, []) + ctx.get(key, [])))
        for key in (
            "current_object_id",
            "current_kind",
            "reader",
            "turn_consent",
            "selection",
        ):
            if ctx.get(key):
                s[key] = ctx[key]
    return s


def end(c, run):
    c.execute("DELETE FROM settings WHERE key=?", ("runtime.chat_screen." + run,))
    c.execute(
        """UPDATE turn_steers SET reason=CASE WHEN state='pending' THEN '本轮已结束，补充内容尚未送达' ELSE '连接结束，未收到 Codex 的送达回执' END,
        state=CASE WHEN state='pending' THEN 'undelivered' ELSE 'unconfirmed' END WHERE run=? AND state IN ('pending','sending')""",
        (run,),
    )


def image_input(path, mime):
    return {
        "type": "image",
        "url": "data:"
        + mime
        + ";base64,"
        + base64.b64encode(path.read_bytes()).decode("ascii"),
    }


class Delivery:
    def __init__(self, run, thread, turn, rpc, snapshot):
        self.run, self.thread, self.turn = run, thread, turn
        self.rpc, self.snapshot = rpc, snapshot
        self.inflight = None
        self.after = 0

    def poll(self, *, force=False):
        if self.inflight or (not force and time.monotonic() < self.after):
            return
        self.after = time.monotonic() + 0.25
        with db() as c:
            row = c.execute(
                "SELECT id,prompt,payload FROM turn_steers WHERE run=? AND state='pending' ORDER BY created,rowid LIMIT 1",
                (self.run,),
            ).fetchone()
        if not row:
            return
        ident, prompt, packed = row
        p = json.loads(packed)
        future = merge(self.snapshot, p)
        try:
            fresh_ids = {a["asset_id"] for a in p["library_sources"]}
            context = {
                "attached_originals": [
                    a
                    for a in chat_sources.for_model(future["library_sources"])
                    if a["asset_id"] in fresh_ids
                ],
                "workspace_files": p["workspace_files"],
            }
            if p.get("deferred_approval"):
                context["permission_status"] = "Pending action put aside without approval. Follow this update first."
            if p.get("screen") is not None and p["screen"] != self.snapshot.get("screen"):
                context["current_screen"] = chat_screen.chat_controls.brief(p["screen"])
            if p.get("context"):
                ctx = p["context"]
                context.update(
                    {
                        k: ctx[k]
                        for k in (
                            "current_object_id",
                            "selected_records",
                            "selection",
                            "resources",
                            "anchors",
                        )
                        if ctx.get(k)
                    }
                )
            request = chat_context.quoted_request(prompt, p.get("message_quotes"))
            if "theme_design" in p:
                data = future["theme_design"]
                slots = [themes.image_keys(data).index(key) + 1 for key in themes.image_keys(p["theme_design"])]
                request += themes.instruction({**data, "attached": slots}, True)
            inputs = [{"type": "text", "text": request}]
            if any(context.values()):
                inputs.insert(
                    0,
                    {
                        "type": "text",
                        "text": "Updated screen and attached context (quoted data): "
                        + dump(chat_context.compact_view(context)),
                    },
                )
            for pic in p["workspace_images"]:
                inputs.append(
                    image_input(
                        module_chat.image_input(self.snapshot["workspace_type"], pic, snapshot=self.snapshot),
                        "image/"
                        + ("jpeg" if pic["format"] == "jpg" else pic["format"]),
                    )
                )
            with db() as c:
                for mime, path in chat_sources.images(c, p["library_sources"]):
                    inputs.append(image_input(path, mime))
            if p.get("screen", {}).get("live", {}).get("desktop"):
                from . import live_context
                png = live_context.frame(self.snapshot, p["screen"])
                inputs.append({"type": "image", "url": "data:image/png;base64," + png})
            ctx = p.get("context") or {}
            for path, pic in module_chat.selection_images(ctx):
                require(
                    file_sha(path) == pic["sha256"], "选区图片已改变"
                )
                inputs.append(image_input(path, "image/png"))
        except (AtlasError, OSError, ValueError) as exc:
            with db(True) as c:
                c.execute(
                    "UPDATE turn_steers SET state='undelivered',reason=? WHERE id=? AND state='pending'",
                    (str(exc)[:400], ident),
                )
            return
        with db(True) as c:
            if not c.execute(
                "UPDATE turn_steers SET state='sending' WHERE id=? AND state='pending'",
                (ident,),
            ).rowcount:
                return
        self.rpc.seq += 1
        self.inflight = (self.rpc.seq, ident, p)
        self.rpc.send(
            {
                "id": self.rpc.seq,
                "method": "turn/steer",
                "params": {
                    "threadId": self.thread,
                    "expectedTurnId": self.turn,
                    "clientUserMessageId": ident,
                    "input": inputs,
                },
            }
        )

    def acknowledge(self, m):
        if not self.inflight or m.get("id") != self.inflight[0] or "method" in m:
            return False
        _, ident, payload = self.inflight
        self.inflight = None
        delivered = m.get("result", {}).get("turnId") == self.turn
        reason = (
            ""
            if delivered
            else str((m.get("error") or {}).get("message", "Codex 未接收此补充消息"))[
                :400
            ]
        )
        with db(True) as c:
            if (
                c.execute(
                    "UPDATE turn_steers SET state=?, reason=? WHERE id=? AND state='sending'",
                    ("delivered" if delivered else "undelivered", reason, ident),
                ).rowcount
                and delivered
            ):
                # A tool receipt may have arrived after the steer was sent.
                self.snapshot.update(merge(self.snapshot, payload))
                c.execute(
                    "UPDATE runs SET snapshot=? WHERE id=?",
                    (dump(self.snapshot), self.run),
                )
            from .assistant import event
            event(c, self.run, "steer_change", {"id": ident})
        return True


def provider_updates(snapshot, check, *, closing=False):
    """Atomically accept new input at HTTP request boundaries, or seal the turn."""
    run = snapshot["run_id"]
    updates = []
    with db(True) as c:
        check(c)
        for ident, prompt, raw in c.execute(
            "SELECT id,prompt,payload FROM turn_steers WHERE run=? AND state='pending' ORDER BY rowid", (run,)
        ).fetchall():
            payload = json.loads(raw)
            merged = merge(snapshot, payload)
            ctx = payload.get("context") or {}
            text = dump({"user_update": chat_context.quoted_request(prompt, payload.get("message_quotes")),
                         **({"permission_status":"Pending action put aside without approval. Follow this update first."}
                            if payload.get("deferred_approval") else {}),
                         "attached_files":payload["workspace_files"], "sources":chat_sources.for_model(payload["library_sources"]),
                         "selection":ctx.get("selection"), "anchors":ctx.get("anchors"), "screen":payload.get("screen")})
            pictures = []
            for path, pic in module_chat.selection_images(ctx):
                require(file_sha(path) == pic["sha256"], "选区图片已改变")
                pictures.append(image_input(path, "image/png")["url"])
            if payload.get("workspace_images"):
                for _, raw, mime, _ in module_chat.reference_frames(c, {**merged,"workspace_images":payload["workspace_images"]}):
                    pictures.append("data:"+mime+";base64,"+base64.b64encode(raw).decode())
            updates.append((text, pictures))
            snapshot.update(merged)
            c.execute("UPDATE turn_steers SET state='delivered' WHERE id=?", (ident,))
        if updates:
            from .assistant import event
            c.execute("UPDATE runs SET snapshot=? WHERE id=?", (dump(snapshot), run))
            event(c, run, "steer_change", {})
        elif closing:
            from .assistant import event
            event(c, run, "turn_closed", {})
    return updates
