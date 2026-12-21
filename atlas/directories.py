"""Reversible virtual directories. Every membership has independent provenance."""

import json
from . import catalog
from .store import audit, decoded, dump, get, now, require, uid


def freeze(c, snapshot, run=None):
    scope = snapshot["catalog"]["scope"]
    view = scope.get("view", "framework")
    nid = scope.get("node")
    nodes = catalog.tree(c, view)
    targets = {r["id"]: r["rev"] for r in snapshot["catalog"]["items"]}
    d = {
        "targets": targets,
        "view": view,
        "node": nid,
        "scope": scope,
        "run": run,
        "library": snapshot["library_id"],
        "revision": snapshot["catalog_revision"],
        "nodes": {n["id"]: n["rev"] for n in nodes},
        "view_rev": (c.execute("SELECT rev FROM library_views WHERE id=?", (view,)).fetchone() or (None,))[0],
        "subtree": catalog.descendants(c, nid) if nid else [n["id"] for n in nodes],
    }
    d["versions"] = {
        w: [
            r[0]
            for r in c.execute(
                "SELECT id FROM versions WHERE work=? ORDER BY rowid", (w,)
            )
        ]
        for w in targets
    }
    d["assets"] = {
        w: [a["id"] for a in item["assets"]]
        for item in snapshot["catalog"]["items"]
        for w in [item["id"]]
    }
    bid = uid("batch")
    c.execute(
        "INSERT INTO catalog_batches VALUES(?,?,'active',1,?)", (bid, dump(d), now())
    )
    return bid


def batch(c, bid):
    b = decoded(
        c.execute("SELECT * FROM catalog_batches WHERE id=?", (bid,)).fetchone(), "data"
    )
    require(b, "整理批次不存在", 404)
    return b


def active(c, bid):
    b = batch(c, bid)
    require(b["state"] == "active", "批次已撤销或取消，旧执行已失效", 409)
    return b["data"]


def read(c, address):
    typ = address[0]
    if typ == "assertion":
        r = c.execute(
            "SELECT data FROM library_assertions WHERE work=? AND version=? AND origin=? AND code=? AND source=?",
            address[1:],
        ).fetchone()
        return json.loads(r[0]) if r else {}
    if typ == "membership":
        r = c.execute(
            "SELECT data FROM library_members WHERE node=? AND work=? AND source=?",
            address[1:],
        ).fetchone()
        return json.loads(r[0]) if r else {}
    if typ == "node":
        r = c.execute(
            "SELECT parent,data FROM library_nodes WHERE id=?", (address[1],)
        ).fetchone()
        return {"parent": r[0], **json.loads(r[1])} if r else {}
    if typ == "view":
        r = c.execute(
            "SELECT id,title,kind,context FROM library_views WHERE id=?", (address[1],)
        ).fetchone()
        return dict(r) if r else {}
    if typ == "scheme_tree":
        view = read(c, ["view", address[1]])
        if not view:
            return {}
        nodes = [dict(r) for r in c.execute("SELECT * FROM library_nodes WHERE view=? ORDER BY rowid", (address[1],))]
        members = [dict(r) for r in c.execute("""SELECT m.* FROM library_members m JOIN library_nodes n ON n.id=m.node
                                               WHERE n.view=? ORDER BY m.rowid""", (address[1],))]
        revision = c.execute("SELECT rev FROM library_views WHERE id=?", (address[1],)).fetchone()[0]
        return {"view": view, "rev": revision, "nodes": nodes, "members": members}
    if typ == "rating":
        r = c.execute(
            "SELECT data FROM literature_cards WHERE work=? AND version=? AND scope=? AND actor=?",
            address[1:],
        ).fetchone()
        return json.loads(r[0]) if r else {}
    raise ValueError("未知变更类型")


def write(c, address, data, view=None):
    kind = address[0]
    if kind == "assertion":
        if data:
            c.execute(
                "INSERT OR REPLACE INTO library_assertions VALUES(?,?,?,?,?,?)",
                (*address[1:], dump(data)),
            )
        else:
            c.execute(
                "DELETE FROM library_assertions WHERE work=? AND version=? AND origin=? AND code=? AND source=?",
                address[1:],
            )
    elif kind == "membership":
        if data:
            c.execute(
                "INSERT OR REPLACE INTO library_members VALUES(?,?,?,?)",
                (*address[1:], dump(data)),
            )
        else:
            c.execute(
                "DELETE FROM library_members WHERE node=? AND work=? AND source=?",
                address[1:],
            )
        c.execute("UPDATE library_nodes SET rev=rev+1 WHERE id=?", (address[1],))
    elif kind == "node":
        if not data:
            c.execute(
                "UPDATE library_nodes SET data=json_set(data,'$.deleted',1),rev=rev+1 WHERE id=?",
                (address[1],),
            )
        else:
            data = data.copy()
            parent = data.pop("parent", None)
            c.execute(
                "INSERT INTO library_nodes(id,view,parent,data) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET parent=excluded.parent,data=excluded.data,rev=library_nodes.rev+1",
                (address[1], view, parent, dump(data)),
            )
    elif kind == "view":
        if data:
            c.execute(
                """INSERT INTO library_views(id,title,kind,context) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE
                   SET title=excluded.title,kind=excluded.kind,context=excluded.context,rev=library_views.rev+1""",
                (address[1], data["title"], data["kind"], data.get("context", "")),
            )
        else:
            c.execute("DELETE FROM library_views WHERE id=?", (address[1],))
    elif kind == "scheme_tree":
        vid = address[1]
        if data:
            write(c, ["view", vid], data["view"])
            c.execute("UPDATE library_views SET rev=? WHERE id=?", (data["rev"] + 1, vid))
            # A reparented folder can precede its parent in creation order.
            c.executemany("INSERT INTO library_nodes(id,view,data,rev) VALUES(:id,:view,:data,:rev)", data["nodes"])
            c.executemany("UPDATE library_nodes SET parent=:parent WHERE id=:id", data["nodes"])
            c.executemany("INSERT INTO library_members VALUES(:node,:work,:source,:data)", data["members"])
        else:
            c.execute("DELETE FROM library_members WHERE node IN (SELECT id FROM library_nodes WHERE view=?)", (vid,))
            c.execute("DELETE FROM library_nodes WHERE view=?", (vid,))
            c.execute("DELETE FROM library_views WHERE id=?", (vid,))
    elif kind == "rating":
        if data:
            c.execute(
                "INSERT OR REPLACE INTO literature_cards VALUES(?,?,?,?,?)",
                (*address[1:], dump(data)),
            )
        else:
            c.execute(
                "DELETE FROM literature_cards WHERE work=? AND version=? AND scope=? AND actor=?",
                address[1:],
            )
    catalog.bump(c)


def apply(c, bid, ops, actor="user", run=None):
    frozen = active(c, bid)
    require(isinstance(ops, list) and 0 < len(ops) <= 1000, "目录操作条数无效")
    edits = []
    skipped = []
    created = {}
    view = frozen["view"]
    checked = set()

    def check_node(nid, structural=False):
        n = catalog.node(c, nid)
        require(
            n["view"] == view and nid in frozen["nodes"],
            "目录超出授权视图或创建于提交之后",
            403,
        )
        if structural:
            require(nid in frozen["subtree"], "结构修改超出当前子树", 403)
        if nid not in checked:
            require(
                n["rev"] == frozen["nodes"][nid],
                "目录已被其他操作修改，请重新选择",
                409,
            )
            checked.add(nid)
        return n

    def patch(addr, new):
        old = read(c, addr)
        if new == old:
            return
        write(c, addr, new, view)
        edits.append({"address": addr, "before": old, "after": new})

    def place_folder(n, op):
        nid = n["id"]
        for key in ("parent", "before", "after"):
            require(op.get(key) is None or isinstance(op[key], str), "目录位置无效")
        parent = created.get(op.get("parent"), op.get("parent")) or None
        if parent:
            check_node(parent, True)
        else:
            require(not frozen["node"], "不能移动到当前子树之外", 403)
        require(parent not in catalog.descendants(c, nid), "目录不能形成循环")
        before, after = op.get("before"), op.get("after")
        require(not (before and after), "目录位置无效")
        relative = created.get(before or after, before or after)
        if relative:
            anchor = check_node(relative, True)
            require(relative != nid and anchor["parent"] == parent, "相邻目录的位置已改变", 409)
        target = relative or parent
        if target and op.get("target_rev") is not None:
            require(catalog.node(c, target)["rev"] == op["target_rev"], "目录已被其他操作修改，请重新选择", 409)

        siblings = [s["id"] for s in catalog.tree(c, view) if s["parent"] == parent]
        order = [s for s in siblings if s != nid]
        index = order.index(relative) + int(bool(after)) if relative else len(order)
        order.insert(index, nid)
        if order == siblings:
            return
        updates = []
        for index, sibling in enumerate(order):
            addr = ["node", sibling]
            previous = read(c, addr)
            if previous["parent"] != parent or previous.get("folder_order") != index:
                check_node(sibling, True)
                updates.append((addr, {**previous, "parent": parent, "folder_order": index}))
        for addr, value in updates:
            patch(addr, value)

    for op in ops:
        action = op.get("op")
        nid = created.get(op.get("node"), op.get("node"))
        wid = op.get("work")
        if action == "create_view":
            require(not frozen["node"], "请从视图根目录新建视图", 403)
            vid = uid("view")
            title = str(op.get("title", "")).strip()
            require(0 < len(title) <= 200, "请输入视图名称")
            context = op.get("context", "")
            get(c, context) if context else None
            patch(
                ["view", vid],
                {"id": vid, "title": title, "kind": "custom", "context": context},
            )
            created[op.get("ref", vid)] = vid
            continue
        if action in ("rename_view", "delete_view"):
            require(not frozen["node"] and view and op.get("view", view) == view, "请从当前分类标准操作", 403)
            scheme = c.execute("SELECT rev FROM library_views WHERE id=?", (view,)).fetchone()
            require(scheme and scheme[0] == frozen.get("view_rev") and op.get("rev", scheme[0]) == scheme[0],
                    "分类标准已变更，请刷新后重试", 409)
            if action == "rename_view":
                title = op.get("title")
                require(isinstance(title, str) and 0 < len(title.strip()) <= 200, "请输入视图名称")
                patch(["view", view], {**read(c, ["view", view]), "title": title.strip()})
            else:
                require({n["id"]: n["rev"] for n in catalog.tree(c, view)} == frozen["nodes"],
                        "目录已被其他操作修改，请重新选择", 409)
                patch(["scheme_tree", view], {})
            continue
        if action == "create":
            parent = created.get(op.get("parent"), op.get("parent")) or None
            if parent:
                check_node(parent, True)
            else:
                require(not frozen["node"], "不能在当前子树外创建目录", 403)
            title = str(op.get("title", "")).strip()
            require(0 < len(title) <= 200, "目录名称无效")
            kind = op.get("kind", "manual")
            require(kind in ("manual", "query", "hybrid"), "目录类型无效")
            expr = op.get("query", {})
            catalog.validate_filter(expr)
            new = uid("node")
            patch(
                ["node", new],
                {
                    "parent": parent,
                    "title": title,
                    "kind": kind,
                    "query": expr,
                    "description": str(op.get("description", "")),
                },
            )
            created[op.get("ref", new)] = new
            frozen["nodes"][new] = 1
            frozen["subtree"].append(new)
            checked.add(new)
            continue
        n = check_node(nid, action in ("rename", "reparent", "delete", "lock", "rule"))
        if action in ("rename", "reparent", "delete", "lock", "rule"):
            require(op.get("rev", n["rev"]) == n["rev"], "目录已被其他操作修改，请重新选择", 409)
            a = ["node", nid]
            d = read(c, a)
            field = {
                "rename": "title",
                "reparent": "parent",
                "delete": "deleted",
                "lock": "locks",
                "rule": "query",
            }[action]
            if actor != "user" and field in d.get("locks", []):
                skipped.append(nid)
                continue
            require(
                n["data"]["kind"] != "derived" or action != "rule",
                "此目录的内容由稿件引用决定",
                409,
            )
            if action == "reparent":
                place_folder(n, op)
                continue
            elif action == "delete":
                subtree = catalog.descendants(c, nid)
                if "subtree" in op:
                    expected = op["subtree"]
                    require(isinstance(expected, list) and all(isinstance(x, str) for x in expected)
                            and set(expected) == set(subtree), "目录已被其他操作修改，请重新选择", 409)
                for child in subtree:
                    check_node(child, True)
                for child in subtree:
                    addr = ["node", child]
                    patch(addr, {**read(c, addr), "deleted": True})
                continue
            elif action == "lock":
                value = sorted(set(d.get("locks", [])) | {op.get("field", "title")})
            elif action == "rule":
                value = op.get("query", {})
                catalog.validate_filter(value)
            else:
                value = str(op.get("title", "")).strip()
                require(value, "请输入名称")
            patch(a, {**d, field: value})
            continue
        require(wid in frozen["targets"], "作品超出冻结范围", 403)
        w = get(c, wid, "work")
        require(w["rev"] == frozen["targets"][wid], "文献已变更，请刷新后重试", 409)
        require(
            action in ("add", "remove", "move", "reorder", "pin", "unpin", "rate"),
            "未知目录操作",
        )
        if action == "rate":
            from . import appraisal

            versions = frozen["versions"][wid]
            version = op.get("version") or (versions[-1] if versions else None)
            require(version in versions, "评分版本超出冻结范围", 403)
            require(
                c.execute(
                    "SELECT 1 FROM versions WHERE id=? AND work=?", (version, wid)
                ).fetchone(),
                "评分版本不匹配",
            )
            scope = frozen["scope"].get("intent", "")
            get(c, scope) if scope else None
            layer = "human" if actor == "user" else "model"
            addr = ["rating", wid, version, scope, layer]
            old = read(c, addr)
            rating = appraisal.validate_rating(op)
            patch(
                addr,
                {**old, **rating, "target": scope, "version": version, "actor": layer},
            )
            continue
        manual = read(c, ["membership", nid, wid, "manual"])
        if actor != "user" and (
            manual.get("locked") or manual.get("mode") == "exclude"
        ):
            skipped.append(wid)
            continue
        source = (
            "manual"
            if actor == "user"
            else op.get("_source", "assistant")
            if actor == "pipeline"
            else "assistant"
        )
        addr = ["membership", nid, wid, source]
        prev = read(c, addr)
        entry_defaults = {}
        if n["data"]["kind"] == "derived":
            require(
                action in ("remove", "reorder", "unpin"), "实际引用成员由稿件决定", 409
            )
            if action == "reorder":
                require(wid in catalog.source_facts(c, n), "只能调整已存在的引用入口")
        if action in ("move", "remove"):
            # Exclusion hides derived facts; the source occurrence and other provenances remain intact.
            if action == "move":
                dst = check_node(op.get("to"))
                if dst["id"] == nid:
                    continue
                require(dst["data"]["kind"] != "derived", "不能添加正文实际引用")
                if (
                    prev.get("mode") != "include"
                    and not catalog.query(
                        c, {"view": view, "node": nid, "ids": [wid], "recursive": False}
                    )["matched"]
                ):
                    skipped.append(wid)
                    continue
                target_manual = read(c, ["membership", dst["id"], wid, "manual"])
                if actor != "user" and (
                    target_manual.get("locked")
                    or target_manual.get("mode") == "exclude"
                ):
                    skipped.append(wid)
                    continue
                entry_defaults = {
                    k: prev[k]
                    for k in ("default_asset", "default_version")
                    if prev.get(k)
                }
            patch(
                addr,
                {**prev, "mode": "exclude", "reason": op.get("reason", "Removed from folder")},
            )
            if action == "remove":
                continue
            addr = ["membership", dst["id"], wid, source]
            prev = read(c, addr)
            if (
                prev.get("default_asset")
                or prev.get("default_version")
                or op.get("default_asset")
                or op.get("default_version")
            ):
                entry_defaults.clear()
        vals = {
            k: op[k]
            for k in ("position", "role", "reason", "default_version", "default_asset")
            if k in op
        }
        vals.update(entry_defaults)
        if vals.get("default_asset"):
            require(
                vals["default_asset"] in frozen["assets"][wid], "附件超出冻结范围", 403
            )
        if vals.get("default_version"):
            require(
                vals["default_version"] in frozen["versions"][wid],
                "版本超出冻结范围",
                403,
            )
        if vals.get("default_asset") or vals.get("default_version"):
            catalog.resolver(
                c, wid, vals.get("default_asset"), vals.get("default_version")
            )
        if "position" in vals:
            require(isinstance(vals["position"], (int, float)), "顺序必须为数值")
        if action in ("pin", "unpin"):
            vals["locked"] = action == "pin"
        patch(addr, {**prev, "mode": "include", **vals})
    for nodeid in checked:
        frozen["nodes"][nodeid] = c.execute(
            "SELECT rev FROM library_nodes WHERE id=?", (nodeid,)
        ).fetchone()[0]
    c.execute("UPDATE catalog_batches SET data=? WHERE id=?", (dump(frozen), bid))
    if not edits and all(op.get("op") == "reparent" for op in ops):
        return {"batch_id": bid, "applied": 0, "skipped": skipped, "created": created}
    cid = audit(c, "directory", view, [], edits, actor=actor, run=run)
    c.execute("INSERT INTO catalog_batch_changes VALUES(?,?)", (bid, cid))
    return {
        "change_id": cid,
        "batch_id": bid,
        "applied": len(edits),
        "skipped": skipped,
        "created": created,
    }


def selected_works(c, p):
    require(p.get("library_id") == catalog.info(c)["id"], "馆藏实例不匹配", 409)
    works = p.get("works")
    require(
        isinstance(works, list) and works and all(isinstance(w, str) and w for w in works),
        "请选择文献",
    )
    return list(dict.fromkeys(works))


def transfer(c, p):
    """Transfer folder entries as one reversible edit. Source files are shared."""
    works = selected_works(c, p)
    mode = p.get("mode")
    require(mode in ("copy", "move"), "无效的条目操作")
    require(isinstance(p.get("target"), str) and p["target"], "目录不存在或已移除", 404)
    target = catalog.node(c, p["target"])
    view = target["view"]
    nodes = {n["id"]: n for n in catalog.tree(c, view)}
    require(target["id"] in nodes, "目录不存在或已移除", 404)
    source = p.get("source") or {}
    require(isinstance(source, dict), "无效的条目操作")
    origin = source.get("node")
    require(
        (origin is None or isinstance(origin, str))
        and isinstance(source.get("view", ""), str)
        and isinstance(source.get("recursive", True), bool),
        "无效的条目操作",
    )
    origins = []
    if origin or mode == "move":
        source_tree = nodes
        if source.get("view") != view:
            source_tree = {n["id"]: n for n in catalog.tree(c, source.get("view"))}
        if origin:
            require(origin in source_tree, "来源目录已变更，请重新选择", 409)
            origins = [origin]
            if source.get("recursive", True):
                origins.extend(
                    n for n in catalog.descendants(c, origin)
                    if n != origin and n in source_tree
                )
        else:
            # My Library has no membership of its own. Infer an unambiguous
            # origin in the source scheme, or simply file an unassigned work.
            origins = list(source_tree)
        nodes.update((n, source_tree[n]) for n in origins)
    relevant = dict.fromkeys([target["id"], *origins])
    direct = catalog.folder_members(c, [nodes[n] for n in relevant], works)
    edits = []
    removed = []
    changed = 0
    for wid in works:
        get(c, wid, "work")
        candidates = [n for n in origins if wid in direct[n]]
        placed = wid in direct[target["id"]]
        if origin == target["id"] or (not origin and placed and target["id"] in candidates):
            continue
        if origin and not candidates:
            # A repeated successful move has no remaining source entry.
            require(mode == "move" and placed, "文献已离开来源目录，请重新选择", 409)
            continue
        src = candidates[0] if len(candidates) == 1 else None
        if origin in candidates:
            src = origin
        if mode == "move" and candidates:
            require(src, "文献位于多个目录，请从具体目录移动", 409)
            if src == target["id"]:
                continue
        before_source = read(c, ["membership", src, wid, "manual"]) if src else {}
        if not placed:
            addr = ["membership", target["id"], wid, "manual"]
            old = read(c, addr)
            new = {**old, "mode": "include"}
            if not (old.get("default_asset") or old.get("default_version")):
                defaults = {
                    key: before_source[key]
                    for key in ("default_asset", "default_version")
                    if before_source.get(key)
                }
                if defaults:
                    catalog.resolver(
                        c, wid, defaults.get("default_asset"), defaults.get("default_version")
                    )
                    new.update(defaults)
            edits.append({"address": addr, "before": old, "after": new})
        if mode == "move" and src:
            edits.append({
                "address": ["membership", src, wid, "manual"],
                "before": before_source,
                "after": {**before_source, "mode": "exclude", "reason": "Removed from folder"},
            })
            if origin and len(candidates) == 1 and target["id"] not in origins:
                removed.append(wid)
        changed += int(not placed or (mode == "move" and bool(src)))
    result = {
        "transferred": changed,
        "unchanged": len(works) - changed,
        "applied": len(edits),
        "removed": removed,
    }
    if not edits:
        return result
    for edit in edits:
        write(c, edit["address"], edit["after"])
    bid = uid("batch")
    c.execute(
        "INSERT INTO catalog_batches VALUES(?,?,'completed',1,?)",
        (bid, dump({"type": "transfer", "view": view, "mode": mode}), now()),
    )
    cid = audit(c, "directory", view, [], edits)
    c.execute("INSERT INTO catalog_batch_changes VALUES(?,?)", (bid, cid))
    return {**result, "batch_id": bid, "change_id": cid}


def undo_change(c, ch):
    restoring = {
        e["address"][1] for e in ch["after"]
        if e["address"][0] == "node" and e["before"] and not e["before"].get("deleted") and e["after"].get("deleted")
    }
    for edit in reversed(ch["after"]):
        addr = edit["address"]
        old = edit["before"]
        expected = edit["after"]
        current = read(c, addr)
        fields = {
            k
            for k in set(old) | set(expected)
            if old.get(k) != expected.get(k) or (k in old) != (k in expected)
        }
        require(
            all(
                current.get(k) == expected.get(k) and (k in current) == (k in expected)
                for k in fields
            ),
            "变更字段已被再次编辑，撤销冲突",
            409,
        )
        if addr[0] == "node" and not old:
            require(
                not c.execute(
                    "SELECT 1 FROM library_nodes WHERE parent=? AND COALESCE(json_extract(data,'$.deleted'),0)=0 UNION SELECT 1 FROM library_members WHERE node=?",
                    (addr[1], addr[1]),
                ).fetchone(),
                "新目录已有其他内容，撤销冲突",
                409,
            )
        if addr[0] == "view" and not old:
            require(not catalog.tree(c, addr[1]), "新目录已有其他内容，撤销冲突", 409)
            write(c, ["scheme_tree", addr[1]], {})
            continue
        new = current.copy()
        for k in fields:
            if k in old:
                new[k] = old[k]
            else:
                new.pop(k, None)
        if addr[0] == "node" and new.get("parent") and ("parent" in fields or addr[1] in restoring):
            parent = new["parent"]
            if parent not in restoring:
                catalog.node(c, parent)
            require(parent not in catalog.descendants(c, addr[1]), "目录不能形成循环", 409)
        write(c, addr, new, ch["scope"])
    return True


def undo_batch(c, bid):
    b = batch(c, bid)
    c.execute(
        "UPDATE catalog_batches SET state='cancelled',generation=generation+1 WHERE id=? AND (state IN ('active','paused') OR (state='completed' AND json_extract(data,'$.type')='transfer'))",
        (bid,),
    )
    from . import actions, jobs

    if b["data"].get("type") == "backfill":
        from . import appraisal

        for it in b["data"]["versions"]:
            row = appraisal.lane(c, it["work"], it["id"], b["data"]["scope_id"])
            if row and row["data"].get("batch_id") == bid:
                appraisal.save_lane(
                    c,
                    row,
                    {
                        **row["data"],
                        "status": "withdrawn",
                        "generation": row["data"]["generation"] + 1,
                    },
                )
                for jid in (row["data"].get("job_id"), row["data"].get("model_job")):
                    if jid:
                        jobs.cancel(c, jid)
    if b["data"].get("run"):
        row = c.execute(
            "SELECT id FROM jobs WHERE idem=?", ("agent:" + b["data"]["run"],)
        ).fetchone()
        if row:
            jobs.cancel(c, row[0])
    undone = []
    conflicts = []
    for r in c.execute(
        "SELECT ch.id FROM catalog_batch_changes x JOIN changes ch ON ch.id=x.change_id WHERE x.batch=? AND ch.status='applied' ORDER BY ch.rowid DESC",
        (bid,),
    ).fetchall():
        c.execute("SAVEPOINT revert_one")
        try:
            actions.undo(c, r[0])
            undone.append(r[0])
        except Exception as e:
            c.execute("ROLLBACK TO revert_one")
            conflicts.append({"change": r[0], "reason": str(e)})
        c.execute("RELEASE revert_one")
    return {
        "batch_id": bid,
        "state": "cancelled",
        "undone": undone,
        "conflicts": conflicts,
    }
