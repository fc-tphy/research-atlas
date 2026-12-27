"""Codex tools operating on the same records and revision services as the workbench."""

from . import (
    actions,
    appraisal,
    catalog,
    chat_sources,
    chat_screen,
    directories,
    documents,
    fulltext,
    jobs,
    library,
    pdf_input,
    reading,
)
from .module_chat import active_folder, file_path, folder, project_path
from .store import NAMES, audit, get, link, require, setting

KINDS = {
    "literature": ("work", "collection", "topic", "annotation", "note", "person"),
    "research": (
        "project",
        "question",
        "intent",
        "result",
        "task",
        "decision",
        "hypothesis",
        "comparison",
        "contribution",
        "convention",
        "note",
        "equation",
    ),
    "writing": ("manuscript", "citation_need", "note", "equation"),
    "learning": (
        "course",
        "unit",
        "outcome",
        "exercise",
        "understanding",
        "feedback",
        "concept",
        "note",
        "equation",
    ),
}
SHARED = {"note", "equation", "concept", "work", "person", "annotation"}
READ_TOOLS = {
    "read_writing_source": (
        "Read the manuscript at send time or linked research. Empty source lists available sources. Pass a file path or a research or paper id, section (page starting from 0, otherwise 0) and character offset, starting at zero. Follow next until null.",
        {"source":"string","offset":"integer","section":"integer"},
    ),
    "read_library_source": (
        "Read an attached library original by asset ID, or a library work with full-text permission. section is zero-based page/chapter, -1 reads the last page. offset is a character offset. Follow next for the whole original. For needs_attachment, ask the user to attach the indicated original and stop retrying.",
        {"id": "string", "section": "integer", "offset": "integer"},
    ),
    "read_workspace_file": (
        "Read text from a project file or attachment by relative path; section is zero-based page/chapter, offset is a character position within it. Both start at zero.",
        {"path": "string", "section": "integer", "offset": "integer"},
    ),
    "workspace_job": (
        "Get the result of a job started in this module. One call waits for completion. For a status-only question use wait=false once.",
        {"id": "string"},
    ),
    "find_workspace_records": (
        "Search this entire module by title or ID; empty query lists records. Results include revision and content access.",
        {"query": "string", "offset": "integer"},
    ),
    "read_workspace_record": (
        "Read a module record or a continuation. current-screen gives the live window. current-screen:controls lists model and reasoning choices. current-screen:locations lists local grants. current-screen:runtime-options gives the runtime menu. current-screen:ssh lists shared remote folders, editors and computations. current-screen:work lists local authorized tabs, drafts, kernels, terminals and computations. Follow the returned IDs with this tool. folder-items:0:<folder ID>?q=<search text> searches papers in that folder and its descendants. Omit ?q= to list them. history:<search text> locates earlier messages in this chat.",
        {"id": "string"},
    ),
    "list_workspace_files": (
        "List files of the active project or manuscript, otherwise shared files. Use . for the root.",
        {"path": "string"},
    ),
}
WRITE_TOOLS = {
    "suggest_writing_edit": (
        "Create a pending edit or anchored review finding in the manuscript. kind is edit or finding. Provide exact original text and zero-based Unicode start/end from read_writing_source. State evidence in reason. Empty replacement for findings. Never silently rewrite.",
        {"name":"string","kind":"string","start":"integer","end":"integer","original":"string","replacement":"string","reason":"string"},
    ),
    "insert_manuscript_citation": (
        "Insert a real citation into a writing-module manuscript and maintain its bibliography, using observed file revision and character offset.",
        {
            "manuscript": "string",
            "work": "string",
            "name": "string",
            "rev": "integer",
            "offset": "integer",
        },
    ),
    "create_workspace_record": (
        "Create a record. kind is project, manuscript, course, work, note, task, question, result, unit, exercise or a module-specific type. data may include body, goal, entry, files, doi or arxiv. parent is the owning record ID, or empty for top level.",
        {"kind": "string", "title": "string", "parent": "string", "data": "object"},
    ),
    "update_workspace_record": (
        "Edit an existing module record at its observed revision. Set a title and changed data fields only.",
        {"id": "string", "rev": "integer", "title": "string", "data": "object"},
    ),
    "link_workspace_records": (
        "Link two module records with a typed relationship, e.g. belongs_to, supports, uses_resource.",
        {"source": "string", "target": "string", "relation": "string"},
    ),
    "trash_workspace_record": (
        "Move an explicitly requested record to the bin at its observed revision. Returns an undoable change.",
        {"id": "string", "rev": "integer"},
    ),
    "undo_workspace_change": (
        "Undo a prior change in this module by exact change ID, respecting later changes.",
        {"change_id": "string"},
    ),
    "workspace_document": (
        "Read, edit, create or compile a manuscript or note file. action is list/read/write/build/citations; name is relative to the record, rev is the observed file revision (0 for new), body is complete UTF-8 text for write. Use empty/0 for unused parameters.",
        {
            "id": "string",
            "action": "string",
            "name": "string",
            "rev": "integer",
            "body": "string",
        },
    ),
    "run_workspace_command": (
        "Run a shell command in the active project folder. With no bound project, use the module workspace. Use it for calculations, downloads and dependency installation within the workspace. In research use a project-local environment for dependencies. For external paths use use_local_path or request_file_download. Other chats in the same module see the files. Use Atlas record tools for managed documents. Return generated files with list_workspace_files.",
        {"command": "string"},
    ),
    "open_workspace_item": (
        "Offer a clickable record in chat without switching the user's view. Open an available original in your task's private reader.",
        {"id": "string"},
    ),
}
LIBRARY_TOOLS = {
    "literature_workflow": (
        "download: data.work and optional data.version. Supply data.url for any public PDF or article page you found, or omit it for built-in discovery. Check job_id via workspace_job. attach: data.work, optional data.version and data.path for an already downloaded PDF. Both add to the exact record. attachments: list IDs for data.work. Only at the user's request, rename_attachment (data.filename) or remove_attachment (detach, preserve original) with data.work and data.asset. reader: inspect originals privately with open/focus/position/pin/split/new_group/group_save. To offer a link in chat use op=open with work and optional position.page. analyze/retry/withdraw: research cards.",
        {"action": "string", "data": "object"},
    ),
    "import_workspace_file": (
        "Import a workspace file into the literature library. For a downloaded PDF supply work and optional version to attach to an existing record. Without work this is a new import. Bibliographies may create multiple records.",
        {"path": "string", "title": "string"},
    ),
    "workspace_directory": (
        "Read or change a literature classification scheme by name or ID. action is list/apply/undo. List with an empty view to enumerate schemes. apply takes data.works and data.operations. For folders use reparent with node, parent (null for top level) and optional before/after sibling ID, or delete with node. This also works for manuscript-derived folders and preserves manuscript citations. Scheme operations use an empty work list: create_view/rename_view with title, or delete_view. undo takes data.batch_id.",
        {"action": "string", "view": "string", "data": "object"},
    ),
}


PROJECT_READ = {
    "linked_project_files": (
        "Browse linked projects and the current project. Read returns sha256 for editing. Empty project lists links. With an exact project ID use action list and an empty path for the root, or a relative directory. Use action read with a relative file path, zero-based page/section and character offset.",
        {"project": "string", "action": "string", "path": "string", "section": "integer", "offset": "integer"},
    ),
}
PROJECT_WRITE = {
    "edit_project_file": (
        "Direct edits on explicit user request. Use a linked project ID or empty for current, relative path. "
        "replace: data.original (unique exact text) and data.body (replacement). write: data.body. "
        "copy: data.source_project and data.source_path, including figures. For write/copy to an existing file "
        "supply data.sha256 from a fresh read. mkdir: data={}. import_citations: only on explicit request "
        "to file references in linked library folders, pass manuscript ID, empty path and data={}.",
        {"project": "string", "action": "string", "path": "string", "data": "object"},
    )
}
WRITING_WRITE = {
    "manage_writing_files": (
        "Change folders and files of the active manuscript only. Use the latest head from list_workspace_files. action mkdir creates path, rename changes path to destination (new relative path), move puts path inside destination folder, remove deletes path. Use workspace_document write to create or edit text with a revision.",
        {"action": "string", "path": "string", "destination": "string", "head": "string"},
    ),
}


def project_chat(s):
    return s.get("module_chat") and s["workspace_type"] in ("writing", "research")


def library_chat(s):
    return s.get("workspace_type") == "literature" or project_chat(s)


def kinds(s):
    own = KINDS[s["workspace_type"]]
    return tuple(dict.fromkeys(own + KINDS["literature"])) if project_chat(s) else own


def membership(s):
    pred, args = member_sql(s["workspace_type"])
    if project_chat(s):
        library_pred, library_args = member_sql("literature")
        # A citation edge must not grant access to an unrelated manuscript or project.
        allowed = KINDS["literature"]
        placeholders = ",".join("?" for _ in allowed)
        return (f"({pred} OR (o.kind IN ({placeholders}) AND {library_pred}))",
                [*args, *allowed, *library_args])
    return pred, args


def member_sql(module):
    root = NAMES[module]
    intrinsic = set(KINDS[module]) - SHARED | {root}
    if module == "literature":
        intrinsic.update({"person", "annotation"})
    kinds = sorted(intrinsic)
    match = ",".join("?" for _ in kinds)
    predicate = f"""(o.kind IN ({match}) OR EXISTS(SELECT 1 FROM chat_records x WHERE x.object=o.id AND x.workspace=?) OR EXISTS(
       SELECT 1 FROM edges e JOIN objects r ON r.kind=? AND r.deleted=0
       AND (e.scope=r.id OR e.source=r.id OR e.target=r.id)
       WHERE (e.source=o.id OR e.target=o.id)))"""
    return predicate, [*kinds, module, root]


def record(c, s, ident, write=False):
    kind, args = membership(s)
    require(
        c.execute(
            "SELECT 1 FROM objects o WHERE o.deleted=0 AND o.id=? AND " + kind,
            [ident, *args],
        ).fetchone(),
        "对象不在当前模块",
        403,
    )
    obj = get(c, ident)
    if obj["kind"] == "manuscript" and "ai_read_only" in obj["data"]:
        from .project_links import check_ai_access
        check_ai_access(c, ident, write=write)
    if write:
        require(obj["kind"] in kinds(s), "请在对象所属模块编辑", 403)
    return obj


def summary(o):
    return {k: o[k] for k in ("id", "kind", "title", "rev")} | {
        "access": o["data"].get("ai_scope", "local")
    }


def local_read_path(c, s, name):
    if name not in s.get("workspace_files", []):
        root = active_folder(c, s)
        if root:
            return project_path(root, name)
    if (s["workspace_type"] == "research" and s.get("research_folder")
            and name not in s.get("workspace_files", [])):
        from . import research_access as access, research_space
        access.check(access.snapshot_binding(c, s), name)
        return research_space.path_for(c, s["workspace_id"], name)
    return file_path(s["workspace_type"], name, c=c, snapshot=s)


def pdf_target(c, s, params):
    work = params.get("work") or params.get("work_id")
    require(work and isinstance(work, str), "请指定原文要附加的条目")
    require(not params.get("url"), "一次请选择一个原文链接或文件")
    require(isinstance(params.get("path"), str) and params["path"].strip(), "请提供 PDF 文件路径")
    record(c, s, work, True)
    return work, fulltext.resolve_version(c, work, params.get("version") or params.get("version_id"))


def attach_workspace_pdf(c, s, params):
    work, version = pdf_target(c, s, params)
    if isinstance(version, dict):
        return version
    path = local_read_path(c, s, params["path"])
    require(path.is_file(), "找不到下载的 PDF 文件")
    with path.open("rb") as stream, pdf_input.snapshot(stream) as content:
        return fulltext.attach_pdf(c, work, version, path.name, content)


def attach_authorized_pdf(s, params, key, check):
    """Reuse project rules for an absolute workspace path, or request a scoped file grant."""
    from pathlib import Path
    from . import research_access, research_locations
    from .store import db

    path = research_locations.location(params["path"])
    with db() as c:
        check(c)
        work, version = pdf_target(c, s, params)
        if isinstance(version, dict):
            return version
        root = active_folder(c, s)
        if s.get("research_folder"):
            root = Path(research_access.snapshot_binding(c, s)["root"])
        root = root or folder(s["workspace_type"])
        original = fulltext.target(c, work, version)
    if path.is_relative_to(root):
        with db(True) as c:
            check(c)
            return attach_workspace_pdf(c, s, {**params, "path": path.relative_to(root).as_posix(),
                                              "version": version})

    def attach(source, recheck):
        with pdf_input.snapshot(source) as content:
            recheck()
            with db(True) as c:
                check(c)
                record(c, s, work, True)
                require(fulltext.same_target(original, fulltext.target(c, work, version)),
                        "授权期间条目标识或版本已改变", 409)
                return fulltext.attach_pdf(c, work, version, path.name, content)

    return research_locations.use(s, {
        "action": "read", "path": str(path), "work": work, "version": version,
        "reason": "Attach this PDF to " + original["title"],
    }, key, check, on_read=attach)


def read_path(path, p):
    from pypdf import PdfReader

    from . import formats

    require(
        path.is_file() and (path.suffix.lower() == ".pdf" or path.stat().st_size <= 100 * 1024 * 1024),
        "文件不存在或过大",
    )
    section = max(0, int(p["section"]))
    offset = max(0, int(p["offset"]))
    start = offset
    length = 12000
    if path.suffix.lower() == ".pdf":
        # Passing a path makes pypdf duplicate the whole file in a BytesIO.
        with path.open("rb") as stream, PdfReader(stream) as doc:
            count = len(doc.pages)
            require(section < count, "页码超出范围")
            text = doc.pages[section].extract_text() or ""
    elif path.suffix.lower() in (".epub", ".html", ".htm"):
        parts = formats.sections(
            {"id": "workspace-file", "filename": path.name}, path.read_bytes()
        )
        count = len(parts)
        require(section < count, "章节超出范围")
        text = parts[section]["body"]
    else:
        text = formats.text_window(path, offset, length + 1)
        start = 0
        count = 1
        require(not section, "文本文件只有一个分段")
    return {
        "path": p["path"],
        "section": section,
        "sections": count,
        "text": text[start : start + length],
        "next": offset + length if len(text) > start + length else None,
    }


def execute(c, s, name, p):
    module = s["workspace_type"]
    if name in PROJECT_READ or name in PROJECT_WRITE:
        from . import linked_tools
        return (linked_tools.browse if name in PROJECT_READ else linked_tools.edit)(c, s, p)
    if name in WRITING_WRITE:
        from . import project_links, writing
        owner = s.get("workspace_id")
        require(owner and project_chat(s), "Select a project first", 403)
        require(module == "writing" and s["mode"] == "agent", "Editing is disabled", 403)
        project_links.manuscript(c, owner, ai=True)
        project_links.check_ai_access(c, owner, write=True)
        state = writing.refresh(c, owner)
        require(state["head"] == p["head"], "Manuscript changed. List the folder again.", 409)
        op = p["action"]
        require(op in ("mkdir", "rename", "move", "remove"), "Unknown manuscript operation")
        change = {"op": op, "paths": [p["path"]], "dest": p["destination"],
                  "name": p["path"] if op == "mkdir" else p["destination"], "references": True}
        state = writing.change_files(c, owner, state, change, actor="cli")
        return {"head": state["head"], "operation": op, "path": p["path"], "status": "applied"}
    if name in ("read_writing_source","suggest_writing_edit"):
        from . import writing_sources, writing_review
        require(module=="writing" and s.get("screen",{}).get("manuscript_version"),"Select a manuscript first",403)
        if name=="read_writing_source":
            return writing_sources.ai_read(c,s,p)
        require(s["mode"]=="agent","Enable manuscript suggestions",403)
        return writing_review.suggest(c,s,p)
    run = s["run_id"]
    if name == "read_library_source":
        from .research_space import owns_paper
        require(
            library_chat(s)
            or (module == "research" and owns_paper(c, s, p["id"]))
            or any(
                p["id"] in (a["asset_id"], a["work_id"], a["version_id"])
                for a in s.get("library_sources", [])
            ),
            "请先附上这份馆藏原件",
            403,
        )
        return chat_sources.read(c, s, p["id"], p.get("section", 0), p.get("offset", 0))
    if name == "workspace_job":
        require(
            c.execute(
                "SELECT 1 FROM chat_jobs WHERE job=? AND workspace=?", (p["id"], module)
            ).fetchone(),
            "任务不在此模块",
            403,
        )
        j = jobs.job(c, p["id"])
        receipt = {
            k: j.get(k) for k in ("id", "kind", "status", "stage", "result", "error")
        }
        if j["kind"] == "download":
            result = j["result"] or {}
            receipt.update(work_id=j["scope"], version_id=j["payload"]["version"])
            if j["status"] in ("failed", "succeeded"):
                receipt["original_available"] = bool(result.get("asset_id"))
                if not receipt["original_available"]:
                    receipt["next_action"] = (
                        "This attempt did not attach a PDF. If asked to obtain the paper, continue with independent "
                        "web searches by title, identifiers and authors, repositories or authorized browser downloads. "
                        "Verify the match and use literature_workflow with the same work and version plus "
                        "action download and data.url or action attach and data.path. Do not repeat a failed route."
                    )
        return receipt
    if name == "insert_manuscript_citation":
        require(module == "writing", "请在写作模块插入引用")
        o = record(c, s, p["manuscript"], True)
        require(
            o["kind"] == "manuscript"
            and (
                o["data"].get("ai_scope") == "full"
                or s["permissions"].get(o["id"]) == "full"
            ),
            "请附上目标稿件",
            403,
        )
        res = actions.insert_citation(
            c,
            o["id"],
            {
                "work_id": p["work"],
                "name": p["name"],
                "base_revision": p["rev"],
                "offset": p["offset"],
            },
        )
        if res.get("change_id"):
            c.execute(
                "UPDATE changes SET actor='cli',run=? WHERE id=?",
                (run, res["change_id"]),
            )
        return res
    if name == "literature_workflow":
        d = p.get("data") or {}
        require(isinstance(d, dict), "data 必须包含具体的阅读或分析操作")
        action = p.get("action")
        d = {
            **d,
            **{
                dst: d[src]
                for src, dst in (
                    ("work_id", "work"),
                    ("asset_id", "asset"),
                    ("version_id", "version"),
                )
                if src in d and dst not in d
            },
        }
        if action in ("attachments", "remove_attachment", "rename_attachment"):
            wid = d.get("work")
            record(c, s, wid, action != "attachments")
            if action == "attachments":
                return {"attachments": [{k: a[k] for k in ("id", "filename", "version", "state", "readable")}
                                        for a in catalog.resolver(c, wid)["choices"]]}
            require(s.get("mode") == "agent" and not s.get("analysis_only"), "当前对话不能编辑附件", 403)
            return library.change_attachment(c, wid, d.get("asset"), action.split("_")[0],
                                             d.get("filename"), actor="ai")
        if action in ("download", "attach"):
            require(not (d.get("url") and d.get("path")), "一次请选择一个原文链接或文件")
            if d.get("path") or action == "attach" and not d.get("url"):
                return attach_workspace_pdf(c, s, d)
            wid = d.get("work") or s.get("current_object_id")
            require(wid, "请提供下载原文的条目标识")
            record(c, s, wid, True)
            result = fulltext.request(c, wid, d.get("version"), retry=True, url=d.get("url") or None)
            if result.get("job_id"):
                jobs.register_chat_job(c, result["job_id"], module)
            return result
        if action == "reader":
            if not d.get("op") and d.get("work"):
                d = {**d, "op": "open"}
            require(d.get("op") != "open" or d.get("work"), "打开原件需要 work 条目标识")
            result = reading.task_reader(c, run, d)
            opened = None
            if d.get("op") == "open":
                opened = summary(record(c, s, d["work"]))
                layout = result["layout"]
                active_id = layout.get(layout.get("activePane"))
                selected = next((t for t in result["tabs"] if t["id"] == active_id and t["work"] == d["work"]), None)
                if selected and not result.get("resolution"):
                    loc = d.get("position") or {}
                    opened["location"] = {"asset_id": selected["asset"], **({"page": loc["page"]} if "page" in loc else {})}
            return {
                "view": "private",
                **({"open": opened} if opened else {}),
                **({"position": result["position"]} if "position" in result else {}),
                "layout": result.get("layout"),
                "tabs": [
                    {"id": t["id"], "work": t["work"], "asset": t["asset"]}
                    for t in result.get("tabs", [])
                ],
            }
        require(
            action in ("analyze", "retry", "withdraw"), "支持 analyze、retry、withdraw"
        )
        wid = d.get("work") or s.get("current_object_id")
        require(wid, "请提供所分析条目的 work_id")
        w = record(c, s, wid)
        v = d.get("version") or d.get("version_id")
        if v and str(v).startswith("asset_"):
            v = library.asset(c, v)["version"]
        versions = [
            r[0] for r in c.execute("SELECT id FROM versions WHERE work=?", (w["id"],))
        ]
        if v not in versions:
            if v or len(versions) != 1:
                return {
                    "status": "choose_version",
                    "versions": versions,
                    "work_id": w["id"],
                }
            v = versions[0]
        scope = d.get("scope", "")
        catalog.resolver(c, w["id"], version_id=v)
        lane = appraisal.lane(c, w["id"], v, scope)
        require(
            lane and lane["data"].get("policy") in ("abstract", "full"),
            "请先授权此资料参与模型分析",
            403,
        )
        return appraisal.control(c, w["id"], v, scope, {"op": action})
    if name == "find_workspace_records":
        pred, args = membership(s)
        term = str(p["query"]).strip().casefold()
        match = "instr(lower(o.title),?) OR o.id=? OR ?=''"
        search_args = [term, term, term]
        if library_chat(s) and term:
            match += " OR o.id IN (SELECT work FROM identifiers WHERE value=?)"
            search_args.append(term)
        rows = c.execute(
            """SELECT o.id,o.kind,o.title,o.rev,
                      CASE WHEN json_type(o.data,'$.ai_scope') IS NULL THEN 'local'
                           ELSE json_extract(o.data,'$.ai_scope') END AS access
               FROM objects o WHERE o.deleted=0 AND """
            + pred
            + f" AND ({match}) ORDER BY updated DESC,id LIMIT 51 OFFSET ?",
            [*args, *search_args, max(0, int(p["offset"]))],
        ).fetchall()
        return {
            "items": [dict(r) for r in rows[:50]],
            "next": int(p["offset"]) + 50 if len(rows) > 50 else None,
            "kinds": kinds(s),
        }
    if name == "read_workspace_file":
        return read_path(local_read_path(c, s, p["path"]), p)
    if name == "list_workspace_files":
        from . import research_access as access, research_space
        if module == "writing" and s.get("workspace_id"):
            from . import project_links, writing
            owner = s["workspace_id"]
            project_links.manuscript(c, owner, ai=True)
            state = writing.refresh(c, owner)
            parent = access.relative(p.get("path", ""))
            items = project_links.manuscript_children(c, owner, parent)
            return {"manuscript": owner, "head": state["head"],
                    "items": [{"path": f["path"], "directory": f["dir"],
                               "rev": state["files"].get(f["path"], {}).get("rev")} for f in items]}
        if module == "research" and s.get("research_folder"):
            b = access.snapshot_binding(c, s)
            parent = access.relative(p.get("path") or "")
            access.check(b, parent, directory=True)
            return {"items": [{"path": f["path"], "directory": f["dir"]} for f in
                              research_space.children(c, s["workspace_id"], parent, grants=access.policy(b))]}
        project = active_folder(c, s)
        base = project or folder(module)
        excluded = access.shared_exclusions(c, base) if module == "research" else []
        rel = p.get("path") or "."
        loc = base if rel == "." else project_path(project, rel) if project else file_path(module, rel)
        require(loc.is_dir(), "工作目录不存在", 404)
        return {
            "items": [
                {
                    "path": f.relative_to(base).as_posix(),
                    "directory": f.is_dir(),
                    "bytes": f.stat().st_size if f.is_file() else None,
                }
                for f in sorted(loc.iterdir())
                if not f.is_symlink() and not f.name.startswith(".") and f not in excluded
            ][:300]
        }
    if name == "read_workspace_record":
        from . import chat_context
        result = chat_screen.read_id(c, s, str(p["id"]))
        if result is not None:
            return result
        result = chat_context.lookup(c, s, str(p["id"]))
        if result is not None:
            return result
        if library_chat(s) and str(p["id"]).startswith(("asset_", "version_")):
            return chat_sources.metadata(c, s, p["id"])
        o = record(c, s, p["id"])
        result = summary(o)
        if library_chat(s) and o["kind"] == "work":
            result.update(chat_sources.metadata(c, s, o["id"]))
        if (
            o["data"].get("ai_scope") == "full"
            or s["permissions"].get(o["id"]) == "full"
        ):
            result["data"] = {
                k: v
                for k, v in o["data"].items()
                if k not in ("private", "organization")
            }
            if o["kind"] in (
                "manuscript",
                "note",
                "concept",
                "equation",
                "understanding",
            ):
                result["files"] = [
                    {"name": f["name"], "rev": f["rev"],
                     "read_id": f"document:{o['id']}:{f['rev']}:0:{f['name']}"}
                    for f in documents.scan(c, o["id"])
                ]
            if o["kind"] == "work":
                result["passages"] = [
                    dict(r)
                    for r in c.execute(
                        "SELECT id,asset,page,substr(body,1,1900) body FROM passages WHERE object=? AND category='fulltext' ORDER BY rowid LIMIT 12",
                        (o["id"],),
                    )
                ]
        result["links"] = [
            dict(r)
            for r in c.execute(
                "SELECT source,target,kind FROM edges WHERE source=? OR target=? LIMIT 80",
                (o["id"], o["id"]),
            )
        ]
        return result
    if name == "import_workspace_file":
        if p.get("work") or p.get("version") or p.get("work_id") or p.get("version_id"):
            return attach_workspace_pdf(c, s, p)
        path = local_read_path(c, s, p["path"])
        require(path.is_file(), "找不到文件")
        meta = {"title": p["title"]} if p.get("title") else {}
        if path.suffix.lower() == ".pdf":
            with path.open("rb") as stream, pdf_input.snapshot(stream) as data:
                pdf_input.inspect(data)
                rows = library.import_file(c, path.name, data, meta)
        else:
            require(path.stat().st_size <= 150 * 1024 * 1024, "文件过大")
            rows = library.import_file(c, path.name, path.read_bytes(), meta)
        library.import_lookup(c, rows)
        return {
            "items": [
                {
                    "id": r["work"]["id"],
                    "version": r["version_id"],
                    "title": r["work"]["title"],
                }
                for r in rows
            ]
        }
    if name == "workspace_directory":
        d = p["data"]
        if p["action"] == "undo":
            b = directories.active(c, d["batch_id"])
            require(b["library"] == s["library_id"], "馆藏不匹配")
            return directories.undo_batch(c, d["batch_id"])
        view = p["view"] or catalog.default_view(c)
        row = c.execute(
            "SELECT id FROM library_views WHERE id=? OR title=? ORDER BY id=? DESC LIMIT 1",
            (view, view, view),
        ).fetchone()
        require(row or not view, "请从目录列表选择有效的视图名称或标识")
        view = row[0] if row else ""
        if p["action"] == "list":
            return {
                "views": [
                    dict(r) for r in c.execute("SELECT id,title FROM library_views")
                ],
                "nodes": [
                    {"id": n["id"], "title": n["data"]["title"], "parent": n["parent"]}
                    for n in catalog.tree(c, view)
                ],
            }
        require(
            p["action"] == "apply" and isinstance(d.get("works", []), list),
            "目录操作无效",
        )
        snap = catalog.frozen_context(
            c,
            {"catalog_query": {"view": view}, "selected_ids": list(dict.fromkeys([*d.get("works", []), *(i["work"] for i in d["operations"] if isinstance(i, dict) and i.get("work"))]))},
            None,
        )
        bid = directories.freeze(c, snap, run)
        return directories.apply(c, bid, d["operations"], "cli", run)
    if name == "undo_workspace_change":
        cid = p["change_id"]
        ch = c.execute(
            "SELECT ch.kind,ch.scope,cv.workspace FROM changes ch LEFT JOIN runs r ON r.id=ch.run LEFT JOIN conversations cv ON cv.id=r.conversation WHERE ch.id=?",
            (cid,),
        ).fetchone()
        require(ch, "变更不存在", 404)
        if ch["workspace"]:
            require(ch["workspace"] == module, "变更不在此模块", 403)
        else:
            record(c, s, ch["scope"], True)
        return actions.undo(c, cid)
    if name == "open_workspace_item":
        o = record(c, s, p["id"])
        if library_chat(s) and o["kind"] == "work":
            reading.task_reader(c, run, {"op": "open", "work": o["id"]})
            return {"open": summary(o), **chat_sources.metadata(c, s, o["id"])}
        return {"open": summary(o)}
    if name == "link_workspace_records":
        src = record(c, s, p["source"])
        dst = record(c, s, p["target"])
        return {
            "edge": link(
                c,
                src["id"],
                dst["id"],
                p["relation"],
                s["workspace_id"] or dst["id"],
                created_by="cli",
            )
        }
    if name == "workspace_document":
        o = record(c, s, p["id"])
        if library_chat(s) and o["kind"] == "work":
            if p["action"] == "read":
                return chat_sources.read(c, s, o["id"])
            return {
                **chat_sources.metadata(c, s, o["id"]),
                "next_action": "Library originals are read-only. Use read_library_source with the attached asset_id.",
            }
        require(
            o["kind"] in ("manuscript", "note", "concept", "equation", "understanding")
            and (
                o["data"].get("ai_scope") == "full"
                or s["permissions"].get(o["id"]) == "full"
            ),
            "需要可编辑且已授权的工作文件",
            403,
        )
        action = p["action"]
        if action == "list":
            return [
                {"name": f["name"], "rev": f["rev"]} for f in documents.scan(c, o["id"])
            ]
        if action == "read":
            return documents.read_file(c, o["id"], p["name"])
        if action == "write":
            record(c, s, p["id"], True)
            return documents.coordinate(
                c,
                o["id"],
                [{"name": p["name"], "base_revision": p["rev"], "body": p["body"]}],
                "cli",
                run,
            )
        require(o["kind"] == "manuscript", "仅稿件支持此操作")
        if action == "build":
            return build_for_chat(c, o["id"], run, p.get("name"))
        require(action == "citations", "未知文件操作")
        return documents.citations(c, o["id"])
    if name == "trash_workspace_record":
        o = record(c, s, p["id"], True)
        require(o["rev"] == p["rev"], "对象已有较新修订", 409)
        c.execute("UPDATE objects SET deleted=1,rev=rev+1 WHERE id=?", (o["id"],))
        return {
            "id": o["id"],
            "change_id": audit(
                c,
                "object",
                o["id"],
                o,
                get(c, o["id"], deleted=True),
                actor="cli",
                run=run,
            ),
        }
    d = p.get("data") or {}
    require(
        isinstance(d, dict)
        and not {
            "ai_scope",
            "ai_read_only",
            "human_confirmed",
            "private",
            "locked",
            "organization",
            "auth",
            "actor",
        }
        & d.keys(),
        "字段由用户或专用操作维护",
    )
    if name == "create_workspace_record":
        kind = p["kind"]
        title = p["title"]
        parent = p.get("parent") or None
        require(kind in kinds(s), "类型不在当前模块")
        if parent:
            record(c, s, parent)
        if kind == "work":
            imported = library.import_record(c, {**d, "title": title})
            library.import_lookup(c, [imported])
            o = imported["work"]
        elif kind == "manuscript":
            o = documents.make_manuscript(
                c,
                title,
                d.get("entry", "main.tex"),
                d.get("files"),
                d.get("engine", "pdflatex"),
                from_cli=True,
            )
        elif kind in ("note", "understanding", "concept", "equation"):
            o = documents.make_note(
                c,
                title,
                d.get("body", ""),
                kind,
                anchors=s["anchor_ids"],
                targets=[parent] if parent else [],
                extra={"ai_scope": "full", "origin": "cli", "run_id": run},
            )
        else:
            o = actions.record_object(
                c,
                kind,
                {
                    "title": title,
                    "data": {**d, "ai_scope": "full", "origin": "cli"},
                    "targets": [parent] if parent else [],
                },
            )
        c.execute("INSERT OR IGNORE INTO chat_records VALUES(?,?)", (o["id"], module))
        return summary(get(c, o["id"]))
    require(name == "update_workspace_record", "未知工具")
    o = record(c, s, p["id"], True)
    if o["kind"] == "work":
        require(
            not set(o["data"].get("locked", []))
            & (set(d) | ({"title"} if p["title"] != o["title"] else set())),
            "字段已由用户固定",
            409,
        )
    result = actions.edit_object(
        c, o["id"], {"rev": p["rev"], "title": p["title"], "data": d}
    )
    c.execute(
        "UPDATE changes SET actor='cli',run=? WHERE id=?", (run, result["change_id"])
    )
    return {**summary(result), "change_id": result["change_id"]}


def build_for_chat(c, manuscript, run, entry=None):
    if entry and setting(c, "writing." + manuscript):
        from . import writing_build
        build = writing_build.request(c, manuscript, run, entry=entry)
    else:
        build = documents.request_build(c, manuscript, run)
    jobs.register_chat_job(c, build["job_id"], "writing")
    return build
