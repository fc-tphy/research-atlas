"""Interactive account connections. Only public metadata goes into the library.

The HTTP service owns sign-in and credential retrieval. Chat workers receive a
credential only for an approved, revalidated destination via the private channel.
Browser cookies never leave the isolated desktop session.
"""
import json
import os
import re
import secrets
from pathlib import Path
import threading
import time
from urllib.parse import parse_qsl, urlsplit

import httpx

from . import approval_memory as memory, agent_web, native_host, research_locations
from . import site_auth, site_oauth
from .network_routes import proxy_for
from .research_access import folder_key
from .store import AtlasError, data_dir, db, require, set_setting, setting, uid

PREFIX = "chat.site-account."
SITES = {"github": "https://github.com", "gitlab": "https://gitlab.com", "overleaf": "https://www.overleaf.com"}
FORGES = {
    "github": ("https://api.github.com/user", "/login/device/code", "/login/device", "/login/oauth/access_token"),
    "gitlab": ("https://gitlab.com/api/v4/user", "/oauth/authorize_device", "/oauth/device", "/oauth/token"),
}
_lock = threading.RLock()
_pending = {}
_session = {}


def origin(value):
    url = agent_web._address(value)
    host = url.host.lower()
    require(host.isascii() and re.fullmatch(r"[a-z0-9][a-z0-9.-]*[a-z0-9]", host) and "." in host
            and not host.endswith((".local", ".localhost", ".internal")) and ".." not in host
            and not host.split(".")[-1].isdigit(), "Enter a public HTTPS domain")
    return str(url.copy_with(path="/", query=None)).rstrip("/")


def _sign_in_address(address, browser):
    """Separate the manual navigation target from the account's permission key."""
    require(isinstance(address, str), "Enter a public HTTPS domain")
    address = address.strip()
    require(not re.search(r"[\\\x00-\x1f\x7f]", address), "Invalid HTTPS URL")
    if not re.match(r"^[a-zA-Z][\w+.-]*://", address):
        address = "https://" + address
    if not browser:
        url = agent_web._address(address)
        require(url.path == "/" and not url.query, "Enter the website address without a path, query or fragment")
        return origin(url), None

    # Hash routes are valid in a manual login window, not in AI tool requests.
    try:
        url = httpx.URL(address)
    except (httpx.InvalidURL, ValueError) as exc:
        raise AtlasError("Invalid HTTPS URL") from exc
    require(url.scheme == "https" and url.host, "Invalid HTTPS URL")
    fields = (url.query.decode("ascii"), url.fragment.replace("?", "&"))
    require(not url.userinfo and all(agent_web._safe({key: value}) for field in fields
                                     for key, value in parse_qsl(field, keep_blank_values=True)),
            "Do not enter passwords or access tokens in the website address")
    return origin(url.copy_with(query=None, fragment=None)), url


def _binding(c, owner):
    require(isinstance(owner, str) and owner, "Invalid workspace")
    return folder_key(research_locations.binding(c, owner))


def _rows(c, owner):
    for result in c.execute("SELECT value FROM settings WHERE key GLOB ?", (PREFIX + "*",)):
        row = json.loads(result[0])
        if row["scope"] == "permanent" or row["owner"] == owner:
            yield row


def _client(provider):
    return os.environ.get("ATLAS_" + provider.upper() + "_CLIENT_ID", "").strip()


def _remembered(c, owner, rows):
    from .agent_authority import grants
    accounts = {row["id"]: row["origin"] for row in rows}
    items = [{k: g[k] for k in ("id", "kind", "access", "target", "scope", "policy") if k in g}
             for g in grants(c, owner)]
    items.extend(g for g in memory.summaries(c) if not g.get("account") or g["account"] in accounts)
    # This is a presentation key only. Never use it to authorize a request.
    for item in items:
        kind, target = item["kind"], item["target"]
        if kind in ("interface", "cli", "git"):
            continue
        site = accounts.get(item.get("account")) or SITES.get(kind)
        if not site:
            address = target.partition(" / ")[0]
            try:
                parsed = urlsplit(address if "://" in address else "https://" + address)
                if parsed.scheme == "https" and parsed.netloc and "@" not in parsed.netloc:
                    site = "https://" + parsed.netloc.lower().removesuffix(":443")
            except ValueError:
                pass
        if site:
            item["site"] = site
    return items


def describe(owner):
    with db() as c:
        key = _binding(c, owner)
        rows = list(_rows(c, owner))
        remembered = _remembered(c, owner, rows)
    for row in rows:
        row["inactive"] = row["scope"] == "project" and row["binding"] != key
        if row["storage"] == "session" and (data_dir(), row["id"]) not in _session:
            row["state"] = "expired"
        if row["storage"] != "session" and not native_host.available():
            row["state"] = "desktop"
    return {"accounts": rows, "remembered": remembered, "desktop": native_host.available(),
            "device": {k: bool(_client(k)) for k in FORGES},
            "presets": site_auth.PRESETS,
            "oauth": {k: bool(site_oauth.config(k)[0]) for k in site_oauth.ISSUERS}}


def _native(row, op, **kwargs):
    result = native_host.call("siteAccount", op=op, id=row["id"], origin=row["origin"],
                              provider=row["provider"], **kwargs)
    require(isinstance(result, dict) and not result.get("error"),
            (result or {}).get("error", "Account unavailable") if isinstance(result, dict)
            else "Account unavailable", 409)
    return result


def _secret(row, action, value=None):
    key = (data_dir(), row["id"])
    if row["storage"] == "session":
        with _lock:
            if action == "forget":
                _session.pop(key, None)
            elif action == "store":
                _session[key] = value
            else:
                return _session.get(key)
    else:
        return _native(row, action, **({"value": value} if value else {})).get("value")


def _remote(url, *, form=None, auth=None):
    """Only used with the fixed issuer endpoints above. Do not return error bodies."""
    headers = {"Accept": "application/json", "User-Agent": "ResearchAtlas"}
    if auth:
        headers.update(auth)
    try:
        with httpx.Client(trust_env=False, proxy=proxy_for(url), timeout=20, follow_redirects=False) as client:
            response = client.request("POST" if form else "GET", url, data=form, headers=headers)
        data = response.json()
        if isinstance(data, dict) and (response.is_success or (form and data.get("error"))):
            return data
    except (httpx.HTTPError, ValueError):
        raise AtlasError("Could not reach the sign-in service. Check your network and try again.", 502) from None
    raise AtlasError("The site rejected the credentials or does not allow profile access.", 403)


def _verify(row, token):
    from .agent_authority import _validate_token
    _validate_token(token)
    if row["provider"] not in FORGES:
        return
    headers = ({"PRIVATE-TOKEN": token} if row["auth"] == "private-token"
               else {"Authorization": "Bearer " + token})
    user = _remote(FORGES[row["provider"]][0], auth=headers)
    login = user.get("login") or user.get("username")
    require(isinstance(login, str) and login and user.get("id"), "Could not verify the signed-in account", 403)
    row["login"] = login
    row["userId"] = str(user["id"])


def _slot(row):
    scope = (row["owner"], row["binding"]) if row["scope"] == "project" else None
    return row["origin"], row["method"] == "browser", scope


def _check(c, row, previous=None):
    key = _binding(c, row["owner"])
    require(row["scope"] == "permanent" or key == row["binding"], "Workspace changed. Reconnect this account.", 409)
    require(setting(c, PREFIX + row["id"]) == previous, "Account changed. Reopen account settings.", 409)
    require(not any(a["id"] != row["id"] and _slot(a) == _slot(row) for a in _rows(c, row["owner"])),
            "This site is already connected in this scope. Edit or disconnect it first.", 409)


def _save(row, previous=None):
    with db(True) as c:
        _check(c, row, previous)
        if previous:
            memory.forget(c, account=row["id"])
        row["revision"] = uid("revision")
        set_setting(c, PREFIX + row["id"], row)
    return {"id": row["id"], "state": row["state"]}


def _options(row, p):
    scope, policy = p.get("scope", "project"), p.get("policy", "ask")
    if policy == "auto_read" and row["method"] == "browser":
        policy = "ask"
        row["remember_read"] = True
    else:
        row.pop("remember_read", None)
    require(scope in ("project", "permanent") and policy in ("ask", "read", "write", "full", "block"),
            "Invalid account permission")
    if policy in ("block", "read") or scope != row.get("scope") or p.get("forget_upload"):
        row.pop("remember_upload", None)
    if policy in ("block", "read") or scope != row.get("scope") or p.get("forget_download"):
        row.pop("remember_download", None)
    label = p.get("label", "")
    require(isinstance(label, str) and len(label) <= 100 and not any(ord(ch) < 32 for ch in label), "Invalid account name")
    row.update(scope=scope, policy=policy, label=label.strip())


def _connect(row, token, previous=None, oauth=None, ticket=None):
    token = token.strip() if isinstance(token, str) else ""
    _verify(row, token)
    if previous and previous.get("userId"):
        require(row.get("userId") == previous["userId"], "Different account. Disconnect the previous account first.", 409)
    with _lock:
        if ticket is not None:
            pending = _pending.get(ticket)
            require(pending and pending["row"] is row and pending["end"] > time.monotonic(),
                    "Sign-in cancelled or expired.", 409)
        with db() as c:
            _check(c, row, previous)
        if row["storage"] == "session" and native_host.available():
            row["storage"] = "keychain"
        row["state"] = "connected"
        _secret(row, "store", {"token": token, **(oauth or {})})
        try:
            result = _save(row, previous)
            if row["storage"] == "keychain":
                _session.pop((data_dir(), row["id"]), None)
            return result
        except Exception:
            if not previous:
                _secret(row, "forget")
            raise


def _duration(value):
    require(isinstance(value, (int, str)) and re.fullmatch("[0-9]{1,10}", str(value))
            and int(value) > 0, "Invalid sign-in response", 502)
    return int(value)


def _begin_browser_oauth(row, p, previous):
    url, pending = site_oauth.begin(row, p, previous)
    ticket = secrets.token_urlsafe(24)
    key = (data_dir(), ticket)
    def expire():
        with _lock:
            _pending.pop(key, None)
    with _lock:
        _pending[key] = pending
        timer = threading.Timer(site_oauth.LIFETIME, expire)
        timer.daemon = True
        pending["timer"] = timer
        timer.start()
        threading.Thread(target=pending["callback"].listen, args=(pending["end"],),
                         name="atlas-oauth", daemon=True).start()
    return {"ticket": ticket, "url": url, "after": 1, "expires": site_oauth.LIFETIME}


def _finish(key):
    pending = _pending.pop(key, None)
    if pending and "callback" in pending:
        pending["callback"].done.set()
        pending["timer"].cancel()


def _begin(row, p, previous):
    provider = row["provider"]
    client = _client(provider) or p.get("client")
    require(isinstance(client, str) and re.fullmatch(r"[a-zA-Z0-9._-]{4,200}", client),
            "Configure a public OAuth client ID with device authorization enabled.")
    _, start, verify, _ = FORGES[provider]
    read = row["policy"] == "read"
    if provider == "github":
        scope = "read:user" if read else "read:user repo"
    else:
        scope = "read_user read_api read_repository" if read else "api"
    result = _remote(row["origin"] + start, form={"client_id": client, "scope": scope})
    require(all(isinstance(result.get(k), str) and 0 < len(result[k]) <= limit
                for k, limit in (("device_code", 4096), ("user_code", 128))) and
            result.get("verification_uri") == row["origin"] + verify,
            "Device authorization unavailable. Check the OAuth client ID or use a token.", 409)
    expiry = _duration(result.get("expires_in"))
    interval = _duration(result.get("interval", 5))
    ticket = secrets.token_urlsafe(24)
    now = time.monotonic()
    with _lock:
        for k in list(_pending):
            if _pending[k]["end"] <= now:
                _finish(k)
        _pending[(data_dir(), ticket)] = dict(row=row, previous=previous, client=client, code=result["device_code"],
                                             end=now+expiry, interval=interval, retry=now+interval)
    return {"ticket": ticket, "code": result["user_code"], "url": result["verification_uri"],
            "after": interval, "expires": expiry}


def _poll(p):
    require(isinstance(p.get("ticket"), str), "Invalid sign-in ticket")
    key = (data_dir(), p.get("ticket", ""))
    with _lock:
        pending = _pending.get(key)
        if not pending and p.get("op") == "cancel":
            return {}
        require(pending and pending["row"]["owner"] == p.get("owner"), "Sign-in expired. Please try again.", 409)
        if p["op"] == "cancel" or time.monotonic() >= pending["end"]:
            _finish(key)
            require(p["op"] == "cancel", "Sign-in expired. Please try again.", 409)
            return {}
        if pending.get("checking") or pending["retry"] > time.monotonic() or (
                "callback" in pending and not pending["callback"].done.is_set()):
            return {"after": pending["interval"]}
        pending["checking"] = True
    row, client = pending["row"], pending["client"]
    keep = False
    try:
        if "callback" in pending:
            result = site_oauth.exchange(pending, _remote)
            return _connect(row, result["access_token"], pending["previous"],
                            {**pending["private"], **_oauth(result, client)}, key)
        result = _remote(row["origin"] + FORGES[row["provider"]][3], form={
            "client_id": client, "device_code": pending["code"],
            "grant_type": "urn:ietf:params:oauth:grant-type:device_code"})
        if result.get("error") in ("authorization_pending", "slow_down"):
            with _lock:
                require(_pending.get(key) is pending, "Sign-in cancelled", 409)
                if result["error"] == "slow_down":
                    pending["interval"] += 5
                pending["retry"] = time.monotonic() + pending["interval"]
                pending["checking"] = False
                keep = True
                return {"after": pending["interval"]}
        require(result.get("access_token"), "Sign-in declined or expired. Please try again.", 403)
        return _connect(row, result["access_token"], pending["previous"], _oauth(result, client), key)
    finally:
        with _lock:
            if not keep:
                _finish(key)


def _oauth(result, client):
    return {"refresh": result.get("refresh_token"), "client": client,
            "expires": time.time() + _duration(result["expires_in"]) if result.get("expires_in") else None}


def _forget_actions(owner, ids):
    from .agent_authority import revoke
    require(isinstance(ids, list) and ids and all(isinstance(i, str) for i in ids), "Select permissions")
    selected = set(ids)
    with db(True) as c:
        _binding(c, owner)
        visible = _remembered(c, owner, _rows(c, owner))
        matches = [g for g in visible if g["id"] in selected and g.get("policy", "allow") == "allow"]
        require(len(matches) == len(selected), "Permissions changed. Review the current list.", 409)
        require(len({g.get("site") or (g["kind"], g["target"]) for g in matches}) == 1,
                "Select permissions for a single site")
        memory.forget(c, ids=selected)
        for ident in selected:
            if not ident.startswith("consent_"):
                revoke(c, ident)
    return {"removed": len(selected)}


def manage(p):
    op, owner = p.get("op"), p.get("owner")
    login_url = None
    if op == "forget":
        return _forget_actions(owner, p.get("ids"))
    if op in ("poll", "cancel"):
        return _poll(p)
    with db() as c:
        key = _binding(c, owner)
        previous = next((r for r in _rows(c, owner) if r["id"] == p.get("id")), None)
    if op == "add":
        provider, method = p.get("provider"), p.get("method")
        preset_id = p.get("preset") or ""
        require(isinstance(preset_id, str) and (not preset_id or
                (provider == "site" and preset_id in site_auth.PRESETS)), "Unknown service")
        preset = site_auth.PRESETS.get(preset_id, {})
        require(provider in (*SITES, "site") and method in ("browser", "device", "token", "oauth"), "Unknown sign-in method")
        if preset or method == "oauth":
            require(preset and method == ("oauth" if preset.get("issuer") else "token"), "Invalid service method")
        require(method != "device" or provider in FORGES, "Unsupported sign-in method")
        require(provider != "overleaf" or method == "browser", "Use the Overleaf website")
        address = SITES.get(provider) or preset.get("origin") or p.get("origin")
        base, login_url = _sign_in_address(address, provider == "site" and method == "browser")
        require(provider != "site" or method == "browser" or base not in
                ("https://api.github.com", SITES["github"], SITES["gitlab"]), "Use the GitHub or GitLab connection")
        auth = "bearer"
        if method == "token":
            if provider == "gitlab":
                auth = "private-token"
            elif provider == "site":
                auth = preset.get("auth") or p.get("auth", "bearer")
                require(auth in site_auth.FORMATS, "Invalid authentication method")
        row = dict(owner=owner, binding=key, origin=base, id=uid("account"), provider=provider,
                   method=method, auth=auth, storage=("browser" if method == "browser" else
                   "keychain" if native_host.available() else "session"), state="login")
        if preset:
            row["preset"] = preset_id
        # A custom category is a display hint only. Origin, scope and the
        # credential slot remain identical to an ordinary website account.
        category = p.get("category")
        if category is not None:
            require(provider == "site" and not preset and category in ("research", "cloud"),
                    "Unknown service")
            row["category"] = category
        if login_url and login_url.path != "/":
            # Keep the escaped path for reconnects. Query and hash may be transient.
            row["login_path"] = login_url.copy_with(query=None).raw_path.decode("ascii")
        _options(row, p)
        with db() as c:
            _check(c, row)
    else:
        require(previous and previous["revision"] == p.get("revision"), "Account changed. Reopen account settings.", 409)
        row = dict(previous)
        if op == "remove":
            with _lock:
                with db(True) as c:
                    require(setting(c, PREFIX + row["id"]) == previous, "Account changed", 409)
                    memory.forget(c, account=row["id"])
                    row.update(state="disabled", policy="block", revision=uid("revision"))
                    set_setting(c, PREFIX + row["id"], row)
                _secret(row, "clearBrowser" if row["method"] == "browser" else "forget")
                with db(True) as c:
                    c.execute("DELETE FROM settings WHERE key=?", (PREFIX + row["id"],))
            return {"removed": True}
        require(row["state"] != "disabled", "Finish disconnecting this account first.", 409)
        require(row["scope"] == "permanent" or row["binding"] == key, "Workspace changed. Reconnect this account.", 409)
        if op == "edit":
            _options(row, p)
            # A label change does not replace the sign-in or its permissions.
            if row == {**previous, "label": row["label"]}:
                with db(True) as c:
                    _check(c, row, previous)
                    set_setting(c, PREFIX + row["id"], row)
                return {"id": row["id"], "state": row["state"]}
            row.update(owner=owner, binding=key)
            return _save(row, previous)
        require(op == "reconnect" or (op == "confirm" and row["method"] == "browser"),
                "Unknown account action")
        if row["scope"] == "permanent":
            row.update(owner=owner, binding=key)
    if row["method"] == "browser":
        require(native_host.available(), "Open Research Atlas for Mac to sign in to a website.", 409)
        if op == "confirm":
            require(row["state"] == "login", "Open the sign-in window first.")
            _native(row, "finishLogin")
            row.update(state="connected")
            return _save(row, previous)
        # A fresh sign-in may be for a different user on the same website.
        row.pop("remember_upload", None)
        row.pop("remember_download", None)
        # Invalidate any pending model actions before the user takes over.
        row.update(state="login")
        result = _save(row, previous)
        try:
            if row["provider"] == "site":
                target = str(login_url) if login_url else row["origin"] + row.get("login_path", "/")
                _native(row, "login", loginUrl=target)
            else:
                _native(row, "login")
        except AtlasError:
            if not previous:
                with db(True) as c:
                    c.execute("DELETE FROM settings WHERE key=?", (PREFIX + row["id"],))
            raise
        return result
    if row["method"] == "device":
        return _begin(row, p, previous)
    if row["method"] == "oauth":
        return _begin_browser_oauth(row, p, previous)
    options = site_auth.options(row["auth"], site_auth.PRESETS.get(row.get("preset"), p))
    return _connect(row, p.get("token"), previous, {"options": options} if options else None)


BROWSER_CONTROLS = (*memory.SITE_CONTROLS, "upload", "download")


def browser_plan(action, data):
    require(action in ("open", "read", "close", "import_zip", *BROWSER_CONTROLS),
            "Use open, read, close, import_zip or one of " + ", ".join(BROWSER_CONTROLS))
    require(bool(agent_web.UPLOAD_KEYS.intersection(data)) == (action in ("upload", "import_zip")),
            "Use upload with file, files or folder, or import_zip with one Overleaf project ZIP")
    require("urls" not in data or action == "download", "Use urls only for a batch download")
    dashboard = SITES["overleaf"] + "/project"
    address = data.get("url", dashboard if action == "import_zip" else None)
    url = agent_web._address(address)
    site = origin(address)
    require(len(address) <= 4096 and "\\" not in address and agent_web._safe(data), "Invalid website request")
    # A connected Overleaf session opens the dashboard. If it actually redirects
    # to sign-in, the native browser will return loginRequired without reading it.
    if action == "open" and site == SITES["overleaf"] and url.path.rstrip("/") == "/login" and not url.query:
        url = url.copy_with(path="/project")
    preview = {"url": str(url), "method": action}
    if action == "close":
        require(data.keys() == {"url"}, "To close a website window supply only its URL")
        preview["url"] = site
    elif action == "import_zip":
        require(str(url).rstrip("/") == dashboard and data.keys() <= {"url", "file"}
                and isinstance(data.get("file"), str) and data["file"].lower().endswith(".zip"),
                "To create a new Overleaf project, provide one project-relative ZIP file and the projects URL")
        # This creates a new project, never imports into an existing editor.
        # Use the same file checks and transfer cancellation as a file input.
        preview = {"method": "upload", "url": dashboard, "importProject": True}
    elif action == "download" and "urls" in data:
        urls = data["urls"]
        require(isinstance(urls, list) and urls and not {"control","label"}.intersection(data)
                and all(isinstance(u, str) and len(u) <= 8192 and chr(92) not in u and origin(u) == site for u in urls),
                "Choose file links on the connected HTTPS site", 403)
        preview["urls"] = list(dict.fromkeys(str(agent_web._address(u)) for u in urls))
    elif action in ("open", "read"):
        for key in ("waitFor", "filter", "optionFilter"):
            if key in data:
                term = data[key]
                require(isinstance(term, str) and term.strip() and len(term) <= 160, "Use a short visible label")
                preview[key] = term.strip()
    elif action in BROWSER_CONTROLS and (action != "scroll" or {"control", "label"}.intersection(data)):
        pairs = [("control", "label")]
        if action == "drag":
            pairs.append(("target", "targetLabel"))
        for ref, caption in pairs:
            control, label = data.get(ref), data.get(caption)
            require(isinstance(control, str) and re.fullmatch(r"[a-f0-9]{16}", control),
                    "Read the page and choose a current control for " + ref)
            require(isinstance(label, str) and label.strip() and len(label) <= 160, "Include the exact " + caption)
            preview[ref], preview[caption] = control, label
        if action == "drag":
            require(preview["target"] != preview["control"], "Choose a different drop target")
    if action in ("fill", "append"):
        value = data.get("text")
        require(isinstance(value, str) and len(value) <= 8000, "Provide text for one field")
        preview["text"] = value
    elif action == "select":
        option = data.get("option")
        require(isinstance(option, str) and option.strip() and len(option) <= 160, "Choose a listed option by label")
        preview["option"] = option
    elif action == "press":
        key = data.get("key")
        require(key in ("ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Enter", "Escape", "Home", "End", "Space"),
                "Choose a single navigation key for the observed widget")
        preview["key"] = key
    elif action == "scroll":
        for key in ("deltaX", "deltaY"):
            delta = data.get(key, 0)
            require(type(delta) is int and abs(delta) <= 100000, "Scroll in whole CSS pixels")
            preview[key] = delta
        require(preview["deltaX"] or preview["deltaY"], "Specify a nonzero deltaY or deltaX")
    elif action == "canvas":
        keys = ("x", "y", "toX", "toY") if {"toX", "toY"}.intersection(data) else ("x", "y")
        for key in keys:
            value = data.get(key)
            require(type(value) in (int, float) and 0 <= value <= 1, "Use canvas coordinates from 0 to 1")
            preview[key] = value
    return {"request": {"kind": "browser", "action": action, "access": preview["method"], "target": site,
                        "preview": preview, "auth": ["none"], "onceOnly": True}}


def _site(req):
    if req["kind"] == "git":
        if "git-token" not in req["auth"] and not req.get("account"):
            return None
        url = req["target"].rpartition("\n")[2].split(" · ")[0]
        if not url.startswith("https://"):
            return None
    else:
        url = req["preview"]["url"]
    target = str(agent_web._address(url).copy_with(path="/", query=None)).rstrip("/")
    if target == "https://api.github.com" and req["kind"] in ("github", "web"):
        return SITES["github"]
    return target


def _active(c, owner, binding):
    # Workspace connections shadow shared connections even if paused or read-only.
    items = {}
    for row in _rows(c, owner):
        key = row["origin"], row["method"] == "browser"
        if row["scope"] == "project":
            if row["binding"] == binding:
                items[key] = row
        else:
            items.setdefault(key, row)
    return items


def page_session(c, snapshot, address, *, gated=False):
    """Match an HTML navigation to a workspace's browser, never to another origin's login."""
    try:
        site = origin(address)
        url = agent_web._address(address)
    except AtlasError:
        return False
    path = url.path.rstrip("/")
    # Plain API calls must keep their transport, even with a browser on the
    # same site. Only known HTML routes or gated page reads can use the session.
    if not gated and not (site == SITES["overleaf"] and
                          (path == "/login" or re.fullmatch(r"/project(?:/[^/]+)?", path))):
        return False
    if re.match(r"^/(?:api|graphql|v\d+)(?:/|$)", path, re.I) or path.lower().endswith(
            (".json", ".pdf", ".zip", ".git", ".xml", ".csv")):
        return False
    return (site, True) in _active(c, research_locations.owner(snapshot), snapshot.get("access_key", ""))


def available(c, snapshot):
    research_locations.snapshot_binding(c, snapshot)
    rows = _active(c, research_locations.owner(snapshot), snapshot.get("access_key", ""))
    return {"status": "ok", "sites": [
        {k: row[k] for k in ("origin", "provider", "method", "state", "policy", "remember_read", "preset", "scopes") if k in row}
        for row in rows.values() if row["policy"] != "block"]}


def _select(c, req):
    target = _site(req)
    browser = req["kind"] == "browser"
    row = _active(c, req["owner"], req["binding"]).get((target, browser))
    if not row:
        require(not browser, "Connect this website in Accounts & websites before using its browser session.", 403)
        return None
    if req["kind"] == "git" and row["provider"] not in FORGES:
        return None
    if req["kind"] in FORGES and row["provider"] != req["kind"]:
        return None
    if req["kind"] == "github" and origin(req["preview"]["url"]) != "https://api.github.com":
        return None
    if req["kind"] == "web":
        url = agent_web._address(req["preview"]["url"])
        if row["provider"] == "github" and url.host != "api.github.com":
            return None
        if row["provider"] == "gitlab" and not url.path.startswith("/api/v4/"):
            return None
    # An expired browser can offer a human handoff or close locally, never navigate as AI.
    require(row["state"] == "connected" or (browser and row["state"] == "expired"),
            "Sign in again in Accounts & websites.", 403)
    return row


def _ref(row):
    return {k: row[k] for k in ("id", "revision", "origin", "method", "policy", "label", "login") if k in row}


def attach(c, req):
    row = _select(c, req)
    if row:
        req["account"] = _ref(row)


def remember_browser_read(c, req, row):
    # Keep the current approval and login ticket valid. This toggle only changes
    # how future reads are prompted, never the identity of the connected account.
    require(req["kind"] == "browser" and req["access"] in ("open", "read")
            and row["method"] == "browser" and row["policy"] == "ask",
            "Only browser reads can be remembered here", 403)
    set_setting(c, PREFIX + row["id"], {**row, "remember_read": True})


def download_folder():
    selected = native_host.call("folder")
    require(isinstance(selected, str) and selected, "未选择下载位置", 409)
    path = Path(selected).resolve(strict=True)
    require(path.is_dir(), "请选择下载文件夹")
    st = path.stat()
    # Pass as strings since an APFS inode can exceed Number.MAX_SAFE_INTEGER.
    return dict(path=str(path), dev=str(st.st_dev), ino=str(st.st_ino))


def remember_transfer(c, req, row, action, destination):
    require(req["kind"] == "browser" and req["access"] == action and row["method"] == "browser"
            and row["state"] == "connected" and row["policy"] not in ("block", "read"),
            "Check the connected website and its permissions.", 403)
    if action == "download":
        require(destination, "Choose a download folder")
        row["remember_download"] = destination
    else:
        preview = req["preview"]
        paths = [f["path"] for f in agent_web.files(preview)]
        require(paths and req.get("source_key"), "Select project files")
        old = row.get("remember_upload", {})
        if old.get("source") != req["source_key"]:
            old = {}
        folders = set(old.get("folders", []))
        imports = set(old.get("imports", []))
        if preview.get("importProject"):
            imports.update(paths)
            paths = []
        if preview.get("folder"):
            folders.add(preview["folder"])
            paths = []
        row["remember_upload"] = dict(owner=req["owner"], binding=req["binding"], source=req["source_key"],
                                      files=sorted(set(old.get("files", [])) | set(paths)), folders=sorted(folders),
                                      imports=sorted(imports))
    set_setting(c, PREFIX + row["id"], row)


def _transfer_allowed(req, row):
    if not row or _ref(row) != req["account"] or row["state"] != "connected":
        return False
    if req["access"] == "download":
        return bool(row.get("remember_download"))
    grant = row.get("remember_upload", {})
    if (not grant or grant.get("source") != req.get("source_key") or grant["binding"] != req["binding"]
            or req["owner"] != grant["owner"]):
        return False
    files = agent_web.files(req["preview"])
    if req["preview"].get("importProject"):
        return len(files) == 1 and files[0]["path"] in grant.get("imports", [])
    allowed = set(grant["files"])
    return files and all(f["path"] in allowed or any(Path(folder) in Path(f["path"]).parents
                        for folder in grant["folders"]) for f in files)


def decision(req, rule, row=None):
    """Detailed rules can narrow account access. They can never elevate it."""
    account = req["account"]
    action, policy = req["access"], account["policy"]
    read = (action in ("GET", "HEAD", "OPTIONS", "read", "fetch", "open")
            or (req["kind"] == "browser" and action == "close"))
    if req["kind"] == "web" and any(k in req["preview"] for k in ("headers", "content", "json", "data", "payload", "file", "files")):
        read = False
    if rule.get("policy") == "block" or policy == "block" or (policy == "read" and not read):
        return "decline"
    if rule.get("policy") == "ask":
        return None
    if req["kind"] == "browser" and action in ("upload", "download"):
        return "account:" + account["id"] if _transfer_allowed(req, row) else None
    if policy == "ask" and not (req["kind"] == "browser" and action in ("open", "read")
                                and row and row.get("remember_read") and _ref(row) == account):
        return None
    # Unknown endpoints and arbitrary buttons can be more powerful than their label.
    if req["kind"] == "web" and ("headers" in req["preview"] or action == "DELETE"):
        return None
    if req["kind"] == "browser":
        if action in ("click", "append", "press", "drag", "canvas") and policy != "full":
            return None
    elif req.get("onceOnly") or (not read and policy == "write" and action == "push"):
        return None
    return "account:" + account["id"]


def current(c, req, approval):
    from .agent_authority import _rule
    row = _select(c, req)
    require(row and _ref(row) == req.get("account"), "Account permission changed. Request access again.", 403)
    rule = _rule(c, req)
    allowed = decision(req, rule, row)
    if approval.startswith("account:grant:"):
        require(allowed != "decline" and rule.get("policy") != "ask", "Account permission changed", 403)
        grant = memory.for_action(c, req, approval[len("account:grant:"):])
        if req["kind"] == "browser" and req["access"] == "download":
            return {**row, "remember_download": grant["destination"]}
        return row
    require(allowed != "decline" and (approval == "account:once:" + row["id"]
            or (allowed and approval == allowed)), "Account permission changed. Request access again.", 403)
    return row


def credential(c, req, approval):
    row = current(c, req, approval)
    if req["kind"] == "browser":
        return {"auth": "none"}
    with _lock:
        value = _secret(row, "load")
        def valid(test):
            if not test:
                with db(True) as writer:
                    expired(writer, req)
                raise AtlasError("Sign in again in Accounts & websites.", 403)
        valid(value and value.get("token"))
        if value.get("expires") and value["expires"] <= time.time() + 60:
            valid(value.get("refresh"))
            form = {"grant_type": "refresh_token", "refresh_token": value["refresh"], "client_id": value["client"]}
            if row["method"] == "oauth":
                endpoint = site_oauth.ISSUERS[site_oauth.issuer_for(row)][1]
                if value.get("client_secret"):
                    form["client_secret"] = value["client_secret"]
            else:
                endpoint = row["origin"] + FORGES[row["provider"]][3]
            response = _remote(endpoint, form=form)
            if response.get("error") in ("temporarily_unavailable", "server_error"):
                raise AtlasError("Sign-in service unavailable. Try again later.", 503)
            valid(response.get("access_token"))
            if row["method"] == "oauth":
                valid(response.get("expires_in") and str(response.get("token_type", "Bearer")).lower() == "bearer"
                      and site_oauth.granted(row, response))
            from .agent_authority import _validate_token
            _validate_token(response["access_token"])
            value = {**value, **_oauth(response, value["client"]), "token": response["access_token"],
                     "refresh": response.get("refresh_token") or value["refresh"]}
            _secret(row, "store", value)
    if req["kind"] == "git":
        return {"auth": "git-token", "secret": value["token"],
                "username": "x-access-token" if row["provider"] == "github" else "oauth2"}
    return {"auth": row["auth"], "secret": value["token"],
            **({"options": value["options"]} if value.get("options") else {})}


def browser_request(c, run, ident):
    """Resolve the original approval, including after a manual verification."""
    from .agent_authority import METHOD
    entry = c.execute("SELECT request,decision FROM approvals WHERE run=? AND id=? AND method=?",
                      (run, ident, METHOD)).fetchone()
    receipt = c.execute("SELECT result FROM receipts WHERE key=?", ("action:" + ident,)).fetchone()
    require(entry and receipt and json.loads(receipt[0]).get("status") == "started", "Invalid browser request", 403)
    req = json.loads(entry[0])
    row = current(c, req, entry[1])
    require(req["kind"] == "browser" and row["method"] == "browser", "Invalid website session", 403)
    return row, req["preview"]


def browse(c, run, ident):
    """Called by the private service channel with no worker-supplied URL or script."""
    row, preview = browser_request(c, run, ident)
    if row["state"] == "expired" and preview["method"] != "close":
        return {"status": "error", "loginRequired": True}
    options = {}
    if preview["method"] == "download":
        if row.get("remember_download"):
            options["destination"] = row["remember_download"]
    if preview["method"] == "upload":
        snapshot = json.loads(c.execute("SELECT snapshot FROM runs WHERE id=?", (run,)).fetchone()[0])
        paths = [str(agent_web.upload_path(c, snapshot, f["path"])) for f in agent_web.files(preview)]
        # Only the private desktop process sees the path. It checks the
        # approved size and hash before making a File available to the page.
        if "file" in preview:
            options["uploadPath"] = paths[0]
        else:
            options["uploadPaths"] = paths
    if preview["method"] in ("upload", "download"):
        from . import site_transfers
        with site_transfers.desktop(run, ident):
            return _native(row, "browse", request=preview, ticket=ident, **options)
    return _native(row, "browse", request=preview, ticket=ident, **options)


def verified(c, row):
    if row["state"] == "expired":
        row.update(state="connected", revision=uid("revision"))
        set_setting(c, PREFIX + row["id"], row)


def expired(c, req):
    ident = req["account"]["id"]
    row = setting(c, PREFIX + ident)
    if row and _ref(row) == req["account"]:
        row.update(state="expired", revision=uid("revision"))
        set_setting(c, PREFIX + ident, row)
