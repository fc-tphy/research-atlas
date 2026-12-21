"""User commands and reversible changes spanning the four workspaces."""

from __future__ import annotations

import json

from . import documents, library
from .store import AtlasError, audit, create, decoded, edges, get, link, require, update


def accept_candidates(c, jid, indexes, scope=None):
    from .jobs import job

    j = job(c, jid)
    require(j["kind"] == "discover" and j["status"] == "succeeded", "候选尚未准备好")
    require(not scope or j["scope"] in (None, "", scope), "候选属于其他工作区")
    require(
        all(type(i) is int and 0 <= i < len(j["result"]) for i in indexes),
        "候选序号无效",
    )
    out = []
    for i in dict.fromkeys(indexes):
        cand = j["result"][i]
        r = library.import_record(c, cand["record"], cand["provider"], cand["raw"])
        w = r["work"]["id"]
        if scope:
            link(c, scope, w, "uses_resource", scope)
        for ref in cand["record"].get("references", []):
            doi = ref.get("DOI") or (ref.get("reference", {}).get("dois") or [""])[0]
            row = c.execute(
                "SELECT work FROM identifiers WHERE scheme='doi' AND value=?",
                (str(doi).lower(),),
            ).fetchone()
            if row and row[0] != w:
                link(c, w, row[0], "references", created_by=cand["provider"])
        out.append(w)
    return {"accepted": len(out), "works": out}


def merge(c, source, target, revs, preview=False):
    a = get(c, source, "work")
    b = get(c, target, "work")
    require(source != target, "请选择不同作品")
    require([a["rev"], b["rev"]] == revs, "作品修订已变化", 409)
    ids = [
        dict(r) for r in c.execute("SELECT * FROM identifiers WHERE work=?", (source,))
    ]
    keys = [
        dict(r) for r in c.execute("SELECT * FROM citekeys WHERE work=?", (source,))
    ]
    versions = [
        dict(r) for r in c.execute("SELECT * FROM versions WHERE work=?", (source,))
    ]
    src = [
        dict(r)
        for r in c.execute(
            "SELECT provider,external_id FROM sources WHERE work=?", (source,)
        )
    ]
    rel = [
        dict(r)
        for r in c.execute(
            "SELECT * FROM edges WHERE source=? OR target=? OR scope=?",
            (source, source, source),
        )
    ]
    anchors = [
        get(c, r[0])
        for r in c.execute(
            "SELECT id FROM objects WHERE kind='anchor' AND json_extract(data,'$.work_id')=?",
            (source,),
        )
    ]
    pre = {
        "source": source,
        "target": target,
        "target_data": b["data"],
        "ids": ids,
        "keys": keys,
        "versions": versions,
        "sources": src,
        "edges": rel,
        "anchors": anchors,
    }
    if preview:
        return {
            "source": a["title"],
            "target": b["title"],
            "identifiers": ids,
            "citekeys": keys,
            "versions": versions,
            "relationships": len(rel),
        }
    from . import directory_merge, catalog

    if catalog.has_schema(c):
        pre["literature"] = directory_merge.transfer(c, source, target)
    for table in ("identifiers", "citekeys", "sources"):
        c.execute(f"UPDATE {table} SET work=? WHERE work=?", (target, source))
    for v in versions:
        label = v["label"]
        if c.execute(
            "SELECT 1 FROM versions WHERE work=? AND label=?", (target, label)
        ).fetchone():
            label += " · " + v["id"][-6:]
        c.execute(
            "UPDATE versions SET label=?,work=? WHERE id=?", (label, target, v["id"])
        )
    for e in rel:
        c.execute("DELETE FROM edges WHERE id=?", (e["id"],))
    made = []
    for e in rel:
        s, t, scope = (
            target if val == source else val
            for val in (e["source"], e["target"], e["scope"])
        )
        if (
            s == t
            or c.execute(
                "SELECT 1 FROM edges WHERE source=? AND target=? AND kind=? AND scope=?",
                (s, t, e["kind"], scope),
            ).fetchone()
        ):
            continue
        eid = link(c, s, t, e["kind"], scope, **json.loads(e["data"]))
        made.append(
            dict(c.execute("SELECT * FROM edges WHERE id=?", (eid,)).fetchone())
        )
    for anchor in anchors:
        update(
            c, anchor["id"], anchor["rev"], data={**anchor["data"], "work_id": target}
        )
    c.execute("UPDATE objects SET deleted=1,rev=rev+1 WHERE id=?", (source,))
    merged = update(
        c,
        target,
        b["rev"],
        data={**b["data"], "ids": {**a["data"]["ids"], **b["data"]["ids"]}},
    )
    return {
        "work": merged,
        "change_id": audit(
            c, "merge", target, pre, {"rev": merged["rev"], "edges": made}
        ),
    }


def undo(c, cid):
    ch = decoded(
        c.execute("SELECT * FROM changes WHERE id=?", (cid,)).fetchone(),
        "before",
        "after",
    )
    require(ch and ch["status"] == "applied", "变更无法撤销", 409)
    pre, post = ch["before"], ch["after"]
    if ch["kind"] == "directory":
        from .directories import undo_change

        undo_change(c, ch)
    elif ch["kind"] == "organize":
        library.undo_organization(c, ch)
    elif ch["kind"] == "files":
        documents.scan(c, ch["scope"])
        require(
            all(
                documents.read_file(c, ch["scope"], p["name"])["rev"] == p["rev"]
                for p in post
            ),
            "已有较新修订，无法直接撤销",
            409,
        )
        for a, b in zip(pre, post):
            if a["rev"]:
                documents.record(c, ch["scope"], a["name"], a["body"].encode(), "undo")
            else:
                from .journal import replace

                from .store import remove_passage

                remove_passage(c, ch["scope"] + ":" + a["name"])
                path = documents.filepath(c, ch["scope"], a["name"])
                replace(c, path, None)
                c.execute(
                    "DELETE FROM files WHERE owner=? AND name=?",
                    (ch["scope"], a["name"]),
                )
    elif ch["kind"] == "merge":
        src, dest = pre["source"], pre["target"]
        w = get(c, dest)
        require(w["rev"] == post["rev"], "合并后作品已修改", 409)
        c.execute("UPDATE objects SET deleted=0,rev=rev+1 WHERE id=?", (src,))
        for e in post["edges"]:
            row = c.execute("SELECT * FROM edges WHERE id=?", (e["id"],)).fetchone()
            require(row and dict(row) == e, "关联已有修改", 409)
            c.execute("DELETE FROM edges WHERE id=?", (e["id"],))
        for e in pre["edges"]:
            c.execute(
                "INSERT INTO edges VALUES(?,?,?,?,?,?,?)",
                tuple(
                    e[k]
                    for k in (
                        "id",
                        "source",
                        "target",
                        "kind",
                        "scope",
                        "data",
                        "created",
                    )
                ),
            )
        if pre.get("literature"):
            from . import directory_merge

            directory_merge.restore(c, pre["literature"])
        for v in pre["versions"]:
            c.execute(
                "UPDATE versions SET work=?,label=? WHERE id=?",
                (src, v["label"], v["id"]),
            )
        for i in pre["ids"]:
            c.execute(
                "UPDATE identifiers SET work=? WHERE scheme=? AND value=?",
                (src, i["scheme"], i["value"]),
            )
        for k in pre["keys"]:
            c.execute("UPDATE citekeys SET work=? WHERE key=?", (src, k["key"]))
        for r in pre["sources"]:
            c.execute(
                "UPDATE sources SET work=? WHERE provider=? AND external_id=?",
                (src, r["provider"], r["external_id"]),
            )
        for a in pre["anchors"]:
            require(get(c, a["id"])["rev"] == a["rev"] + 1, "锚点已修改", 409)
            update(c, a["id"], a["rev"] + 1, data=a["data"])
        update(c, dest, w["rev"], data=pre["target_data"])
    elif ch["kind"] == "object":
        w = get(c, ch["scope"], deleted=True)
        require(w["rev"] == post["rev"], "对象已修改", 409)
        c.execute("UPDATE objects SET deleted=0 WHERE id=?", (w["id"],))
        update(c, w["id"], w["rev"], pre["title"], pre["data"])
    else:
        raise AtlasError("此类变更不支持撤销")
    c.execute("UPDATE changes SET status='undone' WHERE id=?", (cid,))
    return {"id": cid, "status": "undone"}


def edit_object(c, ident, p):
    old = get(c, ident)
    d = {**old["data"], **p.get("data", {})}
    require(
        d.get("ai_scope", "local") in ("local", "selection", "full"), "无效 AI 范围"
    )
    if old["kind"] == "work":
        for field in ("citekey", "ids", "organization"):
            require(
                d.get(field) == old["data"].get(field),
                "请通过专用操作修改标识或整理记录",
            )
    if old["kind"] == "question" and d.get("status") in (
        "answered",
        "partially_answered",
        "negative_result",
    ):
        require(
            d.get("human_confirmed")
            and any(
                e["kind"] == "addresses"
                and "result" in (e["source_kind"], e["target_kind"])
                for e in edges(c, ident)
            ),
            "回答问题需要已关联的结果及用户确认",
        )
    if old["kind"] == "outcome" and d.get("mastery") not in (
        None,
        "unknown",
        "learning",
    ):
        require(
            any(
                e["kind"] == "assesses"
                and "learning_evidence" in (e["source_kind"], e["target_kind"])
                for e in edges(c, ident)
            ),
            "请先记录自评或实际作答",
        )
    if (
        old["kind"] in ("note", "concept", "equation", "understanding")
        and p.get("title", old["title"]) != old["title"]
    ):
        raise AtlasError("请通过笔记文件的 title 字段改名")
    if old["kind"] == "manuscript":
        documents.safe_name(d["entry"])
        require(d["engine"] in ("pdflatex", "xelatex", "lualatex"), "编译引擎无效")
    new = update(c, ident, p["rev"], p.get("title"), d)
    cid = audit(c, "object", ident, old, new)
    return {**new, "change_id": cid}


def record_object(c, kind, p):
    d = p.get("data", {})
    title = p["title"]
    require(
        kind
        not in (
            "work",
            "anchor",
            "manuscript",
            "note",
            "understanding",
            "equation",
            "concept",
        ),
        "请使用相应的专用创建接口",
    )
    if kind == "question":
        require(
            d.get("status", "proposed") in ("proposed", "active", "paused"),
            "新问题的状态无效",
        )
    if kind == "outcome":
        require(
            d.get("mastery", "unknown") in ("unknown", "learning"), "新目标默认尚待评估"
        )
    if kind == "learning_evidence":
        require(
            d.get("source") in ("self", "exercise", "independent_derivation")
            and (d.get("body") or d.get("answer")),
            "请记录独立作答或自评依据",
        )
    if kind == "contribution":
        require(
            d.get("human_confirmed") and d.get("body"), "贡献需要具体说明和本人确认"
        )
    if kind == "feedback":
        d = {**d, "content_type": d.get("content_type", "comment")}
    if kind == "rule":
        d = {**d, "enabled": bool(d.get("enabled", False))}
    obj = create(c, kind, title, d)
    for target in p.get("targets", []):
        link(
            c,
            obj["id"],
            target,
            p.get("relation", "belongs_to"),
            p.get("scope") or target,
        )
    for a in p.get("anchor_ids", []):
        get(c, a, "anchor")
        link(c, obj["id"], a, "derived_from", evidence_anchor_ids=[a])
    return obj


def insert_citation(c, mid, p):
    w = get(c, p["work_id"], "work")
    key = w["data"]["citekey"]
    name = p["name"]
    documents.scan(c, mid)
    file = documents.read_file(c, mid, name, p["base_revision"])
    offset = p["offset"]
    require(type(offset) is int and 0 <= offset <= len(file["body"]), "插入位置无效")
    token = "[@" + key + "]" if documents.is_markdown(name) else "\\cite{" + key + "}"
    edits = [
        {
            "name": name,
            "base_revision": p["base_revision"],
            "body": file["body"][:offset] + token + file["body"][offset:],
        }
    ]
    bib = "atlas-references.bib"
    row = c.execute(
        "SELECT rev FROM files WHERE owner=? AND name=?", (mid, bib)
    ).fetchone()
    body = documents.read_file(c, mid, bib)["body"] if row else ""
    existing_keys = (
        {r["citekey"] for r, _ in library.records_from("bib", body)}
        if body.strip()
        else set()
    )
    if key not in existing_keys:
        edits.append(
            {
                "name": bib,
                "base_revision": row[0] if row else 0,
                "body": body + "\n" + library.bibtex(c, [w["id"]]),
            }
        )
    result = documents.coordinate(c, mid, edits)
    if result["status"] == "applied":
        link(
            c,
            mid,
            w["id"],
            "cites_at",
            mid,
            review_status=p.get("review_status", "needs_review"),
            evidence_anchor_ids=p.get("anchor_ids", []),
        )
    return result
