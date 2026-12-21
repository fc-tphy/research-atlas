"""Bounded, read-only inspection of a user-connected Jupyter session."""

import ast
import json
import queue
import re
import time

from .live_context import redact
from .store import AtlasError, require


# Run in an isolated namespace using Jupyter's user_expressions field. Nothing
# from the model is evaluated. In particular, never call repr on user objects.
_VARIABLES = r"""
import itertools, json, re, types, sys
sensitive = re.compile(r'password|passwd|secret|token|authorization|cookie|credential|private.?key|api.?key|bearer|^pass$|^auth$', re.I)
numpy = sys.modules.get("numpy")
def describe(value, label=None):
    t = type(value)
    item = {"type": type.__getattribute__(t, "__name__")}
    if t is str:
        item.update(value=value[:320], length=len(value))
    elif t is float or t is complex or t is bool or value is None:
        item["value"] = repr(value)
    elif t is int and value.bit_length() < 2048:
        item["value"] = str(value)
    elif t is tuple or t is list or t is dict or t is set or t is bytes:
        item["length"] = len(value)
        if t is list or t is tuple:
            item["sample"] = [v[:80] if type(v) is str else repr(v) if type(v) is float or type(v) is bool or
                              (type(v) is int and v.bit_length() < 256) else "…" for v in value[:6]]
        if t is dict:
            item["keys"] = [k[:80] for k in itertools.islice(value, 8) if type(k) is str and not sensitive.search(k)]
    elif numpy is not None and t is numpy.ndarray:
        item.update(shape=list(value.shape), dtype=str(value.dtype))
        if value.dtype.kind in "biufc":
            item["sample"] = str(value.flat[:6].tolist())[:250]
    if label and (t is str or t is tuple or t is list or t is dict or
            (numpy is not None and t is numpy.ndarray and value.dtype.kind in "biufc")):
        item["details"] = "current-screen:variable:" + label
    return item
names = [k for k in list(ns) if type(k) is str and not k.startswith("_") and k.isidentifier()
         and k not in ("In", "Out", "get_ipython", "exit", "quit", "open")
         and not sensitive.search(k) and type(ns[k]) not in (types.ModuleType, types.FunctionType, type)]
rows = []
for name in ([] if key else names[start:start+20]):
    try:
        rows.append({"name": name, **describe(ns[name], name)})
    except Exception:
        rows.append({"name": name, "type": "unavailable"})
report = json.dumps({"items": rows, "total": len(names)}, ensure_ascii=False)
if key:
    record = {}
    if key in names:
        value = ns[key]
        t = type(value)
        if t is str:
            record.update(text=value[start:start+6000], total=len(value), step=6000)
        elif t is tuple or t is list:
            record.update(values=[describe(v) for v in value[start:start+20]], total=len(value), step=20)
        elif t is dict:
            pairs = itertools.islice(value.items(), start, start+20)
            record.update(values=[{"key": k[:120], **describe(v)} for k,v in pairs
                if type(k) is str and not sensitive.search(k)], total=len(value), step=20)
        elif numpy is not None and t is numpy.ndarray and value.dtype.kind in "biufc":
            record.update(values=[str(v) for v in value.flat[start:start+100]], total=value.size, step=100)
    report = json.dumps(record, ensure_ascii=False)
"""


_SENSITIVE = re.compile(r"password|passwd|secret|token|authorization|cookie|credential|private.?key|api.?key|bearer|^pass$|^auth$", re.I)
_LANGUAGE = {
    "python3": "python", "sagemath": "sage", "sage math": "sage", "cadabra2": "cadabra",
    "mathematica": "wolfram", "wolfram language": "wolfram", "wolframlanguage": "wolfram",
    "wl": "wolfram", "ir": "r", "ijulia": "julia",
}


def _name(key):
    return (isinstance(key, str) and len(key) <= 256 and not key.startswith("_")
            and re.fullmatch(r"[^\W\d][\w.$!]*|[.$][\w.$!]+", key) and not _SENSITIVE.search(key))


def _clean(value):
    if isinstance(value, str):
        return redact(value)
    if isinstance(value, list):
        return [_clean(item) for item in value]
    if isinstance(value, dict):
        return {k: _clean(v) for k, v in value.items()}
    return value


def _python(request, offset, key):
    require(not key or key.isidentifier(), "变量名无效")
    query = ("(lambda d: (exec(" + repr(_VARIABLES) + ", d), d['report'])[1])"
             "({'ns':globals(), 'key':" + repr(key) + ", 'start':" + str(offset) + "})")
    response = request("", user_expressions={"atlas": query})
    shown = response["user_expressions"]["atlas"]["data"]["text/plain"]
    require(len(shown) <= 100000, "内核变量摘要过大", 409)
    return _python_page(json.loads(ast.literal_eval(shown)), offset, key)


def _python_page(result, offset, key):
    if key:
        require(result, "变量不可用", 404)
        end = offset + result.pop("step")
        if end < result["total"]:
            result["next"] = f"current-screen:variable:{key}:{end}"
        return {"name": key, "offset": offset, **result}
    if offset + len(result["items"]) < result["total"]:
        result["next"] = "current-screen:variables:" + str(offset + len(result["items"]))
    return result


def _page(rows, offset, key):
    items = []
    for row in rows:
        if not isinstance(row, dict) or not _name(row.get("name")):
            continue
        name = row["name"]
        item = {k: row[k] for k in ("name", "type", "length", "shape", "columns", "sample", "keys") if k in row}
        text = str(row.get("value", ""))
        if key:
            if key == name:
                result = {**item, "value": text[offset:offset+6000], "offset": offset, "total": len(text)}
                if offset + 6000 < len(text):
                    result["next"] = f"current-screen:variable:{key}:{offset + 6000}"
                return result
            continue
        if text:
            item["value"] = text[:480]
        if len(text) > 480 or row.get("type") == "symbol":
            item["details"] = f"current-screen:variable:{name}"
        items.append(item)
    require(not key, "变量不可用", 404)
    result = {"items": items[offset:offset+20], "total": len(items)}
    if offset + 20 < len(items):
        result["next"] = f"current-screen:variables:{offset + 20}"
    return result


def read(client, scratch, offset, key=""):
    """Discover the actual kernel language, independently of the file extension.

    Only Atlas-owned, recognised engines get fixed silent expressions. A borrowed
    kernel or unknown engine receives Jupyter inspection requests only.
    """
    from . import kernel_queries
    require(type(offset) is int and 0 <= offset <= 999999999, "位置超出范围")
    require(isinstance(key, str) and (not key or _name(key)), "变量名无效")
    deadline = time.monotonic() + 5.5

    def reply(ident, *, control=False):
        receive = client.get_control_msg if control else client.get_shell_msg
        until = min(time.monotonic() + 1.4, deadline) if control else deadline
        while time.monotonic() < until:
            msg = receive(timeout=max(0.01, until - time.monotonic()))
            if msg.get("parent_header", {}).get("msg_id") == ident:
                return msg["content"]
        raise queue.Empty

    def request(code, **kw):
        ident = client.execute(code, silent=True, store_history=False, allow_stdin=False,
                               stop_on_error=False, **kw)
        return reply(ident)

    try:
        info = reply(client.kernel_info())
        language = str((info.get("language_info") or {}).get("name") or info.get("implementation") or "unknown")
        family = _LANGUAGE.get(language.lower(), language.lower())
        rows = None
        if scratch is not None and family in ("python", "sage"):
            try:
                return {"language": language, "source": "kernel", **_clean(_python(request, offset, key))}
            except (KeyError, ValueError, TypeError, SyntaxError):
                pass
        if info.get("debugger") or "debugger" in (info.get("supported_features") or []):
            msg = client.session.msg("debug_request", {"seq": 1, "type": "request",
                                                       "command": "inspectVariables", "arguments": {}})
            client.control_channel.send(msg)
            try:
                data = reply(msg["header"]["msg_id"], control=True)
                if data.get("success"):
                    rows = data.get("body", {}).get("variables")
            except queue.Empty:
                pass
        if rows is None and scratch is not None:
            try:
                if family == "julia":
                    rows = kernel_queries.julia(request)
                elif family == "cadabra":
                    require(not key or key.isidentifier(), "变量名无效")
                    data = kernel_queries.local(request, scratch, family, _VARIABLES, offset=offset, variable=key)
                    if isinstance(data, dict):
                        return {"language": language, "source": "kernel", **_clean(_python_page(data, offset, key))}
                elif family in ("wolfram", "r", "maxima"):
                    rows = kernel_queries.local(request, scratch, family, _VARIABLES)
            except (KeyError, ValueError, TypeError, SyntaxError):
                pass
        if isinstance(rows, list) and not (key and family == "maxima"):
            return {"language": language, "source": "kernel", **_clean(_page(rows, offset, key))}
        # Completions can include builtins. Never present them as verified values.
        if key:
            data = reply(client.inspect(key))
            text = data.get("data", {}).get("text/plain") if data.get("found") else None
            require(text, "内核未提供该变量的详情", 404)
            return {"language": language, "source": "symbol_inspection",
                    **_clean(_page([{"name": key, "value": text}], offset, key))}
        names = reply(client.complete("")).get("matches") or []
        candidates = [{"name": name, "type": "symbol"} for name in names if _name(name)]
        require(candidates, "此内核未提供变量列表", 409)
        return {"language": language, "source": "completion_candidates", "values_verified": False,
                **_page(candidates, offset, key)}
    except (queue.Empty, KeyError, TypeError, ValueError, OSError, SyntaxError, RuntimeError) as exc:
        raise AtlasError("内核暂时无法返回变量，请稍后重试", 409) from exc
