"""Adapt provider streams to the same complete-message contract as JSON responses."""
import asyncio
import json
import re
import time
from contextvars import ContextVar

import httpx

from . import tool_json
from .store import AtlasError

current = ContextVar("provider_stream", default=None)
OUTPUT_LIMIT = "模型服务单次输出达到长度上限，已保留进度。请选择继续。"


def output_limit(message):
    return "maximum number of tokens per stream" in str(message).lower()


class Display:
    """Send the first text immediately and coalesce short bursts of subsequent tokens."""
    def __init__(self, emit, progress=None):
        self.emit = emit
        self.signal = progress or (lambda phase: None)
        self.leading = []
        self.prefix = ""
        self.pending = ""
        self.visible = None if emit else False
        self.progress_length = 0
        self.timer = None
        self.error = None
        self.last = 0

    def _flush(self):
        if self.timer:
            self.timer.cancel()
            self.timer = None
        text, self.pending = self.pending, ""
        if text:
            self.emit(text)
            self.last = time.monotonic()

    def _on_timer(self):
        try:
            self._flush()
        except Exception as exc:
            # Re-raise in the owning request, including on cancellation/connection close.
            self.error = exc

    def _progress_field(self, key, final):
        # Decode just the first JSON string. Tool arguments can contain private
        # document data and must never become part of the public text stream.
        raw = key[len('"atlas_progress"'):].lstrip()
        if not raw.startswith(":"):
            return
        raw = raw[1:].lstrip()
        if not raw.startswith('"'):
            return
        try:
            value, _ = json.JSONDecoder().raw_decode(raw)
        except ValueError:
            # A delta may split a Unicode escape, surrogate pair or escaped quote.
            for trim in range(min(6, len(raw))):
                try:
                    value = json.loads(raw[:len(raw)-trim] + '"')
                    break
                except ValueError:
                    pass
            else:
                return
        else:
            self.visible = False
            self.prefix = ""
            self.leading.clear()
            final = True
        value = value.encode("utf-8", errors="ignore").decode()
        if len(value) > self.progress_length:
            self.pending += value[self.progress_length:]
            self.progress_length = len(value)
        self._publish(final)

    def add(self, text, final=False):
        if self.error:
            raise self.error
        if self.visible is False:
            if self.emit and text:
                self.signal("tool_input")
            return
        if self.visible is None:
            if not self.prefix and not text.strip():
                if text:
                    self.leading.append(text)
                    self.signal("blank_stream")
                return
            self.prefix += text
            start = self.prefix.lstrip()
            # Withhold only a possible tool envelope, including a split Markdown fence.
            fence = chr(96) * 3
            if not final and (not start or (fence+"json").startswith(start.lower())):
                return
            body = (start[7:] if start[:7].lower() == fence+"json" else start.removeprefix(fence)).lstrip()
            if not body and not final:
                return
            if body.startswith("{"):
                key = body[1:].lstrip()
                if not final and any(name.startswith(key) for name in ('"atlas_tool_calls"', '"atlas_progress"')):
                    return
                if key.startswith('"atlas_progress"'):
                    self._progress_field(key, final)
                    return
                if key.startswith('"atlas_tool_calls"'):
                    self.visible = False
                    self.prefix = ""
                    self.leading.clear()
                    self.signal("tool_input")
                    return
            self.visible = True
            text, self.prefix = "".join(self.leading) + self.prefix, ""
            self.leading.clear()
        self.pending += text
        self._publish(final)

    def _publish(self, final):
        if not self.pending:
            return
        delay = self.last + .045 - time.monotonic()
        if final or delay <= 0:
            self._flush()
        elif self.timer is None:
            # An upstream pause after a burst must not hold its last word until EOF.
            self.timer = asyncio.get_running_loop().call_later(delay, self._on_timer)


async def frames(response, source=None):
    sse = "event-stream" in response.headers.get("content-type", "").lower()
    lines = []
    async for line in source or response.aiter_lines():
        if line.startswith(("event:", "data:", ":", "id:")):
            sse = True
        if sse:
            if line.startswith("data:"):
                lines.append(line[5:].lstrip())
            elif not line and lines:
                yield "\n".join(lines)
                lines.clear()
        elif line.strip():
            yield line
    if lines:
        yield "\n".join(lines)


async def receive(response, protocol, display, source=None):
    if protocol == "responses":
        from .provider_responses import stream
        return await stream(response, display, source)
    output, blocks, calls = {}, [], {}
    texts, fragments, usage = [], {}, {}
    indices = {}
    invalid_calls = False
    ended = False
    stop = ""
    async for raw in frames(response, source):
        if raw.strip() == "[DONE]":
            ended = True
            break
        try:
            data = json.loads(raw)
        except ValueError as e:
            raise AtlasError("模型返回的流式数据不完整，请从已保存的进度继续。", 502) from e
        if data.get("error"):
            display.add("", final=True)
            error = data["error"]
            if output_limit(error):
                raise AtlasError(OUTPUT_LIMIT, 502)
            raise AtlasError(str(error.get("message") if isinstance(error, dict) else error)[:500],502)
        if data.get("model"):
            output["model"] = data["model"]
        if data.get("usage"):
            usage.update(data["usage"])
        if protocol == "google":
            candidate = (data.get("candidates") or [{}])[0]
            output.update(data)
            for part in (candidate.get("content") or {}).get("parts", []):
                blocks.append(part)
                if part.get("thought"):
                    display.signal("thinking")
                elif part.get("functionCall"):
                    display.signal("tool_input")
                else:
                    display.add(part.get("text") or "")
            stop = candidate.get("finishReason") or stop
        elif protocol == "anthropic":
            kind = data.get("type")
            if kind == "message_start":
                output.update(data["message"])
                usage.update(output.get("usage", {}))
            if kind == "content_block_start":
                part = data["content_block"]
                blocks.append(part)
                if part.get("type") == "text":
                    display.add(part.get("text") or "")
            if kind == "content_block_delta":
                i, delta = data["index"], data["delta"]
                for field in ("thinking", "signature", "text"):
                    if field in delta:
                        blocks[i][field] = blocks[i].get(field, "") + delta[field]
                if "thinking" in delta or delta.get("type") == "thinking_delta":
                    display.signal("thinking")
                elif "partial_json" in delta:
                    display.signal("tool_input")
                    fragments.setdefault(i, []).append(delta["partial_json"])
                else:
                    display.add(delta.get("text") or "")
            if kind == "message_delta":
                stop = data["delta"].get("stop_reason") or stop
            if kind == "message_stop":
                ended = True
                break
        else:
            if protocol == "ollama":
                output.update(data)
                delta = data.get("message", {})
                ended = data.get("done", False)
                stop = data.get("done_reason") or stop
            else:
                choice = (data.get("choices") or [{}])[0]
                delta = choice.get("delta") or choice.get("message") or {}
                stop = choice.get("finish_reason") or stop
                if data.get("service_tier"):
                    output["service_tier"] = data["service_tier"]
            if delta.get("reasoning_content") or delta.get("thinking") or delta.get("reasoning"):
                display.signal("thinking")
            if delta.get("tool_calls"):
                display.signal("tool_input")
            text = delta.get("content") or ""
            if text:
                texts.append(text)
                display.add(text)
            entries = delta.get("tool_calls") or []
            if not isinstance(entries, list):
                invalid_calls = True
                continue
            for pos, call in enumerate(entries):
                # A gateway can deliver the call ID before the function delta.
                fn = call.get("function", {}) if isinstance(call, dict) else None
                if not isinstance(fn, dict) or (fn.get("name") is not None and not isinstance(fn["name"], str)):
                    invalid_calls = True
                    continue
                ident, idx = call.get("id"), call.get("index")
                if ident is not None and not isinstance(ident, str):
                    invalid_calls = True
                    continue
                if idx is None:
                    if ident:
                        idx = indices.get(ident, max(calls, default=-1) + 1)
                    elif protocol == "ollama":
                        idx = max(calls, default=-1) + 1
                    elif len(calls) == len(entries) == 1:
                        idx = next(iter(calls))
                    elif len(calls) > 1 and len(entries) == 1:
                        invalid_calls = True  # Ambiguous continuation of parallel calls.
                        continue
                    else:
                        idx = pos
                if type(idx) is not int or idx < 0:
                    invalid_calls = True
                    continue
                item = calls.setdefault(idx, {"id": "", "type": "function", "function": {"name": "", "arguments": ""}})
                if ident:
                    if (item["id"] and item["id"] != ident) or indices.setdefault(ident, idx) != idx:
                        invalid_calls = True
                    item["id"] = ident
                name = fn.get("name") or ""
                if name != item["function"]["name"]:
                    item["function"]["name"] += name
                arg = fn.get("arguments")
                if isinstance(arg, dict):
                    prior = item["function"]["arguments"]
                    if idx in fragments or (isinstance(prior, dict) and prior != arg):
                        invalid_calls = True
                    item["function"]["arguments"] = arg
                elif isinstance(arg, str) and arg:
                    if isinstance(item["function"]["arguments"], dict):
                        invalid_calls = True
                    fragments.setdefault(idx, []).append(arg)
                elif arg is not None and not isinstance(arg, str):
                    invalid_calls = True
            if ended:
                break
    display.add("", final=True)
    if not ended and not stop:
        raise AtlasError("模型服务提前断开，已保留收到的内容，可继续本轮。", 502)
    if stop in ("length", "max_tokens", "MAX_TOKENS"):
        raise AtlasError(OUTPUT_LIMIT, 502)
    if protocol == "google":
        output["candidates"] = [{"content": {"role":"model","parts":blocks}, "finishReason": stop}]
    elif protocol == "anthropic":
        for i, value in fragments.items():
            raw = "".join(value) or "{}"
            try:
                blocks[i]["input"] = tool_json.arguments(raw)
            except tool_json.InvalidBatch:
                # Preserve usage. The common preflight handles correction.
                blocks[i]["input"] = raw
        output.update(content=blocks, usage=usage, stop_reason=stop)
    else:
        for i, call in calls.items():
            if i in fragments:
                chunks = fragments[i]
                # Some gateways send cumulative snapshots instead of deltas.
                # Only accept the last complete snapshot if it includes all prefixes.
                cumulative = len(chunks) > 1 and chunks[-1].lstrip().startswith("{") and all(
                    b.startswith(a) for a, b in zip(chunks, chunks[1:]))
                call["function"]["arguments"] = chunks[-1] if cumulative else "".join(chunks)
        message = {"content":"".join(texts), "tool_calls":list(calls.values()), **({"invalid_calls": True} if invalid_calls else {})}
        if protocol == "ollama":
            output["message"] = message
        else:
            output.update(choices=[{"message":message, "finish_reason": stop}],usage=usage or None)
    return httpx.Response(response.status_code, json=output)


async def _read_success(res, protocol, emit, progress):
    kind = res.headers.get("content-type", "").lower()
    lines = res.aiter_lines()
    if not any(tag in kind for tag in ("event-stream", "ndjson", "jsonl")):
        # Some compatible gateways send SSE/NDJSON under application/json.
        # Inspect the first non-empty line without waiting for the whole response.
        first = ""
        async for first in lines:
            if first.strip():
                break
        head = first.lstrip()
        if not head.startswith(("data:", "event:", ":", "id:")):
            try:
                item = json.loads(head)
            except ValueError:
                item = None
            is_delta = isinstance(item, dict) and (
                (protocol == "ollama" and item.get("done") is False)
                or (protocol == "responses" and str(item.get("type", "")).startswith("response."))
                or (protocol == "openai" and "delta" in (item.get("choices") or [{}])[0])
                or (protocol == "anthropic" and item.get("type") == "message_start")
                or (protocol == "google" and item.get("candidates")
                    and not item["candidates"][0].get("finishReason")))
            if not is_delta:
                # A genuine single JSON response is still usable. Never issue it twice.
                return httpx.Response(res.status_code, text="\n".join([first] + [line async for line in lines]))

        async def prefixed(rest):
            yield first
            async for line in rest:
                yield line
        lines = prefixed(lines)

    display = Display(emit, progress)
    try:
        return await receive(res, protocol, display, lines)
    finally:
        display.add("", final=True)


async def send(client, url, data, headers, protocol, emit, progress=None):
    headers = {**(headers or {}), "Accept-Encoding": "identity"}
    body = dict(data)
    if protocol == "google":
        url = url.replace(":generateContent", ":streamGenerateContent?alt=sse")
    else:
        body["stream"] = True
    if protocol == "openai":
        body["stream_options"] = {"include_usage": True}
    async def request():
        async with client.stream("POST", url, json=body, headers=headers) as res:
            if not res.is_success:
                await res.aread()
                if output_limit(res.text):
                    raise AtlasError(OUTPUT_LIMIT, 502)
                return res
            return await _read_success(res, protocol, emit, progress)
    res = await request()
    if res.status_code in (400,422) and "stream_options" in body and re.search(r"stream_options|include_usage", res.text, re.I):
        body.pop("stream_options")
        res = await request()
    # Fall back only for an explicit rejection, never on a disconnect or token limit.
    if res.status_code in (400, 422) and "stream" in body and re.search(
        r"\bstream(?:ing)?\b.{0,48}(?:not supported|unsupported|must be false|not allowed)"
        r"|(?:unsupported|does not support|unknown parameter).{0,48}\bstream(?:ing)?\b", res.text, re.I,
    ):
        body.pop("stream_options",None)
        body["stream"] = False
        res = await request()
    return res
