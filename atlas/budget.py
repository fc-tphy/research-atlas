"""Per-request cost estimates and optional monthly reservations, in microdollars."""

import datetime
import decimal
from .pricing import WRITE_PRICING, estimate, model_family
from .store import AtlasError, require, setting, set_setting

D = decimal.Decimal


def validate(policy):
    require(isinstance(policy, dict), "API 预算格式无效")
    require(type(policy.get("enabled", False)) is bool, "API 预算开关无效")
    if not policy.get("enabled"):
        return
    require(policy.get("unit", "usd") in ("usd", "tokens"), "用量单位无效")
    if policy.get("unit") == "tokens":
        count = policy.get("monthly_tokens")
        require(type(count) is int and 0 < count <= 2**53 - 1, "请输入有效的每月 token 上限")
        return
    require(
        isinstance(policy.get("model"), str) and policy["model"].strip(),
        "请指定费率适用的 API 模型",
    )
    for key in ("monthly_usd", "input_rate", "output_rate"):
        try:
            value = D(str(policy.get(key)))
        except decimal.InvalidOperation:
            value = D("NaN")
        require(
            value.is_finite() and 0 < value <= 1_000_000,
            "请输入有效的美元金额或每百万 token 费率",
        )
    limit = policy.get("max_output_tokens")
    if policy.get("cached_rate") not in (None, ""):
        try:
            cached_rate = D(str(policy["cached_rate"]))
            require(
                cached_rate.is_finite()
                and 0 <= cached_rate <= D(str(policy["input_rate"])),
                "缓存输入费率应在零与输入费率之间",
            )
        except decimal.InvalidOperation:
            require(False, "缓存输入费率无效")
    require(
        type(limit) is int and 1 <= limit <= 100000, "需要 1–100000 的输出 token 上限"
    )


def price(policy, inputs, outputs):
    usage = {"prompt_tokens": inputs, "completion_tokens": outputs}
    if model_family(policy["model"]) in WRITE_PRICING:
        usage["prompt_tokens_details"] = {"cache_write_tokens": inputs}
    value = D(str(estimate(policy["model"], usage, policy=policy)["amount"]))
    return int(value.to_integral_value(rounding=decimal.ROUND_CEILING))


def month_prefix(connection="api"):
    return (
        ("api_cost:" if connection == "api" else f"model_cost:{connection}:")
        + datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m")
        + ":"
    )


def summary(c, *, prefix=None):
    prefix = prefix or month_prefix()
    paid, reserved, metered, unpriced = c.execute(
        """WITH bills AS (
            SELECT json_extract(value,'$.status') AS status, json_extract(value,'$.amount') AS amount,
                   json_extract(value,'$.unpriced') AS unknown FROM settings WHERE key GLOB ?
        ) SELECT total(amount) FILTER (WHERE status='metered'),
                 total(amount) FILTER (WHERE status='reserved'),
                 count(*) FILTER (WHERE status='metered'),
                 count(*) FILTER (WHERE status IN ('price_unavailable','usage_unavailable') OR unknown=1)
          FROM bills""",
        (prefix + "*",),
    ).fetchone()
    return {
        "month_utc": prefix.split(":")[-2],
        "estimated_usd": paid / 1_000_000,
        "reserved_usd": reserved / 1_000_000,
        "metered_requests": metered,
        "unpriced_requests": unpriced,
    }


def reserve(c, run, model, messages, policy, *, image_size=None, connection="api"):
    validate(policy)
    if not policy.get("enabled") or policy.get("unit") == "tokens":
        return month_prefix(connection) + run
    require(model == policy["model"], "当前模型与预算费率不匹配，请在「模型与连接」修改或关闭限制")
    # A conservative bound for byte-level tokens plus message framing. Output is capped in the request.
    inputs = 128 + sum(len(m["content"].encode()) + 32 for m in messages)
    for width, height in (image_size if isinstance(image_size, list) else [image_size] if image_size else []):
        # Bound both published vision tokenizers using the original crop dimensions.
        # https://developers.openai.com/api/docs/guides/images-vision#calculating-costs
        tiles = ((width + 511) // 512) * ((height + 511) // 512)
        patches = ((width + 31) // 32) * ((height + 31) // 32)
        family = model_family(model)
        if family in {"gpt-4.1", "gpt-4o", "gpt-5", "gpt-5.1", "o3", "o3-pro"}:
            inputs += 85 + 170 * tiles
        elif family in {"gpt-4.1-mini", "gpt-4.1-nano", "gpt-5-mini", "gpt-5-nano",
                        "gpt-5.2", "gpt-5.4", "gpt-5.4-mini", "gpt-5.4-nano",
                        "gpt-5.5", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-6-astra"}:
            inputs += 3 * patches + 1
        else:
            inputs += max(2833 + 5667 * tiles, 3 * patches + 1)
    amount = price(policy, inputs, policy["max_output_tokens"])
    prefix = month_prefix(connection)
    key = prefix + run
    require(setting(c, key) is None, "此运行已有 API 费用预留", 409)
    used = c.execute(
        "SELECT COALESCE(SUM(json_extract(value,'$.amount')),0) FROM settings WHERE key GLOB ?",
        (prefix + "*",),
    ).fetchone()[0]
    if D(str(used)) + amount > D(str(policy["monthly_usd"])) * 1_000_000:
        raise AtlasError("此连接的月预算不足，请在「模型与连接」修改或关闭限制", 409,
                         {"connection_limit": True})
    set_setting(c, key, {"status": "reserved", "amount": amount, "model": model})
    return key


def settle(c, key, usage, policy, *, model=None, tier="default", standard=True):
    original = setting(c, key, {})
    bill = estimate(
        model if model is not None else original.get("model"), usage, tier, policy, standard=standard
    )
    if bill["status"] == "metered" or original.get("status") != "reserved":
        set_setting(c, key, bill)
    else:
        set_setting(c, key, {**original, "unpriced": True})
    return bill
