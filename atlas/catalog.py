"""One bibliographic query for the workbench and the assistant. One database is one library."""

import json
import re
from pathlib import Path
from . import author_names
from .store import (
    data_path, decoded, dump, fts_expression, get, preferences, require, setting, set_setting, sha,
)

# Suggested names for editable records, chosen only when a record is created.
# Never use a stored title as a localization key or infer ownership from its text.
_VIEW_NAMES = {
    "framework": ("学科框架", "Subjects"),
    "work": ("当前工作", "Current projects"),
    "citations": ("写作引用", "Manuscript citations"),
    "learning": ("学习专题", "Learning topics"),
    "reading": ("阅读安排", "Reading lists"),
    "custom": ("自定义", "Custom collections"),
}
_SMART_NAMES = {
    "inbox": ("收件箱", "Inbox"),
    "recent": ("最近打开", "Recently opened"),
    "favorite": ("收藏", "Favorites"),
    "unassigned": ("待归类", "Unfiled"),
    "no_file": ("无全文", "No full text"),
    "failed": ("处理失败", "Failed"),
    "duplicates": ("疑似重复", "Possible duplicates"),
    "reading": ("正在读", "Currently reading"),
    "to_read": ("待读", "To read"),
    "reread": ("待重读", "To reread"),
}
_FACT_NAMES = {
    "occurrences": ("正文实际引用", "In-text citations"),
    "entries": ("文献表收录", "Bibliography entries"),
    "candidates": ("候选与引用需求", "Candidates and citation needs"),
}
# Role codes are also used in edge data and in deterministic node IDs.
_ROLE_TITLES = {
    "主材料": "Core reading",
    "补充材料": "Supplementary reading",
    "基础模型": "Baseline models",
    "方法参考": "Methods",
    "对照结果": "Comparison results",
}
TERMS = [
    (
        "gravity",
        "引力理论",
        "Gravitation",
        ["引力", "general relativity", "gravity", "相对论"],
        None,
        ["gr-qc", "83C"],
    ),
    (
        "perturbation",
        "黑洞微扰",
        "Black hole perturbation",
        [
            "黑洞微扰",
            "黑洞扰动",
            "Teukolsky",
            "black hole perturbation",
            "QNM",
            "quasinormal",
        ],
        "gravity",
        ["gr-qc"],
    ),
    (
        "emri",
        "极端质量比旋近",
        "Extreme mass ratio inspirals",
        ["EMRI", "极端质量比", "extreme mass ratio", "loss cone", "损失锥"],
        "gravity",
        ["astro-ph.GA"],
    ),
    (
        "particle",
        "粒子与场",
        "Particles and fields",
        ["场论", "QFT", "field theory"],
        None,
        ["hep-th"],
    ),
    (
        "dark_matter",
        "暗物质",
        "Dark matter",
        ["暗物质", "dark matter", "axion", "轴子"],
        "particle",
        ["hep-ph"],
    ),
    (
        "math",
        "数学物理",
        "Mathematical physics",
        ["数学物理", "mathematical physics"],
        None,
        ["math-ph"],
    ),
    (
        "geometry",
        "微分几何",
        "Differential geometry",
        ["微分几何", "differential geometry", "流形", "manifold"],
        "math",
        ["math.DG", "53"],
    ),
    (
        "computation",
        "计算与统计",
        "Computation and statistics",
        ["统计", "statistics", "computation", "数值计算"],
        None,
        ["stat.CO"],
    ),
    (
        "visualization",
        "统计可视化",
        "Statistical visualization",
        ["可视化", "visualization", "corner plot", "scatterplot", "散点图"],
        "computation",
        ["stat.CO"],
    ),
]


def key(prefix, *parts):
    return prefix + "_" + sha(dump(parts).encode())[:20]


def has_schema(c):
    return bool(
        c.execute("SELECT 1 FROM sqlite_master WHERE name='catalog_info'").fetchone()
    )


def info(c):
    return dict(c.execute("SELECT id,revision FROM catalog_info").fetchone())


def bump(c):
    c.execute("UPDATE catalog_info SET revision=revision+1")


def node(c, nid):
    r = decoded(
        c.execute("SELECT * FROM library_nodes WHERE id=?", (nid,)).fetchone(), "data"
    )
    require(r and not r["data"].get("deleted"), "目录不存在或已移除", 404)
    return r


def seed_node(c, nid, view, title, parent=None, kind="manual", **data):
    if parent and c.execute(
        "SELECT 1 FROM library_nodes WHERE id=? AND json_extract(data,'$.deleted')=1", (parent,)
    ).fetchone():
        return None
    c.execute(
        "INSERT OR IGNORE INTO library_nodes(id,view,parent,data) VALUES(?,?,?,?)",
        (nid, view, parent, dump({"title": title, "kind": kind, **data})),
    )
    return nid


def seed(c):
    if setting(c, "literature_initialized"):
        return
    chinese = preferences(c)["language"] == "zh"
    for vid, (zh, en) in _VIEW_NAMES.items():
        c.execute(
            "INSERT OR IGNORE INTO library_views(id,kind,title) VALUES(?,?,?)",
            (vid, vid, zh if chinese else en),
        )
    for term, zh, en, aliases, parent, codes in TERMS:
        d = {
            "zh": zh,
            "en": en,
            "aliases": aliases,
            "parent": parent,
            "related": [],
            "mapping": codes,
            "scheme_version": "Atlas 1",
            "scope": zh + " / " + en,
        }
        c.execute(
            "INSERT OR IGNORE INTO library_concepts VALUES(?,?,1)", (term, dump(d))
        )
    for term, zh, en, aliases, parent, codes in TERMS:
        if parent is None:
            seed_node(c, "concept_" + term, "framework", zh if chinese else en, concept=term)
    for k, (zh, en) in _SMART_NAMES.items():
        seed_node(c, "smart_" + k, "reading", zh if chinese else en, kind="hybrid", query={"smart": k})
    seed_node(
        c,
        "framework_pending",
        "framework",
        _SMART_NAMES["unassigned"][0 if chinese else 1],
        kind="hybrid",
        query={"smart": "unassigned"},
    )
    for row in c.execute(
        "SELECT id,title,data FROM objects WHERE kind='collection' AND deleted=0"
    ):
        d = json.loads(row["data"])
        nid = seed_node(
            c,
            row["id"],
            "custom",
            row["title"],
            kind="hybrid" if d.get("query") else "manual",
            query={"q": d["query"]} if isinstance(d.get("query"), str) else {},
            legacy=row["id"],
        )
        for e in c.execute(
            "SELECT CASE WHEN source=? THEN target ELSE source END FROM edges WHERE source=? OR target=?",
            (nid, nid, nid),
        ):
            if c.execute(
                "SELECT 1 FROM objects WHERE id=? AND kind='work'", (e[0],)
            ).fetchone():
                c.execute(
                    "INSERT OR IGNORE INTO library_members VALUES(?,?,?,?)",
                    (
                        nid,
                        e[0],
                        "legacy-edge",
                        dump(
                            {"mode": "include", "locked": True, "reason": "原馆藏分组"}
                        ),
                    ),
                )
    for r in c.execute(
        "SELECT id,data FROM objects WHERE kind='work' AND deleted=0"
    ).fetchall():
        for scope, org in json.loads(r["data"]).get("organization", {}).items():
            for title in org.get("groups", []):
                nid = seed_node(
                    c, key("legacy", scope, title), "custom", title, context=scope
                )
                c.execute(
                    "INSERT OR IGNORE INTO library_members VALUES(?,?,?,?)",
                    (
                        nid,
                        r["id"],
                        "organization:" + scope,
                        dump(
                            {
                                "mode": "include",
                                "role": org.get("role", ""),
                                "position": org.get("position", 0),
                                "locked": True,
                                "reason": "保留升级前分组",
                            }
                        ),
                    ),
                )
    for source in c.execute("SELECT work,provider,raw FROM sources").fetchall():
        v = c.execute(
            "SELECT id FROM versions WHERE work=? ORDER BY rowid LIMIT 1",
            (source["work"],),
        ).fetchone()
        if v:
            raw = json.loads(source["raw"])
            observed(
                c,
                source["work"],
                v[0],
                source["provider"],
                raw if isinstance(raw, dict) else {},
                raw,
            )
    set_setting(c, "literature_initialized", True)


def default_view(c):
    row = c.execute("SELECT id FROM library_views ORDER BY (id='framework') DESC,rowid LIMIT 1").fetchone()
    return row[0] if row else ""


def synchronize_contexts(c):
    """Add virtual entrances for existing domain objects. Their facts remain owned by their module."""
    chinese = preferences(c)["language"] == "zh"
    enabled = {row[0] for row in c.execute("SELECT id FROM library_views")}
    for r in c.execute(
        "SELECT id,kind,title FROM objects WHERE deleted=0 AND kind IN ('project','course','manuscript','question','unit') ORDER BY CASE WHEN kind IN ('question','unit') THEN 1 ELSE 0 END"
    ):
        kind = r["kind"]
        ident = r["id"]
        if kind in ("project", "manuscript") and setting(c, "project.library." + ident) is not None:
            continue
        if kind == "project" and setting(c,"research.project."+ident):
            continue
        view = {"course": "learning", "unit": "learning", "project": "work", "question": "work", "manuscript": "citations"}[kind]
        if view not in enabled:
            continue
        if kind in ("question", "unit"):
            for edge in c.execute(
                "SELECT o.id FROM edges e JOIN objects o ON o.id=CASE WHEN e.source=? THEN e.target ELSE e.source END WHERE (e.source=? OR e.target=?) AND o.kind=? AND o.deleted=0",
                (ident, ident, ident, "project" if kind == "question" else "course"),
            ):
                bound=c.execute("SELECT view FROM library_nodes WHERE id=?",(key("node",edge[0]),)).fetchone()
                if not bound:
                    continue
                seed_node(
                    c,
                    key("node", edge[0], ident),
                    bound[0] if bound else view,
                    r["title"],
                    key("node", edge[0]),
                    kind="hybrid",
                    fact="relations",
                    owner=ident,
                    intent=edge[0],
                )
            continue
        nid = seed_node(
            c,
            key("node", ident),
            view,
            r["title"],
            kind="hybrid",
            fact="relations",
            owner=ident,
            intent=ident,
        )
        if kind == "manuscript":
            for fact, (zh, en) in _FACT_NAMES.items():
                seed_node(
                    c,
                    key("node", ident, fact),
                    view,
                    zh if chinese else en,
                    nid,
                    kind="derived",
                    fact=fact,
                    owner=ident,
                    intent=ident,
                )
        if kind in ("course", "project"):
            for role in (
                ["主材料", "补充材料"]
                if kind == "course"
                else ["基础模型", "方法参考", "对照结果"]
            ):
                seed_node(
                    c,
                    key("node", ident, role),
                    view,
                    role if chinese else _ROLE_TITLES[role],
                    nid,
                    kind="hybrid",
                    owner=ident,
                    intent=ident,
                    role=role,
                )


# Newly created and legacy siblings follow the last manually ordered one in creation order.
FOLDER_ORDER = "json_extract(n.data,'$.folder_order') IS NULL, json_extract(n.data,'$.folder_order'), n.rowid"


def tree(c, view):
    if view == "" and not default_view(c):
        return []
    require(
        c.execute("SELECT 1 FROM library_views WHERE id=?", (view,)).fetchone(),
        "组织视图不存在",
        404,
    )
    rows = [
        decoded(r, "data")
        for r in c.execute(
            f"SELECT n.* FROM library_nodes n WHERE n.view=? ORDER BY {FOLDER_ORDER}", (view,)
        )
    ]
    return [
        r
        for r in rows
        if not r["data"].get("deleted")
        and (
            not r["data"].get("owner")
            or c.execute(
                "SELECT 1 FROM objects WHERE id=? AND deleted=0", (r["data"]["owner"],)
            ).fetchone()
        )
    ]


def descendants(c, nid):
    return [
        r[0]
        for r in c.execute(
            """WITH RECURSIVE t(id) AS (SELECT id FROM library_nodes WHERE id=? UNION SELECT n.id FROM library_nodes n JOIN t ON n.parent=t.id WHERE COALESCE(json_extract(n.data,'$.deleted'),0)=0) SELECT id FROM t""",
            (nid,),
        )
    ]


def resolver(c, work, asset_id=None, version_id=None, node_id=None):
    obj = get(c, work, "work")
    choices = [
        dict(r)
        for r in c.execute(
            "SELECT a.*,v.label FROM assets a JOIN versions v ON v.id=a.version WHERE v.work=? ORDER BY a.rowid",
            (work,),
        )
    ]
    for a in choices:
        a["readable"] = data_path(a["rel"]).is_file()
    if not asset_id and not version_id and node_id:
        node(c, node_id)
        for row in c.execute(
            "SELECT data FROM library_members WHERE node=? AND work=? ORDER BY (source='manual') DESC,rowid",
            (node_id, work),
        ):
            m = json.loads(row[0])
            if m.get("mode") != "exclude" and (
                m.get("default_asset") or m.get("default_version")
            ):
                asset_id = m.get("default_asset")
                version_id = m.get("default_version")
                break
    pinned = bool(asset_id or version_id)
    if version_id:
        require(
            c.execute(
                "SELECT 1 FROM versions WHERE id=? AND work=?", (version_id, work)
            ).fetchone(),
            "指定版本不属于此文献",
            409,
        )
    if asset_id:
        require(any(a["id"] == asset_id for a in choices), "指定附件不属于此文献", 409)
    options = [
        a
        for a in choices
        if (not asset_id or a["id"] == asset_id)
        and (not version_id or a["version"] == version_id)
    ]
    readable = [a for a in options if a["readable"]]
    pref = obj["data"].get("preferred_asset")
    chosen = next((a for a in readable if a["id"] == pref), None)
    if not chosen and len(readable) == 1:
        chosen = readable[0]
    if not chosen and len(readable) > 1:
        pdf = [a for a in readable if a["filename"].lower().endswith(".pdf")]
        if len(pdf) == 1:
            chosen = pdf[0]
    return {
        "work": work,
        "status": "ready"
        if chosen
        else "choose"
        if readable
        else "missing"
        if pinned or choices
        else "metadata_only",
        "asset": chosen,
        "choices": choices,
        "pinned": pinned,
    }


def observed(c, work, version, provider, record, raw):
    categories = list(record.get("classifications", []) or [])
    if isinstance(raw, dict) and provider == "inspire":
        m = raw.get("metadata", raw)
        for entry in m.get("arxiv_eprints", []):
            categories += [
                {"code": code, "scheme": "arXiv", "primary": None}
                for i, code in enumerate(entry.get("categories", []))
            ]
    if (
        isinstance(raw, str)
        and "<" in raw[:10]
        and provider in ("arxiv", "atom", "rss")
        and not categories
    ):
        import xml.etree.ElementTree as ET

        try:
            categories = atom_categories(ET.fromstring(raw))
        except ET.ParseError:
            pass
    for item in categories:
        code = str(item.get("code", "")).strip()
        if not code:
            continue
        scheme = str(item.get("scheme") or "arXiv")
        source = provider + ":" + scheme
        c.execute(
            "INSERT OR REPLACE INTO library_assertions VALUES(?,?,?,?,?,?)",
            (
                work,
                version,
                "observed",
                code,
                source,
                dump(
                    {
                        **item,
                        "scheme": scheme,
                        "provider": provider,
                        "origin": "observed",
                    }
                ),
            ),
        )


def atom_categories(entry):
    primary = entry.find("{http://arxiv.org/schemas/atom}primary_category")
    tags = list(entry.findall("{*}category"))
    if primary is not None and not any(
        t.get("term") == primary.get("term") for t in tags
    ):
        tags.insert(0, primary)
    return [
        {
            "code": x.get("term"),
            "scheme": x.get("scheme") or "http://arxiv.org/schemas/atom",
            "primary": primary is not None and x.get("term") == primary.get("term"),
            "system": "arXiv",
        }
        for x in tags
    ]


def filter_ast(r, expr):
    if not expr:
        return True
    require(isinstance(expr, dict) and len(expr) <= 16, "筛选格式无效")
    for k, v in expr.items():
        if k in ("all", "any"):
            require(isinstance(v, list) and len(v) <= 20, "筛选组合无效")
            result = (all if k == "all" else any)(filter_ast(r, i) for i in v)
        elif k == "q":
            result = str(v).casefold() in r["_text"]
        elif k == "smart":
            result = v in r["smart"]
        elif k == "tag":
            result = str(v).casefold() in [
                x.casefold() for x in r["tags"] + r["concept_names"]
            ]
        elif k in ("reading", "type", "year", "format"):
            result = str(v).casefold() in (
                [str(z).casefold() for z in r["formats"]]
                if k == "format"
                else [str(r[k]).casefold()]
            )
        elif k == "min_priority":
            result = (r.get("priority") or 0) >= int(v)
        elif k == "author":
            result = str(v).casefold() in author_names.search_text(r["authors"]).casefold()
        else:
            raise ValueError("未知筛选字段 " + str(k))
        if not result:
            return False
    return True


def source_facts(c, n):
    d = n["data"]
    owner = d.get("owner")
    fact = d.get("fact")
    out = {}
    if fact == "relations" or d.get("role"):
        links = setting(c, "project.library." + owner) if owner and n["id"] == key("node", owner) else None
        for e in c.execute(
            "SELECT e.*,o.id AS work FROM edges e JOIN objects o ON o.id=CASE WHEN e.source=? THEN e.target ELSE e.source END WHERE (e.source=? OR e.target=?) AND o.kind='work' AND o.deleted=0",
            (owner, owner, owner),
        ):
            if e["kind"] == "uses_resource" and links is not None and n["id"] not in links:
                continue
            data = json.loads(e["data"])
            if d.get("role") and data.get("role", data.get("purpose")) != d["role"]:
                continue
            out.setdefault(e["work"], []).append({"source": e["id"], **data})
    elif fact in ("occurrences", "entries", "candidates"):
        scan = c.execute(
            "SELECT report FROM citation_scans WHERE owner=? ORDER BY rowid DESC LIMIT 1",
            (owner,),
        ).fetchone()
        rep = json.loads(scan[0]) if scan else {}
        rows = (
            rep.get("occurrences", [])
            if fact == "occurrences"
            else [{"key": k, "kind": "bib"} for k in rep.get("entries", {})]
            + rep.get("bibliography", [])
            if fact == "entries"
            else []
        )
        if fact == "candidates":
            for need in rep.get("needs", []):
                for e in c.execute(
                    "SELECT target FROM edges WHERE source=?", (need["id"],)
                ):
                    rows.append({"work_id": e[0], "need": need["id"]})
                for w in need["data"].get("candidates", []):
                    rows.append(
                        {
                            "work_id": w if isinstance(w, str) else w.get("work_id"),
                            "need": need["id"],
                        }
                    )
        for item in rows:
            wid = item.get("work_id")
            if not wid and item.get("key"):
                r = c.execute(
                    "SELECT work FROM citekeys WHERE key=?", (item["key"],)
                ).fetchone()
                wid = r[0] if r else None
            if wid:
                out.setdefault(wid, []).append(item)
    return out


def natural_filter(text):
    conditions = {}
    phrases = {
        "无全文": ("smart", "no_file"),
        "没有全文": ("smart", "no_file"),
        "待归类": ("smart", "unassigned"),
        "失败": ("smart", "failed"),
        "收藏": ("smart", "favorite"),
        "正在读": ("smart", "reading"),
        "未读": ("reading", "unknown"),
        "综述": ("type", "review"),
    }
    remaining = text.strip()
    english = {
        r"(?:without|no|missing) full[ -]text": ("smart", "no_file"),
        r"unfiled|unassigned": ("smart", "unassigned"),
        r"failed": ("smart", "failed"),
        r"favou?rites?": ("smart", "favorite"),
        r"currently reading": ("smart", "reading"),
        r"unread": ("reading", "unknown"),
        r"reviews?": ("type", "review"),
    }
    for phrase, (field, val) in english.items():
        remaining, matches = re.subn(
            r"\b(?:" + phrase + r")\b", " ", remaining, flags=re.I
        )
        if matches:
            conditions[field] = val
    for word, (field, val) in phrases.items():
        if word in remaining:
            conditions[field] = val
            remaining = remaining.replace(word, "")
    year = re.search(r"(?<!\d)((?:19|20)\d{2})年?", remaining)
    if year:
        conditions["year"] = year[1]
        remaining = remaining.replace(year[0], "")
    rank = re.search(
        r"(?:优先级|\bpriority)\s*(?:至少|at least|>=|≥)?\s*([1-5])", remaining, re.I
    )
    if rank:
        conditions["min_priority"] = int(rank[1])
        remaining = remaining.replace(rank[0], "")
    remaining = re.sub(
        r"^(?:找出|查找|筛选|显示|请列出)|(?:的)?(?:文献|论文)$", "", remaining
    ).strip(" 的年，,")
    if conditions:
        remaining = re.sub(
            r"^\s*(?:(?:show|find|list|filter|papers?|works?|articles?|from|in|with|and|the)\b\s*)+",
            "",
            remaining,
            flags=re.I,
        )
        remaining = re.sub(
            r"\s+\b(?:from|in|with|and|papers?|works?|articles?)\b\s*$",
            "",
            remaining,
            flags=re.I,
        ).strip()
    if remaining:
        conditions["q"] = remaining
    return conditions


def effective_members(c, nd, items, *, matched=None):
    child = nd["id"]
    dat = nd["data"]
    facts = source_facts(c, nd)
    found = set(facts)
    exclusions = set()
    source_exclusions = set()
    explicit_members = set()
    ast = dat.get("query") or {}
    if matched is not None:
        found.update(matched)
    elif ast:
        found.update(w for w, row in items.items() if filter_ast(row, ast))
    for m in c.execute(
        "SELECT work,source,data FROM library_members WHERE node=?", (child,)
    ):
        x = json.loads(m["data"])
        w = m["work"]
        if x.get("mode") == "exclude":
            if m["source"] == "manual":
                exclusions.add(w)
            else:
                source_exclusions.add(w)
        else:
            found.add(w)
            explicit_members.add(w)
            facts.setdefault(w, []).append({"source": m["source"], "node": child, **x})
    return (
        found - exclusions - (source_exclusions - explicit_members)
    ) & items.keys(), facts


def display_metadata(c):
    """Use source-declared family/literal names when they match the stored author list."""
    from .library import authors_of

    names, journals = {}, {}
    for row in c.execute("""SELECT work,
                         CASE WHEN json_type(raw,'$.author')='array' THEN json_extract(raw,'$.author') END,
                         CASE WHEN json_type(raw,'$.authors')='array' THEN json_extract(raw,'$.authors') END,
                         coalesce(json_extract(raw,'$.container-title[0]'),json_extract(raw,'$.container-title'),json_extract(raw,'$.journal[0]'),json_extract(raw,'$.journal'))
                         FROM sources ORDER BY fetched"""):
        work, author, authors, journal = row
        if journal:
            journals[work] = journal
        for value in (author, authors):
            people = [a for a in json.loads(value or "[]") if isinstance(a, dict)]
            if not people:
                continue
            full = authors_of(people)
            names.setdefault(work, {}).update(
                {
                    label: person.get("literal") or person.get("family") or label
                    for label, person in zip(full, people)
                    if label
                }
            )
    downloads = {
        r["scope"]: r["status"] if r["status"] != "succeeded" else r["outcome"]
        for r in c.execute("""SELECT scope,status,json_extract(result,'$.status') outcome
                                       FROM jobs WHERE kind='download' ORDER BY rowid""")
    }
    return names, journals, downloads


def field_text(value):
    """Normalize scalar and list-valued bibliographic fields for text search."""
    if isinstance(value, list):
        return " ".join(str(part) for part in value if part is not None)
    return str(value or "")


def content_matches(c, term, mode, allowed):
    """Find matching sources without limiting results to the first N works in the library."""
    hits = {}

    def add(work, hit):
        if work in allowed:
            bucket = hits.setdefault(work, [])
            if len(bucket) < 3:
                bucket.append(hit)

    expression = fts_expression(term)
    if expression and mode in ("all", "fulltext"):
        for row in c.execute(
            """SELECT p.object,p.id,p.asset,p.page FROM fts
               JOIN passages p ON p.rowid=fts.rowid
               WHERE fts MATCH ? AND p.category='fulltext'
               ORDER BY p.object,p.page,p.rowid""",
            (expression,),
        ):
            add(row["object"], {
                "type": "fulltext",
                "asset_id": row["asset"],
                "pdf_page_index": row["page"],
                "passage": row["id"],
            })
    if mode in ("all", "annotations"):
        for row in c.execute("SELECT id,data FROM objects WHERE kind='anchor' AND deleted=0"):
            anchor = json.loads(row["data"])
            if term in (anchor.get("quote") or "").casefold():
                add(anchor.get("work_id"), {"type": "annotation", "id": row["id"]})
        if expression:
            for row in c.execute(
                """WITH matching AS (
                     SELECT DISTINCT p.object AS note FROM fts JOIN passages p ON p.rowid=fts.rowid
                     JOIN objects n ON n.id=p.object
                     WHERE fts MATCH ? AND n.deleted=0 AND n.kind IN ('note','annotation','understanding')
                   ), linked AS (
                     SELECT m.note,e.target AS related FROM matching m JOIN edges e ON e.source=m.note
                     UNION SELECT m.note,e.source FROM matching m JOIN edges e ON e.target=m.note
                   )
                   SELECT l.note,r.id,r.kind,json_extract(r.data,'$.work_id') AS work
                   FROM linked l JOIN objects r ON r.id=l.related
                   WHERE r.deleted=0 AND r.kind IN ('work','anchor')
                   ORDER BY r.kind,l.note""",
                (expression,),
            ):
                if row["kind"] == "anchor":
                    add(row["work"], {"type": "annotation", "id": row["id"]})
                else:
                    add(row["id"], {"type": "note", "id": row["note"]})
    return hits


def query(c, params=None, all_rows=False, *, projection=False, previews=False):
    p = params or {}
    projected_ids = set(p["ids"]) if projection and p.get("ids") is not None else None
    dbinfo = info(c)
    if p.get("library_id"):
        require(p["library_id"] == dbinfo["id"], "馆藏实例不匹配", 409)
    nid = p.get("node")
    n = node(c, nid) if nid else None
    if n and n["data"].get("owner") and n["view"] == "citations" and c.execute(
        "SELECT 1 FROM objects WHERE id=? AND kind='manuscript' AND deleted=0", (n["data"]["owner"],)
    ).fetchone():
        from .documents import citations

        citations(c, n["data"]["owner"])
    scope = p.get("intent") or (
        (n["data"].get("intent") or n["data"].get("context", "")) if n else ""
    )
    expr = p.get("filter") or {}
    term = p.get("q", "").strip().casefold()
    validate_filter(expr)
    mode = p.get("search_in", "metadata")
    require(
        mode in ("all", "metadata", "fulltext", "annotations"),
        "检索范围无效",
    )
    table = bool(p.get("table"))
    names, journals, downloads = (
        display_metadata(c) if table or (term and mode == "all") else ({}, {}, {})
    )
    items = {}
    attachments = {}
    locations = {}
    concepts = {}
    cards = {}
    categories = {}
    lanes = {}
    for a in c.execute(
        "SELECT a.id,a.version,v.work,a.filename,a.state,a.pages,a.rel FROM assets a JOIN versions v ON v.id=a.version"
    ):
        item = dict(a)
        path = item.pop("rel")
        if table or p.get("sort") == "format":
            locations[item["id"]] = path
        attachments.setdefault(a["work"], []).append(item)

    def check_files(rows):
        for row in rows:
            for asset in row["assets"]:
                asset["readable"] = data_path(locations[asset["id"]]).is_file()
    for r in c.execute(
        "SELECT work,actor,data FROM literature_cards WHERE scope=? ORDER BY rowid",
        (scope,),
    ):
        cards.setdefault(r["work"], {}).update({r["actor"]: json.loads(r["data"])})
    for r in c.execute(
        "SELECT work,data FROM literature_jobs WHERE scope=? ORDER BY rowid", (scope,)
    ):
        lanes[r["work"]] = json.loads(r["data"])
    terms = {
        r[0]: json.loads(r[1])
        for r in c.execute("SELECT id,data FROM library_concepts")
    }
    for r in c.execute("SELECT work,origin,code,data FROM library_assertions"):
        if r["origin"] == "observed":
            categories.setdefault(r["work"], []).append(r["code"])
        if r["origin"] in ("inferred", "curated") and r["code"] in terms:
            d = terms[r["code"]]
            concepts.setdefault(r["work"], []).extend([d["zh"], d["en"], *d["aliases"]])
    dups = set()
    for row in c.execute(
        "SELECT data FROM objects WHERE kind='suggestion' AND deleted=0 AND json_extract(data,'$.type')='duplicate' AND json_extract(data,'$.status')='proposed'"
    ):
        s = json.loads(row[0])
        dups.update((s.get("left"), s.get("right")))
    latest = set(r[0] for r in c.execute("SELECT DISTINCT work FROM reader_tabs"))
    for row in c.execute(
        "SELECT id,title,data,rev,updated FROM objects WHERE kind='work' AND deleted=0"
    ):
        wid = row["id"]
        if projected_ids is not None and wid not in projected_ids:
            continue
        d = json.loads(row["data"])
        assets = attachments.get(wid, [])
        lane = lanes.get(wid, {})
        by_actor = cards.get(wid, {})
        evaluation = {**by_actor.get("model", {}), **by_actor.get("human", {})}
        r = {k: row[k] for k in ("id", "title", "rev", "updated")}
        tags = list(
            dict.fromkeys(
                [
                    *d.get("tags", []),
                    *d.get("auto_tags", []),
                    *d.get("organization", {}).get(scope, {}).get("auto_tags", []),
                    *[
                        t["name"]
                        for t in by_actor.get("model", {}).get("tags", [])
                        if isinstance(t, dict)
                        and t.get("name") not in d.get("rejected_tags", [])
                    ],
                ]
            )
        )
        r.update(
            authors=[author_names.display(name) for name in d.get("authors", [])],
            year=str(d.get("year") or ""),
            type=d.get("type", "article"),
            reading=d.get("reading", "unknown"),
            citekey=d.get("citekey", ""),
            ids=d.get("ids", {}),
            tags=tags,
            concept_names=concepts.get(wid, []),
            classification=categories.get(wid, []),
            priority=evaluation.get("priority"),
            reason=evaluation.get("reason", ""),
            formats=sorted({Path(a["filename"]).suffix[1:].lower() for a in assets}),
            assets=assets,
            analysis=lane.get("status", "not_started"),
            identity=d.get("title_origin", "metadata"),
            kind="work",
            scope=scope,
        )
        if table:
            structured = {**names.get(wid, {}), **d.get("author_labels", {})}
            r.update(
                author_labels=[author_names.display(structured.get(name, name))
                               for name in d.get("authors", [])],
                journal=d.get("journal") or journals.get(wid) or "",
                remote=d.get("open_url") or d.get("url") or "",
                download_status=downloads.get(wid),
                role=evaluation.get("role"),
            )
        if previews:
            r["abstract_preview"] = " ".join((d.get("abstract") or "")[:500].split())
        r["smart"] = [
            k
            for k, ok in {
                "inbox": d.get("library_state") == "inbox",
                "unassigned": not concepts.get(wid),
                "recent": wid in latest,
                "no_file": not assets,
                "favorite": d.get("favorite"),
                "failed": r["analysis"] in ("failed", "waiting_model")
                or any(a["state"] == "failed" for a in assets),
                "duplicates": wid in dups,
                "reread": r["reading"] == "reread",
                "reading": r["reading"] in ("reading", "in_progress"),
                "to_read": r["reading"] in ("queued", "unknown", "to_read"),
            }.items()
            if ok
        ]
        fields = {
            "title": r["title"],
            "author": author_names.search_text(r["authors"]) if term else " ".join(r["authors"]),
            "identifier": " ".join(str(i) for i in [r["citekey"], *r["ids"].values()]),
            "tag": " ".join(tags + r["concept_names"] + r["classification"]),
        }
        if term and mode == "all":
            fields.update(
                abstract=field_text(d.get("abstract")),
                year=r["year"],
                journal=field_text(d.get("journal") or journals.get(wid)),
                filename=" ".join(a["filename"] for a in assets),
                keywords=field_text(d.get("keywords")),
                external_tags=field_text(d.get("external_tags")),
            )
        r["_text"] = " ".join(fields.values()).casefold()
        r["match"] = [k for k, v in fields.items() if term and term in v.casefold()]
        items[wid] = r
    if projection:
        if locations:
            check_files(items.values())
        return items
    total = len(items)
    allowed_ids = set(items)
    references = {}
    if n:
        ids = [nid] if p.get("recursive", True) is False else descendants(c, nid)
        included = set()
        for child in ids:
            nd = n if child == nid else node(c, child)
            members, facts = effective_members(c, nd, items)
            for w in members:
                references.setdefault(w, []).extend(facts.get(w, []))
                included.add(w)
        allowed_ids &= included
    if p.get("ids") is not None:
        allowed_ids &= set(p["ids"])
    hits = content_matches(c, term, mode, allowed_ids) if term and mode != "metadata" else {}
    result = []
    for wid in allowed_ids:
        r = items[wid]
        if wid in hits:
            r["hits"] = hits[wid]
        if term and not (r.get("hits") or (mode in ("metadata", "all") and r["match"])):
            continue
        if not filter_ast(r, expr):
            continue
        r.pop("_text")
        r["placements"] = references.get(wid, [])
        if n and n["data"]["kind"] == "derived" and r["placements"] and all(
            placement.get("source") == "manual" and "node" in placement
            for placement in r["placements"]
        ):
            r["manual_filing"] = True
        result.append(r)

    def order(r):
        positions = [
            e["position"]
            for e in r["placements"]
            if isinstance(e.get("position"), (float, int))
        ]
        return min(positions, default=1000000)

    sort = p.get("sort", "position" if n else "updated")
    sortby = {
        "title": lambda r: r["title"].casefold(),
        "updated": lambda r: -r["updated"],
        "year": lambda r: r["year"],
        "priority": lambda r: (r["priority"] or 0) * (1 if table else -1),
        "position": order,
        "author": lambda r: " ".join(r.get("author_labels") or r["authors"]).casefold(),
        "format": lambda r: sum(a["readable"] for a in r["assets"]),
        "journal": lambda r: str(r.get("journal", "")).casefold(),
        "reading": lambda r: r["reading"],
        "role": lambda r: r.get("role") or "",
        "analysis": lambda r: r["analysis"],
    }
    require(sort in sortby, "排序字段无效")
    # Only the format sort needs disk checks across the entire matching set.
    # Other callers need live file status just for the page being returned.
    if sort == "format":
        check_files(result)
    result.sort(
        key=lambda r: (sortby[sort](r), r["id"]), reverse=p.get("descending", False)
    )
    if sort in ("priority", "year"):
        result.sort(key=lambda r: r.get(sort) in (None, ""))
    end = len(result)
    offset = max(0, int(p.get("offset", 0)))
    limit = min(200, max(1, int(p.get("limit", 60))))
    page = result if all_rows else result[offset : offset + limit]
    if table and sort != "format":
        check_files(page)
    return {
        "library_id": dbinfo["id"],
        "revision": dbinfo["revision"],
        "scope": {
            "node": nid,
            "intent": scope,
            "filter": expr,
            "query": term,
            "view": p["view"] if "view" in p else default_view(c),
            "recursive": p.get("recursive", True),
            "search_in": p.get("search_in", "metadata"),
            "sort": sort,
        },
        "total": total,
        "matched": end,
        **({"result_ids": [r["id"] for r in result]} if table else {}),
        "offset": offset,
        "next": offset + limit if offset + limit < end else None,
        "items": page,
        "status": "ok" if end else "empty_library" if not total else "empty_scope",
    }


def metadata_rows(result):
    keys = (
        "id",
        "title",
        "authors",
        "year",
        "citekey",
        "ids",
        "rev",
        "type",
        "priority",
        "analysis",
        "assets",
    )
    return [{k: r[k] for k in keys} for r in result["items"]]


def frozen_context(c, p, obj, *, interactive=False):
    reader = dict(p.get("reader") or {})
    assets = reader.get("assets") or (
        [reader["asset_id"]] if reader.get("asset_id") else []
    )
    require(len(assets) <= 2, "比较最多两份来源")
    from .library import asset

    resolved = [asset(c, ident) for ident in dict.fromkeys(assets)]
    if reader.get("asset_id"):
        cur = asset(c, reader["asset_id"])
        resolver(c, cur["work"], cur["id"], cur["version"])
        require(
            obj and cur["work"] == obj["id"] and cur["id"] in assets,
            "当前资料与阅读窗格不一致",
            409,
        )
        require(
            not reader.get("version_id") or cur["version"] == reader["version_id"],
            "阅读版本不一致",
            409,
        )
        reader.update(
            work_id=cur["work"], version_id=cur["version"], asset_hash=cur["sha"]
        )
        require(len(assets) == 1 or reader.get("comparison"), "需明确选择比较两篇")
    reader["sources"] = [
        {
            "asset_id": a["id"],
            "hash": a["sha"],
            "work_id": a["work"],
            "version_id": a["version"],
            "label": a["label"],
        }
        for a in resolved
    ]
    criteria = dict(p.get("catalog_query") or {})
    ids = p.get("selected_ids")
    if resolved:
        ids = [a["work"] for a in resolved]
    elif ids is None and obj and obj["kind"] == "work":
        ids = [obj["id"]]
    elif ids is None and p.get("resource_ids"):
        ids = p["resource_ids"]
    if resolved:
        criteria = {
            k: v for k, v in criteria.items() if k in ("library_id", "view", "intent")
        }
    if ids is not None:
        criteria["ids"] = ids
    # At the library root a chat can act on the displayed page. Other folders
    # and works are discovered explicitly through the navigation tools.
    paged = interactive and ids is None and not criteria.get("node")
    if paged:
        criteria["limit"] = min(60, max(1, int(criteria.get("limit", 60))))
    result = query(c, criteria, not paged)
    listed = metadata_rows(result)
    scope = {
        **result["scope"],
        "view": result["scope"]["view"],
        "selected": ids is not None,
    }
    nodes = tree(c, scope["view"])
    return {
        "library_id": result["library_id"],
        "catalog_revision": result["revision"],
        "catalog": {
            "items": listed,
            "scope": scope,
            "total": result["total"],
            "matched": result["matched"],
            "status": result["status"],
        },
        "navigation_nodes": [
            {
                "id": n["id"],
                "title": n["data"]["title"],
                "parent": n["parent"],
                "rev": n["rev"],
                "kind": n["data"]["kind"],
            }
            for n in nodes
        ],
        "reader": reader,
    }


def binding_key(reader=None, query_scope=None):
    reader = reader or {}
    query_scope = query_scope or {}
    assets = reader.get("assets") or (
        [reader["asset_id"]] if reader.get("asset_id") else []
    )
    if assets:
        return key(
            "thread",
            "compare" if reader.get("comparison") else "read",
            sorted(set(assets)),
            reader.get("intent") or "",
        )
    return key(
        "thread",
        "catalog",
        query_scope.get("view", "framework"),
        query_scope.get("node") or "",
        query_scope.get("intent") or "",
    )


def validate_filter(expr, depth=0):
    require(isinstance(expr, dict) and len(expr) <= 16 and depth < 6, "筛选结构无效")
    for k, v in expr.items():
        require(
            k
            in (
                "all",
                "any",
                "q",
                "smart",
                "tag",
                "reading",
                "type",
                "year",
                "format",
                "min_priority",
                "author",
            ),
            "筛选字段无效",
        )
        if k in ("all", "any"):
            require(isinstance(v, list) and len(v) <= 20, "筛选组合无效")
            for child in v:
                validate_filter(child, depth + 1)
        elif k == "min_priority":
            require(type(v) is int and 1 <= v <= 5, "优先级范围为 1–5")
        else:
            require(isinstance(v, str) and len(v) <= 500, "筛选值无效")


def reflect_groups(c, work, scope, fields):
    """Project the original organization API into the directory model at its write boundary."""
    if not c.execute("SELECT 1 FROM library_views WHERE id='custom'").fetchone():
        return
    source = "organization:" + scope
    old_nodes = [
        r[0]
        for r in c.execute(
            "SELECT node FROM library_members WHERE work=? AND source=?", (work, source)
        )
    ]
    desired = set()
    for title in fields.get("groups", []):
        if not isinstance(title, str) or not title.strip():
            continue
        nid = seed_node(c, key("legacy", scope, title), "custom", title, context=scope)
        data = {
            "mode": "include",
            "reason": fields.get("reason", ""),
            "role": fields.get("role", ""),
            "position": fields.get("position", 0),
        }
        c.execute(
            "INSERT OR REPLACE INTO library_members VALUES(?,?,?,?)",
            (nid, work, source, dump(data)),
        )
        desired.add(nid)
    for nid in set(old_nodes) - desired:
        c.execute(
            "DELETE FROM library_members WHERE node=? AND work=? AND source=?",
            (nid, work, source),
        )
    for nid in set(old_nodes) | desired:
        c.execute("UPDATE library_nodes SET rev=rev+1 WHERE id=?", (nid,))
    if old_nodes or desired:
        bump(c)


def folder_members(c, nodes, selected=None):
    projections = {}
    members = {}
    # Plain folders have no dynamic source facts. Read their live assignments
    # in one indexed pass, applying the same manual veto as effective_members.
    plain = {n["id"] for n in nodes if not any(n["data"].get(k) for k in ("query", "fact", "role"))}
    if plain:
        members.update((nid, set()) for nid in plain)
        limit = " AND m.work IN (SELECT value FROM json_each(?))" if selected is not None else ""
        args = (dump(list(plain)),) + ((dump(selected),) if selected is not None else ())
        for nid, wid in c.execute("""
            SELECT m.node,m.work FROM library_members m
            JOIN objects w ON w.id=m.work AND w.deleted=0 AND w.kind='work'
            WHERE m.node IN (SELECT value FROM json_each(?))""" + limit + """
            GROUP BY m.node,m.work
            HAVING max(COALESCE(json_extract(m.data,'$.mode'),'') <> 'exclude')=1
               AND max(m.source='manual' AND COALESCE(json_extract(m.data,'$.mode'),'')='exclude')=0
        """, args):
            members[nid].add(wid)
        if len(plain) == len(nodes):
            return members
    live_selected = None
    unassigned = None
    if selected is not None:
        live_selected = dict.fromkeys(row[0] for row in c.execute(
            "SELECT objects.id FROM json_each(?) AS picked JOIN objects ON objects.id=picked.value "
            "WHERE kind='work' AND deleted=0",
            (dump(selected),),
        ))
    for n in nodes:
        if n["id"] in plain:
            continue
        expr = n["data"].get("query")
        if not expr or expr == {"smart": "unassigned"}:
            if live_selected is None:
                live_selected = dict.fromkeys(row[0] for row in c.execute(
                    "SELECT id FROM objects WHERE kind='work' AND deleted=0"
                ))
            # Same concept test as query(), without decoding every analysis card,
            # attachment and duplicate proposal to draw the default subject tree.
            if expr and unassigned is None:
                assigned = c.execute(
                    "SELECT DISTINCT a.work FROM library_assertions a "
                    "JOIN library_concepts k ON k.id=a.code "
                    "WHERE a.origin IN ('inferred','curated')"
                )
                unassigned = live_selected.keys() - {r[0] for r in assigned}
            members[n["id"]] = effective_members(
                c, n, live_selected, matched=unassigned if expr else None
            )[0]
            continue
        scope = n["data"].get("intent") or n["data"].get("context", "")
        if scope not in projections:
            projections[scope] = query(c, {"intent": scope, "ids": selected}, projection=True)
        members[n["id"]] = effective_members(c, n, projections[scope])[0]
    return members


def counted_tree(c, view, allowed=None):
    hierarchy = tree(c, view)
    nodes = hierarchy if allowed is None else [n for n in hierarchy if n["id"] in allowed]
    if not nodes:
        return []
    members = folder_members(c, nodes)
    for n in nodes:
        n["direct_count"] = len(members[n["id"]])
    # A filtered intermediate folder still connects its visible descendants.
    # Release smaller sets as we fold leaves into their parents.
    parents = {n["id"]: n["parent"] for n in hierarchy}
    children = dict.fromkeys(parents, 0)
    for parent in parents.values():
        if parent in children:
            children[parent] += 1
    leaves = [nid for nid, count in children.items() if not count]
    counts = {}
    while leaves:
        nid = leaves.pop()
        subtree = members.pop(nid, set())
        counts[nid] = len(subtree)
        parent = parents[nid]
        if parent in children:
            merged = members.get(parent, set())
            if len(merged) < len(subtree):
                merged, subtree = subtree, merged
            merged.update(subtree)
            members[parent] = merged
            children[parent] -= 1
            if not children[parent]:
                leaves.append(parent)
    # Old damaged libraries may contain cycles. Keep the previous, cycle-safe
    # SQL interpretation for affected nodes only.
    for n in nodes:
        nid = n["id"]
        if nid not in counts:
            counts[nid] = len(set().union(*(members.get(i, set()) for i in descendants(c, nid))))
        n["count"] = counts[nid]
    return nodes
