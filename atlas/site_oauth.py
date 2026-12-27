"""Desktop OAuth authorization code flow. Only the loopback callback listens locally."""
import base64
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import os
import re
import secrets
import threading
import time
from urllib.parse import parse_qs, urlencode, urlsplit

from .site_auth import PRESETS
from .store import AtlasError, require

ISSUERS = {
    "google": ("https://accounts.google.com/o/oauth2/v2/auth", "https://oauth2.googleapis.com/token"),
    "microsoft": ("https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
                  "https://login.microsoftonline.com/common/oauth2/v2.0/token"),
}
LIFETIME = 600


def config(issuer):
    key = "ATLAS_" + issuer.upper() + "_CLIENT_"
    return os.environ.get(key + "ID", "").strip(), os.environ.get(key + "SECRET", "").strip()


def issuer_for(row):
    preset = PRESETS.get(row.get("preset"), {})
    require(row["provider"] == "site" and row["method"] == "oauth"
            and row["origin"] == preset.get("origin") and preset.get("issuer") in ISSUERS,
            "Invalid authorization service")
    return preset["issuer"]


class _CallbackHandler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass  # Request paths can contain a short-lived code.

    def do_GET(self):
        callback = self.server
        try:
            address = urlsplit(self.path)
            args = parse_qs(address.query, max_num_fields=32, keep_blank_values=True)
            state, = args.get("state", [])
            if (self.headers.get("Host") != callback.host or address.path != "/" or address.netloc
                    or not secrets.compare_digest(state, callback.state) or callback.done.is_set()):
                raise ValueError
            code, = args.get("code", [""])
            if not code and "error" not in args:
                raise ValueError
        except (ValueError, TypeError):
            self.send_error(400, "Invalid callback")
            return
        callback.code = code if "error" not in args else ""
        callback.done.set()
        body = b"Return to Research Atlas to finish connecting. You can close this tab."
        if not callback.code:
            body = b"Authorization cancelled. Return to Research Atlas to try again."
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'none'")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class Callback(HTTPServer):
    allow_reuse_address = False
    timeout = 0.5

    def __init__(self, issuer):
        try:
            super().__init__(("127.0.0.1", 0), _CallbackHandler)
        except OSError:
            raise AtlasError("Could not start the local sign-in callback.", 409) from None
        self.host = ("localhost" if issuer == "microsoft" else "127.0.0.1") + ":" + str(self.server_port)
        self.redirect = "http://" + self.host + "/"
        self.done = threading.Event()
        self.code = ""
        self.state = secrets.token_urlsafe(32)

    def get_request(self):
        request, addr = super().get_request()
        request.settimeout(2)
        return request, addr

    def handle_error(self, *args):
        pass  # No callback data in stderr, even on broken browser connections.

    def listen(self, deadline):
        with self:
            while not self.done.is_set() and time.monotonic() < deadline:
                self.handle_request()


def begin(row, p, previous):
    issuer = issuer_for(row)
    configured, secret = config(issuer)
    client = configured or p.get("client")
    require(isinstance(client, str) and re.fullmatch(r"[a-zA-Z0-9._-]{4,256}", client),
            "Enter a desktop OAuth client ID.")
    private = {"client": client}
    if issuer == "google":
        secret = (secret if configured else "") or p.get("client_secret", "")
        require(isinstance(secret, str) and secret.isascii() and secret.isprintable()
                and len(secret) <= 4096, "Invalid desktop client secret")
        if secret:
            private["client_secret"] = secret
    permitted = PRESETS[row["preset"]]["scopes"]
    selected = p.get("scopes", previous["scopes"] if previous else permitted[:1])
    require(isinstance(selected, list) and selected and all(s in permitted for s in selected),
            "Choose at least one supported permission")
    row["scopes"] = [s for s in permitted if s in selected]
    scopes = list(row["scopes"])
    if issuer == "microsoft":
        scopes.append("offline_access")
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    callback = Callback(issuer)
    query = dict(response_type="code", client_id=client, redirect_uri=callback.redirect, state=callback.state,
                 code_challenge_method="S256", code_challenge=challenge, scope=" ".join(scopes))
    if issuer == "google":
        query.update(access_type="offline", prompt="consent")
    else:
        query.update(prompt="select_account", response_mode="query")
    return ISSUERS[issuer][0] + "?" + urlencode(query), dict(
        row=row, previous=previous, client=client, private=private, callback=callback,
        verifier=verifier, retry=0, interval=1, end=time.monotonic() + LIFETIME)


def granted(row, result):
    """Providers can omit scope when unchanged, or grant a subset after consent."""
    if "scope" not in result:
        return True
    if not isinstance(result["scope"], str):
        return False
    actual = set(result["scope"].split())
    if issuer_for(row) == "microsoft":
        actual = {item.removeprefix("https://graph.microsoft.com/") for item in actual}
    return set(row["scopes"]).issubset(actual)


def exchange(pending, remote):
    cb, private = pending["callback"], pending["private"]
    require(cb.code, "Authorization declined. Please try again.", 403)
    form = dict(grant_type="authorization_code", client_id=private["client"], code=cb.code,
                redirect_uri=cb.redirect, code_verifier=pending["verifier"])
    if private.get("client_secret"):
        form["client_secret"] = private["client_secret"]
    result = remote(ISSUERS[issuer_for(pending["row"])][1], form=form)
    require(result.get("access_token") and result.get("expires_in")
            and str(result.get("token_type", "Bearer")).lower() == "bearer",
            "Authorization failed. Check the OAuth app, redirect URI and permissions.", 403)
    require(granted(pending["row"], result),
            "Some permissions were declined. Select only the permissions you want to grant and try again.", 403)
    require(result.get("refresh_token"), "No refresh token. Grant offline access and try again.", 403)
    return result
