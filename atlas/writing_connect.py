"""Explicit, user-triggered import and publishing. Network waits never hold the writer lock."""

import base64
import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

import httpx

from . import connectors
from . import writing as w
from . import writing_exchange as exchange
from .store import (
    AtlasError,
    atomic,
    db,
    dump,
    get,
    now,
    require,
    set_setting,
    setting,
    sha,
    within,
)

ENV = {
    "github": "ATLAS_GITHUB_TOKEN",
    "dropbox": "ATLAS_DROPBOX_TOKEN",
    "mendeley": "ATLAS_MENDELEY_TOKEN",
    "zotero": "ATLAS_ZOTERO_KEY",
    "drive": "ATLAS_DRIVE_TOKEN",
    "language": "ATLAS_LANGUAGETOOL_URL",
    "url": "",
    "readcube": "",
    "git": "",
    "manuscript": "",
}


def call(method, url, **kwargs):
    with httpx.Client(follow_redirects=False, trust_env=False, timeout=45) as client:
        r = client.request(method, url, **kwargs)
    require(r.is_success, "Service returned HTTP " + str(r.status_code), 502)
    require(len(r.content) < 90_000_000, "Response too large", 413)
    return r


def public(url):
    for _ in range(5):
        raw, headers = connectors.fetch(url, public=True, web=True, limit=64_000_000)
        if not headers.get("location"):
            require(raw, "Empty download")
            return raw
        from urllib.parse import urljoin

        url = urljoin(url, headers["location"])
    raise AtlasError("Too many redirects")


def external(c, mid, p, token):
    service, loc = p["service"], p.get("location", "").strip()
    if service == "manuscript":
        other = w.refresh(c, loc)
        get(c, loc, "manuscript")
        name = p["source"]
        require(
            loc != mid and other and name in other["files"],
            "Select a different manuscript and resource",
        )
        return w.body(c, loc, name, other["files"][name]["rev"])
    if service in ("url", "readcube"):
        return public(loc)
    if service == "drive":
        require(re.fullmatch(r"[\w-]+", loc), "Enter a Google Drive file ID")
        return call(
            "GET",
            "https://www.googleapis.com/drive/v3/files/" + loc,
            params={"alt": "media"},
            headers={"Authorization": "Bearer " + token},
        ).content
    if service == "zotero":
        require(
            re.fullmatch(r"(users|groups)/\d+(/collections/\w+)?", loc),
            "Use users/ID or groups/ID",
        )
        data = []
        for offset in range(0, 10000, 100):
            response = call(
                "GET",
                "https://api.zotero.org/" + loc + "/items/top",
                headers={"Zotero-API-Key": token, "Zotero-API-Version": "3"},
                params={"format": "bibtex", "limit": 100, "start": offset},
            )
            data.append(response.content)
            if offset + 100 >= int(response.headers.get("Total-Results", 0)):
                break
        return b"\n".join(data)
    if service == "mendeley":
        require(not loc or re.fullmatch(r"[\w-]+", loc), "Enter a folder ID")
        url = (
            "https://api.mendeley.com/"
            + ("folders/" + loc + "/documents" if loc else "documents")
            + "?limit=100&view=bib"
        )
        rows = []
        while url:
            require(
                urlsplit(url).hostname == "api.mendeley.com"
                and urlsplit(url).scheme == "https"
                and len(rows) < 10000,
                "Invalid next page",
            )
            r = call(
                "GET",
                url,
                headers={
                    "Authorization": "Bearer " + token,
                    "Accept": "application/vnd.mendeley-document.1+json",
                },
            )
            for i in r.json():
                key = i.get("citation_key") or "Mendeley" + i["id"].replace("-", "")
                require(
                    re.fullmatch(r"[\w:.+-]+", key), "Invalid Mendeley citation key"
                )
                fields = {
                    "author": " and ".join(
                        a.get("last_name", "") + ", " + a.get("first_name", "")
                        for a in i.get("authors", [])
                    ),
                    "title": i.get("title"),
                    "year": i.get("year"),
                    "journal": i.get("source"),
                    "doi": i.get("identifiers", {}).get("doi"),
                    "mendeleyid": i["id"],
                }
                rows.append(
                    "@article{"
                    + key
                    + ",\n"
                    + ",\n".join(
                        "  " + k + " = {" + str(v) + "}" for k, v in fields.items() if v
                    )
                    + "\n}"
                )
            url = r.links.get("next", {}).get("url")
        return "\n\n".join(rows).encode()
    raise AtlasError("Unsupported connection")


def git(cwd, home, *args):
    exe = shutil.which("git")
    require(exe, "Git is not installed", 424)
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(home),
        "TMPDIR": str(home),
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_ALLOW_PROTOCOL": "file:https",
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_LITERAL_PATHSPECS": "1",
    }
    if os.environ.get("ATLAS_GIT_TOKEN"):
        value = base64.b64encode(
            ("atlas:" + os.environ["ATLAS_GIT_TOKEN"]).encode()
        ).decode()
        # The credential is confined to a user-configured remote origin.
        origin = os.environ.get("ATLAS_GIT_ORIGIN", "")
        if origin.startswith("https://"):
            env.update(
                GIT_CONFIG_COUNT="1",
                GIT_CONFIG_KEY_0="http." + origin + ".extraheader",
                GIT_CONFIG_VALUE_0="Authorization: Basic " + value,
            )
    cmd = [
        exe,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Atlas",
        "-c",
        "user.email=atlas@localhost",
        "--git-dir=" + str(home / "git"),
        "--work-tree=" + str(cwd),
        *args,
    ]
    r = subprocess.run(
        cmd,
        check=False,
        cwd=cwd,
        env=env,
        stdin=subprocess.DEVNULL,
        capture_output=True,
    )
    require(
        not r.returncode,
        r.stderr.decode(errors="replace")[-1400:] or "Git command failed",
        409,
    )
    return r.stdout


def repository(folder, files, p, previous):
    from .project_outputs import checked

    home = checked(folder, ".atlas")
    home.mkdir(exist_ok=True, mode=0o700)
    checked(home, "git")
    action = p["action"]
    remote = p.get("location", "").strip()
    branch = p.get("branch", "main") or "main"
    require(
        re.fullmatch(r"[\w][\w./-]*", branch) and ".." not in branch, "Invalid branch"
    )
    with tempfile.TemporaryDirectory(dir=home) as tmp:
        root = Path(tmp)

        def run(*a):
            return git(root, home, *a)

        if action == "init":
            run("init", "-b", branch)
            return None, str(home / "git")
        require(
            (home / "git/HEAD").exists(), "Initialize the manuscript repository first"
        )
        for n, data in files.items():
            atomic(within(root, n), data)
        run("add", "--all", "--force", "--", ".")
        if action == "status":
            return None, (
                run("status", "--short") + run("diff", "--cached", "--no-ext-diff")
            ).decode(errors="replace")[:70000] or "Clean"
        if action == "commit":
            message = p.get("message") or "Manuscript revision"
            if previous and previous.get("fetched"):
                head = (
                    run("rev-parse", "HEAD").decode().strip()
                    if (home / "git/refs/heads" / branch).is_file()
                    else ""
                )
                parents = list(dict.fromkeys(filter(None, [head, previous["receipt"]])))
                tree = run("write-tree").decode().strip()
                commit = (
                    run(
                        "commit-tree",
                        tree,
                        *[arg for h in parents for arg in ("-p", h)],
                        "-m",
                        message,
                    )
                    .decode()
                    .strip()
                )
                run("update-ref", "HEAD", commit)
                return None, commit
            return None, run("commit", "-m", message).decode()
        require(
            remote
            and (
                urlsplit(remote).scheme == "https"
                and not urlsplit(remote).username
                or Path(remote).is_absolute()
                and Path(remote).resolve().is_relative_to(w.docs.data_dir())
            ),
            "Enter an HTTPS Git remote or a local repository inside this Atlas library",
        )
        if action == "push":
            require(not run("status", "--short"), "Commit changes before pushing")
            run("push", "--", remote, "HEAD:refs/heads/" + branch)
            return None, run("rev-parse", "HEAD").decode().strip()
        require(action == "pull", "Unknown Git command")
        run("fetch", "--no-tags", "--", remote, "refs/heads/" + branch)
        commit = run("rev-parse", "FETCH_HEAD").decode().strip()
        incoming = {}
        for record in run("ls-tree", "-rz", commit).split(b"\0"):
            if not record:
                continue
            mode, kind, digest_name = record.split(b" ", 2)
            blob, filename = digest_name.split(b"\t", 1)
            require(
                mode in (b"100644", b"100755") and kind == b"blob",
                "Remote contains linked files or submodules",
            )
            name = w.docs.safe_name(filename.decode())
            incoming[name] = run("cat-file", "blob", blob.decode())
        return incoming, commit


def github(p, files, token, previous):
    repo = p["location"]
    branch = p.get("branch") or "main"
    require(
        re.fullmatch(r"[\w.-]+/[\w.-]+", repo)
        and re.fullmatch(r"[\w][\w./-]*", branch)
        and ".." not in branch,
        "Invalid repository or branch",
    )
    url = "https://api.github.com/repos/" + repo + "/git/"

    def request(method, path, body=None):
        return call(
            method,
            url + path,
            json=body,
            headers={
                "Authorization": "Bearer " + token,
                "Accept": "application/vnd.github+json",
            },
        ).json()

    ref = request("GET", "ref/heads/" + branch)["object"]["sha"]
    tree = request("GET", "commits/" + ref)["tree"]["sha"]
    if p["action"] == "pull":
        incoming = {}
        items = request("GET", "trees/" + tree + "?recursive=1")
        require(not items.get("truncated"), "Repository tree is too large")
        for i in items["tree"]:
            if i["type"] == "tree":
                continue
            require(
                i["mode"] in ("100644", "100755") and i["size"] <= 64000000,
                "Unsupported repository item",
            )
            n = w.docs.safe_name(i["path"])
            incoming[n] = base64.b64decode(
                request("GET", "blobs/" + i["sha"])["content"]
            )
        return incoming, ref
    require(
        previous and previous["receipt"] == ref,
        "Pull the current GitHub branch first",
        409,
    )
    updates = []
    for n, data in files.items():
        if previous["hashes"].get(n) == sha(data):
            continue
        blob = request(
            "POST",
            "blobs",
            {"content": base64.b64encode(data).decode(), "encoding": "base64"},
        )
        updates.append(
            {"path": n, "mode": "100644", "type": "blob", "sha": blob["sha"]}
        )
    for n in previous["hashes"].keys() - files.keys():
        updates.append({"path": n, "mode": "100644", "type": "blob", "sha": None})
    if not updates:
        return None, ref
    new = request("POST", "trees", {"base_tree": tree, "tree": updates})["sha"]
    commit = request(
        "POST",
        "commits",
        {"message": "Update manuscript", "parents": [ref], "tree": new},
    )["sha"]
    request("PATCH", "refs/heads/" + branch, {"sha": commit, "force": False})
    return None, commit


def dropbox(p, files, token, previous):
    path = p["location"]
    require(
        path.startswith("/") and path.lower().endswith(".zip"),
        "Choose a Dropbox source ZIP path",
    )
    headers = {"Authorization": "Bearer " + token}
    url = "https://content.dropboxapi.com/2/files/"
    if p["action"] == "pull":
        r = call(
            "POST",
            url + "download",
            headers={**headers, "Dropbox-API-Arg": json.dumps({"path": path})},
        )
        return w.unpack(r.content), json.loads(r.headers["Dropbox-API-Result"])["rev"]
    opts = {
        "path": path,
        "mode": {".tag": "update", "update": previous["receipt"]}
        if previous
        else "add",
        "autorename": False,
        "strict_conflict": True,
    }
    r = call(
        "POST",
        url + "upload",
        headers={
            **headers,
            "Dropbox-API-Arg": json.dumps(opts),
            "Content-Type": "application/octet-stream",
        },
        content=exchange.archive(files),
    )
    return None, r.json()["rev"]


def merge_project(c, mid, s, files, previous, source):
    base = {n: base64.b64decode(v) for n, v in (previous or {}).get("base", {}).items()}
    local = w.files_at(c, mid, s)
    # Absent local-only files never imply deletion on the first import.
    for n in sorted(base.keys() | files.keys()):
        old, current, new = base.get(n), local.get(n), files.get(n)
        if current == new or new == old:
            continue
        if old != current:
            if not old and not current:
                pass
            elif None not in (old, current, new) and w.docs.text_file(n):
                new = w.merge(old.decode(), current.decode(), new.decode()).encode()
            else:
                raise AtlasError(
                    "Concurrent changes to " + n + ". Compare both versions first.", 409
                )
        if new is None:
            w.delete_file(c, mid, n, s["files"][n])
        else:
            w.write_bytes(c, mid, s, n, new)
    w.refresh(c, mid, s, source, message=source)


def action(mid, p):
    try:
        return execute(mid, p)
    except (
        httpx.HTTPError,
        connectors.Temporary,
        OSError,
        ValueError,
        KeyError,
    ) as exc:
        raise AtlasError(
            "Connection failed. Check the remote, credentials and source format.", 502
        ) from exc


def execute(mid, p):
    key = "writing.connections." + mid
    action = p["action"]
    with db(True) as c:
        s = w.refresh(c, mid)
        options = setting(c, key, {})
        if action == "list":
            return {
                k: {**options.get(k, {}), "ready": bool(os.environ.get(v))}
                for k, v in ENV.items()
            }
        service = p["service"]
        require(service in ENV, "Unsupported connection")
        token = os.environ.get(ENV[service], "")
        require(
            token or not ENV[service],
            "Configure " + ENV[service] + " in the Atlas service environment",
            424,
        )
        if service == "language":
            require(action == "language", "Unknown command")
            text = p["text"]
            require(0 < len(text) <= 50000, "Select up to 50,000 characters")
        identity = {k: p.get(k, "") for k in ("location", "branch", "source", "dest")}
        ref = (
            "writing.connection-base."
            + mid
            + "."
            + service
            + "."
            + sha(dump(identity).encode())
        )
        previous = setting(c, ref)
        files = w.files_at(c, mid, s)
        folder = w.docs.manuscript_folder(c, mid)
    if service == "language":
        r = call(
            "POST",
            token.rstrip("/") + "/v2/check",
            data={"text": text, "language": "auto"},
        )
        return {"matches": r.json()["matches"], "report": "LanguageTool"}
    if service == "git":
        incoming, receipt = repository(folder, files, p, previous)
    elif service in ("github", "dropbox"):
        require(action in ("pull", "push"), "Select pull or push")
        incoming, receipt = (github if service == "github" else dropbox)(
            p, files, token, previous
        )
    else:
        require(action == "refresh", "Invalid import command")
        with db(service == "manuscript") as c:
            raw = external(c, mid, p, token)
        bib = service in ("zotero", "mendeley", "readcube")
        dest = w.docs.safe_name(p.get("dest") or (service + ".bib" if bib else ""))
        if bib:
            import bibtexparser

            entries = bibtexparser.loads(raw.decode()).entries
            ids = [r["ID"] for r in entries]
            require(
                dest.endswith(".bib") and ids and len(ids) == len(set(ids)),
                "No readable BibTeX or duplicate keys",
            )
        incoming, receipt = {dest: raw}, sha(raw)
    with db(True) as c:
        current = w.refresh(c, mid)
        options = setting(c, key, {})
        if incoming is not None:
            merge_project(c, mid, current, incoming, previous, service)
        options[service] = {**identity, "updated": now()}
        set_setting(c, key, options)
        if action in ("pull", "push", "refresh"):
            copy = incoming if incoming is not None else files
            set_setting(
                c,
                ref,
                {
                    "receipt": receipt,
                    "fetched": action == "pull",
                    "hashes": {n: sha(v) for n, v in copy.items()},
                    "base": {n: base64.b64encode(v).decode() for n, v in copy.items()},
                },
            )
    return {"changed": incoming is not None, "report": receipt}
