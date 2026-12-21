"""Native model capabilities shared by the composer and the running CLI."""

import time

from .store import AtlasError, db, set_setting, setting


def remember_defaults(c, module, config):
    key = "chat.model_defaults." + module
    defaults = {k: config[k] for k in ("model", "model_reasoning_effort") if config.get(k)}
    if defaults != setting(c, key, {}):
        set_setting(c, key, defaults)


def cached():
    from . import model_connections

    with db() as c:
        raw = setting(c, "chat.models", {})
        options = model_connections.catalog(c, model_connections.definition(c, "codex"))
        return {**raw, "items": options["items"]}


def fresh(catalog):
    return bool(catalog.get("items")) and time.time() - catalog.get("time", 0) < 86400


def discover(rpc, check=lambda: None):
    from .provider_api import effort_options

    items = []
    cursor = None
    while True:
        page = rpc.request("model/list", {"limit": 100, **({"cursor": cursor} if cursor else {})}, check)
        for model in page["data"]:
            if not model.get("hidden"):
                levels = effort_options(model)
                items.append({
                    "id": model.get("model") or model["id"],
                    "label": model.get("displayName") or model.get("display_name") or model.get("model") or model["id"],
                    "default": bool(model.get("isDefault")),
                    "efforts": list(levels), "effort_labels": levels,
                    "effort": model.get("defaultReasoningEffort"),
                })
        cursor = page.get("nextCursor")
        if not cursor:
            break
    return items


def refresh(rpc, check=lambda: None):
    items = discover(rpc, check)
    with db(True) as c:
        from . import model_connections
        model_connections.remember_catalog(c, "codex", items, time.time())
    return items


def turn_options(rpc, draft, preferred_model, config, negotiated, check):
    # The app-server remembers overrides. Omitting effort (even explicit null)
    # would carry the previous turn's selection into a turn set to CLI default.
    model = draft.get("model") or preferred_model or config.get("model")
    effort = draft.get("effort") or config.get("model_reasoning_effort")
    inherited_on_new_model = not draft.get("effort") and model != (config.get("model") or negotiated.get("model"))
    if not model or not effort or inherited_on_new_model:
        catalog = cached()
        items = catalog.get("items", [])
        if not fresh(catalog):
            try:
                refresh(rpc, check)
                items = cached()["items"]
            except (AtlasError, KeyError):
                pass
        model = model or next((m["id"] for m in items if m.get("default")), None) or negotiated.get("model")
        entry = next((m for m in items if m["id"] == model), {})
        if entry and not draft.get("effort") and effort not in entry.get("efforts", []):
            effort = entry.get("effort")
        else:
            effort = effort or entry.get("effort")
        if not entry and model == negotiated.get("model"):
            effort = effort or negotiated.get("reasoningEffort")
    return {k: v for k, v in (("model", model), ("effort", effort)) if v}
