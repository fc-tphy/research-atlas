"""Export portable Markdown and deliver immutable, destination-specific drafts."""

import io
import json
import os
import re
import zipfile
from pathlib import Path
from urllib.parse import quote, unquote

from . import exploration as xp
from . import exploration_sources as sources
from . import library, research_access, research_space, writing
from .store import dump, get, now, require, setting, sha, uid


def citation(src, location=""):
    return " · ".join(
        str(x)
        for x in (
            src["title"],
            ", ".join(map(str, src.get("authors") or [])),
            src.get("year"),
            src.get("edition"),
            src.get("label"),
            location,
            src.get("doi"),
            src.get("isbn"),
            src.get("url"),
            src.get("published"),
            src.get("retrieved"),
            src.get("version"),
            src.get("sha"),
        )
        if x
    )


def prose(c, n):
    lines = []
    for r in n["refs"]:
        # A trashed source can still be restored. Export the rest of the
        # note without dereferencing the removed attachment.
        if setting(c, xp.PREFIX + "source." + r["id"], {}).get("trash"):
            continue
        src = xp.owned(c, n["project"], "source", r["id"])
        lines.append("- " + citation(src, r.get("location", "")))
    return n["text"] + ("\n\n## Sources\n\n" + "\n".join(lines) if lines else "")


def prepare(c, pid, p, run=""):
    target = p["target"]
    require(target in ("research", "writing", "literature"), "Choose a destination")
    n = xp.read_note(c, pid, p["id"])
    require(
        n["version"] == p["version"],
        "Note changed. Refresh before preparing a new version.",
        409,
    )
    body = (
        str(p.get("summary", "")).strip() + "\n\n" if p.get("summary") else ""
    ) + prose(c, n)
    body += "\n\n— " + n["name"] + " · " + n["version"] + "\n"
    version = sha(body.encode())
    key = sha(dump([pid, n["id"], target, version]).encode())
    old = setting(c, xp.PREFIX + "handoff." + key)
    if old:
        return old
    path = "handoffs/" + target + "-" + key[:24] + ".md"
    xp.write(c, pid, path, body.encode())
    return xp.put(
        c,
        "handoff",
        {
            "id": key,
            "project": pid,
            "target": target,
            "version": version,
            "note": n["id"],
            "title": n["name"],
            "file": path,
            "time": now(),
            "run": run,
            "sources": n["refs"],
            "status": "draft",
        },
    )


def deliver(c, pid, hid, p):
    """Only reachable from a user action. No AI tool exposes this method."""
    h = xp.owned(c, pid, "handoff", hid)
    raw = xp.content(c, pid, h["file"])
    target, dest = h["target"], p.get("destination", "")
    require(
        sha(raw) == h["version"] == p["version"] and target == p["target"],
        "Draft or destination changed",
        409,
    )
    create = target == "research" and not dest
    key = sha(
        dump(
            [
                hid,
                target,
                dest,
                p.get("name", ""),
                p.get("at"),
                p.get("source", ""),
                p.get("title", "") if create else "",
            ]
        ).encode()
    )
    old = setting(c, xp.PREFIX + "receipt." + key)
    if old:
        return old
    text = raw.decode()
    if target == "research":
        if create:
            dest = research_space.start(c, {"title": p["title"]})["id"]
        else:
            get(c, dest, "project")
        folder = research_access.folder_key(research_space.binding(c, dest))
        path = "exploration/" + Path(h["file"]).name
        research_space.save_file(
            c, dest, {"folder_key": folder, "path": path, "text": text}
        )
        action = "created" if create else "added"
        artifact = path
    elif target == "writing":
        obj = get(c, dest, "manuscript")
        require(
            not obj["data"].get("ai_read_only"), "This manuscript is read-only", 403
        )
        s = writing.refresh(c, dest)
        name = p["name"]
        ref = s["files"].get(name)
        require(
            ref and ref["text"] and s["head"] == p["head"],
            "Check the current manuscript version",
            409,
        )
        body = writing.text(c, dest, name, ref)
        pos = len(body) if p.get("at") is None else int(p["at"])
        require(0 <= pos <= len(body), "Position outside file")
        anchor = writing.anchor(ref["id"], ref["rev"], body, pos, pos)
        artifact = uid("suggestion")
        s["changes"].append(
            {
                "id": artifact,
                "author": "user",
                "time": now(),
                "anchor": anchor,
                "base": s["head"],
                "text": "Exploration · " + h["title"],
                "resource": ref["id"],
                "origin": "Exploration",
                "proposal": True,
                "state": "pending",
                "old": "",
                "new": text,
                "handoff": hid,
            }
        )
        writing.snapshot(c, dest, s, "user", "Exploration")
        action = "proposed"
    else:
        sid = p.get("source")
        require(
            any(r["id"] == sid for r in h["sources"]), "Choose a source in this draft"
        )
        src = xp.owned(c, pid, "source", sid)
        require(src.get("file"), "Select an imported exploration file")
        raw = sources.raw_data(c, src)
        found = c.execute(
            "SELECT a.id, v.work FROM assets a JOIN versions v ON a.version=v.id "
            "JOIN objects o ON v.work=o.id AND o.deleted=0 WHERE a.sha=?",
            (src["sha"],),
        ).fetchone()
        if found:
            artifact, dest = found
        else:
            result = library.import_file(c, src["filename"], raw)[0]
            dest = result["work"]["id"]
            item = result["asset"]
            artifact = item["id"] if isinstance(item, dict) else item
        linked = sources.book(c, dest, artifact)
        require(linked["sha"] == src["sha"], "Library version mismatch", 409)
        xp.put(
            c,
            "source",
            {
                **src,
                **linked,
                "url": src["url"] or linked.get("url"),
                "original_version": src["version"],
            },
        )
        action = "linked"
    return xp.put(
        c,
        "receipt",
        {
            "id": key,
            "project": pid,
            "handoff": hid,
            "version": h["version"],
            "target": target,
            "destination": dest,
            "action": action,
            "artifact": artifact,
            "time": now(),
        },
    )


def export(c, pid, attachments):
    view = xp.view(c, pid)
    paths = {n["id"]: n["name"] for n in view["notes"]}
    refs = {s["id"]: s for s in view["sources"]}
    citations = {s["id"]: s for s in view["citationSources"]}
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for n in view["notes"]:
            note = xp.read_note(c, pid, n["id"])

            def link(m):
                category, k, anchor = m.groups()

                def path(value):
                    return quote(os.path.relpath(value, str(Path(n["name"]).parent)))

                if category == "note":
                    if k in paths:
                        return path(paths[k]) + (
                            "#" + anchor.strip("/") if anchor else ""
                        )
                    return "atlas:note/" + k + anchor
                if k in citations:
                    refs[k] = citations[k]
                src = refs.get(k, {})
                if attachments and src.get("file"):
                    fragment = ""
                    if anchor:
                        try:
                            locator = json.loads(unquote(anchor.lstrip("/")))
                            if locator.get("pdf_page_index") is not None:
                                fragment = "#page=" + str(
                                    int(locator["pdf_page_index"]) + 1
                                )
                        except (ValueError, AttributeError, TypeError):
                            pass
                    return path(src["file"]) + fragment
                return src.get("url") or path("_sources.md") + "#" + k

            text = re.sub(
                r"#(source|image|note)/([a-z0-9_]+)([^)]*)", link, prose(c, note)
            )
            z.writestr(n["name"], text)
        added = set()
        for src in refs.values():
            if attachments and src.get("file") and src["file"] not in added:
                z.writestr(src["file"], xp.content(c, pid, src["file"]))
                added.add(src["file"])
        for draft in view["handoffs"]:
            z.writestr(draft["file"], xp.content(c, pid, draft["file"]))
        manifest = {
            "notes": view["notes"],
            "sources": list(refs.values()),
            "handoffs": view["handoffs"],
            "annotations": {k: setting(c, xp.PREFIX + "marks." + k, []) for k in refs},
        }
        z.writestr(
            "_sources.md",
            "\n\n".join("## " + k + "\n" + citation(s) for k, s in refs.items()),
        )
        z.writestr("_exploration.json", dump(manifest))
    return out.getvalue()
