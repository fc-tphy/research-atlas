"""Library-owned AI settings shared by imports and new workspace turns."""

import re

from .store import require, set_setting, setting

EFFORTS = ("", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent")

DEFAULTS = {
    "chat_mode": "agent",
    "share_editor": True,
    "share_terminal": True,
    "share_variables": True,
    "ai_scope": "full",
    "analysis_policy": "full",
    "fetch_original": True,
    "lookup": True,
    "background_connection": "codex",
    "background_model": "",
    "background_effort": "",
    "analysis_concurrency": 3,
    "automatic_analysis": True,
}
CHOICES = {
    "chat_mode": ("discuss", "agent"),
    "ai_scope": ("local", "selection", "full"),
    "analysis_policy": ("local", "abstract", "full"),
}


def defaults(c):
    return {**DEFAULTS, **setting(c, "ai_permissions", {})}


def valid_model(value):
    return isinstance(value, str) and (value == "" or bool(re.fullmatch(r"[\w./:@+-]{1,160}", value)))


def valid_effort(value):
    return isinstance(value, str) and (not value or bool(re.fullmatch(r"[\w][\w./:+ -]{0,79}", value)))


def waiting_for_model(c):
    from . import model_connections

    values = defaults(c)
    conn = model_connections.definition(c, values["background_connection"])
    return (not model_connections.registered(c, conn)
            or model_connections.inactive(conn, values["background_model"]))


def background_options(c):
    values = defaults(c)
    return {"model": values["background_model"], "effort": values["background_effort"]}


def _supported_depth(c, conn, values):
    from . import model_connections

    effort = values.get("background_effort", "")
    if not effort:
        return ""
    options = model_connections.catalog(c, conn)
    selected = values.get("background_model") or options["default"]
    entry = next((m for m in options["items"] if m["id"] == selected), None)
    if entry and (entry["efforts"] or entry.get("effort_source") or "enabled_models" in conn) and effort not in entry["efforts"]:
        return ""
    if not entry and effort not in EFFORTS:
        return ""
    return effort


def sync_queued_analysis(c, job_id=None):
    """Bind pending analyses to the current route while holding the queue's write transaction."""
    from . import model_connections

    values = defaults(c)
    conn = model_connections.definition(c, values["background_connection"])
    if model_connections.inactive(conn, values["background_model"]):
        return 0
    depth = _supported_depth(c, conn, values)
    if depth != values["background_effort"]:
        set_setting(c, "ai_permissions", {**setting(c, "ai_permissions", {}), "background_effort": depth})
    params = {
        **model_connections.run_route(c, conn, values["background_model"]),
        "backend": model_connections.backend(conn), "effort": depth,
        "job": job_id,
    }
    return c.execute("""
        UPDATE runs SET backend=:backend,
            snapshot=json_set(snapshot,'$.connection',:connection,'$.connection_url',:connection_url,
                              '$.model',:model,'$.effort',:effort)
        WHERE status='queued' AND id IN (
            SELECT json_extract(payload,'$.run') FROM jobs
            WHERE kind='agent' AND scope='@analysis' AND status='queued' AND (:job IS NULL OR id=:job)
        ) AND json_extract(snapshot,'$.analysis_only')=1
        AND (backend IS NOT :backend OR json_extract(snapshot,'$.connection') IS NOT :connection
             OR json_extract(snapshot,'$.connection_url') IS NOT :connection_url
             OR json_extract(snapshot,'$.model') IS NOT :model OR json_extract(snapshot,'$.effort') IS NOT :effort)
    """, params).rowcount


def display(c):
    values = defaults(c)
    if "chat_mode" not in setting(c, "ai_permissions", {}) and c.execute(
        """SELECT 1 FROM chat_state WHERE json_extract(draft,'$.mode')='discuss' LIMIT 1"""
    ).fetchone():
        values["chat_mode"] = "legacy"
    return values


def save(c, changes):
    require(bool(changes) and changes.keys() <= DEFAULTS.keys(), "设置字段无效")
    # A full form can include the original route even when no model has been connected.
    # An unchanged route must neither block unrelated controls nor requeue any jobs.
    route = {"background_connection", "background_model", "background_effort"}
    current = defaults(c)
    if changes.keys() - route and all(changes[k] == current[k] for k in route.intersection(changes)):
        changes = {k: v for k, v in changes.items() if k not in route}
    for key, value in changes.items():
        if key in CHOICES:
            require(value in CHOICES[key], "AI 权限设置无效")
        elif key == "background_connection":
            from . import model_connections
            conn = model_connections.definition(c, value)
            require(model_connections.describe(conn)["ready"] and
                    (model_connections.catalog(c, conn)["items"] or changes.get("background_model")), "请先配置模型连接", 424)
        elif key == "background_effort":
            require(valid_effort(value), "推理强度无效")
        elif key == "background_model":
            require(valid_model(value), "模型名称无效")
        elif key == "analysis_concurrency":
            require(type(value) is int and 1 <= value <= 2**53 - 1, "并行篇数须为正整数")
        else:
            require(type(value) is bool, "AI 权限设置无效")
    values = {**setting(c, "ai_permissions", {}), **changes}
    if "background_connection" in changes and changes["background_connection"] != defaults(c)["background_connection"]:
        values["background_model"] = changes.get("background_model", "")
        values["background_effort"] = changes.get("background_effort", "")
    if changes.keys() & {"background_connection", "background_model", "background_effort"}:
        from . import model_connections
        conn = model_connections.definition(c, values.get("background_connection", "codex"))
        require(not model_connections.inactive(conn, values.get("background_model")), "请重新选择已接入的模型", 409)
        if "enabled_models" in conn and not values.get("background_model"):
            values["background_model"] = model_connections.catalog(c, conn)["default"]
        if values.get("background_effort") and not _supported_depth(c, conn, values):
            require("background_effort" not in changes, "所选模型不支持此思考深度")
            values["background_effort"] = ""
    set_setting(c, "ai_permissions", values)
    if changes.get("share_editor") is False:
        from . import live_context
        live_context.purge(kind="editor")
        live_context.purge(kind="work")
        live_context.purge(kind="exploration")
    if changes.keys() & {"automatic_analysis", "analysis_concurrency", "background_connection", "background_model", "background_effort"}:
        c.wake_worker = True
    if changes.keys() & {"background_connection", "background_model", "background_effort"}:
        sync_queued_analysis(c)
    return display(c)


def turn_mode(c, requested, draft):
    require(requested in (None, "discuss", "agent"), "助手模式无效")
    saved = setting(c, "ai_permissions", {}).get("chat_mode")
    if requested == "discuss" or saved == "discuss":
        return "discuss"
    if requested or saved:
        return requested or saved
    return "discuss" if draft.get("mode") == "discuss" else "agent"
