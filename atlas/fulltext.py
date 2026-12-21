"""Find and attach public originals for a particular bibliographic version."""

import os
import re
from urllib.parse import quote

import httpx

from . import connectors, library
from .store import AtlasError, data_path, decoded, get, require


def existing(c, version):
    for row in c.execute(
        "SELECT id,rel FROM assets WHERE version=? ORDER BY rowid", (version,)
    ):
        if data_path(row["rel"]).is_file():
            return row["id"]
    return None


def progress(c, work, version):
    row = decoded(
        c.execute(
            """SELECT id,status,result,error FROM jobs WHERE kind='download' AND scope=?
           AND json_extract(payload,'$.version')=? ORDER BY rowid DESC LIMIT 1""",
            (work, version),
        ).fetchone(),
        "result",
    )
    if not row:
        return None
    result = row["result"] or {}
    return {
        "job_id": row["id"],
        "status": result.get("status", row["status"])
        if row["status"] == "succeeded"
        else row["status"],
        "message": row["error"] or result.get("message", ""),
        "asset_id": result.get("asset_id"),
    }


def request(c, work, version=None, retry=False):
    from .jobs import enqueue

    get(c, work, "work")
    versions = [
        dict(v)
        for v in c.execute(
            "SELECT id,label FROM versions WHERE work=? ORDER BY rowid", (work,)
        )
    ]
    if not version:
        if len(versions) != 1:
            return {"status": "choose_version", "work_id": work, "versions": versions}
        version = versions[0]["id"]
    require(any(v["id"] == version for v in versions), "指定版本不属于此条目", 409)
    asset = existing(c, version)
    if asset:
        return {"status": "ready", "asset_id": asset, "version_id": version}
    last = progress(c, work, version)
    if last and (not retry or last["status"] in ("queued", "running")):
        return last
    jid = enqueue(c, "download", {"work": work, "version": version}, scope=work)
    return {"job_id": jid, "status": "queued", "version_id": version}


def target(c, work, version):
    obj = get(c, work, "work")
    row = c.execute(
        "SELECT label FROM versions WHERE work=? AND id=?", (work, version)
    ).fetchone()
    require(row, "下载目标版本已改变", 409)
    d = obj["data"]
    return {
        "title": obj["title"],
        "label": row["label"],
        "ids": d.get("ids", {}),
        "year": d.get("year", ""),
        "authors": d.get("authors", []),
        "open_url": d.get("open_url"),
        "url": d.get("url"),
    }


def by_title(info, rows):
    """Only an exact, unambiguous bibliographic match can supply an original."""

    def family(name):
        return library.norm(name.split(",")[0] if "," in name else name.split()[-1])

    authors = {family(a) for a in info["authors"] if a.strip()}
    matches = {}
    for item in rows:
        record = item["record"]
        if library.norm(record["title"]) != library.norm(info["title"]):
            continue
        if info["year"] and str(record.get("year", "")) != str(info["year"]):
            continue
        if authors and not authors.intersection(
            family(a) for a in record.get("authors", []) if a.strip()
        ):
            continue
        ids, _ = library.identity(record)
        key = ids.get("doi") or ids.get("arxiv")
        if key:
            matches[key] = item
    return list(matches.values())


def same_target(before, after):
    if before == after:
        return True
    # Metadata enrichment can fill in missing fields while the original is downloading.
    identifiers = {
        k: v for k, v in before["ids"].items() if k in ("arxiv", "doi") and v
    }
    stable = ("label", "url", "open_url")
    return (
        bool(identifiers)
        and identifiers.items() <= after["ids"].items()
        and all(before[k] == after[k] for k in stable if before[k])
    )


def filename(info):
    ids = info["ids"]
    if ids.get("arxiv"):
        version = re.fullmatch(r"arXiv (v\d+)", info["label"], re.I)
        name = "arXiv-" + ids["arxiv"] + (version[1] if version else "")
    else:
        name = ids.get("doi") or info["title"]
    return (re.sub(r"[^\w.+-]+", "_", name).strip("._")[:120] or "article") + ".pdf"


def source_urls(item):
    record, raw = item["record"], item["raw"]
    if record.get("open_url"):
        yield record["open_url"]
    if item["provider"] == "crossref":
        for link in raw.get("link", []):
            if (
                link.get("content-type") == "application/pdf"
                or ".pdf" in str(link.get("URL", "")).lower()
            ):
                yield link.get("URL")
    elif item["provider"] == "inspire":
        for doc in raw.get("metadata", {}).get("documents", []):
            if not doc.get("hidden") and "supplement" not in str(doc.get("description") or "").lower():
                yield doc.get("url")
    elif item["provider"] == "openalex":
        for location in raw.get("locations", []):
            if location.get("is_oa"):
                yield location.get("pdf_url") or location.get("landing_page_url")
    elif item["provider"] == "unpaywall":
        for location in raw.get("oa_locations", []):
            yield location.get("url_for_pdf") or location.get("url_for_landing_page")


def retrieve(info, check):
    """Network I/O is outside the library transaction. Only accepted PDFs reach the writer."""
    from .jobs import report_stage

    transient = []
    tried = set()
    ambiguous = False

    def query(provider, term, limit=1):
        check()
        report_stage("locate_pdf")
        try:
            return connectors.query_provider(provider, term, limit)
        except (connectors.Temporary, httpx.RequestError, OSError) as exc:
            transient.append(exc)
        except AtlasError:
            pass
        return []

    def candidates():
        nonlocal ambiguous
        ids = info["ids"]
        doi = ids.get("doi", "")
        arxiv = ids.get("arxiv") or (
            doi.removeprefix("10.48550/arxiv.")
            if doi.startswith("10.48550/arxiv.")
            else ""
        )
        version = re.fullmatch(r"arXiv (v\d+)", info["label"], re.I)
        if arxiv and library.ARXIV.fullmatch(arxiv):
            yield "https://arxiv.org/pdf/" + arxiv + (version[1] if version else "")
            if version:
                return
        yield info["open_url"]
        if info["url"] and "doi.org/" not in info["url"]:
            yield info["url"]
        if not doi and not arxiv:
            for provider, term in (
                ("crossref", info["title"]),
                ("inspire", "title " + info["title"]),
            ):
                matches = by_title(info, query(provider, term, 8))
                if len(matches) > 1:
                    ambiguous = True
                    return
                if matches:
                    item = matches[0]
                    yield from source_urls(item)
                    doi = library.identity(item["record"])[0].get("doi", "")
                    if doi:
                        break
        if doi:
            providers = [("crossref", doi), ("inspire", "doi " + doi)]
            if os.getenv(connectors.SECRETS["openalex"]):
                providers.append(("openalex", doi))
            if os.getenv(connectors.SECRETS["unpaywall"]):
                providers.insert(0, ("unpaywall", doi))
            for provider, term in providers:
                for item in query(provider, term):
                    if library.identity(item["record"])[0].get("doi") == doi:
                        yield from source_urls(item)
            yield "https://doi.org/" + quote(doi, safe="/")

    for url in candidates():
        if not url or url in tried:
            continue
        tried.add(url)
        check()
        report_stage("download_pdf")
        try:
            content = connectors.download_open_pdf(url)
            return {"status": "downloaded", "url": url}, content
        except (connectors.Temporary, httpx.RequestError, OSError) as exc:
            transient.append(exc)
        except AtlasError:
            continue
    if ambiguous:
        return {
            "status": "ambiguous",
            "message": "有多条书目匹配，请补充 DOI 或 arXiv 编号。",
        }, None
    if transient:
        error = transient[0]
        if isinstance(error, (connectors.Temporary, httpx.RequestError)):
            raise error
        raise connectors.Temporary("暂时无法连接原文来源") from error
    return {
        "status": "unavailable",
        "message": "未找到可核实的公开 PDF，可补充标识或附加原件。",
    }, None
