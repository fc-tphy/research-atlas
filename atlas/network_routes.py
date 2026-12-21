"""Reuse the Mac's configured local HTTP(S) proxy without changing system settings."""

import ipaddress
import os
import sys
from urllib import request
from urllib.parse import urlsplit


def system_routes():
    # Finder launches generally have no *_PROXY variables. Do not forward
    # credentials or automatically choose a third-party proxy from the network.
    # The Mac window can attach to a service launched by atlasctl. Its workers
    # need the same route even when they did not start inside the bundle.
    if sys.platform != "darwin":
        return {}
    try:
        configured = request.getproxies_macosx_sysconf()
    except (AttributeError, OSError):
        return {}
    routes = {}
    for scheme in ("https", "http"):
        try:
            endpoint = urlsplit(configured.get(scheme, ""))
            if (endpoint.scheme == "http" and endpoint.hostname in ("localhost", "127.0.0.1", "::1")
                    and endpoint.port and endpoint.username is None and endpoint.path in ("", "/")
                    and not endpoint.query and not endpoint.fragment):
                routes[scheme] = "http://" + endpoint.netloc
        except ValueError:
            continue
    return routes


def cli_proxy_env():
    routes = system_routes()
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


def proxy_for(url):
    routes = system_routes()
    if not routes:
        return None
    parts = urlsplit(str(url))
    host = (parts.hostname or "").lower().rstrip(".")
    if not host or host.endswith((".local", ".localhost")):
        return None
    try:
        addr = ipaddress.ip_address(host)
        if not addr.is_global or addr.is_multicast:
            return None
    except ValueError:
        if "." not in host:
            return None
    if request.proxy_bypass(host):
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

