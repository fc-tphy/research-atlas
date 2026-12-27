"""Find and attach public originals for a particular bibliographic version."""

import os
import re
from urllib.parse import quote

import httpx

from . import connectors, library, pdf_input
from .store import AtlasError, data_path, decoded, get, require


def existing(c, version):
    for row in c.execute(
        "SELECT id,rel FROM assets WHERE version=? AND lower(filename) LIKE '%.pdf' ORDER BY rowid", (version,)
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


def resolve_version(c, work, version=None):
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
    return version


def public_url(value):
    require(isinstance(value, str), "请指定公开原文链接")
    try:
        url = httpx.URL(value.strip())
    except httpx.InvalidURL as exc:
        raise AtlasError("无效原文地址") from exc
    require(url.scheme in ("http", "https") and url.host and not url.userinfo, "请提供不含登录信息的公开原文链接")
    # The downloader checks the resolved addresses again on every redirect.
    return str(url.copy_with(fragment=None))


def source_label(url):
    """Never copy temporary query credentials into the permanent asset origin."""
    return url.split("#", 1)[0].split("?", 1)[0]


def request(c, work, version=None, retry=False, *, url=None):
    from .jobs import enqueue

    version = resolve_version(c, work, version)
    if isinstance(version, dict):
        return version
    ids = {"work_id": work, "version_id": version}
    payload = {"work": work, "version": version}
    if url is not None:
        url = public_url(url)
        check_source(target(c, work, version), url)
        payload.update(explicit=True, url=url)
    else:
        asset = existing(c, version)
        if asset:
            return {**ids, "status": "ready", "asset_id": asset}
        if not retry and (last := progress(c, work, version)):
            return {**ids, **last}
    # An independent source must remain usable while discovery is still running.
    active = c.execute(
        """SELECT id,status FROM jobs WHERE kind='download' AND scope=?
           AND status IN ('queued','running') AND json_extract(payload,'$.version')=?
           AND json_extract(payload,'$.url') IS ? ORDER BY rowid DESC LIMIT 1""",
        (work, version, url),
    ).fetchone()
    if active:
        return {**ids, "job_id": active["id"], "status": active["status"]}
    jid = enqueue(c, "download", payload, scope=work)
    return {**ids, "job_id": jid, "status": "queued"}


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


def check_source(info, url):
    source, label = library.identity({"url": url})
    for key in ("arxiv", "doi"):
        expected = info["ids"].get(key)
        if expected and source.get(key):
            require(source[key] == expected, "原文链接中的标识与目标条目不一致", 409)
    if source.get("arxiv") and re.fullmatch(r"arXiv v\d+", info["label"], re.I):
        require(label.lower() == info["label"].lower(), "请使用与所选版本一致的 arXiv 链接", 409)


def verify_candidate(info, content):
    pages, meta = pdf_input.inspect(content)
    # Do not treat arbitrary DOI mentions in a title, references or body as
    # the identity of the paper. Many older originals have no metadata at all.
    expected = info["ids"].get("doi")
    embedded = library.DOI.search(meta["/doi"] or meta["/DOI"])
    if expected and embedded:
        require(embedded[0].rstrip(".,").lower() == expected.lower(), "PDF 中的 DOI 与目标条目不一致", 409)
    return {"pages": pages, "pdf_title": meta["/Title"][:300],
            "doi_verified": bool(expected and embedded)}


def attach_pdf(c, work, version, name, content):
    """Bind a verified PDF directly, never infer or create a second work."""
    info = target(c, work, version)
    verified = verify_candidate(info, content)
    asset = library.attach(c, version, name if name.lower().endswith(".pdf") else name + ".pdf",
                           content, origin="workspace")
    return {"status": "ready", "work_id": work, "version_id": version,
            "asset_id": asset["id"], "sha": asset["sha"], **verified,
            "items": [{"id": work, "version": version, "title": info["title"]}]}


def by_title(info, rows):
    """Only an exact, unambiguous bibliographic match can supply an original."""

    def family(name):
        return library.norm(name.split(",")[0] if "," in name else name.split()[-1])

    authors = {family(a) for a in info.get("authors") or [] if a.strip()}
    matches = {}
    for item in rows:
        record = item["record"]
        if not record.get("title") or library.norm(record["title"]) != library.norm(info["title"]):
            continue
        if info.get("year") and str(record.get("year", "")) != str(info["year"]):
            continue
        if authors and not authors.intersection(
            family(a) for a in record.get("authors") or [] if a.strip()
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


def arxiv_pdf(ids, label):
    doi = ids.get("doi") or ""
    arxiv = ids.get("arxiv") or (
        doi.removeprefix("10.48550/arxiv.") if doi.startswith("10.48550/arxiv.") else ""
    )
    if library.ARXIV.fullmatch(arxiv):
        version = re.fullmatch(r"arXiv (v\d+)", label, re.I)
        return "https://arxiv.org/pdf/" + arxiv + (version[1] if version else "")


def source_urls(item):
    record, raw = item["record"], item.get("raw", {})
    preprint = arxiv_pdf(*library.identity(record))
    if preprint:
        yield preprint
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


def retrieve(info, check, *, providers=None):
    """Network I/O is outside the library transaction. Only accepted PDFs reach the writer."""
    from .jobs import report_stage

    transient = []
    tried = set()
    attempts = []
    ambiguous = False

    def query(provider, term, limit=1):
        if providers is not None and provider not in providers:
            return []
        check()
        report_stage("locate_pdf")
        try:
            return connectors.query_provider(provider, term, limit)
        except (connectors.Temporary, httpx.RequestError, OSError) as exc:
            transient.append(exc)
        except AtlasError as exc:
            attempts.append({"source": provider, "reason": str(exc)[:180]})
        return []

    def candidates():
        nonlocal ambiguous
        ids = info["ids"]
        doi = ids.get("doi", "")
        preprint = arxiv_pdf(ids, info["label"])
        if preprint and re.fullmatch(r"arXiv v\d+", info["label"], re.I):
            yield preprint
            return
        if info.get("provider") == "arxiv" and info["open_url"]:
            yield info["open_url"]
        if preprint:
            yield preprint
        # Metadata often points to a subscription landing page. Keep it as a
        # fallback even when it was the first URL supplied by an importer.
        links = [url for url in (info["open_url"], info["url"]) if url]
        for url in sorted(links, key=connectors.repository_rank):
            if connectors.repository_rank(url) < 2:
                yield url
        fallback = []
        if not doi and not preprint and info.get("title"):
            for provider, term in (
                ("arxiv", info["title"]),
                ("inspire", "title " + info["title"]),
                ("crossref", info["title"]),
            ):
                matches = by_title(info, query(provider, term, 8))
                if len(matches) > 1:
                    ambiguous = True
                    # Do not guess between matches. An explicit original from
                    # the input record is still a valid fallback.
                    break
                if matches:
                    item = matches[0]
                    if provider == "crossref":
                        fallback.extend(source_urls(item))
                    else:
                        yield from source_urls(item)
                    doi = library.identity(item["record"])[0].get("doi", "")
                    if doi:
                        break
        if doi:
            # INSPIRE maps journal DOIs to arXiv IDs. Never substitute a
            # different article from a fuzzy DOI search.
            lookups = [("inspire", "doi " + doi)]
            if not preprint:
                lookups.append(("arxiv", doi))
            for provider in ("unpaywall", "openalex"):
                if os.getenv(connectors.SECRETS[provider]):
                    lookups.append((provider, doi))
            for provider, term in lookups:
                for item in query(provider, term, 8 if provider == "arxiv" else 1):
                    if library.identity(item["record"])[0].get("doi") == doi:
                        yield from sorted(filter(None, source_urls(item)), key=connectors.repository_rank)
            if (ids.get("doi") and not preprint and info.get("title") and info["title"].lower() != doi
                    and (info.get("authors") or info.get("year"))):
                # A preprint may predate the DOI and never have been cross-linked.
                for provider, term in (("arxiv", info["title"]), ("inspire", "title " + info["title"])):
                    matches = [item for item in by_title(info, query(provider, term, 8))
                               if library.identity(item["record"])[0].get("doi") in (None, doi)]
                    if len(matches) == 1:
                        yield from source_urls(matches[0])
                    elif matches:
                        ambiguous = True
        yield from links
        yield from fallback
        if doi:
            if not fallback:
                for item in query("crossref", doi):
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
        except AtlasError as exc:
            attempts.append({"source": source_label(url), "reason": str(exc)[:180]})
            continue
    if ambiguous:
        return {
            "status": "ambiguous",
            "attempts": attempts,
            "message": "有多条书目匹配，请补充 DOI 或 arXiv 编号。",
        }, None
    if transient:
        error = transient[0]
        if isinstance(error, (connectors.Temporary, httpx.RequestError)):
            raise error
        raise connectors.Temporary("暂时无法连接原文来源") from error
    return {
        "status": "unavailable",
        "attempts": attempts,
        "message": "未找到可核实的公开 PDF，可补充标识或附加原件。",
    }, None
