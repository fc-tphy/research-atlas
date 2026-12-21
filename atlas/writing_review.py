"""Versioned, anchored discussion and proposed changes, shared by UI and assistant."""

import difflib
import json

from . import writing as w
from .store import AtlasError, get, now, require, uid


def locate(c, mid, s, p, version=None):
    base = w.history(c, mid, version) if version else s
    name = p["name"]
    ref = base["files"].get(name)
    require(ref and ref["text"], "Select a text file")
    raw = w.text(c, mid, name, ref)
    start, end = int(p["start"]), int(p["end"])
    a = w.anchor(ref["id"], ref["rev"], raw, start, end)
    dest = w.name_for(s, ref["id"])
    require(dest, "File no longer available", 409)
    if ref["sha"] != s["files"][dest]["sha"]:
        w.relocate(a, raw, w.text(c, mid, dest, s["files"][dest]))
    return a


def suggest(c, snapshot, p):
    mid = snapshot["workspace_id"]
    require(
        get(c, mid, "manuscript")["data"].get("ai_scope") == "full",
        "Access restricted",
        403,
    )
    s = w.refresh(c, mid)
    version = snapshot["screen"]["manuscript_version"]
    a = locate(c, mid, s, p, version)
    require(
        a["quote"] == p["original"],
        "Quote or offsets do not match the frozen version",
        409,
    )
    require(p["reason"].strip(), "Describe the finding and cite the evidence")
    info = {
        "id": uid("suggestion"),
        "author": "AI",
        "time": now(),
        "anchor": a,
        "base": version,
        "run": snapshot["run_id"],
        "text": p["reason"],
    }
    if p["kind"] == "finding":
        s["comments"].append(dict(info, resolved=False, replies=[]))
    else:
        require(
            p["kind"] == "edit" and p["replacement"] != a["quote"],
            "Choose an edit or finding",
        )
        s["changes"].append(
            dict(
                info,
                resource=a["resource"],
                origin="AI",
                proposal=True,
                state="pending",
                old=a["quote"],
                new=p["replacement"],
            )
        )
    w.snapshot(c, mid, s, "AI", "Review")
    return {
        "id": info["id"],
        "detached": a.get("detached", False),
        "status": "proposed",
    }


def apply(c, mid, s, p, author="user"):
    op = p["op"]
    value = p.get("text", "").strip()
    if op in ("comment", "reply", "label", "message", "propose"):
        require(value and len(value) <= 25000, "Enter text")
    if op == "track":
        s["track"] = bool(p["track"])
    elif op == "message":
        s["messages"].append(
            {"id": uid("msg"), "author": author, "time": now(), "text": value}
        )
    elif op in ("comment", "propose"):
        a = locate(c, mid, s, p)
        info = {"id": uid("thread"), "author": author, "time": now(), "anchor": a}
        if op == "comment":
            s["comments"].append(dict(info, text=value, resolved=False, replies=[]))
        else:
            s["changes"].append(
                dict(
                    info,
                    resource=a["resource"],
                    origin="review",
                    state="pending",
                    proposal=True,
                    old=a["quote"],
                    new=p.get("replacement", ""),
                    text=value,
                )
            )
    elif op in ("resolve", "reply"):
        item = next((i for i in s["comments"] if i["id"] == p["id"]), None)
        require(item, "Unknown thread", 404)
        if op == "resolve":
            item["resolved"] = bool(p["resolved"])
        else:
            item["replies"].append(
                {"id": uid("reply"), "author": author, "time": now(), "text": value}
            )
    elif op in ("accept", "reject"):
        require(p.get("ids"), "Select a change")
        for ident in p["ids"]:
            item = next(
                (
                    i
                    for i in s["changes"]
                    if i["id"] == ident and i["state"] == "pending"
                ),
                None,
            )
            require(item, "This change has already been reviewed", 409)
            if bool(item.get("proposal")) == (op == "accept"):
                a = item["anchor"]
                n = w.name_for(s, a["resource"])
                require(
                    n and not a.get("detached"),
                    "Source moved or changed. Review the original and current text.",
                    409,
                )
                source = w.text(c, mid, n, s["files"][n])
                before, after = (
                    (item["old"], item["new"])
                    if op == "accept"
                    else (item["new"], item["old"])
                )
                require(
                    source[a["start"] : a["end"]] == before,
                    "Overlapping changes. Compare manually.",
                    409,
                )
                w.write_bytes(
                    c,
                    mid,
                    s,
                    n,
                    (source[: a["start"]] + after + source[a["end"] :]).encode(),
                )
                w.refresh(c, mid, s, "review")
            item.update(
                state="accepted" if op == "accept" else "rejected",
                reviewed=now(),
                reviewer=author,
            )
    elif op == "label":
        s.setdefault("labels", []).append(
            {"id": uid("label"), "time": now(), "text": value, "author": author}
        )
    else:
        raise AtlasError("Unknown command")
    w.snapshot(c, mid, s, author, value if op == "label" else op)


def versions(c, mid):
    result = []
    for row in c.execute(
        "SELECT value FROM settings WHERE key GLOB ? ORDER BY rowid DESC",
        ("writing.history." + mid + ".*",),
    ):
        v = json.loads(row[0])
        result.append({k: v[k] for k in ("id", "parent", "time", "actor", "message")})
    return result


def compare(c, mid, old, new):
    diff = []
    for n in sorted(old["files"].keys() | new["files"].keys()):
        a, b = old["files"].get(n), new["files"].get(n)
        if a and b and a["sha"] == b["sha"]:
            continue
        kind = "added" if not a else "deleted" if not b else "changed"
        snippet = ""
        if (a or b)["text"]:

            def lines(r, filename=n):
                return (
                    w.body(c, mid, filename, r["rev"])
                    .decode("utf-8", "replace")
                    .splitlines()
                    if r
                    else []
                )

            snippet = "\n".join(
                difflib.unified_diff(lines(a), lines(b), n, n, lineterm="")
            )[:100000]
        diff.append({"name": n, "kind": kind, "diff": snippet})
    return {"diff": diff, "files": list(old["files"])}
