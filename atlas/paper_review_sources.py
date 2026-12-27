"""Read-only reference research for one explicitly authorized paper assessment.

References remain run-local evidence. They never create library works, attachments,
memberships, jobs or user notes.
"""
import json
from datetime import datetime, timezone

from .store import AtlasError, atomic, data_path, dump, require, sha


def _snapshot(c, s):
    record = c.execute("SELECT snapshot FROM runs WHERE id=?", (s["run_id"],)).fetchone()
    require(record, "评价任务不存在", 404)
    snapshot = json.loads(record[0])
    require(snapshot.get("analysis_only") and snapshot.get("paper_review"), "不是文献评价任务", 403)
    require(snapshot["current_object_id"] == s["current_object_id"], "评价对象已改变", 409)
    return snapshot


def _save(c, s, snapshot):
    c.execute("UPDATE runs SET snapshot=? WHERE id=?", (dump(snapshot), s["run_id"]))
    s.update(snapshot)


def _offset(p):
    value = p.get("offset", 0)
    require(type(value) is int and 0 <= value <= 100000, "段落位置无效")
    return value


def _record_sources(snapshot, entries):
    sources = snapshot.setdefault("review_evidence", {})
    for item in entries:
        sources[item["id"]] = item


def original(c, s, p):
    snapshot = _snapshot(c, s)
    config = snapshot["paper_review"]
    require(config["policy"] == "full", "此评价仅授权摘要，不能读取全文", 403)
    aid = config.get("asset")
    require(aid, "当前版本没有可读原文")
    asset = c.execute("SELECT id,sha,version FROM assets WHERE id=?", (aid,)).fetchone()
    require(asset and asset["version"] == config["version"] and asset["sha"] == config["asset_sha"], "原文版本已改变", 409)
    off = _offset(p)
    all_count = c.execute(
        "SELECT count(*) FROM passages WHERE asset=? AND trim(body)!=''", (aid,)
    ).fetchone()[0]
    # Existing passages are bounded during extraction and retain stable IDs.
    rows = [
        {
            **dict(row), "asset": aid, "category": "fulltext",
            "title": snapshot["resources"][s["current_object_id"]]["title"],
            "version_id": config["version"],
        }
        for row in c.execute(
            "SELECT id,page,body FROM passages WHERE asset=? AND trim(body)!='' ORDER BY page,rowid LIMIT 8 OFFSET ?",
            (aid, off),
        )
    ]
    current = snapshot.setdefault("passages", {}).setdefault(s["current_object_id"], [])
    known = {r["id"] for r in current}
    current.extend(row for row in rows if row["id"] not in known)
    _record_sources(snapshot, rows)
    _save(c, s, snapshot)
    return {"items": rows, "offset": off, "total": all_count, "next": off + len(rows) if off + len(rows) < all_count else None}


def search(c, s, p):
    from . import connectors, fulltext, library

    snapshot = _snapshot(c, s)
    provider = p.get("provider")
    require(provider in snapshot["external_sources"], "此检索来源未启用", 403)
    query = p.get("query")
    require(isinstance(query, str) and 0 < len(query.strip()) <= 1000, "查询内容无效")
    query = query.strip()
    query_id = "review_query_" + sha((provider + "\n" + query).encode())[:24]
    searches = snapshot.setdefault("review_searches", {})
    if query_id in searches:
        return searches[query_id]
    found = connectors.query_provider(provider, query, 8)
    references = snapshot.setdefault("review_references", {})
    today = datetime.now(timezone.utc).date().isoformat()
    items = []
    evidence = []
    for candidate in found:
        record = candidate["record"]
        match = library.DOI.search(str(record.get("doi") or ""))
        doi = match.group().rstrip(".,").lower() if match else ""
        key = doi or record.get("arxiv") or record.get("url") or dump(record)
        ident = "review_ref_" + sha(str(key).encode())[:24]
        entry = {
            "id": ident, "title": str(record.get("title", ""))[:1000],
            "authors": [str(name)[:160] for name in (record.get("authors") or [])[:12]],
            "date": str(record.get("published") or record.get("year") or ""),
            "url": record.get("url") or ("https://doi.org/" + doi if doi else ""),
            "open_url": record.get("open_url") or "",
            "doi": doi, "arxiv": record.get("arxiv") or "",
            "provider": provider, "body": str(record.get("abstract") or "")[:6000],
            "abstract_truncated": len(str(record.get("abstract") or "")) > 6000,
            "category": "comparison", "retrieved_at": today,
        }
        # Searches of multiple databases can return the same DOI. Don't lose
        # the repository copy when later checking journal metadata.
        previous = references.get(ident, {})
        if entry["doi"] and entry["doi"] == previous.get("doi"):
            if not entry["arxiv"]:
                entry["arxiv"] = previous.get("arxiv") or ""
            if entry["arxiv"] == (previous.get("arxiv") or "") and previous.get("open_url") and (
                not entry["open_url"]
                or connectors.repository_rank(previous["open_url"]) < connectors.repository_rank(entry["open_url"])
            ):
                entry["open_url"] = previous["open_url"]
        if entry["arxiv"]:
            try:
                arxiv_url = fulltext.arxiv_pdf(*library.identity({"arxiv": entry["arxiv"]}))
                entry["open_url"] = entry["open_url"] or arxiv_url or ""
            except AtlasError:
                entry["arxiv"] = ""
        references[ident] = entry
        evidence.append(entry)
        items.append(entry)
    query_source = {
        "id": query_id, "title": provider + ": " + query, "date": today,
        "body": "Performed bibliographic query; returned " + str(len(items)) + " records.",
        "category": "review_query",
    }
    result = {"query_id": query_id, "provider": provider, "query": query, "items": items, "material": "metadata_and_abstracts"}
    searches[query_id] = result
    _record_sources(snapshot, [query_source, *evidence])
    _save(c, s, snapshot)
    return result


def read(c, s, p):
    from . import formats, fulltext, io_wait, library, pdf_input

    snapshot = _snapshot(c, s)
    require(snapshot["paper_review"]["policy"] == "full", "此评价仅授权摘要，不能读取对照全文", 403)
    ident = p.get("id")
    reference = snapshot.get("review_references", {}).get(ident)
    require(reference, "请使用本次检索返回的文献编号", 403)
    off = _offset(p)
    cache = data_path("runtime/review-sources/" + s["run_id"] + "/" + ident + ".json")
    if cache.exists():
        cached = json.loads(cache.read_text(encoding="utf-8"))
        parts = cached["parts"]
        truncated = cached["truncated"]
    else:
        downloaded = snapshot.setdefault("review_downloads", [])
        ids, label = library.identity(reference)
        result, content = fulltext.retrieve(
            {**reference, "ids": ids, "label": label, "year": reference["date"][:4]},
            io_wait.job_check.get(), providers=snapshot["external_sources"],
        )
        require(content, result.get("message") or "此来源未提供公开原文", 422)
        try:
            sections = formats.sections({"id": ident, "filename": "comparison.pdf"}, content)
        finally:
            pdf_input.close(content)
        truncated = sum(len(section["body"]) for section in sections) > 2_000_000
        parts = []
        budget = 2_000_000
        for page, section in enumerate(sections):
            body = section["body"]
            for chunk, start in enumerate(range(0, len(body), 6000)):
                if budget <= 0:
                    break
                text = body[start:start + min(6000, budget)]
                if not text.strip():
                    continue
                budget -= len(text)
                parts.append({
                    "id": f"{ident}:p{page + 1}:c{chunk + 1}",
                    "title": reference["title"], "url": result["url"],
                    "date": reference.get("date", ""), "page": page,
                    "body": text, "category": "comparison_fulltext",
                })
            if budget <= 0:
                break
        require(parts, "对照原文没有可提取文字；仅可使用摘要")
        atomic(cache, dump({"parts": parts, "truncated": truncated}).encode())
        downloaded.append(ident)
    rows = parts[off:off + 8]
    _record_sources(snapshot, rows)
    _save(c, s, snapshot)
    return {
        "id": ident, "items": rows, "offset": off, "total": len(parts),
        "next": off + len(rows) if off + len(rows) < len(parts) else None,
        "material": "fulltext_passages", "imported": False, "truncated": truncated,
    }

