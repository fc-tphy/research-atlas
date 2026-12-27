"""User-initiated, library-local repair of model connections."""

import asyncio
import ipaddress
import os
import plistlib
import re
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

import httpx

from . import ai_permissions, budget, connection_usage, model_connections, network_routes as routes
from .store import AtlasError, db, dump, require, set_setting, setting, uid

# Connectivity probes only use HTTPS origins, never a URL supplied by a model,
# a user's prompt, an API key, the CLI login, a redirect, or an API path.
ORIGINS = {
    "codex": "https://chatgpt.com",
    "claude-cli": "https://api.anthropic.com",
    "gemini-cli": "https://generativelanguage.googleapis.com",
    "agy": "https://cloudcode-pa.googleapis.com",
    "api": "https://api.openai.com",
}


def proxy_address(value):
    require(isinstance(value, str), "请输入代理地址和端口")
    value = value.strip()
    require(0 < len(value) <= 512 and not re.search(r"[\s\\@?#%\x00-\x1f\x7f]", value),
            "请使用不含账号、密码或路径的代理地址")
    try:
        parts = urlsplit(value if "://" in value else "http://" + value)
        host, port = parts.hostname, parts.port
    except ValueError as exc:
        raise AtlasError("代理地址或端口无效") from exc
    require(parts.scheme in ("http", "https") and host and port and parts.path in ("", "/"),
            "请填写 HTTP 或 HTTPS 代理的地址和端口")
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        require(len(host) <= 253 and all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", v)
                                        for v in host.split(".")) and not re.fullmatch(r"[\d.]+", host),
                "代理地址或端口无效")
    else:
        require(not ip.is_unspecified and not ip.is_multicast, "代理地址或端口无效")
        host = f"[{ip}]" if ip.version == 6 else str(ip)
    return f"{parts.scheme}://{host}:{port}"


def normalize(p):
    mode = p.get("mode")
    require(mode in ("system", "direct", "manual"), "网络连接方式无效")
    return {"mode": mode, "proxy": proxy_address(p.get("proxy")) if mode == "manual" else "",
            "https_only": p.get("https_only") is True}


def saved_mac_proxies():
    """Candidates for an explicit repair when the live Mac proxy API is empty.

    Only look at the current network location. An inactive interface may
    still have a saved port, so never route traffic based on this alone.
    """
    if sys.platform != "darwin":
        return []
    try:
        with Path("/Library/Preferences/SystemConfiguration/preferences.plist").open("rb") as source:
            prefs = plistlib.load(source)
        location = prefs["Sets"][prefs["CurrentSet"].rsplit("/", 1)[-1]]
        candidates = []
        for identifier in location["Network"]["Service"]:
            service = prefs["NetworkServices"].get(identifier, {})
            proxy = service.get("Proxies", {})
            if service.get("__INACTIVE__") or proxy.get("__INACTIVE__"):
                continue
            for scheme in ("HTTPS", "HTTP"):
                host = proxy.get(scheme + "Proxy")
                port = proxy.get(scheme + "Port")
                if (proxy.get(scheme + "Enable") and host in ("127.0.0.1", "::1", "localhost")
                        and type(port) is int and 0 < port < 65536):
                    candidates.append("http://" + ("[::1]" if host == "::1" else host) + ":" + str(port))
        return list(dict.fromkeys(candidates))
    except (OSError, ValueError, AttributeError, TypeError, KeyError, plistlib.InvalidFileException):
        return []


def local_proxies():
    result = []
    system = routes.system_routes()
    for key in ("https", "http", "all"):
        var = key + "_proxy"
        for value in (system.get(key), os.getenv(var.upper()), os.getenv(var)):
            if not value:
                continue
            try:
                proxy = proxy_address(value)
            except AtlasError:
                continue
            if urlsplit(proxy).hostname in ("127.0.0.1", "::1", "localhost") and proxy not in result:
                result.append(proxy)
    return result


def target_origin(conn):
    from .provider_cli import is_agy

    kind = conn["protocol"]
    if kind in ("codex", "codex-exec"):
        return ORIGINS["api" if os.environ.get("OPENAI_API_KEY") else "codex"]
    if kind in model_connections.CLI_PROTOCOLS:
        return ORIGINS.get("agy" if is_agy(conn) else kind)
    parts = urlsplit(conn["url"])
    if parts.scheme == "https" and parts.username is None and routes.external_host(parts):
        return "https://" + parts.netloc
    return None


def describe(c):
    targets = []
    for ident in dict.fromkeys([*setting(c, "model.connections", {}), *model_connections.BUILTINS]):
        conn = model_connections.definition(c, ident)
        if not model_connections.registered(c, conn):
            continue
        origin = target_origin(conn)
        if origin:
            targets.append({"id": ident, "origin": origin, "label": conn["label"]})
    if not targets:
        targets = [{"id": ":" + k, "origin": ORIGINS[k], "label": name} for k, name in (
            ("api", "OpenAI"), ("gemini-cli", "Google"), ("claude-cli", "Anthropic"))]
    local = local_proxies()
    active = routes.system_routes(models=True)
    return {"policy": setting(c, routes.MODEL_NETWORK_KEY, routes.DEFAULT_NETWORK),
            "targets": targets, "local": local, "active": active,
            "saved_local": [] if local or active else saved_mac_proxies(),
            "background": ai_permissions.defaults(c)["background_connection"]}


async def probe(origin, proxy):
    started = time.monotonic()
    try:
        async with asyncio.timeout(6), httpx.AsyncClient(
            trust_env=False, proxy=proxy, follow_redirects=False, timeout=5
        ) as client:
            response = await client.head(origin + "/")
        status = response.status_code
        # A 401, a missing home page or a disallowed HEAD still proves that
        # the authenticated TLS connection reached a responding HTTP server.
        ok = 200 <= status < 400 or status in (401, 404, 405)
        return {"ok": ok, "status": status, "ms": round(1000 * (time.monotonic() - started))}
    except (TimeoutError, httpx.TimeoutException):
        reason = "timeout"
    except httpx.ProxyError:
        reason = "proxy"
    except (httpx.HTTPError, OSError, ValueError, ImportError):
        reason = "connection"
    return {"ok": False, "reason": reason}


def advise(candidates):
    """A single, tool-free, metered request. The model can only return an index."""
    from . import provider_api

    check_by = time.monotonic() + 18

    def check():
        if time.monotonic() >= check_by:
            raise TimeoutError()

    options = [{k: r[k] for k in ("mode", "status", "ms", "current")} for r in candidates]
    messages = [{"role": "user", "content": (
        "Pick a reliable network route for model requests suffering repeated reconnects. "
        "Prefer working proxies where provided and lower latency. current=true is the previous route. "
        "Reply with only the zero-based index of this list. " + dump(options))}]
    with db(True) as c:
        if ai_permissions.waiting_for_model(c):
            return None
        ident = ai_permissions.defaults(c)["background_connection"]
        conn = model_connections.definition(c, ident)
        config = ai_permissions.background_options(c)
        model = model_connections.run_route(c, conn, config["model"])["model"]
        if not model:
            return None
        if conn["protocol"] == "codex":
            binary = model_connections.cli_program(conn)
            if not binary:
                return None
            # Reuse the same authenticated CLI in an isolated read-only, ephemeral session.
            conn = {**conn, "protocol": "codex-exec", "cli_path": binary}
        pricing = connection_usage.check(c, ident)
        reservation = budget.reserve(c, uid("network"), model, messages, pricing, connection=ident)
        rates = pricing or connection_usage.saved_rates(c, ident, model)
    args = {"model": model, "messages": messages, "stream": False}
    if pricing:
        args["max_completion_tokens"] = pricing["max_output_tokens"]
    data = {}
    try:
        response = provider_api.complete(conn, args, config["effort"], check)
        if not response.is_success:
            return None
        data = response.json()
        text = (data.get("message") or data["choices"][0]["message"])["content"].strip()
        if re.fullmatch(r"[0-9]{1,3}", text) and int(text) < len(candidates):
            return int(text)
    finally:
        with db(True) as c:
            usage = data.get("usage") if isinstance(data, dict) else None
            if conn["protocol"] == "ollama" and isinstance(data, dict) and data:
                usage = {"prompt_tokens": data.get("prompt_eval_count"), "completion_tokens": data.get("eval_count")}
            if usage or data:
                connection_usage.record(c, ident, usage)
            if model_connections.backend(conn) == "api" and (data or pricing):
                budget.settle(c, reservation, usage, rates, model=model,
                              standard=ident == "api" and conn["url"] == model_connections.BUILTINS["api"][2])


async def update(p):
    action = p.get("action")
    require(action in ("test", "save", "repair", "reset"), "网络操作无效")
    with db() as c:
        initial = describe(c)
    previous = initial["policy"]
    require(previous == p.get("previous"), "网络设置已更改，请刷新后重试", 409)
    if action == "reset":
        chosen = routes.DEFAULT_NETWORK
        result = {"checks": []}
    else:
        policy = normalize(p)
        origin = next((r["origin"] for r in initial["targets"] if r["id"] == p.get("target")), None)
        require(origin, "请重新选择要检测的连接")
        choices = [policy]
        system_proxy = routes.system_model_proxy(origin)
        if action == "repair":
            # No port scanning, PAC evaluation or third-party proxy lists.
            # A direct trial alongside a proxy requires the user's opt-in.
            policy["https_only"] = True
            proxies = list(dict.fromkeys(filter(None, [policy["proxy"], previous["proxy"], system_proxy, *initial["local"],
                                                        *initial["saved_local"]])))
            choices = [policy.copy() if policy["mode"] == "system" and v == system_proxy
                       else {**policy, "mode": "manual", "proxy": v} for v in proxies]
            if policy["mode"] == "direct" or p.get("try_direct") is True or (
                    not proxies and not any(
                        value for key, value in os.environ.items()
                        if key.upper() in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"))):
                choices.append({**policy, "mode": "direct" if proxies or policy["mode"] == "direct" else "system", "proxy": ""})
            require(choices, "未检测到本机代理，请填写代理地址和端口")
        async def test(item):
            proxy = system_proxy if item["mode"] == "system" else item["proxy"] or None
            checked = await probe(origin, proxy)
            return {**item, **checked, "current": item["mode"] == previous["mode"] and item["proxy"] == previous["proxy"]}

        checks = await asyncio.gather(*(test(item) for item in choices))
        result = {"checks": checks, "origin": origin}
        valid = [r for r in checks if r["ok"]]
        if action == "test" or not valid:
            return {**result, "saved": False, "policy": previous}
        chosen = normalize(min(valid, key=lambda v: (v["mode"] == "direct", v["ms"])))
        if action == "repair":
            index = None
            token = routes.trial_network.set(chosen)
            try:
                index = await asyncio.to_thread(advise, valid)
            except Exception:
                # Lost credentials, a disabled model or an offline advisor must
                # never prevent local recovery. Only verified choices can win.
                pass
            finally:
                routes.trial_network.reset(token)
            if index is not None:
                chosen = normalize(valid[index])
            result["advisor"] = "model" if index is not None else "local"
        if chosen["mode"] == "system":
            require(routes.system_model_proxy(origin) == system_proxy, "网络设置已更改，请刷新后重试", 409)
    with db(True) as c:
        require(setting(c, routes.MODEL_NETWORK_KEY, routes.DEFAULT_NETWORK) == previous,
                "网络设置已更改，请刷新后重试", 409)
        set_setting(c, routes.MODEL_NETWORK_KEY, chosen)
    return {**result, "saved": True, "policy": chosen}
