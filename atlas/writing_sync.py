"""Device side of manuscript sharing. Only relative project content crosses the relay."""

import base64
import gzip
import io
import json
import posixpath
import re
import zipfile
from copy import deepcopy
from pathlib import Path
from urllib.parse import urlsplit

import httpx

from . import project_outputs, writing as w
from . import writing_exchange as exchange
from .store import (
    AtlasError,
    db,
    get,
    now,
    require,
    set_setting,
    setting,
    sha,
)

FIELDS = ("targets", "comments", "changes", "messages", "folders")
EDITOR = {"owner", "editor"}


def send(url, token, action, **p):
    endpoint = urlsplit(url)
    require(
        not endpoint.username
        and not endpoint.password
        and endpoint.hostname
        and not endpoint.fragment
        and (
            endpoint.scheme == "https"
            or endpoint.scheme == "http"
            and endpoint.hostname in ("127.0.0.1", "localhost", "::1")
        ),
        "Use HTTPS or a loopback relay",
    )
    try:
        with httpx.Client(follow_redirects=False, trust_env=False) as client:
            r = client.post(
                url.rstrip("/") + "/v1",
                json={"action": action, **p},
                headers={"Authorization": "Bearer " + token},
            )
            if r.is_success:
                return r.json()
            raise AtlasError(r.json().get("detail", "Relay unavailable"), r.status_code)
    except (ValueError, httpx.HTTPError) as exc:
        raise AtlasError("Relay unavailable. Local edits are retained.", 503) from exc


def pack(c, mid, s):
    content = {
        ref["id"]: {
            "name": n,
            "data": base64.b64encode(w.body(c, mid, n, ref["rev"])).decode(),
        }
        for n, ref in s["files"].items()
    }
    result = {k: deepcopy(s[k]) for k in FIELDS}
    result["files"] = content
    result["attribution"] = [
        {k: item.get(k) for k in ("resource", "sha", "dest", "adopted_id", "adopted")}
        for item in s["sources"]
        if item.get("dest")
    ]
    result["labels"] = s.get("labels", [])
    return result


def unpack(body):
    files = {}
    for ident, r in body["files"].items():
        require(re.fullmatch(r"resource_[0-9a-f]+", ident), "Invalid resource")
        n = w.docs.safe_name(r["name"])
        require(n not in files, "Conflict at " + n, 409)
        files[n] = base64.b64decode(r["data"], validate=True)
    require(
        len(files) <= 3000 and all(len(raw) <= 64 * 1024**2 for raw in files.values()),
        "Invalid shared files",
    )
    for d in body["folders"]:
        w.valid_dir(d)
    for t in body["targets"]:
        require(
            t["engine"] in w.ENGINES
            and t["recipe"] in ("direct", "knitr", "latexmk")
            and (not t["cwd"] or t["cwd"] in body["folders"])
            and re.fullmatch(r"target_[0-9a-f]+", t["id"]),
            "Invalid build settings",
        )
    return files


def install(c, mid, s, version):
    files = unpack(version)
    old = s["files"]
    for n, r in old.items():
        if n not in files:
            w.delete_file(c, mid, n, r)
    for d in sorted(set(s["folders"]) - set(version["folders"]), reverse=True):
        folder = w.directory(c, mid, d)
        if folder.is_dir() and not any(folder.iterdir()):
            folder.rmdir()
    for d in version["folders"]:
        w.directory(c, mid, d).mkdir(parents=True, exist_ok=True)
    for n, raw in files.items():
        if old.get(n, {}).get("sha") != sha(raw):
            w.write_bytes(c, mid, s, n, raw)
    w.refresh(c, mid, s, "sync")
    for rid, r in version["files"].items():
        s["files"][r["name"]]["id"] = rid
    for key in FIELDS:
        s[key] = deepcopy(version[key])
    s["labels"] = version.get("labels", [])
    s["sources"] = [item for item in s["sources"] if not item.get("remote")]
    for link in version.get("attribution", []):
        if not any(link["adopted_id"] == x["adopted_id"] for x in s["sources"]):
            s["sources"].append({**link, "name": link["dest"], "remote": True})
    w.snapshot(c, mid, s, "sync", "Sync")


def pick(old, local, remote):
    if local == remote or remote == old:
        return local
    if local == old:
        return remote
    raise AtlasError(
        "Concurrent edits require review. Local and shared versions retained.", 409
    )


def merge_files(old, local, remote):
    result = {}
    for rid in sorted(old.keys() | local.keys() | remote.keys()):
        a, b, d = [v.get(rid) for v in (old, local, remote)]
        if all((a, b, d)) and b != d and a not in (b, d):
            n = pick(a["name"], b["name"], d["name"])
            try:
                data = pick(a["data"], b["data"], d["data"])
            except AtlasError:
                require(w.docs.text_file(n), "Concurrent binary edits in " + n, 409)
                try:
                    text = w.merge(
                        *(base64.b64decode(x["data"]).decode() for x in (a, b, d))
                    )
                except (UnicodeError, AtlasError) as exc:
                    raise AtlasError(
                        "Overlapping changes in "
                        + n
                        + ". Download the shared version to compare.",
                        409,
                    ) from exc
                data = base64.b64encode(text.encode()).decode()
            item = {"name": n, "data": data}
        else:
            item = pick(a, b, d)
        if item:
            result[rid] = item
    return result


def combine_rows(old, local, remote, key="id"):
    maps = [{item[key]: item for item in rows} for rows in (old, local, remote)]
    result = []
    for ident in dict.fromkeys([*maps[2], *maps[1]]):
        a, b, d = [m.get(ident) for m in maps]
        if a and b and d and a not in (b, d) and b != d and "replies" in a:
            replies = combine_rows(a["replies"], b["replies"], d["replies"])
            b, d = ({**x, "replies": a["replies"]} for x in (b, d))
            x = {**pick(a, b, d), "replies": replies}
        else:
            x = pick(a, b, d)
        if x:
            result.append(x)
    return result


def combine(base, local, remote):
    if local == base or remote == base or local == remote:
        return pick(base, local, remote)
    result = {"files": merge_files(base["files"], local["files"], remote["files"])}
    a, b, d = [set(v["folders"]) for v in (base, local, remote)]
    result["folders"] = sorted((b | d) - (a - b) - (a - d))
    for key in ("comments", "messages", "changes", "targets", "attribution", "labels"):
        result[key] = combine_rows(
            *(v.get(key, []) for v in (base, local, remote)),
            key="adopted_id" if key == "attribution" else "id",
        )
    result = deepcopy(result)
    for item in result["comments"] + result["changes"]:
        a = item["anchor"]
        rid = a["resource"]
        if rid not in result["files"]:
            a["detached"] = True
            continue
        source = next(
            v
            for v in (remote, local)
            if item in v["comments"] + v["changes"]
            or any(x["id"] == item["id"] for x in v["comments"] + v["changes"])
        )
        if rid in source["files"]:
            old, new = [
                base64.b64decode(v["files"][rid]["data"]).decode("utf-8", "replace")
                for v in (source, result)
            ]
            w.relocate(a, old, new)
    return result


def join(p):
    url, sep, secret = p["invite"].strip().partition("#atlas-invite=")
    room, _, token = secret.partition(".")
    require(
        sep and room and token and p["name"].strip() and p["title"].strip(),
        "Check the invitation, name and folder",
    )
    if p.get("folder_token"):
        with db() as c:
            folder = w.research_access.selected_folder(c, p["folder_token"])
            require(
                Path(p["title"]).name == p["title"]
                and not (folder / p["title"]).exists(),
                "Choose a new directory name",
            )
    r = send(url, token, "join", room=room, name=p["name"])
    with db(True) as c:
        base = r.pop("body")
        obj = w.make(c, p, unpack(base))
        mid = obj["id"]
        install(c, mid, w.refresh(c, mid), base)
        set_setting(c, "writing.session." + mid, {**r, "url": url, "base": base})
        return get(c, mid)


def review_copy(base, local, author):
    # Reviewers can have a different local working tree. Only proposals and discussion leave this device.
    result = deepcopy(base)
    for k in ("comments", "messages"):
        result[k] = local[k]
    ids = {x["id"] for x in result["changes"]}
    result["changes"] += [
        v for v in local["changes"] if v["id"] not in ids and v.get("proposal")
    ]
    for rid, f in local["files"].items():
        original = base["files"].get(rid)
        if original and f != original and w.docs.text_file(f["name"]):
            a, b = [base64.b64decode(z["data"]).decode() for z in (original, f)]
            for start, end, value in w.changed_ranges(a, b):
                ident = (
                    "suggestion_"
                    + sha(json.dumps([author, rid, a, start, end, value]).encode())[:24]
                )
                if ident not in ids:
                    result["changes"].append(
                        {
                            "id": ident,
                            "author": author,
                            "time": now(),
                            "resource": rid,
                            "origin": "review",
                            "proposal": True,
                            "state": "pending",
                            "anchor": w.anchor(rid, 0, a, start, end),
                            "old": a[start:end],
                            "new": value,
                        }
                    )
    return result


def publication(row, config, files, pdf):
    """Share only project-relative SyncTeX inputs and a structured build log."""
    from . import writing_build

    cwd = config["target"]["cwd"] or "."
    root = pdf.parent
    for _ in Path(cwd).parts:
        root = root.parent
    paths = {str((root / name).resolve()): name for name in files}
    mapping = {}
    encoded = None
    gz = pdf.with_suffix(".synctex.gz")
    plain = pdf.with_suffix(".synctex")
    if gz.is_file() or plain.is_file():
        buf = io.BytesIO()
        with gzip.open(gz, "rb") if gz.is_file() else plain.open("rb") as f:
            for line in f:
                if line.startswith(b"Input:"):
                    _, idx, value = (
                        line.decode("utf-8", "replace").rstrip().split(":", 2)
                    )
                    name = paths.get(str((pdf.parent / value).resolve()))
                    if not name:
                        continue
                    mapping[idx] = {
                        "name": name,
                        "id": files[name]["id"],
                        "sha": files[name]["sha"],
                    }
                    line = f"Input:{idx}:{posixpath.relpath(name, cwd)}\n".encode()
                elif line.startswith(
                    (
                        b"Output:",
                        b"SyncTeX Version:",
                        b"Magnification:",
                        b"Unit:",
                        b"X Offset:",
                        b"Y Offset:",
                    )
                ):
                    if b"/" in line or b"\\" in line:
                        continue
                elif b"/" in line or b"\\" in line:
                    continue
                buf.write(line)
                require(buf.tell() <= 96 * 1024**2, "Mapping exceeds sharing limit")
        if mapping:
            encoded = base64.b64encode(gzip.compress(buf.getvalue())).decode()
    # Raw logs can contain private absolute paths, environment values and user comments.
    diagnostics = []
    for d in writing_build.diagnostic(row["log"] or "", files):
        diagnostics.append(
            {
                "file": d["file"] if d["file"] in files else None,
                "line": d["line"],
                "severity": d["severity"],
                "message": re.sub(r"(?:[A-Za-z]:)?[/\\][^\s]+", "<path>", d["message"]),
            }
        )
    report = {
        "target": config["target"],
        "entry": row["entry"],
        "engine": row["engine"],
        "status": "succeeded",
        "mapping": mapping,
        "diagnostics": diagnostics,
    }
    return encoded, report


def published_zip(r, version):
    files = unpack(version)
    report = r["report"]
    require(report and report["entry"] in files, "Source version unavailable", 409)
    stem = posixpath.join(report["target"]["cwd"], Path(report["entry"]).stem)
    require(
        not stem.startswith("/") and ".." not in Path(stem).parts and "\\" not in stem,
        "Invalid publication path",
    )
    pdf = base64.b64decode(r["pdf"], validate=True)
    require(
        sha(pdf) == r["sha"] and pdf.startswith(b"%PDF"),
        "Shared PDF checksum mismatch",
        409,
    )
    meta = {k: r[k] for k in ("id", "version", "digest", "generation", "author", "sha")}
    generated = {
        stem + ".pdf": pdf,
        "ATLAS-BUILD.json": json.dumps(
            {**meta, **report}, ensure_ascii=False, indent=2
        ).encode(),
    }
    if r.get("map"):
        generated[stem + ".synctex.gz"] = base64.b64decode(r["map"], validate=True)
    require(
        not (files.keys() & generated.keys()),
        "Source and output names overlap. Download the PDF separately.",
        409,
    )
    buf = io.BytesIO(exchange.archive(files, version["folders"]))
    with zipfile.ZipFile(buf, "a", zipfile.ZIP_DEFLATED) as z:
        for n, v in generated.items():
            z.writestr(n, v)
    return base64.b64encode(buf.getvalue()).decode()


def action(mid, p):
    cmd = p["action"]
    key = "writing.session." + mid
    with db(True) as c:
        s = w.refresh(c, mid)
        sess = setting(c, key, {})
        if cmd == "disconnect":
            c.execute("DELETE FROM settings WHERE key=?", (key,))
            return {}
        if cmd == "create":
            require(
                not sess and p["name"].strip(), "Already shared or missing display name"
            )
        else:
            require(sess, "Connect first")
        if cmd in ("create", "sync"):
            local = pack(c, mid, s)
        if cmd == "publish":
            bid = p["build"]
            row = c.execute(
                "SELECT pdf,digest,entry,engine,log FROM builds WHERE id=? AND owner=? AND status='succeeded'",
                (bid, mid),
            ).fetchone()
            require(
                row and row["digest"] == s["digest"],
                "Rebuild the current manuscript before publishing",
                409,
            )
            require(
                pack(c, mid, s) == sess["base"],
                "Sync the manuscript before publishing",
                409,
            )
            pdf = project_outputs.pdf_path(c, mid, row["pdf"])
            raw = pdf.read_bytes()
            config = setting(c, "writing.build." + bid)
            require(config, "Rebuild the manuscript to publish its source map", 409)
            mapping, report = publication(row, config, s["files"], pdf)
    if cmd == "create":
        result = send(p["url"], p["key"], cmd, body=local, name=p["name"])
        with db(True) as c:
            set_setting(c, key, {**result, "url": p["url"], "base": local})
        return {"generation": 1}

    def call(action, **params):
        return send(sess["url"], sess["token"], action, room=sess["room"], **params)

    if cmd == "invite":
        r = call(cmd, role=p["role"])
        r["invite"] = sess["url"] + "#atlas-invite=" + sess["room"] + "." + r["invite"]
        return r
    if cmd == "role":
        return call(cmd, id=p["id"], value=p["value"])
    if cmd == "bundle":
        result = call("download")
        require(
            result["id"] == p["build"],
            "Publication changed. Refresh to select it.",
            409,
        )
        version = call("version", gen=result["generation"])["body"]
        return {"zip": published_zip(result, version)}
    if cmd in ("members", "versions", "download"):
        return call(cmd)
    if cmd == "version":
        v = call(cmd, gen=p["gen"])["body"]
        return {
            "zip": base64.b64encode(exchange.archive(unpack(v), v["folders"])).decode()
        }
    if cmd == "publish":
        info = {
            "id": bid,
            "version": config["version"],
            "author": sess["name"],
            "has_map": bool(mapping),
            "bundle": True,
            "digest": row["digest"],
            "sha": sha(raw),
            "generation": sess["generation"],
        }
        call(
            cmd,
            published=info,
            map=mapping,
            report=report,
            pdf=base64.b64encode(raw).decode(),
            generation=sess["generation"],
        )
        with db(True) as c:
            cur = setting(c, key)
            cur["published"] = info
            set_setting(c, key, cur)
        return info
    require(cmd == "sync", "Unknown sharing command")
    remote = call("fetch", generation=sess["generation"], cursor=p.get("cursor", {}))
    base = sess["base"]
    incoming = remote.pop("body", base)
    role = remote["role"]
    if role in EDITOR:
        outgoing = combine(base, local, incoming)
    elif role == "reviewer":
        outgoing = combine(base, review_copy(base, local, sess["name"]), incoming)
    else:
        outgoing = incoming
    unpack(outgoing)
    if outgoing != incoming:
        r = call("update", generation=remote["generation"], body=outgoing)
        remote["generation"] = r["generation"]
    result = outgoing
    if role not in EDITOR and local != base:
        result = deepcopy(outgoing)
        result["files"] = merge_files(base["files"], local["files"], incoming["files"])
        result["folders"] = (
            local["folders"]
            if local["folders"] != base["folders"]
            else incoming["folders"]
        )
    changed = result != local
    with db(True) as c:
        check = setting(c, key, {})
        require(
            check.get("token") == sess["token"]
            and check.get("generation") == sess["generation"],
            "Connection changed",
            409,
        )
        current = w.refresh(c, mid)
        require(current["head"] == s["head"], "New local edits pending", 409)
        if changed:
            install(c, mid, current, result)
        if (
            changed
            or remote["generation"] != sess["generation"]
            or role != sess["role"]
            or remote["published"] != sess.get("published")
        ):
            set_setting(c, key, {**sess, **remote, "base": outgoing})
    return {**remote, "changed": changed, "pending": result != outgoing}
