"""SQLite-backed worker with cancellable leases, bounded concurrency and fenced commits."""

from __future__ import annotations

import json
import os
import sqlite3
import sys
import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextvars import ContextVar
from contextlib import ExitStack

import httpx
from . import ai_permissions, analysis_queue
from .store import (
    AtlasError,
    data_path,
    db,
    decoded,
    dump,
    now,
    require,
    setting,
    sha,
    uid,
)

LEASE_SECONDS = 120
CHAT_SLOTS = 4
CHAT_TOOL_SLOTS = 2

_stage_writer = ContextVar("atlas_job_stage_writer", default=None)


def report_stage(stage):
    """Publish a change of activity only in the context of a leased worker."""
    writer = _stage_writer.get()
    if writer is not None:
        writer(stage)

# Ownership drives the task list. Network capacity is allocated by operation so a
# batch of PDF transfers cannot block bibliographic searches from the same chat.
CHAT_TOOL = """(EXISTS (SELECT 1 FROM chat_jobs WHERE job=jobs.id)
    OR (jobs.kind IN ('build','discover') AND json_extract(jobs.payload,'$.run') IS NOT NULL))"""
JOB_LANE = f"""CASE
    WHEN jobs.kind='agent' AND jobs.scope IS NOT '@analysis' THEN 'chat'
    WHEN jobs.kind!='agent' AND {CHAT_TOOL} THEN 'tool'
    ELSE 'background' END"""
EXECUTION_LANE = f"""CASE WHEN jobs.kind='research_run' THEN 'research' WHEN jobs.kind='download' THEN 'download'
    WHEN jobs.kind='agent' AND jobs.scope='@analysis' THEN 'analysis'
    WHEN jobs.kind='discover' THEN CASE WHEN {CHAT_TOOL} THEN 'chat_search' ELSE 'search' END
    ELSE ({JOB_LANE}) END"""


def enqueue(c, kind, payload, idem=None, scope=None):
    ident = uid("job")
    t = now()
    if idem:
        old = c.execute("SELECT id,payload FROM jobs WHERE idem=?", (idem,)).fetchone()
        if old:
            require(old["payload"] == dump(payload), "幂等标识对应其他输入", 409)
            return old["id"]
    c.execute(
        "INSERT INTO jobs(id,kind,payload,idem,scope,status,stage,available,created,updated) VALUES(?,?,?,?,?,'queued','queued',?,?,?)",
        (ident, kind, dump(payload), idem, scope, t, t, t),
    )
    c.wake_worker = True
    return ident


def register_chat_job(c, ident, module):
    c.execute("INSERT OR IGNORE INTO chat_jobs VALUES(?,?)", (ident, module))
    c.wake_worker = True


def chat_at_capacity(c, run):
    return bool(c.execute(
        """SELECT 1 FROM jobs WHERE idem=? AND status='queued' AND
           (SELECT count(*) FROM jobs WHERE kind='agent' AND scope IS NOT '@analysis'
            AND status='running')>=?""", ("agent:" + run, CHAT_SLOTS)
    ).fetchone())


def job(c, ident):
    r = decoded(
        c.execute("SELECT * FROM jobs WHERE id=?", (ident,)).fetchone(),
        "payload",
        "result",
    )
    require(r, "任务不存在", 404)
    # Old activity rows can refer to an identical copy in the primary record.
    result = r["result"]
    if isinstance(result, dict) and "_atlas_ref" in result:
        field = result.pop("_atlas_ref")
        if field == "log" and r["kind"] == "build":
            source = c.execute("SELECT log FROM builds WHERE id=?", (r["payload"]["id"],)).fetchone()
        elif field == "answer" and r["kind"] == "agent":
            source = c.execute("SELECT answer FROM runs WHERE id=?", (r["payload"]["run"],)).fetchone()
        else:
            source = None
        if source:
            result[field] = source[0]
    return r


def terminal(c, j, status, error=None):
    p = j["payload"]
    if j["kind"] == "agent":
        from . import chat_steering

        chat_steering.end(c, p["run"])
        c.execute(
            "UPDATE runs SET status=?,error=?,ended=? WHERE id=?",
            (status, error, now(), p["run"]),
        )
        if status != "succeeded":
            from . import appraisal

            appraisal.failure(c, p["run"], error or status)
            config = c.execute("SELECT json_extract(snapshot,'$.review_translation') FROM runs WHERE id=?", (p["run"],)).fetchone()
            if config and config[0]:
                from . import review_language
                review_language.finish(c, json.loads(config[0]), p["run"], error=error or status)
        c.execute(
            "INSERT INTO events(run,type,data,created) VALUES(?,?,?,?)",
            (p["run"], status, dump({"error": error}), now()),
        )
    elif j["kind"] == "build":
        c.execute(
            "UPDATE builds SET status=?,log=CASE WHEN log='' THEN ? ELSE log END WHERE id=?",
            (status, error or "", p["id"]),
        )
    elif j["kind"] == "parse" and status == "failed":
        c.execute(
            "UPDATE assets SET state='failed',error=? WHERE id=?", (error, p["asset"])
        )
        from . import appraisal, library

        a = library.asset(c, p["asset"])
        appraisal.schedule(c, a["work"], a["version"])
    if j["kind"] in ("parse", "ocr"):
        from . import appraisal
        for lane in c.execute(
            """SELECT l.work,l.version,l.scope FROM literature_jobs l JOIN assets a ON a.version=l.version
               JOIN objects o ON o.id=l.work WHERE a.id=? AND o.deleted=0
               AND json_extract(l.data,'$.status')='waiting_parse'""", (p["asset"],)
        ).fetchall():
            appraisal.schedule(c, *lane, retry=True)
    elif j["kind"] == "download":
        from . import appraisal

        for lane in c.execute(
            """SELECT l.work,l.version,l.scope FROM literature_jobs l JOIN objects o ON o.id=l.work
               WHERE l.version=? AND o.deleted=0 AND json_extract(l.data,'$.status')='waiting_original'""",
            (p["version"],),
        ).fetchall():
            appraisal.schedule(c, *lane, retry=True)


def cancel(c, ident):
    j = job(c, ident)
    if j["status"] in ("queued", "running"):
        draining = j["kind"] == "research_run" and j["status"] == "running"
        c.execute(
            "UPDATE jobs SET status='cancelled',stage=?,token=NULL,updated=? WHERE id=?",
            ("stopping" if draining else "cancelled", now(), ident),
        )
        terminal(c, j, "cancelled")
        if j["kind"] == "agent":
            children = [
                x[0]
                for x in c.execute(
                    "SELECT id FROM jobs WHERE json_extract(payload,'$.run')=? AND status IN ('queued','running')",
                    (j["payload"]["run"],),
                )
            ]
            for child in children:
                cancel(c, child)
    return job(c, ident)


def retry(c, ident):
    j = job(c, ident)
    require(
        j["status"] in ("needs_review", "failed", "cancelled"), "任务当前不可重试", 409
    )
    if j["kind"] in ("parse", "ocr"):
        require(c.execute("SELECT 1 FROM assets WHERE id=?", (j["payload"].get("asset"),)).fetchone(),
                "附件已移除，请先重新附加原文件", 409)
    if j["kind"] == "research_run":
        from . import research_space

        require(j["stage"] != "stopping" or (j["expires"] or 0) <= now(), "正在停止计算", 409)
        pid, payload = j["scope"], j["payload"]
        binding = research_space.binding(c, pid)
        require(payload.get("folder") in (None, sha(binding["root"].encode())),
                "该计算属于之前的课题文件夹", 409)
        manifest = research_space.path_for(c, pid, "runs/" + payload["run"] + "/run.json")
        require(manifest.is_file(), "该运行记录已删除", 404)
        source = json.loads(manifest.read_bytes())["source"]
        require(research_space.path_for(c, pid, source).is_file(), "运行时的代码已删除", 404)
    if j["kind"] == "agent":
        if j.get("scope") == "@analysis":
            from . import appraisal

            if analysis_queue.recover(c, ident)["recovered"]:
                return job(c, ident)
            row = c.execute(
                "SELECT work,version,scope FROM literature_jobs WHERE run=?",
                (j["payload"]["run"],),
            ).fetchone()
            require(row, "分析输入已失效，请重新选择当前版本", 409)
            return appraisal.control(c, *row, {"op": "retry"})
        from .assistant import submit

        r = decoded(
            c.execute(
                "SELECT * FROM runs WHERE id=?", (j["payload"]["run"],)
            ).fetchone(),
            "snapshot",
        )
        # Retrying a conversation creates a new job, leaving the old failure
        # unchanged. Do not resubmit from an old row or a second open window.
        require(r, "对话记录已不存在", 409)
        require(not c.execute(
            "SELECT 1 FROM runs WHERE conversation=? AND status IN ('queued','running','waiting') LIMIT 1",
            (r["conversation"],),
        ).fetchone(), "此对话有未结束的任务，请稍后再试", 409)
        require(not c.execute(
            """SELECT 1 FROM runs WHERE conversation=? AND task=?
               AND rowid>(SELECT rowid FROM runs WHERE id=?) LIMIT 1""",
            (r["conversation"], r["task"], r["id"]),
        ).fetchone(), "这轮对话已重试，请查看最新一次任务", 409)
        s = r["snapshot"]
        if s.get("batch_id") or s.get("module_chat"):
            from . import assistant, directories, module_tools

            f = directories.active(c, s["batch_id"]) if s.get("batch_id") else None
            prompt = r["prompt"]
            if f:
                require(
                    not c.execute(
                        "SELECT 1 FROM catalog_batch_changes WHERE batch=?",
                        (s["batch_id"],),
                    ).fetchone(),
                    "批次已有提交回执，请核对或撤销后再新建批次",
                    409,
                )
            if s.get("module_chat"):
                reads = (
                    assistant.READ
                    | set(module_tools.READ_TOOLS)
                    | {"list_catalog", "get_reader_context", "list_directories"}
                )
                names = [
                    it[0]
                    for it in c.execute(
                        "SELECT json_extract(data,'$.name') FROM events WHERE run=? AND type='tool'",
                        (r["id"],),
                    )
                ]
                pending = c.execute(
                    "SELECT 1 FROM receipts WHERE key LIKE ? AND json_extract(result,'$.status')='started'",
                    (r["id"] + ":%",),
                ).fetchone()
                require(
                    not pending and all(name in reads for name in names),
                    "本轮已有操作。请在对话中选择「继续」，避免重复执行。",
                    409,
                )
                for item in c.execute(
                    "SELECT prompt,state FROM turn_steers WHERE run=? ORDER BY created,rowid",
                    (r["id"],),
                ):
                    require(
                        item["state"] not in ("sending", "unconfirmed"),
                        "有一条补充指令的送达情况尚未确认，请核对后继续",
                        409,
                    )
                    if item["state"] == "delivered":
                        prompt += "\n\n用户补充：\n" + item["prompt"]
            for wid, policy in s["permissions"].items():
                current = c.execute(
                    "SELECT json_extract(data,'$.ai_scope') FROM objects WHERE id=? AND deleted=0",
                    (wid,),
                ).fetchone()
                require(
                    current
                    and (
                        current[0] == "full"
                        or current[0] == policy
                        or (s.get("module_chat") and s.get("turn_consent") == wid)
                    ),
                    "资料授权已改变，需重新提交",
                    409,
                )
            run = uid("run")
            snap = {
                **s,
                "run_id": run,
                "snapshot_id": uid("snapshot"),
                "task_goal": prompt,
            }
            if s.get("module_chat"):
                snap["initial_library_sources"] = snap.get("library_sources", [])
            c.execute(
                "INSERT INTO runs(id,conversation,task,snapshot,backend,prompt,status,created) VALUES(?,?,?,?,?,?,'queued',?)",
                (
                    run,
                    r["conversation"],
                    r["task"],
                    dump(snap),
                    r["backend"],
                    prompt,
                    now(),
                ),
            )
            if f:
                f["run"] = run
                c.execute(
                    "UPDATE catalog_batches SET data=? WHERE id=?",
                    (dump(f), s["batch_id"]),
                )
            if s.get("visual"):
                from .store import atomic
                from .module_chat import selection_images, selection_path

                for i, (path, pic) in enumerate(selection_images(s, r["id"])):
                    raw = path.read_bytes()
                    require(sha(raw) == pic["sha256"], "选区图片已改变，请重新附上")
                    atomic(selection_path(run, i), raw)
            jid = enqueue(c, "agent", {"run": run}, "agent:" + run, j.get("scope"))
            assistant.event(c, run, "queued", {"task_id": r["task"], "job_id": jid})
            return {"id": run, "job_id": jid, "snapshot": snap}
        return submit(
            c,
            {
                **s,
                "resource_ids": s["allowed_resource_ids"],
                "conversation_id": r["conversation"],
                "prompt": r["prompt"],
                "task_id": r["task"],
                "backend": r["backend"],
            },
        )
    c.execute(
        """UPDATE jobs SET status='queued',stage='queued',available=?,token=NULL,error=NULL,progress=0,expires=NULL,
           result=CASE WHEN kind='research_run' THEN NULL ELSE result END,attempt=0,updated=? WHERE id=?""",
        (now(), now(), ident),
    )
    c.wake_worker = True
    return job(c, ident)


def claim(c, active_tokens=(), *, lanes=None, limits=None):
    for row in c.execute(
        "SELECT * FROM jobs WHERE status='running' AND expires<?", (now(),)
    ).fetchall():
        if row["token"] in active_tokens:
            continue
        j = decoded(row, "payload")
        if analysis_queue.postpone(c, j, "工作进程中断，执行结果待核对"):
            continue
        if j["kind"] in ("agent","research_run") or j["attempt"] >= 3:
            c.execute(
                "UPDATE jobs SET status='needs_review',token=NULL,error='工作进程中断，执行结果待核对' WHERE id=?",
                (j["id"],),
            )
            terminal(c, j, "needs_review", "工作进程中断，执行结果待核对")
        else:
            c.execute(
                "UPDATE jobs SET status='queued',stage='recovered',token=NULL WHERE id=?",
                (j["id"],),
            )
    allowed = ""
    args = [now()]
    running = {}
    if limits is not None:
        # A draining worker can still own transfers when a replacement starts.
        # Count all live leases inside the same transaction as the claim.
        running = dict(c.execute(
            f"SELECT {EXECUTION_LANE} AS lane,count(*) FROM jobs WHERE status='running' GROUP BY lane"
        ))
        lanes = [lane for lane in (limits if lanes is None else lanes)
                 if running.get(lane, 0) < limits[lane]]
    if lanes is not None:
        if not lanes:
            return None
        # The public background group includes analysis. The dispatcher budgets it separately.
        if "background" in lanes and (limits is None or "analysis" not in limits):
            lanes = [*lanes, "analysis"]
        allowed = f" AND ({EXECUTION_LANE}) IN ({','.join('?' for _ in lanes)})"
        args.extend(lanes)
    if not ai_permissions.defaults(c)["automatic_analysis"]:
        allowed += " AND (coalesce(json_extract(jobs.payload,'$.manual'),0)=1 OR (jobs.kind!='literature' AND jobs.scope IS NOT '@analysis'))"
    # Never redirect queued work to another service after a model is removed.
    if (lanes is None or "analysis" in lanes) and c.execute(
        "SELECT 1 FROM jobs WHERE scope='@analysis' AND kind='agent' AND status='queued' LIMIT 1"
    ).fetchone():
        values = ai_permissions.defaults(c)
        connection = values["background_connection"]
        wait = analysis_queue.hold(c, connection)
        active = running.get("analysis", 0) if limits is not None else c.execute(
            "SELECT count(*) FROM jobs WHERE kind='agent' AND scope='@analysis' AND status='running'"
        ).fetchone()[0]
        if (active >= values["analysis_concurrency"] or not analysis_queue.ready(c, wait)
                or ai_permissions.waiting_for_model(c)):
            allowed += " AND (jobs.kind!='agent' OR jobs.scope IS NOT '@analysis')"
    # Interrupt invalidates the token immediately. Until perform() finishes
    # draining the process it may still be writing files or notebook outputs.
    # Apply the usual conflict test to its live lease, not to unrelated files.
    r = c.execute(
        f"""SELECT jobs.id, jobs.kind, jobs.scope, {EXECUTION_LANE} AS lane FROM jobs WHERE status='queued' AND available<=? {allowed}
            AND (kind!='research_run' OR NOT EXISTS
                (SELECT 1 FROM jobs other
                 WHERE other.kind='research_run' AND
                   (other.status='running' OR (other.status='cancelled' AND other.stage='stopping'
                                              AND other.expires>unixepoch())) AND (
                     (other.scope=jobs.scope AND (
                         NOT coalesce(json_extract(jobs.payload,'$.editor_execution'),0)
                         OR NOT coalesce(json_extract(other.payload,'$.editor_execution'),0)
                         OR json_extract(jobs.payload,'$.name')=json_extract(other.payload,'$.name')))
                     OR (json_extract(jobs.payload,'$.runtime.kind')='live'
                         AND json_extract(other.payload,'$.runtime.kind')='live'
                         AND json_extract(jobs.payload,'$.runtime.target')=json_extract(other.payload,'$.runtime.target')))))
            ORDER BY CASE WHEN kind='agent' AND scope IS NOT '@analysis' THEN 0
                 WHEN kind IN ('parse','pdf_navigation') AND EXISTS (SELECT 1 FROM reader_tabs t WHERE t.closed IS NULL
                     AND t.asset=json_extract(jobs.payload,'$.asset')) THEN 0
                 WHEN lane='tool' OR kind IN ('build','parse') THEN 1
                 WHEN kind IN ('agent','literature','ocr') THEN 3 ELSE 2 END, created, jobs.rowid LIMIT 1""",
        args,
    ).fetchone()
    if not r:
        return None
    token = uid("lease")
    if r["lane"] == "analysis":
        token = f"analysis:{os.getpid()}:{token}"
        ai_permissions.sync_queued_analysis(c, r["id"])
        analysis_queue.start_probe(c, connection, wait, token)
    c.execute(
        "UPDATE jobs SET status='running',stage='executing',attempt=attempt+1,token=?,expires=?,updated=?,error=NULL WHERE id=?",
        (token, now() + LEASE_SECONDS, now(), r[0]),
    )
    return {**job(c, r["id"]), "lane": r["lane"]}


class LostLease(Exception):
    pass


def perform(j, sessions=None):
    from . import (
        assistant,
        connectors,
        documents,
        library,
        formats,
        appraisal,
        fulltext,
        pdf_input,
    )

    ident = j["id"]
    token = j["token"]
    p = j["payload"]
    kind = j["kind"]
    stop = threading.Event()
    scratch = ExitStack()

    def check(c=None):
        if c is None:
            with db() as connection:
                return check(connection)
        if not c.execute(
            "SELECT 1 FROM jobs WHERE id=? AND token=? AND status='running'",
            (ident, token),
        ).fetchone():
            raise LostLease()

    def heartbeat():
        while not stop.wait(6):
            try:
                with db(True) as c:
                    c.execute(
                        "UPDATE jobs SET expires=?,updated=? WHERE id=? AND ((token=? AND status='running') "
                        "OR (kind='research_run' AND stage='stopping' AND status='cancelled' AND attempt=?))",
                        (now() + LEASE_SECONDS, now(), ident, token, j["attempt"]),
                    )
            except sqlite3.OperationalError:
                if stop.wait(1):
                    return

    last_stage = None

    def stage(value):
        nonlocal last_stage
        if value == last_stage:
            return
        with db(True) as c:
            updated = c.execute(
                "UPDATE jobs SET stage=?,updated=? WHERE id=? AND token=? AND status='running'",
                (value, now(), ident, token),
            )
            if updated.rowcount != 1:
                raise LostLease()
        last_stage = value

    from .io_wait import job_check

    cancellation = job_check.set(check)
    reporting = _stage_writer.set(stage)
    threading.Thread(target=heartbeat, daemon=True).start()
    try:
        check()
        result = {}
        if kind == "agent":
            result = assistant.execute(p["run"], check, sessions)
        elif kind == "research_run":
            from . import research_runs

            def report_resources(usage):
                snapshot = dump({"resources": usage})
                try:
                    with db() as c:
                        # One replaceable sample per run. Cancellation drops the lease,
                        # but its matching process can still deliver its final reading.
                        c.execute("PRAGMA busy_timeout=150")
                        c.execute(
                            """UPDATE jobs SET result=? WHERE id=? AND (
                               (status='running' AND token=?) OR (status='cancelled' AND ?
                               AND json_extract(result,'$.resources.started_at')=
                                   json_extract(?,'$.resources.started_at')))""",
                            (snapshot, ident, token, usage["finished"], snapshot),
                        )
                except sqlite3.OperationalError:
                    # A busy database should not delay a computation or its stop control.
                    pass

            result = research_runs.execute(p, check, report_resources)
        elif kind == "build":
            result = documents.compile_snapshot(p["id"], check, scratch)
        elif kind == "discover":
            key = sha(dump([p["provider"], p["query"], p.get("limit", 12), 1]).encode())
            cache = data_path("cache/discovery/" + key + ".json")
            if cache.exists() and now() - cache.stat().st_mtime < 86400:
                result = json.loads(cache.read_text())
            else:
                from .store import atomic

                result = connectors.query_provider(
                    p["provider"], p["query"], p.get("limit", 12)
                )
                check()
                atomic(cache, dump(result).encode())
        elif kind == "enrich":
            stage("lookup_metadata")
            candidates = connectors.query_provider(p["provider"], p["query"], 1)
            valid = []
            for item in candidates:
                ids, _ = library.identity(item["record"])
                if ids.get(p["scheme"]) == p["expected"]:
                    valid.append(item)
            require(valid, "来源没有返回相同的精确标识")
        elif kind == "download":
            stage("locate_pdf")
            with db() as c:
                work = p.get("work") or j["scope"]
                info = fulltext.target(c, work, p["version"])
                current = fulltext.existing(c, p["version"])
            content = None
            if not current or p.get("explicit"):
                if "url" in p:
                    stage("download_pdf")
                    content = connectors.download_open_pdf(p["url"])
                    result = {"url": fulltext.source_label(p["url"])}
                else:
                    result, content = fulltext.retrieve(info, check)
                if content is not None:
                    scratch.callback(pdf_input.close, content)
                    if p.get("explicit"):
                        fulltext.check_source(info, p["url"])
                        result.update(fulltext.verify_candidate(info, content))
                    stage("save_pdf")
        elif kind == "pdf_navigation":
            from . import pdf_navigation
            stage("index_pdf_navigation")
            with db() as c:
                a = library.asset(c, p["asset"])
                require(a["sha"] == p["sha"], "PDF 已更改", 409)
                indexed = bool(pdf_navigation.cached(c, a))
            # Check the lease periodically without opening a connection for every page.
            last_check = time.monotonic()

            def check_navigation():
                nonlocal last_check
                if time.monotonic() - last_check >= .25:
                    check()
                    last_check = time.monotonic()

            parts = None if indexed else pdf_navigation.coordinates(a, check_navigation)
        elif kind in ("parse", "ocr"):
            stage("extract_text" if kind == "parse" else "recognize_text")
            with db() as c:
                a = library.asset(c, p["asset"])
                pages = [r["seq"] for r in c.execute(
                    "SELECT seq,body,data FROM extraction_sections WHERE asset=? ORDER BY seq", (a["id"],)
                ) if formats.wants_ocr(r["body"], json.loads(r["data"]))] if kind == "ocr" else []
            if kind == "parse":
                parts = formats.asset_sections(a, check)
                stage("index_pdf_navigation" if formats.kind(a["filename"]) == "pdf" else "index_text")
            else:
                library.verified_asset_path(a)
                recognized = formats.ocr(a, pages, check) if pages else {}
                if any(recognized.values()):
                    stage("index_pdf_navigation" if formats.kind(a["filename"]) == "pdf" else "index_text")
        elif kind == "literature":
            stage("prepare_record")
        elif kind == "reindex":
            from .maintenance import rebuild

            result = rebuild(check)
        elif kind == "embedding":
            from .maintenance import embed

            result = embed(p, check)
        with db(True) as c:
            check(c)
            if kind == "agent":
                s = decoded(
                    c.execute(
                        "SELECT snapshot FROM runs WHERE id=?", (p["run"],)
                    ).fetchone(),
                    "snapshot",
                )["snapshot"]
                if s.get("module_chat"):
                    from . import chat_sources

                    chat_sources.remember_citations(c, s, result["answer"])
                    if s.get("workspace_type") == "learning":
                        from . import themes
                        themes.finish_preview(c, s, result["answer"])
                if s.get("review_translation"):
                    from . import review_language
                    review_language.finish(c, s["review_translation"], p["run"], result["answer"])
                else:
                    appraisal.finish(c, p["run"], result["answer"])
                assistant.event(
                    c,
                    p["run"],
                    "answer_record",
                    assistant.structured_answer(s, result["answer"]),
                )
                c.execute(
                    "UPDATE runs SET answer=?,usage=? WHERE id=?",
                    (result["answer"], dump(result.get("usage")), p["run"]),
                )
            elif kind == "build":
                from . import writing_build

                pdf_path = writing_build.publish_build(c, result)
                c.execute(
                    "UPDATE builds SET log=?,args=?,pdf=?,dependencies=? WHERE id=?",
                    (
                        result["log"],
                        dump(result["args"]),
                        result["pdf"],
                        dump(result.get("dependencies", [])),
                        p["id"],
                    ),
                )
                origin = setting(c, "reader_build:" + p["id"])
                if origin and result.get("status") == "succeeded" and result.get("pdf"):
                    from .store import set_setting

                    source = library.asset(c, origin["asset"])
                    compiled = library.attach(
                        c,
                        origin["version"],
                        source["filename"].rsplit(".", 1)[0] + ".pdf",
                        pdf_path.read_bytes(),
                        "build:" + p["id"],
                        published=pdf_path,
                    )
                    set_setting(c, "compiled_asset:" + p["id"], compiled["id"])
            elif kind == "enrich":
                item = valid[0]
                before = fulltext.target(c, p["work"], p["version"]) if p.get("version") else None
                if p.get("version"):
                    v = c.execute(
                        "SELECT label FROM versions WHERE id=? AND work=?",
                        (p["version"], p["work"]),
                    ).fetchone()
                    require(v, "补全目标版本已改变", 409)
                    meta = {**item["record"], "version": v[0]}
                    ids, _ = library.identity(meta)
                    if ids.get("arxiv"):
                        meta["arxiv"] = ids["arxiv"]
                    item = {**item, "record": meta}
                result = library.import_record(
                    c,
                    item["record"],
                    item["provider"],
                    item["raw"],
                    work_id=p["work"],
                    fetch_original=False,
                )
                if before:
                    after = fulltext.target(c, p["work"], p["version"])
                    prior = fulltext.progress(c, p["work"], p["version"]) or {}
                    if prior.get("status") in ("ambiguous", "unavailable") and any(
                        before[k] != after[k] for k in ("ids", "open_url", "url")
                    ):
                        fulltext.request(c, p["work"], p["version"], retry=True)
            elif kind == "download":
                target = fulltext.target(c, work, p["version"])
                current = fulltext.existing(c, p["version"])
                if current and not p.get("explicit"):
                    result = {"status": "ready", "asset_id": current}
                elif not fulltext.same_target(info, target):
                    require(not p.get("explicit"), "下载期间条目标识或版本已改变，请核对后重试", 409)
                    c.execute(
                        "UPDATE jobs SET status='queued',stage='queued',token=NULL,available=? WHERE id=?",
                        (now(), ident),
                    )
                    return
                elif content is not None:
                    asset = library.attach(
                        c,
                        p["version"],
                        fulltext.filename(target),
                        content,
                        fulltext.source_label(result["url"]),
                    )
                    result.update(
                        status="downloaded", asset_id=asset["id"], sha=asset["sha"]
                    )
            elif kind == "pdf_navigation":
                if parts is not None:
                    pdf_navigation.install_coordinates(c, a, parts)
                result = {"asset": a["id"]}
            elif kind == "parse":
                result = formats.index(c, a, parts)
                result["enrichment_jobs"] = library.enrich_identity(
                    c, a["work"], a["version"], parts[0]["body"] if parts else ""
                )
                appraisal.schedule(c, a["work"], a["version"])
            elif kind == "ocr":
                for page, lines in recognized.items():
                    formats.apply_ocr(c, a, page, lines)
                result = {
                    "recognized": sum(bool(lines) for lines in recognized.values()),
                    "attempted": len(recognized),
                }
                if result["recognized"]:
                    library.enrich_identity(c, a["work"], a["version"], "\n".join(
                        r["text"] for r in recognized.get(0, [])))
                    from . import pdf_navigation
                    pdf_navigation.build(c, a, [json.loads(r[0]) for r in c.execute(
                        "SELECT data FROM extraction_sections WHERE asset=? ORDER BY seq", (a["id"],))])
                appraisal.schedule(c, a["work"], a["version"])
            elif kind == "literature":
                result = appraisal.process(c, p)
            status = (
                result.get("status", "succeeded") if kind in ("build","research_run") else "succeeded"
            )
            error = ("计算失败，请查看运行日志" if kind=="research_run" else "编译失败，请查看构建日志") if status=="failed" else None
            terminal(c, j, status, error)
            analysis_queue.finish_probe(c, j)
            c.execute(
                "UPDATE jobs SET status=?,stage='finished',result=?,error=?,progress=100,token=NULL,updated=? WHERE id=?",
                (status, dump(result), error, now(), ident),
            )
    except LostLease:
        pass
    except Exception as e:
        # Avoid exposing secret-bearing request URLs from HTTP clients.
        msg = (
            (type(e).__name__ + " · 无法连接来源")
            if isinstance(e, httpx.RequestError)
            else str(e)[:3000]
        )
        with db(True) as c:
            try:
                check(c)
            except LostLease:
                return
            if analysis_queue.postpone(c, j, msg, e):
                return
            if (
                isinstance(e, (connectors.Temporary, httpx.RequestError))
                and kind != "agent"
                and j["attempt"] < 3
            ):
                delay = max(getattr(e, "delay", 0), 4 ** j["attempt"])
                c.execute(
                    "UPDATE jobs SET status='queued',stage='backoff',token=NULL,error=?,available=? WHERE id=?",
                    (msg, now() + delay, ident),
                )
            else:
                c.execute(
                    "UPDATE jobs SET status='failed',stage='failed',token=NULL,error=?,updated=? WHERE id=?",
                    (msg, now(), ident),
                )
                terminal(c, j, "failed", msg)
    finally:
        stop.set()
        _stage_writer.reset(reporting)
        job_check.reset(cancellation)
        scratch.close()
        if kind == "research_run":
            with db(True) as c:
                c.execute("UPDATE jobs SET stage='cancelled' WHERE id=? AND status='cancelled' AND stage='stopping' AND attempt=?", (ident, j["attempt"]))


def _cancel_leases(c, tokens):
    # A second service may be finishing a previous generation. Never cancel
    # its jobs, a reassigned lease or work still waiting in the queue.
    for ident, token in c.execute("SELECT id,token FROM jobs WHERE status='running'").fetchall():
        if token in tokens:
            cancel(c, ident)


def worker(stop=None, *, interrupt=None):
    import logging
    from . import worker_wakeup
    from .chat_sessions import ModuleSessions, next_prepare
    from .maintenance import poll_changes
    from .store import initialize

    initialize()
    with db(True) as c:
        analysis_queue.expire_dead_workers(c)
    with db() as c:
        background = min(6, max(2, int(setting(c, "preferences", {}).get("concurrency", 3))))
    limits = {"chat": CHAT_SLOTS, "tool": CHAT_TOOL_SLOTS, "background": background,
              "research": 2, "download": background, "chat_search": CHAT_TOOL_SLOTS, "search": min(background, 2)}
    sessions = ModuleSessions()
    pending = {}
    scanning = warming = None
    last_scan = 0

    def submitted(future):
        # Completion can release a slot while the dispatcher is sleeping.
        future.add_done_callback(lambda _: worker_wakeup.notify())
        return future

    try:
        # Threads are created lazily. Only granted leases enter the pool. The live
        # lane budgets below can grow without restarting or cancelling other lanes.
        with worker_wakeup.listener() as wait, ThreadPoolExecutor(max_workers=sys.maxsize) as pool:
            while stop is None or not stop.is_set():
                pending = {f: item for f, item in pending.items() if not f.done()}
                busy = Counter(lane for lane, _ in pending.values())
                if scanning and scanning.done():
                    if scanning.exception():
                        logging.getLogger(__name__).warning("Workspace scan failed: %s", type(scanning.exception()).__name__)
                    scanning = None
                if warming and warming.done():
                    if warming.exception():
                        logging.getLogger(__name__).warning("Could not prepare the Codex conversation: %s", type(warming.exception()).__name__)
                    warming = None
                if not scanning and busy["background"] < background and time.monotonic() - last_scan >= 12:
                    sessions.release_inactive(pool)
                    scanning = submitted(pool.submit(poll_changes))
                    last_scan = time.monotonic()
                if scanning:
                    busy["background"] += 1

                with db(True) as c:
                    limits["analysis"] = ai_permissions.defaults(c)["analysis_concurrency"]
                    lanes = [lane for lane, limit in limits.items() if busy[lane] < limit]
                    j = claim(c, [token for _, token in pending.values()], lanes=lanes, limits=limits)
                    prepare = next_prepare(c) if not j and not warming else None
                if j:
                    f = submitted(pool.submit(perform, j, sessions))
                    pending[f] = (j["lane"], j["token"])
                    continue
                if prepare:
                    warming = sessions.prepare(pool, prepare)
                    if warming:
                        submitted(warming)
                # Backoff deadlines and work from older clients also make progress.
                wait(0.3)
            # Do this before leaving the executor. Active tasks observe the
            # cancelled lease and run their normal subprocess cleanup paths.
            if interrupt is not None and interrupt.is_set() and pending:
                with db(True) as c:
                    _cancel_leases(c, {token for _, token in pending.values()})
    finally:
        sessions.close()
