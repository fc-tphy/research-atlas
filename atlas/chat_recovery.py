"""Continue an interrupted module chat from committed receipts in a fresh turn."""

import base64
import json
from . import assistant, chat_context, model_connections, module_chat
from .store import data_path, dump, preferences, require, sha

INTERRUPTED = chat_context.INTERRUPTED


def last_progress(c, run):
    row = c.execute(
        "SELECT cursor,json_extract(data,'$.text') FROM events WHERE run=? AND type='message' AND length(json_extract(data,'$.text'))>0 ORDER BY cursor DESC LIMIT 1",
        (run,),
    ).fetchone()
    tail = "".join(
        r[0] or ""
        for r in c.execute(
            "SELECT json_extract(data,'$.text') FROM events WHERE run=? AND type='text' AND cursor>? ORDER BY cursor",
            (run, row[0] if row else 0),
        )
    )
    return tail if tail.strip() else (row[1] if row else "")


def resume(c, workspace, cid, run, window=None):
    module_chat.chat(c, workspace, cid)
    row = c.execute(
        "SELECT * FROM runs WHERE id=? AND conversation=?", (run, cid)
    ).fetchone()
    require(
        row and row["status"] in INTERRUPTED,
        "此轮无法继续",
        409,
    )
    latest = c.execute(
        "SELECT id,snapshot FROM runs WHERE conversation=? ORDER BY created DESC,rowid DESC LIMIT 1",
        (cid,),
    ).fetchone()
    if latest["id"] != run:
        require(
            json.loads(latest["snapshot"]).get("continued_from") == run,
            "对话已有更新，请查看最新一轮",
            409,
        )
        return {"id": latest["id"]}
    s = json.loads(row["snapshot"])
    require(s.get("module_chat"), "需要模块对话")
    # Refresh the current catalog, permissions, file revisions and attachment hashes.
    for ident, perm in s["permissions"].items():
        old = c.execute(
            "SELECT json_extract(data,'$.ai_scope') FROM objects WHERE id=? AND deleted=0",
            (ident,),
        ).fetchone()
        require(
            old and (old[0] in (perm, "full") or s.get("turn_consent") == ident),
            "资料授权已改变，请重新选择上下文",
            409,
        )
    scope = s.get("catalog", {}).get("scope", {})
    p = {
        "conversation_id": cid,
        "workspace": workspace,
        "module_chat": True,
        "mode": s["mode"],
        "scope_id": s["workspace_id"],
        "current_object_id": s["current_object_id"],
        "prompt": (
            "从已保存的进度继续。请先核对已完成的操作和仍在运行的任务，只处理剩余部分。"
            if preferences(c)["language"] == "zh"
            else "Continue from saved progress. Check completed work and running jobs, then finish the remaining work."
        ),
        "resource_ids": [it["id"] for it in s.get("selected_records", [])],
        "reader": s.get("reader"),
        "catalog_query": scope,
        "selection": s["selection"],
        "selection_consent": bool(s["selection"] or s.get("visual")),
        "anchor_ids": s["anchor_ids"],
        "multiple_clips": bool(s.get("multiple_clips")),
        "library_attachments": s.get("library_sources", []),
        "workspace_files": s.get("workspace_files", []),
        "message_quotes": s.get("message_quotes", []),
        "external_sources": s.get("external_sources", []),
        "candidate_jobs": s.get("candidate_jobs", []),
        "attach_current": bool(
            s.get("turn_consent")
            and s["permissions"].get(s["current_object_id"]) == "full"
            and s["current_kind"] != "work"
        ),
    }
    if window and "route" in window:
        # A continuation is a new turn. Only progress belongs to the old route.
        p.update(model_connections.chat_route(window["route"]))
    else:
        # Older clients did not send the picker selection.
        p.update(connection=s.get("connection") or row["backend"],
                 model=s.get("model"), effort=s.get("effort"))
        if p["effort"]:
            conn = model_connections.definition(c, p["connection"])
            model_connections.check_run_route(conn, s)
            if p["effort"] not in model_connections.effort_choices(c, conn, p["model"]):
                p["effort"] = ""
    if scope.get("selected"):
        p["selected_ids"] = [it["id"] for it in s["catalog"]["items"]]
    if window and window.get("screen") is not None:
        p.update(screen=window["screen"], screen_client=window.get("screen_client"))
    if s.get("visual"):
        p["visual"] = []
        for path, pic in module_chat.selection_images(s, run):
            raw = path.read_bytes()
            require(sha(raw) == pic["sha256"], "选区图片已改变，请重新附上", 409)
            source = ({"project_pdf": pic["project_pdf"]} if "project_pdf" in pic
                      else {"anchor": pic["anchor_id"]})
            p["visual"].append({**source, "png": "data:image/png;base64," + base64.b64encode(raw).decode()})
    prev = s.get("checkpoint", {})
    works = dict.fromkeys(prev.get("imported_works", []))
    jobs = dict.fromkeys(prev.get("submitted_jobs", []))
    for receipt in c.execute(
        """SELECT json_extract(data,'$.receipt.works'),json_extract(data,'$.receipt.job_id')
        FROM events WHERE run=? AND type='tool' AND (json_type(data,'$.receipt.works')='array' OR json_type(data,'$.receipt.job_id')='text')""",
        (run,),
    ):
        for w in json.loads(receipt[0] or "[]"):
            if isinstance(w, str):
                works[w] = None
        if receipt[1]:
            jobs[receipt[1]] = None
    steers = chat_context.user_updates(c, run, with_answers=True, with_quotes=True)
    checkpoint = {
        "original_request": prev.get("original_request", row["prompt"]),
        "last_progress": last_progress(c, run),
        "completed_operations": [dict(v) for v in c.execute(
            """SELECT json_extract(data,'$.name') tool, substr(json_extract(data,'$.receipt'),1,400) result
            FROM events WHERE run=? AND type='tool' ORDER BY cursor DESC LIMIT 24""",(run,))],
        "user_updates": [*prev.get("user_updates", []), *steers],
        "imported_works": list(works),
        "submitted_jobs": list(jobs),
        "change_ids": [
            *prev.get("change_ids", []),
            *(
                r[0]
                for r in c.execute(
                    "SELECT id FROM changes WHERE run=? AND status='applied'", (run,)
                )
            ),
        ],
        "unconfirmed_commands": prev.get("unconfirmed_commands", 0)
        + c.execute(
            "SELECT count(*) FROM receipts WHERE key GLOB ? AND json_extract(result,'$.status')='started'",
            (run + ":*",),
        ).fetchone()[0],
    }
    res = assistant.submit(c, p)
    snap = res["snapshot"]
    snap.update(
        continued_from=run,
        checkpoint=checkpoint,
        steering_visuals=s.get("steering_visuals", []),
    )
    c.execute("UPDATE runs SET snapshot=? WHERE id=?", (dump(snap), res["id"]))
    return {"id": res["id"], "job_id": res["job_id"]}
