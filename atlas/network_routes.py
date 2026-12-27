"""Resolve live macOS proxy settings and library-local overrides for AI transports."""

import ipaddress
import os
import sys
from contextvars import ContextVar
from urllib import request
from urllib.parse import urlsplit


def system_routes(*, models=False):
    # Finder launches generally have no *_PROXY variables. Model connections
    # can follow a configured network proxy. Other clients remain loopback-only.
    # The Mac window can attach to a service launched by atlasctl. Its workers
    # need the same route even when they did not start inside the bundle.
    if sys.platform != "darwin":
        return {}
    try:
        configured = request.getproxies_macosx_sysconf()
    except (AttributeError, OSError):
        return {}
    routes = {}
    allowed_schemes = ("http", "https") if models else ("http",)
    for scheme in ("https", "http"):
        try:
            endpoint = urlsplit(configured.get(scheme, ""))
            if (endpoint.scheme in allowed_schemes and endpoint.hostname
                    and (models or endpoint.hostname in ("localhost", "127.0.0.1", "::1"))
                    and endpoint.port and endpoint.username is None and endpoint.path in ("", "/")
                    and not endpoint.query and not endpoint.fragment):
                routes[scheme] = endpoint.scheme + "://" + endpoint.netloc
        except ValueError:
            continue
    return routes


MODEL_NETWORK_KEY = "model.network"
DEFAULT_NETWORK = {"mode": "system", "proxy": "", "https_only": False}
# An AI diagnostic may need a working route before it can recommend one.
# Keep that trial local to its task, including any child CLI process.
trial_network = ContextVar("atlas_network_trial", default=None)


def model_policy():
    if trial_network.get() is not None:
        return trial_network.get()
    from .store import data_path, db, setting
    if not data_path("atlas.sqlite").is_file():
        return DEFAULT_NETWORK
    with db() as c:
        return setting(c, MODEL_NETWORK_KEY, DEFAULT_NETWORK)


def cli_proxy_env(policy=None):
    policy = policy or model_policy()
    if policy["mode"] == "direct":
        return {"NO_PROXY": "*"}
    if policy["mode"] == "manual":
        return {"HTTP_PROXY": policy["proxy"], "HTTPS_PROXY": policy["proxy"],
                "NO_PROXY": "localhost,127.0.0.1,::1,.localhost,.local"}
    routes = system_routes(models=True)
    result = {}
    for key in ("HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"):
        value = os.environ.get(key, os.environ.get(key.lower()))
        if value is None:
            value = routes.get(key.split("_")[0].lower())
        if value is not None:
            result[key] = value
    if routes:
        bypass = [v.strip() for v in result.get("NO_PROXY", "").split(",") if v.strip()]
        result["NO_PROXY"] = ",".join(dict.fromkeys([*bypass, "localhost", "127.0.0.1", "::1"]))
    return result


def codex_proxy_flags():
    # Atlas launches Codex with an isolated CODEX_HOME. Set this at process
    # start, before sign-in, routing discovery or the first thread request.
    follow = "true" if model_policy()["mode"] == "system" else "false"
    return ["-c", "features.respect_system_proxy=" + follow,
            "-c", "features.system_proxy_fallback=" + follow]


def cli_process_env():
    policy = model_policy()
    env = os.environ.copy()
    if policy["mode"] != "system":
        # Some clients prioritise lowercase proxies, others fall back to ALL_PROXY.
        for key in tuple(env):
            if key.upper() in ("HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY"):
                del env[key]
    overrides = cli_proxy_env(policy)
    env.update(overrides)
    if policy["mode"] != "system":
        env.update({key.lower(): value for key, value in overrides.items()})
    return env


def external_host(parts):
    host = (parts.hostname or "").lower().rstrip(".")
    if not host or host.endswith((".local", ".localhost", ".localdomain")):
        return False
    try:
        addr = ipaddress.ip_address(host)
        return addr.is_global and not addr.is_multicast
    except ValueError:
        return "." in host


def model_proxy_for(url):
    parts = urlsplit(str(url))
    if not external_host(parts):
        return None
    policy = model_policy()
    if policy["mode"] == "system":
        return system_model_proxy(url)
    return policy["proxy"] if policy["mode"] == "manual" else None


def system_model_proxy(url):
    parts = urlsplit(str(url))
    routes = system_routes(models=True)
    if not external_host(parts) or request.proxy_bypass(parts.hostname.rstrip(".")):
        return None
    # Read the current OS configuration for each request. Never persist this
    # resolved address as the user's manual proxy.
    return routes.get(parts.scheme)


def proxy_for(url):
    routes = system_routes()
    if not routes:
        return None
    parts = urlsplit(str(url))
    if not external_host(parts) or request.proxy_bypass(parts.hostname.rstrip(".")):
        return None
    return routes.get(parts.scheme)


def verified_tunnel(extensions):
    # httpcore 1.0.9 honours sni_hostname on direct TLS but defaults to the
    # CONNECT target on a proxy. Keep CONNECT pinned to the validated address
    # and validate the certificate against the original host, never the proxy.
    async def trace(event, info):
        if event == "proxy.start_tls.started":
            info["server_hostname"] = extensions["sni_hostname"]

    return {**extensions, "trace": trace}

