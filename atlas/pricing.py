"""Standard, synchronous OpenAI text pricing in USD per million tokens."""

import re
from decimal import Decimal

SOURCE = "https://developers.openai.com/api/docs/pricing"
AS_OF = "2026-12-03"
# Input, output, cached input. Zero cache traffic does not require a cached rate.
STANDARD = {
    "gpt-6.2-astra": (8, 40, 0.4),
    "gpt-6.2-sol": (2, 10, 0.1),
    "gpt-6-astra": (10, 50, 1),
    "gpt-6.1-sol": (2, 10, 0.1),
    "gpt-6.1-terra": (1, 5, 0.05),
    "gpt-6-luna": (0.1, 0.5, 0.01),
    "gpt-6-sol": (2, 10, 0.2),
    "gpt-5.6-sol": (5, 30, 0.5),
    "gpt-5.6-terra": (2, 12, 0.2),
    "gpt-5.6-luna": (0.2, 1.2, 0.02),
    "gpt-5.5": (5, 30, 0.5),
    "gpt-5.5-pro": (30, 180, None),
    "gpt-5.4": (2.5, 15, 0.25),
    "gpt-5.4-pro": (30, 180, None),
    "gpt-5.4-mini": (0.75, 4.5, 0.075),
    "gpt-5.4-nano": (0.2, 1.25, 0.02),
    "gpt-5.2": (1.75, 14, 0.175),
    "gpt-5.2-pro": (21, 168, None),
    "gpt-5.1": (1.25, 10, 0.125),
    "gpt-5": (1.25, 10, 0.125),
    "gpt-5-mini": (0.25, 2, 0.025),
    "gpt-5-nano": (0.05, 0.4, 0.005),
    "gpt-5-pro": (15, 120, None),
    "gpt-4.1": (2, 8, 0.5),
    "gpt-4.1-mini": (0.4, 1.6, 0.1),
    "gpt-4.1-nano": (0.1, 0.4, 0.025),
    "gpt-4o": (2.5, 10, 1.25),
    "gpt-4o-mini": (0.15, 0.6, 0.075),
    "o3-pro": (20, 80, None),
    "o3": (2, 8, 0.5),
}
LONG_CONTEXT = {
    k for k in STANDARD if k.startswith(("gpt-6", "gpt-5.6", "gpt-5.5"))
} | {"gpt-5.4", "gpt-5.4-pro"}
WRITE_PRICING = {k for k in STANDARD if k.startswith(("gpt-6", "gpt-5.6"))}


def model_family(model):
    return re.sub(r"-\d{4}-\d{2}-\d{2}$", "", model)


def estimate(model, usage, tier="default", policy=None, *, standard=True):
    result = {
        "model": model,
        "service_tier": tier,
        "usage": usage,
        "status": "usage_unavailable",
    }
    if not isinstance(usage, dict):
        return result
    inputs = usage.get("prompt_tokens", usage.get("input_tokens"))
    outputs = usage.get("completion_tokens", usage.get("output_tokens"))
    details = (
        usage.get("prompt_tokens_details") or usage.get("input_tokens_details") or {}
    )
    if not isinstance(details, dict):
        return result
    writes = details.get("cache_write_tokens_details") or {}
    if not isinstance(writes, dict):
        return result
    # Atlas sends ordinary Chat Completions, whose implicit cache lifetime is 30m.
    short = (
        writes.get("ttl_30m_tokens", 0)
        if writes
        else details.get("cache_write_tokens", 0)
    )
    long = writes.get("ttl_12h_tokens", 0)
    if any(type(n) is not int or n < 0 for n in (short, long)):
        return result
    cached = details.get("cached_tokens", 0)
    write_count = details.get("cache_write_tokens", short + long)
    if any(
        type(n) is not int or n < 0
        for n in (inputs, outputs, cached, short, long, write_count)
    ):
        return result
    if cached + write_count > inputs or short + long != write_count:
        return result
    ordinary = inputs - cached - write_count
    result.update(
        status="price_unavailable",
        input_tokens=inputs,
        output_tokens=outputs,
        cached_tokens=cached,
    )
    if tier not in ("default", "standard") or not isinstance(model, str) or not model:
        return result
    family = model_family(model)
    policy = policy or {}
    if policy.get("enabled") and policy.get("model") in (family, model):
        rates = (
            policy["input_rate"],
            policy["output_rate"],
            policy["cached_rate"]
            if policy.get("cached_rate") not in (None, "")
            else (
                Decimal(str(policy["input_rate"]))
                * Decimal(str(STANDARD[family][2]))
                / Decimal(str(STANDARD[family][0]))
                if family in STANDARD and STANDARD[family][2] is not None
                else policy["input_rate"]
            ),
        )
        source = "custom"
    elif standard and family in STANDARD and model != "gpt-4o-2024-05-13":
        rates = STANDARD[family]
        source = SOURCE
    else:
        return result
    if (cached and rates[2] is None) or (write_count and family not in WRITE_PRICING):
        return result
    incoming, outgoing, cache = [Decimal(str(rate or 0)) for rate in rates]
    if family in LONG_CONTEXT and inputs > 272000:
        incoming *= 2
        outgoing *= Decimal("1.5")
        cache *= 2
    micro = incoming * ordinary + outgoing * outputs + cache * cached
    micro += incoming * (Decimal("1.25") * short + Decimal("2.5") * long)
    return {
        **result,
        "status": "metered",
        "amount": float(micro),
        "usd": float(micro / 1000000),
        "input_rate": float(incoming),
        "output_rate": float(outgoing),
        "cached_rate": float(cache),
        "rate_source": source,
        "rate_date": AS_OF if source == SOURCE else None,
    }
