"""Agent file operations on the active project and its live, explicitly linked peers."""

from . import (documents, journal, module_chat, project_library, project_links,
               research_access as access, research_space, writing)
from .store import data_dir, file_sha, get, require, sha


def projects(c, s):
    kind, owner = s["workspace_type"], s.get("workspace_id")
    if kind == "literature":
        rows = c.execute("""SELECT id,title,kind FROM objects WHERE deleted=0 AND
          (kind='project' OR (kind='manuscript' AND json_extract(data,'$.ai_scope')='full'))""")
        return [dict(row, folders=links) for row in rows
                if (links := project_library.folders(c, row["id"]))]
    require(kind in ("writing", "research") and owner, "Select a project first", 403)
    return project_links.projects(c, kind, owner, linked_only=True, ai=True)


def target(c, s, pid, *, write=False):
    require(s.get("module_chat") and (not write or s["mode"] == "agent"), "Editing is disabled", 403)
    current = s["workspace_type"] in ("research", "writing") and pid == s.get("workspace_id")
    require(pid and (current or any(row["id"] == pid for row in projects(c, s))), "Project is not linked", 403)
    kind = get(c, pid)["kind"]
    if kind == "manuscript":
        project_links.manuscript(c, pid, ai=True)
        project_links.check_ai_access(c, pid, write=write)
        if current:
            module_chat.active_folder(c, s, write=write)
        return "writing"
    require(kind == "project", "Unknown project", 403)
    if current and s.get("research_folder"):
        access.snapshot_binding(c, s)
    return "research"


def shell(c, s, pid):
    kind = target(c, s, pid, write=True)
    out = dict(s, workspace_type=kind, workspace_id=pid, workspace_files=[], library_sources=[])
    if kind == "research":
        binding = research_space.binding(c, pid)
        access.check(binding, "", write=True)
        out["research_folder"] = access.folder_key(binding)
    else:
        out["manuscript_access"] = "full"
    return out


def resolve(c, s, pid, path, *, write=False, directory=False):
    kind = target(c, s, pid, write=write)
    path = access.relative(path)
    require(path or directory, "Select a file")
    if kind == "writing":
        root = documents.manuscript_folder(c, pid)
        return kind, module_chat.project_path(root, path) if path else root
    access.check(research_space.binding(c, pid), path, write=write, directory=directory)
    return kind, research_space.path_for(c, pid, path, write=write)


def browse(c, s, p):
    from .module_tools import read_path

    pid = p["project"]
    if not pid:
        return {"projects": projects(c, s)}
    read = p["action"] == "read"
    require(read or p["action"] == "list", "Use list or read")
    path = access.relative(p["path"])
    kind, file = resolve(c, s, pid, path, directory=not read)
    if read:
        return dict(read_path(file, p), sha256=file_sha(file))
    items = (project_links.manuscript_children(c, pid, path) if kind == "writing" else
             research_space.children(c, pid, path, grants=access.policy(research_space.binding(c, pid))))
    offset = max(0, int(p["offset"]))
    return {"items": [{"path": f["path"], "directory": f["dir"]} for f in items[offset:offset+100]],
            "next": offset + 100 if len(items) > offset + 100 else None}


def edit(c, s, p):
    pid = p["project"] or s.get("workspace_id")
    op, data = p["action"], p["data"]
    require(isinstance(data, dict), "Supply edit data")
    if op == "import_citations":
        require(target(c, s, pid, write=True) == "writing" and project_library.folders(c, pid),
                "Link a manuscript to a literature folder first")
        return project_library.sync_manuscript(c, pid, writing.refresh(c, pid), force=True)
    name = access.relative(p["path"])
    require(name and op in ("write", "replace", "copy", "mkdir"), "Invalid edit")
    kind, path = resolve(c, s, pid, name, write=True, directory=op == "mkdir")
    state = writing.refresh(c, pid) if kind == "writing" else None
    if op == "mkdir":
        if kind == "writing":
            writing.change_files(c, pid, state, {"op": "mkdir", "name": name}, actor="cli")
        else:
            research_space.save_file(c, pid, {"path": name, "directory": True})
        return {"created": name}
    from .managed_files import check_agent_file
    check_agent_file(path)
    require(not path.exists() or path.is_file(), "Destination must be a file")
    if path.exists():
        resolve(c, s, pid, name)
    before = file_sha(path) if path.exists() else ""
    expected = data.get("sha256", "")
    if op != "replace" or expected:
        require(expected == before, "File changed. Read it again and supply its sha256", 409)
    if op == "copy":
        _, source = resolve(c, s, data.get("source_project") or s.get("workspace_id"), data.get("source_path", ""))
        require(source.is_file() and source.stat().st_size <= 64 * 1024**2, "Invalid source or exceeds 64 MiB")
        raw = source.read_bytes()
    else:
        body = data.get("body")
        require(isinstance(body, str) and "\0" not in body, "Provide text in data.body")
        if op == "replace":
            original = data.get("original")
            require(before and path.stat().st_size <= 16 * 1024**2 and isinstance(original, str) and original,
                    "Supply the exact original text")
            prior = path.read_bytes()
            require(b"\0" not in prior and prior.count(original.encode()) == 1,
                    "Original must match exactly once. Read the file again.", 409)
            raw = prior.replace(original.encode(), body.encode(), 1)
        else:
            raw = body.encode()
    require((file_sha(path) if path.exists() else "") == before, "File changed during edit", 409)
    if kind == "writing":
        writing.write_bytes(c, pid, state, name, raw)
        writing.refresh(c, pid)
    else:
        binding = research_space.binding(c, pid)
        require(path.parent.is_dir(), "Create the destination folder first")
        loc = ({"file": path.relative_to(data_dir()).as_posix()} if path.is_relative_to(data_dir()) else
               {"project": pid, "folder_key": access.folder_key(binding), "file": name})
        if not before or before != sha(raw):
            journal.replace(c, path, raw, location=loc)
    return {"status": "saved", "project": pid, "path": name, "sha256": file_sha(path)}

