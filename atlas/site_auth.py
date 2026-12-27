"""Auth formats for user-entered website tokens. Never populate these from model input."""
import base64
import re
from urllib.parse import quote, quote_plus

import httpx

from .store import require

FORMATS = ("bearer", "x-api-key", "private-token", "token", "basic", "basic-key", "header", "query")
PRESETS = {
    "ads": dict(name="NASA ADS", origin="https://api.adsabs.harvard.edu", auth="bearer",
                help="https://ui.adsabs.harvard.edu/user/settings/token"),
    "semantic": dict(name="Semantic Scholar", origin="https://api.semanticscholar.org", auth="x-api-key",
                     help="https://www.semanticscholar.org/product/api"),
    "zenodo": dict(name="Zenodo", origin="https://zenodo.org", auth="bearer",
                   help="https://zenodo.org/account/settings/applications/"),
    "openalex": dict(name="OpenAlex", origin="https://api.openalex.org", auth="query", field="api_key",
                     help="https://openalex.org/settings/api"),
    "ncbi": dict(name="NCBI E-utilities", origin="https://eutils.ncbi.nlm.nih.gov", auth="query", field="api_key",
                 help="https://www.ncbi.nlm.nih.gov/account/settings/"),
    "gmail": dict(name="Google · Gmail", origin="https://gmail.googleapis.com", auth="bearer", issuer="google",
                  help="https://console.cloud.google.com/auth/clients",
                  scopes=["https://www.googleapis.com/auth/gmail.readonly",
                          "https://www.googleapis.com/auth/gmail.modify",
                          "https://www.googleapis.com/auth/gmail.send"]),
    "graph": dict(name="Microsoft Graph", origin="https://graph.microsoft.com", auth="bearer", issuer="microsoft",
                  help="https://entra.microsoft.com/",
                  scopes=["Mail.Read", "Mail.ReadWrite", "Mail.Send", "User.Read", "Files.Read", "Files.ReadWrite",
                          "Calendars.Read", "Calendars.ReadWrite"]),
}

_RESERVED = frozenset("""
    cookie cookie2 set-cookie host connection content-length content-type content-encoding
    upgrade trailer expect forward forwarded transfer-encoding te keep-alive via origin referer
    x-http-method-override x-method-override x-original-url x-rewrite-url
""".split())


def options(auth, p):
    """Keep even the optional username and header details in the private vault."""
    if auth == "basic":
        username = p.get("username", "")
        require(isinstance(username, str) and len(username) <= 256 and username.isprintable()
                and ":" not in username, "Invalid Basic username")
        return {"username": username}
    if auth not in ("header", "query"):
        return {}
    field = p.get("field", "")
    require(isinstance(field, str) and re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", field),
            "Enter a valid header or query name")
    if auth == "query":
        return {"field": field}
    normalized = field.lower().replace("_", "-")
    require(normalized not in _RESERVED and not normalized.startswith(("proxy-", "x-forwarded-", "sec-")),
            "Use an API authentication header")
    scheme = p.get("scheme", "")
    require(isinstance(scheme, str) and re.fullmatch(r"[A-Za-z0-9_.+-]{0,64}", scheme),
            "Invalid authorization scheme")
    return {"field": field, "scheme": scheme}


def inject(headers, target, credential):
    """Called only after approval, origin matching and public destination validation."""
    auth, secret = credential["auth"], credential.get("secret")
    if auth == "none":
        return target, ()
    require(auth in FORMATS and secret, "Missing website credentials", 403)
    params = options(auth, credential.get("options", {}))
    if auth == "query":
        url, field = httpx.URL(target), params["field"]
        require(field.casefold() not in {k.casefold() for k in url.params.keys()},
                "Remove the authentication parameter from the URL")
        # Preserve the encoding and order of all existing parameters.
        pair = str(httpx.QueryParams({field: secret})).encode("ascii")
        return url.copy_with(query=(url.query + b"&" if url.query else b"") + pair), (
            quote(secret, safe=""), quote_plus(secret), secret)
    field, value = "Authorization", secret
    if auth in ("bearer", "token"):
        value = auth.capitalize() + " " + secret
    elif auth in ("basic", "basic-key"):
        require(auth != "basic-key" or ":" not in secret, "A Basic username cannot contain a colon")
        pair = secret + ":" if auth == "basic-key" else params["username"] + ":" + secret
        value = "Basic " + base64.b64encode(pair.encode()).decode("ascii")
    elif auth == "header":
        field = params["field"]
        value = (params["scheme"] + " " if params["scheme"] else "") + secret
    else:
        field = auth
    require(field.lower() not in {k.lower() for k in headers}, "Duplicate authentication header")
    headers[field] = value
    return target, (value.removeprefix("Basic "), secret)
