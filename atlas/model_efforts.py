"""Read per-model reasoning controls and keep the provider's wire types intact."""

import re

from .ai_permissions import valid_effort

# Never let a remote schema choose arbitrary request keys.
PARAMETERS = {
    "responses": ("reasoning.effort",),
    "openai": ("reasoning_effort", "reasoning.effort", "thinking.type", "enable_thinking",
               "thinking_budget", "thinkingLevel", "thinking_level", "think"),
    "anthropic": ("output_config.effort",),
    "google": ("generationConfig.thinkingConfig.thinkingLevel",
               "generationConfig.thinkingConfig.thinkingBudget"),
    "ollama": ("think",),
}
FIELDS = ("efforts", "effort_labels", "effort", "effort_values", "effort_parameter", "effort_source", "effort_evidence")
LEVEL_KEYS = (
    "supportedReasoningEfforts", "supported_reasoning_efforts", "supportedEffortLevels",
    "supported_effort_levels", "supported_reasoning_levels", "supportedReasoningLevels",
    "reasoning_efforts", "reasoningEfforts", "effort_levels", "reasoning_levels",
    "supportedThinkingLevels", "supported_thinking_levels", "thinkingLevels", "thinking_levels",
    "supportedEfforts", "supported_efforts", "reasoningEffortLevels", "reasoning_effort_levels",
)
UNKNOWN = {"efforts": [], "effort_labels": {}, "effort_source": "unknown"}


def _id(value):
    if isinstance(value, bool):
        return str(value).lower()
    if type(value) is int:
        value = str(value)
    return value if isinstance(value, str) and valid_effort(value) else ""


def _options(spec):
    """None means unspecified. An explicit empty set disables older cached controls."""
    if isinstance(spec, list):
        return spec
    if spec is False:
        return []
    if not isinstance(spec, dict):
        return None
    if spec.get("supported") is False or (spec.get("enabled") is False and len(spec) == 1):
        return []
    for key in ("enum", "values", "allowed_values", "allowedValues", "supported_values",
                "supportedValues", "levels", "supported_levels", "supportedLevels", "supported",
                "efforts", "options", "choices", "oneOf", "enum_values", "enumValues", *LEVEL_KEYS):
        if isinstance(spec.get(key), list):
            return spec[key]
    if isinstance(spec.get("schema"), dict):
        return _options(spec["schema"])
    if isinstance(spec.get("anyOf"), list):
        enums = [v["enum"] for v in spec["anyOf"] if isinstance(v, dict) and isinstance(v.get("enum"), list)]
        if enums:
            return [v for group in enums for v in group]
    if spec.get("type") == "boolean":
        return [True, False]
    supported = [k for k, v in spec.items() if isinstance(v, dict) and "supported" in v]
    if supported:
        return [k for k in supported if spec[k]["supported"] is True]
    return None


def _build(protocol, spec, parameter=None, default=None):
    choices = _options(spec)
    if choices is None:
        return None
    if isinstance(spec, dict):
        default = spec.get("default", default)
    if not parameter and isinstance(spec, dict) and spec.get("parameter") in PARAMETERS[protocol]:
        parameter = spec["parameter"]
    parameter = parameter or PARAMETERS[protocol][0]
    labels, wire = {}, {}
    for option in choices:
        item = option if isinstance(option, dict) else {"value": option}
        if item.get("supported") is False:
            continue
        value = next((item[k] for k in ("reasoningEffort", "reasoning_effort", "effort",
                      "value", "id", "const", "level", "name") if k in item), None)
        key = _id(value)
        if not key or (isinstance(value, bool) and parameter not in ("think", "enable_thinking")):
            continue
        title = (item.get("displayName") or item.get("display_name") or item.get("label")
                 or item.get("title") or item.get("name"))
        labels[key] = title if isinstance(title, str) and title else key
        if default is None and (item.get("isDefault") or item.get("default") is True):
            default = value
        if type(value) in (bool, int):
            wire[key] = value
    if choices and not labels:
        return None
    if protocol == "ollama" and wire == {"false": False} and len(labels) == 1:
        labels, wire = {}, {}
    default = _id(default)
    return {"efforts": list(labels), "effort_labels": labels, "effort_values": wire,
            "effort_parameter": parameter, "effort_source": "provider",
            "effort": default if default in labels else None}


def _field(container, path):
    if isinstance(container, dict) and path in container:
        return container[path]
    for part in path.split("."):
        if not isinstance(container, dict):
            return None
        props = container.get("properties", container)
        container = props.get(part) if isinstance(props, dict) else None
    return container


def advertised(raw, protocol, endpoint=""):
    info = _advertised(raw, protocol, endpoint)
    if info is not None:
        info["effort_evidence"] = "model"
    return info


def _advertised(raw, protocol, endpoint):
    if not isinstance(raw, dict):
        return None
    default = (raw.get("defaultReasoningEffort") or raw.get("default_reasoning_effort")
               or raw.get("default_reasoning_level") or raw.get("defaultThinkingLevel"))
    # Exact parameter schemas take precedence over protocol conventions.
    for key in ("parameters", "supported_parameters", "supportedParameters", "request_schema", "input_schema", "schema"):
        schema = raw.get(key)
        if isinstance(schema, list):
            schema = {v["name"]: v for v in schema if isinstance(v, dict) and isinstance(v.get("name"), str)}
        if isinstance(schema, dict):
            for param in PARAMETERS[protocol]:
                result = _build(protocol, _field(schema, param), param, default)
                if result is not None:
                    return result
    for node in (raw, raw.get("capabilities"), raw.get("metadata"), raw.get("features")):
        if not isinstance(node, dict):
            continue
        if node.get("supports_reasoning") is False or node.get("supports_thinking") is False:
            return _build(protocol, False)
        reasoning = node.get("reasoning")
        if protocol in ("openai", "responses") and isinstance(reasoning, dict):
            # OpenRouter and gateways exposing its per-model reasoning schema.
            # https://openrouter.ai/docs/guides/best-practices/reasoning-tokens
            native = endpoint.rstrip("/") == "https://openrouter.ai/api/v1"
            levels = reasoning.get("supported_efforts", reasoning.get("supportedEfforts"))
            if native and "supported_efforts" in reasoning and levels is None:
                levels = ["max", "xhigh", "high", "medium", "low", "minimal", "none"]
            if isinstance(levels, list):
                if reasoning.get("mandatory") is True:
                    levels = [e for e in levels if e != "none"]
                return _build(protocol, levels, "reasoning.effort", reasoning.get("default_effort", default))
            if native and "supported_efforts" not in reasoning and "effort" not in reasoning:
                return _build(protocol, False)
        for param in PARAMETERS[protocol]:
            result = _build(protocol, _field(node, param), param, default)
            if result is not None:
                return result
        for key in (*LEVEL_KEYS, "reasoning_effort", "reasoningEffort", "effort",
                    "reasoning.effort", "reasoning", "thinkingConfig.thinkingLevel",
                    "thinkingLevel", "thinking.level", "thinking", "think", "output_config.effort",
                    "generationConfig.thinkingConfig.thinkingLevel", "reasoning.effort_levels",
                    "reasoning.supported_efforts", "reasoning.supportedEfforts", "thinking.supportedLevels"):
            spec = _field(node, key)
            if spec is None:
                continue
            result = _build(protocol, spec, default=default)
            if result is not None:
                return result
    return None


# Offline snapshot of documented controls for the official endpoint. A connection's
# own list, detail response or model-specific validation always wins. Only exact
# IDs (including published snapshots) belong here, never a model-name prefix.
# https://developers.openai.com/api/docs/models
# https://developers.openai.com/api/docs/guides/reasoning
OPENAI_BASE = "https://api.openai.com/v1"
OPENAI_DOCS = "https://developers.openai.com/api/docs/models/"
_REQUEST_ENUM = frozenset(("none", "minimal", "low", "medium", "high", "xhigh", "max"))
GOOGLE_DOCS = "https://aistudio.google.com/docs/thinking"
GOOGLE_BASE = "https://generativelanguage.googleapis.com/v1beta"
_OFFLINE = {
    model: (levels.split(), default)
    for names, levels, default in (
        ("gpt-5 gpt-5-2025-08-07", "minimal low medium high", None),
        ("gpt-5.1 gpt-5.1-2025-11-13", "none low medium high", "none"),
        ("gpt-5.2 gpt-5.2-2025-12-11 gpt-5.4 gpt-5.4-2026-03-05 "
         "gpt-5.4-nano gpt-5.4-nano-2026-03-17 gpt-5.4-mini gpt-5.4-mini-2026-03-17",
         "none low medium high xhigh", "none"),
        ("gpt-5.5 gpt-5.5-2026-04-23", "none low medium high xhigh", None),
        ("gpt-5.6 gpt-5.6-sol gpt-5.6-terra gpt-5.6-luna gpt-6-sol gpt-6-luna gpt-6.1-terra",
         "none low medium high xhigh max", "medium"),
        ("gpt-6-astra gpt-6.1-sol gpt-6.2-sol", "low medium high xhigh max", "medium"),
        # The Chat Completions contract is narrower than Responses.
        ("gpt-6.3-astra", "low medium high xhigh", "medium"),
    ) for model in names.split()
}


def public_model_page(conn, name):
    """Fixed first-party origins only. Never send proxy model names to other sites."""
    if conn["protocol"] == "google" and conn.get("url", "").rstrip("/") == GOOGLE_BASE:
        # Gemini 2.x generateContent takes token budgets, not thinkingLevel.
        if name.startswith("gemini-") and not name.startswith(("gemini-1", "gemini-2")):
            return GOOGLE_DOCS
        return None
    if conn["protocol"] not in ("openai", "responses") or conn.get("url", "").rstrip("/") != OPENAI_BASE:
        return None
    if not re.fullmatch(r"(?:gpt-\d|o\d)[a-z0-9.-]*", name):
        return None
    return OPENAI_DOCS + re.sub(r"-\d{4}-\d{2}-\d{2}$", "", name) + ".md"


def google_controls(name, markdown):
    """Read a single exact model row from the Google thinking-levels table."""
    for block in markdown.split("\n##"):
        if "Levels Supported" not in block:
            continue
        for line in block.splitlines():
            cells = [s.strip().strip("`") for s in line.strip().strip("|").split("|")]
            if len(cells) != 3 or cells[0] != name:
                continue
            default = re.fullmatch(r"On \(([\w-]+)\)", cells[1], re.I)
            values = [part.strip().strip("`") for part in cells[2].split(",")]
            if not all(re.fullmatch(r"[\w-]{1,32}", value) for value in values):
                return None
            result = _build("google", values, default=default[1] if default else None)
            return {**result, "effort_source": "documented"}
    return None


def page_controls(name, markdown, protocol="openai"):
    """Extract explicit enums from the matching first-party model card, not arbitrary prose."""
    slug = re.sub(r"-\d{4}-\d{2}-\d{2}$", "", name)
    if not re.search(r"^Model ID:\s*`?" + re.escape(slug) + r"`?\s*$",
                     markdown, re.M):
        return None
    if name != slug and f"`{name}`" not in markdown:
        return None
    endpoint = "Responses" if protocol == "responses" else "Chat Completions"
    if not re.search(r"(?im)^\|[^\n|]*" + endpoint + r"\s*\|[^\n|]*\|\s*Supported\s*\|", markdown):
        return None
    intro = markdown.split("\n## ", 1)[0]
    intro = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", intro).replace("`", "")
    intro = " ".join(intro.split())
    match = re.search(r"\breasoning[. _]effort(?: supports?:?|, choose)\s+([^.]{3,240})\.", intro, re.I)
    if not match:
        return None
    choices, default = [], None
    for part in re.split(r",\s*(?:(?:and|or)\s+)?|\s+(?:and|or)\s+", match[1]):
        item = re.fullmatch(r"([a-z0-9_-]{1,32})( \(default\))?", part.strip())
        if not item or item[1] in choices:
            return None
        choices.append(item[1])
        if item[2]:
            default = item[1]
    if len(choices) < 2:
        return None
    # The generic card may describe Responses-only options.
    if protocol == "openai" and name == "gpt-6.3-astra":
        choices = [level for level in choices if level != "max"]
        default = default or "medium"
    return {**_build(protocol, choices, default=default), "effort_source": "documented"}


def documented(conn, name):
    """Only exact documented API contracts. Never assume a proxy implements the same values."""
    endpoint = conn.get("url", "").rstrip("/")
    protocol = conn["protocol"]
    if protocol in ("openai", "responses") and endpoint == OPENAI_BASE and name in _OFFLINE:
        choices, default = _OFFLINE[name]
        if protocol == "responses" and name == "gpt-6.3-astra":
            choices = [*choices, "max"]
        result = _build(protocol, choices, default=default)
    elif (name in ("deepseek-flash", "deepseek-v4-pro") and (
            protocol == "openai" and endpoint in ("https://api.deepseek.com", "https://api.deepseek.com/v1") or
            protocol == "anthropic" and endpoint in ("https://api.deepseek.com/anthropic", "https://api.deepseek.com/anthropic/v1"))):
        # https://api-docs.deepseek.com/guides/thinking_mode
        result = _build(protocol, ["low", "high", "max"], default="high")
    elif protocol == "google" and endpoint == GOOGLE_BASE:
        # https://ai.google.dev/gemini-api/docs/thinking
        levels = {
            "gemini-3-flash-preview": "minimal low medium high", "gemini-3-pro-preview": "low high",
            "gemini-3.1-pro-preview": "low medium high", "gemini-3.1-flash-lite": "minimal low medium high",
            "gemini-3.5-flash-lite": "minimal low medium high", "gemini-3.6-flash": "minimal low medium high",
            "gemini-3.8-flash": "low medium high", "gemini-4-carbon": "low medium high",
            "gemini-4-neon": "low medium high xhigh", "gemini-4-hydrogen": "low medium high xhigh",
            "gemini-helium": "minimal low medium high xhigh",
        }.get(name)
        if not levels:
            return dict(UNKNOWN)
        result = _build(protocol, levels.split())
    else:
        return dict(UNKNOWN)
    return {**result, "effort_source": "documented"}


def repair_cached_controls(conn, entry):
    """Discard the protocol-wide enum saved by older invalid-value probes.

    The Responses endpoint validates its request shape before looking up a model.
    This applies to old snapshots only, never a manual override or a custom URL.
    """
    if (conn["protocol"] not in ("openai", "responses")
            or conn.get("url", "").rstrip("/") != OPENAI_BASE
            or entry.get("effort_source") != "provider" or entry.get("effort_override")
            or entry.get("effort_evidence")
            or entry.get("effort") or entry.get("effort_values")
            or frozenset(entry.get("efforts") or ()) != _REQUEST_ENUM
            or any(k != v for k, v in (entry.get("effort_labels") or {}).items())):
        return False
    for key in (*FIELDS, "effort_checked_at"):
        entry.pop(key, None)
    entry.update(documented(conn, entry["id"]))
    return True


def probe_controls(payload, protocol):
    """A generic OpenAI-compatible request enum is not evidence for a model."""
    result = from_validation(payload, protocol)
    if (result and protocol in ("openai", "responses")
            and frozenset(result["efforts"]) == _REQUEST_ENUM):
        return None
    return result


def from_validation(payload, protocol):
    """Read enumerations scoped to the rejected parameter, ignoring unrelated errors."""
    if not isinstance(payload, dict):
        return None
    errors = payload.get("detail", payload.get("error", payload))
    for error in errors if isinstance(errors, list) else [errors]:
        if not isinstance(error, dict):
            continue
        loc = error.get("loc", [])
        field = str(error.get("param") or error.get("field") or
                    (".".join(map(str, loc)) if isinstance(loc, list) else ""))
        text = str(error.get("message") or error.get("msg") or "")[:2048]
        field = field.removeprefix("body.")
        param = next((p for p in PARAMETERS[protocol] if p == field or not field
                      and re.search(r"(?<!\w)" + re.escape(p) + r"(?!\w)", text)), None)
        if not param:
            continue
        if error.get("code") in ("unsupported_parameter", "unknown_parameter", "parameter_not_supported"):
            return _build(protocol, False)
        result = _build(protocol, error, param)
        if result is not None:
            return result
        # OpenAI-style unsupported_value and Pydantic literal_error responses.
        match = re.search(r"(?:supported values(?: are)?|allowed values(?: are)?|valid (?:values|options)(?: are)?|one of|input should be|must be)"
                          r"\s*[:=]?\s*(.+)", text, re.I)
        if match:
            listed = match.group(1).strip().rstrip(".").strip("[]")
            values = re.findall(r"[\"'\x60]([\w./:+ -]{1,80})[\"'\x60]", listed)
            if not values and re.fullmatch(r"[\w./:+-]+(?:,\s*[\w./:+-]+)+", listed):
                values = [v.strip() for v in listed.split(",")]
            if values:
                return _build(protocol, values, param)
    return None


def apply(body, conn, name, effort):
    if not effort:
        return
    protocol = conn["protocol"]
    meta = conn.get("model_metadata", {}).get(name, {})
    param = meta.get("effort_parameter")
    if param not in PARAMETERS[protocol]:
        param = PARAMETERS[protocol][0]
    value = meta.get("effort_values", {}).get(effort, effort)
    if (protocol == "google" and param.endswith("thinkingLevel") and
            (meta.get("effort_source") != "provider" or
             conn.get("url", "").rstrip("/") == GOOGLE_BASE)):
        value = effort.upper()
    parts = param.split(".")
    for part in parts[:-1]:
        body = body.setdefault(part, {})
    body[parts[-1]] = value

