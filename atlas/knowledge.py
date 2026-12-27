"""Interest coverage, explanatory reading priorities, identity and source review."""

from __future__ import annotations

import json

from . import author_names
from .store import (
    audit,
    create,
    edges,
    get,
    link,
    list_objects,
    now,
    require,
    search,
    setting,
    uid,
    update,
)


def recommend(c, scope="", limit=30):
    if scope:
        get(c, scope)
    n = min(max(limit, 1), 100)
    preferences = setting(c, "preferences", {})
    weights = {
        "relevance": 4,
        "reuse": 2,
        "learning_fit": 1,
        "blocking": 5,
        **preferences.get("weights", {}),
    }
    topics = [
        x
        for x in list_objects(c, "topic")
        if x["data"].get("enabled", True) and x["data"].get("level") != "muted"
    ]
    scoped = (
        {e["target"] if e["source"] == scope else e["source"] for e in edges(c, scope)}
        if scope
        else set()
    )
    feedback = [
        dict(f) for f in c.execute("SELECT * FROM feedback ORDER BY created DESC")
    ]
    main = []
    explore = []
    coverage = {
        x["id"]: {"topic": x["title"], "works": 0, "abstracts": 0, "files": 0}
        for x in topics
    }
    for w in list_objects(c, "work", 10000):
        d = w["data"]
        org = d.get("organization", {}).get(scope, {})
        if d.get("reading") == "completed" or d.get("library_state") == "archived":
            continue
        if any(
            f["work"] == w["id"]
            and (
                f["choice"] == "defer"
                and now() - f["created"] < 7 * 86400
                or f["choice"] == "irrelevant"
                and f["scope"] == scope
            )
            for f in feedback
        ):
            continue
        text = " ".join(
            [
                w["title"],
                str(d.get("abstract", "")),
                " ".join(d.get("tags", [])),
                str(org.get("auto_tags", [])),
            ]
        ).casefold()
        matches = [
            x
            for x in topics
            if any(
                t.strip().casefold() in text
                for t in [x["title"], *str(x["data"].get("keywords", "")).split(",")]
                if t.strip()
            )
        ]
        asset = c.execute(
            "SELECT 1 FROM assets a JOIN versions v ON v.id=a.version WHERE v.work=? AND a.state IN ('verified','indexed') LIMIT 1",
            (w["id"],),
        ).fetchone()
        for m in matches:
            item = coverage[m["id"]]
            item["works"] += 1
            item["abstracts"] += bool(d.get("abstract"))
            item["files"] += bool(asset)
        scores = {**org.get("scores", {}), **d.get("user_scores", {}).get(scope, {})}
        reasons = []
        rank = 0
        for dim in ("relevance", "reuse", "learning_fit"):
            if scores.get(dim) is not None:
                val = int(scores[dim])
                rank += val * float(weights[dim])
                reasons.append({"dimension": dim, "value": val, "weight": weights[dim]})
        if org.get("blocking"):
            rank += weights["blocking"]
            reasons.append({"dimension": "blocking", "weight": weights["blocking"]})
        rank += sum(float(m["data"].get("priority", 3)) for m in matches)
        if matches:
            reasons.append({"topics": [m["title"] for m in matches]})
        if org.get("position"):
            rank += 1 / max(1, org["position"])
            reasons.append({"queue": org["position"]})
        rec = {
            "work": w,
            "rank": round(rank, 3),
            "reasons": reasons or [{"source": "馆藏收件箱"}],
            "scope": scope,
            "has_fulltext": bool(asset),
            "topics": [x["id"] for x in matches],
        }
        (
            main
            if w["id"] in scoped
            or org
            or any(
                x["data"]["level"] in ("active_research", "active_learning")
                for x in matches
            )
            else explore
        ).append(rec)
    main.sort(key=lambda x: -x["rank"])
    explore.sort(key=lambda x: -x["rank"])
    quota = round(n * preferences.get("exploration", 20) / 100)
    out = main[: max(0, n - quota)] + explore[:quota]
    taken = {r["work"]["id"] for r in out}
    out.extend(
        x for x in main + explore if len(out) < n and x["work"]["id"] not in taken
    )
    latest = [
        {
            "provider": r["provider"],
            "query": r["query"],
            "status": r["status"],
            "count": r["n"] or 0,
            "error": r["error"],
        }
        for r in c.execute(
            "SELECT json_extract(payload,'$.provider') provider,json_extract(payload,'$.query') query,status,json_array_length(result) n,error FROM jobs WHERE kind='discover' ORDER BY created DESC LIMIT 20"
        )
    ]
    return {
        "items": out[:n],
        "coverage": list(coverage.values()),
        "sources": latest,
        "exploration_percent": preferences.get("exploration", 20),
    }


def feedback(c, p):
    w = get(c, p["work_id"], "work")
    choice = p["choice"]
    require(choice in ("irrelevant", "defer", "mute_topic", "useful"), "反馈类型无效")
    scope = p.get("scope", "")
    topic = p.get("topic")
    if scope:
        get(c, scope)
    if choice == "mute_topic":
        t = get(c, topic, "topic")
        update(
            c, topic, t["rev"], data={**t["data"], "level": "muted", "enabled": False}
        )
    ident = uid("feedback")
    c.execute(
        "INSERT INTO feedback VALUES(?,?,?,?,?,?,?)",
        (ident, w["id"], scope, topic, choice, p.get("reason", ""), now()),
    )
    return {"id": ident, "scope": scope, "choice": choice}


def personal_scores(c, work, p):
    w = get(c, work, "work")
    d = w["data"]
    scope = p.get("scope", "")
    if scope:
        get(c, scope)
    vals = p["scores"]
    from .library import DIMS

    require(
        all(
            k in DIMS and (v is None or type(v) is int and 1 <= v <= 5)
            for k, v in vals.items()
        ),
        "人工评分范围 1–5 或未知",
    )
    data = {
        **d,
        "user_scores": {**d.get("user_scores", {}), scope: vals},
        "user_score_reasons": {
            **d.get("user_score_reasons", {}),
            scope: p.get("reason", ""),
        },
    }
    after = update(c, work, p["rev"], data=data)
    return {"work": after, "change_id": audit(c, "object", work, w, after)}


def author_search(q):
    from .connectors import fetch

    raw, _ = fetch("https://inspirehep.net/api/authors", {"q": q, "size": 12})
    result = []
    for hit in json.loads(raw)["hits"]["hits"]:
        m = hit["metadata"]
        result.append(
            {
                "inspire": str(hit["id"]),
                "name": m.get("name", {}).get("value", ""),
                "ids": m.get("ids", []),
                "affiliations": [p.get("institution") for p in m.get("positions", [])],
                "confirmed": False,
            }
        )
    return result


def claim_author(c, p):
    person = get(c, p["person"], "person")
    identity = p["identity"].strip()
    require(identity and p.get("confirmed") is True, "请明确核对作者标识")
    d = {
        **person["data"],
        "confirmed": True,
        "confirmed_identity": identity,
        "confirmed_by": "user",
        "followed": p.get("followed", True),
    }
    after = update(c, person["id"], p["rev"], data=d)
    for ident in p.get("works", []):
        w = get(c, ident, "work")
        link(
            c,
            person["id"],
            ident,
            "authored",
            review_status="confirmed",
            human_confirmed=True,
        )
        update(
            c, ident, w["rev"], data={**w["data"], "confirmed_authorship": person["id"]}
        )
    return after


def author_detail(c, ident):
    p = author_names.present(get(c, ident, "person"))
    works = [
        r["target"]
        for r in edges(c, ident)
        if r["source"] == ident and r["kind"] == "authored"
    ]
    coauthors = {
        r["source"]: r["source_title"]
        for w in works
        for r in edges(c, w)
        if r["kind"] == "authored" and r["source"] != ident
    }
    return {"person": p, "works": [author_names.present(get(c, w)) for w in works], "coauthors": coauthors}


def source_changed(c, wid, why, provider):
    related = [
        e["source"] if e["target"] == wid else e["target"]
        for e in edges(c, wid)
        if e["kind"] not in ("authored", "candidate", "references")
    ]
    for ident in list(related):
        if get(c, ident)["kind"] == "anchor":
            related.extend(e["source"] for e in edges(c, ident) if e["target"] == ident)
    if related:
        notice = create(
            c,
            "suggestion",
            "Source update · " + get(c, wid)["title"][:80],
            {
                "type": "source_review",
                "status": "proposed",
                "provider": provider,
                "reason": why,
                "affected": list(dict.fromkeys(related)),
                "detected_at": now(),
            },
        )
        link(c, notice["id"], wid, "reviews")
        for other in set(related):
            link(c, notice["id"], other, "affects")


def suggestion(c, ident, p):
    obj = get(c, ident, "suggestion")
    status = p["status"]
    require(status in ("accepted", "edited", "dismissed", "superseded"), "建议状态无效")
    return update(
        c,
        ident,
        p["rev"],
        data={
            **obj["data"],
            "status": status,
            "acceptance_actor": "user",
            "human_confirmed": p.get("human_confirmed", False),
            "review_note": p.get("body", ""),
        },
    )


def collection_members(c, ident):
    o = get(c, ident, "collection")
    if o["data"].get("query"):
        matches = search(c, o["data"]["query"], kinds=["work"], limit=500)
        return [get(c, wid) for wid in dict.fromkeys(r["object"] for r in matches)]
    return [
        w
        for w in list_objects(c, "work", 10000)
        if any(e["source"] == ident or e["target"] == ident for e in edges(c, w["id"]))
        or any(
            o["title"] in x.get("groups", [])
            for x in w["data"].get("organization", {}).values()
        )
    ]
