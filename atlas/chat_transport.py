"""Remember a successful native Codex HTTPS fallback for this library and route."""

import os
import re
import tomllib
from pathlib import Path

from .network_routes import cli_proxy_env, model_policy
from .store import AtlasError, db, dump, set_setting, setting, sha


HTTP_PROVIDER = "atlas-openai-https"
CONTEXT_SETTINGS = ("model_context_window", "model_auto_compact_token_limit", "model_auto_compact_token_limit_scope")


def context_policy(config):
    # Atlas keeps its own CLI home. Inherit only the user's native token policy;
    # leave absent keys absent so Codex chooses the defaults for the actual model.
    home = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex"))

    def read(path):
        try:
            with path.open("rb") as source:
                return tomllib.load(source)
        except (OSError, tomllib.TOMLDecodeError):
            return {}

    user = read(home / "config.toml")
    name = user.get("profile")
    if isinstance(name, str) and re.fullmatch(r"[A-Za-z0-9_-]+", name):
        profiles = user.get("profiles")
        legacy = profiles.get(name, {}) if isinstance(profiles, dict) else {}
        if isinstance(legacy, dict):
            user.update(legacy)
        user.update(read(home / (name + ".config.toml")))
    policy = {}
    for key in CONTEXT_SETTINGS:
        value = config.get(key) if config.get(key) is not None else user.get(key)
        if (key == "model_auto_compact_token_limit_scope" and value in ("total", "body_after_prefix")
                or key != "model_auto_compact_token_limit_scope" and type(value) is int):
            policy[key] = value
    return policy


def route_key(config, network=None):
    if (config.get("model_provider") or "openai") != "openai":
        return None
    # These are the proxy variables forwarded by cli_environment. Store only a digest.
    network = network or model_policy()
    env = cli_proxy_env(network)
    route = [
        config.get("openai_base_url"), config.get("chatgpt_base_url"),
        *(env.get(k) for k in ("HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY")),
    ]
    mode = network["mode"]
    if mode != "system":
        route.append(mode)
    return "chat.cli_http:" + sha(dump(route).encode())


def session_route(config, fallback_key):
    if fallback_key or config is None:
        return fallback_key
    provider = config.get("model_provider")
    settings = (config.get("model_providers") or {}).get(provider, {})
    env = cli_proxy_env()
    proxies = [env.get(k) for k in ("HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY")]
    return "native:" + sha(dump([provider, settings, proxies]).encode())


def read_config(rpc, folder, check):
    try:
        return rpc.request("config/read", {"cwd": str(folder)}, check)["config"]
    except (AtlasError, KeyError):
        # Older clients can still run with their negotiated transport.
        return None


def thread_options(rpc, folder, check):
    return transport_options(read_config(rpc, folder, check))


def transport_options(config):
    if config is None:
        return None, {}
    policy = context_policy(config)
    overrides = {"config": policy} if policy else {}
    network = model_policy()
    key = route_key(config, network)
    if not key:
        return None, overrides
    with db() as c:
        use_http = setting(c, key, False)
    if not use_http and not network["https_only"]:
        # A resumed thread may have used the HTTPS alias on a different route.
        return key, {"modelProvider": "openai", **overrides}
    provider = {
        "name": "OpenAI",
        "wire_api": "responses",
        "requires_openai_auth": True,
        "supports_websockets": False,
    }
    if config.get("openai_base_url"):
        provider["base_url"] = config["openai_base_url"]
    return key, {
        "modelProvider": HTTP_PROVIDER,
        "config": {**policy, "model_providers": {HTTP_PROVIDER: provider}},
    }


def needs_transport_fork(rpc, thread_id, options, check):
    requested = options.get("modelProvider")
    if requested not in ("openai", HTTP_PROVIDER):
        return False
    try:
        thread = rpc.request("thread/read", {"threadId": thread_id, "includeTurns": False}, check)["thread"]
    except (AtlasError, KeyError):
        return False
    return {thread.get("modelProvider"), requested} == {"openai", HTTP_PROVIDER}


def fallback_notice(message):
    return isinstance(message, str) and message.startswith("Falling back from WebSockets to HTTPS transport.")


def connection_failure(error):
    info = (error or {}).get("codexErrorInfo")
    if not isinstance(info, dict):
        return False
    return any(
        name in info and not (info[name] or {}).get("httpStatusCode")
        for name in ("httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected")
    )


def remember(key, use_http):
    with db(True) as c:
        set_setting(c, key, use_http)
