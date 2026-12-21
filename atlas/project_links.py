"""A single manuscript -> projects relation, queried from either workspace."""

from . import documents, research_access as access, research_space, writing
from .store import AtlasError, get, require, setting


def manuscript(c, mid, *, ai=False):
    obj = get(c, mid, "manuscript")
    state = setting(c, "writing." + mid, {})
    require(state.get("state", "active") == "active", "Manuscript is inactive", 403)
    if ai:
        require(obj["data"].get("ai_scope") == "full", "Manuscript access is restricted", 403)
    return state


def check_ai_access(c, mid, *, write=False):
    data = get(c, mid, "manuscript")["data"]
    require(data.get("ai_scope") == "full", "Manuscript access is restricted", 403)
    if write:
        require(not data.get("ai_read_only"), "This manuscript is read-only for AI", 403)


def pair(kind, owner, target):
    require(kind in ("writing", "research"), "Unknown workspace")
    return (owner, target) if kind == "writing" else (target, owner)


def projects(c, kind, owner, *, linked_only=False, ai=False):
    """Only send names and IDs to a chat. Never load the other project's files here."""
    if kind == "writing":
        ids = set(manuscript(c, owner, ai=ai).get("research", []))
        rows = c.execute(
            "SELECT id,title FROM objects WHERE kind='project' AND deleted=0 ORDER BY title COLLATE NOCASE,id"
        )
        return [dict(row, linked=row["id"] in ids) for row in rows
                if not linked_only or row["id"] in ids]
    require(kind == "research", "Unknown workspace")
    get(c, owner, "project")
    rows = c.execute(
        """SELECT o.id,o.title, EXISTS(
             SELECT 1 FROM json_each(s.value,'$.research') WHERE value=?
           ) AS linked
           FROM objects o LEFT JOIN settings s ON s.key='writing.'||o.id
           WHERE o.kind='manuscript' AND o.deleted=0
             AND coalesce(json_extract(s.value,'$.state'),'active')='active'
             AND (?=0 OR json_extract(o.data,'$.ai_scope')='full')
           ORDER BY o.title COLLATE NOCASE,o.id""", (owner, ai)
    )
    return [dict(r, linked=bool(r["linked"])) for r in rows if not linked_only or r["linked"]]


def change(c, kind, owner, target, linked):
    """Update just this pair in the caller's transaction, preserving concurrent links."""
    require(type(linked) is bool, "Choose a link state")
    mid, pid = pair(kind, owner, target)
    state = manuscript(c, mid)
    get(c, pid, "project")
    if not state.get("head"):
        state = writing.refresh(c, mid)
    ids = state.setdefault("research", [])
    if (pid in ids) != linked:
        state["research"] = [*ids, pid] if linked else [key for key in ids if key != pid]
        writing.snapshot(c, mid, state, "user", "Link research" if linked else "Unlink research")
    return projects(c, kind, owner)


def manuscript_children(c, mid, parent):
    from . import project_outputs

    generated = set(project_outputs.visible(c, mid))
    root = writing.directory(c, mid, parent) if parent else documents.manuscript_folder(c, mid)
    require(root.is_dir(), "Folder not found", 404)
    rows = []
    for child in root.iterdir():
        if child.is_symlink():
            continue
        rel = f"{parent}/{child.name}" if parent else child.name
        folder = child.is_dir()
        try:
            if folder:
                if not documents.source_directory(child.name):
                    continue
                writing.valid_dir(rel)
            elif child.is_file():
                if rel not in generated and child.name.startswith("."):
                    documents.safe_name(rel)
            else:
                continue
        except AtlasError:
            continue
        rows.append({"name": child.name, "path": rel, "dir": folder})
    return sorted(rows, key=lambda row: (not row["dir"], row["name"].casefold()))


def browse(c, kind, owner, target, path, *, file=False, ai=False):
    """Recheck both the link and the target's live grants on each traversal and read."""
    mid, pid = pair(kind, owner, target)
    state = manuscript(c, mid, ai=ai)
    require(pid in state.get("research", []), "Projects are not linked", 403)
    get(c, pid, "project")
    path = access.relative(path)
    if kind == "writing":
        binding = research_space.binding(c, pid)
        if ai:
            access.check(binding, path, directory=not file)
        if not file:
            return research_space.children(c, pid, path, grants=access.policy(binding) if ai else None)
        result = research_space.path_for(c, pid, path)
    else:
        if not file:
            return manuscript_children(c, mid, path)
        from . import project_outputs

        if path in project_outputs.visible(c, mid):
            result = project_outputs.file(c, mid, path)
        else:
            result = documents.filepath(c, mid, path)
    require(result.is_file(), "File not found", 404)
    return result

