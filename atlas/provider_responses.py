"""OpenAI Responses adapter. Keep the provider's output items for tool continuations."""

import json

import httpx

from . import io_wait, model_efforts, provider_stream
from .store import AtlasError, require

INCOMPLETE = "模型返回的流式数据不完整，请从已保存的进度继续。"


def inputs(messages):
    items = []
    for message in messages:
        role, content = message["role"], message.get("content")
        if role == "tool":
            items.append({"type": "function_call_output", "call_id": message["tool_call_id"],
                          "output": content or ""})
            continue
        if role == "assistant" and message.get("provider_parts"):
            items.extend(message["provider_parts"])
            continue
        if isinstance(content, list):
            content = [{"type": "input_image", "image_url": part["image_url"]["url"]}
                       if part["type"] == "image_url" else {"type": "input_text", "text": part["text"]}
                       for part in content]
        if content:
            items.append({"role": role, "content": content})
        for call in message.get("tool_calls") or []:
            items.append({"type": "function_call", "call_id": call["id"],
                          "name": call["function"]["name"], "arguments": call["function"]["arguments"]})
    return items


def check_result(data):
    error = data.get("error") or {}
    if (data.get("incomplete_details") or {}).get("reason") == "max_output_tokens" or provider_stream.output_limit(error):
        raise AtlasError(provider_stream.OUTPUT_LIMIT, 502)
    if error or data.get("status") not in (None, "completed"):
        reason = error.get("message") if isinstance(error, dict) else str(error)
        raise AtlasError((reason or INCOMPLETE)[:500], 502)


async def stream(response, display, source):
    # Only a completed response can release function arguments for execution.
    items = {}
    try:
        async for raw in provider_stream.frames(response, source):
            if raw.strip() == "[DONE]":
                break
            try:
                event = json.loads(raw)
            except ValueError as exc:
                raise AtlasError(INCOMPLETE, 502) from exc
            require(isinstance(event, dict), INCOMPLETE, 502)
            kind = event.get("type", "")
            if kind in ("response.output_text.delta", "response.refusal.delta"):
                display.add(event.get("delta", ""))
            elif kind == "response.output_item.done":
                items[event["output_index"]] = event["item"]
            elif kind == "response.function_call_arguments.delta":
                display.signal("tool_input")
            elif kind.startswith("response.reasoning"):
                display.signal("thinking")
            elif kind == "response.completed":
                result = event.get("response") or {}
                check_result(result)
                if not result.get("output") and items:
                    result["output"] = [items[i] for i in sorted(items)]
                require(isinstance(result.get("output"), list), INCOMPLETE, 502)
                return httpx.Response(200, json=result)
            elif kind in ("response.failed", "response.incomplete", "error") or event.get("error"):
                check_result(event.get("response") or {"error": event.get("error") or event})
                break
    finally:
        display.add("", final=True)
    raise AtlasError(INCOMPLETE, 502)


def usage(raw):
    if not raw:
        return None
    return {"prompt_tokens": raw.get("input_tokens", 0), "completion_tokens": raw.get("output_tokens", 0),
            "prompt_tokens_details": raw.get("input_tokens_details") or {"cached_tokens": raw.get("cached_input_tokens", 0)},
            "completion_tokens_details": raw.get("output_tokens_details") or {}}


def translate(data):
    check_result(data)
    text, calls, keep = [], [], []
    for item in data.get("output") or []:
        kind = item.get("type")
        if kind == "function_call":
            require(item.get("status") in (None, "completed") and item.get("call_id") and item.get("name")
                    and isinstance(item.get("arguments"), str), INCOMPLETE, 502)
            calls.append({"type": "function", "id": item["call_id"],
                          "function": {"name": item["name"], "arguments": item["arguments"]}})
        elif kind == "message":
            text.extend(part.get("text") or part.get("refusal") or "" for part in item.get("content", []))
        elif kind != "reasoning" or not item.get("encrypted_content"):
            continue
        keep.append(item)
    reply = {"content": "".join(text), "tool_calls": calls}
    if calls:
        reply["provider_parts"] = keep
    return {"model": data.get("model"), "usage": usage(data.get("usage")), "service_tier": data.get("service_tier"),
            "choices": [{"message": reply, "finish_reason": "tool_calls" if calls else "stop"}]}


def complete(conn, args, effort, check, headers):
    body = {"model": args["model"], "input": inputs(args["messages"]), "store": False}
    if args.get("tools"):
        body["tools"] = [{"type": "function", **tool["function"], "strict": False} for tool in args["tools"]]
        if conn["url"].rstrip("/") == model_efforts.OPENAI_BASE:
            body["include"] = ["reasoning.encrypted_content"]
    if "max_completion_tokens" in args:
        body["max_output_tokens"] = args["max_completion_tokens"]
    if "service_tier" in args:
        body["service_tier"] = args["service_tier"]
    model_efforts.apply(body, conn, args["model"], effort)
    res = io_wait.post_json(conn["url"] + "/responses", body, check, headers)
    if not res.is_success:
        return res
    return httpx.Response(200, json=translate(res.json()))
