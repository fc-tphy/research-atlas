"""Small, read-only projections of the worker queue for the activity page."""

from . import analysis_queue, job_usage, task_retention
from .review_reading import ReviewOutput
from .store import dump, require
from .task_retention import group_filter


BUCKETS = {
    "queued": "status='queued'",
    "attention": "status NOT IN ('queued','running','succeeded','cancelled')",
    "succeeded": "status='succeeded'",
    "cancelled": "status='cancelled'",
}


def _legacy_review_step(c, run, started, reading_navigation, level, read, total):
    if not started and not read:
        return "prepare_review"
    if total and (read or 0) < total:
        step = "read_and_check_navigation" if reading_navigation else "read_original"
    else:
        step = "compose_abstract" if level == "abstract" else "compose_review"
    # An already-running older worker records only final-turn messages and reading receipts.
    # Use its last output item's actual fields until that worker finishes the turn.
    last = c.execute(
        """SELECT type,json_extract(data,'$.item_id') AS item,
                  CASE WHEN type='message' THEN json_extract(data,'$.text') END AS body
           FROM events WHERE run=? AND type IN ('text','message') ORDER BY cursor DESC LIMIT 1""",
        (run,),
    ).fetchone()
    if not last:
        return step
    output = ReviewOutput(step, navigation=bool(reading_navigation))
    if last["type"] == "message":
        return output.feed(last["body"] or "")
    for (delta,) in c.execute(
        """SELECT json_extract(data,'$.text') FROM events WHERE run=? AND type='text'
           AND json_extract(data,'$.item_id') IS ? ORDER BY cursor""", (run, last["item"]),
    ):
        output.feed(delta or "")
    return output.step


def _rows(c, group, condition, args=(), *, newest=False, history=False, limit=-1, offset=0, selected=None):
    order = "updated DESC, sequence DESC" if newest else "created, sequence"
    display_order = "j.updated DESC, j.sequence DESC" if newest else "j.created, j.sequence"
    if history:
        order = "h.archived_at DESC, " + order
        display_order = "j.archived_at DESC, " + display_order
    # Page by job first. Reading evidence, model snapshots and paper titles are
    # resolved only for the visible rows. Never load prompts, PDFs or full results.
    rows = c.execute(f"""
        WITH selected AS (
            SELECT id,kind,scope,status,stage,attempt,error,progress,created,updated,available,
                   jobs.rowid AS sequence, h.archived_at, json_extract(payload,'$.run') AS run,
                   json_extract(payload,'$.work') AS work, json_extract(payload,'$.version') AS version,
                   json_extract(payload,'$.asset') AS asset, json_extract(payload,'$.id') AS build,
                   json_extract(payload,'$.query') AS query, json_extract(payload,'$.provider') AS provider,
                   CASE WHEN kind='download' AND status='succeeded' THEN json_extract(result,'$.status') END AS outcome
            FROM jobs LEFT JOIN job_history h ON h.job=jobs.id WHERE ({group}) AND ({condition})
            ORDER BY {order} LIMIT ? OFFSET ?
        )
        SELECT j.id,j.kind,j.status,j.stage,j.attempt,j.error,j.progress,j.created,j.updated,j.available,
               j.provider,j.outcome,a.filename,j.archived_at,b.entry,
               CASE WHEN j.kind='agent' AND j.scope IS NOT '@analysis' THEN cv.title
                    WHEN j.kind='discover' THEN j.query
                    ELSE coalesce(o.title,a.filename,j.query,cv.title) END AS subject,
               CASE WHEN j.kind='agent' AND j.scope='@analysis' THEN
                    CASE WHEN l.work IS NULL AND json_type(r.snapshot,'$.review_translation')='object'
                         THEN 'translation' ELSE 'paper_review' END
                    WHEN j.kind='agent' THEN 'chat' ELSE j.kind END AS operation,
               r.backend,r.id AS agent_run,json_extract(r.snapshot,'$.connection') AS connection,
               coalesce(nullif(json_extract(model_event.data,'$.model'),''),
                        nullif(json_extract(r.snapshot,'$.model'),'')) AS model,
               nullif(json_extract(model_event.data,'$.model'),'') IS NOT NULL AS model_reported,
               CASE WHEN j.status='running' THEN json_extract(l.data,'$.coverage.read') END AS passages_read,
               CASE WHEN j.status='running' THEN json_extract(l.data,'$.coverage.total') END AS passages_total,
               CASE WHEN j.status='running' AND j.stage IN ('executing','queued') AND j.scope='@analysis'
                    THEN r.id END AS legacy_run,
               r.turn IS NOT NULL AS started,
               CASE WHEN j.status='running' AND j.stage IN ('executing','queued') THEN
                   length(json_extract(r.snapshot,'$.paper_review.reading.navigation_prompt'))>0 END AS reading_navigation,
               CASE WHEN j.status='running' THEN json_extract(l.data,'$.evidence_level') END AS evidence_level
        FROM selected j
        LEFT JOIN runs r ON j.kind='agent' AND r.id=j.run
        LEFT JOIN events model_event ON model_event.cursor=(
            SELECT cursor FROM events WHERE run=r.id AND type IN ('model','analysis_retry') AND j.status!='queued'
            ORDER BY cursor DESC LIMIT 1)
        LEFT JOIN conversations cv ON cv.id=r.conversation
        LEFT JOIN literature_jobs l ON l.rowid=(SELECT rowid FROM literature_jobs WHERE run=r.id LIMIT 1)
        LEFT JOIN assets a ON a.id=j.asset
        LEFT JOIN versions v ON v.id=coalesce(j.version,a.version)
        LEFT JOIN builds b ON j.kind='build' AND b.id=j.build
        LEFT JOIN objects o ON o.id=coalesce(j.work,l.work,v.work,b.owner,
            CASE WHEN j.scope='@analysis' THEN json_extract(r.snapshot,'$.current_object_id') END,
            j.scope)
        ORDER BY {display_order}
    """, (*args, limit, offset))
    from . import ai_permissions, model_connections
    labels = {}
    waiting = ai_permissions.waiting_for_model(c)
    items = []
    for row in rows:
        item = dict(row)
        if item["agent_run"]:
            item.update(model_connections.display_labels(c, item["connection"] or item["backend"], item["model"], labels))
            item["waiting_for_model"] = waiting and item["status"] == "queued" and item["operation"] in ("paper_review", "translation")
        item["model_reported"] = bool(item["model_reported"])
        agent_run = item.pop("agent_run")
        item["token_usage"] = job_usage.report(c, agent_run, detail=item["id"] == selected) if agent_run else None
        run, started = item.pop("legacy_run"), item.pop("started")
        navigation, level = item.pop("reading_navigation"), item.pop("evidence_level")
        step = None
        if item["status"] == "running":
            if item["stage"] not in ("executing", "queued", "recovered"):
                step = item["stage"]
            elif item["operation"] == "paper_review":
                step = _legacy_review_step(c, run, started, navigation, level,
                                           item["passages_read"], item["passages_total"])
            else:
                step = {"download": "retrieve_pdf", "enrich": "lookup_metadata", "parse": "extract_text",
                        "ocr": "recognize_text", "translation": "translate_review",
                        "literature": "prepare_record"}.get(item["operation"])
        if agent_run and item["status"] == "running" and c.execute(
            "SELECT 1 FROM approvals WHERE run=? AND decision IS NULL", (agent_run,)
        ).fetchone():
            step = "awaiting_approval"
        item["current_step"] = step
        items.append(item)
    return items


def overview(c, group, bucket, offset, limit, selected=None, repeated=None):
    scope = group_filter(group)
    settings = task_retention.policy(c, group) if group != "all" else None
    where = f"({scope}) AND h.job IS NULL"
    require(bucket in ("auto", "history") or bucket in BUCKETS, "未知任务筛选")
    require(offset >= 0 and 1 <= limit <= 100, "任务分页参数无效")
    by_status = dict(c.execute(f"""SELECT CASE WHEN h.job IS NULL THEN status ELSE 'history' END,count(*)
          FROM jobs LEFT JOIN job_history h ON h.job=jobs.id
          WHERE ({scope}) AND h.cleared_at IS NULL GROUP BY 1"""))
    history = by_status.pop("history", 0)
    total = sum(by_status.values())
    counts = {name: by_status.get(name, 0) for name in ("running", "queued", "succeeded", "cancelled")}
    counts["attention"] = total - sum(counts.values())
    counts["total"] = total
    if bucket == "auto":
        bucket = next((name for name in BUCKETS if counts[name]), "queued")
    repeats, args = {}, ()
    if bucket == "history":
        condition = "h.job IS NOT NULL AND h.cleared_at IS NULL"
        row_scope, length = scope, history
    else:
        row_scope, condition, length = where, BUCKETS[bucket], counts[bucket]
    if bucket == "attention" and length and settings and settings["merge_failures"]:
        repeats = task_retention.failures(c, group)[1]
        if repeated:
            ids = repeats.get(repeated, [])
            condition += " AND jobs.id IN (SELECT value FROM json_each(?))"
            args, length = (dump(ids),), len(ids)
        elif repeats:
            ids = [i for older in repeats.values() for i in older]
            condition += " AND jobs.id NOT IN (SELECT value FROM json_each(?))"
            args, length = (dump(ids),), length - len(ids)
    elif repeated:
        length = 0
    offset = min(offset, max(0, (length - 1) // limit) * limit)
    running = _rows(c, where, "status='running'", selected=selected) if counts["running"] else []
    rows = _rows(c, row_scope, condition, args, newest=bucket != "queued", history=bucket == "history",
                 limit=limit, offset=offset, selected=selected) if length else []
    for item in rows:
        if item["id"] in repeats:
            item["repeat_count"] = len(repeats[item["id"]]) + 1
    detail = next((r for r in (*running, *rows) if r["id"] == selected), None)
    if detail and detail["token_usage"]:
        full = detail["token_usage"]
        detail["token_usage"] = {k: v for k, v in full.items() if k not in ("calls", "complete_calls")}
        detail = {**detail, "token_usage": full}
    elif selected and detail is None:
        detail = next(iter(_rows(c, scope, "id=? AND h.cleared_at IS NULL", (selected,), selected=selected)), None)
    analysis = analysis_queue.overview(c) if group != "chat" else None
    if analysis and analysis["wait"]:
        for job in [*rows, *([detail] if detail else [])]:
            if job["operation"] in ("paper_review", "translation") and job["status"] == "queued":
                job["analysis_wait"] = analysis["wait"]
    return {"counts": counts, "running": running, "bucket": bucket, "rows": rows, "analysis": analysis,
            "history_count": history, "list_count": length, "retention": settings,
            "offset": offset, "limit": limit, "selected": detail}
