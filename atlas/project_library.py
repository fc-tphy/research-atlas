"""Optional links from projects to existing library folders. No copies of PDFs."""

from . import catalog, directories, library
from .store import AtlasError, audit, dump, get, require, set_setting, setting, sha

PREFIX = "project.library."
SYNC = "project.citations."


def targets(c, owner):
    ids = setting(c, PREFIX + owner)
    if ids is None:
        # Pre-existing research projects keep their original folder and its children.
        node = setting(c, "research.project." + owner, {}).get("node")
        ids = [node] if node else []
    return list(dict.fromkeys(ids))


def folders(c, owner):
    result = []
    for node in targets(c, owner):
        row = c.execute(
            """SELECT n.id,n.view,json_extract(n.data,'$.title') title,v.title scheme
               FROM library_nodes n JOIN library_views v ON v.id=n.view
               WHERE n.id=? AND coalesce(json_extract(n.data,'$.deleted'),0)=0
               AND (coalesce(json_extract(n.data,'$.owner'),'')='' OR EXISTS
                 (SELECT 1 FROM objects o WHERE o.id=json_extract(n.data,'$.owner') AND o.deleted=0))""",
            (node,),
        ).fetchone()
        if row:
            result.append(dict(row))
    return result


def check_owner(c, owner):
    item = get(c, owner)
    if item["kind"] == "course":
        require(setting(c, "explore.project." + owner), "Choose an exploration project")
    else:
        require(item["kind"] in ("project", "manuscript"), "Choose a project")
    return item


def linked_tree(c, owner):
    """Only include the linked branches, keeping library order and shared node IDs."""
    check_owner(c, owner)
    roots = folders(c, owner)
    allowed = set()
    for root in roots:
        allowed.update(catalog.descendants(c, root["id"]))
    schemes = {root["view"] for root in roots}
    views = [dict(row) for row in c.execute("SELECT id,title,kind FROM library_views ORDER BY rowid")
             if row["id"] in schemes]
    nodes = []
    for view in views:
        for n in catalog.counted_tree(c, view["id"], allowed):
            nodes.append({**n, "parent": n["parent"] if n["parent"] in allowed else None,
                          "data": {k: v for k, v in n["data"].items()
                                   if k in ("title", "role", "fact", "concept", "owner")}})
    concepts = [n["data"]["concept"] for n in nodes if n["data"].get("concept")]
    return {"library": catalog.info(c)["id"], "owner": owner, "views": views, "nodes": nodes,
            "roots": [root["id"] for root in roots],
            "concepts": [{"id": r[0], "data": {"zh": r[1], "en": r[2]}} for r in c.execute(
                "SELECT id,json_extract(data,'$.zh'),json_extract(data,'$.en') FROM library_concepts "
                "WHERE id IN (SELECT value FROM json_each(?))", (dump(concepts),))]}


def index(c):
    owners = []
    for obj in c.execute(
        """SELECT o.id,o.kind,o.title FROM objects o
           LEFT JOIN settings s ON s.key='writing.'||o.id
           WHERE (o.kind IN ('project','manuscript') OR (o.kind='course' AND EXISTS
                    (SELECT 1 FROM settings ex WHERE ex.key='explore.project.'||o.id)))
             AND o.deleted=0
             AND coalesce(json_extract(s.value,'$.state'),'active')='active'
           ORDER BY o.title COLLATE NOCASE,o.id"""
    ):
        owners.append(dict(obj, nodes=targets(c, obj["id"])))
    views = [dict(row) for row in c.execute("SELECT id,title,kind FROM library_views ORDER BY rowid")]
    nodes = []
    for view in views:
        for n in catalog.tree(c, view["id"]):
            nodes.append({**n, "data": {k: v for k, v in n["data"].items()
                                       if k in ("title", "role", "fact", "concept")}})
    return {
        "library": catalog.info(c)["id"], "projects": owners, "views": views, "nodes": nodes,
        "concepts": [{"id": r[0], "data": {"zh": r[1], "en": r[2]}} for r in c.execute(
            "SELECT id,json_extract(data,'$.zh'),json_extract(data,'$.en') FROM library_concepts")],
    }


def create(c, view, operations):
    info = catalog.info(c)
    batch = directories.freeze(c, {
        "catalog": {"scope": {"view": view}, "items": []},
        "library_id": info["id"], "catalog_revision": info["revision"],
    })
    return directories.apply(c, batch, operations)["created"]


def change(c, p):
    require(p.get("library") == catalog.info(c)["id"], "馆藏实例不匹配", 409)
    project = check_owner(c, p["owner"])
    owner = project["id"]
    require(type(p.get("linked")) is bool, "Choose a link state")
    if project["kind"] == "manuscript":
        from .project_links import manuscript
        manuscript(c, owner)
    view, node = p.get("view"), p.get("node")
    names = p.get("folders", [])
    require(isinstance(names, list) and len(names) <= 32 and
            all(isinstance(n, str) and 0 < len(n.strip()) <= 200 for n in names),
            "Check the folder path")
    if p.get("new_view"):
        require(p["linked"] and names and not node, "Name a root folder")
        view = create(c, catalog.default_view(c), [
            {"op": "create_view", "title": p["new_view"], "ref": "scheme"}
        ])["scheme"]
    if node:
        require(any(r["id"] == node for r in catalog.tree(c, view)), "目录不存在或已移除", 409)
    if names:
        require(p["linked"], "Choose a folder")
        operations = []
        for i, name in enumerate(names):
            ref = "folder-" + str(i)
            operations.append({"op": "create", "parent": node, "title": name.strip(), "ref": ref})
            node = ref
        node = create(c, view, operations)[node]
    require(node, "Choose a folder")
    before = targets(c, owner)
    after = list(dict.fromkeys([*before, node])) if p["linked"] else [n for n in before if n != node]
    if after != before:
        if project["kind"]=="manuscript":
            c.execute("DELETE FROM settings WHERE key=?", (SYNC+owner,))
        set_setting(c, PREFIX + owner, after)
        audit(c, "project_folders", owner, before, after)
    # Links are capabilities, never a trigger to import a bibliography or file works.
    return {"node": node, "view": view, "targets": after}


def direct_papers(c, owner):
    return [dict(r) for r in c.execute(
        """SELECT DISTINCT o.id,o.title FROM edges e JOIN objects o ON o.id=e.target
           WHERE e.source=? AND o.kind='work' AND o.deleted=0 AND e.kind='uses_resource'
           ORDER BY o.title COLLATE NOCASE""", (owner,))]


def file_work(c, owner, work, nodes=None):
    """Add an inclusion without touching manual exclusions, ordering or user locks."""
    if nodes is None:
        nodes = [f["id"] for f in folders(c, owner)]
    for node in nodes:
        if c.execute("SELECT 1 FROM library_members WHERE node=? AND work=? AND source IN (?, 'manual')",
                     (node, work, "project:" + owner)).fetchone():
            continue
        directories.write(c, ["membership", node, work, "project:" + owner], {"mode": "include"})


def paper(c, owner, work):
    from .research_space import paper_rows
    project = check_owner(c, owner)
    roots = folders(c, owner)
    node = next((r["id"] for r in roots if any(w["id"] == work for w in paper_rows(c, r["id"]))), None)
    legacy = not roots and project["kind"] != "course"
    require(node or legacy and any(w["id"] == work for w in direct_papers(c, owner)), "文献不在此课题中", 404)
    return {"record": get(c, work, "work"), **catalog.resolver(c, work, node_id=node)}


def project_papers(c, owner):
    from .research_space import paper_rows
    roots = folders(c, owner)
    if not roots:
        return direct_papers(c, owner)
    return list({r["id"]: r for root in roots for r in paper_rows(c, root["id"])}.values())


def resolve_reference(c, key, record, titles):
    """A local key is not globally unique. Prefer identifiers and reject collisions."""
    if not key or not library.KEY.fullmatch(key):
        return None
    keyed = c.execute(
        """SELECT o.id,o.title,o.deleted FROM citekeys k JOIN objects o ON o.id=k.work
           WHERE k.key=?""", (key,)).fetchone()
    if not record:
        return keyed["id"] if keyed and not keyed["deleted"] else None
    ids, _ = library.identity(record)
    matches = {r[0] for k, v in ids.items() for r in
               c.execute("SELECT work FROM identifiers WHERE scheme=? AND value=?", (k, v))}
    if matches:
        return get(c, matches.pop(), "work")["id"] if len(matches) == 1 else None
    title = library.norm(record.get("title") or "")
    if keyed:
        if keyed["deleted"] or title and library.norm(keyed["title"]) != title:
            return None
        known = get(c, keyed["id"])["data"]
        if known.get("year") and record.get("year") and str(record["year"]) != str(known["year"]):
            return None
        current = known.get("ids", {})
        return None if any(k in current and current[k] != v for k, v in ids.items()) else keyed["id"]
    if not title and not ids:
        return None
    if title:
        if not titles:
            for row in c.execute("SELECT id,title FROM objects WHERE kind='work' AND deleted=0"):
                titles.setdefault(library.norm(row["title"]), []).append(row["id"])
        candidates = titles.get(title, [])
        if candidates:
            data = get(c, candidates[0])["data"]
            same_year = not record.get("year") or not data.get("year") or str(data["year"]) == str(record["year"])
            exact = all(k not in data.get("ids", {}) or data["ids"][k] == v for k, v in ids.items())
            return candidates[0] if len(candidates) == 1 and same_year and exact else None
    obj = library.import_record(c, record, "bibtex")["work"]
    if title:
        titles.setdefault(title, []).append(obj["id"])
    return obj["id"]


def sync_manuscript(c, mid, state, *, force=False):
    from . import documents
    roots = folders(c, mid)
    if not roots or state.get("state", "active") != "active":
        return {}
    nodes = [r["id"] for r in roots]
    fingerprint = sha(dump([state["digest"], state.get("active"), state.get("bindings", {}), nodes]).encode())
    last = setting(c, SYNC + mid, {})
    if not force and fingerprint == last.get("fingerprint"):
        return last
    scan = documents.citations(c, mid, tracked=state["files"])
    entries = scan["entries"]
    keys = {item["key"] for item in scan["occurrences"] + scan["bibliography"]}
    if "*" in keys:
        keys.remove("*")
        keys.update(entries)
    bindings = {v["key"]: wid for wid, v in state.get("bindings", {}).items()
                if v.get("key") in entries and v.get("name") in state["files"]}
    keys.update(bindings)
    works, unresolved, titles = set(), [], {}
    for key in sorted(keys):
        if key in scan["conflicting"]:
            unresolved.append(key)
            continue
        c.execute("SAVEPOINT resolve_citation")
        try:
            work = (get(c, bindings[key], "work")["id"] if key in bindings
                    else resolve_reference(c, key, entries.get(key), titles))
        except (AtlasError, ValueError, TypeError):
            c.execute("ROLLBACK TO resolve_citation")
            work = None
        finally:
            c.execute("RELEASE resolve_citation")
        if work:
            works.add(work)
        elif key:
            unresolved.append(key)
    for work in works:
        file_work(c, mid, work, nodes)
    result = {"fingerprint": fingerprint, "count": len(works), "unresolved": unresolved}
    set_setting(c, SYNC + mid, result)
    return result

