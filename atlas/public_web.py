"""Public web search and direct navigation for chats and background agents."""

import re
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from urllib.parse import parse_qs, urlencode, urldefrag, urljoin, urlsplit

import httpx

from . import connectors
from .network_routes import proxy_for
from .store import AtlasError, now, require, sha


class Page(HTMLParser):
    def __init__(self):
        super().__init__()
        self.hidden = 0
        self.title = []
        self.inside_title = False
        self.text = []
        self.hit = None
        self.hits = []
        self.links = []
        self.base = ""
        self.link = None
        self.password = False

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag in ("script", "style", "noscript", "svg", "template"):
            self.hidden += 1
        if not self.hidden:
            if tag == "input" and (attrs.get("type") or "").lower() == "password":
                self.password = True
            if tag == "base" and not self.base:
                self.base = attrs.get("href") or ""
            if tag == "a" and attrs.get("href"):
                self.link = [attrs["href"], attrs.get("aria-label") or attrs.get("title") or ""]
                self.links.append(self.link)
            if tag == "title":
                self.inside_title = True
            if tag in ("p", "li", "div", "br", "h1", "h2", "h3", "tr", "article"):
                self.text.append("\n")
            if tag == "a" and {"result__a", "result-link"}.intersection(
                (attrs.get("class") or "").split()
            ):
                href = attrs.get("href") or ""
                try:
                    link = (parse_qs(urlsplit(href).query).get("uddg") or [href])[0]
                    if link.startswith("//"):
                        link = "https:" + link
                    parsed = urlsplit(link)
                    if parsed.scheme in ("http", "https") and parsed.hostname and parsed.username is None:
                        self.hit = {"url": link, "title": ""}
                except ValueError:
                    self.hit = None

    def handle_endtag(self, tag):
        if tag in ("script", "style", "noscript", "svg", "template"):
            self.hidden = max(0, self.hidden - 1)
        if tag == "title":
            self.inside_title = False
        if tag == "a":
            self.link = None
        if tag == "a" and self.hit:
            if urlsplit(self.hit["url"]).scheme in ("http", "https"):
                self.hits.append(self.hit)
            self.hit = None

    def handle_data(self, data):
        if not self.hidden:
            if self.inside_title:
                self.title.append(data)
            else:
                self.text.append(data)
            if self.hit is not None:
                self.hit["title"] += data
            if self.link is not None and len(self.link[1]) < 140:
                self.link[1] += " " + data


def navigation(page, url, offset):
    links, seen = [], {urldefrag(url).url}
    try:
        base = urljoin(url, page.base)
    except ValueError:
        base = url
    for href, label in page.links:
        try:
            target = urldefrag(urljoin(base, href.strip())).url
            parsed = urlsplit(target)
            if (not parsed.hostname or parsed.scheme not in ("http", "https")
                    or parsed.username is not None or target in seen or len(target) > 2048):
                continue
        except ValueError:
            continue
        seen.add(target)
        if len(seen) <= offset + 1:
            continue
        if len(links) >= 12:
            return {"links": links, "next_link_offset": offset + len(links)}
        links.append({"title": " ".join(label.split())[:120], "url": target})
    return {"links": links} if links else {}


class AccessRequired(AtlasError):
    def __init__(self, url, status, *, bearer=False):
        super().__init__("Website requires access", status)
        self.bearer = bearer is True and urlsplit(url).scheme == "https"
        self.url = url


def fetch_page(url, *, bearer=None):
    url = url.strip()
    if url and ":" not in url.split("/", 1)[0]:
        url = "https://" + url.lstrip("/")
    for _ in range(8):
        try:
            opts = {}
            if bearer:
                require(urlsplit(url).scheme == "https", "HTTPS required", 422)
                opts["headers"] = {"Authorization": "Bearer " + bearer}
            data, headers = connectors.fetch(url, limit=8_000_000, public=True, web=True, **opts)
        except AtlasError as exc:
            if exc.status in (401, 402, 403):
                challenge = exc.detail if isinstance(exc.detail, dict) else {}
                raise AccessRequired(url, exc.status, bearer=challenge.get("bearer")) from exc
            raise
        except (OSError, httpx.HTTPError, connectors.Temporary, ValueError) as exc:
            raise AtlasError("Website unavailable", 502) from exc
        if not data and headers.get("location"):
            require(not bearer, "Authenticated requests cannot follow redirects", 409)
            url = urljoin(url, headers["location"])
            continue
        return url, data, headers
    raise AtlasError("网页重定向过多", 502)


def pdf_text(data):
    import io
    from pypdf import PdfReader
    from pypdf.errors import PdfReadError
    from .io_wait import job_check

    try:
        pages = []
        for page in PdfReader(io.BytesIO(data)).pages:
            job_check.get()()
            pages.append(page.extract_text().strip())
    except (PdfReadError, ValueError, TypeError, KeyError, IndexError, NotImplementedError) as exc:
        raise AtlasError("PDF text is unavailable", 422) from exc
    require(any(pages), "PDF text is unavailable", 422)
    return "\n\n".join(pages)


def read(p, *, bearer=None):
    address = str(p.get("url", "")).strip()
    url, data, h = fetch_page(address, bearer=bearer) if bearer else fetch_page(address)
    if p.get("request_access") is True and not bearer:
        raise AccessRequired(url, 200)
    mime = h.get("content-type", "").lower()
    page = Page()
    pdf = data.startswith(b"%PDF-")
    if pdf:
        body = pdf_text(data)
    else:
        require(not mime or any(t in mime for t in ("text/", "html", "json", "xml")),
                "此网页没有可读文本", 422)
        charset = re.search(r"charset=[\"']?([\w.-]+)", mime)
        try:
            body = data.decode(charset[1] if charset else "utf-8", "replace")
        except LookupError:
            body = data.decode("utf-8", "replace")
    if not pdf and ("html" in mime or (not mime and body.lstrip().startswith("<"))):
        page.feed(body)
        page.close()
        body = "\n".join(
            line
            for line in (" ".join(t.split()) for t in "".join(page.text).splitlines())
            if line
        )
        if page.password and len(body) < 1000:
            raise AccessRequired(url, 200)
    start = min(len(body), max(0, int(p.get("offset", 0))))
    result = {
        "url": url,
        "retrieved": now(),
        "version": sha(data),
        "offset": start,
        "end": min(len(body),start+12000),
        "total": len(body),
        "title": "".join(page.title).strip()[:300],
        "text": body[start : start + 12000],
        "next_offset": start + 12000 if len(body) > start + 12000 else None,
    }
    if pdf:
        result.update(format="pdf")
    if not start or "link_offset" in p:
        result.update(navigation(page, url, max(0, int(p.get("link_offset", 0)))))
    if bearer:
        from .store import dump
        require(bearer not in dump(result), "The server echoed the credential", 422)
    return result


def search(p):
    q = str(p.get("query", "")).strip()
    require(0 < len(q) <= 1000, "请输入搜索内容")
    for base in ("https://html.duckduckgo.com/html/", "https://www.bing.com/search", "https://lite.duckduckgo.com/lite/"):
        try:
            url = base + "?" + urlencode(
                {"q": q, **({"format": "rss"} if "bing.com" in base else {})}
            )
            if proxy_for(base):
                # Let the Mac proxy resolve only these fixed HTTPS endpoints.
                # No redirects or credentials. Links returned by search always
                # go back through fetch_page and the public-address check.
                raw, _ = connectors.fetch(url, web=True)
            else:
                _, raw, _ = fetch_page(url)
            if "bing.com" in base:
                rows = [
                    {
                        "title": i.findtext("title"),
                        "url": i.findtext("link"),
                        "snippet": i.findtext("description"),
                    }
                    for i in ET.fromstring(raw).findall(".//item")
                ]
            else:
                page = Page()
                page.feed(raw.decode("utf-8", "replace"))
                rows = page.hits
            items, seen = [], set()
            for row in rows:
                try:
                    target = urldefrag(row.get("url") or "").url
                    parsed = urlsplit(target)
                except ValueError:
                    continue
                if (parsed.scheme not in ("http", "https") or not parsed.hostname
                        or parsed.username is not None or target in seen):
                    continue
                seen.add(target)
                items.append({**row,"url":target})
                if len(items) == 40:
                    break
            if items:
                # Rank before truncating so a repository copy just below a journal
                # result can still reach the model. Respect site-specific queries.
                if "site:" not in q.lower():
                    items.sort(key=lambda item: connectors.repository_rank(item["url"]))
                return {"query": q, "items": items[:10]}
        except (
            AtlasError,
            connectors.Temporary,
            OSError,
            httpx.HTTPError,
            ET.ParseError,
        ):
            continue
    raise AtlasError("网页搜索没有返回可用结果，可直接读取网页地址", 502)
