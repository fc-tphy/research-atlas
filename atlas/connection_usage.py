"""Monthly, library-local usage counters and optional per-connection limits."""

from . import budget, job_usage, model_connections
from .chat_usage import token_counts
from .store import AtlasError, require, set_setting, setting


def policy(c, ident, fallback=None):
    # The built-in OpenAI connection keeps its existing settings and ledger.
    if ident == "api":
        return setting(c, "preferences", {}).get("api_budget", fallback or {})
    return setting(c, "model.limit:" + ident, {})


def unit(settings):
    return settings.get("unit", "usd" if settings.get("monthly_usd") else "tokens")


def _key(ident, month):
    return f"model.tokens:{ident}:{month}"


def _add(totals, counts):
    for k in ("inputTokens", "outputTokens", "totalTokens"):
        if k in counts:
            totals[k] = totals.get(k, 0) + counts[k]
    if "totalTokens" not in counts:
        totals["incomplete"] = True


def tokens(c, ident, month):
    saved = setting(c, _key(ident, month))
    if saved is not None:
        return saved
    # Bootstrap pre-upgrade usage from the same per-turn deltas as the task
    # view. Only counters are retained, never prompts, answers or credentials.
    totals = {}
    for (run,) in c.execute(
        """SELECT id FROM runs WHERE coalesce(ended, created) >= unixepoch(?)
           AND coalesce(ended, created) < unixepoch(?, '+1 month')
           AND coalesce(json_extract(snapshot, '$.connection'), backend)=?""",
        (month + "-01", month + "-01", ident),
    ):
        receipt = job_usage.report(c, run)
        if receipt:
            _add(totals, receipt.get("counts") or {})
            if receipt.get("partial"):
                totals["incomplete"] = True
    return totals


def record(c, ident, usage):
    """Update inside the same write transaction, before adding the event."""
    month = budget.month_prefix().split(":")[1]
    totals = tokens(c, ident, month)
    _add(totals, token_counts(usage))
    set_setting(c, _key(ident, month), totals)


def preserve_before_delete(c, conversation):
    # Deleted chats must not reset the connection's monthly allowance.
    month = budget.month_prefix().split(":")[1]
    for (ident,) in c.execute(
        "SELECT DISTINCT coalesce(json_extract(snapshot, '$.connection'), backend) "
        "FROM runs WHERE conversation=?", (conversation,),
    ):
        if setting(c, _key(ident, month)) is None:
            set_setting(c, _key(ident, month), tokens(c, ident, month))


def check(c, ident, fallback=None):
    """Read the current switch before each new call, including review batches."""
    saved = policy(c, ident, fallback)
    if saved.get("enabled") is not True:
        return {}
    if unit(saved) == "usd":
        return saved
    month = budget.month_prefix().split(":")[1]
    if tokens(c, ident, month).get("totalTokens", 0) >= saved["monthly_tokens"]:
        raise AtlasError("此连接已达到本月 token 上限，请在「模型与连接」修改或关闭限制",
                         409, {"connection_limit": True})
    return {}


def saved_rates(c, ident, model):
    # Disabling enforcement leaves previously saved rates available for
    # estimates on the same model. Never use another provider's price table.
    saved = policy(c, ident)
    if saved.get("model") != model or not saved.get("input_rate"):
        return {}
    rates = {**saved, "enabled": True, "unit": "usd"}
    try:
        budget.validate(rates)
    except AtlasError:
        return {}
    return rates


def panel(c, conn):
    ident = conn["id"]
    prefix = budget.month_prefix(ident)
    month = prefix.split(":")[-2]
    money = model_connections.backend(conn) == "api"
    saved = policy(c, ident)
    return {
        "connection": ident,
        "month_utc": month,
        "tokens": tokens(c, ident, month),
        "cost": budget.summary(c, prefix=prefix) if money else None,
        "policy": {**saved, "enabled": saved.get("enabled") is True,
                   "unit": unit(saved), "model": saved.get("model") or conn.get("model", "")},
    }


def save(c, conn, values):
    ident = conn["id"]
    require(type(values.get("enabled")) is bool, "请指定是否启用用量限制")
    saved = policy(c, ident)
    if not values["enabled"]:
        # Disabling must work even if a previous model no longer exists.
        updated = {**saved, "enabled": False}
    else:
        require(values.get("unit") in ("tokens", "usd"), "用量单位无效")
        updated = {**saved, "enabled": True, "unit": values["unit"]}
        if values["unit"] == "tokens":
            updated["monthly_tokens"] = values.get("monthly_tokens")
            budget.validate(updated)
        else:
            require(model_connections.backend(conn) == "api", "此连接仅支持按 token 设置上限")
            fields = ("model", "monthly_usd", "input_rate", "output_rate", "cached_rate", "max_output_tokens")
            updated.update({k: values.get(k) for k in fields})
            budget.validate(updated)
            updated["model"] = updated["model"].strip()
    if ident == "api":
        set_setting(c, "preferences", {**setting(c, "preferences", {}), "api_budget": updated})
    else:
        set_setting(c, "model.limit:" + ident, updated)
    from . import analysis_queue
    analysis_queue.clear_limit(c, ident)
    result = panel(c, conn)
    # Persist the baseline once so subsequent checks don't scan old turns.
    set_setting(c, _key(ident, result["month_utc"]), result["tokens"])
    return result

