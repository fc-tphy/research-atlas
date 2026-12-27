"""Reading state belongs to immutable attachments and a purpose, separate from directories."""

from collections import OrderedDict
from threading import Lock
from time import monotonic

from . import catalog
from .store import decoded, dump, now, require, setting, set_setting, uid

COLORS = ("sage", "blue", "amber", "rose", "violet", "cyan", "coral", "orange", "grey")


# A tool can inspect, split and scroll originals without changing the reader the
# user will return to. Only view state is private. Resolve assets and records
# against the caller's transaction, including any files just imported in it.
_task_views = OrderedDict()
_view_lock = Lock()
_view_tables = {
    "reader_groups": ("id TEXT PRIMARY KEY,title TEXT,color TEXT,collapsed INTEGER DEFAULT 0,saved TEXT", ""),
    "reader_tabs": (
        "id TEXT PRIMARY KEY,work TEXT,version TEXT,asset TEXT,intent TEXT DEFAULT '',group_id TEXT,"
        "position TEXT DEFAULT '{}',ordinal INTEGER,pinned INTEGER DEFAULT 0,closed REAL",
        "WHERE closed IS NULL OR id IN (SELECT id FROM main.reader_tabs WHERE closed IS NOT NULL ORDER BY closed DESC LIMIT 20)",
    ),
    "settings": ("key TEXT PRIMARY KEY,value TEXT", "WHERE key='reader_layout' OR key GLOB 'reader.group.view.*'"),
}


def task_reader(c, run, request=None):
    """One bounded, ephemeral snapshot per library/run, shared by UI and record tools."""
    require(isinstance(run, str) and 0 < len(run) <= 128, "Missing reader task")
    key = (c.execute("PRAGMA database_list").fetchone()[2], run)
    with _view_lock:
        stamp = monotonic()
        while _task_views and next(iter(_task_views.values()))[0] < stamp - 900:
            _task_views.popitem(last=False)
        cached = _task_views.get(key)
        # SQLite resolves unqualified names to TEMP first. Roll back even on
        # success so no view writes or temporary tables escape to the caller.
        c.execute("SAVEPOINT task_reader")
        try:
            for name, (schema, where) in _view_tables.items():
                c.execute(f"CREATE TEMP TABLE {name} ({schema})")
                if not cached:
                    c.execute(f"INSERT INTO temp.{name} SELECT * FROM main.{name} {where}")
                elif rows := cached[1][name]:
                    args = ",".join("?" * len(rows[0]))
                    c.executemany(f"INSERT INTO temp.{name} VALUES ({args})", rows)
            result = (state(c) if not request or request.get("op") in (None, "state", "context")
                      else command(c, request))
            snapshot = {name: [tuple(r) for r in c.execute(f"SELECT * FROM temp.{name}")]
                        for name in _view_tables}
        finally:
            c.execute("ROLLBACK TO task_reader")
            c.execute("RELEASE task_reader")
        _task_views[key] = (stamp, snapshot)
        _task_views.move_to_end(key)
        while len(_task_views) > 12:
            _task_views.popitem(last=False)
        return result


_TABS = """SELECT t.*,w.title,a.filename,a.sha,a.size,a.state,v.label FROM reader_tabs t
           JOIN objects w ON w.id=t.work JOIN assets a ON a.id=t.asset JOIN versions v ON v.id=t.version"""


def _decode_tab(row):
    r = decoded(row, "position")
    require(r, "阅读标签不存在", 404)
    r["pane_positions"] = r["position"].pop("_panes", {})
    return r


def tab(c, tid):
    return _decode_tab(c.execute(_TABS + " WHERE t.id=?", (tid,)).fetchone())


def normalize_layout(layout, opened):
    # Earlier releases persisted two positional slots. Stable IDs keep a surviving
    # pane and its reading positions together when a neighbour is removed.
    if "panes" not in layout:
        layout["panes"] = []
        for side in ("left", "right"):
            if layout.get(side) in opened:
                key = "pane-" + side
                layout["panes"].append(key)
                layout[key] = layout[side]
                if layout.get("active") == side:
                    layout["activePane"] = key
    old_order = layout["panes"]
    panes = [key for key in old_order if layout.get(key) in opened]
    for key in set(old_order) - set(panes):
        layout.pop(key, None)
    if not panes and opened:
        panes = ["pane-left"]
        layout[panes[0]] = opened[0]
    active = layout.get("activePane")
    if active not in panes:
        index = old_order.index(active) if active in old_order else 0
        active = panes[min(index, len(panes) - 1)] if panes else None
    layout.update(panes=panes, activePane=active)
    # Keep the two traditional slots readable by older CLI clients.
    layout["left"] = layout[panes[0]] if panes else None
    layout["right"] = layout[panes[1]] if len(panes) > 1 else None
    layout["active"] = active or "left"
    if active in panes[:2]:
        layout["active"] = ("left", "right")[panes.index(active)]
    if len(panes) != 2 or layout["left"] == layout["right"]:
        layout["compare"] = False
    if not opened:
        layout["screen"] = "catalog"
    return layout


def state(c):
    tabs = [
        _decode_tab(t)
        for t in c.execute(
            _TABS + " WHERE t.closed IS NULL AND w.deleted=0 ORDER BY t.ordinal,t.rowid"
        )
    ]
    groups = [
        decoded(g, "saved")
        for g in c.execute("SELECT * FROM reader_groups ORDER BY rowid")
    ]
    layout = normalize_layout(setting(c, "reader_layout", {}), [t["id"] for t in tabs])
    closed = set(layout.get("closedGroups", []))
    for group in groups:
        group["closed"] = group["id"] in closed
    return {
        "tabs": tabs,
        "groups": groups,
        "layout": layout,
        "recent": [
            dict(r)
            for r in c.execute(
                "SELECT t.id,w.title,t.closed FROM reader_tabs t JOIN objects w ON w.id=t.work WHERE t.closed IS NOT NULL AND w.deleted=0 ORDER BY t.closed DESC LIMIT 20"
            )
        ],
    }


def reopen_tab(c, tid):
    # Opening one document separately must not resurrect the rest of a saved group.
    closed = setting(c, "reader_layout", {}).get("closedGroups", [])
    if closed:
        c.execute(
            "UPDATE reader_tabs SET group_id=NULL WHERE id=? AND closed IS NOT NULL "
            "AND group_id IN (SELECT value FROM json_each(?))", (tid, dump(closed))
        )
    c.execute("UPDATE reader_tabs SET closed=NULL WHERE id=?", (tid,))


def open_file(c, work, asset=None, version=None, node=None, intent="", another=False, preferred=None):
    resolved = catalog.resolver(c, work, asset, version, node)
    if resolved["status"] != "ready":
        return None, resolved
    a = resolved["asset"]
    t = c.execute(
        "SELECT id FROM reader_tabs WHERE asset=? AND intent=? "
        "ORDER BY id=? DESC, closed IS NULL DESC, closed DESC, ordinal, rowid LIMIT 1",
        (a["id"], intent, preferred),
    ).fetchone()
    if t and not another:
        reopen_tab(c, t[0])
        return t[0], resolved
    tid = uid("tab")
    c.execute(
        "INSERT INTO reader_tabs(id,work,version,asset,intent,ordinal) SELECT ?,?,?,?,?,COALESCE(max(ordinal),0)+1 FROM reader_tabs",
        (tid, work, a["version"], a["id"], intent),
    )
    return tid, resolved


def add_group_works(c, group, works, *, node=None, intent="", assets=None):
    require(isinstance(works, list) and all(isinstance(w, str) for w in works), "文献条目无效")
    unresolved = []
    for work in dict.fromkeys(works):
        tid, resolution = open_file(c, work, asset=(assets or {}).get(work), node=node, intent=intent)
        if tid:
            c.execute("UPDATE reader_tabs SET group_id=? WHERE id=?", (group, tid))
        else:
            unresolved.append({"work": work, "resolution": resolution})
    return unresolved


def group_works(c, title, works):
    group = make_group(c, title)
    unresolved = add_group_works(c, group, list(works))
    save_group(c, group)
    return {
        "group": group,
        "skipped": [{"work": row["work"], "status": row["resolution"]["status"]} for row in unresolved],
    }


def make_group(c, title, color=None):
    require(isinstance(title, str), "组名或颜色无效")
    title = title.strip()
    if color is None:
        counts = dict(c.execute("SELECT color, COUNT(*) FROM reader_groups GROUP BY color"))
        color = min(COLORS, key=lambda option: counts.get(option, 0))
    require(len(title) <= 120 and color in COLORS, "组名或颜色无效")
    g = uid("group")
    c.execute(
        "INSERT INTO reader_groups(id,title,color) VALUES(?,?,?)", (g, title, color)
    )
    return g


def save_group(c, g):
    rows = [
        dict(r)
        for r in c.execute(
            "SELECT id,ordinal FROM reader_tabs WHERE group_id=? AND closed IS NULL ORDER BY ordinal",
            (g,),
        )
    ]
    c.execute("UPDATE reader_groups SET saved=? WHERE id=?", (dump(rows), g))


def position(c, tid, props, pane=None):
    t = tab(c, tid)
    require(isinstance(props, dict) and len(dump(props)) < 14000, "阅读位置过大")
    keys = {
        "page",
        "page_fraction",
        "section",
        "scroll",
        "zoom",
        "rotation",
        "font",
        "cfi",
        "fragment",
        "line",
        "selection",
        "mode",
        "fit",
        "x",
        "y",
        "tools",
        "history",
        "leading",
        "measure",
        "theme",
    }
    require(set(props) <= keys, "未知阅读位置字段")
    for name in ("page", "section", "line"):
        if name in props:
            require(type(props[name]) is int and props[name] >= 0, "阅读位置无效")
    for name in ("scroll", "x", "y", "zoom", "font"):
        if name in props:
            require(
                isinstance(props[name], (int, float)) and 0 <= props[name] <= 10**8,
                "缩放或滚动位置无效",
            )
    if "rotation" in props:
        require(props["rotation"] in (0, 90, 180, 270), "旋转角度无效")
    if "fit" in props:
        require(props["fit"] in ("width", "page", "custom"), "缩放模式无效")
    if "page_fraction" in props:
        fraction = props["page_fraction"]
        require(type(fraction) in (int, float) and 0 <= fraction <= 1, "阅读位置无效")
    locations = t["pane_positions"]
    updated = {**locations.get(pane, t["position"]), **props}
    if pane:
        locations[pane] = updated
    packed = {**updated, "_panes": locations} if locations else updated
    c.execute("UPDATE reader_tabs SET position=? WHERE id=?", (dump(packed), tid))
    return {"id": tid, "position": updated}


def resolve_pane(layout, requested):
    panes = layout["panes"]
    if requested is None:
        return layout["activePane"]
    if requested == "left":
        return panes[0] if panes else None
    if requested == "right":
        return panes[1] if len(panes) > 1 else None
    require(requested in panes, "窗格无效")
    return requested


def show_tab(c, layout, tid, pane, initial=None):
    if pane is None:
        pane = uid("pane") if layout["panes"] else "pane-left"
        layout["panes"].append(pane)
    t = tab(c, tid)
    for other in layout["panes"]:
        if other != pane and layout.get(other) == tid and other not in t["pane_positions"]:
            position(c, tid, t["position"], other)
    if initial is not None or pane not in t["pane_positions"]:
        position(c, tid, initial if initial is not None else t["position"], pane)
    layout[pane] = tid
    layout.update(activePane=pane, screen="reader")
    reopen_tab(c, tid)
    if t["group_id"]:
        c.execute("UPDATE reader_groups SET collapsed=0 WHERE id=?", (t["group_id"],))


def arrange_tabs(c, session, p):
    # Header IDs preserve the locations of empty/collapsed groups. Keep tab
    # ordinals in sync for older clients and for choosing the next tab on close.
    groups = {g["id"] for g in session["groups"] if not g["closed"]}
    opened = {t["id"] for t in session["tabs"]}
    rail, moving, group = p.get("rail"), p.get("tabs"), p.get("group")
    require(isinstance(rail, list) and isinstance(moving, list)
            and all(isinstance(i, str) for i in rail + moving)
            and (group is None or isinstance(group, str) and group in groups)
            and len(rail) == len(set(rail)) and set(rail) == opened | groups
            and set(moving) <= opened, "标签已变化，请重试", 409)
    c.executemany("UPDATE reader_tabs SET group_id=? WHERE id=?", [(group, i) for i in moving])
    c.executemany("UPDATE reader_tabs SET ordinal=? WHERE id=?",
                  enumerate(i for i in rail if i in opened))
    session["layout"]["rail"] = rail


def pane_order(layout):
    return [[key, layout[key]] for key in layout["panes"]]


def capture_group_view(session, group):
    layout = session["layout"]
    members = {t["id"]: t for t in session["tabs"] if t["group_id"] == group}
    panes = pane_order(layout)
    if len(panes) < 2 or not any(t in members for _, t in panes):
        return None
    return {
        "panes": panes, "active": layout["activePane"], "compare": layout.get("compare", False),
        "positions": {k: members[t]["pane_positions"].get(k, members[t]["position"])
                      for k, t in panes if t in members},
    }


def restore_group_view(c, key, layout, restored):
    view = setting(c, key)
    c.execute("DELETE FROM settings WHERE key=?", (key,))
    if not view or pane_order(layout) != view["remaining"]:
        return False
    available = set(restored) | {t for _, t in view["remaining"]}
    if any(t not in available for _, t in view["panes"]):
        return False
    layout.update(panes=[k for k, _ in view["panes"]], activePane=view["active"],
                  screen="reader", compare=view["compare"])
    for k, tid in view["panes"]:
        layout[k] = tid
        if tid in restored and k in view["positions"]:
            position(c, tid, view["positions"][k], k)
    return True


def command(c, p):
    op = p["op"]
    tid = p.get("tab")
    if op == "position":
        layout = setting(c, "reader_layout", {})
        if "panes" not in layout:
            layout = state(c)["layout"]
        pane = p.get("pane")
        if pane and pane not in layout["panes"]:
            # A debounced scroll from a pane removed in the meantime.
            return {"id": tid, "position": tab(c, tid)["position"]}
        if not pane:
            visible = [key for key in layout["panes"] if layout.get(key) == tid]
            pane = layout["activePane"] if layout["activePane"] in visible else next(iter(visible), None)
        return position(c, tid, p["position"], pane)

    session = state(c)
    layout = session["layout"]
    before = list(layout["panes"])
    if op == "close_pane" and p.get("pane") not in (None, "left", "right") and p["pane"] not in before:
        # A second click or another window can already have removed this pane.
        return session
    pane = resolve_pane(layout, p.get("pane"))
    unresolved = []
    group_view = None
    if op == "open":
        tid, result = open_file(
            c, p["work"], p.get("asset"), p.get("version"), p.get("node"),
            p.get("intent", ""), bool(p.get("another")), layout.get(pane),
        )
        if not tid:
            return {**session, "resolution": result}
        show_tab(c, layout, tid, None if p.get("new_pane") else pane, p.get("position"))
    elif op == "arrange_tabs":
        arrange_tabs(c, session, p)
    elif op == "activate_pane":
        require(pane is not None, "窗格无效")
        layout.update(activePane=pane, screen="reader")
    elif op == "close_pane":
        require(pane is not None and len(before) > 1, "窗格无效")
        layout[pane] = None
    elif op in (
        "focus",
        "restore",
        "split",
        "close",
        "close_others",
        "pin",
        "move",
        "group_tab",
    ):
        t = tab(c, tid)
        if op in ("focus", "restore", "split"):
            show_tab(c, layout, tid, None if op == "split" else pane, p.get("position"))
        if op == "close":
            copies = [key for key in before if layout[key] == tid]
            if len(copies) > 1:
                layout[pane if pane in copies else copies[-1]] = None
            else:
                order = [item["id"] for item in session["tabs"]]
                if len(before) == 1 and copies and tid in order:
                    index = order.index(tid)
                    neighbors = order[:index][::-1] + order[index + 1:]
                    layout[before[0]] = neighbors[0] if neighbors else None
                c.execute("UPDATE reader_tabs SET closed=? WHERE id=?", (now(), tid))
        if op == "close_others":
            c.execute(
                "UPDATE reader_tabs SET closed=? WHERE id<>? AND closed IS NULL AND pinned=0",
                (now(), tid),
            )
        if op == "pin":
            c.execute(
                "UPDATE reader_tabs SET pinned=? WHERE id=?",
                (int(not t["pinned"]), tid),
            )
        if op == "move":
            layout.pop("rail", None)
            order = [
                r[0]
                for r in c.execute(
                    "SELECT id FROM reader_tabs WHERE closed IS NULL ORDER BY ordinal,rowid"
                )
            ]
            require(tid in order, "标签已关闭")
            order.remove(tid)
            target = p.get("target")
            if target is not None:
                require(target in order, "目标标签已关闭")
                group = tab(c, target)["group_id"]
                c.execute("UPDATE reader_tabs SET group_id=? WHERE id=?", (group, tid))
                index = order.index(target) + int(bool(p.get("after")))
            else:
                index = max(0, int(p["index"]))
            order.insert(index, tid)
            c.executemany(
                "UPDATE reader_tabs SET ordinal=? WHERE id=?", enumerate(order)
            )
        if op == "group_tab":
            g = p.get("group")
            require(
                not g
                or g not in layout.get("closedGroups", []) and c.execute(
                    "SELECT id FROM reader_groups WHERE id=?", (g,)
                ).fetchone(),
                "阅读组不存在",
            )
            c.execute("UPDATE reader_tabs SET group_id=? WHERE id=?", (g, tid))
    elif op == "layout":
        safe = {
            "leftWidth",
            "rightWidth",
            "dir",
            "assistant",
            "focus",
            "screen",
            "active",
            "right",
            "compare",
            "tools",
            "toolsWidth",
            "view",
            "node",
            "density",
            "columns",
            "perView",
            "recursive",
        }
        changes = p["layout"]
        require(set(changes) <= safe and len(dump(changes)) <= 64000, "无效面板设置")
        if "right" in changes:
            require(changes["right"] is None, "请用标签命令打开窗格")
            if len(before) > 1:
                layout[before[1]] = None
        if "active" in changes:
            layout["activePane"] = resolve_pane(layout, changes["active"])
        layout.update(changes)
    elif op == "new_group":
        g = make_group(c, p["title"], p.get("color"))
        for t in p.get("tabs", []):
            require(tab(c, t)["closed"] is None, "标签已关闭")
            c.execute("UPDATE reader_tabs SET group_id=? WHERE id=?", (g, t))
        save_group(c, g)
    elif op.startswith("group_"):
        g = p["group"]
        row = decoded(
            c.execute("SELECT * FROM reader_groups WHERE id=?", (g,)).fetchone(),
            "saved",
        )
        require(row, "阅读组不存在", 404)
        closed = layout.get("closedGroups", [])
        view_key = "reader.group.view." + g
        require(g not in closed or op in ("group_restore", "group_delete", "group_forget", "group_edit"),
                "标签组已关闭")
        if op == "group_add_works":
            unresolved = add_group_works(
                c, g, p["works"], node=p.get("node"), intent=p.get("intent", ""), assets=p.get("assets")
            )
        elif op == "group_save":
            save_group(c, g)
        elif op in ("group_close", "group_forget", "group_delete"):
            if op != "group_delete" and g not in closed:
                if op == "group_close":
                    group_view = capture_group_view(session, g)
                save_group(c, g)
                c.execute("UPDATE reader_tabs SET closed=? WHERE group_id=? AND closed IS NULL",
                          (now(), g))
                closed.append(g)
                layout["closedGroups"] = closed
            if op != "group_close":
                c.execute("DELETE FROM settings WHERE key=?", (view_key,))
                c.execute("UPDATE reader_tabs SET group_id=NULL WHERE group_id=?", (g,))
                c.execute("DELETE FROM reader_groups WHERE id=?", (g,))
                if g in closed:
                    closed.remove(g)
        elif op == "group_restore":
            restored = []
            for it in row["saved"] or []:
                # A separately reopened tab may already belong to a different group.
                cursor = c.execute(
                    "UPDATE reader_tabs SET closed=NULL,ordinal=?,group_id=? WHERE id=? "
                    "AND (group_id=? OR group_id IS NULL) "
                    "AND work IN (SELECT id FROM objects WHERE deleted=0)",
                    (it["ordinal"], g, it["id"], g),
                )
                if cursor.rowcount:
                    restored.append(it["id"])
            if g in closed:
                closed.remove(g)
            c.execute("UPDATE reader_groups SET collapsed=0 WHERE id=?", (g,))
            if not restore_group_view(c, view_key, layout, restored) and restored:
                show_tab(c, layout, restored[0], pane)
        elif op == "group_collapse":
            c.execute(
                "UPDATE reader_groups SET collapsed=? WHERE id=?",
                (int(not row["collapsed"]), g),
            )
        elif op == "group_edit":
            title = p.get("title", row["title"])
            require(isinstance(title, str), "组名或颜色无效")
            title = title.strip()
            color = p.get("color", row["color"])
            require(len(title) <= 120 and color in COLORS, "组名或颜色无效")
            c.execute(
                "UPDATE reader_groups SET title=?,color=? WHERE id=?", (title, color, g)
            )
        else:
            require(False, "未知阅读组命令")
    else:
        require(False, "未知阅读命令")
    opened = [
        r[0]
        for r in c.execute(
            "SELECT id FROM reader_tabs WHERE closed IS NULL ORDER BY ordinal"
        )
    ]
    normalize_layout(layout, opened)
    if group_view:
        group_view["remaining"] = pane_order(layout)
        set_setting(c, view_key, group_view)
    for removed in set(before) - set(layout["panes"]):
        path = '$._panes."' + removed + '"'
        c.execute("UPDATE reader_tabs SET position=json_remove(position, ?) "
                  "WHERE json_type(position, ?) IS NOT NULL", (path, path))
    set_setting(c, "reader_layout", layout)
    # Focusing an already open tab only changes its positions, its group's
    # collapsed flag and the layout. Opening a closed tab still needs a fresh
    # recent list. A pane removal can also modify unrelated tab positions.
    if op == "focus" and not (set(before) - set(layout["panes"])):
        for i, existing in enumerate(session["tabs"]):
            if existing["id"] != tid:
                continue
            current = tab(c, tid)
            session["tabs"][i] = current
            for group in session["groups"]:
                if group["id"] == current["group_id"]:
                    group["collapsed"] = 0
            normalize_layout(layout, [row["id"] for row in session["tabs"]])
            return session
    result = state(c)
    if op == "new_group":
        result["created_group"] = g
    if unresolved:
        result["unresolved"] = unresolved
    return result
