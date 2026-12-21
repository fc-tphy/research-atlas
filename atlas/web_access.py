"""One request, one decision. Only the page, never the credential, reaches a worker."""
import json
import re
import threading
import time

import httpx

from . import live_context, public_web
from .store import AtlasError, db, dump, now, require, sha, uid

METHOD = "website_access"
ACTIVE = "r.status IN ('running','waiting') AND a.decision IS NULL"
_submitting = set()
_lock = threading.Lock()


def pending(c):
    from .research_locations import request_details

    rows = c.execute(f"""
        SELECT a.id,a.method,a.request,a.run,
               json_extract(r.snapshot,'$.workspace_type') AS module,
               coalesce(json_extract(r.snapshot,'$.analysis_only'),0) AS background,
               coalesce(o.title,cv.title) AS title
        FROM approvals a JOIN runs r ON r.id=a.run
        JOIN conversations cv ON cv.id=r.conversation
        LEFT JOIN objects o ON o.id=(SELECT work FROM literature_jobs WHERE run=a.run LIMIT 1)
        WHERE {ACTIVE} AND a.method IN ('website_access','agent_action','use_local_path','request_file_download',
               'item/commandExecution/requestApproval','item/fileChange/requestApproval')
        ORDER BY a.rowid""")
    return [{**dict(row), "request": request_details(row["method"], json.loads(row["request"]))}
            for row in rows]


def _pending(c, ident):
    row = c.execute(f"""SELECT a.run,a.request FROM approvals a JOIN runs r ON r.id=a.run
                        WHERE a.id=? AND a.method=? AND {ACTIVE}""", (ident, METHOD)).fetchone()
    require(row, "此授权请求已结束", 409)
    return row["run"], json.loads(row["request"])


def respond(ident, payload):
    """A credential is submitted to the exact challenged URL, outside any DB transaction."""
    action = payload.get("action")
    require(action in ("skip", "retry", "excerpt", "bearer"), "Invalid decision", 422)
    with _lock:
        require(ident not in _submitting, "此请求正在处理", 409)
        _submitting.add(ident)
    try:
        with db() as c:
            run, request = _pending(c, ident)
        url = request["url"]
        result = None
        decision = "decline"
        if action == "bearer":
            token = payload.get("value")
            require(request.get("bearer") is True and url.startswith("https://") and isinstance(token, str)
                    and re.fullmatch(r"[a-zA-Z0-9_~+./=-]{1,4096}", token), "请检查访问令牌", 422)
            try:
                result = public_web.read(request, bearer=token)
            except (AtlasError, OSError, ValueError, httpx.HTTPError):
                raise AtlasError("授权读取失败，请核实网址和令牌或改用摘录", 422) from None
        elif action == "retry":
            try:
                result = public_web.read(request)
            except AtlasError:
                raise AtlasError("仍无法访问，请提供获准分享的摘录或跳过此页", 422) from None
        elif action == "excerpt":
            text = payload.get("value")
            require(isinstance(text, str) and text.strip() and len(text) <= 12000, "请提供获准分享的网页摘录", 422)
            result = {"url": url, "text": text.strip(), "source": "user_provided_excerpt",
                      "retrieved": now(), "version": sha(text.encode()), "next_offset": None}
        with db(True) as c:
            _pending(c, ident)
            if result is not None:
                decision = "page:" + live_context._put(run, "page:" + ident, dump(result).encode())
            c.execute("UPDATE approvals SET decision=? WHERE id=?", (decision, ident))
        return {"updated": True}
    finally:
        with _lock:
            _submitting.discard(ident)


def wait_for_page(snapshot, args, challenge, check):
    from .assistant import event

    run = snapshot["run_id"]
    address = httpx.URL(challenge.url)
    require(address.scheme in ("https", "http") and address.host and not address.userinfo,
            "Invalid website", 422)
    request = {"url": str(address), "domain": address.netloc.decode("ascii"), "status": challenge.status}
    if challenge.bearer:
        request["bearer"] = True
    elif snapshot.get("analysis_only"):
        # A browser login, paywall or a publisher's anti-bot page cannot be
        # resolved with a secret. Don't stall the automatic review queue.
        with db() as c:
            check(c)
        return {"status": "unavailable", "url": str(address), "http_status": challenge.status,
                "next_step": "Continue with the library original if available. Otherwise use search_web "
                             "with public identifiers to find an open version (e.g. arXiv or an institutional "
                             "repository). Do not retry this page or infer missing evidence."}
    for field in ("offset", "link_offset"):
        if field in args:
            request[field] = max(0, int(args[field]))
    ident = uid("approval")
    with db(True) as c:
        check(c)
        # Don't make the user reject a loop of identical requests within the same run.
        if c.execute("""SELECT 1 FROM approvals WHERE run=? AND method=? AND decision='decline'
                        AND json_extract(request,'$.url')=?""", (run, METHOD, request["url"])).fetchone():
            return {"status": "declined", "url": request["url"]}
        c.execute("INSERT INTO approvals VALUES(?,?,?,?,NULL)", (ident, run, METHOD, dump(request)))
        event(c, run, "approval", {"id": ident, "method": METHOD, "request": request})
    try:
        while True:
            with db() as c:
                check(c)
                row = c.execute("""SELECT a.decision FROM approvals a JOIN runs r ON r.id=a.run
                                   WHERE a.id=? AND a.run=? AND r.status IN ('running','waiting')""",
                                (ident, run)).fetchone()
                require(row, "此授权请求已结束", 409)
                decision = row[0]
                if decision and decision.startswith("page:"):
                    return live_context.read(c, snapshot, "page:" + ident + ":" + decision[5:])
            if decision:
                break
            time.sleep(0.35)
        return {"status": "declined", "url": request["url"]}
    finally:
        with db(True) as c:
            c.execute("UPDATE approvals SET decision='cancelled' WHERE id=? AND decision IS NULL", (ident,))

