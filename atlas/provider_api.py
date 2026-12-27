"""Model discovery and message translation for provider HTTP protocols."""

import asyncio
import json
import re
import time
from urllib.parse import quote

import httpx

from .network_routes import model_proxy_for as proxy_for

from . import ai_permissions, io_wait, model_connections, model_efforts, tool_json
from .store import require


def headers(conn):
    key = model_connections.secret(conn)
    if conn["protocol"] == "anthropic":
        return {
            "anthropic-version": "2023-06-01",
            **({"x-api-key": key} if key else {}),
        }
    if conn["protocol"] == "google":
        return {"x-goog-api-key": key} if key else {}
    return {"Authorization": "Bearer " + key} if key else {}


def get_json(url, auth, params=None):
    async def fetch():
        async with httpx.AsyncClient(proxy=proxy_for(url), timeout=None, trust_env=False) as client:
            response = await client.get(url, headers=auth, params=params)
            require(
                response.is_success,
                f"Model discovery returned HTTP {response.status_code}",
                502,
            )
            return response.json()

    return io_wait.wait_for_io(fetch)


def effort_options(raw):
    # The same list-shaped fields also occur in CLI model/list responses.
    info = model_efforts.advertised(raw, "openai")
    return info["effort_labels"] if info else {}


def efforts(raw, conn, name):
    if conn["protocol"] in model_connections.CLI_PROTOCOLS:
        return list(effort_options(raw))
    return (model_efforts.advertised(raw, conn["protocol"], conn.get("url", "")) or model_efforts.documented(conn, name))["efforts"]


def _validation_request(protocol, name):
    # A deliberately invalid enum and an empty message list. Never send a prompt,
    # conversation, tool definitions or project data to test an endpoint.
    invalid = "__atlas_invalid_effort__"
    if protocol == "responses":
        return "/responses", {"model": name, "input": [], "reasoning": {"effort": invalid}}
    if protocol == "openai":
        return "/chat/completions", {"model": name, "messages": [], "reasoning_effort": invalid}
    if protocol == "anthropic":
        return "/messages", {"model": name, "messages": [], "max_tokens": 1,
                            "output_config": {"effort": invalid}}
    if protocol == "google":
        return "/models/" + quote(name, safe="") + ":generateContent", {
            "contents": [], "generationConfig": {"thinkingConfig": {"thinkingLevel": invalid}}}
    return None


async def _public_card(url):
    """No API credentials, cookies or redirects on the documentation connection."""
    try:
        async with httpx.AsyncClient(proxy=proxy_for(url), timeout=4, trust_env=False,
                                     follow_redirects=False) as public:
            async with public.stream("GET", url, headers={"Accept": "text/markdown"}) as response:
                if response.status_code != 200:
                    return None
                data = bytearray()
                async for chunk in response.aiter_bytes():
                    if len(data) + len(chunk) > 256 * 1024:
                        return None
                    data.extend(chunk)
                return data.decode("utf-8")
    except (httpx.HTTPError, ValueError, OSError):
        return None


async def _detail_controls(client, base, protocol, name, validate):
    try:
        if protocol == "ollama":
            reply = await client.post(base + "/api/show", json={"model": name})
        else:
            reply = await client.get(base + "/models/" + quote(name, safe=""))
        if reply.is_success:
            data = reply.json()
            if isinstance(data, dict) and isinstance(data.get("data"), dict):
                data = data["data"]
            if not isinstance(data, dict) or data.get("id", name) != name:
                return None
            info = model_efforts.advertised(data, protocol, base)
            if info is not None:
                return info
        elif reply.status_code not in (404, 405, 501):
            return None
        # Opening a list only reads metadata. Validation is reserved for an
        # explicit add, refresh or probe. A 2xx may mean a parameter was ignored.
        # OpenAI rejects a malformed parameter before it resolves the model.
        # Only use model metadata / the exact model card for that endpoint.
        if protocol in ("openai", "responses") and base.rstrip("/") == model_efforts.OPENAI_BASE:
            return None
        validation = _validation_request(protocol, name) if validate else None
        if validation:
            path, payload = validation
            res = await client.post(base + path, json=payload)
            if res.status_code in (400, 422):
                return model_efforts.probe_controls(res.json(), protocol)
    except (httpx.HTTPError, ValueError, OSError):
        return None
    return None


def detect_efforts(conn, items, names, *, validate=False):
    """Look up selected or visible models. No per-turn capability checks."""
    protocol = conn["protocol"]
    if protocol not in model_connections.PROTOCOLS:
        return items
    by_id = {entry["id"]: entry for entry in items}
    pending = []
    for name in dict.fromkeys(names):
        if not name or not ai_permissions.valid_model(name) or name in (".", ".."):
            continue
        entry = by_id.get(name, {})
        if entry:
            model_efforts.repair_cached_controls(conn, entry)
        if entry.get("effort_source") == "provider":
            continue
        if not entry.get("effort_source") and entry.get("efforts") and entry.get("effort_labels") != {}:
            continue
        pending.append(name)
    if not pending:
        return items
    base, auth = conn["url"], headers(conn)

    async def batch():
        limit = asyncio.Semaphore(4)
        cards = {}
        async with httpx.AsyncClient(proxy=proxy_for(base),
                                     timeout=5, trust_env=False, follow_redirects=False, headers=auth) as client:
            async def detect(name):
                async with limit:
                    info = await _detail_controls(client, base, protocol, name, validate)
                    if info is not None:
                        return info
                    page = model_efforts.public_model_page(conn, name)
                    if not page or name not in by_id or by_id[name].get("manual"):
                        return None
                    if page not in cards:
                        cards[page] = asyncio.create_task(_public_card(page))
                    content = await cards[page]
                    if content:
                        if protocol == "google":
                            return model_efforts.google_controls(name, content)
                        return model_efforts.page_controls(name, content, protocol)
                    return None

            return await asyncio.gather(*(detect(name) for name in pending))

    results = io_wait.wait_for_io(batch)
    for name, info in zip(pending, results):
        entry = by_id.get(name)
        prior = dict(conn.get("model_metadata", {}).get(name) or entry or {})
        if prior:
            prior["id"] = name
            model_efforts.repair_cached_controls(conn, prior)
        if not info:
            if entry is None:
                # A model missing from the list stays a previous/manual entry.
                continue
            if (prior.get("effort_source") == "provider" or
                    prior.get("effort_source") == "documented" and prior.get("efforts")):
                info = {k: prior[k] for k in model_efforts.FIELDS if k in prior}
            else:
                info = model_efforts.documented(conn, name)
        if entry is None:
            previous = bool(prior and not prior.get("manual"))
            entry = {"id": name, "label": prior.get("label", name), "manual": not previous,
                     "previous": previous}
            items.append(entry)
        for key in model_efforts.FIELDS:
            entry.pop(key, None)
        entry.update(info, effort_checked_at=time.time())
    return items


def rejection(res, protocol, effort):
    """Recognize parameter errors without echoing provider text, prompts or credentials."""
    generic = f"模型返回 HTTP {res.status_code}"
    if res.status_code not in (400, 422) or protocol not in model_efforts.PARAMETERS:
        return generic, None
    try:
        data = res.json()
    except ValueError:
        return generic, None
    if not isinstance(data, dict):
        return generic, None
    errors = data.get("detail", data.get("error", data))
    for error in errors if isinstance(errors, list) else [errors]:
        if not isinstance(error, dict):
            continue
        field = str(error.get("param") or error.get("field") or "").removeprefix("body.")
        message = str(error.get("message") or error.get("msg") or "")[:2048]
        if effort:
            controls = model_efforts.from_validation(error, protocol)
            if controls is not None and effort not in controls["efforts"]:
                return generic + " · 模型拒绝了所选思考深度。请选择默认或其他可用档位。", controls
            if field in model_efforts.PARAMETERS[protocol] or not field and any(
                    re.search(r"(?<!\w)" + re.escape(p) + r"(?!\w)", message, re.I)
                    for p in model_efforts.PARAMETERS[protocol] if p != "think"):
                return generic + " · 模型拒绝了所选思考深度。请选择默认或其他可用档位。", None
        if error.get("code") == "context_length_exceeded":
            return generic + " · 输入超出模型的上下文长度。请缩短输入或减少附件。", None
        if field == "model":
            return generic + " · 请检查当前连接是否支持所选模型。", None
        if field.split("[")[0].split(".")[0] in ("tools", "tool_choice", "functions"):
            return generic + " · 模型拒绝了工具定义。请检查连接协议。", None
    return generic, None


def discover(conn):
    protocol = conn["protocol"]
    if protocol in model_connections.CLI_PROTOCOLS:
        from .connection_protocols import cli_models
        return cli_models(conn)
    url = conn["url"] + ("/api/tags" if protocol == "ollama" else "/models")
    params = (
        {"pageSize": 100}
        if protocol == "google"
        else {"limit": 100}
        if protocol == "anthropic"
        else {}
    )
    items, seen = {}, set()
    while True:
        result = get_json(url, headers(conn), params)
        for model in result.get("data", result.get("models", [])):
            if protocol == "google" and "generateContent" not in model.get(
                "supportedGenerationMethods", []
            ):
                continue
            name = (model.get("id") or model.get("name") or "").removeprefix("models/")
            if name and ai_permissions.valid_model(name):
                items[name] = {
                    "id": name,
                    "label": model.get("displayName")
                    or model.get("display_name")
                    or model.get("label")
                    or (model.get("name") if model.get("id") else None)
                    or name,
                    **(model_efforts.advertised(model, protocol, conn["url"]) or model_efforts.documented(conn, name)),
                    "default": bool(model.get("isDefault")),
                }
        cursor = (
            result.get("nextPageToken")
            if protocol == "google"
            else result.get("last_id")
            if result.get("has_more")
            else None
        )
        if not cursor or cursor in seen:
            break
        seen.add(cursor)
        params["pageToken" if protocol == "google" else "after_id"] = cursor
    return list(items.values())


def _image(part):
    header, _, content = part["image_url"]["url"].partition(",")
    require(
        header.startswith("data:image/") and header.endswith(";base64") and content,
        "选区图片无效",
    )
    return header[5:-7], content


def _content(messages, google):
    converted = []
    names = {}
    for msg in messages:
        if msg["role"] == "system":
            continue
        role = (
            ("model" if google else "assistant")
            if msg["role"] == "assistant"
            else "user"
        )
        parts = []
        if msg["role"] == "tool":
            name = names[msg["tool_call_id"]]
            parts.append(
                {
                    "functionResponse": {
                        "name": name,
                        "response": {"result": msg["content"]},
                    }
                }
                if google
                else {
                    "type": "tool_result",
                    "tool_use_id": msg["tool_call_id"],
                    "content": msg["content"],
                }
            )
        elif msg.get("provider_parts"):
            parts = msg["provider_parts"]
            for call in msg.get("tool_calls", []):
                names[call["id"]] = call["function"]["name"]
        else:
            for part in (
                msg["content"]
                if isinstance(msg.get("content"), list)
                else [{"type": "text", "text": msg.get("content") or ""}]
            ):
                if part["type"] == "image_url":
                    mime, data = _image(part)
                    parts.append(
                        {"inlineData": {"mimeType": mime, "data": data}}
                        if google
                        else {
                            "type": "image",
                            "source": {
                                "type": "base64",
                                "media_type": mime,
                                "data": data,
                            },
                        }
                    )
                elif part.get("text"):
                    parts.append(
                        {"text": part["text"]}
                        if google
                        else {"type": "text", "text": part["text"]}
                    )
        key = "parts" if google else "content"
        if converted and converted[-1]["role"] == role:
            converted[-1][key].extend(parts)
        else:
            converted.append({"role": role, key: parts})
    return converted


def anthropic_usage(usage):
    if (
        not isinstance(usage, dict)
        or "input_tokens" not in usage
        or "output_tokens" not in usage
    ):
        return None
    read, write = (
        usage.get("cache_read_input_tokens", 0),
        usage.get("cache_creation_input_tokens", 0),
    )
    return {
        "prompt_tokens": usage["input_tokens"] + read + write,
        "completion_tokens": usage["output_tokens"],
        "prompt_tokens_details": {"cached_tokens": read, "cache_write_tokens": write},
    }


def complete(conn, args, effort, check):
    protocol, url = conn["protocol"], conn["url"]
    if protocol in model_connections.CLI_PROTOCOLS:
        from . import provider_cli

        return provider_cli.complete(conn, args, effort, check)
    if protocol == "responses":
        from . import provider_responses
        return provider_responses.complete(conn, args, effort, check, headers(conn))
    if protocol in ("openai", "ollama"):
        body = dict(args)
        model_efforts.apply(body, conn, args["model"], effort)
        return io_wait.post_json(
            url + ("/api/chat" if protocol == "ollama" else "/chat/completions"),
            body,
            check,
            headers(conn),
        )
    google = protocol == "google"
    conversation = _content(args["messages"], google)
    system = "\n".join(m["content"] for m in args["messages"] if m["role"] == "system")
    tools = [t["function"] for t in args.get("tools", [])]
    model = args["model"]
    if google:
        body = {
            "contents": conversation,
            "systemInstruction": {"parts": [{"text": system}]},
        }
        model_efforts.apply(body, conn, model, effort)
        if "max_completion_tokens" in args:
            body.setdefault("generationConfig", {})["maxOutputTokens"] = args["max_completion_tokens"]
        if tools:
            body["tools"] = [
                {
                    "functionDeclarations": [
                        {
                            "name": t["name"],
                            "description": t["description"],
                            "parametersJsonSchema": t["parameters"],
                        }
                        for t in tools
                    ]
                }
            ]
        target = url + "/models/" + quote(model, safe="") + ":generateContent"
    else:
        body = {
            "model": model,
            "system": system,
            "messages": conversation,
            "max_tokens": args.get("max_completion_tokens", 8192),
        }
        model_efforts.apply(body, conn, model, effort)
        if tools:
            body["tools"] = [
                {
                    "name": t["name"],
                    "description": t["description"],
                    "input_schema": t["parameters"],
                }
                for t in tools
            ]
        target = url + "/messages"
    response = io_wait.post_json(target, body, check, headers(conn))
    if not response.is_success:
        return response
    raw = response.json()
    malformed = False
    if google:
        candidates = raw.get("candidates", [])
        malformed = bool(candidates) and candidates[0].get("finishReason") in (
            "MALFORMED_FUNCTION_CALL", "UNEXPECTED_TOOL_CALL"
        )
        require(
            malformed or (candidates and candidates[0].get("content")), "模型没有返回可用内容", 502
        )
        parts = (candidates[0].get("content") or {}).get("parts") or []
        u = raw.get("usageMetadata", {})
        usage = None
        if "promptTokenCount" in u and "totalTokenCount" in u:
            usage = {
                "prompt_tokens": u["promptTokenCount"],
                "completion_tokens": u["totalTokenCount"] - u["promptTokenCount"],
                "total_tokens": u["totalTokenCount"],
                "prompt_tokens_details": {
                    "cached_tokens": u.get("cachedContentTokenCount", 0)
                },
                "completion_tokens_details": {
                    "reasoning_tokens": u.get("thoughtsTokenCount", 0)
                },
            }
    else:
        parts = raw.get("content", [])
        usage = anthropic_usage(raw.get("usage"))
    calls = []
    for i, part in enumerate(parts):
        fn = (
            part.get("functionCall")
            if google
            else part
            if part.get("type") == "tool_use"
            else None
        )
        if fn is not None or (google and "functionCall" in part):
            if not isinstance(fn, dict):
                fn = {}
            key = "args" if google else "input"
            value = fn.get(key, {})
            if isinstance(value, str):
                try:
                    value = fn[key] = tool_json.arguments(value)
                except tool_json.InvalidBatch:
                    # The common preflight will request a corrected batch after
                    # recording the usage of this response.
                    value = None
            calls.append(
                {
                    "id": fn.get("id") or f"call_{len(conversation)}_{i}",
                    "type": "function",
                    "function": {
                        "name": fn.get("name"),
                        "arguments": json.dumps(value),
                    },
                }
            )
    text = "".join(
        p.get("text", "")
        for p in parts
        if not p.get("thought") and p.get("type", "text") == "text"
    )
    message = {"content": text, "tool_calls": calls, "provider_parts": parts}
    if malformed or (not google and raw.get("stop_reason") == "tool_use" and not calls):
        message["invalid_calls"] = True
    return httpx.Response(
        200,
        json={
            "model": raw.get("modelVersion") or raw.get("model") or model,
            "choices": [{"message": message}],
            "usage": usage,
        },
    )
