"""One request, one decision. Only the page, never the credential, reaches a worker."""
import json
import re
import threading
import time

import httpx

from . import chat_approval
from . import approval_memory as memory, live_context, native_host, public_web, site_accounts
from .store import AtlasError, db, dump, now, require, sha, uid

METHOD = "website_access"
ACTIVE = "r.status IN ('running','waiting') AND a.decision IS NULL"
_submitting = set()
_windows = {}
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


def window_state(ident):
    with _lock:
        return {"desktop": native_host.available(), "opened": ident in _windows}


def _close(ident):
    with _lock:
        window = _windows.pop(ident, None)
    if window:
        try:
            site_accounts._native(window, "cancelVerification", ticket=ident)
        except (AtlasError, OSError):
            pass  # The desktop or user may already have closed this window.


def discard_finished():
    """Release the browser if the turn was stopped while the user was away."""
    with _lock:
        items = _windows.keys() - _submitting
    if items:
        with db() as c:
            active = {row[0] for row in c.execute(
                f"SELECT a.id FROM approvals a JOIN runs r ON r.id=a.run WHERE {ACTIVE} AND a.method=?", (METHOD,))}
        for ident in items - active:
            _close(ident)


def _window_target(c, ident, run, request):
    # Never take the address, session, or permission from the button's payload.
    require(request.get("verification") and native_host.available(), "Verification unavailable", 409)
    if request.get("browser_action"):
        from .research_locations import snapshot_binding
        snapshot_binding(c, json.loads(c.execute("SELECT snapshot FROM runs WHERE id=?", (run,)).fetchone()[0]))
        row, preview = site_accounts.browser_request(c, run, request["browser_action"])
        require(preview["url"] == request["url"] and preview["method"] == request["method"],
                "Website request changed", 409)
        return row
    # A public-page prompt must not borrow a connected account, even for a redirect.
    return {"id": "account_" + sha(ident.encode())[:20], "provider": "site",
            "origin": site_accounts.origin(request["url"]), "temporary": True}


def respond(ident, payload):
    """A credential is submitted to the exact challenged URL, outside any DB transaction."""
    action = payload.get("action")
    require(action in ("skip", "retry", "excerpt", "bearer", "open", "continue"), "Invalid decision", 422)
    with _lock:
        require(ident not in _submitting, "此请求正在处理", 409)
        _submitting.add(ident)
    try:
        with db() as c:
            run, request = _pending(c, ident)
            if action in ("open", "continue"):
                window = _window_target(c, ident, run, request)
        url = request["url"]
        result = None
        decision = "decline"
        if action in ("open", "continue"):
            if action == "continue":
                with _lock:
                    require(_windows.get(ident) == window, "请先打开验证窗口", 409)
            result = site_accounts._native(window, "openVerification" if action == "open" else "finishVerification",
                ticket=ident, url=url, method=request.get("method", "open"), temporary=window.get("temporary", False))
            if action == "open":
                with _lock:
                    _windows[ident] = window
                try:
                    with db() as c:
                        _pending(c, ident)
                        _window_target(c, ident, run, request)
                except Exception:
                    _close(ident)
                    raise
                return {"opened": True}
            require(result.get("status") == "ok", "请先完成网站验证", 409)
            if request.get("method") in site_accounts.BROWSER_CONTROLS:
                result = {"status": "not_executed", "verified": True,
                          "message": "User verified access. No action was replayed. Read the page again before acting."}
            else:
                result["source"] = "user_verified_page"
        elif action == "bearer":
            scope = payload.get("scope", "once")
            require(scope in ("once", *memory.SCOPES), "Invalid scope", 422)
            token = payload.get("value")
            require(request.get("bearer") is True and url.startswith("https://") and isinstance(token, str)
                    and re.fullmatch(r"[a-zA-Z0-9_~+./=-]{1,4096}", token), "请检查访问令牌", 422)
            try:
                result = public_web.read(request, bearer=token)
            except (AtlasError, OSError, ValueError, httpx.HTTPError):
                raise AtlasError("授权读取失败，请核实网址和令牌或改用摘录", 422) from None
        elif action == "retry":
            require(not request.get("browser_action"), "Use the verification window", 422)
            try:
                result = public_web.read(request)
            except AtlasError:
                raise AtlasError("仍无法访问，请提供获准分享的摘录或跳过此页", 422) from None
        elif action == "excerpt":
            require(request.get("method") not in site_accounts.BROWSER_CONTROLS, "Invalid decision", 422)
            text = payload.get("value")
            require(isinstance(text, str) and text.strip() and len(text) <= 12000, "请提供获准分享的网页摘录", 422)
            result = {"url": url, "text": text.strip(), "source": "user_provided_excerpt",
                      "retrieved": now(), "version": sha(text.encode()), "next_offset": None}
        with db(True) as c:
            _pending(c, ident)
            if action == "bearer" and scope in memory.SCOPES:
                from .agent_authority import _remember
                grant = memory.remember(c, memory.page(url), memory.conversation(c, run), scope)
                _remember(grant["id"], token)
            if action == "continue":
                verified = _window_target(c, ident, run, request)
                if request.get("browser_action"):
                    site_accounts.verified(c, verified)
            if result is not None:
                decision = "page:" + live_context._put(run, "page:" + ident, dump(result).encode())
            c.execute("UPDATE approvals SET decision=? WHERE id=?", (decision, ident))
        _close(ident)
        return {"updated": True}
    finally:
        with _lock:
            _submitting.discard(ident)


def wait_for_page(snapshot, args, challenge, check):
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
    elif address.scheme == "https":
        try:
            site_accounts.origin(request["url"])
        except AtlasError:
            pass
        else:
            request["verification"] = "public"
    for field in ("offset", "link_offset"):
        if field in args:
            request[field] = max(0, int(args[field]))
    return _wait(snapshot, request, check)


def wait_for_browser(snapshot, action_id, preview, problem, check):
    url = preview["url"]
    reason = ("redirect" if problem.get("verification") == "redirect" else
              "denied" if problem.get("http") == 403 else "login")
    return _wait(snapshot, {"url": url, "domain": httpx.URL(url).netloc.decode("ascii"),
                            "status": problem.get("http", 200), "verification": reason,
                            "browser_action": action_id, "method": preview["method"]}, check)


def saved_page(c, run, ident):
    """Only the service process has the bearer. Never return it to chat workers."""
    from .agent_authority import session_token
    row = c.execute("SELECT request,decision FROM approvals WHERE run=? AND id=? AND method=?",
                    (run, ident, METHOD)).fetchone()
    require(row and (row[1] or "").startswith("checking:"), "Invalid request", 403)
    req = json.loads(row[0])
    require(req.get("bearer") and req["url"].startswith("https://"), "Invalid request", 403)
    grant = memory.lookup(c, memory.page(req["url"]), memory.conversation(c, run))
    if grant.get("id") != row[1].partition(":")[2]:
        return {}
    token = session_token(grant["id"])
    if token:
        try:
            return public_web.read(req, bearer=token)
        except (AtlasError, OSError, ValueError, httpx.HTTPError):
            pass
    return {}


def _wait(snapshot, request, check):
    from .assistant import event

    run = snapshot["run_id"]
    ident = uid("approval")
    with db(True) as c:
        check(c)
        # Don't make the user reject a loop of identical requests within the same run.
        if c.execute("""SELECT 1 FROM approvals WHERE run=? AND method=? AND decision='decline'
                        AND json_extract(request,'$.url')=?""", (run, METHOD, request["url"])).fetchone():
            return {"status": "declined", "url": request["url"]}
        grant = request.get("bearer") and memory.lookup(c, memory.page(request["url"]), memory.conversation(c, run))
        c.execute("INSERT INTO approvals VALUES(?,?,?,?,?)", (ident, run, METHOD, dump(request),
                  "checking:" + grant["id"] if grant else None))
        if not grant:
            event(c, run, "approval", {"id": ident, "method": METHOD, "request": request})
    try:
        if grant:
            with db() as c:
                check(c)
                result = live_context.authorized_page(c, snapshot, ident)
            with db(True) as c:
                check(c)
                if result and memory.lookup(c, memory.page(request["url"]), memory.conversation(c, run)) == grant:
                    c.execute("UPDATE approvals SET decision='used' WHERE id=?", (ident,))
                    return result
                memory.forget(c, id=grant["id"])
                c.execute("UPDATE approvals SET decision=NULL WHERE id=?", (ident,))
                event(c, run, "approval", {"id": ident, "method": METHOD, "request": request})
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
            chat_approval.poll(check, ident)
        if decision in ("superseded", "cancelled"):
            return {**chat_approval.skipped(), "url": request["url"]}
        return {"status": "declined", "url": request["url"]}
    finally:
        with db(True) as c:
            c.execute("UPDATE approvals SET decision='cancelled' WHERE id=? AND decision IS NULL", (ident,))

