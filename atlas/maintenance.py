import json
import math

from .store import db, data_path, dump, get, now, passage_row, require, sha, update


def rebuild(check=lambda *a: None):
    from . import documents, formats, library
    from .store import index_object, passage
    from . import project_history

    with db(True) as c:
        check(c)
        c.execute("INSERT INTO fts(fts) VALUES('delete-all')")
        c.execute("DELETE FROM passages")
        c.execute("DELETE FROM embeddings")
        for r in c.execute("SELECT id FROM objects WHERE deleted=0").fetchall():
            index_object(c, r[0])
        for f in c.execute(
            "SELECT f.owner,f.name,r.body,r.sha FROM files f JOIN revisions r ON r.owner=f.owner AND r.name=f.name AND r.rev=f.rev JOIN objects o ON o.id=f.owner WHERE o.deleted=0"
        ):
            if f["name"].lower().endswith(tuple(documents.TEXT)):
                passage(
                    c,
                    f["owner"] + ":" + f["name"],
                    f["owner"],
                    documents.revision_bytes(c, f["owner"], f).decode(errors="replace"),
                    "document",
                    revision=f["sha"] if f["body"] == project_history.MARKER else None,
                )
        assets = [dict(row) for row in c.execute(
            "SELECT a.*,v.work,v.label FROM assets a JOIN versions v ON v.id=a.version"
        )]
    failures = []
    for original in assets:
        aid = original["id"]
        with db() as c:
            check(c)
        try:
            # Extraction can take minutes on a large PDF. Chat needs the writer
            # only for short commits while the immutable original is being read.
            parts = formats.sections(original, library.asset_bytes(original))
            with db(True) as c:
                check(c)
                current = library.asset(c, aid)
                if current["sha"] == original["sha"]:
                    formats.index(c, current, parts)
        except Exception as e:
            with db(True) as c:
                check(c)
                c.execute(
                    "UPDATE assets SET state='failed',error=? WHERE id=? AND sha=?",
                    (str(e)[:500], aid, original["sha"]),
                )
                failures.append(aid)
    with db() as c:
        count = c.execute("SELECT count(*) FROM passages").fetchone()[0]
    return {"passages": count, "failed_assets": failures}


def locate_notes(c):
    import re

    folder = data_path("notes")
    for path in folder.rglob("*"):
        if (
            not path.is_file()
            or path.is_symlink()
            or path.suffix not in (".md", ".tex")
        ):
            continue
        with path.open("rb") as f:
            head = f.read(2048).decode(errors="replace")
        found = re.search(r"(?m)^(?:id: |% atlas-id: )([a-z]+_[0-9a-f]{20})$", head)
        if not found:
            continue
        owner = found[1]
        old = c.execute(
            "SELECT path FROM note_locations WHERE owner=?", (owner,)
        ).fetchone()
        if not c.execute("SELECT 1 FROM files WHERE owner=?", (owner,)).fetchone():
            continue
        if not old or not (folder / old[0]).exists():
            c.execute(
                "INSERT OR REPLACE INTO note_locations VALUES(?,?)",
                (owner, path.relative_to(folder).as_posix()),
            )


def poll_changes():
    from .documents import scan
    from .jobs import enqueue

    with db(True) as c:
        locate_notes(c)
        owners = [
            r[0]
            for r in c.execute(
                "SELECT DISTINCT f.owner FROM files f JOIN objects o ON o.id=f.owner WHERE o.deleted=0"
            )
        ]
    for owner in owners:
        with db(True) as c:
            scan(c, owner)
    with db(True) as c:
        for rule in c.execute(
            "SELECT id,data FROM objects WHERE kind='rule' AND deleted=0"
        ).fetchall():
            d = json.loads(rule["data"])
            if not d.get("enabled") or d.get("next_at", 0) > now():
                continue
            if d.get("type") == "discovery":
                for provider in d.get("providers", []):
                    enqueue(
                        c,
                        "discover",
                        {"query": d["query"], "provider": provider},
                        scope=d.get("scope"),
                    )
            elif d.get("type") == "organize":
                from .library import organize
                from .store import search

                rows = search(c, d["query"], kinds=["work"], limit=50)
                items = [
                    {
                        "id": w,
                        "tags": d.get("tags", []),
                        "reason": "已启用规则 · " + d["query"],
                    }
                    for w in dict.fromkeys(x["object"] for x in rows)
                ]
                if items:
                    organize(c, items, d.get("scope", ""), "policy")
            d["next_at"] = now() + max(3600, d.get("interval", 86400))
            update(c, rule["id"], get(c, rule["id"])["rev"], data=d)


def embed(p, check):
    from .io_wait import post_json

    model = p["model"]
    require(isinstance(model, str) and 0 < len(model) < 160, "模型名无效")
    with db() as c:
        rows = [passage_row(c, r) for r in c.execute("SELECT id,body,category,object FROM passages")]
    total = 0
    for off in range(0, len(rows), 20):
        check()
        batch = rows[off : off + 20]
        texts = [r["body"][:6000] or " " for r in batch]
        response = post_json(
            "http://127.0.0.1:11434/api/embed", {"model": model, "input": texts}, check
        )
        require(response.is_success, "本机 Ollama embedding 调用失败")
        vectors = response.json()["embeddings"]
        require(len(vectors) == len(texts), "向量批次大小不一致")
        with db(True) as c:
            check(c)
            for row, vec in zip(batch, vectors):
                space = dump(["ollama", model, len(vec), 1])
                c.execute(
                    "INSERT OR REPLACE INTO embeddings VALUES(?,?,?,?)",
                    (row["id"], space, sha(row["body"].encode()), dump(vec)),
                )
                total += 1
    return {"indexed": total, "model": model}


def semantic(c, q, model, scope=None):
    from .io_wait import post_json

    r = post_json("http://127.0.0.1:11434/api/embed", {"model": model, "input": q})
    require(r.is_success, "语义检索后端不可用")
    vector = r.json()["embeddings"][0]
    space = dump(["ollama", model, len(vector), 1])
    matches = []
    for row in c.execute(
        "SELECT p.*,o.kind,o.title,o.deleted,e.hash,e.vector FROM embeddings e JOIN passages p ON p.id=e.passage JOIN objects o ON o.id=p.object WHERE space=? AND o.deleted=0",
        (space,),
    ):
        if scope is not None and row["object"] not in scope:
            continue
        row = passage_row(c, row)
        if sha(row["body"].encode()) != row["hash"]:
            continue
        v = json.loads(row["vector"])
        scale = math.sqrt(sum(x * x for x in v) * sum(x * x for x in vector))
        matches.append(
            (
                {
                    k: row[k]
                    for k in (
                        "id",
                        "object",
                        "page",
                        "body",
                        "asset",
                        "kind",
                        "title",
                        "category",
                    )
                },
                sum(a * b for a, b in zip(v, vector)) / scale if scale else 0,
            )
        )
    return [r for r, _ in sorted(matches, key=lambda k: -k[1])[:40]]
