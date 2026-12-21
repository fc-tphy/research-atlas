"""Durable retries for read-only literature model jobs, isolated from chat and local work."""

import os
import re
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime

import httpx

from . import ai_permissions
from .store import dump, now, require, set_setting, setting


def expire_dead_workers(c):
    """At startup reclaim dead owners immediately. Live draining workers keep their leases."""
    rows = c.execute("""SELECT id,token FROM jobs WHERE scope='@analysis' AND status='running'
                        AND token LIKE 'analysis:%'""").fetchall()
    for jid, token in rows:
        pid = token.split(":")[1]
        if not pid.isdecimal() or not 0 < int(pid) < 2**31:
            continue
        try:
            os.kill(int(pid), 0)  # Existence check, no signal delivered.
        except ProcessLookupError:
            c.execute("UPDATE jobs SET expires=0 WHERE id=? AND token=?", (jid, token))
        except PermissionError:
            pass  # Unknown ownership uses normal heartbeat expiry.


def problem(message, exc=None):
    """Only transport, temporary service and usage failures are replayable."""
    detail = getattr(exc, "detail", None)
    if isinstance(detail, dict) and detail.get("connection_limit"):
        return "budget"
    info = detail.get("codexErrorInfo") if isinstance(detail, dict) else None
    if isinstance(info, dict):
        for key in ("httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected"):
            if key in info:
                status = info[key].get("httpStatusCode") if isinstance(info[key], dict) else None
                if status:
                    message = f"HTTP {status} " + message
                else:
                    return "network"
    if info == "usageLimitExceeded" or re.search(r"\busage limit\b|insufficient_quota|quota exceeded|额度耗尽", message, re.I):
        return "quota"
    if re.search(r"\bHTTP\s*(?:status\s*)?(?:400|401|403|404|422)\b", message, re.I):
        return None
    if re.search(r"\b(?:HTTP\s*(?:status\s*)?429|rate limit(?:ed| exceeded)?|too many requests)\b", message, re.I):
        return "throttle"
    if info == "serverOverloaded" or re.search(
        r"\b(?:HTTP\s*(?:status\s*)?(?:408|425|500|502|503|504|529)|temporarily unavailable|server overloaded)\b",
        message, re.I,
    ):
        return "service"
    if isinstance(exc, (httpx.TransportError, ConnectionError, TimeoutError)) or re.search(
        r"stream disconnected|connection (?:reset|refused|aborted|closed|lost)|network (?:error|is unreachable)"
        r"|transport error|timed out|unexpected eof|broken pipe|Codex app-server 已退出|无法连接来源",
        message, re.I,
    ):
        return "network"
    if message == "工作进程中断，执行结果待核对" or message == "interrupted":
        return "interrupted"
    return None


def reset_time(c, connection, message, exc, t):
    detail = getattr(exc, "detail", None)
    retry = detail.get("retry_after") if isinstance(detail, dict) else None
    if retry:
        try:
            value = str(retry).strip()
            deadline = t + int(value) if value.isdecimal() else parsedate_to_datetime(value).timestamp()
            if deadline > t:
                return deadline
        except (ValueError, TypeError, OverflowError, OSError):
            pass
    if connection == "codex":
        account = setting(c, "chat.cli_limits", {}).get("limits", {}).get("codex", {})
        resets = [w["resetsAt"] for w in (account.get("primary"), account.get("secondary"))
                  if w and w.get("usedPercent", 0) >= 100 and isinstance(w.get("resetsAt"), (float, int))
                  and w["resetsAt"] > t]
        if resets:
            return max(resets)
        # The installed CLI sometimes supplies only a local time in its error message.
        match = re.search(r"try again at (\w{3} \d{1,2})(?:st|nd|rd|th)?(, \d{4} \d{1,2}:\d{2} [AP]M)", message, re.I)
        if match:
            try:
                deadline = datetime.strptime("".join(match.groups()), "%b %d, %Y %I:%M %p").timestamp()
                if deadline > t:
                    return deadline
            except (ValueError, OverflowError, OSError):
                pass
    return None


def _key(connection):
    return "analysis.wait:" + connection


def hold(c, connection):
    return setting(c, _key(connection), {})


def clear_limit(c, connection):
    if hold(c, connection).get("reason") == "budget":
        c.execute("DELETE FROM settings WHERE key=?", (_key(connection),))
        c.wake_worker = True


def _probe_running(c, wait):
    return bool(wait.get("probe") and c.execute(
        "SELECT 1 FROM jobs WHERE status='running' AND token=?", (wait["probe"],)
    ).fetchone())


def ready(c, wait):
    return not wait or (wait["until"] <= now() and not _probe_running(c, wait))


def start_probe(c, connection, wait, token):
    # This lease is selected in the same write transaction as the claim. A stopped
    # probe cannot strand the queue because its lease is checked on every claim.
    if wait:
        set_setting(c, _key(connection), {**wait, "probe": token})


def finish_probe(c, j):
    if j["kind"] == "agent" and j["scope"] == "@analysis":
        c.execute("""DELETE FROM settings WHERE key GLOB 'analysis.wait:*'
                     AND json_extract(value,'$.probe')=?""", (j["token"],))


def retry_now(c):
    connection = ai_permissions.defaults(c)["background_connection"]
    wait = hold(c, connection)
    if wait and not _probe_running(c, wait):
        set_setting(c, _key(connection), {**wait, "until": 0})
        c.wake_worker = True
    return {"ready": True}


def _pause(c, connection, cause, message, exc):
    t = now()
    previous = hold(c, connection)
    # Several in-flight papers can fail together. Count only one outage, and
    # never shorten a provider deadline because another socket disconnected.
    if previous.get("until", 0) > t and previous["reason"] == "quota" and cause != "quota":
        return
    if cause == "budget":
        from .connection_usage import policy
        if policy(c, connection).get("enabled"):
            current = datetime.fromtimestamp(t, timezone.utc)
            until = datetime(current.year + (current.month == 12), current.month % 12 + 1,
                             1, tzinfo=timezone.utc).timestamp()
            set_setting(c, _key(connection), {"reason": cause, "until": until})
        return
    deadline = reset_time(c, connection, message, exc, t)
    if previous.get("until", 0) > t and previous["reason"] == cause and not deadline:
        return
    streak = previous.get("streak", 0) + 1 if previous.get("reason") == cause else 1
    delay, ceiling = {"network": (5, 120), "service": (15, 300), "throttle": (30, 600),
                      "quota": (900, 3600)}[cause]
    until = deadline or t + min(ceiling, delay * 2 ** min(streak - 1, 8))
    set_setting(c, _key(connection), {"reason": cause, "until": max(until, previous.get("until", 0)), "streak": streak})


def _resume(c, job_id, run, cause, message):
    # Keep the reading session and the billing history. A fresh provider thread
    # starts from the last verified memo rather than replaying a partial turn.
    t = now()
    c.execute("""UPDATE jobs SET status='queued', stage='resuming',token=NULL,expires=NULL,
                 available=?,updated=?,error=? WHERE id=?""", (t, t, message, job_id))
    c.execute("""UPDATE runs SET status='queued',turn=NULL,thread=NULL,ended=NULL,error=NULL
                 WHERE id=?""", (run,))
    c.execute("INSERT INTO events(run,type,data,created) VALUES(?,?,?,?)",
              (run, "analysis_retry", dump({"reason": cause}), t))
    c.wake_worker = True


def postpone(c, j, message, exc=None):
    if j["kind"] != "agent" or j["scope"] != "@analysis":
        return False
    reason = problem(message, exc)
    if not reason:
        return False
    run = j["payload"]["run"]
    row = c.execute("""SELECT coalesce(json_extract(snapshot,'$.connection'),backend)
                       FROM runs WHERE id=? AND status IN ('queued','running')
                       AND json_extract(snapshot,'$.analysis_only')=1""", (run,)).fetchone()
    if not row:
        return False
    if reason != "interrupted":
        _pause(c, row[0], reason, message, exc)
    _resume(c, j["id"], run, reason, message)
    return True


def check_paper(c, run, snapshot):
    """Check current consent and identity again immediately before sending any review."""
    review = snapshot["paper_review"]
    work = snapshot["current_object_id"]
    valid = c.execute("""
        SELECT 1 FROM literature_jobs l JOIN objects o ON o.id=l.work AND o.deleted=0
        JOIN versions v ON v.id=l.version AND v.work=l.work
        WHERE l.run=? AND l.work=? AND l.version=? AND json_extract(l.data,'$.status')='analyzing'
        AND (json_extract(o.data,'$.analysis_policy')='full' OR
             (json_extract(o.data,'$.analysis_policy')='abstract' AND ?='abstract'))
        AND (l.scope='' OR EXISTS (SELECT 1 FROM objects target WHERE target.id=l.scope AND target.deleted=0
             AND target.rev=json_extract(l.data,'$.target_revision')))
        AND (? IS NULL OR EXISTS (SELECT 1 FROM assets a WHERE a.version=l.version AND a.id=? AND a.sha=?))
    """, (run, work, review["version"], review["policy"], review.get("asset"), review.get("asset"),
          review.get("asset_sha"))).fetchone()
    require(valid, "文献或分析授权已改变", 409)


def recoverable(c, ident=None):
    # Historical failures are opt-in only. A superseding analysis, explicit
    # cancellation, deleted record, or invalid review must stay out of this set.
    rows = c.execute("""
        SELECT j.id,l.run,j.error FROM jobs j JOIN literature_jobs l ON j.idem='agent:'||l.run
        JOIN objects o ON o.id=l.work AND o.deleted=0
        JOIN versions v ON v.id=l.version AND v.work=l.work
        WHERE j.kind='agent' AND j.scope='@analysis' AND j.status IN ('failed','needs_review')
        AND (? IS NULL OR j.id=?) AND json_extract(l.data,'$.status')='waiting_model'
        AND json_extract(o.data,'$.analysis_policy') IN ('abstract','full')
        AND json_extract(o.data,'$.analysis_policy')=json_extract(l.data,'$.policy')
        AND (l.scope='' OR EXISTS (SELECT 1 FROM objects target WHERE target.id=l.scope AND target.deleted=0
             AND target.rev=json_extract(l.data,'$.target_revision')))
    """, (ident, ident))
    return [(jid, run, error) for jid, run, error in rows if problem(error or "")]


def recover(c, ident=None):
    count = 0
    for jid, run, error in recoverable(c, ident):
        c.execute("""UPDATE literature_jobs SET data=json_remove(json_set(data,'$.status','analyzing'),'$.error')
                     WHERE run=?""", (run,))
        _resume(c, jid, run, problem(error), error)
        count += 1
    if count:
        ai_permissions.sync_queued_analysis(c, ident)
    return {"recovered": count}


def overview(c):
    values = ai_permissions.defaults(c)
    connection = values["background_connection"]
    wait = hold(c, connection)
    queued = c.execute("SELECT 1 FROM jobs WHERE status='queued' AND scope='@analysis' AND kind='agent' LIMIT 1").fetchone()
    state = None
    if queued and ai_permissions.waiting_for_model(c):
        state = {"reason": "model"}
    elif queued and wait:
        state = {"reason": wait["reason"], "until": wait["until"], "probing": _probe_running(c, wait)}
    return {"concurrency": values["analysis_concurrency"], "recoverable": len(recoverable(c)), "wait": state}
