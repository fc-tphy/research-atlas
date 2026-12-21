"""Revision-coordinated ordinary files, manuscript scanning and immutable builds."""

from __future__ import annotations

import base64
import difflib
import hashlib
import json
import os
import re
import shutil
import sys
from functools import lru_cache
from pathlib import Path, PurePosixPath

from .store import (
    AtlasError,
    atomic,
    audit,
    create,
    data_dir,
    data_path,
    db,
    decoded,
    dump,
    get,
    link,
    list_objects,
    now,
    passage,
    remove_passage,
    require,
    set_setting,
    setting,
    sha,
    uid,
    update,
    within,
)

TEXT = {".md", ".markdown", ".wf", ".wl", ".wls", ".tex", ".bib", ".bbl", ".txt", ".cls", ".sty", ".csv", ".bst",
        ".latex", ".ltx", ".clo", ".cfg", ".def", ".ins", ".dtx", ".bbx", ".cbx", ".lbx",
        ".ist", ".xdy", ".dat", ".tsv", ".tikz", ".pgf", ".asy", ".svg", ".lua", ".rnw",
        ".r", ".rmd", ".py", ".gnuplot", ".toml", ".yaml", ".yml", ".json", ".xml", ".dia",
        ".qmd", ".jl", ".ipynb", ".sage", ".mac", ".frm", ".cdb", ".cnb", ".nb",
        ".c", ".cpp", ".h", ".hpp", ".f", ".f90", ".js", ".ts", ".sh", ".ris", ".enw"}
BINARY = {".png", ".pdf", ".jpg", ".jpeg", ".eps", ".ps", ".tiff", ".tif", ".webp", ".gif",
          ".otf", ".ttf", ".woff", ".woff2", ".pfb", ".enc", ".map", ".tfm", ".icc", ".docx"}
FIGURE_FORMATS = {
    ".png", ".jpg", ".jpeg", ".pdf", ".eps", ".ps", ".svg", ".svgz", ".tiff", ".tif",
    ".gif", ".webp", ".avif", ".heic", ".heif", ".bmp", ".ico", ".icns", ".psd",
    ".jp2", ".jxl", ".jpe", ".jfif", ".jpf", ".ppm", ".pgm", ".pbm", ".pnm", ".tga",
    ".hdr", ".exr", ".dds", ".dng", ".cr2", ".cr3", ".nef", ".arw", ".raf", ".orf",
    ".rw2", ".pef", ".srw", ".pict", ".cur", ".pcx", ".xbm", ".xpm", ".wdp",
}
BINARY |= FIGURE_FORMATS - TEXT
CONFIG = {".latexmkrc", "latexmkrc"}


def is_markdown(name):
    return Path(name).suffix.lower() in {".md", ".markdown"}


def text_file(name):
    return Path(name).suffix.lower() in TEXT or Path(name).name in CONFIG
TEMPLATES = {
    "文献精读": "## Research question\n\n## Evidence and assumptions\n\n## My understanding\n",
    "概念": "## Definition\n\n## Examples and counterexamples\n",
    "推导": "## Assumptions and notation\n\n## Derivation\n\n## Verification\n",
    "研究日志": "## Today's results\n\n## Next steps\n",
    "决策": "## Decision and rationale\n\n## Limitations\n",
    "课程单元": "## Learning objectives\n\n## My understanding\n",
    "习题": "## Problem\n\n## My solution\n",
    "综述提纲": "## Claims and sources\n",
    "灵感": "## Idea\n",
    "定义与定理": "## Conditions\n\n## Statement and proof\n",
}
STARTER = "\\documentclass{article}\n\\usepackage{amsmath}\n\\title{Untitled manuscript}\n\\author{}\n\\date{}\n\\begin{document}\n\\maketitle\n\\section{Introduction}\n\n\\end{document}\n"


def safe_name(value):
    require(
        isinstance(value, str)
        and 0 < len(value) <= 240
        and not any(ord(ch) < 32 for ch in value),
        "文件名无效",
    )
    p = PurePosixPath(value)
    require(
        not p.is_absolute()
        and "\\" not in value
        and not any(x.startswith(".") for x in p.parts[:-1])
        and (p.name in CONFIG or not p.name.startswith(".") and p.suffix.lower() in TEXT | BINARY)
        and p.as_posix() == value,
        "文件名或类型不在允许范围",
    )
    return value


def active_subfolder(value):
    require(isinstance(value, str) and len(value) <= 160, "子目录名称无效")
    if value:
        path = PurePosixPath(value)
        require(
            not path.is_absolute()
            and path.as_posix() == value
            and all(p and not p.startswith(".") for p in path.parts)
            and bool(path.parts)
            and "\\" not in value
            and all(ord(c) >= 32 for c in value),
            "请输入资料库内的相对子目录",
        )
    return value


def manuscript_folder(c, owner):
    require(not setting(c, "storage.detached." + owner), "Manuscript folder unlinked", 409)
    binding = setting(c, "writing.folder." + owner)
    if binding:
        path = Path(binding["root"])
        require(path.is_dir() and path.resolve() == path and path.stat().st_ino == binding["inode"],
                "Manuscript folder is offline or has moved", 409)
        return path
    return within(data_path("projects"), setting(c, "manuscript_path:" + owner, owner))


def filepath(c, owner, name):
    obj = get(c, owner)
    safe_name(name)
    if obj["kind"] in {"note", "understanding", "equation", "concept"}:
        require(name in ("note.md", "note.tex"), "笔记文件名无效")
        row = (
            c.execute(
                "SELECT path FROM note_locations WHERE owner=?", (owner,)
            ).fetchone()
            if c.execute(
                "SELECT 1 FROM sqlite_master WHERE name='note_locations'"
            ).fetchone()
            else None
        )
        return within(data_path("notes"), row[0] if row else owner + Path(name).suffix)
    require(obj["kind"] == "manuscript", "对象没有工作文件")
    root = manuscript_folder(c, owner)
    path = within(root, name)
    require(path == root / name, "Linked paths cannot be edited", 403)
    return path


def note_links(c, owner, name, body):
    """Resolve typed stable links, preserving manually entered relationships."""
    targets = set(re.findall(r"\[\[([a-z]+_[0-9a-f]{20})(?:\|[^\]]+)?\]\]", body))
    targets.update(re.findall(r"\]\(#atlas-source-(anchor_[0-9a-f]{20})\)", body))
    for key in re.findall(r"\[@([\w.:/+-]+)\]", body):
        found = c.execute("SELECT work FROM citekeys WHERE key=?", (key,)).fetchone()
        if found:
            targets.add(found[0])
    existing = {
        r["target"]: r["id"]
        for r in c.execute(
            "SELECT id,target FROM edges WHERE source=? AND kind='mentions' AND scope=?",
            (owner, owner),
        )
    }
    for target, eid in existing.items():
        if target not in targets:
            c.execute("DELETE FROM edges WHERE id=?", (eid,))
    for target in targets - set(existing) - {owner}:
        if c.execute(
            "SELECT 1 FROM objects WHERE id=? AND deleted=0", (target,)
        ).fetchone():
            link(c, owner, target, "mentions", owner, created_by="file", filename=name)


def excerpt_path(anchor_id, extension="png"):
    require(extension in ("pdf", "jpg", "png"), "无效的原文格式")
    return within(data_path("notes"), "atlas-excerpts/" + anchor_id + "." + extension)


def copy_note_excerpts(c, path, text):
    from .journal import replace
    for ident, extension in set(re.findall(r"\]\(atlas-excerpts/(anchor_[0-9a-f]{20})\.(pdf|jpg|png)\)", text)):
        source = excerpt_path(ident, extension)
        target = within(path.parent, "atlas-excerpts/" + ident + "." + extension)
        if source != target and source.is_file() and not target.exists():
            replace(c, target, source.read_bytes())


def revision_bytes(c, owner, row):
    from . import project_history

    if row["body"] == project_history.MARKER and row["sha"] != sha(project_history.MARKER):
        return project_history.read(manuscript_folder(c, owner), row["sha"])
    return project_history.expand(row["body"], row["sha"])


def record(c, owner, name, body, actor, write=True):
    path = filepath(c, owner, name)
    if write and actor == "cli":
        from .managed_files import check_agent_file
        check_agent_file(path)
    digest = sha(body)
    row = c.execute(
        "SELECT rev,sha FROM files WHERE owner=? AND name=?", (owner, name)
    ).fetchone()
    if row and row["sha"] == digest:
        return row["rev"]
    rev = c.execute(
        "SELECT coalesce(max(rev),0)+1 FROM revisions WHERE owner=? AND name=?",
        (owner, name),
    ).fetchone()[0]
    from . import project_history
    local = setting(c, "writing.folder." + owner)
    if local:
        project_history.save(c, manuscript_folder(c, owner), body, digest, row and row["sha"])
        stored = project_history.MARKER
    else:
        stored = project_history.compact(body)
    c.execute(
        "INSERT INTO revisions VALUES(?,?,?,?,?,?,?)",
        (owner, name, rev, stored, digest, actor, now()),
    )
    c.execute(
        "INSERT OR REPLACE INTO files VALUES(?,?,?,?)", (owner, name, rev, digest)
    )
    if write:
        from .journal import replace

        location = {"manuscript": owner, "file": name, "root": str(path.parents[len(Path(name).parts)-1])} if not path.is_relative_to(data_dir()) else None
        replace(c, path, body, location=location)
    if text_file(name):
        txt = body.decode("utf-8", errors="replace")
        passage(c, owner + ":" + name, owner, txt, "document",
                revision=digest if local else None)
        obj = get(c, owner)
        if obj["kind"] != "manuscript":
            note_links(c, owner, name, txt)
            if name == "note.md":
                copy_note_excerpts(c, path, txt)
        if (
            obj["kind"] != "manuscript"
            and name == "note.md"
            and txt.startswith("---\n")
        ):
            head = txt.partition("\n---\n")[0].splitlines()[1:]
            for line in head:
                if line.startswith("title:"):
                    try:
                        title = json.loads(line[6:])
                    except ValueError:
                        title = line[6:].strip()
                    if title and title != obj["title"]:
                        update(c, owner, obj["rev"], title=title)
    c.execute("UPDATE objects SET updated=? WHERE id=?", (now(), owner))
    return rev


@lru_cache(maxsize=1024)
def _observed_digest(path, device, inode, size, modified, changed):
    # Cache only a digest keyed by file identity and both high-resolution clocks.
    # No open handles, manuscript text or image bytes survive a scan.
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def source_directory(name):
    return (not name.startswith((".", "atlas-tex-tmp-"))
            and name not in ("node_modules", "__pycache__", "venv"))


def scan(c, owner, *, polling=False):
    obj = get(c, owner)
    directory = None

    def source(name):
        if directory is None:
            return filepath(c, owner, name)
        # Resolve the binding once per scan, not twice per entry. Each source
        # must still be a safe relative name with no links along its path.
        path = directory / safe_name(name)
        require(path.resolve() == path, "Linked paths cannot be edited", 403)
        return path

    known = {
        x["name"]: dict(x)
        for x in c.execute("SELECT * FROM files WHERE owner=?", (owner,))
    }
    if obj["kind"] == "manuscript":
        from . import project_outputs

        directory = manuscript_folder(c, owner)
        generated = setting(c, project_outputs.key(owner), {})
        for parent, dirs, files in os.walk(directory):
            dirs[:] = [d for d in dirs if source_directory(d)]
            for leaf in files:
                p = Path(parent, leaf)
                if p.is_symlink() or not p.is_file() or leaf.startswith(".") and leaf not in CONFIG:
                    continue
                if leaf in CONFIG or p.suffix.lower() in TEXT | BINARY:
                    name = p.relative_to(directory).as_posix()
                    if name in generated and generated[name] == project_outputs.digest(p):
                        # A source removed outside Atlas can leave a live file
                        # pointer under the name the compiler now owns. Retire
                        # only that pointer, never the disk file or its history.
                        if known.pop(name, None):
                            c.execute("DELETE FROM files WHERE owner=? AND name=?", (owner, name))
                            if text_file(name):
                                remove_passage(c, owner + ":" + name)
                        continue
                    known.setdefault(name, {})
    for name, row in known.items():
        path = source(name)
        if path.is_file() and path.stat().st_size <= 64 * 1024**2:
            if polling and row.get("sha"):
                info = path.stat()
                if row["sha"] == _observed_digest(
                    path, info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns
                ):
                    continue
            content = path.read_bytes()
            if sha(content) != row.get("sha"):
                record(c, owner, name, content, "external", False)
    return [
        {**dict(x), "missing": not source(x["name"]).is_file()}
        for x in c.execute("SELECT * FROM files WHERE owner=? ORDER BY name", (owner,))
    ]


def make_note(
    c,
    title,
    body,
    kind="note",
    anchors=(),
    targets=(),
    fmt="md",
    template="",
    extra=None,
):
    require(
        kind in ("note", "understanding", "concept", "equation")
        and fmt in ("md", "tex"),
        "笔记类型无效",
    )
    obj = create(
        c, kind, title, {"template": template, "ai_scope": "local", **(extra or {})}
    )
    name = "note." + fmt
    if c.execute("SELECT 1 FROM sqlite_master WHERE name='note_locations'").fetchone():
        sub = active_subfolder(setting(c, "preferences", {}).get("notes_subfolder", ""))
        location = PurePosixPath(sub) / (obj["id"] + "." + fmt)
        c.execute(
            "INSERT INTO note_locations VALUES(?,?)", (obj["id"], location.as_posix())
        )
    head = (
        f"---\nid: {obj['id']}\ntitle: {json.dumps(title, ensure_ascii=False)}\ntype: {kind}\n---\n\n"
        if fmt == "md"
        else f"% atlas-id: {obj['id']}\n"
    )
    record(
        c,
        obj["id"],
        name,
        (head + (body or TEMPLATES.get(template, ""))).encode(),
        "user",
    )
    for a in anchors:
        get(c, a, "anchor")
        link(c, obj["id"], a, "derived_from", evidence_anchor_ids=[a])
    for target in targets:
        link(c, obj["id"], target, "reused_in", target)
    return get(c, obj["id"])


def make_manuscript(
    c, title, entry="main.tex", files=None, engine="pdflatex", *, from_cli=False
):
    safe_name(entry)
    require(Path(entry).suffix.lower() == ".tex" or is_markdown(entry), "主文件必须为 Markdown 或 TeX")
    require(engine in ("pdflatex", "xelatex", "lualatex"), "不支持的编译引擎")
    metadata = {
        "entry": entry,
        "engine": engine,
        "ai_scope": "full" if from_cli else "local",
    }
    if from_cli:
        metadata["origin"] = "cli"
    obj = create(c, "manuscript", title, metadata)
    sub = active_subfolder(
        setting(c, "preferences", {}).get("manuscripts_subfolder", "")
    )
    if sub:
        set_setting(
            c,
            "manuscript_path:" + obj["id"],
            (PurePosixPath(sub) / obj["id"]).as_posix(),
        )
    files = (
        files
        if files is not None
        else {entry: "# " + title + "\n" if is_markdown(entry) else STARTER}
    )
    require(entry in files and 0 < len(files) <= 600, "工程缺少主文件或文件过多")
    for name, value in files.items():
        body = (
            value.encode()
            if isinstance(value, str)
            else base64.b64decode(value["base64"], validate=True)
        )
        record(c, obj["id"], safe_name(name), body, "import")
    return obj


def read_file(c, owner, name, rev=None):
    safe_name(name)
    if rev is None:
        require(
            c.execute(
                "SELECT 1 FROM files WHERE owner=? AND name=?", (owner, name)
            ).fetchone(),
            "文件不在当前修订",
            404,
        )
    row = c.execute(
        "SELECT * FROM revisions WHERE owner=? AND name=? AND (? IS NULL OR rev=?) ORDER BY rev DESC LIMIT 1",
        (owner, name, rev, rev),
    ).fetchone()
    require(row, "文件修订不存在", 404)
    return {
        **dict(row),
        "body": revision_bytes(c, owner, row).decode("utf-8", errors="replace")
        if text_file(name)
        else None,
    }


def coordinate(c, owner, edits, actor="user", run=None):
    scan(c, owner)
    require(edits and len(edits) <= 150, "修改集为空或过大")
    before = []
    after = []
    pieces = []
    conflict = False
    require(len({e["name"] for e in edits}) == len(edits), "同一修改集内文件重复")
    for e in edits:
        name = safe_name(e["name"])
        require(text_file(name), "仅可编辑文本文件")
        current = c.execute(
            "SELECT rev FROM files WHERE owner=? AND name=?", (owner, name)
        ).fetchone()
        base = int(e["base_revision"])
        old = read_file(c, owner, name, base)["body"] if base else ""
        head = current[0] if current else 0
        conflict = (
            conflict
            or base != head
            or (bool(head) and not filepath(c, owner, name).exists())
        )
        new = e["body"]
        require(isinstance(new, str) and len(new) <= 4_000_000, "文本过长")
        before.append({"name": name, "rev": base, "body": old})
        after.append({"name": name, "head": head, "body": new})
        pieces.extend(
            difflib.unified_diff(
                old.splitlines(True), new.splitlines(True), name + "@" + str(base), name
            )
        )
    if not conflict:
        for file in after:
            file["rev"] = record(c, owner, file["name"], file["body"].encode(), actor)
    cid = audit(
        c,
        "files",
        owner,
        before,
        after,
        "".join(pieces),
        actor,
        run,
        "conflict" if conflict else "applied",
    )
    if not conflict and setting(c,"writing."+owner):
        from . import writing
        writing.refresh(c,owner,actor=actor,origin="AI" if run else actor,force=bool(run))
    return {
        "change_id": cid,
        "status": "conflict" if conflict else "applied",
        "diff": "".join(pieces),
        "files": [{k: v for k, v in f.items() if k != "body"} for f in after],
    }


CITE = r"(?:cite(?:t|p|alt|alp|author|year|yearpar|num|text)?|[pP]arencite|[tT]extcite|[aA]utocite|footcite|supercite|onlinecite|nocite)"


def citations(c, owner, *, tracked=None):
    from .library import records_from

    obj = get(c, owner, "manuscript")
    files = scan(c, owner) if tracked is None else [
        {"name": name, "rev": ref["rev"], "missing": False} for name, ref in tracked.items()
    ]
    names = {f["name"] for f in files if not f["missing"]}
    used = []
    refs = []
    bib = {}
    conflicting = set()
    diagnostics = []
    seen = set()
    aliases = obj["data"].get("citation_macros", [])
    pattern = CITE + "|" + "|".join(re.escape(x) for x in aliases) if aliases else CITE
    command = re.compile(r"\\(" + pattern + r")\*?\s*(?:\[[^\]]*\]\s*)*\{([^{}]+)\}")

    def walk(name):
        if name in seen:
            return
        seen.add(name)
        if name not in names:
            diagnostics.append({"file": name, "message": "引用的子文件缺失"})
            return
        txt = read_file(c, owner, name)["body"] or ""
        if is_markdown(name):
            txt = re.sub(
                r"(?ms)^```.*?^```[^\n]*", lambda m: "\n" * m[0].count("\n"), txt
            )
            txt = re.sub("`[^`\n]*`", "", txt)
            for n, line in enumerate(txt.splitlines(), 1):
                for key in re.findall(r"(?<!\w)@([\w.:/-]+)", line):
                    used.append(
                        {
                            "file": name,
                            "line": n,
                            "key": key,
                            "context": line,
                            "kind": "cites_at",
                        }
                    )
            return
        txt = re.sub(
            r"(?s)\\begin\{(verbatim\*?|lstlisting|minted)\}.*?\\end\{\1\}",
            lambda m: "\n" * m[0].count("\n"),
            txt,
        )
        clean = re.sub(r"(?m)(?<!\\)%[^\n]*", "", txt)
        for m in re.finditer(r"\\(?:input|include)\s*\{([^{}]+)\}", clean):
            target = str(PurePosixPath(name).parent / m[1])
            walk(target if PurePosixPath(target).suffix else target + ".tex")
        for m in command.finditer(clean):
            line = clean.count("\n", 0, m.start()) + 1
            for key in m[2].split(","):
                (refs if m[1] == "nocite" else used).append(
                    {
                        "file": name,
                        "line": line,
                        "key": key.strip(),
                        "context": clean.splitlines()[line - 1],
                        "kind": "nocite" if m[1] == "nocite" else "cites_at",
                    }
                )
        for m in re.finditer(r"\\([A-Za-z]*[Cc]ite[A-Za-z]*)", clean):
            if not re.fullmatch(pattern, m[1]):
                diagnostics.append(
                    {
                        "file": name,
                        "line": clean.count("\n", 0, m.start()) + 1,
                        "message": "未展开引用宏 " + m[1],
                    }
                )

    entry = obj["data"].get("entry")
    if entry:
        walk(entry)
    if tracked is not None:
        # Alternate build targets and sections that have not been included yet.
        for name in sorted(names - seen):
            if name.lower().endswith((".tex", ".ltx", ".rnw")) and tracked[name].get("text"):
                walk(name)
    for name in sorted(names):
        if name.lower().endswith(".bib"):
            try:
                for record, _ in records_from("bib", read_file(c, owner, name)["body"] or ""):
                    key = record["citekey"]
                    if key in bib and bib[key] != record:
                        conflicting.add(key)
                    bib[key] = record
            except (AtlasError, ValueError, KeyError, TypeError) as e:
                diagnostics.append({"file": name, "message": str(e)})
        if tracked is None and name.endswith(".bbl"):
            refs.extend(
                {"file": name, "key": m, "kind": "bibliography"}
                for m in re.findall(
                    r"\\bibitem(?:\[[^\]]*\])?\{([^}]+)\}",
                    read_file(c, owner, name)["body"],
                )
            )
    if tracked is not None:
        # Autosaves should not append a full diagnostic report on each keystroke.
        return {"occurrences": used, "bibliography": refs, "entries": bib, "conflicting": conflicting}
    for item in used + refs:
        row = c.execute(
            "SELECT work FROM citekeys WHERE key=?", (item["key"],)
        ).fetchone()
        item["work_id"] = row[0] if row else None
        item["resolved"] = bool(row or item["key"] in bib)
    keys = {i["key"] for i in used + refs}
    manifest = {f["name"]: f["rev"] for f in files}
    digest = sha(dump(manifest).encode())
    for index, item in enumerate(used):
        item["id"] = (
            "cite_"
            + sha(
                dump(
                    [owner, digest, item["file"], item["line"], index, item["key"]]
                ).encode()
            )[:22]
        )
        check = c.execute(
            "SELECT * FROM citation_checks WHERE occurrence=?", (item["id"],)
        ).fetchone()
        item["check"] = (
            {**dict(check), "anchors": json.loads(check["anchors"])}
            if check
            else {"status": "needs_review", "human_confirmed": False}
        )
        item["manuscript_version"] = digest
    report = {
        "occurrences": used,
        "bibliography": refs,
        "unused_bib": [] if "*" in keys else sorted(set(bib) - keys),
        "entries": bib,
        "diagnostics": diagnostics,
        "manifest": manifest,
        "digest": digest,
        "needs": list_objects(c, "citation_need", scope=owner),
    }
    c.execute(
        "INSERT OR REPLACE INTO citation_scans VALUES(?,?,?,?)",
        (owner, digest, dump(report), now()),
    )
    return report


def request_build(c, owner, run=None):
    if setting(c, "writing." + owner):
        from . import writing_build
        return writing_build.request(c, owner, run)
    obj = get(c, owner, "manuscript")
    files = scan(c, owner)
    require(not any(f["missing"] for f in files), "工程文件缺失，请先恢复文件")
    manifest = {f["name"]: {"rev": f["rev"], "sha": f["sha"]} for f in files}
    seq = c.execute(
        "SELECT coalesce(max(seq),0)+1 FROM builds WHERE owner=?", (owner,)
    ).fetchone()[0]
    bid = uid("build")
    digest = sha(dump(manifest).encode())
    d = obj["data"]
    c.execute(
        "INSERT INTO builds(id,owner,seq,manifest,digest,entry,engine,status,created) VALUES(?,?,?,?,?,?,?,'queued',?)",
        (bid, owner, seq, dump(manifest), digest, d["entry"], d["engine"], now()),
    )
    from .jobs import enqueue

    job = enqueue(c, "build", {"id": bid, "run": run}, "build:" + bid, owner)
    return {"id": bid, "job_id": job, "digest": digest, "seq": seq}


def tool_path(name):
    return shutil.which(name) or (
        str(Path("/Library/TeX/texbin") / name)
        if (Path("/Library/TeX/texbin") / name).exists()
        else None
    )


def tex_command(args, folder, extra_dirs=(), *, isolate_processes=False, read_files=(), readonly_dirs=(), excluded_dirs=(), internet=False, working_dir=None):
    if sys.platform == "darwin" and shutil.which("sandbox-exec"):
        roots = [
            "/System",
            "/Library/Apple",
            "/Library/TeX",
            "/usr",
            "/bin",
            "/sbin",
            "/opt/homebrew",
            "/private/etc",
            "/dev",
            "/private/preboot",
            "/private/var/db",
            "/private/var/run",
            "/Library/Preferences",
            "/Library/Fonts",
            str(folder),
            *(str(d) for d in extra_dirs),
            *(str(d) for d in readonly_dirs),
        ]
        profile = (
            '(version 1)(allow default)(deny network*)(deny file-write*)(deny file-read-data (subpath "/Users") (subpath "/Volumes") (subpath "/private/tmp") (subpath "/private/var/folders") (subpath "/private/var/root"))(allow file-read-data '
            + " ".join("(subpath " + json.dumps(x, ensure_ascii=False) + ")" for x in roots)
            + ")(allow file-write* (subpath "
            + json.dumps(str(folder), ensure_ascii=False)
            + ') (literal "/dev/null"))'
        )
        for directory in extra_dirs:
            profile += (
                "(allow file-write* (subpath " + json.dumps(str(directory), ensure_ascii=False) + "))"
            )
        for path in read_files:
            profile += "(allow file-read-data (literal " + json.dumps(str(path), ensure_ascii=False) + "))"
        if internet:
            profile += ('(allow network-outbound (literal "/private/var/run/mDNSResponder")'
                        ' (require-all (remote tcp) (require-not (remote ip "localhost:*"))))')
        if isolate_processes:
            profile += "(deny appleevent-send)(deny signal)(allow signal (target same-sandbox))"
        for directory in excluded_dirs:
            profile += "(deny file-read* file-write* (subpath " + json.dumps(str(directory), ensure_ascii=False) + "))"
        return ["/usr/bin/sandbox-exec", "-p", profile, *args]
    if shutil.which("bwrap"):
        return [
            "bwrap",
            "--unshare-all",
            *(["--share-net"] if internet else []),
            "--die-with-parent",
            "--ro-bind",
            "/usr",
            "/usr",
            "--ro-bind",
            "/etc",
            "/etc",
            "--dev",
            "/dev",
            "--proc",
            "/proc",
            "--symlink",
            "usr/bin",
            "/bin",
            "--symlink",
            "usr/lib",
            "/lib",
            "--symlink",
            "usr/lib64",
            "/lib64",
            *[value for path in readonly_dirs if Path(path).is_dir() and not Path(path).is_relative_to("/usr")
              for value in ("--ro-bind", str(path), str(path))],
            "--bind",
            str(folder),
            str(folder),
            "--chdir",
            str(working_dir or folder),
            *args,
        ]
    raise AtlasError("缺少编译沙箱。macOS 需要 sandbox-exec，Linux 需要 bubblewrap。")


def markdown_tex(text):
    def escape(s):
        return re.sub(
            r"[#$%&_{}~^\\]",
            lambda m: {
                "\\": r"\textbackslash{}",
                "~": r"\textasciitilde{}",
                "^": r"\textasciicircum{}",
            }.get(m[0], "\\" + m[0]),
            s,
        )

    lines = []
    for line in text.splitlines():
        rendered = "".join(
            part if i % 2 else escape(part)
            for i, part in enumerate(re.split(r"(\$[^$]+\$)", line))
        )
        if line.startswith("#"):
            lines.append(r"\section*{" + escape(line.lstrip("# ")) + "}")
        else:
            lines.append(rendered)
    return (
        "\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}\n"
        + "\n".join(lines)
        + "\n\\end{document}\n"
    )


def compile_snapshot(bid, check, scratch):
    require(hasattr(scratch, "enter_context"), "Reload the Atlas service to finish updating the compiler.", 409)
    # Library TeX attachments, the build API and the writing desk share the
    # same project-local compiler and publication rules.
    from . import writing_build

    with db() as c:
        b = decoded(c.execute("SELECT * FROM builds WHERE id=?", (bid,)).fetchone(), "manifest")
        require(b, "构建不存在")
        config = setting(c, "writing.build." + bid) or {
            "target": {"engine": b["engine"], "recipe": "direct", "cwd": ""},
            "legacy": True,
        }
    return writing_build.compile_snapshot(b, check, scratch, config)


def resource_limits():
    import resource

    resource.setrlimit(resource.RLIMIT_FSIZE, (100 * 1024**2, 100 * 1024**2))
    resource.setrlimit(resource.RLIMIT_NOFILE, (128, 128))
