"""Read-only UI state for every chat provider. Never include credentials or kernel connection data."""
from pathlib import Path

from .store import require


def _option(value):
    if not isinstance(value, dict):
        return {}
    row = {k: value[k][:4096] for k in (
        "label", "kind", "source", "version", "language", "environment", "kernel_version",
        "kernel_implementation", "executable", "specification", "reason",
    ) if isinstance(value.get(k), str)}
    for key in ("selected", "available", "active", "owned"):
        if type(value.get(key)) is bool:
            row[key] = value[key]
    if row.get("kind") != "live" and isinstance(value.get("merged_sources"), list):
        row["merged_sources"] = [source for source in value["merged_sources"][:20]
                                 if source in ("user profile", "kernel.json", "environment ipykernel")]
    if row.get("kind") == "live":
        for field in ("executable", "specification", "environment"):
            row.pop(field, None)
    return row


def capture_runtime(raw, screen):
    from .research_environments import LANGUAGES

    if not isinstance(raw, dict) or raw.get("project") != screen["workspace"]["id"]:
        return
    family = raw.get("family")
    if not isinstance(family, str) or family not in LANGUAGES:
        return
    path = raw.get("path")
    if path != "" and (not path or path != screen.get("file", {}).get("path")):
        return
    data = {"family": family, "scope": "file" if path else "global",
            "menu_open": raw.get("menu_open") is True, "unapplied": raw.get("unapplied") is True,
            "options_id": "current-screen:runtime-options"}
    for key in ("environment", "embedded", "setting"):
        if isinstance(raw.get(key), str) and raw[key]:
            data[key] = raw[key][:4096]
    for key in ("effective", "selected", "session"):
        row = _option(raw.get(key))
        if row:
            data[key] = row
    if isinstance(raw.get("menu"), list):
        data["menu"] = [row for it in raw["menu"][:200] if (row := _option(it))]
    screen["runtime"] = data


def brief(screen):
    if not screen or not screen.get("runtime"):
        return screen
    runtime = dict(screen["runtime"])
    rows = runtime.pop("menu", [])
    runtime["option_count"] = len(rows)
    # Supply the common two-kernel case directly. Larger menus stay available by ID.
    if len(rows) <= 3:
        runtime["menu"] = rows
    return {**screen, "runtime": runtime}


def runtime_options(c, snapshot, screen):
    from . import research_access as access, research_environments as envs
    require(snapshot["workspace_type"] == "research" and screen and
            screen.get("workspace", {}).get("id") == snapshot.get("workspace_id"), "请先打开一个课题", 409)
    b = access.snapshot_binding(c, snapshot)
    require(screen.get("project_folder", {}).get("key") == access.folder_key(b), "课题文件夹已切换，请重新打开", 409)
    runtime = screen.get("runtime", {})
    path = "" if runtime.get("scope") == "global" else screen.get("file", {}).get("path")
    require(isinstance(path, str), "请先选择文件", 409)
    if path:
        access.check(b, path)
    family = runtime.get("family") or envs.FAMILY.get(Path(path).suffix.lower())
    require(family in envs.LANGUAGES, "不支持的运行语言")
    # Catalog reads descriptors, with no execution of user programs or kernel launches.
    data = envs.catalog(c, snapshot["workspace_id"], access.folder_key(b), path)
    selected = envs.resolve(data, family, runtime.get("embedded", ""))
    options = []
    for row in data["choices"][family]:
        spec = row["kind"] == "kernel"
        live = row["kind"] == "live"
        source = ("external session" if live else "kernel.json" if spec else
                  "user profile" if row.get("custom") else "environment ipykernel"
                  if row["id"].startswith("venv-kernel:") else "detected")
        options.append(_option({**row, "source": source,
            "selected": bool(selected and row["id"] == selected.get("choice_id", selected["id"])),
            "executable": row.get("binary") or (None if spec else row.get("target")),
            "specification": row.get("target") if spec else None,
            "environment": row.get("venv"), "reason": row.get("unavailable_reason")}))
    return {"path": path, "family": family, "displayed": runtime, "saved_options": options,
            "environment_paths": list(dict.fromkeys(r["venv"] for r in data["choices"]["python"] if r.get("venv")))}


def controls(c, snapshot):
    from . import ai_permissions, model_connections
    module = snapshot["workspace_type"]
    choices = model_connections.listing(c, module)
    selected = choices["selected"]
    models = model_connections.catalog(c, model_connections.definition(c, selected))["items"] if selected else []
    return {"connections": [{"id": r["id"], "label": r["label"]} for r in choices["items"] if r["available"]],
            "selected_connection": selected,
            "chat_access": ai_permissions.display(c)["chat_mode"],
            "local_access_id": "current-screen:locations",
            "models": [{k: m[k] for k in ("id", "label", "efforts", "effort_labels") if k in m} for m in models],
            "this_turn": {key: snapshot.get(key) for key in ("connection", "model", "effort", "mode")}}
