"""Build reviewable requests for Git hosting and other public HTTPS sites."""
import hashlib
import mimetypes
import os
from pathlib import Path
import re
import secrets
import stat
import zipfile
from urllib.parse import parse_qsl, quote

import httpx

from . import connectors, site_auth
from .io_wait import wait_for_io
from .network_routes import proxy_for, verified_tunnel
from .store import AtlasError, dump, require, sha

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


def upload_path(c, snapshot, relative, *, directory=False):
    """Use the same project binding and read grants as read_workspace_file."""
    from . import module_tools, research_locations
    research_locations.snapshot_binding(c, snapshot)
    require(isinstance(relative, str) and 0 < len(relative) < 4096 and relative.isprintable()
            and Path(relative).parts and not Path(relative).is_absolute() and not any(x.startswith(".") for x in Path(relative).parts)
            and "\\" not in relative and not relative.startswith("@project/"),
            "Choose a project-relative file path", 403)
    path = module_tools.local_read_path(c, snapshot, relative)
    require((path.is_dir() if directory else path.is_file()) and not path.is_symlink(), "Choose a regular file in this project", 404)
    return path


def _open_upload(path):
    return open(path, "rb", opener=lambda p, flags: os.open(p, flags | os.O_NOFOLLOW | os.O_NONBLOCK))


CHUNK = 1024 * 1024
UPLOAD_KEYS = {"file", "files", "folder"}


def _members(c, snapshot, data):
    keys = UPLOAD_KEYS.intersection(data)
    require(len(keys) == 1, "Choose one of file, files or folder")
    if "folder" not in keys:
        names = [data["file"]] if "file" in data else data["files"]
        require(isinstance(names, list) and names and all(isinstance(n, str) for n in names),
                "Select one or more project files")
        for name in names:
            yield name, upload_path(c, snapshot, name), None
        return
    folder = data["folder"]
    root = upload_path(c, snapshot, folder, directory=True)
    # Resolve every descendant independently. A denied child must never be
    # smuggled into a transfer via symlinks or a second workspace with the same name.
    def walk(directory):
        for child in sorted(directory.iterdir()):
            if child.name.startswith(".") or child.is_symlink():
                continue
            name = (Path(folder) / child.relative_to(root)).as_posix()
            subdir = child.is_dir()
            path = upload_path(c, snapshot, name, directory=subdir)
            require(path == child, "Project folder changed. Select it again.", 409)
            if subdir:
                yield from walk(path)
            else:
                yield name, path, path.relative_to(root.parent).as_posix()
    yield from walk(root)


def _identity(st):
    return st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns


def attach_files(c, snapshot, plan, data, reviewed=None):
    req = plan["request"]
    preview = req["preview"]
    manifest, sources = [], {}
    for relative, path, member in _members(c, snapshot, data):
        require(path not in sources, "Choose each file only once")
        with _open_upload(path) as f:
            st = os.fstat(f.fileno())
            require(stat.S_ISREG(st.st_mode), "Choose a regular file")
            identity = _identity(st)
            if reviewed is not None:
                # Do not rehash large files inside a database write transaction.
                original = reviewed.get("uploads", {}).get(path)
                require(original and original[0] == identity, "File changed. Request approval again.", 409)
                _, checksum, chunks = original
            else:
                if preview.get("importProject"):
                    require(zipfile.is_zipfile(f), "Choose a valid ZIP archive for Overleaf")
                    f.seek(0)
                digest, chunks = hashlib.sha256(), []
                while chunk := f.read(CHUNK):
                    digest.update(chunk)
                    if req["kind"] != "browser":
                        chunks.append(hashlib.sha256(chunk).digest())
                checksum = digest.hexdigest()
                require(identity == _identity(os.fstat(f.fileno())), "File changed during review.", 409)
        sources[path] = identity, checksum, chunks
        meta = dict(path=relative, name=path.name, bytes=st.st_size,
                    type=mimetypes.guess_type(path.name)[0] or "application/octet-stream", sha256=checksum)
        if member:
            meta["relative"] = member
        manifest.append(meta)
    require(manifest, "No visible regular files to upload")
    if "folder" in data:
        preview["folder"] = data["folder"]
    if "file" in data:
        preview["file"] = manifest[0]
    else:
        preview["files"] = manifest
    req["onceOnly"] = True
    # Only the reviewed relative names and hashes go into the approval.
    plan["uploads"] = sources
    # Reopening the same relative name under another root must not inherit consent.
    base = next(iter(sources)).parents[len(Path(manifest[0]["path"]).parts)-1]
    info = base.stat()
    req["source_key"] = sha(dump([str(base), info.st_dev, info.st_ino]).encode())


def files(preview):
    return [preview["file"]] if "file" in preview else preview.get("files", [])


def plan(name, action, data):
    require(_safe(data), "Enter credentials only in the approval form")
    forge = name == "forge_request"
    headers = {"User-Agent": "ResearchAtlas", "Accept": "application/json"}
    fields = {}
    upload = bool(UPLOAD_KEYS.intersection(data))
    require(not upload or (not forge and action.upper() in ("POST", "PUT", "PATCH")),
            "Use POST, PUT or PATCH to upload a file")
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
    if upload:
        field = data.get("field")
        require(not fields or (field and set(fields) == {"data"} and
                all(isinstance(v, str) for v in fields["data"].values())),
                "Use data.field and text form fields for multipart uploads, or data.file alone")
        require("file" in data or field, "Set data.field for a multipart batch")
        if field is not None:
            require(isinstance(field, str) and re.fullmatch(r"[\w.\[\]-]{1,128}", field)
                    and field not in fields.get("data", {}) and not _PRIVATE.search(field)
                    and not any(k.lower() == "content-type" for k in custom),
                    "Specify one file field and let Atlas set multipart Content-Type")
            preview["field"] = field
    if fields and len(dump(preview)) > 100000:
        # Keep the full body for transport only. Bind consent to its digest
        # and show where the compact preview omits data.
        raw = httpx.Request(method, url, **fields).read()
        for key in fields:
            del preview[key]
        preview["payload"] = dict(format=next(iter(fields)), bytes=len(raw), sha256=sha(raw),
                                  excerpt=raw[:1500].decode("utf-8", "replace") + "\n…\n" +
                                  raw[-384:].decode("utf-8", "replace"))
    require(len(dump(preview)) <= 100000, "Shorten the URL or headers. Use data.file for file uploads.")
    auth = ["none", "bearer"]
    if kind != "github":
        auth.append("private-token")
    if not forge:
        auth = ["none", *site_auth.FORMATS]
    return {"request": {"kind": kind, "action": op, "access": access, "target": target, "auth": auth,
                        "preview": preview, "onceOnly": upload or "payload" in preview or
                        action == "create_repo" or op == "pr.merge"},
            "headers": headers, "fields": fields, "identity": headers}


def _stream_files(plan, preview, headers, progress):
    """Bind every block to the approved digest before it can enter the stream."""
    field = preview.get("field")
    manifest = files(preview)
    total = sum(m["bytes"] for m in manifest)
    boundary = secrets.token_hex(24)
    prefixes, form, end = [], bytearray(), b""
    if field:
        headers["Content-Type"] = "multipart/form-data; boundary=" + boundary
        def part(key):
            require(isinstance(key, str) and key.isprintable() and '"' not in key and chr(92) not in key,
                    "Invalid multipart field")
            return f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"'.encode()
        for key, value in plan["fields"].get("data", {}).items():
            form.extend(part(key) + b"\r\n\r\n" + value.encode() + b"\r\n")
        for meta in manifest:
            name = meta.get("relative", meta["name"]).replace('"', "%22")
            prefixes.append(part(field) + f'; filename="{name}"\r\nContent-Type: {meta["type"]}\r\n\r\n'.encode())
        end = f"--{boundary}--\r\n".encode()
    elif not any(k.lower() == "content-type" for k in headers):
        headers["Content-Type"] = manifest[0]["type"]
    headers["Content-Length"] = str(total + len(form) + len(end) + sum(len(p)+2 for p in prefixes))

    async def stream():
        sent = 0
        if form:
            yield bytes(form)
        for i, (path, (identity, _, chunks)) in enumerate(plan["uploads"].items()):
            with _open_upload(path) as source:
                require(_identity(os.fstat(source.fileno())) == identity, "File changed before upload.", 409)
                if field:
                    yield prefixes[i]
                for expected in chunks:
                    block = source.read(CHUNK)
                    require(hashlib.sha256(block).digest() == expected, "File changed. Upload stopped.", 409)
                    if progress:
                        progress("upload", sent, total, i+1, len(manifest))
                    yield block
                    sent += len(block)
                if field:
                    yield b"\r\n"
        if end:
            yield end
        if progress:
            progress("upload", sent, total, len(manifest), len(manifest))
    return {"content": stream()}


def execute(plan, auth, monitor, progress=None):
    preview = plan["request"]["preview"]
    url = preview["url"]
    headers = dict(plan["headers"])
    fields = dict(plan["fields"])
    if "uploads" in plan:
        monitor()
        fields = _stream_files(plan, preview, headers, progress)
    proxy = proxy_for(url)
    target, host, extensions = connectors.public_target(url, web=True)
    target, redact = site_auth.inject(headers, target, auth)
    if proxy:
        extensions = verified_tunnel(extensions)

    async def request():
        async with httpx.AsyncClient(trust_env=False, proxy=proxy, timeout=None, follow_redirects=False) as client:
            async with client.stream(preview["method"], target, headers={**headers, **host},
                                     extensions=extensions, **fields) as response:
                output = bytearray()
                async for chunk in response.aiter_bytes(16384):
                    output.extend(chunk)
                    if len(output) > 65536:
                        break
                text = output.decode("utf-8", "replace")
                for value in redact:
                    text = text.replace(value, "[redacted]")
                result = {"status": "ok" if response.is_success else "error", "http": response.status_code,
                          "output": text[:48000], "truncated": len(text) > 48000}
                if not response.is_success:
                    reason = response.reason_phrase
                    for value in redact:
                        reason = reason.replace(value, "[redacted]")
                    result["message"] = f"HTTP {response.status_code} {reason}"
                if response.status_code == 413:
                    result["message"] = "HTTP 413 · The website or its proxy rejected the upload size."
                return result
    try:
        return wait_for_io(request, monitor)
    except httpx.HTTPError as exc:
        raise AtlasError("No complete HTTP response. Verify the target before retrying.") from exc
