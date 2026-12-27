"""User-issued permissions. Only the service/UI records decisions, never the model."""
import json
from urllib.parse import urlsplit

from .store import dump, require, set_setting, setting, sha, uid

PREFIX = "chat.consent."
SCOPES = ("conversation", "all_chats")
SITE_CONTROLS = ("click", "fill", "append", "select", "hover", "press", "scroll", "drag", "canvas")
NATIVE = ("item/commandExecution/requestApproval", "item/fileChange/requestApproval")


def conversation(c, run):
    row = c.execute("SELECT conversation FROM runs WHERE id=?", (run,)).fetchone()
    return (row and row[0]) or ""


def purpose(kind, access, target, *identity):
    # Never put form fields, query strings, command arguments or secrets in the settings UI.
    return dict(kind=kind, access=access, target=target,
                fingerprint=sha(dump([kind, access, target, *identity]).encode()))


def action(req):
    p, acct = req["preview"], req.get("account", {})
    kind, access = req["kind"], req["access"]
    target = req["target"]
    identity = [acct.get("id"), acct.get("revision")]
    if kind == "interface":
        # Consent covers visible navigation in this exact workspace. Never
        # persist temporary control IDs, filenames or search text in grants.
        identity.extend([req["owner"], req["binding"]])
        if access == "connect_ssh":
            identity.append(req["connection"])
    elif kind == "browser":
        if access in ("open", "read"):
            access = "read"
        elif access != "download":
            identity.extend([req["action"], p["url"], p.get("label")])
            if access in ("select", "press", "drag", "canvas"):
                # Handles rotate on every observation. Bind consent to the
                # destination and intent, never to an ephemeral handle.
                identity.append({k: p[k] for k in ("option", "key", "targetLabel", "x", "y", "toX", "toY") if k in p})
    else:
        identity.extend([req["subject"], req["action"]])
        if kind == "web":
            target = target.split("?")[0]
        if req.get("onceOnly"):
            identity.append(p)
    paths = []
    if req.get("source_key"):
        files = [p["file"]] if "file" in p else p.get("files", [])
        paths = [p["folder"] + "/"] if "folder" in p else [f["path"] for f in files]
        identity.extend([req["source_key"], paths])
    spec = purpose(kind, access, target, identity)
    spec["operation"] = access if kind == "interface" or (kind == "browser" and access == "read") else req["action"]
    if paths:
        spec["detail"] = paths[0] + (f" +{len(paths) - 1}" if len(paths) > 1 else "")
    elif kind == "browser" and p.get("label"):
        spec["detail"] = p["label"]
        if extra := p.get("option") or p.get("key") or p.get("targetLabel"):
            spec["detail"] += " → " + extra
    if acct:
        spec["account"] = acct["id"]
    return spec


def site_control(req):
    """An explicit all-controls-of-this-type grant, scoped to one browser login."""
    account = req.get("account") or {}
    if (req["kind"] != "browser" or req["access"] not in SITE_CONTROLS
            or req["action"] != req["access"] or req.get("source_key")
            or account.get("method") != "browser" or account.get("origin") != req["target"]):
        return None
    spec = purpose("browser", req["access"], req["target"], "site", account["id"], account["revision"])
    return dict(spec, operation=req["action"], account=account["id"], siteWide=True)


def native(method, p, snapshot):
    require(method in NATIVE, "Unknown approval", 400)
    command = method == NATIVE[0]
    target = p.get("cwd" if command else "grantRoot") or snapshot.get("workspace_id") or snapshot["workspace_type"]
    # Ignore only identifiers which change from one invocation to the next.
    params = {k: v for k, v in p.items() if k not in ("threadId", "turnId", "itemId", "approvalId", "reason")}
    if not (p.get("command") or p.get("networkApprovalContext") or p.get("grantRoot") or p.get("changes")):
        # An opaque native request has no verifiable re-use boundary.
        params["itemId"] = p.get("itemId") or uid("opaque")
    return purpose("cli", "command" if command else "change", target, params,
                   snapshot.get("access_key"), snapshot.get("workspace_type"), snapshot.get("workspace_id"))


def page(url):
    return purpose("website_access", "GET", urlsplit(url).netloc, url)


def _key(spec, cid):
    return PREFIX + sha(dump([spec["fingerprint"], cid]).encode())


def lookup(c, spec, cid):
    return (cid and setting(c, _key(spec, cid))) or setting(c, _key(spec, "")) or {}


def remember(c, spec, cid, scope, **options):
    require(scope in SCOPES and (scope == "all_chats" or cid), "No active conversation", 409)
    bound = cid if scope == "conversation" else ""
    key = _key(spec, bound)
    old = setting(c, key)
    if old:
        from .agent_authority import _forget
        _forget(old["id"])
    grant = dict(spec, id=uid("consent"), scope=scope, conversation=bound, **options)
    set_setting(c, key, grant)
    return grant


def for_action(c, req, ident=None):
    g = lookup(c, action(req), req.get("conversation"))
    if not g and (site := site_control(req)):
        g = lookup(c, site, "")
    if ident is not None:
        require(ident and g.get("id") == ident, "Permission changed. Request approval again.", 403)
    return g


def entries(c):
    return [(k, json.loads(raw)) for k, raw in c.execute(
        "SELECT key,value FROM settings WHERE key GLOB ?", (PREFIX + "*",))]


def upgrade_saved_actions(c):
    """Move saved actions to the shared key without expanding the action itself."""
    marker = "permissions.shared_actions_v1"
    if setting(c, marker):
        return
    # Only persistent actions live here. Keep one-shot decisions, secret tokens,
    # download destinations and native CLI/file grants out of this migration.
    for key, g in entries(c):
        if (g.get("scope") != "conversation" or g.get("auth", "none") != "none"
                or g.get("kind") not in ("browser", "interface", "github", "gitlab", "web", "git")
                or g.get("destination") or g.get("access") == "connect_ssh"):
            continue
        global_key = _key(g, "")
        if not setting(c, global_key):
            set_setting(c, global_key, dict(g, scope="all_chats", conversation=""))
        c.execute("DELETE FROM settings WHERE key=?", (key,))
    set_setting(c, marker, True)


def summaries(c):
    for _, g in entries(c):
        info = {k: g[k] for k in ("id", "kind", "access", "target", "scope", "operation", "detail",
                                  "account", "siteWide") if k in g}
        if g["kind"] == "cli":
            info["detail"] = "#" + g["fingerprint"][:8]
        if g["kind"] == "download":
            info["detail"] = g.get("path")
        if g.get("destination"):
            info["detail"] = g["destination"].get("path")
        yield info


def forget(c, *, ids=None, **match):
    from .agent_authority import _forget
    deleted = False
    for key, grant in entries(c):
        if (ids or match) and (ids is None or grant["id"] in ids) and all(grant.get(k) == v for k, v in match.items()):
            c.execute("DELETE FROM settings WHERE key=?", (key,))
            _forget(grant["id"])
            deleted = True
    return deleted
