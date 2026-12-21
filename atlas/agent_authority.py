"""User decisions for foreground Git, forge and web actions, shared by all providers."""
import json
import threading
import time
from pathlib import Path

from . import research_locations
from .store import AtlasError, data_dir, db, dump, require, set_setting, setting, sha, uid

METHOD = "agent_action"
PREFIX = "chat.action-grant."
FIELDS = {"action": "string", "reason": "string", "data": "object"}
TOOLS = {
    "git_workspace": (
        "Use Git in the active local project, data.project=linked project ID, or data.directory=absolute folder "
        "already granted via file permissions. Git uses separate saved rules or in-chat permission. "
        "Actions: status, diff (+staged bool), log, branches, conflicts, init, stage/unstage (paths array), commit "
        "(message, optional author and email), create_branch/switch/delete_branch/merge (branch), rename_branch "
        "(branch,new_branch), resolve (side ours/theirs,paths; or edit then stage), abort_merge, remotes, "
        "add_remote (remote,url), fetch/pull/push (remote name default origin, branch; HTTPS or SSH). "
        "Use explicit paths for staging. Never use a shell for Git. Supply a specific reason and data={} if empty.",
        FIELDS,
    ),
    "forge_request": (
        "Manage GitHub or GitLab with saved permissions or in-chat approval. data.provider github/gitlab, repo 'owner/name', "
        "kind issue or pr (GitLab merge request), number, body object of provider API fields, optional query object "
        "and server (HTTPS origin). Actions list, get, create, update, comment (body.body text), close, reopen, "
        "merge, comments or create_repo (body.name, optional GitHub org). Never include credentials. "
        "For other endpoints use online_request.",
        FIELDS,
    ),
    "online_request": (
        "Perform an authorized public HTTPS API request to any website. action is the HTTP verb. "
        "data.url, optional headers, JSON body or form or text. Use for online changes and authenticated calls. "
        "Never supply passwords, cookies, tokens or keys. The user enters credentials privately at approval. "
        "Use read_web_page/search_web for ordinary public browsing.",
        FIELDS,
    ),
}

# Secrets live only in the HTTP service. Worker processes use the private live
# channel with a run-bound approval id. Neither model arguments nor sqlite hold keys.
_lock = threading.Lock()
_vault = {}


def _secret_key(ident):
    return data_dir(), ident


def _forget(ident):
    with _lock:
        _vault.pop(_secret_key(ident), None)


def _stored(c):
    return [json.loads(row[0]) for row in c.execute(
        "SELECT value FROM settings WHERE key GLOB ?", (PREFIX + "*",))]


def grants(c, owner):
    return [g for g in _stored(c) if g["scope"] == "permanent" or g["owner"] == owner]


def revoke(c, ident):
    require(setting(c, PREFIX + ident), "授权已失效", 404)
    c.execute("DELETE FROM settings WHERE key=?", (PREFIX + ident,))
    _forget(ident)
    return {"updated": True}


def _validate_token(token):
    require(isinstance(token, str) and token.isascii() and token.isprintable()
            and 0 < len(token.strip()) <= 8192, "请输入有效的访问令牌")


def _remember(ident, token, *, once=False):
    with _lock:
        for k, (_, until) in list(_vault.items()):
            if until < time.monotonic():
                _vault.pop(k, None)
        _vault[_secret_key(ident)] = (token.strip(), time.monotonic() + 300 if once else float("inf"))


def _subject(name, access, target, identity):
    return sha(dump([name, access, target, identity]).encode())


def _site_subject(access, target, headers):
    from .agent_web import _address
    return _subject("https_origin", access, str(_address(target).copy_with(path="/")), headers)


def workspace_root(c, owner):
    """Suggest the same working folder as chat, without creating a workspace."""
    from . import documents, exploration
    binding = research_locations.binding(c, owner)
    if not owner.startswith("@"):
        return Path(binding["root"])
    module, _, pid = owner[1:].partition(":")
    if pid and module == "writing":
        return documents.manuscript_folder(c, pid)
    if pid and module == "learning" and setting(c, "explore.project." + pid):
        return data_dir() / exploration.project(c, pid)["dir"]
    return data_dir() / "workspace-files" / module


def describe(c, owner):
    from .research_access import folder_key
    key = folder_key(research_locations.binding(c, owner))
    rows = grants(c, owner)
    with _lock:
        for row in rows:
            row["needsToken"] = row["auth"] != "none" and _secret_key(row["id"]) not in _vault
            row["inactive"] = row["scope"] == "project" and row["binding"] != key
    return rows


def _manual_target(c, owner, payload):
    """Derive the same grant keys as the tools. Never take a subject, binding,
    command, file grant or authorization header from the settings client."""
    from . import agent_git, agent_web

    def field(key):
        value = payload.get(key, "")
        require(isinstance(value, str) and len(value) < 4096 and value.isprintable(), "Invalid target")
        return value.strip()

    kind, access = field("kind"), field("access")
    if kind == "git":
        root = research_locations.location(field("path"))
        require(root.is_dir() and not data_dir().is_relative_to(root)
                and (not root.is_relative_to(data_dir()) or root == workspace_root(c, owner)),
                "Choose a local repository folder")
        require(access in {"read", "write", *agent_git.SYNC}, "Invalid Git permission")
        git = root / ".git"
        require(not git.is_symlink() and (not git.exists() or git.is_dir()), "Use a standalone repository")
        target, auth = str(root), ["none"]
        if access in agent_git.SYNC:
            target, auth = agent_git.sync_target(root, access, field("remote"), field("branch"))
        identity = agent_git.repo_identity(root)
        return {"kind": kind, "access": access, "target": target,
                "subject": _subject("git_workspace", access, target, identity),
                "pending": not identity[2]}, auth
    site = payload.get("site") is True and kind == "web"
    if kind == "web":
        name = "online_request"
        url = agent_web._address(field("url"))
        require(not url.query and (not site or url.path == "/"), "Use a site origin or an endpoint without query parameters")
        plan = agent_web.plan(name, access, {"url": str(url)})
    else:
        name = "forge_request"
        resource, _, action = access.partition(".")
        if access == "read":
            resource, action = "issue", "list"
        plan = agent_web.plan(name, action, {"provider": kind, "server": field("server"),
                              "repo": field("repo"), "kind": resource, "number": 1})
    req = plan["request"]
    require(req["access"] == access and not req["onceOnly"], "This operation requires individual approval")
    target = req["target"]
    subject = (_site_subject(access, target, plan["identity"]) if site
               else _subject(name, access, target, plan["identity"]))
    return {"kind": kind, "access": access, "target": target, "site": site, "subject": subject}, req["auth"]


def save_rule(c, payload):
    from .research_access import folder_key
    owner, ident = payload.get("owner"), payload.get("id")
    require(isinstance(owner, str) and owner, "Invalid workspace")
    key = folder_key(research_locations.binding(c, owner))
    scope, policy = payload.get("scope"), payload.get("policy")
    require(scope in ("project", "permanent") and policy in ("ask", "allow", "block"), "Invalid permission")
    rows = grants(c, owner)
    old = next((g for g in rows if g["id"] == ident), None)
    require(not ident or old, "授权已失效", 409)
    grant, methods = _manual_target(c, owner, payload)
    # A chat approval can include specific custom headers. Keep that exact
    # identity when changing only its policy or scope.
    if (old and grant["kind"] == "web" and not old.get("site") and not grant["site"]
            and (grant["target"], grant["access"]) == (old["target"], old["access"])):
        grant["subject"] = old["subject"]
    auth = payload.get("auth", "none") if policy == "allow" else "none"
    require(auth in methods, "不支持此授权方式")
    grant.update(id=uid("action"), owner=owner, binding=key, scope=scope, policy=policy, auth=auth)
    require(not any(g["id"] != ident and _duplicate(g, grant) for g in rows),
            "This rule already exists. Edit it instead.", 409)
    if auth != "none":
        token = payload.get("token", "")
        if (not token and old and old["auth"] == auth and old["subject"] == grant["subject"]
                and old["scope"] == scope and (scope == "permanent" or old["binding"] == key)):
            with _lock:
                token = _vault.get(_secret_key(ident), ("",))[0]
        _validate_token(token)
    if old:
        revoke(c, ident)
    set_setting(c, PREFIX + grant["id"], grant)
    if auth != "none":
        _remember(grant["id"], token)
    return {"id": grant["id"], "updated": True}


def _bind_initialized(c, plan):
    """An uninitialized folder rule never approves init itself. Pin to the newly
    created repository only after its individually authorized init succeeds."""
    from .agent_git import repo_identity
    root = plan["root"]
    identity = repo_identity(root)
    if identity[:2] != plan["identity"][:2] or not identity[2]:
        return
    for g in _stored(c):
        if (g.get("pending") and g["target"].split("\n")[0] == str(root)
                and g["subject"] == _subject("git_workspace", g["access"], g["target"], plan["identity"])):
            g["pending"] = False
            g["subject"] = _subject("git_workspace", g["access"], g["target"], identity)
            set_setting(c, PREFIX + g["id"], g)


def _duplicate(g, grant):
    return (g["subject"] == grant["subject"] and g["scope"] == grant["scope"]
            and (g["scope"] == "permanent" or
                 (g["owner"], g["binding"]) == (grant["owner"], grant["binding"])))


def _permitted(g, req):
    return _matches(g, req) and g.get("policy", "allow") == "allow"


def respond(ident, payload):
    scope = payload.get("scope")
    require(scope in ("decline", "once", "project", "permanent"), "授权范围无效")
    with db(True) as c:
        row = c.execute("""SELECT a.request FROM approvals a JOIN runs r ON r.id=a.run
            WHERE a.id=? AND a.method=? AND a.decision IS NULL AND r.status IN ('waiting','running')""",
            (ident, METHOD)).fetchone()
        require(row, "此授权请求已结束", 409)
        req = json.loads(row[0])
        decision = "decline"
        if scope != "decline":
            auth = payload.get("auth", "none")
            require(auth in req["auth"], "不支持此授权方式")
            require(not req.get("onceOnly") or scope == "once", "此操作需要单独确认")
            token = payload.get("token", "")
            if auth != "none":
                _validate_token(token)
            grant = {k: req[k] for k in ("owner", "binding", "kind", "access", "target", "subject")}
            grant.update(id=uid("action"), scope=scope, auth=auth)
            if scope == "once":
                grant["id"] = ident
                decision = "once:" + auth
            else:
                for g in _stored(c):
                    if _duplicate(g, grant):
                        revoke(c, g["id"])
                set_setting(c, PREFIX + grant["id"], grant)
                decision = grant["id"]
            if auth != "none":
                _remember(grant["id"], token, once=scope == "once")
        c.execute("UPDATE approvals SET decision=? WHERE id=?", (decision, ident))
    return {"updated": True}


def _matches(grant, req):
    if not grant or req.get("onceOnly"):
        return False
    if (grant["scope"] != "permanent" and
            (grant["owner"], grant["binding"]) != (req["owner"], req["binding"])):
        return False
    if grant.get("policy") == "block" and grant["kind"] == req["kind"] == "web":
        # Changing headers must not turn a blocked request into an approval
        # prompt. Allow rules still require the reviewed header identity.
        from .agent_web import _address
        target = req["target"]
        if grant.get("site"):
            target = str(_address(target).copy_with(path="/"))
        return grant["access"] == req["access"] and grant["target"] == target
    return grant["subject"] == (req.get("siteSubject") if grant.get("site") else req["subject"])


def credential(c, run, ident):
    """Private channel only. Check both the requesting turn and the authorized operation."""
    row = c.execute("SELECT request,decision FROM approvals WHERE run=? AND id=? AND method=?",
                    (run, ident, METHOD)).fetchone()
    require(row and row[1] and row[1] != "decline", "此授权请求已结束", 403)
    decision = row[1]
    once = decision.startswith("once:")
    if once:
        auth = decision[5:]
    else:
        grant = setting(c, PREFIX + decision)
        require(_permitted(grant, json.loads(row[0])), "授权已失效", 403)
        auth = grant["auth"]
    if auth == "none":
        return {"auth": auth}
    with _lock:
        key = _secret_key(ident if once else decision)
        entry = _vault.pop(key, None) if once else _vault.get(key)
        if entry and entry[1] >= time.monotonic():
            return {"auth": auth, "secret": entry[0]}
    return {"expired": True}


def _plan(c, snapshot, name, args):
    from . import agent_git, agent_web
    require(name in TOOLS and snapshot.get("mode") == "agent", "工具超出会话权限", 403)
    research_locations.snapshot_binding(c, snapshot)
    data, reason, action = args.get("data", {}), args.get("reason"), args.get("action")
    require(isinstance(data, dict) and isinstance(reason, str) and isinstance(action, str)
            and reason.strip() and len(reason) <= 1000, "Specify the action, data and a short reason")
    if name == "git_workspace":
        plan = agent_git.plan(c, snapshot, action, data)
    else:
        plan = agent_web.plan(name, action, data)
    req = plan["request"]
    req.update(reason=reason, owner=research_locations.owner(snapshot), binding=snapshot.get("access_key", ""),
               subject=_subject(name, req["access"], req["target"], plan.get("identity")))
    if name == "online_request" and not data.get("headers"):
        req["siteSubject"] = _site_subject(req["access"], req["target"], plan["identity"])
    return plan


def call(snapshot, name, args, key, check):
    from . import agent_git, agent_web, assistant, live_context
    run = snapshot["run_id"]
    ident = "action_" + sha(dump([run, key]).encode())
    receipt = "action:" + ident
    digest = sha(dump([name, args]).encode())
    with db() as c:
        check(c)
        old = c.execute("SELECT input_hash,result FROM receipts WHERE key=?", (receipt,)).fetchone()
        if old:
            require(old[0] == digest, "同一操作的输入已改变", 409)
            return json.loads(old[1])
        plan = _plan(c, snapshot, name, args)
    req = plan["request"]
    req["signature"] = digest

    def prompt(c):
        assistant.event(c, run, "approval", {"id": ident, "method": METHOD, "request": req})

    with db(True) as c:
        check(c)
        existing = c.execute("SELECT request FROM approvals WHERE id=?", (ident,)).fetchone()
        if existing:
            require(json.loads(existing[0]) == req, "操作目标已变化，请重新请求", 409)
        else:
            matches = [g for g in grants(c, req["owner"]) if _matches(g, req)]
            # Workspace exceptions override shared rules. Within one scope,
            # prefer the exact endpoint over a whole-site permission.
            matches.sort(key=lambda g: (g["scope"] != "project", bool(g.get("site")), g.get("policy") != "block"))
            rule = matches[0] if matches else {}
            decision = {"ask": None, "block": "decline"}.get(rule.get("policy"), rule.get("id"))
            c.execute("INSERT INTO approvals VALUES(?,?,?,?,?)",
                      (ident, run, METHOD, dump(req), decision))
            if not decision:
                prompt(c)
    while True:
        with db() as c:
            check(c)
            row = c.execute("SELECT decision FROM approvals WHERE id=?", (ident,)).fetchone()
            require(row, "此授权请求已结束", 409)
            decision = row[0]
            if decision == "decline":
                return {"status": "declined", "service": req["kind"], "action": req["action"], "target": req["target"]}
            if decision:
                auth = live_context.action_credential(c, snapshot, ident)
                if not auth.get("expired"):
                    break
        if decision:
            # A persisted permission can survive a restart, its credential cannot.
            with db(True) as c:
                check(c)
                if c.execute("UPDATE approvals SET decision=NULL WHERE id=? AND decision=?", (ident, decision)).rowcount:
                    prompt(c)
        time.sleep(.25)

    def guard(c):
        check(c)
        if not decision.startswith("once:"):
            require(_permitted(setting(c, PREFIX + decision), req), "授权已失效", 403)

    def monitor():
        with db() as c:
            guard(c)

    with db(True) as c:
        guard(c)
        current = _plan(c, snapshot, name, args)
        current["request"]["signature"] = digest
        require(current == plan, "操作目标已变化，请重新请求", 409)
        # A retry after a dropped response must never replay an external mutation.
        started = {"status": "started", "message": "Check the target before retrying. Outcome unknown."}
        if not c.execute("INSERT OR IGNORE INTO receipts VALUES(?,?,?)",
                         (receipt, digest, dump(started))).rowcount:
            return json.loads(c.execute("SELECT result FROM receipts WHERE key=?", (receipt,)).fetchone()[0])

    try:
        execute = agent_git.execute if name == "git_workspace" else agent_web.execute
        result = execute(plan, auth, monitor)
    except (OSError, ValueError, AtlasError) as exc:
        result = {"status": "error", "message": str(exc)[:300] if isinstance(exc, AtlasError)
                  else "Operation interrupted. Verify the target before retrying."}
    result.update(action=req["action"], target=req["target"], service=req["kind"])
    with db(True) as c:
        if name == "git_workspace" and req["action"] == "init" and result.get("status") == "ok":
            _bind_initialized(c, plan)
        # Do not silently replay a rejected credential, including a remembered
        # anonymous choice on an endpoint that requires authentication.
        rejected = result.get("http") in (401, 403) or (
            req["kind"] == "git" and result.get("exit_code") and
            any(msg in result.get("output", "").lower() for msg in (
                "authentication failed", "could not read username", "permission denied (publickey",
                "requested url returned error: 403", "requested url returned error: 401")))
        if rejected and not decision.startswith("once:") and setting(c, PREFIX + decision):
            revoke(c, decision)
            result["authorization"] = "Ask for fresh authorization on the next request."
        c.execute("UPDATE receipts SET result=? WHERE key=?", (dump(result), receipt))
        check(c)
    return result
