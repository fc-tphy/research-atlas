"""Read-only provider adapters. Searching stages candidates until explicit acceptance."""

from __future__ import annotations

import contextlib
import fcntl
import ipaddress
import json
import os
import re
import socket
import time
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from urllib.parse import quote, unquote, urljoin, urlsplit
from pathlib import Path

import httpx
from . import pdf_input
from .catalog import atom_categories
from .library import ARXIV, DOI, authors_of, identity, import_record
from .store import (
    AtlasError,
    create,
    data_path,
    db,
    dump,
    get,
    link,
    now,
    require,
    setting,
    update,
)

PROVIDERS = ("inspire", "crossref", "arxiv", "ads", "openalex", "unpaywall")
SECRETS = {
    "ads": "ATLAS_ADS_TOKEN",
    "openalex": "ATLAS_OPENALEX_KEY",
    "unpaywall": "ATLAS_CONTACT_EMAIL",
}


def repository_rank(url):
    """Prioritize repository links without treating a host name as proof of access."""
    try:
        host = (urlsplit(url or "").hostname or "").rstrip(".").lower()
    except ValueError:
        return 2
    if host == "arxiv.org" or host.endswith(".arxiv.org"):
        return 0
    for domain in ("inspirehep.net", "pmc.ncbi.nlm.nih.gov", "europepmc.org",
                   "hal.science", "zenodo.org", "biorxiv.org", "medrxiv.org",
                   "openreview.net", "osf.io"):
        if host == domain or host.endswith("." + domain):
            return 1
    return 2


class Temporary(Exception):
    def __init__(self, message, delay=15):
        super().__init__(message)
        self.delay = delay


def public_targets(url, *, web=False):
    try:
        address = httpx.URL(url)
    except httpx.InvalidURL as exc:
        raise AtlasError("无效原文地址") from exc
    require(
        (address.scheme in ("http","https") if web else address.scheme == "https" and address.port in (443,None))
        and address.host
        and not address.userinfo,
        "网页须为公开 HTTP 或 HTTPS 链接" if web else "原文地址须为公开 HTTPS 链接",
    )
    host = address.raw_host.decode("ascii")
    addresses = [
        ipaddress.ip_address(s[4][0])
        for s in socket.getaddrinfo(host, address.port or (443 if address.scheme=="https" else 80), type=socket.SOCK_STREAM)
    ]
    require(
        addresses and all(ip.is_global and not ip.is_multicast for ip in addresses),
        "原文地址必须为公共来源",
    )
    # Connect to a checked address while validating the certificate for the original hostname.
    return [(address.copy_with(host=str(ip)), {"Host": address.netloc.decode("ascii")}, {"sni_hostname": host})
            for ip in sorted(dict.fromkeys(addresses), key=lambda ip: ip.version)]


def public_target(url, *, web=False):
    return public_targets(url, web=web)[0]


def fetch(url, params=None, headers=None, limit=8_000_000, *, public=False, web=False, pdf_sink=None):
    headers = {"User-Agent": "ResearchAtlas/1.2", **(headers or {})}
    from .network_routes import proxy_for, verified_tunnel

    targets = public_targets(url, web=web) if public else [(url, {}, {})]
    from .io_wait import wait_for_io

    proxy = proxy_for(url)

    async def download():
        # Retry a failed connection on the next address from the same verified
        # DNS answer. Never replay an HTTP response or follow a redirect here.
        for index, (target, host_headers, extensions) in enumerate(targets):
            try:
                return await read_target(target, {**headers, **host_headers}, extensions, index + 1 < len(targets))
            except (httpx.ConnectError, httpx.ConnectTimeout, httpx.ProxyError):
                if index + 1 == len(targets):
                    raise

    async def read_target(url, headers, extensions, alternate):
        if proxy and "sni_hostname" in extensions and url.scheme == "https":
            extensions = verified_tunnel(extensions)
        # Only move to another validated address during a stalled handshake.
        # No deadline on the last route or on a response already in progress.
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(None, connect=6) if alternate else None,
            proxy=proxy, trust_env=False, follow_redirects=False
        ) as client:
            async with client.stream(
                "GET",
                url,
                params=params,
                headers=headers,
                extensions=extensions,
            ) as r:
                if r.status_code in (429, 502, 503, 504):
                    retry = r.headers.get("retry-after", "15")
                    if not retry.isdigit():
                        from email.utils import parsedate_to_datetime

                        try:
                            retry = str(
                                max(
                                    1,
                                    int(
                                        parsedate_to_datetime(retry).timestamp() - now()
                                    ),
                                )
                            )
                        except (ValueError, TypeError):
                            retry = "15"
                    raise Temporary(
                        f"来源暂不可用 · HTTP {r.status_code}", max(3, int(retry))
                    )
                if 300 <= r.status_code < 400:
                    return b"", r.headers
                if web and r.status_code in (401, 402, 403):
                    # A denied HTML page isn't an invitation to send a token.
                    auth = r.headers.get("www-authenticate", "")
                    bearer = bool(re.search(r"(?:^|,)\s*Bearer(?:\s|$)", auth, re.I))
                    raise AtlasError("Website requires access", r.status_code, {"bearer": bearer})
                require(r.is_success, f"来源返回 HTTP {r.status_code}", 502)
                if pdf_sink is not None:
                    # Stream originals to a private spool. For an HTML landing page
                    # only the header is needed to find the linked PDF.
                    pdf_sink.seek(0)
                    pdf_sink.truncate()
                    signature = b""
                    async for chunk in r.aiter_bytes(256 * 1024):
                        if len(signature) < 5:
                            signature = (signature + chunk[:5])[:5]
                        pdf_sink.write(chunk)
                        if signature != b"%PDF-" and pdf_sink.tell() >= 1_000_000:
                            break
                    return None, r.headers
                data = bytearray()
                async for chunk in r.aiter_bytes():
                    data.extend(chunk)
                    require(len(data) <= limit, "响应超过大小限制")
                return bytes(data), r.headers

    return wait_for_io(download)


@contextlib.contextmanager
def arxiv_slot():
    with data_path("runtime/arxiv.lock").open("a+") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        f.seek(0)
        last = float(f.read() or 0)
        time.sleep(max(0, min(3.1, 3.1 - (now() - last))))
        try:
            yield
        finally:
            f.seek(0)
            f.truncate()
            f.write(str(now()))
            f.flush()


def first(a, key, default=""):
    return (a or [{}])[0].get(key, default)


def inspire_row(item):
    m = item["metadata"]
    authors = m.get("authors", [])
    ar = first(m.get("arxiv_eprints"), "value")
    rec = str(item["id"])
    return {
        "external_id": rec,
        "ids": {"inspire": rec},
        "title": first(m.get("titles"), "title"),
        "authors": [a.get("full_name", "") for a in authors],
        "author_ids": {
            a["full_name"]: a["record"]["$ref"]
            for a in authors
            if a.get("full_name") and a.get("record", {}).get("$ref")
        },
        "doi": first(m.get("dois"), "value"),
        "arxiv": ar,
        "year": str(m.get("earliest_date", ""))[:4],
        "abstract": first(m.get("abstracts"), "value"),
        "open_url": "https://arxiv.org/pdf/" + ar
        if ar
        else first(m.get("documents"), "url"),
        "url": "https://inspirehep.net/literature/" + rec,
        "references": m.get("references", []),
    }


def query_provider(provider, q, limit=12):
    require(provider in PROVIDERS and q.strip(), "来源或查询无效")
    sec = os.getenv(SECRETS.get(provider, "ATLAS_UNUSED"), "")
    if provider in SECRETS:
        require(sec, "未配置 " + SECRETS[provider], 424)
    n = max(1, min(int(limit), 50))
    rows = []
    if provider == "inspire":
        data, _ = fetch("https://inspirehep.net/api/literature", {"q": q, "size": n})
        rows = [(inspire_row(r), r) for r in json.loads(data)["hits"]["hits"]]
    elif provider == "crossref":
        doi = DOI.fullmatch(q)
        suffix = "/" + quote(q, safe="") if doi else ""
        data, _ = fetch(
            "https://api.crossref.org/works" + suffix,
            {} if doi else {"query.bibliographic": q, "rows": n},
        )
        m = json.loads(data)["message"]
        for r in [m] if doi else m["items"]:
            rows.append(
                (
                    {
                        "title": (r.get("title") or [r["DOI"]])[0],
                        "authors": authors_of(r.get("author")),
                        "doi": r["DOI"],
                        "journal": r.get("container-title"),
                        "volume": r.get("volume"), "issue": r.get("issue"),
                        "pages": r.get("page"), "publisher": r.get("publisher"),
                        "year": (r.get("issued", {}).get("date-parts") or [[""]])[0][0],
                        "abstract": re.sub("<[^>]*>", "", r.get("abstract", "")),
                        "url": r.get("URL"),
                        "references": r.get("reference", []),
                    },
                    r,
                )
            )
    elif provider == "arxiv":
        with arxiv_slot():
            data, _ = fetch(
                "https://export.arxiv.org/api/query",
                (
                    {"id_list": q, "max_results": n}
                    if re.fullmatch(r"(?:\d{4}\.\d{4,5}|[a-z.-]+/\d{7})(?:v\d+)?", q)
                    else {"search_query": "all:" + q, "max_results": n}
                ),
            )
        for item in ET.fromstring(data).findall("{*}entry"):
            url = item.findtext("{*}id")
            a = ARXIV.search(url)
            if not a:
                continue
            rows.append(
                (
                    {
                        "title": " ".join(item.findtext("{*}title", "").split()),
                        "authors": [
                            a.findtext("{*}name") for a in item.findall("{*}author")
                        ],
                        "year": item.findtext("{*}published", "")[:4],
                        "arxiv": a[0],
                        "classifications": atom_categories(item),
                        "doi": item.findtext("{http://arxiv.org/schemas/atom}doi"),
                        "journal_reference": item.findtext("{http://arxiv.org/schemas/atom}journal_ref"),
                        "abstract": item.findtext("{*}summary", ""),
                        "url": url,
                        "open_url": "https://arxiv.org/pdf/" + a[0],
                    },
                    ET.tostring(item, encoding="unicode"),
                )
            )
    elif provider == "ads":
        data, _ = fetch(
            "https://api.adsabs.harvard.edu/v1/search/query",
            {
                "q": q,
                "rows": n,
                "fl": "title,author,year,doi,bibcode,abstract,identifier",
            },
            {"Authorization": "Bearer " + sec},
        )
        for r in json.loads(data)["response"]["docs"]:
            rows.append(
                (
                    {
                        "title": r["title"][0],
                        "authors": r.get("author", []),
                        "year": r.get("year"),
                        "ids": {"ads": r["bibcode"]},
                        "doi": (r.get("doi") or [""])[0],
                        "abstract": r.get("abstract", ""),
                    },
                    r,
                )
            )
    elif provider == "openalex":
        data, _ = fetch(
            "https://api.openalex.org/works",
            {**({"filter": "doi:" + q} if DOI.fullmatch(q) else {"search": q}), "per-page": n, "api_key": sec},
        )
        for r in json.loads(data)["results"]:
            rows.append(
                (
                    {
                        "title": r.get("display_name"),
                        "authors": [
                            a["author"]["display_name"]
                            for a in r.get("authorships", [])
                        ],
                        "year": r.get("publication_year"),
                        "doi": r.get("doi"),
                        "ids": {"openalex": r["id"]},
                        "open_url": (r.get("best_oa_location") or {}).get("pdf_url"),
                    },
                    r,
                )
            )
    elif provider == "unpaywall":
        require(DOI.fullmatch(q), "Unpaywall 需要 DOI")
        data, _ = fetch(
            "https://api.unpaywall.org/v2/" + quote(q, safe="/"), {"email": sec}
        )
        r = json.loads(data)
        rows = [
            (
                {
                    "title": r.get("title") or q,
                    "doi": r.get("doi") or "",
                    "year": r.get("year"),
                    "authors": authors_of(r.get("z_authors")),
                    "open_url": (r.get("best_oa_location") or {}).get("url_for_pdf"),
                },
                r,
            )
        ]
    return [
        {"record": r, "raw": raw, "provider": provider}
        for r, raw in rows
        if r.get("title")
    ]


def decorate(c, rows, scope=""):
    merged = []
    lookup = {}
    for candidate in rows:
        r = candidate["record"]
        ids, ver = identity(r)
        matches = [
            x[0]
            for k, v in ids.items()
            for x in c.execute(
                "SELECT work FROM identifiers WHERE scheme=? AND value=?", (k, v)
            )
        ]
        wid = matches[0] if matches else None
        keys = [(k, v) for k, v in ids.items()] + ([("work", wid)] if wid else [])
        index = next((lookup[x] for x in keys if x in lookup), len(merged))
        if index == len(merged):
            w = get(c, wid) if wid else None
            versions = c.execute(
                "SELECT count(*) FROM versions WHERE work=?", (wid,)
            ).fetchone()[0]
            assets = c.execute(
                "SELECT count(*) FROM assets a JOIN versions v ON v.id=a.version WHERE v.work=? AND a.state IN ('verified','indexed','parsed')",
                (wid,),
            ).fetchone()[0]
            org = w["data"].get("organization", {}).get(scope, {}) if w else {}
            merged.append(
                {
                    **candidate,
                    "work_id": wid,
                    "in_library": bool(wid),
                    "fulltext": "已有全文"
                    if assets
                    else "可获取全文"
                    if r.get("open_url")
                    else "仅元数据",
                    "versions": versions,
                    "reading": w["data"].get("reading", "unknown") if w else "unknown",
                    "role": org.get("role"),
                    "range": org.get("range"),
                    "reason": org.get("reason") or "来源检索命中",
                    "hit_sources": [],
                }
            )
        merged[index]["hit_sources"].append(candidate["provider"])
        for x in keys:
            lookup[x] = index
    return merged


class ArticlePage(HTMLParser):
    pdf = None

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "meta" and (a.get("name") or "").lower() == "citation_pdf_url":
            self.pdf = a.get("content")
        elif (
            tag == "link"
            and not self.pdf
            and a.get("type") == "application/pdf"
            and "alternate" in (a.get("rel") or "").lower().split()
        ):
            self.pdf = a.get("href")


def download_open_pdf(url):
    seen = set()
    followed_article = False
    for _ in range(8):
        if url.startswith("http://"):
            url = "https://" + url[7:]
        require(url not in seen, "原文地址重复重定向")
        seen.add(url)
        with pdf_input.spool() as target:
            content, headers = fetch(url, public=True, pdf_sink=target)
            if content is None:
                content = pdf_input.contents(target)
        if not content and headers.get("location"):
            url = urljoin(url, headers["location"])
            continue
        if content[:5] == b"%PDF-":
            try:
                pdf_input.inspect(content)
            except BaseException:
                pdf_input.close(content)
                raise
            return content
        header = content[:1_000_000]
        pdf_input.close(content)
        require(not followed_article, "来源未提供公开 PDF")
        page = ArticlePage()
        page.feed(header.decode("utf-8", errors="replace"))
        require(page.pdf, "来源未提供公开 PDF")
        followed_article = True
        url = urljoin(url, page.pdf)
    raise AtlasError("来源重定向过多")
