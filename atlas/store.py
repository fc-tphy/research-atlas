"""Persistent objects, scoped relationships and rebuildable full-text search."""

from __future__ import annotations

import contextlib
import contextvars
import hashlib
import json
import os
import re
import sqlite3
import time
import uuid
from pathlib import Path

from . import author_names

RESOURCES = Path(__file__).resolve().parents[1]
# Bundled code and migrations live in the signed, read-only app. Only a
# packaged interpreter may opt into a separate writable library directory.
PACKAGED = (RESOURCES / "atlas-desktop.json").is_file()
ROOT = Path(os.environ.get("ATLAS_DESKTOP_HOME", "")).resolve() if PACKAGED else RESOURCES
KINDS = set(
    "work person project question intent result task decision contribution note concept equation hypothesis comparison manuscript citation_need course unit outcome exercise understanding feedback learning_evidence collection topic suggestion annotation anchor handoff convention discovery rule".split()
)
NAMES = {
    "literature": "work",
    "research": "project",
    "writing": "manuscript",
    "learning": "course",
}
ALIASES = {
    "损失锥": "loss cone",
    "引力": "gravity",
    "流形": "manifold",
    "黑洞": "black hole",
    "引力波": "gravitational waves",
    "超辐射": "superradiance",
}


def uid(kind):
    return kind + "_" + uuid.uuid4().hex[:20]


def now():
    return time.time()


def dump(x):
    return json.dumps(x, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def sha(data):
    return hashlib.sha256(data).hexdigest()


def file_sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def decoded(row, *fields):
    if row is None:
        return None
    value = dict(row)
    for k in fields:
        if value.get(k) is not None:
            value[k] = json.loads(value[k])
    return value


class AtlasError(Exception):
    def __init__(self, message, status=400, detail=None):
        super().__init__(message)
        self.status, self.detail = status, detail


def require(condition, message, status=400):
    if not condition:
        raise AtlasError(message, status)


def within(parent, name):
    base = Path(parent).resolve()
    path = (base / name).resolve()
    require(path.is_relative_to(base) and path != base, "路径超出允许的项目目录")
    return path


def data_dir():
    if PACKAGED and os.environ.get("ATLAS_DATA") == ".":
        return ROOT
    return within(ROOT, os.environ.get("ATLAS_DATA", "data"))


def data_path(rel):
    return within(data_dir(), rel)


def atomic(path, content, *, mode=None, create_parents=True):
    with atomic_writer(path, mode=mode, create_parents=create_parents) as stream:
        stream.write(content)


@contextlib.contextmanager
def atomic_writer(path, *, mode=None, create_parents=True):
    if create_parents:
        path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name("." + uid("save"))
    try:
        with temp.open("xb") as stream:
            yield stream
            if mode is not None:
                os.fchmod(stream.fileno(), mode)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


class Connection(sqlite3.Connection):
    file_journal = None
    wake_worker = False


def connect():
    c = sqlite3.connect(
        data_path("atlas.sqlite"), timeout=20, isolation_level=None, factory=Connection
    )
    c.row_factory = sqlite3.Row
    c.execute("PRAGMA foreign_keys=ON")
    return c


in_transaction = contextvars.ContextVar("atlas_connection", default=None)


@contextlib.contextmanager
def db(write=False):
    inherited = in_transaction.get()
    if inherited is not None:
        yield inherited
        return
    c = connect()
    try:
        if write:
            c.execute("BEGIN IMMEDIATE")
        yield c
        if write:
            c.commit()
            if c.file_journal:
                from .journal import finish

                finish(c.file_journal, True, c)
            if c.wake_worker:
                from .worker_wakeup import notify

                notify()
    except BaseException:
        if write:
            c.rollback()
            if c.file_journal:
                from .journal import finish

                finish(c.file_journal, False, c)
        raise
    finally:
        c.close()


def initialize():
    import fcntl

    directory = data_path("runtime")
    directory.mkdir(parents=True, exist_ok=True)
    with (directory / "migration.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        _initialize()


def _initialize():
    root = data_dir()
    for d in [
        "assets",
        "notes",
        "projects",
        "extracted",
        "indexes",
        "cache",
        "backups",
        "runtime",
        "builds",
    ]:
        within(root, d).mkdir(parents=True, exist_ok=True)
    with db() as c:
        c.execute("PRAGMA journal_mode=WAL")
        version = c.execute("PRAGMA user_version").fetchone()[0]
        migrations = sorted((RESOURCES / "migrations").glob("*.sql"))
        require(version <= len(migrations), "数据库来自更新版本", 409)
        if 0 < version < len(migrations):
            from .archives import backup

            backup("full")
        for i, path in enumerate(migrations, 1):
            if i > version:
                c.executescript(
                    "BEGIN IMMEDIATE;\n"
                    + path.read_text()
                    + f"\nPRAGMA user_version={i}; COMMIT;"
                )
    with db(True) as c:
        from .journal import recover
        from . import approval_memory, task_retention

        task_retention.install(c)
        approval_memory.upgrade_saved_actions(c)
        recover(c)
        from . import catalog

        catalog.seed(c)
        if setting(c, "initialized", False):
            return
        set_setting(c, "initialized", True)


def setting(c, k, default=None):
    r = c.execute("SELECT value FROM settings WHERE key=?", (k,)).fetchone()
    return json.loads(r[0]) if r else default


def soft_delete(c, obj, rev):
    require(rev == obj["rev"], "修订已变化", 409)
    c.execute("UPDATE objects SET deleted=1,rev=rev+1 WHERE id=?", (obj["id"],))
    return audit(c, "object", obj["id"], obj, get(c, obj["id"], deleted=True))


def preferences(c):
    values = setting(c, "preferences", {})
    if values.get("custom_themes"):
        from .themes import upgrade_legacy
        upgrade_legacy(values)
    return {**values, "language": "zh" if values.get("language") == "zh" else "en"}


def set_setting(c, k, v):
    c.execute("INSERT OR REPLACE INTO settings VALUES(?,?)", (k, dump(v)))


def get(c, ident, kind=None, deleted=False):
    row = decoded(
        c.execute("SELECT * FROM objects WHERE id=?", (ident,)).fetchone(), "data"
    )
    require(
        row and (deleted or not row["deleted"]) and (not kind or row["kind"] == kind),
        "找不到对象",
        404,
    )
    return row


def list_objects(c, kind=None, limit=200, scope=None):
    sql = "SELECT o.* FROM objects o WHERE o.deleted=0"
    args = []
    if kind:
        sql += " AND o.kind=?"
        args.append(kind)
    if scope:
        sql += " AND (o.id IN (SELECT target FROM edges WHERE source=?) OR o.id IN (SELECT source FROM edges WHERE target=?))"
        args.extend([scope, scope])
    return [
        decoded(x, "data")
        for x in c.execute(sql + " ORDER BY o.updated DESC LIMIT ?", [*args, limit])
    ]


def create(c, kind, title, data=None, ident=None):
    require(
        kind in KINDS and isinstance(title, str) and title.strip(),
        "请填写有效的对象类型与名称",
    )
    require(len(title) <= 2000, "标题过长")
    ident = ident or uid(kind)
    t = now()
    c.execute(
        "INSERT INTO objects VALUES(?,?,?,?,1,0,?,?)",
        (ident, kind, title.strip(), dump(data or {}), t, t),
    )
    index_object(c, ident)
    return get(c, ident)


def update(c, ident, rev, title=None, data=None):
    obj = get(c, ident)
    require(rev == obj["rev"], "对象已有新修订，请刷新比较", 409)
    title = title if title is not None else obj["title"]
    require(isinstance(title, str) and 0 < len(title.strip()) <= 2000, "标题无效")
    c.execute(
        "UPDATE objects SET title=?,data=?,rev=rev+1,updated=? WHERE id=?",
        (title, dump(obj["data"] if data is None else data), now(), ident),
    )
    index_object(c, ident)
    return get(c, ident)


def link(c, source, target, kind, scope="", **attrs):
    origin = get(c, source)
    destination = get(c, target)
    if scope:
        get(c, scope)
    for a in attrs.get("evidence_anchor_ids", []):
        get(c, a, "anchor")
    require(source != target and kind and len(kind) < 100, "无效的关系")
    if kind == "historically_influenced_by":
        require(attrs.get("evidence_anchor_ids"), "历史影响需要来源锚点")
    old = c.execute(
        "SELECT id,data FROM edges WHERE source=? AND target=? AND kind=? AND scope=?",
        (source, target, kind, scope),
    ).fetchone()
    ident = old["id"] if old else uid("edge")
    data = (
        json.loads(old["data"])
        if old
        else {
            "created_by": "user",
            "review_status": "unreviewed",
            "evidence_anchor_ids": [],
            "valid_from": now(),
        }
    )
    data.update(attrs)
    c.execute(
        "INSERT INTO edges VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
        (ident, source, target, kind, scope, dump(data), now()),
    )
    return ident


def edges(c, ident):
    result = [
        decoded(r, "data")
        for r in c.execute(
            """SELECT e.*,a.title source_title,b.title target_title,a.kind source_kind,b.kind target_kind
     FROM edges e JOIN objects a ON a.id=e.source JOIN objects b ON b.id=e.target
     WHERE (e.source=? OR e.target=?) AND a.deleted=0 AND b.deleted=0 ORDER BY e.created""",
            (ident, ident),
        )
    ]
    for edge in result:
        if edge["source_kind"] == "person":
            edge["source_title"] = author_names.display(edge["source_title"])
        if edge["target_kind"] == "person":
            edge["target_title"] = author_names.display(edge["target_title"])
    return result


def graph(c, ident, depth=1):
    nodes = {ident: get(c, ident)}
    frontier = {ident}
    links = {}
    for _ in range(min(3, max(1, depth))):
        more = set()
        for i in frontier:
            for e in edges(c, i):
                if len(nodes) >= 160:
                    break
                links[e["id"]] = e
                for k in [e["source"], e["target"]]:
                    if k not in nodes:
                        nodes[k] = get(c, k)
                        more.add(k)
        frontier = more
    return {"nodes": list(nodes.values()), "edges": list(links.values())}


def tokens(text):
    return re.findall(r"[a-z0-9_]+|[\u3400-\u9fff]", text.casefold())


def indexed_terms(text):
    s = text.casefold()
    return " ".join(
        tokens(
            s
            + " "
            + " ".join(v + " " + k for k, v in ALIASES.items() if k in s or v in s)
        )
    )


LOCAL_DOCUMENT = "atlas-revision:"


def passage_body(c, r):
    """Resolve a local manuscript lazily. The global index only needs its terms."""
    value = r["body"]
    if r["category"] != "document" or not value.startswith(LOCAL_DOCUMENT):
        return value
    key = value[len(LOCAL_DOCUMENT):]
    if not re.fullmatch("[0-9a-f]{64}", key):
        return value
    from . import documents, project_history

    # Only interpret a pointer for a matching, registered local revision.
    if not c.execute("SELECT 1 FROM revisions WHERE owner=? AND name=? AND sha=? AND body=?",
                     (r["object"], r["id"].partition(":")[2], key, project_history.MARKER)).fetchone():
        return value
    return project_history.read(documents.manuscript_folder(c, r["object"]), key).decode(errors="replace")


def passage_row(c, r):
    item = dict(r)
    try:
        item["body"] = passage_body(c, item)
    except (OSError, AtlasError):
        # An offline project must not break search in every other project.
        item["body"] = ""
    return item


def passage(c, pid, owner, body, category, asset=None, page=None, *, revision=None):
    stored = LOCAL_DOCUMENT + revision if revision else body
    old = c.execute("SELECT rowid,* FROM passages WHERE id=?", (pid,)).fetchone()
    if old:
        c.execute(
            "INSERT INTO fts(fts,rowid,terms) VALUES('delete',?,?)",
            (old[0], indexed_terms(passage_body(c, old))),
        )
        c.execute(
            "UPDATE passages SET body=?,object=?,asset=?,page=?,category=? WHERE id=?",
            (stored, owner, asset, page, category, pid),
        )
        row = old[0]
    else:
        row = c.execute(
            "INSERT INTO passages VALUES(?,?,?,?,?,?)",
            (pid, owner, asset, page, stored, category),
        ).lastrowid
    c.execute("INSERT INTO fts(rowid,terms) VALUES(?,?)", (row, indexed_terms(body)))


def remove_passage(c, ident):
    row = c.execute("SELECT rowid,* FROM passages WHERE id=?", (ident,)).fetchone()
    if row:
        c.execute(
            "INSERT INTO fts(fts,rowid,terms) VALUES('delete',?,?)",
            (row[0], indexed_terms(passage_body(c, row))),
        )
        c.execute("DELETE FROM passages WHERE id=?", (ident,))
        c.execute("DELETE FROM embeddings WHERE passage=?", (ident,))


def index_object(c, ident):
    obj = get(c, ident)
    d = obj["data"]
    fields = [obj["title"]] + [
        str(d[k])
        for k in (
            "abstract",
            "authors",
            "keywords",
            "tags",
            "body",
            "goal",
            "prompt",
            "conditions",
            "symbols",
            "aliases",
            "citekey",
            "question",
            "equation",
            "rows",
            "conventions",
        )
        if k in d
    ]
    passage(c, ident, ident, "\n".join(fields), "metadata")


def fts_expression(query):
    return " AND ".join(f'"{part}"' for part in tokens(query)[:32])


def search(c, query, scope=None, kinds=None, limit=50):
    expr = fts_expression(query)
    if not expr:
        return []
    sql = """SELECT p.*,o.title,o.kind,o.data,bm25(fts) AS rank FROM fts
     JOIN passages p ON p.rowid=fts.rowid JOIN objects o ON o.id=p.object WHERE fts MATCH ? AND o.deleted=0"""
    args = [expr]
    if scope is not None:
        if not scope:
            return []
        sql += " AND o.id IN (" + ",".join("?" for _ in scope) + ")"
        args += list(scope)
    if kinds:
        sql += " AND o.kind IN (" + ",".join("?" for _ in kinds) + ")"
        args += list(kinds)
    return [
        decoded(passage_row(c, r), "data")
        for r in c.execute(sql + " ORDER BY rank LIMIT ?", [*args, limit])
    ]


def audit(
    c, kind, scope, before, after, diff="", actor="user", run=None, status="applied"
):
    ident = uid("change")
    c.execute(
        "INSERT INTO changes VALUES(?,?,?,?,?,?,?,?,?,?)",
        (
            ident,
            kind,
            scope,
            dump(before),
            dump(after),
            diff,
            actor,
            run,
            status,
            now(),
        ),
    )
    return ident
