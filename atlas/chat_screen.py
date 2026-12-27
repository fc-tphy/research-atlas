"""Module chat's current screen and read-only literature navigation."""

from pathlib import Path
from urllib.parse import unquote_plus

from . import catalog, chat_controls, documents, live_context
from .store import require, set_setting, setting

FOLDER_PAGE = 100
ITEM_PAGE = 30


def schemes(c):
    return [dict(r) for r in c.execute("SELECT id,title FROM library_views ORDER BY rowid")]


def visible_node(c, ident):
    return c.execute(
        """SELECT n.id,n.view,n.parent,n.rev,json_extract(n.data,'$.title') AS title
           FROM library_nodes n WHERE n.id=? AND coalesce(json_extract(n.data,'$.deleted'),0)=0
           AND (coalesce(json_extract(n.data,'$.owner'),'')='' OR EXISTS
                (SELECT 1 FROM objects o WHERE o.id=json_extract(n.data,'$.owner') AND o.deleted=0))""",
        (ident,),
    ).fetchone()


def location(c, view, node, views):
    require(isinstance(view, str) and (node is None or isinstance(node, str)), "当前界面无效")
    scheme = next((v for v in views if v["id"] == view), None)
    if not scheme:
        return None
    path, seen = [], set()
    while node and node not in seen:
        row = visible_node(c, node)
        if not row or row["view"] != view:
            break
        seen.add(node)
        path.append({"id": node, "title": row["title"]})
        node = row["parent"]
    path.reverse()
    return {"scheme": scheme, "path": path}


def directory_tree(c, offset=0):
    views = schemes(c)
    folders = c.execute(
        f"""SELECT n.id,n.view,n.parent,n.rev,json_extract(n.data,'$.title') AS title
           FROM library_nodes n WHERE coalesce(json_extract(n.data,'$.deleted'),0)=0
           AND (coalesce(json_extract(n.data,'$.owner'),'')='' OR EXISTS
                (SELECT 1 FROM objects o WHERE o.id=json_extract(n.data,'$.owner') AND o.deleted=0))
           ORDER BY {catalog.FOLDER_ORDER} LIMIT ? OFFSET ?""", (FOLDER_PAGE + 1, offset),
    ).fetchall()
    groups = {v["id"]: [] for v in views}
    for row in folders[:FOLDER_PAGE]:
        groups[row["view"]].append({k: row[k] for k in ("id", "parent", "title", "rev")})
    return {"schemes": [{**v, "folders": groups[v["id"]]} for v in views],
            "next": f"directory-tree:{offset + FOLDER_PAGE}" if len(folders) > FOLDER_PAGE else None}


def item_summary(row):
    return {"id": row["id"], "title": row["title"], "year": row["year"],
            "authors": row["authors"][:3], "author_count": len(row["authors"])}


def folder_items(c, node, query="", offset=0):
    row = visible_node(c, node)
    require(row, "目录不存在或已移除", 404)
    listing = catalog.query(c, {"node": node, "view": row["view"], "recursive": True, "q": query,
                                "sort": "title", "offset": offset, "limit": ITEM_PAGE})
    return {"folder": {"id": node, "title": row["title"], "scheme": row["view"]}, "matched": listing["matched"],
            "items": [item_summary(r) for r in listing["items"]],
            "next": listing["next"]}


def capture(c, s, raw):
    """Resolve IDs sent by this browser into labels. Paper bodies never enter the layout."""
    from .module_tools import member_sql
    require(isinstance(raw, dict), "当前界面无效")
    module = s["workspace_type"]
    screen = {"module": module, "surface": "overview"}
    window = raw.get("ai_permissions")
    tabs = ("defaults", "records", "files", "online")
    if isinstance(window, dict) and window.get("tab") in tabs:
        view = screen["ai_permissions"] = {"tab": window["tab"], "tabs": list(tabs), "read_only": True}
        if view["tab"] == "online":
            from .site_auth import FORMATS, PRESETS
            methods = ("browser", "device", "token", "oauth")
            view["providers"] = ["github", "gitlab", "overleaf", "site"]
            if window.get("provider") in view["providers"]:
                view["provider"] = window["provider"]
                if window.get("method") in methods:
                    view["method"] = window["method"]
                if isinstance(window.get("methods"), list):
                    view["methods"] = [m for m in methods if m in window["methods"]]
                if window.get("auth") in FORMATS:
                    view["auth"] = window["auth"]
                if window.get("preset") in tuple(PRESETS):
                    view["preset"] = window["preset"]
    for source, key in (("scope", "workspace"), ("object", "record")):
        ident = raw.get(source)
        if not isinstance(ident, str) or not ident:
            continue
        predicate, args = member_sql(module)
        row = c.execute(f"SELECT id,title,kind FROM objects o WHERE id=? AND deleted=0 AND {predicate}",
                        (ident, *args)).fetchone()
        if row:
            screen[key] = dict(row)
    if "record" in screen:
        screen["surface"] = "record"
        name = raw.get("file")
        if isinstance(name, str) and name:
            file = c.execute("SELECT name,rev FROM files WHERE owner=? AND name=?",
                             (screen["record"]["id"], name)).fetchone()
            if file:
                screen.update(surface="editor", file=dict(file))
    if module == "writing" and screen.get("record",{}).get("kind")=="manuscript" and screen["record"]["id"]==s.get("workspace_id"):
        from . import writing_sources
        screen.update(writing_sources.screen(c,s["workspace_id"],raw))
    if module == "research" and (project := screen.get("workspace")):
        from . import research_access as access, research_space
        from .store import AtlasError
        bound = setting(c, "research.project." + project["id"])
        if bound:
            screen["project_folder"] = {"name": Path(bound["root"]).name, "key": access.folder_key(bound),
                                        "default_ai_access": access.policy(bound)["default"]}
            if isinstance(raw.get("paper"), str) and research_space.owns_paper(c, {"workspace_id": project["id"]}, raw["paper"]):
                paper = c.execute("SELECT id,title FROM objects WHERE id=?", (raw["paper"],)).fetchone()
                screen.update(surface="reader", paper=dict(paper))
                asset = c.execute("SELECT a.id,a.pages FROM assets a JOIN versions v ON v.id=a.version WHERE a.id=? AND v.work=?",
                                  (raw.get("asset"), paper["id"])).fetchone()
                if asset and type(raw.get("section")) is int:
                    ix = max(0, raw["section"])
                    screen["paper"].update(asset=asset["id"], page=min(ix + 1, asset["pages"] or ix + 1))
            if isinstance(raw.get("file"), str) and raw["file"]:
                try:
                    access.check(bound, raw["file"])
                    f = research_space.path_for(c, project["id"], raw["file"])
                    if f.is_file():
                        screen.update(surface="editor", file={"path":raw["file"],"size":f.stat().st_size})
                        if isinstance(raw.get("selection"),str) and raw["selection"]:
                            screen["selected_text"]=raw["selection"][:2400]
                except (AtlasError, OSError):
                    pass
            if project["id"] == s.get("workspace_id"):
                chat_controls.capture_runtime(raw.get("runtime"), screen)
    live_context.capture(c, s, raw, screen)
    if module != "literature":
        return with_project_links(c, s, screen)

    views = schemes(c)
    active_view = raw.get("view") or catalog.default_view(c)
    display = location(c, active_view, raw.get("node"), views)
    sidebar_view = raw.get("sidebar_view") or active_view
    sidebar_node = raw.get("sidebar_node", raw.get("node") if sidebar_view == active_view else None)
    sidebar = location(c, sidebar_view, sidebar_node, views)
    screen.update(surface="catalog", displayed_directory=display, sidebar_directory=sidebar)
    if raw.get("query") and isinstance(raw["query"], str):
        screen["search"] = raw["query"][:500]
    criteria = raw.get("list") or {}
    if isinstance(criteria, dict):
        screen["list"] = {k: criteria[k] for k in ("sort", "descending", "offset", "filter", "recursive", "intent")
                          if k in criteria and criteria[k] not in (None, "", {})}
    if raw.get("detail") in ("info", "scores", "annotations", "notes"):
        screen["detail_tab"] = raw["detail"]
    panes = []
    require(isinstance(raw.get("panes", []), list), "当前阅读窗格无效")
    for pos in raw.get("panes", []):
        if not isinstance(pos, dict) or not isinstance(pos.get("asset"), str) or not isinstance(pos.get("pane"), str):
            continue
        row = c.execute("""SELECT a.id AS asset_id,a.version AS version_id,v.work AS work_id,
                   a.filename,a.pages,o.title FROM assets a JOIN versions v ON v.id=a.version
                   JOIN objects o ON o.id=v.work WHERE a.id=? AND o.deleted=0""", (pos["asset"],)).fetchone()
        if row:
            ix = pos.get("section", 0)
            section = max(0, ix) if type(ix) is int else 0
            if row["pages"]:
                section = min(section, row["pages"] - 1)
            panes.append({**dict(row), "pane": pos["pane"][:100], "section": section, "page_number": section + 1})
    if panes:
        active = next((p for p in panes if p["pane"] == raw.get("active_pane")), panes[0])
        screen.update(surface="reader", panes=panes, active_pane=active["pane"])
    return screen


def with_project_links(c, snapshot, screen):
    from . import project_links, project_library
    module = snapshot.get("workspace_type")
    owner = snapshot.get("workspace_id")
    if not screen or not owner or module not in ("writing", "research"):
        return screen
    from .store import AtlasError
    try:
        links = project_links.projects(c, module, owner, linked_only=True, ai=True)
    except AtlasError:
        links = []
    roots = project_library.folders(c, owner)
    current = {**screen, "literature_folders": roots, "literature_directory": roots[0]["id"] if roots else "",
               "linked_projects": [{"id": r["id"], "title": r["title"]} for r in links]}
    if module == "writing":
        current["linked_research"] = [r["id"] for r in links]
    return current


def current(c, snapshot, *, full=False):
    screen = setting(c, "runtime.chat_screen." + snapshot["run_id"], {}).get("screen", snapshot.get("screen"))
    screen = live_context.allowed(c, screen)
    if screen and screen.get("module") == "writing" and screen.get("manuscript_version"):
        active = screen.get("record", {}).get("id")
        if not active or not c.execute(
            "SELECT 1 FROM objects WHERE id=? AND deleted=0 AND kind='manuscript' AND json_extract(data,'$.ai_scope')='full'",
            (active,),
        ).fetchone():
            return {"module": "writing", "surface": "overview"}
    if screen and screen.get("module") == "research" and screen.get("project_folder"):
        from . import research_access as access
        b = setting(c, "research.project." + str(screen.get("workspace", {}).get("id")))
        if not b or screen["project_folder"]["key"] != access.folder_key(b):
            return {k: v for k, v in {**screen, "surface": "record"}.items() if k not in ("file", "selected_text", "runtime", "live")}
        grants = access.policy(b)
        screen = {**screen, "project_folder": {**screen["project_folder"], "default_ai_access": grants["default"]}}
        if not access.visible(grants, "", True):
            remote = {k: v for k, v in screen.get("live", {}).items() if k in ("ssh", "ssh_version")}
            screen.pop("live", None)
            if remote:
                screen["live"] = remote
        path = screen.get("file", {}).get("path")
        if path and not access.readable(access.effective(grants, path)):
            for field in ("file", "selected_text", "runtime"):
                screen.pop(field, None)
            screen["surface"] = "record"
            if "live" in screen:
                screen["live"] = {k: v for k, v in screen["live"].items()
                                  if k in ("work", "work_version", "terminal", "ssh", "ssh_version")}
    return with_project_links(c, snapshot, screen if full else chat_controls.brief(screen))


def publish(c, name, cid, run, payload):
    from . import module_chat
    module_chat.chat(c, name, cid)
    row = c.execute("""SELECT status,json_extract(snapshot,'$.screen_client') AS client,json_extract(snapshot,'$.workspace_id') AS workspace_id,
                       json_extract(snapshot,'$.exploration.project') AS exploration
                       FROM runs WHERE id=? AND conversation=?""", (run, cid)).fetchone()
    if not row or row["status"] not in ("queued", "running", "waiting") or not row["client"] or row["client"] != payload.get("client"):
        return {"updated": False}
    if name == "learning" and row["exploration"]:
        return {"updated": False}  # Exploration targets follow the originating turn.
    seq = payload.get("seq")
    require(type(seq) is int and seq > 0, "当前界面无效")
    key = "runtime.chat_screen." + run
    if seq <= setting(c, key, {}).get("seq", 0):
        return {"updated": False}
    screen = capture(c, {"workspace_type": name, "workspace_id":row["workspace_id"],
                         "run_id": run, "screen_client": row["client"]}, payload.get("screen"))
    set_setting(c, key, {"seq": seq, "screen": screen})
    return {"updated": True}


def read_id(c, s, ident):
    if live_context.is_live_tool("read_workspace_record", {"id": ident}):
        return live_context.read(c, s, ident.partition(":")[2])
    if ident == "current-screen:runtime-options":
        return chat_controls.runtime_options(c, s, current(c, s, full=True))
    if ident == "current-screen:controls":
        return chat_controls.controls(c, s)
    if ident == "current-screen:locations":
        from . import research_locations as loc
        binding = loc.snapshot_binding(c, s)
        return {"locations": [{k: grant[k] for k in ("path","directory","mode","scope")}
                              for grant in loc.visible(c, loc.owner(s), binding) if not grant["used"]]}
    if ident == "current-screen":
        return current(c, s) or {"module": s["workspace_type"]}
    from .module_tools import library_chat
    if library_chat(s):
        if ident.startswith("directory-tree:"):
            pos = ident.split(":", 1)[1]
            require(pos.isdigit() and len(pos) <= 9, "位置超出范围")
            return directory_tree(c, int(pos))
        if ident.startswith("folder-items:"):
            pos, _, folder = ident.removeprefix("folder-items:").partition(":")
            node, _, query = folder.partition("?q=")
            require(pos.isdigit() and len(pos) <= 9 and node, "位置超出范围")
            page = folder_items(c, node, unquote_plus(query), int(pos))
            if page["next"] is not None:
                page["next"] = f"folder-items:{page['next']}:{folder}"
            return page
    if ident.startswith("document:"):
        from .module_tools import record
        parts = ident.split(":", 4)
        require(len(parts) == 5, "位置超出范围")
        _, owner, rev, offset, name = parts
        require(rev.isdigit() and offset.isdigit(), "位置超出范围")
        obj = record(c, s, owner)
        require(obj["data"].get("ai_scope") == "full" or s.get("permissions", {}).get(owner) == "full",
                "此资料未授权发送全文", 403)
        require(Path(name).suffix.lower() in documents.TEXT, "此文件不是文本")
        file = documents.read_file(c, owner, name, int(rev))
        text = file["body"]
        pos = int(offset)
        require(0 <= pos <= len(text), "位置超出范围")
        end = min(len(text), pos + 4000)
        return {"name": name, "revision": int(rev), "text": text[pos:end],
                "next": f"document:{owner}:{rev}:{end}:{name}" if end < len(text) else None}
    return None
