"""Build reviewable requests for Git hosting and other public HTTPS sites."""
import re
from urllib.parse import parse_qsl, quote

import httpx

from . import connectors
from .io_wait import wait_for_io
from .network_routes import proxy_for, verified_tunnel
from .store import AtlasError, dump, require

_PRIVATE = re.compile(r"(?:authorization|cookie|password|passwd|secret|credential|access[-_]?key|api[-_]?key|token|signature)", re.I)
_PREFIXES = ("ghp_", "github_pat_", "glpat-", "sk-")


def _safe(data):
    if isinstance(data, dict):
        return all(not _PRIVATE.search(k) and _safe(v) for k, v in data.items())
    if isinstance(data, list):
        return all(_safe(v) for v in data)
    return not isinstance(data, str) or not data.startswith(_PREFIXES)


def _address(value):
    try:
        url = httpx.URL(value)
    except (httpx.InvalidURL, TypeError, ValueError) as exc:
        raise AtlasError("Invalid HTTPS URL") from exc
    require(url.scheme == "https" and url.host and not url.userinfo and not url.fragment
            and _safe(dict(parse_qsl(url.query.decode(), keep_blank_values=True))),
            "Use a public HTTPS URL without credentials or fragments")
    return url


def _forge(action, data):
    provider = data.get("provider")
    require(provider in ("github", "gitlab"), "Select github or gitlab")
    lab = provider == "gitlab"
    server = _address(data.get("server") or ("https://gitlab.com" if lab else "https://api.github.com"))
    require(server.path == "/" and not server.query, "Specify the server origin only")
    base = str(server).rstrip("/")
    if lab:
        base += "/api/v4"
    elif server.host != "api.github.com":
        base += "/api/v3"
    body = data.get("body", {})
    require(isinstance(body, dict), "Use a JSON object for body")
    if action == "create_repo":
        org = data.get("org")
        require(not org or re.fullmatch(r"[\w-]+", org), "Invalid organization")
        require(isinstance(body.get("name"), str) and body["name"].strip(), "Specify body.name")
        path = "/projects" if lab else f"/orgs/{org}/repos" if org else "/user/repos"
        if lab:
            body = {"visibility": "private", **body}
        else:
            body = {"private": True, **body}
        return "POST", base + path, body, base + path, action
    repo = data.get("repo", "")
    require(isinstance(repo, str) and re.fullmatch(r"[\w.-]+(?:/[\w.-]+)+", repo)
            and not {".", ".."}.intersection(repo.split("/")) and (lab or repo.count("/") == 1),
            "Use owner/repository or group/project")
    root = base + ("/projects/" + quote(repo, safe="") if lab else "/repos/" + repo)
    pr = data.get("kind") in ("pr", "mr", "merge_request")
    require(pr or data.get("kind") == "issue", "Select issue or pr")
    group = ("merge_requests" if lab else "pulls") if pr else "issues"
    if action in ("comments", "comment") and not lab:
        group = "issues"
    url = f"{root}/{group}"
    if action not in ("create", "list"):
        num = str(data.get("number", ""))
        require(re.fullmatch("[1-9][0-9]*", num), "Missing issue or pull request number")
        url += "/" + num
    if action in ("comments", "comment"):
        url += "/notes" if lab else "/comments"
    if action == "merge":
        require(pr, "Only merge a pull request")
        url += "/merge"
    if action in ("close", "reopen"):
        body = ({"state_event": action} if lab else {"state": "closed" if action == "close" else "open"})
    edit = "PUT" if lab else "PATCH"
    method = {"list": "GET", "get": "GET", "comments": "GET", "comment": "POST",
              "create": "POST", "merge": "PUT", "close": edit, "reopen": edit, "update": edit}.get(action)
    require(method, "Unsupported forge operation")
    return method, url, body, root, ("pr" if pr else "issue") + "." + action


def plan(name, action, data):
    require(_safe(data), "Enter credentials only in the approval form")
    forge = name == "forge_request"
    headers = {"User-Agent": "ResearchAtlas", "Accept": "application/json"}
    fields = {}
    if forge:
        method, address, body, target, op = _forge(action, data)
        if method != "GET":
            fields["json"] = body
        kind = data["provider"]
        access = "read" if method == "GET" else op
    else:
        method = action.upper()
        require(method in ("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"), "Unsupported HTTP method")
        address, kind, op, access = data.get("url"), "web", method, method
        endpoint = _address(address).copy_with(query=None)
        # Both spellings of a host-only URL send the same request path.
        target = str(endpoint.copy_with(path="/") if endpoint.raw_path == b"/" else endpoint)
        custom = data.get("headers", {})
        require(isinstance(custom, dict), "Invalid headers")
        for k, v in custom.items():
            require(re.fullmatch(r"[a-zA-Z0-9-]+", k) and k.lower() not in {
                "host", "connection", "content-length", "upgrade", "trailer", "expect", "proxy-connection",
                "forwarded", "transfer-encoding", "te", "x-http-method-override", "x-method-override",
                "x-original-url", "x-rewrite-url"} and not k.lower().startswith(("x-forwarded-", "proxy-"))
                and isinstance(v, str) and v.isascii() and v.isprintable(), "Invalid custom header")
            headers[k] = v
        for k, field in [("body", "json"), ("text", "content"), ("form", "data")]:
            if k in data:
                require(not fields and (field == "json" or isinstance(data[k], str if k == "text" else dict)),
                        "Provide one request body")
                fields[field] = data[k]
    url = _address(address)
    if data.get("query"):
        require(isinstance(data["query"], dict), "Use a query object")
        url = url.copy_merge_params(data["query"])
    preview = {"method": method, "url": str(url), **fields}
    if not forge and custom:
        preview["headers"] = custom
    require(len(dump(preview)) <= 100000, "Request too large to preview")
    auth = ["none", "bearer"]
    if kind != "github":
        auth.append("private-token")
    if not forge:
        auth.append("x-api-key")
    return {"request": {"kind": kind, "action": op, "access": access, "target": target, "auth": auth,
                        "preview": preview, "onceOnly": action == "create_repo" or op == "pr.merge"},
            "headers": headers, "fields": fields, "identity": headers}


def execute(plan, auth, monitor):
    preview = plan["request"]["preview"]
    url = preview["url"]
    headers = dict(plan["headers"])
    secret = auth.get("secret")
    if auth["auth"] == "bearer":
        headers["Authorization"] = "Bearer " + secret
    elif secret:
        headers[auth["auth"]] = secret
    proxy = proxy_for(url)
    target, host, extensions = connectors.public_target(url, web=True)
    if proxy:
        extensions = verified_tunnel(extensions)

    async def request():
        async with httpx.AsyncClient(trust_env=False, proxy=proxy, timeout=None, follow_redirects=False) as client:
            async with client.stream(preview["method"], target, headers={**headers, **host},
                                     extensions=extensions, **plan["fields"]) as response:
                output = bytearray()
                async for chunk in response.aiter_bytes(16384):
                    output.extend(chunk)
                    if len(output) > 65536:
                        break
                text = output.decode("utf-8", "replace")
                if secret:
                    text = text.replace(secret, "[redacted]")
                result = {"status": "ok" if response.is_success else "error", "http": response.status_code,
                          "output": text[:48000], "truncated": len(text) > 48000}
                if not response.is_success:
                    result["message"] = f"HTTP {response.status_code} {response.reason_phrase}"
                return result
    try:
        return wait_for_io(request, monitor)
    except httpx.HTTPError as exc:
        raise AtlasError("No complete HTTP response. Verify the target before retrying.") from exc
