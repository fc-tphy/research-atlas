"""Read-only bridges to the library and linked research, plus versioned writing context."""

import json
import os
import posixpath
import re
from pathlib import Path

import bibtexparser

from . import (
    author_names,
    library,
    project_library,
    research_access,
    research_space,
)
from . import (
    writing as w,
)
from . import (
    writing_build as build,
)
from .store import (
    AtlasError,
    file_sha,
    get,
    list_objects,
    now,
    require,
    set_setting,
    setting,
    sha,
    uid,
)


def bibliography(c, mid, s):
    entries = []
    for n, f in s["files"].items():
        if not n.lower().endswith(".bib"):
            continue
        parser = bibtexparser.bparser.BibTexParser(common_strings=True)
        parser.ignore_nonstandard_types = False
        parser.interpolate_strings = False
        raw = w.text(c, mid, n, f)
        try:
            rows = bibtexparser.loads(raw, parser=parser).entries
        except (ValueError, KeyError, TypeError):
            rows = []
        for row in rows:
            entries.append(
                {
                    "key": row["ID"],
                    "name": n,
                    "author": author_names.display(str(row.get("author", ""))),
                    **{
                        k: str(row.get(k, ""))
                        for k in ("title", "year", "doi", "eprint")
                    },
                }
            )
    return entries


def references(c, mid, s, q, folder=""):
    terms = q.casefold().split()

    def match(row):
        return all(
            word in " ".join(map(str, row.values())).casefold() for word in terms
        )

    roots = project_library.folders(c, mid)
    require(not folder or any(r['id'] == folder for r in roots), 'Folder no longer linked', 409)
    filed = {r['id'] for root in roots if not folder or root['id'] == folder
             for r in research_space.paper_rows(c, root['id'])}
    local = [] if folder else [e for e in bibliography(c, mid, s) if match(e)]
    related = set()
    for pid in s["research"]:
        related.update(r["id"] for r in project_library.project_papers(c, pid))
    works = []
    for row in c.execute(
        "SELECT id,title,data FROM objects WHERE kind='work' AND deleted=0 ORDER BY updated DESC"
    ):
        d = json.loads(row["data"])
        item = {
            "work": row["id"],
            "key": d.get("citekey", ""),
            "title": row["title"],
            "author": ", ".join(map(author_names.display, d.get("authors", []))),
            "year": d.get("year"),
            "related": row["id"] in related,
            "filed": row["id"] in filed,
        }
        if (not folder or item["filed"]) and match(item):
            works.append(item)
    if folder:
        return works
    return local[:70] + sorted(works, key=lambda r: (not r["filed"], not r["related"]))[:70]


def bind(c, mid, s, work, filename=None):
    rows = bibliography(c, mid, s)
    obj = get(c, work, "work")
    d = obj["data"]
    ids = d.get("ids", {})
    pinned = s["bindings"].get(work)
    matches = [
        r
        for r in rows
        if ids.get("doi")
        and r["doi"].casefold() == ids["doi"].casefold()
        or ids.get("arxiv")
        and r["eprint"] == ids["arxiv"]
        or r["key"] == d.get("citekey") and library.norm(r["title"]) == library.norm(obj["title"])
        and (not ids.get("doi") or not r["doi"] or r["doi"].casefold()==ids["doi"].casefold())
        and (not ids.get("arxiv") or not r["eprint"] or r["eprint"]==ids["arxiv"])
        or pinned
        and r["key"] == pinned["key"]
        and r["name"] == pinned["name"]
    ]
    if len(matches) > 1:
        raise AtlasError(
            "Multiple matching citekeys. Select the desired entry in the local bibliography.",
            409,
        )
    if matches:
        key, name = matches[0]["key"], matches[0]["name"]
    else:
        name = filename or next(
            (n for n in s["files"] if n.endswith(".bib")), "references.bib"
        )
        require(name.endswith(".bib"), "Select a bibliography")
        key = (pinned or {}).get("key") or d.get("citekey")
        require(
            key and re.fullmatch(r"[\w:.+/-]+", key), "Check the library citation key"
        )
        duplicate = next((r for r in rows if r["key"] == key), None)
        if duplicate:
            raise AtlasError(
                "Citation key already in use. Select the existing entry or rename that key.",
                409,
            )
        raw = (
            w.body(c, mid, name, s["files"][name]["rev"]) if name in s["files"] else b""
        )
        value = entry_text(c, obj, key)
        w.write_bytes(c, mid, s, name, raw + (b"\n" if raw else b"") + value.encode())
        w.refresh(c, mid, s, "user")
    s["bindings"][work] = {
        "work": work,
        "key": key,
        "name": name,
        "resource": s["files"][name]["id"],
        "revision": obj["rev"],
    }
    w.snapshot(c, mid, s, "user", "Citation " + key)
    return {"name": name, "key": key}


def projects(c):
    return [
        {"id": o["id"], "title": o["title"]} for o in list_objects(c, "project", 2000)
    ]


def materials(c, s, ai=False):
    result = []
    for pid in research_scope(c, s, ai):
        try:
            get(c, pid, "project")
        except AtlasError:
            continue
        for item in list_objects(c, scope=pid, limit=600):
            if item["kind"] not in (
                "note",
                "result",
                "equation",
                "convention",
                "decision",
                "hypothesis",
                "question",
            ):
                continue
            if ai and item["data"].get("ai_scope") != "full":
                continue
            result.append(
                {
                    "project": pid,
                    "id": item["id"],
                    "name": item["title"],
                    "type": item["kind"],
                    "revision": item["rev"],
                }
            )
        try:
            binding = research_space.binding(c, pid)
            root = research_space.path_for(c, pid)
        except (OSError, AtlasError):
            continue
        for folder, dirs, files in os.walk(root):
            dirs[:] = sorted(
                d
                for d in dirs
                if not d.startswith(".")
                and d not in research_space.SKIP
                and not (Path(folder) / d).is_symlink()
            )
            for filename in sorted(files):
                path = Path(folder, filename)
                if path.is_symlink() or filename.startswith(".") or not path.is_file():
                    continue
                rel = path.relative_to(root).as_posix()
                ext = path.suffix.lower()
                if ext not in w.docs.TEXT | w.docs.BINARY | {
                    ".wl",
                    ".wls",
                    ".ipynb",
                    ".cdb",
                    ".cnb",
                    ".jl",
                    ".out",
                    ".log",
                    ".sage",
                    ".nb",
                }:
                    continue
                if ai and not research_access.readable(
                    research_access.effective(research_access.policy(binding), rel)
                ):
                    continue
                result.append(
                    {
                        "project": pid,
                        "id": "artifact_" + sha((pid + ":" + rel).encode())[:24],
                        "name": rel,
                        "type": ext,
                        "path": rel,
                        "size": path.stat().st_size,
                        "run": rel.split("/")[1]
                        if research_access.is_run_snapshot(rel)
                        else "",
                    }
                )
    return result


def read_material(c, s, ident, ai=False):
    item = next((m for m in materials(c, s, ai) if m["id"] == ident), None)
    require(item, "Research source unavailable", 403)
    pid = item["project"]
    if "path" not in item:
        o = get(c, ident)
        parts = [
            str(o["data"].get(k, ""))
            for k in (
                "body",
                "text",
                "formula",
                "latex",
                "summary",
                "conditions",
                "parameters",
                "result",
            )
        ]
        for f in w.docs.scan(c, ident) if o["kind"] in ("note", "equation") else []:
            parts.append(w.docs.read_file(c, ident, f["name"])["body"] or "")
        raw = "\n".join(p for p in parts if p).encode()
    else:
        path = research_space.path_for(c, pid, item["path"])
        require(path.stat().st_size <= 64 * 1024**2, "Research file exceeds 64 MB")
        raw = path.read_bytes()
        if item.get("run"):
            params = "runs/" + item["run"] + "/run.json"
            record = research_space.path_for(c, pid, params)
            if record.is_file() and (
                not ai
                or research_access.readable(
                    research_access.effective(
                        research_access.policy(research_space.binding(c, pid)), params
                    )
                )
            ):
                item["parameters"] = {"path": params, "sha": file_sha(record)}
    item["sha"] = sha(raw)
    if item["type"] not in w.docs.BINARY | {".nb"}:
        content = raw.decode("utf-8", "replace")
        if item["type"] == ".ipynb":
            book = json.loads(content)
            content = "\n".join(
                "".join(cell.get("source", []))
                + "\n"
                + "\n".join(
                    "".join(o.get("text", o.get("data", {}).get("text/plain", [])))
                    for o in cell.get("outputs", [])
                )
                for cell in book.get("cells", [])
            )
        item["text"] = content
    return item, raw


def adopt(c, mid, s, p):
    item, raw = read_material(c, s, p["source"])
    require(
        item["sha"] == p["sha"], "Source changed. Review the new version first.", 409
    )
    target = p.get("dest")
    if target:
        w.docs.safe_name(target)
        require(
            target.startswith(("figures/", "data/")), "Select a manuscript asset path"
        )
        if target in s["files"]:
            require(
                p.get("previous") == s["files"][target]["sha"],
                "A different asset occupies this path",
                409,
            )
        w.write_bytes(c, mid, s, target, raw)
        w.refresh(c, mid, s, "user")
    link = {k: v for k, v in item.items() if k != "text"}
    link.update(
        adopted=now(),
        dest=target,
        resource=s["files"][target]["id"] if target else p.get("resource"),
        offset=p.get("offset"),
        adopted_id=uid("source"),
    )
    s["sources"].append(link)
    w.snapshot(c, mid, s, "user", "Adopt " + item["name"])
    return link


def source_order(c, mid, s, texts=None):
    target = build.target(s)
    order, missing = [], []

    def walk(name):
        if not name or name in order:
            return
        if name not in s["files"]:
            missing.append(name)
            return
        if (
            not s["files"][name]["text"]
            or len(order) >= 600
            or (texts is not None and name not in texts)
        ):
            missing.append(name)
            return
        try:
            source = (
                texts[name]
                if texts is not None
                else w.text(c, mid, name, s["files"][name])
            )
        except AtlasError:
            missing.append(name)
            return
        order.append(name)
        raw = re.sub(r"(?m)(?<!\\)%.*$", "", source)
        for kind, value in re.findall(
            r"\\(input|include|subfile|bibliography|addbibresource)\s*(?:\[[^]]*\])?\{([^{}]+)\}",
            raw,
        ):
            for ref in value.split(","):
                ext = ".bib" if kind in ("bibliography", "addbibresource") else ".tex"
                ref = ref.strip()
                ref = ref if Path(ref).suffix else ref + ext
                path = next(
                    (
                        candidate
                        for base in (target["cwd"], posixpath.dirname(name), "")
                        if (candidate := posixpath.normpath(posixpath.join(base, ref)))
                        in s["files"]
                    ),
                    ref,
                )
                walk(path)

    if target:
        walk(w.name_for(s, target["resource"]))
    built = build.summaries(c, mid, s)["pdf"]
    if built and built["source_current"]:
        row = c.execute(
            "SELECT dependencies FROM builds WHERE id=?", (built["id"],)
        ).fetchone()
        for name in json.loads(row[0] or "[]"):
            if name in s["files"] and name.lower().endswith(
                (".tex", ".sty", ".cls", ".bib")
            ):
                walk(name)
    return order, missing


def screen(c, mid, raw):
    s = setting(c, "writing." + mid)
    if not s or get(c, mid)["data"].get("ai_scope") != "full":
        return {}
    file = raw.get("file")
    ref = s["files"].get(file)
    if not ref or not ref["text"]:
        return {"manuscript_version": s["head"], "sources": source_order(c, mid, s)[0]}
    source = w.text(c, mid, file, ref)
    start = max(0, min(len(source), int(raw.get("start", 0))))
    end = max(start, min(len(source), int(raw.get("end", start))))
    builds = build.summaries(c, mid, s)
    latest = builds["latest"]
    log = (
        c.execute("SELECT log FROM builds WHERE id=?", (latest["id"],)).fetchone()[0]
        if latest
        else ""
    )
    order, missing = source_order(c, mid, s)
    sections = re.findall(
        r"\\(?:chapter|(?:sub)*section)\*?\{([^}]+)\}", source[:start]
    )
    return {
        "surface": "editor",
        "file": {"name": file, "rev": ref["rev"]},
        "manuscript_version": s["head"],
        "resource": ref["id"],
        "revision": ref["rev"],
        "cursor": start,
        "selection_end": end,
        "selected_text": source[start:end][:5000],
        "nearby": source[max(0, start - 800) : end + 800][:3200],
        "section": sections[-1] if sections else "",
        "root": get(c, mid)["data"]["entry"],
        "sources": order,
        "unresolved": missing,
        "linked_research": research_scope(c, s, True),
        "build": builds,
        "diagnostics": build.diagnostic(log or "", s["files"])[:10],
        "instructions": "Use read_writing_source for linked research and frozen manuscript files. Read all relevant files before a full review. Report coverage and missing evidence. Preserve numbers, math, labels, citation keys and scientific claims in polishing. Use suggest_writing_edit for suggestions and anchored review findings. Direct edits only when requested.",
    }


def ai_read(c, snapshot, p):
    mid = snapshot["workspace_id"]
    version = snapshot["screen"]["manuscript_version"]
    frozen = w.history(c, mid, version)
    s = setting(c, "writing." + mid)
    require(
        get(c, mid)["data"].get("ai_scope") == "full",
        "Manuscript access is restricted",
        403,
    )
    ident = p["source"]
    start = max(0, int(p["offset"]))
    if not ident:
        return {
            "manuscript": snapshot["screen"]["sources"],
            "research": materials(c, s, True),
            "papers": linked_papers(c, s),
            "version": version,
        }
    if ident.startswith(("work_", "asset_", "version_")):
        from . import chat_sources
        if snapshot.get("module_chat"):
            return chat_sources.read(c, snapshot, ident, int(p.get("section", 0)), start)

        obj, _, _ = chat_sources.resolve(c, snapshot, ident)
        require(
            obj["id"] in {r["work"] for r in linked_papers(c, s)}
            and obj["data"].get("ai_scope") == "full",
            "Paper outside the linked research or not authorized",
            403,
        )
        pid = next(
            (
                p
                for p in research_scope(c, s, True)
                if research_space.owns_paper(c, {"workspace_id": p}, obj["id"])
            ),
            None,
        )
        require(pid, "No authorized research project", 403)
        return chat_sources.read(
            c,
            {"workspace_type": "research", "workspace_id": pid},
            ident,
            int(p.get("section", 0)),
            start,
        )
    if ident in frozen["files"]:
        ref = frozen["files"][ident]
        require(ref["text"], "Binary asset: text extraction unavailable")
        source = w.text(c, mid, ident, ref)
        item = {"name": ident, **ref}
    else:
        item, _ = read_material(c, s, ident, True)
        source = item.pop("text", None)
        require(
            source is not None,
            "No readable text. Request an exported expression or figure.",
        )
    end = min(len(source), start + 14000)
    key = "writing.coverage." + mid + "." + snapshot["run_id"]
    coverage = setting(c, key, {"version": version, "sources": []})
    coverage["sources"].append(
        {
            "name": item["name"],
            "start": start,
            "end": end,
            "size": len(source),
            "sha": item["sha"],
        }
    )
    set_setting(c, key, coverage)
    return {
        "version": version,
        "source": item,
        "offset": start,
        "text": source[start:end],
        "next": end if end < len(source) else None,
    }


def research_scope(c, s, ai=False):
    return s["research"]


def linked_papers(c, s):
    papers = {}
    for pid in research_scope(c, s, True):
        for r in project_library.project_papers(c, pid):
            obj = get(c, r["id"], "work")
            if obj["data"].get("ai_scope") == "full":
                papers[obj["id"]] = {
                    "work": obj["id"],
                    "title": obj["title"],
                    "key": obj["data"].get("citekey"),
                    "project": pid,
                }
    return list(papers.values())


def entry_text(c, obj, key):
    bib = bibtexparser.loads(library.bibtex(c, [obj["id"]]))
    entry = bib.entries[0]
    entry["ID"] = key
    fields = {
        "issue": "number",
        "journal": "journal",
        "volume": "volume",
        "pages": "pages",
        "publisher": "publisher",
    }
    for k, v in fields.items():
        value = obj["data"].get(k)
        if value:
            entry[v] = str(value)
    arxiv = obj["data"].get("ids", {}).get("arxiv")
    if arxiv:
        entry.update(eprint=arxiv, archiveprefix="arXiv")
    return bibtexparser.dumps(bib)


def refresh_entry(c, mid, s, work):
    """Refresh literal fields in the bound entry. Preserve macros, crossrefs and other entries."""
    mapping = s["bindings"].get(work)
    require(mapping, "Bind this work before refreshing")
    n = w.name_for(s, mapping["resource"])
    require(n, "Bibliography removed", 409)
    raw = w.text(c, mid, n, s["files"][n])
    starts = list(
        re.finditer(
            r"(?im)^[ \t]*@\w+[ \t]*\{[ \t]*" + re.escape(mapping["key"]) + r"\s*,", raw
        )
    )
    require(len(starts) == 1, "Missing or ambiguous BibTeX key", 409)
    start = starts[0].end()
    end = start
    depth = 1
    while end < len(raw) and depth:
        if raw[end] == "\\":
            end += 1
        elif raw[end] == "{":
            depth += 1
        elif raw[end] == "}":
            depth -= 1
        end += 1
    require(not depth, "Unclosed entry")
    obj = get(c, work, "work")
    fresh = bibtexparser.loads(entry_text(c, obj, mapping["key"])).entries[0]
    section = raw[start : end - 1]
    for field in (
        "author",
        "title",
        "year",
        "doi",
        "journal",
        "volume",
        "pages",
        "publisher",
        "number",
        "eprint",
        "archiveprefix",
    ):
        if field not in fresh:
            continue
        value = fresh[field]
        require(value.count("{") == value.count("}"), "Unbalanced metadata", 409)
        pattern = r"(?im)(?:^|,)[ \t\r\n]*" + field + r"\s*=\s*"
        match = re.search(pattern, section)
        if not match:
            section = (
                section.rstrip().rstrip(",") + ",\n  " + field + " = {" + value + "}\n"
            )
        else:
            literal = re.match(
                r'\{(?:[^{}]|\{[^{}]*\})*\}|"[^"]*"|\d+', section[match.end() :]
            )
            if literal:
                right = match.end() + literal.end()
                if section[right:].lstrip().startswith("#"):
                    continue
                section = section[: match.end()] + "{" + value + "}" + section[right:]
    replacement = raw[:start] + section + raw[end - 1 :]
    old = bibtexparser.bparser.BibTexParser(common_strings=True)
    old.interpolate_strings = False
    old.ignore_nonstandard_types = False
    require(
        any(
            r.get("ID") == mapping["key"]
            for r in bibtexparser.loads(replacement, parser=old).entries
        ),
        "Cannot safely update this entry",
        409,
    )
    w.write_bytes(c, mid, s, n, replacement.encode())
    mapping.update(revision=obj["rev"], name=n)
    w.refresh(c, mid, s, "user", message="Update " + mapping["key"])
    return mapping
