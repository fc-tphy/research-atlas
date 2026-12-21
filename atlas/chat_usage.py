"""Provider-reported token counters and native Codex account limits."""

from .store import now, set_setting, setting


def token_counts(raw):
    """Keep only reported counters. Cached input and reasoning are subtotals."""
    if not isinstance(raw, dict):
        return {}
    inputs = raw.get("prompt_tokens_details") or raw.get("input_tokens_details") or {}
    outputs = raw.get("completion_tokens_details") or raw.get("output_tokens_details") or {}
    inputs = inputs if isinstance(inputs, dict) else {}
    outputs = outputs if isinstance(outputs, dict) else {}
    fields = {
        "inputTokens": raw.get("inputTokens", raw.get("prompt_tokens", raw.get("input_tokens"))),
        "outputTokens": raw.get("outputTokens", raw.get("completion_tokens", raw.get("output_tokens"))),
        "cachedInputTokens": raw.get("cachedInputTokens", inputs.get("cached_tokens")),
        "cacheWriteInputTokens": raw.get("cacheWriteInputTokens", inputs.get("cache_write_tokens")),
        "reasoningOutputTokens": raw.get("reasoningOutputTokens", outputs.get("reasoning_tokens")),
        "totalTokens": raw.get("totalTokens", raw.get("total_tokens")),
    }
    counts = {k: v for k, v in fields.items() if type(v) is int and v >= 0}
    if "totalTokens" not in counts and "inputTokens" in counts and "outputTokens" in counts:
        counts["totalTokens"] = counts["inputTokens"] + counts["outputTokens"]
    return counts


def counter_delta(current, previous):
    """An empty baseline means a fresh thread. None means unknown history."""
    if previous is None:
        return {}
    delta = {k: v - previous.get(k, 0) for k, v in current.items() if not previous or k in previous}
    return delta if all(v >= 0 for v in delta.values()) else {}


def save_limits(c, payload, *, incremental=False):
    if not isinstance(payload, dict) or not isinstance(payload.get("rateLimits"), dict):
        return setting(c, "chat.cli_limits", {})
    stored = setting(c, "chat.cli_limits", {}) if incremental else {}
    limits = dict(stored.get("limits", {}))
    entries = dict(payload.get("rateLimitsByLimitId") or {})
    main = payload.get("rateLimits")
    if isinstance(main, dict):
        entries.setdefault(main.get("limitId") or "codex", main)
    for ident, item in entries.items():
        if not isinstance(item, dict):
            continue
        value = dict(limits.get(ident, {}))
        for field in ("limitName", "planType"):
            if item.get(field) is not None:
                value[field] = item[field]
        for label in ("primary", "secondary"):
            win = item.get(label)
            if isinstance(win, dict) and isinstance(
                win.get("usedPercent"), (int, float)
            ):
                value[label] = {
                    **value.get(label, {}),
                    **{
                        k: win[k]
                        for k in ("usedPercent", "windowDurationMins", "resetsAt")
                        if win.get(k) is not None
                    },
                }
        credits = item.get("credits")
        if isinstance(credits, dict) and (
            credits.get("hasCredits")
            or credits.get("unlimited")
            or credits.get("balance") is not None
        ):
            value["credits"] = {
                k: credits[k]
                for k in ("balance", "unlimited")
                if credits.get(k) is not None
            }
        if value.get("primary") or value.get("secondary") or value.get("credits"):
            value["updated"] = now()
            limits[ident] = value
    result = {"limits": limits, "updated": now()}
    set_setting(c, "chat.cli_limits", result)
    return result
