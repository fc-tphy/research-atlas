"""Activity history is a projection: a job can also be a durable receipt or result."""
from __future__ import annotations

import hashlib
from collections import defaultdict

from . import ai_permissions, analysis_queue, jobs
from .store import db, dump, now, require, set_setting, setting

DAY = 86400
BATCH = 64
GROUPS = ("background", "chat")
DEFAULTS = dict(enabled=True, succeeded_days=7, cancelled_days=1, failed_days=30,
                history_days=90, archive_resolved=True, merge_failures=True)
TERMINAL = ("succeeded", "cancelled", "failed")


def install(c):
    # An additive, disposable index. Leave the queue schema and its version alone.
    c.execute("CREATE INDEX IF NOT EXISTS job_activity_time ON jobs(status,updated)")
    c.execute("""CREATE TABLE IF NOT EXISTS job_history(
        job TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
        archived_at REAL NOT NULL, cleared_at REAL
    ) WITHOUT ROWID""")
    c.execute("""CREATE TRIGGER IF NOT EXISTS job_history_reactivated
        AFTER UPDATE OF status ON jobs WHEN OLD.status != NEW.status
        AND OLD.status IN ('succeeded','cancelled','failed')
        BEGIN DELETE FROM job_history WHERE job=OLD.id; END""")


def group_filter(group):
    require(group in ("all", *GROUPS), "未知任务分组")
    visible = "(kind!='research_run' OR json_extract(payload,'$.archive_deleted') IS NULL)"
    if group == "all":
        return visible
    lane = "='background'" if group == "background" else " IN ('chat','tool')"
    return f"{visible} AND ({jobs.JOB_LANE}){lane}"


def policy(c, group):
    require(group in GROUPS, "未知任务分组")
    return {**DEFAULTS, **setting(c, "jobs.retention." + group, {})}


def configure(c, group, changes):
    values = policy(c, group)
    require(isinstance(changes, dict), "任务设置无效")
    for key, value in changes.items():
        if key == "concurrency" and group == "background":
            ai_permissions.save(c, {"analysis_concurrency": value})
            continue
        require(key in DEFAULTS, "任务设置无效")
        if key.endswith("_days"):
            require(value is None or type(value) is int and 0 <= value <= 36500, "任务保留天数无效")
        else:
            require(type(value) is bool, "任务设置无效")
        values[key] = value
    set_setting(c, "jobs.retention." + group, values)
    set_setting(c, "jobs.last_cleanup." + group, 0)
    return values


def _targets(c, where, kinds, oldest):
    # Read just the target identity, never the chat prompt, snapshot or file contents.
    # A retry of a chat turn inherits runs.task. Another turn in that chat does not.
    rows = c.execute(f"""
        WITH scoped AS (
            SELECT jobs.id, jobs.kind, jobs.scope, jobs.status, jobs.updated, jobs.rowid AS seq,
                   jobs.payload
            FROM jobs LEFT JOIN job_history h ON h.job=jobs.id
            WHERE updated >= ? AND jobs.kind IN (SELECT value FROM json_each(?))
            AND ({where}) AND (
                (status='failed' AND h.job IS NULL) OR
                (status='succeeded' AND (
                    kind!='download' OR json_extract(result,'$.status') IN ('downloaded','ready'))))
        )
        SELECT j.id,j.kind,j.scope,j.status,j.updated,j.seq,
          CASE j.kind
            WHEN 'build' THEN CASE WHEN b.entry IS NOT NULL THEN
              json_array(b.owner,b.entry,b.engine,json_extract(cfg.value,'$.target.id')) END
            WHEN 'agent' THEN CASE WHEN r.task IS NOT NULL THEN json_array(r.conversation,r.task) END
            WHEN 'research_run' THEN CASE WHEN json_extract(j.payload,'$.input_sha') IS NOT NULL THEN
              json_remove(j.payload,'$.run','$.ai','$.grant_revision') END
            WHEN 'discover' THEN json_remove(j.payload,'$.run')
            WHEN 'literature' THEN json_remove(j.payload,'$.generation','$.manual')
            ELSE json(j.payload)
          END AS target
        FROM scoped j
        LEFT JOIN builds b ON j.kind='build' AND b.id=json_extract(j.payload,'$.id')
        LEFT JOIN settings cfg ON cfg.key='writing.build.'||b.id
        LEFT JOIN runs r ON j.kind='agent' AND r.id=json_extract(j.payload,'$.run')
        ORDER BY j.updated DESC, j.seq DESC
    """, (oldest, kinds))
    for row in rows:
        yield row, (row["kind"], row["scope"], row["target"] or row["id"])


def failures(c, group):
    """Return resolved failures and consecutive failures of each target, newest first."""
    where = group_filter(group)
    # Don't scan historical model jobs to group a few recent build errors.
    kinds, oldest = c.execute(f"""SELECT json_group_array(DISTINCT jobs.kind), min(jobs.updated)
        FROM jobs LEFT JOIN job_history h ON h.job=jobs.id
        WHERE status='failed' AND h.job IS NULL AND ({where})""").fetchone()
    if oldest is None:
        return set(), {}
    resolved, successful, heads = set(), set(), {}
    repeats = defaultdict(list)
    for row, key in _targets(c, where, kinds, oldest):
        if row["status"] == "succeeded":
            successful.add(key)
            heads.pop(key, None)
        else:
            ident = row["id"]
            if key in successful:
                resolved.add(ident)
            head = heads.setdefault(key, ident)
            if head != ident:
                repeats[head].append(ident)
    return resolved, dict(repeats)


# Review, authorization and recovery are never resolved by a housekeeping action.
_SAFE = """status IN ('succeeded','cancelled','failed')
    AND NOT (stage='stopping' AND coalesce(expires,0)>?)
    AND NOT EXISTS (SELECT 1 FROM runs WHERE runs.id=json_extract(jobs.payload,'$.run')
                    AND runs.status IN ('queued','running','waiting','needs_review'))
    AND coalesce(json_extract(jobs.payload,'$.run'),'') NOT IN
        (SELECT run FROM approvals WHERE decision IS NULL)"""


def _due(days, stamp, current):
    return days is not None and stamp is not None and stamp <= current - days * DAY


def _duplicates(c, ids):
    # These fields also exist in the authoritative build/run. Only prune exact copies.
    for start in range(0, len(ids), BATCH):
        rows = c.execute("""
            SELECT j.id, CASE j.kind WHEN 'build' THEN 'log' ELSE 'answer' END AS field,
                   length(CAST(CASE j.kind WHEN 'build' THEN b.log ELSE r.answer END AS BLOB)) AS size
            FROM jobs j LEFT JOIN builds b ON j.kind='build' AND b.id=json_extract(j.payload,'$.id')
            LEFT JOIN runs r ON j.kind='agent' AND r.id=json_extract(j.payload,'$.run')
            WHERE j.id IN (SELECT value FROM json_each(?)) AND
                 ((b.log!='' AND json_extract(j.result,'$.log')=b.log) OR
                  (r.answer!='' AND json_extract(j.result,'$.answer')=r.answer))
            """, (dump(ids[start:start + BATCH]),))
        yield from rows


def _plan(c, group, bucket, ids, current):
    rules = policy(c, group)
    require(bucket in ("due", "succeeded", "attention", "cancelled", "history"), "未知任务筛选")
    require(ids is None or (bucket != "due" and isinstance(ids, list) and ids
                           and all(isinstance(i, str) for i in ids)), "任务选择无效")
    where = group_filter(group)
    params = [current]
    if bucket != "due":
        where += " AND " + ("h.job IS NOT NULL" if bucket == "history" else "h.job IS NULL AND status=?")
        if bucket != "history":
            params.append("failed" if bucket == "attention" else bucket)
    if ids is not None:
        where += " AND jobs.id IN (SELECT value FROM json_each(?))"
        params.append(dump(ids))
    resolved = failures(c, group)[0] if bucket == "due" and rules["archive_resolved"] else set()
    protected = {item[0] for item in analysis_queue.recoverable(c)} if group == "background" else set()
    actions = []
    rows = c.execute(f"""
        SELECT jobs.id,status,updated,h.archived_at FROM jobs
        LEFT JOIN job_history h ON h.job=jobs.id
        WHERE {_SAFE} AND ({where}) AND h.cleared_at IS NULL ORDER BY jobs.rowid
    """, params)
    for jid, status, updated, archived in rows:
        if jid in protected:
            continue
        if archived is not None:
            if bucket != "due" or _due(rules["history_days"], archived, current):
                actions.append((jid, status, updated, archived))
        elif bucket != "due" or jid in resolved or _due(rules[status + "_days"], updated, current):
            actions.append((jid, status, updated, None))
    return actions


def _summary(c, group, bucket, actions):
    expired = [row[0] for row in actions if row[3] is not None]
    size = sum(row["size"] for row in _duplicates(c, expired))
    token = hashlib.sha256(dump([group, bucket, actions, size]).encode()).hexdigest()
    return dict(archive=len(actions) - len(expired), purge=len(expired), bytes=size, token=token)


def _idle(c):
    from .storage_backups import busy
    return not (busy() or c.execute("SELECT 1 FROM jobs WHERE status='running' LIMIT 1").fetchone()
                or c.execute("SELECT 1 FROM runs WHERE status IN ('running','waiting') LIMIT 1").fetchone())


def _apply(group, actions, current, *, automatic=False, rules=None):
    counts = dict(archive=0, purge=0, bytes=0)
    for start in range(0, len(actions), BATCH):
        # Writers (including retries) can run between batches. Revalidate the exact
        # version of every row, including the archive timestamp, under the write lock.
        with db(True) as c:
            if automatic and (not _idle(c) or policy(c, group) != rules):
                return None
            batch = actions[start:start + BATCH]
            candidates = c.execute(f"""
                SELECT jobs.id,status,updated,h.archived_at FROM jobs LEFT JOIN job_history h ON h.job=jobs.id
                WHERE {_SAFE} AND ({group_filter(group)}) AND h.cleared_at IS NULL
                AND jobs.id IN (SELECT value FROM json_each(?))
            """, (current, dump([row[0] for row in batch])))
            eligible = {tuple(row) for row in candidates}
            if group == "background" and any(row[1] == "failed" for row in batch):
                protected = {x[0] for x in analysis_queue.recoverable(c)}
                eligible = {row for row in eligible if row[0] not in protected}
            archive, purge = [], []
            for row in batch:
                if row in eligible:
                    (archive if row[3] is None else purge).append(row[0])
            c.executemany("INSERT INTO job_history(job,archived_at) VALUES(?,?)", [(i, current) for i in archive])
            for jid, field, size in list(_duplicates(c, purge)):
                c.execute("""UPDATE jobs SET result=json_set(json_remove(result,?),'$._atlas_ref',?)
                             WHERE id=?""", ("$." + field, field, jid))
                counts["bytes"] += size
            c.executemany("UPDATE job_history SET cleared_at=? WHERE job=?", [(current, i) for i in purge])
            counts["archive"] += len(archive)
            counts["purge"] += len(purge)
    return counts


def cleanup(group, bucket="due", ids=None, token=None):
    current = now()
    with db() as c:
        c.execute("BEGIN")
        actions = _plan(c, group, bucket, ids, current)
        summary = _summary(c, group, bucket, actions)
    if token is None:
        return summary
    require(token == summary["token"], "任务已变化，请重新预览", 409)
    return _apply(group, actions, current)


def tick():
    """Use the existing idle maintenance loop, independently of backup settings."""
    current = now()
    for group in GROUPS:
        with db() as c:
            c.execute("BEGIN")
            rules = policy(c, group)
            last = setting(c, "jobs.last_cleanup." + group, 0)
            if not rules["enabled"]:
                continue
            if last and current < last + DAY:
                # A successful retry or immediate policy should not wait another day.
                statuses = [s for s in TERMINAL if rules[s + "_days"] == 0]
                if rules["archive_resolved"] and "succeeded" not in statuses and c.execute(f"""
                        SELECT 1 FROM jobs LEFT JOIN job_history h ON h.job=jobs.id
                        WHERE status='failed' AND h.job IS NULL AND ({group_filter(group)}) LIMIT 1""").fetchone():
                    statuses.append("succeeded")
                new_archive = rules["history_days"] == 0 and c.execute(f"""
                        SELECT 1 FROM job_history h JOIN jobs ON h.job=jobs.id
                        WHERE h.archived_at>=? AND h.cleared_at IS NULL
                        AND ({group_filter(group)}) LIMIT 1""", (last,)).fetchone()
                if not new_archive and (not statuses or not c.execute(f"""SELECT 1 FROM jobs
                        WHERE updated>? AND status IN (SELECT value FROM json_each(?))
                        AND ({group_filter(group)}) LIMIT 1""", (last, dump(statuses))).fetchone()):
                    continue
            if not _idle(c):
                return
            actions = _plan(c, group, "due", None, current)
        if _apply(group, actions, current, automatic=True, rules=rules) is not None:
            with db(True) as c:
                if policy(c, group) == rules:
                    set_setting(c, "jobs.last_cleanup." + group, current)
