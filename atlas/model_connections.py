"""Library-owned provider connections. Only public settings enter run snapshots."""

import json
import os
import re
import shutil
import platform
import time
from pathlib import Path

from .store import NAMES, atomic, data_path, require, set_setting, setting, sha

BUILTINS = {
    "codex": ("Codex", "codex", ""),
    "claude-cli": ("Claude Code", "claude-cli", ""),
    "gemini-cli": ("Gemini CLI", "gemini-cli", ""),
    "api": ("OpenAI API", "openai", "https://api.openai.com/v1"),
    "anthropic": ("Anthropic API", "anthropic", "https://api.anthropic.com/v1"),
    "google": (
        "Google Gemini API",
        "google",
        "https://generativelanguage.googleapis.com/v1beta",
    ),
    "ollama": ("Ollama", "ollama", "http://127.0.0.1:11434"),
}
COMMANDS = {"codex": "codex", "claude-cli": "claude", "gemini-cli": "gemini"}
CLI_PROTOCOLS = {*COMMANDS, "acp", "codex-exec"}
ENV = {
    "api": ("ATLAS_MODEL_KEY", "OPENAI_API_KEY"),
    "google": ("GEMINI_API_KEY", "GOOGLE_API_KEY"),
    "anthropic": ("ANTHROPIC_API_KEY",),
}
PROTOCOLS = {"openai", "responses", "anthropic", "google", "ollama"}


def definition(c, ident):
    configs = setting(c, "model.connections", {})
    require(ident in BUILTINS or ident in configs, "未找到模型连接", 404)
    label, protocol, url = BUILTINS.get(ident, ("", "openai", ""))
    old = setting(c, "preferences", {})
    model = old.get(
        {"codex": "codex_model", "api": "api_model", "ollama": "ollama_model"}.get(
            ident
        ),
        "",
    )
    return {
        "id": ident,
        "label": label,
        "protocol": protocol,
        "url": url,
        "model": model or "",
        **configs.get(ident, {}),
    }


def credential_path(conn):
    name = sha((conn["id"] + "\n" + conn["url"]).encode())
    return data_path("runtime/provider-keys/" + name)


def secret(conn):
    path = credential_path(conn)
    if path.is_file():
        return path.read_text()
    builtin = BUILTINS.get(conn["id"])
    if builtin and conn["url"] == builtin[2]:
        return next(
            (os.environ[k] for k in ENV.get(conn["id"], ()) if os.getenv(k)), ""
        )
    return ""


def find_command(name):
    dirs = [
        *os.get_exec_path(),
        str(Path.home() / ".local/bin"),
        str(Path.home() / ".npm-global/bin"),
        str(Path.home() / ".volta/bin"),
        str(Path.home() / ".bun/bin"),
        str(Path.home() / "Library/pnpm"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
    ]
    binary = shutil.which(name, path=os.pathsep.join(dirs))
    if not binary:
        # GUI launches can omit Node version managers from PATH.
        node_bins = sorted((Path.home() / ".nvm/versions/node").glob("v*/bin"),
                           key=lambda d: [int(n) for n in re.findall(r"\d+", d.parent.name)],
                           reverse=True)
        if node_bins:
            binary = shutil.which(name, path=os.pathsep.join(map(str, node_bins)))
    if not binary and name == "codex":
        arch = "aarch64" if platform.machine() in ("arm64", "aarch64") else "x86_64"
        matches = sorted(
            Path.home().glob(
                f".vscode/extensions/openai.chatgpt-*/bin/macos-{arch}/codex"
            )
        )
        binary = next(
            (str(p) for p in reversed(matches) if os.access(p, os.X_OK)), None
        )
    return os.path.abspath(binary) if binary else None


def cli_binary(protocol):
    if protocol == "agy":
        candidates = [find_command("agy"), Path.home()/".local/bin/agy",
                      Path.home()/".antigravity/antigravity/bin/agy"]
        return next((str(p) for p in candidates if p and Path(p).is_file() and os.access(p,os.X_OK)), None)
    return find_command(COMMANDS.get(protocol, protocol))


def cli_program(conn):
    """Never switch a manually selected executable to a different PATH entry."""
    path = conn.get("cli_path")
    if path:
        return path if os.path.isfile(path) and os.access(path, os.X_OK) else None
    return cli_binary(conn["protocol"]) if conn["protocol"] in COMMANDS else None


def agy_profile(command):
    """Recognise portable agy installs without opening any login or token file."""
    binary = Path(command)
    if binary.name != "agy" or binary.parent.name != "bin":
        return None
    profile = binary.parent.parent / "profile"
    app = profile / "antigravity-cli"
    if app.is_dir() and not (binary.is_symlink() or profile.is_symlink() or app.is_symlink()):
        return profile
    return None


def cli_fields(conn):
    return {key: conn[key] for key in ("cli_path", "cli_args", "cli_profile") if key in conn}


def registered(c, conn):
    """Provider templates and cached discovery results are not connections."""
    if conn.get("disconnected"):
        return False
    ident = conn["id"]
    if ident not in BUILTINS or "enabled_models" in conn or conn["model"] or conn.get("extra_models"):
        return True
    # Keep an established legacy connection, excluding empty stock records from failed probes.
    label, _, url = BUILTINS[ident]
    if conn["url"] != url or conn["label"] != label:
        return True
    if ident not in COMMANDS and credential_path(conn).is_file():
        return True
    cached = setting(c, catalog_key(ident), {})
    if not cached.get("items"):
        return False
    if ident in setting(c, "model.connections", {}):
        return True
    settings = setting(c, "ai_permissions", {})
    if settings.get("background_connection") == ident or (
        ident == "codex" and settings.get("background_model") and not settings.get("background_connection")
    ):
        return True
    if any(setting(c, "model.module." + workspace, "") == ident for workspace in NAMES):
        return True
    return bool(c.execute("""SELECT 1 FROM runs
        WHERE status='succeeded' AND coalesce(json_extract(snapshot,'$.connection'), backend)=? LIMIT 1""", (ident,)).fetchone())


def local_clis(c):
    """List saved programs and detected tools without starting any process."""
    found, seen = [], set()
    manual = [k for k, value in setting(c, "model.connections", {}).items() if value.get("cli_path")]
    for ident in dict.fromkeys([*manual, *COMMANDS]):
        conn = definition(c, ident)
        path = cli_program(conn)
        if path:
            key = (conn["protocol"], path, tuple(conn.get("cli_args", [])), conn.get("cli_profile"))
            if key in seen:
                continue
            seen.add(key)
            found.append({"id": ident, "label": conn["label"], "path": path,
                          "connected": registered(c, conn), **({"protocol": conn["protocol"], "cli_args": conn.get("cli_args", [])} if ident not in COMMANDS else {}), **({"cli_profile": conn["cli_profile"]} if conn.get("cli_profile") else {})})
    # Only offer discovered paths. Starting a third-party launcher requires an explicit test.
    path = cli_binary("agy")
    if path and not any(r["path"] == path for r in found):
        found.append({"id":"agy_" + sha(path.encode())[:12], "label":"Antigravity CLI",
                      "path":path, "manual":True, "connected":False, "has_profile":bool(agy_profile(path))})
    for name, label in (("qwen", "Qwen Code"), ("opencode", "OpenCode")):
        binary = cli_binary(name)
        if binary and not any(row["path"] == binary for row in found):
            found.append({"id": name, "label": label, "path": binary, "manual": True, "connected": False})
    return {"items": found}


def describe(conn):
    protocol = conn["protocol"]
    cli = protocol in CLI_PROTOCOLS
    has_key = bool(secret(conn)) if not cli else False
    path = cli_program(conn) if cli else None
    ready = bool(path) if cli else bool(has_key or conn["id"] not in ENV)
    return {"ready": ready and not conn.get("disconnected"), "has_key": has_key,
            "custom": conn["id"] not in BUILTINS, "path": path}


def status(c, conn):
    from . import connection_usage

    info = {**conn, **describe(conn)}
    result = catalog(c, conn)
    count = len(result["items"])
    verified = sum(not (m.get("manual") or m.get("previous")) for m in result["items"])
    # A built-in address or an installed CLI alone doesn't configure a model.
    return {**{k: info[k] for k in ("id", "label", "protocol", "url", "ready", "custom", "has_key", "path")},
            "limited": connection_usage.policy(c, conn["id"]).get("enabled") is True,
            "available": info["ready"] and bool(count), "count": count, "verified": verified,
            "checked_at": result["checked_at"], "check_failed": result["check_failed"],
            **({"provider": conn["provider"]} if conn.get("provider") else {}),
            "managed": "enabled_models" in conn, **cli_fields(conn)}


def listing(c, workspace=""):
    ids = dict.fromkeys([*setting(c, "model.connections", {}), *BUILTINS])
    connections = (definition(c, k) for k in ids)
    items = [status(c, conn) for conn in connections if registered(c, conn)]
    selected = module_choice(c, workspace) if workspace else ""
    if not any(m["id"] == selected and m["available"] for m in items):
        selected = ""
    return {"items": items, "selected": selected}


def module_choice(c, workspace):
    require(workspace in NAMES, "工作区无效")
    return setting(c, "model.module." + workspace, "codex")


def select(c, workspace, ident):
    module_choice(c, workspace)
    conn = definition(c, ident)
    require(registered(c, conn) and status(c, conn)["available"], "请先配置模型连接", 424)
    set_setting(c, "model.module." + workspace, ident)
    return {"selected": ident}


def catalog_key(ident):
    return "chat.models" if ident == "codex" else "model.catalog." + ident


def _codex_metadata(missing):
    """Restore names for configured IDs when a different native session has a shorter list."""
    if not missing:
        return {}
    try:
        path = data_path("runtime/cli/model-list/models_cache.json")
        raw = json.loads(path.read_text())
        return {m["slug"]: {"label": m.get("display_name") or m["slug"],
                            "effort": m.get("default_reasoning_level"),
                            "efforts": [v["effort"] for v in m.get("supported_reasoning_levels") or []]}
                for m in raw["models"] if m.get("slug") in missing and m.get("visibility") == "list"}
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return {}


def catalog(c, conn, manage=False):
    """Discovery and membership are separate. Refreshing never re-enables a removed ID."""
    from . import chat_models

    cached = setting(c, catalog_key(conn["id"]), {})
    entries = {}
    for item in cached.get("items", []):
        ident = item["id"]
        entries[ident] = {
            **item, "label": item.get("label") or ident, "efforts": item.get("efforts") or [],
        }
    enabled = conn.get("enabled_models")
    # Existing libraries keep their previous choices until the first membership edit.
    configured = enabled if enabled is not None else [conn["model"], *conn.get("extra_models", [])]
    missing = set(filter(bool, configured)) - entries.keys()
    metadata = conn.get("model_metadata", {})
    previous = _codex_metadata(missing - metadata.keys()) if conn["id"] == "codex" else {}
    for ident in configured:
        if not ident:
            continue
        info = metadata.get(ident) or previous.get(ident, {})
        if ident not in entries:
            entries[ident] = {"id": ident, "label": ident, "efforts": [], **info,
                              "previous": bool(info and not info.get("manual")), "manual": not info or bool(info.get("manual"))}
        item = entries[ident]
        if info.get("effort_override") and conn["protocol"] not in CLI_PROTOCOLS:
            item["effort_override"] = item["efforts"] = info["effort_override"]
            item["effort_source"] = "manual"
            if item.get("effort") not in item["efforts"]:
                item.pop("effort", None)
        elif not item["efforts"] and item.get("effort_source") != "provider":
            if info.get("effort_source") in ("provider", "documented"):
                from .model_efforts import FIELDS
                item.update({k: info[k] for k in FIELDS if k in info})
            elif not item.get("effort_source") or info.get("effort_source") == "manual":
                item["efforts"] = info.get("efforts") or (conn.get("efforts", []) if ident == conn["model"] else [])
    needs_detection = False
    if conn["protocol"] not in CLI_PROTOCOLS:
        from . import model_efforts
        for name, item in entries.items():
            if model_efforts.repair_cached_controls(conn, item):
                if enabled is None or name in enabled:
                    needs_detection = True
                continue
            # Previous releases filled in unlabelled choices based on model-name patterns.
            legacy = (not item.get("effort_source") and not item.get("manual")
                      and item.get("effort_labels") == {} and conn["protocol"] in ("openai", "google"))
            if legacy or item.get("effort_source") in ("inferred", "openai_docs"):
                if enabled is None or name in enabled:
                    needs_detection = True
                item.update(model_efforts.documented(conn, name))
                if not item["efforts"]:
                    item.pop("effort", None)
            elif item.get("effort_source") in (None, "unknown") and not item["efforts"]:
                item.update(model_efforts.documented(conn, name))
    active = entries if enabled is None else {k: entries[k] for k in enabled if k in entries}
    preferred = conn["model"] if conn["model"] in active else ""
    resolved = preferred or next((k for k, m in active.items() if m.get("default")), "") or next(iter(active), "")
    for ident, item in entries.items():
        item["default"] = ident == resolved
    result = {"items": list(active.values()), "default": resolved, "fresh": not needs_detection and chat_models.fresh(cached),
              "checked_at": cached.get("time"), "check_failed": bool(cached.get("failed"))}
    if manage:
        result["candidates"] = [{**m, "enabled": k in active} for k, m in entries.items()]
    return result


def effort_choices(c, conn, model):
    """Use the same active catalog for new turns and saved checkpoints."""
    from . import ai_permissions

    current = catalog(c, conn)
    name = model or current["default"]
    entry = next((m for m in current["items"] if m["id"] == name), {})
    if entry.get("efforts") or entry.get("effort_source") or "enabled_models" in conn:
        return entry.get("efforts", [])
    # Legacy unmanaged connections may not yet have a discovery result.
    return ai_permissions.EFFORTS


def same_endpoint(first, second):
    return all(first.get(k) == second.get(k) for k in ("id", "url", "protocol", "account_revision"))


def _membership(items):
    from .model_efforts import FIELDS
    fields = ("label", "manual", "effort_override", *FIELDS)
    return {
        "model": "",
        "enabled_models": [item["id"] for item in items],
        "model_metadata": {item["id"]: {k: item[k] for k in fields if k in item} for item in items},
    }


def remember_catalog(c, ident, items, timestamp):
    """Save the last successful check and keep labels for models missing on a later check."""
    set_setting(c, catalog_key(ident), {"items": items, "time": timestamp})
    configs = setting(c, "model.connections", {})
    record = configs.get(ident, {})
    if "enabled_models" in record:
        current = catalog(c, definition(c, ident))["items"]
        membership = _membership(current)
        if membership["model_metadata"] != record.get("model_metadata"):
            set_setting(c, "model.connections", {**configs, ident: {**record, **membership}})
    update_pending(c, ident)


def correct_efforts(c, conn, model, rejected, controls):
    """Scope a model's explicit rejection to the unchanged connection and model."""
    from . import model_efforts

    ident = conn["id"]
    if ident not in BUILTINS and ident not in setting(c, "model.connections", {}):
        return
    current = definition(c, ident)
    if (not same_endpoint(current, conn)
            or inactive(current, model) or current.get("model_metadata", {}).get(model, {}).get("effort_override")):
        return
    cached = setting(c, catalog_key(ident), {})
    items = cached.get("items", [])
    item = next((m for m in items if m["id"] == model), None)
    if (not item or item.get("effort_source") == "manual" or rejected not in item.get("efforts", [])
            or rejected in controls["efforts"]):
        return
    for key in model_efforts.FIELDS:
        item.pop(key, None)
    item.update(controls, effort_evidence="rejection", effort_checked_at=time.time())
    remember_catalog(c, ident, items, cached.get("time", 0))


def _retain_background_choice(c, conn, previous):
    # Preserve the effective model across the transition from legacy settings.
    from . import ai_permissions

    values = ai_permissions.defaults(c)
    if previous and values["background_connection"] == conn["id"] and not values["background_model"]:
        saved = setting(c, "ai_permissions", {})
        set_setting(c, "ai_permissions", {**saved, "background_model": previous})


def set_cli_connection(c, conn, connected, items=None, *, candidate=None):
    """Commit only after the selected CLI has completed discovery outside the transaction."""
    target = candidate or conn
    ident = target["id"]
    require(target["protocol"] in CLI_PROTOCOLS, "不支持此 CLI")
    configs = setting(c, "model.connections", {})
    current = definition(c, ident) if ident in BUILTINS or ident in configs else None
    require(current == conn, "模型连接已更改，请重试", 409)
    keep = conn and (registered(c, conn) or conn.get("disconnected"))
    existing = catalog(c, conn) if keep else {}
    record = {"label": target["label"], "protocol": target["protocol"], "url": "",
              **cli_fields(target),
              **_membership(existing["items"] if keep else [])}
    if connected:
        require(items or (target["protocol"] == "acp" and items == []),
                "此 CLI 未返回可用模型，请检查登录状态", 424)
    else:
        record["disconnected"] = True
    if keep:
        _retain_background_choice(c, conn, existing["default"])
    set_setting(c, "model.connections", {**configs, ident: record})
    if connected:
        remember_catalog(c, ident, items, time.time())
        return status(c, definition(c, ident))
    return {"id": ident, "disconnected": True}


def change_model(c, ident, payload):
    """Apply one membership edit to the latest list, even when two settings tabs are open."""
    from . import ai_permissions

    conn = definition(c, ident)
    require(not conn.get("disconnected"), "请先连接此 CLI", 409)
    name = payload.get("model_id")
    action = payload.get("model_action")
    require(action in ("add", "remove") and name and ai_permissions.valid_model(name), "模型名称无效")
    if "url" in payload:
        require(payload["url"] == conn["url"], "模型连接已更改，请重试", 409)
    options = catalog(c, conn, manage=True)
    entries = {m["id"]: m for m in options["items"]}
    if action == "add":
        levels = payload.get("efforts", [])
        require(isinstance(levels, list) and all(v and ai_permissions.valid_effort(v) for v in levels), "推理强度无效")
        candidate = next((m for m in options["candidates"] if m["id"] == name), None)
        entry = candidate or {"id": name, "manual": True}
        if payload.get("override_efforts") is True and conn["protocol"] not in CLI_PROTOCOLS:
            if levels:
                entry["effort_override"] = entry["efforts"] = list(dict.fromkeys(levels))
                entry["effort_source"] = "manual"
            else:
                entry.pop("effort_override", None)
                raw = setting(c, catalog_key(conn["id"]), {}).get("items", [])
                original = next((m for m in raw if m["id"] == name), {})
                from .model_efforts import FIELDS
                for field in FIELDS:
                    entry.pop(field, None)
                    if field in original:
                        entry[field] = original[field]
                entry.setdefault("efforts", [])
        elif not entry.get("efforts"):
            entry["efforts"] = list(dict.fromkeys(levels))
            if levels and conn["protocol"] not in CLI_PROTOCOLS:
                entry["effort_source"] = "manual"
        entries[name] = entry
    else:
        entries.pop(name, None)
    record = {k: conn[k] for k in ("label", "protocol", "url")}
    record.update(cli_fields(conn))
    if "account_revision" in conn:
        record["account_revision"] = conn["account_revision"]
    if conn.get("provider"):
        record["provider"] = conn["provider"]
    record.update(_membership(entries.values()))
    _retain_background_choice(c, conn, options["default"])
    configs = setting(c, "model.connections", {})
    set_setting(c, "model.connections", {**configs, ident: record})
    update_pending(c, ident)
    return status(c, definition(c, ident))


def inactive(conn, model):
    enabled = conn.get("enabled_models")
    return bool(conn.get("disconnected")) or (
        enabled is not None and (not enabled or bool(model and model not in enabled))
    )


def display_labels(c, ident, model, cache):
    if ident not in cache:
        if ident not in BUILTINS and ident not in setting(c, "model.connections", {}):
            return {}
        conn = definition(c, ident)
        entries = catalog(c, conn, manage=True)["candidates"]
        cache[ident] = (conn["label"], {m["id"]: m["label"] for m in entries})
    label, names = cache[ident]
    return {"connection_label": label, "model_label": names.get(model, model)}


def update_pending(c, ident):
    from . import ai_permissions

    if ai_permissions.defaults(c)["background_connection"] == ident:
        ai_permissions.sync_queued_analysis(c)


def save(c, ident, payload):
    require(
        isinstance(ident, str)
        and (ident in BUILTINS or re.fullmatch(r"conn_[a-z0-9]{8,40}", ident)),
        "连接标识无效",
    )
    if "model_action" in payload:
        return change_model(c, ident, payload)
    configs = setting(c, "model.connections", {})
    old = definition(c, ident) if ident in BUILTINS or ident in configs else {}
    require(not old.get("disconnected"), "请先连接此 CLI", 409)
    protocol = old.get("protocol") or payload.get("protocol", "openai")
    require(protocol in PROTOCOLS or old.get("protocol") in CLI_PROTOCOLS, "模型协议无效")
    label = str(payload.get("label", old.get("label", ""))).strip()
    model = str(payload.get("model", old.get("model", ""))).strip()
    from .ai_permissions import valid_model

    require(0 < len(label) <= 80 and valid_model(model), "模型名称无效")
    url = str(payload.get("url", old.get("url", ""))).strip().rstrip("/")
    if protocol in PROTOCOLS:
        from .connection_protocols import api_base
        url = api_base(url)
    else:
        url = ""
    record = {"label": label, "protocol": protocol, "url": url, "model": model}
    extra = payload.get("extra_models", old.get("extra_models", []))
    require(isinstance(extra, list) and all(v and valid_model(v) for v in extra), "模型名称无效")
    record["extra_models"] = list(dict.fromkeys(extra))
    levels = payload.get("efforts", old.get("efforts", []))
    from .ai_permissions import EFFORTS

    require(
        isinstance(levels, list) and all(v in EFFORTS for v in levels), "推理强度无效"
    )
    record["efforts"] = list(dict.fromkeys(v for v in levels if v))
    if "enabled_models" in old or payload.get("manage_models"):
        # A new endpoint starts empty. Never send a previous endpoint's work to it.
        existing = catalog(c, old) if old else {}
        keep = old.get("url") == url
        record = {"label": label, "protocol": protocol, "url": url,
                  **_membership(existing.get("items", []) if keep else [])}
    record.update(cli_fields(old))
    provider = payload.get("provider", old.get("provider"))
    if protocol in PROTOCOLS and provider:
        require(isinstance(provider, str) and re.fullmatch("[a-z0-9-]{1,40}", provider), "模型协议无效")
        record["provider"] = provider
    key = payload.get("api_key")
    if key is not None:
        # Retain selected models and explicit user choices, never the previous
        # account's discovered capabilities. Also fence outstanding network replies.
        record["account_revision"] = str(time.time_ns())
        for info in record.get("model_metadata", {}).values():
            if not info.get("effort_override") and info.get("effort_source") != "manual":
                from .model_efforts import FIELDS
                for field in FIELDS:
                    info.pop(field, None)
    elif "account_revision" in old:
        record["account_revision"] = old["account_revision"]
    config = {"id": ident, **record}
    if key is not None:
        require(
            protocol in PROTOCOLS
            and isinstance(key, str)
            and len(key.strip()) <= 4096
            and "\n" not in key.strip(),
            "API 密钥无效",
        )
        path = credential_path(config)
        if key.strip():
            atomic(path, key.strip().encode())
            path.chmod(0o600)
        else:
            path.unlink(missing_ok=True)
    set_setting(c, "model.connections", {**configs, ident: record})
    if "enabled_models" in record:
        _retain_background_choice(c, config, existing.get("default"))
    elif ident in ("codex", "api", "ollama"):
        prefs = setting(c, "preferences", {})
        set_setting(c, "preferences", {**prefs, ident + "_model": model})
    if old.get("url") != url or key is not None:
        set_setting(c, catalog_key(ident), {})
    update_pending(c, ident)
    return status(c, config)


def backend(conn):
    if conn["protocol"] in ("codex", "ollama"):
        return conn["protocol"]
    return "cli" if conn["protocol"] in CLI_PROTOCOLS else "api"


def route_key(conn):
    # A queued turn must not silently switch to a different local program.
    if conn.get("cli_path"):
        route = conn["cli_path"] + ("\0" + conn["cli_profile"] if conn.get("cli_profile") else "")
        return "cli:" + sha(route.encode())
    return conn["url"]


def check_run_route(conn, snapshot):
    route = route_key(conn)
    require(not conn.get("disconnected") and route == snapshot.get("connection_url", route),
            "模型连接已更改，请重新提交", 409)


def chat_route(route):
    """Explicit picker selection for a new chat turn, including default effort."""
    require(
        isinstance(route, dict)
        and all(isinstance(route.get(k), str) and route[k].strip() for k in ("connection", "model"))
        and isinstance(route.get("effort", ""), str),
        "请选择模型连接",
    )
    return {k: route.get(k, "") for k in ("connection", "model", "effort")}


def run_route(c, conn, model):
    resolved = model or catalog(c, conn)["default"]
    return {"connection": conn["id"], "connection_url": route_key(conn), "model": resolved}


def remove(c, ident):
    """Forget credentials and membership. A disabled ID prevents routing old queued work elsewhere."""
    conn = definition(c, ident)
    require(not c.execute("""SELECT 1 FROM runs WHERE status='running'
            AND coalesce(json_extract(snapshot,'$.connection'),backend)=?""", (ident,)).fetchone(),
            "此连接正在使用中。请等待任务完成或停止任务后再删除。", 409)
    configs = setting(c, "model.connections", {})
    # Keep a disabled protocol marker for history and pinned background jobs only.
    configs[ident] = {"disconnected": True, "protocol": conn["protocol"], "label": conn["label"],
                      "model": "", "enabled_models": []}
    set_setting(c, "model.connections", configs)
    set_setting(c, catalog_key(ident), {})
    for module in NAMES:
        if module_choice(c, module) == ident:
            set_setting(c, "model.module." + module, "")
    if conn["protocol"] not in CLI_PROTOCOLS:
        credential_path(conn).unlink(missing_ok=True)
    return {"removed": ident}
