"""Manuscript snapshots. The normal documents/revisions tables own the file bytes."""

import base64
import difflib
import io
import os
import posixpath
import re
import stat
import zipfile
from pathlib import Path

from . import documents as docs
from . import journal, research_access
from .store import (
    AtlasError,
    create,
    data_dir,
    dump,
    file_sha,
    get,
    now,
    remove_passage,
    require,
    set_setting,
    setting,
    sha,
    uid,
    update,
    within,
)

ENGINES = ("pdflatex", "xelatex", "lualatex", "latex")
TEMPLATES = {
    "blank": docs.STARTER.replace("{amsmath}", "{amsmath,amssymb,graphicx}"),
    "journal": r"""\documentclass[twocolumn]{article}
\usepackage{amsmath,amssymb,graphicx}
\usepackage[numbers]{natbib}
\usepackage{hyperref}
\title{Article title}
\author{}
\date{}
\begin{document}
\maketitle
\begin{abstract}
\end{abstract}
\section{Introduction}
\section{Methods}
\section{Results}
\section{Discussion}
\bibliographystyle{plainnat}
\bibliography{references}
\end{document}
""",
    "thesis": r"""\documentclass[12pt]{report}
\usepackage{amsmath,amssymb,graphicx,hyperref}
\title{Thesis title}
\author{}
\begin{document}
\maketitle
\tableofcontents
\chapter{Introduction}
\chapter{Methods}
\chapter{Results}
\chapter{Conclusion}
\end{document}
""",
    "chinese": r"""% !TeX program = xelatex
\documentclass[UTF8]{ctexart}
\usepackage{amsmath,amssymb,graphicx}
\title{论文标题}
\author{}
\date{}
\begin{document}
\maketitle
\section{引言}
\end{document}
""",
}


def valid_dir(name):
    docs.safe_name(name + "/file.tex")
    return name


def unpack(content, folders=None):
    try:
        with zipfile.ZipFile(io.BytesIO(content)) as archive:
            require(len(archive.infolist()) <= 6000, "Too many archive entries")
            if folders is not None:
                for e in archive.infolist():
                    if e.is_dir() and not e.filename.startswith("__MACOSX/"):
                        folders.append(valid_dir(e.filename[:-1]))
            entries = [
                e
                for e in archive.infolist()
                if not e.is_dir()
                and not e.filename.startswith("__MACOSX/")
                and Path(e.filename).name != ".DS_Store"
            ]
            require(
                len(entries) <= 3000
                and sum(e.file_size for e in entries) <= 260_000_000,
                "Archive exceeds the manuscript import limit",
            )
            files = {}
            for e in entries:
                require(
                    not stat.S_ISLNK(e.external_attr >> 16)
                    and e.file_size <= 64 * 1024**2,
                    "Linked or oversized archive member",
                )
                name = docs.safe_name(e.filename)
                require(name not in files, "Duplicate archive member")
                files[name] = archive.read(e)
    except (zipfile.BadZipFile, RuntimeError) as exc:
        raise AtlasError("Cannot read manuscript ZIP") from exc
    while (
        files
        and folders is None
        and all("/" in name for name in files)
        and len({n.split("/")[0] for n in files}) == 1
    ):
        files = {n.split("/", 1)[1]: b for n, b in files.items()}
    return files


def projects(c):
    result = []
    for row in c.execute(
        "SELECT id,title,updated FROM objects WHERE kind='manuscript' AND deleted=0 ORDER BY updated DESC"
    ):
        mid = row["id"]
        binding = setting(c, "writing.folder." + mid)
        meta = setting(c, "writing." + mid, {})
        result.append(
            {
                **dict(row),
                "folder": binding["root"]
                if binding
                else str(docs.manuscript_folder(c, mid)),
                "state": meta.get("state", "active"),
                "research": meta.get("research", []),
                "template": meta.get("template", ""),
            }
        )
    return result


def body(c, mid, name, rev):
    row = c.execute(
        "SELECT body,sha FROM revisions WHERE owner=? AND name=? AND rev=?",
        (mid, name, rev),
    ).fetchone()
    require(row, "Missing source revision", 404)
    return docs.revision_bytes(c, mid, row)


def text(c, mid, name, ref):
    try:
        return body(c, mid, name, ref["rev"]).decode("utf-8")
    except UnicodeError as exc:
        raise AtlasError(
            "This file is not UTF-8. Download the original to preserve its encoding.",
            422,
        ) from exc


def files_at(c, mid, snapshot):
    return {n: body(c, mid, n, f["rev"]) for n, f in snapshot["files"].items()}


def choose_parent(c, parent):
    """Scope a native directory choice to creating a single new manuscript."""
    path = Path(parent).resolve(strict=True)
    require(path.is_dir() and not path.is_relative_to(data_dir()), "Choose a folder outside Atlas data")
    token = uid("folder")
    info = path.stat()
    set_setting(c, "writing.parent." + token, [str(path), info.st_dev, info.st_ino])
    return {"folder_token": token, "path": str(path)}


def selected_parent(c, p):
    token = str(p["folder_token"])
    choice = setting(c, "writing.parent." + token)
    if not choice:
        return research_access.selected_folder(c, token)
    require(not p.get("open"), "Choose a manuscript folder")
    folder = Path(choice[0])
    require(folder.is_dir() and folder.resolve() == folder, "The selected folder moved", 409)
    info = folder.stat()
    require(choice[1:] == [info.st_dev, info.st_ino], "The selected folder changed", 409)
    return folder


def make(c, p, files=None):
    title = str(p.get("title", "")).strip()
    folder = None
    if p.get("folder_token"):
        key = "writing.parent." + str(p["folder_token"])
        folder = selected_parent(c, p)
        if setting(c, key):
            set_setting(c, key, None)
        if p.get("open"):
            from .storage_projects import reopen
            if restored := reopen(c, "manuscript", folder):
                return restored
            for item in projects(c):
                if Path(item["folder"]) == folder:
                    return get(c, item["id"])
        else:
            require(
                title and title not in (".", "..") and Path(title).name == title,
                "Choose a valid folder name",
            )
            folder = folder / title
            require(not folder.is_symlink() and not folder.exists(), "This destination already exists", 409)
    template = p.get("template", "blank")
    if p.get("open"):
        require(folder and folder.is_dir(), "Choose an existing manuscript folder")
        files = {}
    elif files is None:
        require(template in TEMPLATES, "Unknown template")
        files = {"main.tex": TEMPLATES[template].encode(), "references.bib": b""}
    require(folder or files, "Empty manuscript")
    obj = create(
        c,
        "manuscript",
        title or (folder and folder.name),
        {"entry": "main.tex", "engine": "pdflatex", "ai_scope": "full"},
    )
    mid = obj["id"]
    if folder:
        if not p.get("open"):
            folder.mkdir()
        set_setting(
            c,
            "writing.folder." + mid,
            {"root": str(folder), "inode": folder.stat().st_ino},
        )
    else:
        sub = docs.active_subfolder(
            setting(c, "preferences", {}).get("manuscripts_subfolder", "")
        )
        if sub:
            set_setting(c, "manuscript_path:" + mid, sub + "/" + mid)
    for name, content in files.items():
        require(not docs.filepath(c, mid, name).exists(), "File already exists", 409)
        docs.record(c, mid, name, content, "import")
    set_setting(c, "project.library." + mid, [])
    s = {"template": template, "research": [], "track": False, "state": "active"}
    for pid in dict.fromkeys(p.get("research", [])):
        get(c, pid, "project")
        s["research"].append(pid)
    refresh(c, mid, s, "import")
    return get(c, mid)


def changed_ranges(old, new):
    if old == new:
        return []
    start = len(os.path.commonprefix([old, new]))
    end = len(os.path.commonprefix([old[start:][::-1], new[start:][::-1]]))
    a, b = old[start : len(old) - end], new[start : len(new) - end]
    if not a or not b or max(len(a), len(b)) > 16000:
        return [(start, len(old) - end, b)]
    return [
        (start + i, start + j, b[x:y])
        for op, i, j, x, y in difflib.SequenceMatcher(
            None, a, b, autojunk=len(a) > 2000
        ).get_opcodes()
        if op != "equal"
    ]


def merge(base, current, proposed):
    """Transform independent edits against a common ancestor. Never guess on overlap."""
    if proposed == current or proposed == base:
        return current
    if current == base:
        return proposed
    edits = changed_ranges(base, current)
    for change in changed_ranges(base, proposed):
        if change in edits:
            continue
        a, b, _ = change
        for x, y, _ in edits:
            if (
                max(x, a) < min(y, b)
                or x < a < y
                or a < x < b
                or (a == x and (a == b or x == y))
            ):
                raise AtlasError(
                    "Overlapping edits. Compare both versions before saving.",
                    409,
                    {"current": current, "base": base, "proposed": proposed},
                )
        edits.append(change)
    result = base
    for a, b, value in sorted(edits, reverse=True):
        result = result[:a] + value + result[b:]
    return result


def anchor(resource, rev, source, start, end):
    require(0 <= start <= end <= len(source), "Invalid source range", 409)
    return {
        "resource": resource,
        "rev": rev,
        "start": start,
        "end": end,
        "quote": source[start:end],
        "before": source[max(0, start - 64) : start],
        "after": source[end : end + 64],
    }


def relocate(a, old, new):
    if a.get("detached"):
        return
    offset = 0
    for start, end, value in changed_ranges(old, new):
        if end <= a["start"]:
            offset += len(value) - (end - start)
        elif start < a["end"]:
            a["detached"] = True
            return
    a["start"] += offset
    a["end"] += offset
    if new[a["start"] : a["end"]] != a["quote"]:
        a["detached"] = True


def name_for(s, rid):
    return next((n for n, ref in s["files"].items() if ref["id"] == rid), None)


def target_for(name, ref, source, engine="pdflatex"):
    match = re.search(r"(?mi)^%\s*!\s*TeX\s+program\s*=\s*(\w+)", source)
    if match and match[1].lower() in ENGINES:
        engine = match[1].lower()
    return {
        "id": uid("target"),
        "resource": ref["id"],
        "label": name,
        "engine": engine,
        "cwd": "",
        "recipe": "knitr" if name.lower().endswith(".rnw") else "latexmk",
    }


def configure(c, mid, s):
    obj = get(c, mid, "manuscript")
    if not s.get("targets"):
        roots, hints, possible = [], [], []
        for n, ref in s["files"].items():
            if not n.lower().endswith((".tex", ".rnw", ".md", ".markdown", ".ltx", ".latex")):
                continue
            raw = body(c, mid, n, ref["rev"]).decode("utf-8", "replace")
            possible.append(n)
            match = re.search(r"(?mi)^%\s*!\s*TeX\s+root\s*=\s*(.+)$", raw)
            if match:
                hints.append(
                    posixpath.normpath(
                        posixpath.join(posixpath.dirname(n), match[1].strip())
                    )
                )
            if re.search(
                r"(?m)^[^%\n]*\\document(?:class|style)\b", raw
            ) or n.lower().endswith(".rnw"):
                roots.append(n)
        order = [obj["data"]["entry"], *hints]
        roots = sorted(
            roots or possible,
            key=lambda n: order.index(n) if n in order else len(order),
        )
        s["targets"] = [
            target_for(
                n,
                s["files"][n],
                body(c, mid, n, s["files"][n]["rev"]).decode("utf-8", "replace"),
                obj["data"]["engine"],
            )
            for n in roots
        ]
    targets = s["targets"]
    active = next(
        (t for t in targets if t["id"] == s.get("active")),
        targets[0] if targets else None,
    )
    s["active"] = active["id"] if active else ""
    if s.get("pinned_target") != s["active"]:
        s["pinned_target"] = ""
    if active and (name := name_for(s, active["resource"])):
        data = {**obj["data"], "entry": name, "engine": active["engine"]}
        if data != obj["data"]:
            update(c, mid, obj["rev"], data=data)


def snapshot(c, mid, s, actor, message=""):
    from copy import deepcopy

    configure(c, mid, s)
    s["digest"] = sha(dump([s["files"], s["targets"], s.get("folders", [])]).encode())
    version = uid("version")
    item = {
        k: deepcopy(s.get(k))
        for k in (
            "files",
            "folders",
            "targets",
            "active",
            "pinned_target",
            "comments",
            "changes",
            "sources",
            "bindings",
            "digest",
        )
    }
    item.update(
        id=version, parent=s.get("head"), actor=actor, time=now(), message=message
    )
    set_setting(c, "writing.history." + mid + "." + version, item)
    s["head"] = version
    set_setting(c, "writing." + mid, s)
    from . import project_library
    c.execute("UPDATE objects SET updated=? WHERE id=?", (now(), mid))


def history(c, mid, version):
    require(
        isinstance(version, str) and re.fullmatch(r"version_[a-f0-9]+", version),
        "Invalid version",
    )
    item = setting(c, "writing.history." + mid + "." + version)
    require(item, "Version not found", 404)
    return item


def path_key(mid, name):
    return "writing." + mid + "." + name


def track_edit(s, rid, rev, old, new, actor, origin, force=False):
    if not s.get("track") and not force:
        return
    edits = changed_ranges(old, new)
    # One range per coherent replacement, preserving internal whitespace and ids.
    if not edits:
        return
    start, end = edits[0][0], edits[-1][1]
    target = len(new) - (len(old) - end)
    s["changes"].append(
        {
            "id": uid("edit"),
            "resource": rid,
            "base": rev,
            "author": actor,
            "time": now(),
            "origin": origin,
            "state": "pending",
            "old": old[start:end],
            "new": new[start:target],
            "anchor": anchor(rid, rev, new, start, target),
        }
    )


def refresh(
    c,
    mid,
    s=None,
    actor="external",
    *,
    moved=None,
    origin=None,
    force=False,
    message="",
    polling=False,
):
    get(c, mid, "manuscript")
    if s is None:
        s = setting(c, "writing." + mid, {})
    for key in ("comments", "changes", "sources", "research", "messages"):
        s.setdefault(key, [])
    s.setdefault("bindings", {})
    s.setdefault("track", False)
    saved = s.get("files", {})
    root = docs.manuscript_folder(c, mid)
    rows = docs.scan(c, mid, polling=polling)
    current = {}
    moved = moved or {}
    missing = {n: saved[n] for n in saved if not (root / n).is_file()}
    for row in rows:
        n = row["name"]
        if row["missing"]:
            continue
        original = moved.get(n, n)
        ref = saved.get(original)
        if not ref:
            matches = [
                p
                for p, v in missing.items()
                if v["sha"] == row["sha"] and p not in moved.values()
            ]
            if len(matches) == 1:
                original = matches[0]
                ref = missing.pop(original)
        rid = ref["id"] if ref else uid("resource")
        current[n] = {
            "id": rid,
            "rev": row["rev"],
            "sha": row["sha"],
            "text": docs.text_file(n),
            "size": (root / n).stat().st_size,
        }
        if ref and ref["sha"] != row["sha"] and docs.text_file(n):
            old = body(c, mid, original, ref["rev"]).decode("utf-8", "replace")
            new = body(c, mid, n, row["rev"]).decode("utf-8", "replace")
            for item in s["comments"] + s["changes"]:
                if item["anchor"]["resource"] == rid:
                    relocate(item["anchor"], old, new)
            if actor not in ("restore", "review", "sync"):
                track_edit(s, rid, ref["rev"], old, new, actor, origin or actor, force)
    active = {r["id"] for r in current.values()}
    for entry in s["comments"] + s["changes"]:
        if entry["anchor"]["resource"] not in active:
            entry["anchor"]["detached"] = True
    dirs = []
    for parent, names, _ in os.walk(root):
        names[:] = sorted(
            d
            for d in names
            if docs.source_directory(d)
            and not (Path(parent) / d).is_symlink()
        )
        dirs.extend((Path(parent) / n).relative_to(root).as_posix() for n in names)
    generated_dirs = set(setting(c, "writing.build-dirs." + mid, []))
    dirs = [d for d in dirs if d not in generated_dirs or any(n.startswith(d + "/") for n in current)]
    dirty = not s.get("head") or current != saved or dirs != s.get("folders")
    s["files"], s["folders"] = current, dirs
    if dirty or message:
        snapshot(c, mid, s, actor, message)
    return s


def delete_file(c, mid, name, ref):
    path = docs.filepath(c, mid, name)
    require(
        path.is_file() and file_sha(path) == ref["sha"],
        "File changed on disk",
        409,
    )
    journal.replace(
        c,
        path,
        None,
        location={
            "manuscript": mid,
            "file": name,
            "root": str(docs.manuscript_folder(c, mid)),
        },
    )
    c.execute("DELETE FROM files WHERE owner=? AND name=?", (mid, name))
    remove_passage(c, mid + ":" + name)


def write_bytes(c, mid, s, name, raw):
    path = docs.filepath(c, mid, name)
    ref = s["files"].get(name)
    require(len(raw) <= 64 * 1024**2, "File exceeds 64 MB")
    require(
        (ref and path.is_file() and file_sha(path) == ref["sha"])
        or (not ref and not path.exists()),
        "Destination changed on disk",
        409,
    )
    if not ref:
        c.execute("DELETE FROM files WHERE owner=? AND name=?", (mid, name))
    docs.record(c, mid, name, raw, "writing")


def save(c, mid, s, edits, actor="user", origin="code", force=False):
    require(0 < len(edits) <= 600, "No edits or too many files")
    final = {}
    for e in edits:
        name = docs.safe_name(e["name"])
        require(docs.text_file(name) and name not in final, "Invalid text edit")
        ref = s["files"].get(name)
        value = e["text"]
        require(
            isinstance(value, str) and len(value) <= 4_000_000,
            "Text exceeds editor limit",
        )
        if ref:
            require(
                e.get("id"),
                "A file with this path already exists. Choose a different name.",
            )
            require(ref["id"] == e["id"], "The resource moved or was replaced", 409)
            if e["rev"] != ref["rev"] or "resolved_against" in e:
                base = text(c, mid, name, e)
                current = text(c, mid, name, ref)
                if e.get("resolved_against") != ref["sha"]:
                    try:
                        if "resolved_against" in e:
                            raise AtlasError(
                                "The disk version changed again.",
                                409,
                                {"base": base, "current": current, "proposed": value},
                            )
                        value = merge(base, current, value)
                    except AtlasError as exc:
                        if exc.status == 409 and exc.detail:
                            exc.detail.update(name=name, sha=ref["sha"])
                        raise
        else:
            require(not e.get("rev"), "Resource removed or renamed", 409)
        final[name] = value.encode()
    for name, raw in final.items():
        write_bytes(c, mid, s, name, raw)
    return refresh(c, mid, s, actor, origin=origin, force=force)


def directory(c, mid, name):
    root = docs.manuscript_folder(c, mid)
    path = within(root, valid_dir(name))
    require(path == root / name, "Linked directory")
    return path


def upload_files(c, mid, s, items):
    from .research_explorer import available_name

    paths = []
    reserved = {}
    for item in items:
        original = docs.safe_name(item["name"])
        path = docs.filepath(c, mid, original)
        taken = reserved.setdefault(research_access.canonical(posixpath.dirname(original)), set())
        leaf = available_name(path.parent, path.name, taken)
        name = docs.safe_name(Path(original).with_name(leaf).as_posix())
        require(name not in s["files"], "File already exists", 409)
        write_bytes(c, mid, s, name, base64.b64decode(item["data"], validate=True))
        taken.add(research_access.canonical(leaf))
        paths.append(name)
    return paths


def change_files(c, mid, s, p, *, actor="user", uploaded=None):
    op = p["op"]
    if op == "mkdir":
        path = directory(c, mid, p["name"])
        require(not path.exists(), "Folder already exists", 409)
        path.mkdir(parents=True)
    elif op == "upload":
        paths = upload_files(c, mid, s, p["items"])
        if uploaded is not None:
            uploaded.extend(paths)
    else:
        paths = list(dict.fromkeys(p["paths"]))
        require(
            paths and all(k in s["files"] or k in s["folders"] for k in paths),
            "Selection has changed",
            409,
        )
        paths = [
            k
            for k in paths
            if not any(k.startswith(other + "/") for other in paths if other != k)
        ]
        mapping = {}
        new_dirs, old_dirs = set(), set()
        for old in paths:
            dest = p.get("dest", "")
            new = (
                p.get("name")
                if op == "rename"
                else posixpath.join(dest, posixpath.basename(old))
            )
            if op != "remove":
                require(
                    new != old
                    and not new.startswith(old + "/")
                    and new not in s["files"]
                    and new not in s["folders"],
                    "Choose a different destination",
                    409,
                )
            for n in s["files"]:
                if n == old or n.startswith(old + "/"):
                    mapping[n] = (
                        None if op == "remove" else docs.safe_name(new + n[len(old) :])
                    )
            for d in s["folders"]:
                if d == old or d.startswith(old + "/"):
                    old_dirs.add(d)
                    if op != "remove":
                        new_dirs.add(new + d[len(old) :])
        for d in old_dirs:
            for child in directory(c, mid, d).iterdir():
                rel = d + "/" + child.name
                require(
                    rel in old_dirs or rel in mapping,
                    "Move untracked files out of this folder first",
                    409,
                )
        for d in sorted(new_dirs):
            directory(c, mid, d).mkdir(parents=True, exist_ok=True)
        outputs = {}
        for n, ref in s["files"].items():
            dest = mapping.get(n, n)
            if not dest:
                continue
            raw = body(c, mid, n, ref["rev"])
            if p.get("references") and n.lower().endswith(".tex"):
                raw = adjust_paths(raw, mapping)
            if dest != n or raw != body(c, mid, n, ref["rev"]):
                require(dest not in outputs, "Duplicate destination", 409)
                outputs[dest] = raw
        for n, raw in outputs.items():
            write_bytes(c, mid, s, n, raw)
        for n in mapping:
            delete_file(c, mid, n, s["files"][n])
        for d in sorted(old_dirs, reverse=True):
            directory(c, mid, d).rmdir()
        return refresh(
            c, mid, s, actor, moved={v: k for k, v in mapping.items() if v}, message=op
        )
    return refresh(c, mid, s, actor, message=op)


def adjust_paths(raw, mapping):
    def replace(m):
        path = m[2].decode("utf-8", "replace")
        for ext in ("", ".tex", ".bib", ".pdf", ".png", ".jpg"):
            if dest := mapping.get(path + ext):
                target = dest[: -len(ext)] if ext and dest.endswith(ext) else dest
                return m[1] + target.encode() + b"}"
        return m[0]

    return re.sub(
        rb"(\\(?:input|include|includegraphics|addbibresource|bibliography)(?:\[[^]]*\])?\{)([^{}\r\n]+)\}",
        replace,
        raw,
    )


def restore(c, mid, s, old, only=None):
    files = old["files"]
    if only:
        require(only in files, "Select a file to restore")
        previous = name_for(s, files[only]["id"])
        require(
            only not in s["files"] or previous == only,
            "Restore path already occupied",
            409,
        )
        files = {
            **{n: r for n, r in s["files"].items() if n != previous},
            only: files[only],
        }
    for name, ref in s["files"].items():
        if name not in files:
            delete_file(c, mid, name, ref)
    for name, ref in files.items():
        if ref["sha"] != s["files"].get(name, {}).get("sha"):
            write_bytes(c, mid, s, name, body(c, mid, name, ref["rev"]))
    if not only:
        for d in old["folders"]:
            directory(c, mid, d).mkdir(exist_ok=True, parents=True)
        for d in sorted(set(s["folders"]) - set(old["folders"]), reverse=True):
            path = directory(c, mid, d)
            if path.is_dir() and not any(path.iterdir()):
                path.rmdir()
        for key in ("comments", "changes", "sources", "bindings", "active", "targets"):
            s[key] = old[key]
        s["pinned_target"] = old.get("pinned_target") or ""
        s["files"] = old["files"]
    elif only not in s["files"]:
        s["files"][only] = files[only]
    return refresh(c, mid, s, "restore", message=old["id"])
