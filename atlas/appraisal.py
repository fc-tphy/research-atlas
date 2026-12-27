"""Versioned, evidence-bound paper summaries and recoverable import analysis."""

import json
import re
from . import catalog, paper_review, pdf_navigation, review_language, review_reading
from .store import audit, decoded, dump, get, now, preferences, require, sha, update

PROMPT_VERSION = "paper-review-4"
DIMS = ("relevance", "reliability", "reuse", "learning_fit")
FIELDS = review_language.FIELDS
def validate_rating(p):
    scores = p.get("scores", {})
    require(
        isinstance(scores, dict)
        and all(
            k in DIMS and (v is None or type(v) is int and 1 <= v <= 5)
            for k, v in scores.items()
        ),
        "分项评价须为 1–5 或未知",
    )
    priority = p.get("priority")
    require(
        priority is None or type(priority) is int and 1 <= priority <= 5,
        "优先级须为 1–5 或未知",
    )
    return {
        "priority": priority,
        "scores": {k: scores.get(k) for k in DIMS},
        "reason": str(p.get("reason", ""))[:2000],
        "role": str(p.get("role", ""))[:180],
    }


def lane(c, w, v, scope):
    return decoded(
        c.execute(
            "SELECT * FROM literature_jobs WHERE work=? AND version=? AND scope=?",
            (w, v, scope),
        ).fetchone(),
        "data",
    )


def schedule(c, w, v, scope="", retry=False, *, manual=False):
    from . import formats, jobs

    obj = get(c, w, "work")
    d = obj["data"]
    require(
        c.execute("SELECT 1 FROM versions WHERE id=? AND work=?", (v, w)).fetchone(),
        "分析版本与文献不匹配",
    )
    target = get(c, scope) if scope else {}
    policy = d.get("analysis_policy", "local")
    assets = [
        list(r)
        for r in c.execute(
            "SELECT id,sha,state,pages FROM assets WHERE version=? ORDER BY id", (v,)
        )
    ]
    evidence = c.execute(
        "SELECT count(*),coalesce(sum(length(body)),0) FROM passages WHERE asset IN (SELECT id FROM assets WHERE version=?) AND trim(body)!=''",
        (v,),
    ).fetchone()
    key = sha(
        dump(
            [
                w,
                v,
                scope,
                target.get("rev"),
                obj["title"],
                d.get("abstract"),
                policy,
                assets,
                list(evidence),
                formats.VERSION,
                PROMPT_VERSION,
                paper_review.rubric_digest(),
            ]
        ).encode()
    )
    old = lane(c, w, v, scope)
    from .ai_permissions import defaults
    manual = manual or bool(old and old["data"].get("manual") and old["data"]["status"] in ("queued","waiting_parse","waiting_original"))
    if not manual and not defaults(c)["automatic_analysis"]:
        return old["data"] if old else {"status":"off"}
    if old and (
        (old["input_key"] == key and not retry)
        or (old["data"]["status"] in ("paused", "withdrawn") and not retry)
    ):
        return old["data"]
    if old and old["run"]:
        r = c.execute(
            "SELECT id FROM jobs WHERE idem=?", ("agent:" + old["run"],)
        ).fetchone()
        if r:
            jobs.cancel(c, r[0])
    generation = 1 + (old or {}).get("data", {}).get("generation", 0)
    payload = {
        "work": w,
        "version": v,
        "scope": scope,
        "key": key,
        "manual": manual,
        "generation": generation,
    }
    jid = jobs.enqueue(c, "literature", payload, f"lit:{key}:{generation}", scope)
    data = {
        "status": "queued",
        "policy": policy,
        "generation": generation,
        "job_id": jid,
        "stage": "identity",
        "manual": manual,
        "updated": now(),
    }
    continuing = old and old["input_key"] == key and old["data"]["status"] in (
        "waiting_model", "failed", "paused", "analyzing", "queued"
    )
    data["reading_session"] = ((old["data"].get("reading_session") if continuing else None)
                               or f"{key}:{generation}")
    if (
        old
        and old["data"].get("batch_id")
        and (not retry or old["data"]["status"] == "waiting_original")
    ):
        data["batch_id"] = old["data"]["batch_id"]
    c.execute(
        "INSERT OR REPLACE INTO literature_jobs VALUES(?,?,?,?,?,NULL)",
        (w, v, scope, key, dump(data)),
    )
    catalog.bump(c)
    return data


def save_lane(c, row, data, run=None):
    c.execute(
        "UPDATE literature_jobs SET data=?,run=? WHERE work=? AND version=? AND scope=?",
        (
            dump({**data, "updated": now()}),
            run,
            row["work"],
            row["version"],
            row["scope"],
        ),
    )
    catalog.bump(c)


def commit(c, row, card, actor, run=None):
    from . import directories

    w, v, scope = row["work"], row["version"], row["scope"]
    d = get(c, w)["data"]
    edits = []

    def patch(addr, value, view="framework"):
        old = directories.read(c, addr)
        if value != old:
            directories.write(c, addr, value, view)
            edits.append({"address": addr, "before": old, "after": value})

    locks = d.get("locked", [])
    cardaddr = ["rating", w, v, scope, actor]
    old = directories.read(c, cardaddr)
    for field in locks + old.get("locked", []):
        if field in card:
            if field in old:
                card[field] = old[field]
            else:
                card.pop(field)
    if "tags" in card:
        card["tags"] = [
            t for t in card["tags"] if t["name"] not in d.get("rejected_tags", [])
        ]
    patch(cardaddr, card)
    text = " ".join(
        [
            get(c, w)["title"],
            d.get("abstract", ""),
            *[t["name"] for t in card.get("tags", [])],
        ]
    ).casefold()
    available = {
        r[0]: json.loads(r[1])
        for r in c.execute("SELECT id,data FROM library_concepts")
    }
    codes = {
        r[0]
        for r in c.execute(
            "SELECT code FROM library_assertions WHERE work=? AND version=? AND origin='observed'",
            (w, v),
        )
    }

    language = preferences(c)["language"]

    def ensure(term):
        entry = available[term]
        nid = "concept_" + term
        existing = c.execute("SELECT json_extract(data,'$.deleted') FROM library_nodes WHERE id=?", (nid,)).fetchone()
        if existing:
            return None if existing[0] else nid
        parent = None
        if entry.get("parent") in available:
            parent = ensure(entry["parent"])
            if not parent:
                return None
        title = entry.get(language) or entry["en"] or entry["zh"]
        return catalog.seed_node(c, nid, "framework", title, parent, concept=term)

    framework_exists = c.execute("SELECT 1 FROM library_views WHERE id='framework'").fetchone()
    for term, entry in (available.items() if framework_exists else ()):
        aliases = [entry["zh"], entry["en"], *entry["aliases"]]
        match = next((x for x in aliases if x and x.casefold() in text), None)
        mapped = sorted(codes.intersection(entry["mapping"]))
        if entry.get("parent") and not match:
            mapped = []
        if not match and not mapped:
            continue
        if term in d.get("rejected_tags", []) or entry["zh"] in d.get(
            "rejected_tags", []
        ):
            continue
        nid = ensure(term)
        if not nid:
            continue
        nd = catalog.node(c, nid)
        if "members" in nd["data"].get("locks", []) or "tags" in locks:
            continue
        addr = ["membership", nid, w, "automatic:" + v + ":" + scope]
        manual = directories.read(c, ["membership", nid, w, "manual"])
        if manual.get("locked") or manual.get("mode") == "exclude":
            continue
        reason = "Matched " + match if match else "Source classification: " + ", ".join(mapped)
        patch(
            ["assertion", w, v, "inferred", term, "taxonomy"],
            {
                "origin": "inferred",
                "reason": reason,
                "concept": term,
                "scheme_version": entry["scheme_version"],
            },
        )
        patch(addr, {"mode": "include", "reason": reason, "default_version": v})
    if scope:
        catalog.synchronize_contexts(c)
        owner = catalog.key("node", scope)
        if c.execute("SELECT 1 FROM library_nodes WHERE id=? AND coalesce(json_extract(data,'$.deleted'),0)=0", (owner,)).fetchone():
            manual = directories.read(c, ["membership", owner, w, "manual"])
            if not manual.get("locked") and manual.get("mode") != "exclude":
                patch(
                    ["membership", owner, w, "automatic:" + v + ":" + scope],
                    {
                        "mode": "include",
                        "reason": card.get("reason", ""),
                        "role": card.get("role", ""),
                        "position": 6 - (card.get("priority") or 1),
                        "default_version": v,
                    },
                )
    cid = (
        audit(c, "directory", "framework", [], edits, actor=actor, run=run)
        if edits
        else None
    )
    batch_id = row["data"].get("batch_id")
    if cid and batch_id:
        directories.active(c, batch_id)
        c.execute("INSERT INTO catalog_batch_changes VALUES(?,?)", (batch_id, cid))
    return cid


def slices(c, asset):
    if not asset:
        return [], 0
    rows = c.execute(
        "SELECT id,page,body FROM passages WHERE asset=? AND trim(body)!='' ORDER BY page,rowid",
        (asset,),
    ).fetchall()
    # Spread a bounded reading budget across the entire document, including its end.
    n = min(60, len(rows))
    idx = sorted({round(i * (len(rows) - 1) / max(1, n - 1)) for i in range(n)})
    return [dict(rows[i]) for i in idx], len(rows)


def process(c, p):
    from . import assistant

    row = lane(c, p["work"], p["version"], p["scope"])
    if (
        not row
        or row["input_key"] != p["key"]
        or row["data"]["generation"] != p["generation"]
        or row["data"]["status"] != "queued"
    ):
        return {"stale": True}
    w, v, scope = row["work"], row["version"], row["scope"]
    obj = get(c, w)
    d = obj["data"]
    policy = row["data"]["policy"]
    asset_row = c.execute(
        """SELECT a.* FROM assets a WHERE version=? ORDER BY (id=?) DESC,(lower(filename) LIKE '%.pdf') DESC,(state='indexed') DESC,rowid LIMIT 1""",
        (v, d.get("preferred_asset", "")),
    ).fetchone()
    if (policy == "full" and asset_row and asset_row["state"] == "indexed"
            and asset_row["filename"].lower().endswith(".pdf") and c.execute(
                """SELECT 1 FROM extraction_sections WHERE asset=?
                   AND json_type(data,'$.needs_ocr') IS NULL LIMIT 1""", (asset_row["id"],)
            ).fetchone()):
        from .jobs import enqueue
        enqueue(c, "parse", {"asset": asset_row["id"]}, "reading-text-v3:" + asset_row["id"])
    waiting_original = (
        not asset_row
        and policy == "full"
        and c.execute(
            """SELECT 1 FROM jobs WHERE kind='download' AND scope=? AND json_extract(payload,'$.version')=?
           AND status IN ('queued','running')""",
            (w, v),
        ).fetchone()
    )
    if (
        asset_row
        and policy == "full"
        and c.execute(
            "SELECT 1 FROM jobs WHERE (kind='ocr' OR (kind='parse' AND (?='verified' OR idem LIKE 'reading-text-v3:%'))) AND json_extract(payload,'$.asset')=? AND status IN ('queued','running')",
            (asset_row["state"], asset_row["id"]),
        ).fetchone()
    ):
        save_lane(
            c, row, {**row["data"], "status": "waiting_parse", "stage": "extract"}
        )
        return {"status": "waiting_parse"}
    asset = asset_row["id"] if asset_row else None
    parts = [dict(r) for r in c.execute(
        "SELECT id,page,body FROM passages WHERE asset=? AND trim(body)!='' ORDER BY page,rowid",
        (asset,),
    ) if r["body"].strip()] if policy == "full" and asset else []
    count = len(parts)
    pages = (asset_row["pages"] or 0) if asset_row and policy == "full" else 0
    covered = sorted({x["page"] for x in parts})
    covered_pages = set(covered)
    weak = {r[0] for r in c.execute(
        """SELECT seq FROM extraction_sections WHERE asset=? AND json_extract(data,'$.needs_ocr')=1
           AND json_extract(data,'$.weak_text')=1 AND (coalesce(json_extract(data,'$.optical_preferred'),0)=0
                OR json_extract(data,'$.optical_uncertain')=1)""", (asset,)
    )} if asset and policy == "full" else set()
    gaps = [p + 1 for p in range(pages) if p not in covered_pages or p in weak]
    coverage = {"total": count, "read": 0, "pages": pages, "readable_pages": pages - len(gaps),
                "unreadable_pages": gaps, "awaiting_original": policy == "full" and not asset}
    abstract = d.get("abstract", "")
    evidence = ("excerpts" if gaps else "fulltext") if parts else "abstract" if abstract else "metadata"
    base = {
        "version": v,
        "target": scope,
        "evidence_level": evidence,
        "coverage": coverage,
        "stage": "analysis",
        "parser": "atlas-structure-2",
        "language": "en",
        "prompt_version": PROMPT_VERSION,
        "policy": policy,
    }
    card = {
        **base,
        "actor": "local",
        "summary": abstract or "Bibliographic metadata only",
        "reason": "Source metadata recorded",
        "priority": None,
        "scores": dict.fromkeys(DIMS),
        "tags": [],
        "evidence": [],
    }
    receipt = commit(c, row, card, "local")
    data = {**row["data"], **base, "local_receipt": receipt}
    if waiting_original:
        data.update(status="waiting_original", stage="download")
        save_lane(c, row, data)
        return data
    if policy == "local" or (not abstract and not parts):
        data.update(
            status="local_only" if policy == "local" else "needs_content",
            stage="catalogued",
        )
        save_lane(c, row, data)
        return data
    source = (
        [
            {
                "id": w,
                "page": None,
                "body": abstract,
                "asset": None,
                "category": "metadata",
            }
        ]
        if abstract
        else []
    )
    source.extend({**r, "asset": asset, "category": "fulltext"} for r in parts)
    target = get(c, scope) if scope else None
    template = (
        "textbook"
        if (asset_row and asset_row["filename"].lower().endswith(".epub"))
        or d.get("type") == "book"
        else "review"
        if d.get("type") == "review"
        else "research article"
    )
    data.update(
        template=template,
        sections=covered,
        target_revision=target.get("rev") if target else None,
        rubric_version=paper_review.SCHEMA_VERSION,
    )
    goals = {
        k: target.get("data", {}).get(k)
        for k in ("goal", "question", "conditions", "conventions")
        if target and target.get("data", {}).get(k)
    }
    navigation = pdf_navigation.cached(c, asset_row) if asset and parts and not scope else None
    navigation_prompt = pdf_navigation.model_prompt() if navigation else ""
    reading = {"slot": ":".join((w, v, scope)), "session": row["data"].get("reading_session", row["input_key"]),
               "coverage": coverage, "navigation_prompt": navigation_prompt} if parts else None
    goal = (
        paper_review.generation_prompt()
        + navigation_prompt
        + f"\nTemplate: {template}. For reviews distinguish synthesis from primary evidence. For books do not invent a single publication date or assign paper-quality totals when the rubric is inapplicable."
        + ("\nIn the optional bibliography object, transcribe the article's own title, authors (an ordered list), publication year, journal and original abstract as printed in its front matter. For each available field return {value, evidence:[original passage IDs]}. Keep these values verbatim in their original language. Omit unknown fields and never use a cited article's metadata." if parts else "")
        + "\nExact assessment metadata: " + dump({"work": w, "version": v, "version_label": c.execute("SELECT label FROM versions WHERE id=?", (v,)).fetchone()[0], "scope": scope, "title": obj["title"], "ids": d.get("ids", {}), "year": d.get("year"), "policy": policy, "indexed_passages": count, "unreadable_pages": gaps})
        + "\nConfigured read-only comparison providers: " + dump(paper_review.configured_providers())
        + ("\nGoal details: " + dump(goals) if goals else "")
        + (
            "\nAssessment goal: " + target["title"]
            if target
            else "\nGeneral library review. Academic quality is independent of personal relevance."
        )
    )
    title = "Paper summary and review · " + obj["title"][:48]
    cv = assistant.conversation(c, "literature", "", title=title)
    rr = assistant.submit(
        c,
        {
            "conversation_id": cv,
            "current_object_id": w,
            "catalog_query": {"ids": [w]},
            "prompt": goal,
            "mode": "discuss",
            "version_id": v,
            "external_sources": paper_review.configured_providers(),
            "paper_review": {"version": v, "policy": policy, "asset": asset, "asset_sha": asset_row["sha"] if asset_row else None, "reading": reading},
        },
        analysis_input=source,
    )
    if data.get("manual"):
        c.execute("UPDATE jobs SET payload=json_set(payload,'$.manual',1) WHERE id=?", (rr["job_id"],))
    data.update(status="analyzing", stage="model", model_job=rr["job_id"])
    save_lane(c, row, data, rr["id"])
    return data


def record_original_metadata(c, row, fields, sources, asset):
    """Fill missing catalog fields with text verified against this version's original."""
    from . import library

    if not asset or not isinstance(fields, dict):
        return
    work = get(c, row["work"], "work")
    data = work["data"]
    accepted, evidence = {}, {}
    for key in ("title", "authors", "year", "journal", "abstract"):
        field = fields.get(key)
        if not isinstance(field, dict) or key in data.get("locked", []):
            continue
        if key == "title":
            if data.get("title_origin") not in ("filename", "identifier"):
                continue
        elif data.get(key):
            continue
        ids = field.get("evidence")
        if not isinstance(ids, list) or not ids or not all(isinstance(i, str) for i in ids):
            continue
        refs = [sources.get(i, {}) for i in ids]
        if not all(r.get("asset") == asset and r.get("category") == "fulltext"
                   and r.get("page") in (0, 1) for r in refs):
            continue
        original = "\n".join(r["body"] for r in refs)
        original = re.split(r"(?im)^\s*(?:references|bibliography|参考文献)\s*$", original, maxsplit=1)[0]
        original = " ".join(original.split())
        value = field.get("value")
        values = value if key == "authors" else [value]
        if not isinstance(values, list) or not values or not all(isinstance(v, str) and v.strip() for v in values):
            continue
        values = [" ".join(v.split()) for v in values]
        if not all(v in original for v in values):
            continue
        if (key == "year" and not re.fullmatch(r"\d{4}", values[0])) or (key == "title" and len(values[0]) > 2000):
            continue
        accepted[key] = values if key == "authors" else values[0]
        evidence[key] = ids
    if accepted:
        version = c.execute("SELECT label FROM versions WHERE id=?", (row["version"],)).fetchone()[0]
        record = {"title": work["title"], "title_origin": "filename", **accepted, "version": version}
        if "title" in accepted:
            record["title_origin"] = "original"
        library.import_record(c, record, "original", {"fields": accepted, "evidence": evidence, "asset": asset,
                                                      "version": row["version"]},
                              work["id"], fetch_original=False, schedule_analysis=False)


def response_card(answer):
    decoder = json.JSONDecoder()
    for match in re.finditer(r"\{", answer):
        try:
            card, _ = decoder.raw_decode(answer[match.start():])
        except ValueError:
            continue
        summary = card.get("summary") if isinstance(card, dict) else None
        if isinstance(summary, dict):
            summary = summary.get("en")
        if isinstance(summary, str) and summary.strip():
            return card


def navigation_proposals(c, plan, card):
    proposed = card.get("reader_navigation")
    if isinstance(proposed, list):
        yield from proposed
    if plan:
        for note in review_reading.checkpoint(c, plan)["notes"]:
            yield from note["navigation"]


def finish(c, run, answer):
    row = decoded(
        c.execute("SELECT * FROM literature_jobs WHERE run=?", (run,)).fetchone(),
        "data",
    )
    if not row or row["data"]["status"] != "analyzing":
        return
    data = row["data"]
    if row["scope"] and data.get("target_revision") != get(c, row["scope"])["rev"]:
        save_lane(
            c,
            row,
            {**data, "status": "stale", "error": "目标已更新，正在依照新目标重新评估"},
        )
        schedule(c, row["work"], row["version"], row["scope"], True)
        return
    try:
        card = response_card(answer)
        require(card is not None, "模型返回缺少文献解读")
        translations = review_language.unpack(card)
        snapshot = json.loads(
            c.execute("SELECT snapshot FROM runs WHERE id=?", (run,)).fetchone()[0]
        )
        plan = snapshot.get("paper_review", {}).get("reading")
        if plan:
            require(data["coverage"]["read"] == data["coverage"]["total"], "正文尚未全部送读，分析可继续")
        sources = {r["id"]: r for r in snapshot["passages"][row["work"]]}
        evidence = []
        for e in card.get("evidence", []):
            if not isinstance(e, dict):
                continue
            r = sources.get(e.get("id"))
            quote = e.get("quote")
            if (
                r
                and isinstance(quote, str)
                and quote.strip()
                and " ".join(quote.split()) in " ".join(r["body"].split())
            ):
                evidence.append(
                    {
                        "id": r["id"],
                        "asset_id": r["asset"],
                        "section": r["page"],
                        "quote": quote,
                        "version_id": row["version"],
                    }
                )
        require(evidence, "模型未提供可与原文匹配的引句")
        rating = validate_rating(card)
        if data["evidence_level"] not in ("excerpts", "fulltext"):
            rating["scores"]["reliability"] = None
        if not row["scope"]:
            rating["scores"].update(relevance=None, learning_fit=None)
        source_language = data.get("language", "zh")
        if not translations and data.get("prompt_version") == PROMPT_VERSION:
            source_language = review_language.language({}, review_language.texts(card))
        unknown = "Unknown" if source_language == "en" else "未知"
        fields = {k: str(card.get(k) or unknown)[:5000] for k in FIELDS}
        tags = [
            {
                "name": t["name"][:80],
                "facet": str(
                    t.get(
                        "facet", "Subject" if source_language == "en" else "主题"
                    )
                )[:80],
                "evidence": t.get("evidence"),
            }
            for t in card.get("tags", [])
            if isinstance(t, dict)
            and isinstance(t.get("name"), str)
            and t.get("evidence") in sources
        ]
        out = {
            **fields,
            **rating,
            **{
                k: data[k]
                for k in (
                    "version",
                    "target",
                    "evidence_level",
                    "coverage",
                    "prompt_version",
                    "parser",
                )
            },
            "tags": tags,
            "evidence": evidence,
            "actor": "model",
            "language": source_language,
            "run": run,
            "created": now(),
        }
        if (data.get("prompt_version") in ("paper-review-2", "paper-review-3", PROMPT_VERSION) and not row["scope"]
                and data["evidence_level"] in ("excerpts", "fulltext")):
            require(isinstance(card.get("scientific_review"), dict), "模型未返回学术评分")
        if card.get("scientific_review") is not None:
            review_input = card["scientific_review"]
            require(isinstance(review_input, dict), "科学评价格式无效")
            review_input = dict(review_input)
            supplied_summary = review_input.get("summary")
            brief = supplied_summary if isinstance(supplied_summary, dict) else {}
            review_input["summary"] = {
                "question": brief.get("question") or card.get("question", ""),
                "method": brief.get("method") or card.get("methods", ""),
                "finding": brief.get("finding") or card.get("results", ""),
                "reading_tip": brief.get("reading_tip") or card.get("reading", ""),
            }
            review_sources = {**sources, **snapshot.get("review_evidence", {})}
            out["scientific_review"] = paper_review.normalize(
                review_input, version=row["version"],
                scope=row["scope"], evidence_level=data["evidence_level"],
                sources=review_sources,
            )
            if data.get("coverage", {}).get("unreadable_pages"):
                for name in ("quality_pub", "quality_now", "credibility"):
                    table = out["scientific_review"][name]
                    if table["score"] is not None:
                        table["provisional"] = True
        chapters = []
        for chapter in card.get("chapter_notes", []):
            if (
                isinstance(chapter, dict)
                and chapter.get("evidence") in sources
                and sources[chapter["evidence"]]["page"] == chapter.get("section")
            ):
                chapters.append(
                    {k: chapter.get(k) for k in ("section", "summary", "evidence")}
                )
        model = c.execute(
            "SELECT data FROM events WHERE run=? AND type='model' ORDER BY rowid DESC LIMIT 1",
            (run,),
        ).fetchone()
        out.update(
            {
                k: data.get(k)
                for k in ("template", "sections", "target_revision", "rubric_version")
            },
            model=json.loads(model[0]) if model else {},
            chapter_notes=chapters,
            score_reasons={
                k: str((card.get("score_reasons") or {}).get(k, "No separate reason provided" if out["language"] == "en" else "未提供独立理由"))
                for k in DIMS
            },
        )
        if data.get("policy") == "full" and not row["scope"]:
            aid = snapshot.get("paper_review", {}).get("asset")
            record_original_metadata(c, row, card.get("bibliography"), sources, aid)
            proposed = list(navigation_proposals(c, plan, card))
            if aid and proposed:
                from .library import asset
                original = asset(c, aid)
                if (original["sha"] == snapshot["paper_review"].get("asset_sha") and
                        get(c, row["work"])["data"].get("analysis_policy") == "full"):
                    pdf_navigation.apply_model(c, original, proposed)
        if translations:
            out["prose_translations"] = {"zh": {s: translations[s] for s in review_language.texts(out) if s in translations}}
        receipt = commit(c, row, out, "model", run)
        if plan:
            c.execute("DELETE FROM settings WHERE key=?", (review_reading.checkpoint_key(plan),))
        pending_original = data["policy"] == "full" and data["evidence_level"] == "abstract"
        save_lane(
            c,
            row,
            {**data, "status": "awaiting_fulltext" if pending_original else "completed", "stage": "placement", "receipt": receipt},
            run,
        )
        if data.get("prompt_version") == PROMPT_VERSION and review_language.permitted(c, row["work"], out):
            review_language.start(c, row["work"], row["version"], row["scope"])
    except (ValueError, TypeError, KeyError, AttributeError) as exc:
        failure(c, run, "文献解读校验失败：" + str(exc))
    except Exception as exc:
        from .store import AtlasError

        if not isinstance(exc, AtlasError):
            raise
        failure(c, run, str(exc))


def failure(c, run, error):
    if not catalog.has_schema(c):
        return
    row = decoded(
        c.execute("SELECT * FROM literature_jobs WHERE run=?", (run,)).fetchone(),
        "data",
    )
    if row and row["data"]["status"] == "analyzing":
        save_lane(
            c,
            row,
            {**row["data"], "status": "waiting_model", "error": str(error or "")[:900]},
            run,
        )


def control(c, w, v, scope, p):
    from . import actions, jobs

    obj = get(c, w, "work")
    row = lane(c, w, v, scope)
    op = p.get("op")
    if op == "translate":
        return review_language.start(c, w, v, scope)
    if op in ("pause", "withdraw"):
        require(row, "尚无可暂停的分析")
        data = row["data"]
        save_lane(
            c,
            row,
            {
                **data,
                "generation": data["generation"] + 1,
                "status": "paused" if op == "pause" else "withdrawn",
            },
        )
        for jid in (data.get("job_id"), data.get("model_job")):
            if jid:
                jobs.cancel(c, jid)
        conflicts = []
        if op == "withdraw":
            for cid in (data.get("receipt"), data.get("local_receipt")):
                if cid:
                    c.execute("SAVEPOINT undo_card")
                    try:
                        actions.undo(c, cid)
                    except Exception as exc:
                        c.execute("ROLLBACK TO undo_card")
                        conflicts.append(str(exc))
                    c.execute("RELEASE undo_card")
        return {"status": op, "conflicts": conflicts}
    require(op in ("retry", "policy", "analyze"), "未知分析操作")
    if "policy" in p:
        require(p["policy"] in ("local", "abstract", "full"), "未知资料授权")
        update(c, w, obj["rev"], data={**obj["data"], "analysis_policy": p["policy"]})
    if op == "retry" and row and row["data"]["status"] == "withdrawn":
        require(False, "已撤销的任务不能重试，请重新发起分析", 409)
    return schedule(c, w, v, scope, True, manual=op != "policy")


def pause_out_of_scope(c, work, policy):
    """A narrower source grant also applies to analysis still waiting to use it."""
    allowed = {"local": {"local"}, "abstract": {"local", "abstract"}, "full": {"local", "abstract", "full"}}
    rows = c.execute(
        """SELECT version,scope,json_extract(data,'$.policy') granted FROM literature_jobs
           WHERE work=? AND json_extract(data,'$.status') IN
           ('queued','analyzing','waiting_parse','waiting_original','waiting_model')""",
        (work,),
    ).fetchall()
    for version, scope, granted in rows:
        if granted not in allowed[policy]:
            control(c, work, version, scope, {"op": "pause"})
    if policy != "full":
        from . import jobs, review_language
        pending = c.execute(
            """SELECT j.id,json_extract(r.snapshot,'$.review_translation') FROM jobs j
               JOIN runs r ON j.idem='agent:'||r.id WHERE j.status IN ('queued','running')
               AND json_extract(r.snapshot,'$.review_translation.work')=?""", (work,)
        ).fetchall()
        for job, raw in pending:
            config = json.loads(raw)
            card = review_language.model_card(c, work, config["version"], config["scope"])
            if not card or not review_language.permitted(c, work, card):
                jobs.cancel(c, job)


def backfill(c, p):
    """Freeze work, target and exact version once. Resume acts on those same IDs."""
    from . import directories

    op = p.get("op", "start")
    bid = p.get("batch")
    if op == "start":
        snap = catalog.frozen_context(c, p, None)
        bid = directories.freeze(c, snap)
        frozen = directories.active(c, bid)
        versions = [
            dict(r)
            for r in c.execute("SELECT id,work FROM versions ORDER BY rowid")
            if r["work"] in frozen["targets"]
        ]
        frozen.update(
            type="backfill",
            versions=versions,
            scope_id=snap["catalog"]["scope"]["intent"],
        )
        c.execute("UPDATE catalog_batches SET data=? WHERE id=?", (dump(frozen), bid))
    b = directories.batch(c, bid)
    f = b["data"]
    require(f.get("type") == "backfill", "不是分析回填批次")
    if op == "undo":
        return directories.undo_batch(c, bid)
    require(
        op in ("start", "resume", "pause") and b["state"] != "cancelled",
        "已撤销的回填批次不可恢复",
        409,
    )
    count = 0
    for it in f["versions"]:
        w, v, scope = it["work"], it["id"], f["scope_id"]
        r = lane(c, w, v, scope)
        if op == "pause":
            if (
                r
                and r["data"].get("batch_id") == bid
                and r["data"]["status"] in ("analyzing", "queued", "waiting_parse")
            ):
                control(c, w, v, scope, {"op": "pause"})
                count += 1
            continue
        if op == "resume" and (
            not r
            or r["data"].get("batch_id") != bid
            or r["data"]["status"] not in ("paused", "waiting_model")
        ):
            continue
        schedule(c, w, v, scope, True)
        r = lane(c, w, v, scope)
        save_lane(c, r, {**r["data"], "batch_id": bid}, r["run"])
        count += 1
    c.execute(
        "UPDATE catalog_batches SET state=? WHERE id=?",
        ("paused" if op == "pause" else "active", bid),
    )
    return {
        "batch_id": bid,
        "works": len(f["targets"]),
        "versions": len(f["versions"]),
        "affected": count,
        "state": "paused" if op == "pause" else "active",
    }
