"""Provider tool calls with per-turn authorization and idempotent receipts."""

import json
import re

from . import chat_context, live_context, research_tools, tool_json
from .store import AtlasError, db, dump, require, sha

NAMES = set(research_tools.READ) | {"list_directories", "list_catalog", "get_reader_context", "find_workspace_records",
         "read_workspace_record", "read_library_source", "list_workspace_files", "read_workspace_file","search_web","read_web_page",
         "read_review_original","search_review_references","read_review_reference","read_analysis_sections","get_source_passages","search_library"}


TEXT_TOOL_INSTRUCTION = ('To call an available Atlas tool, return only JSON of the form '
                         '{"atlas_tool_calls":[{"name":"tool_name","arguments":{}}]}. '
                         r'Double literal backslashes in JSON strings, e.g. "\\.pdf$". '
                         'Use only listed Atlas tools, never native CLI tools. After results, continue or answer.')

PROGRESS_INSTRUCTION = (' For multi-step work, include a brief public update before starting and at meaningful '
                         'milestones as the FIRST field, e.g. {"atlas_progress":"I will check the two files.",'
                         '"atlas_tool_calls":[{"name":"tool_name","arguments":{}}]}. Use the user language. '
                         'Omit atlas_progress for routine calls. Do not include reasoning or tool syntax in it.')


_FENCE = re.compile(r"^\s*```(?:json)?\s*", re.I)
_START = re.compile(r'^\s*\{\s*"atlas_(?:tool_calls|progress)"')


def tool_progress(text):
    """Only expose the designated public field of a recognized tool batch."""
    raw = _FENCE.sub("", text.strip(), count=1)
    value = tool_json.decode(raw, frame=True).get("atlas_progress")
    return value.encode("utf-8", "ignore").decode() if isinstance(value, str) else ""


def text_calls(text, turn):
    try:
        raw = (text or "").strip()
        if not isinstance(raw, str):
            return []
        raw = _FENCE.sub("", raw, count=1)
        if not raw.startswith("{"):
            return []
        value = tool_json.decode(raw, frame=True)
    except (AttributeError, TypeError, ValueError, RecursionError):
        return []
    if not isinstance(value, dict) or not isinstance(value.get("atlas_tool_calls"), list):
        return []
    calls = []
    for i, call in enumerate(value["atlas_tool_calls"]):
        # Never silently omit a malformed sibling and run the rest of a batch.
        if not isinstance(call, dict) or not isinstance(call.get("name"), str) or not call["name"].strip():
            return []
        try:
            args = tool_json.arguments(call.get("arguments", {}))
        except tool_json.InvalidBatch:
            return []
        calls.append({"id": f"text_{turn}_{i}", "type": "function", "function": {
            "name": call["name"], "arguments": dump(args)}})
    return calls


def prepare_batch(reply, step, tools, local):
    """Normalize provider variations before emitting a tool phase or doing any I/O."""
    if reply.get("invalid_calls"):
        raise tool_json.InvalidBatch("stream")
    content = reply.get("content") or ""
    calls = reply.get("tool_calls") or []
    if not isinstance(content, str):
        raise AtlasError("模型没有返回可用内容", 502)
    frame = bool(_START.match(_FENCE.sub("", content, count=1)))
    if calls and frame:
        raise tool_json.InvalidBatch("mixed")
    if not calls and tools and frame:
        calls = text_calls(content, step)
        if calls:
            content = tool_progress(content)
    if not calls:
        if frame:
            raise tool_json.InvalidBatch("envelope")
        return [], content, False
    if not isinstance(calls, list):
        raise tool_json.InvalidBatch("structure")
    allowed = {spec["function"]["name"]: spec["function"].get("parameters", {}) for spec in tools}
    seen = set()
    for index, call in enumerate(calls):
        fn = call.get("function") if isinstance(call, dict) else None
        if not isinstance(fn, dict) or not isinstance(fn.get("name"), str):
            raise tool_json.InvalidBatch("structure")
        if fn["name"] not in allowed:
            raise tool_json.InvalidBatch("name")
        if not local:
            ident = call.get("id") or f"call_{step}_{index}"
            if not isinstance(ident, str) or ident in seen:
                raise tool_json.InvalidBatch("identity")
            seen.add(ident)
            call["id"] = ident
        required = allowed[fn["name"]].get("required", ())
        raw = fn.get("arguments")
        if not required and raw in (None, ""):
            raw = {}
        args = tool_json.arguments(raw)
        if any(field not in args for field in required):
            raise tool_json.InvalidBatch("missing")
        fn["arguments"] = args if local else dump(args)
    return calls, content, frame


def correction(reason, text_only):
    # Do not echo a malformed command, private arguments or a previous tool result.
    hint = {
        "mixed": "Use one tool-call format only.",
        "name": "Use an exact tool name from the available list.",
        "identity": "Use a unique identifier for each call.",
        "missing": "Check each tool's schema and include all required arguments.",
    }.get(reason, "Supply complete JSON objects for arguments. Escape newlines, quotes and backslashes.")
    protocol = TEXT_TOOL_INSTRUCTION if text_only else "Use the native function calling interface."
    return {"role": "user", "content": (
        "Atlas validation feedback: no calls in the last batch ran. " + hint + " " + protocol +
        " Correct only the missing work from the original request. Prefer one short call at a time. "
        "Do not repeat completed operations. If already done, give the final answer."
    )}


def permitted(snapshot):
    if snapshot.get("module_chat"):
        from .assistant import available
        return set(available(snapshot))
    return NAMES


def definitions(snapshot):
    from .assistant import available, tool_specs
    allowed = permitted(snapshot).intersection(available(snapshot))
    return [{"type": "function", "function": {
        "name": spec["name"], "description": spec["description"], "parameters": spec["inputSchema"],
    }} for spec in tool_specs(snapshot) if spec["name"] in allowed]


def replies(snapshot, calls, step, local, check):
    from .assistant import call_tool, event, independent_read
    from . import chat_approval
    # Validate the whole native batch before the first possible side effect.
    inputs = [tool_json.arguments(call["function"].get("arguments")) for call in calls]
    messages = []
    interrupted = False
    for index, (call, args) in enumerate(zip(calls, inputs)):
        fn = call["function"]
        name = fn["name"]
        if isinstance(fn["arguments"], str):
            # Return valid JSON in the next provider request as well.
            fn["arguments"] = dump(args)
        ident = f"api-read-{step}-{index}"
        target = {"tool_name": name} if local else {"tool_call_id": call["id"]}
        if not interrupted and snapshot.get("module_chat") and not snapshot.get("analysis_only"):
            with db() as c:
                interrupted = bool(c.execute(
                    "SELECT 1 FROM turn_steers WHERE run=? AND state='pending' LIMIT 1",
                    (snapshot["run_id"],),
                ).fetchone())
        if interrupted:
            # Most providers require an answer for every call, even skipped ones.
            messages.append({"role": "tool", **target, "content": dump(chat_approval.skipped())})
            continue
        try:
            require(name in permitted(snapshot), "工具超出会话权限", 403)
            if index and snapshot.get("module_chat") and not snapshot.get("analysis_only"):
                with db(True) as c:
                    check(c)
                    event(c, snapshot["run_id"], "chat_phase", {"phase": "tool", "tool": name})
            key = snapshot["run_id"] + ":" + ident
            digest = sha(dump([name,args]).encode())
            if name == "workspace_job" and snapshot.get("module_chat"):
                from .chat_job_wait import wait_for_download
                wait_for_download(snapshot, args, key, check)
            # Keep mutations and their receipts atomic. Network-only reads run outside the writer lock.
            writing = name not in {"search_web", "read_web_page", "read_review_original",
                                   "search_review_references", "read_review_reference"}
            interactive = research_tools.interactive(snapshot, name, args)
            if live_context.is_live_tool(name, args):
                with db() as c:
                    check(c)
                    result = call_tool(c, snapshot, name, args)
                with db(True) as c:
                    check(c)
                    from . import exploration_ai
                    receipt = exploration_ai.read_receipt(args,result) if name=="read_atlas" else {"source":args["id"]}
                    event(c, snapshot["run_id"], "tool", {"name": name, "receipt": receipt})
            elif name == "exploration_download":
                from . import exploration_ai
                result = exploration_ai.download(snapshot,args,key,check)
                with db(True) as c:
                    event(c, snapshot["run_id"], "tool", {"name":name, "receipt":result})
            elif name == "run_workspace_command":
                from . import chat_shell
                result = chat_shell.call(snapshot, args, key, check, lambda: check())
            else:
                if interactive:
                    result = research_tools.interact(snapshot, name, args, key, check)
                elif not writing:
                    # Public HTTP reads must never hold the SQLite writer lock.
                    result = independent_read(snapshot, name, args, key, digest, check)
                with db(True) as c:
                    check(c)
                    saved = c.execute("SELECT input_hash,result FROM receipts WHERE key=?",(key,)).fetchone()
                    if saved:
                        require(saved[0] == digest,"同一操作的输入已改变",409)
                        result = json.loads(saved[1])
                    else:
                        if writing and not interactive:
                            result = call_tool(c,snapshot,name,args)
                        c.execute("INSERT INTO receipts VALUES(?,?,?)",(key,digest,dump(result)))
                        event(c, snapshot["run_id"], "tool", {"name": name, "receipt": result,
                              **({"command": (args.get("data") or {}).get("command", "")}
                                 if name == "use_local_path" else {})})
            interrupted = isinstance(result, dict) and result.get("status") == "not_executed"
            content = result if interrupted else chat_context.model_receipt(name, args, result, ident)
        except (AtlasError, ValueError, TypeError, KeyError) as exc:
            content = {"error": str(exc)[:400]}
            with db(True) as c:
                check(c)
                event(c, snapshot["run_id"], "tool_error", {"name": name, "message": content["error"]})
        messages.append({"role": "tool", **target, "content": dump(content)})
    return messages


def add_usage(total, usage):
    if not isinstance(usage, dict):
        return total
    if total is None:
        return dict(usage)
    merged = dict(total or {})
    for key, value in usage.items():
        if isinstance(value, dict):
            merged[key] = add_usage(merged.get(key), value)
        elif type(value) is int:
            merged[key] = merged.get(key, 0) + value
    return merged


def turn_bill(bills):
    if len(bills) == 1:
        return bills[0]
    unknown = next((b for b in bills if b["status"] != "metered"), None)
    if unknown:
        return {**unknown, "requests": len(bills)}
    usage = None
    for bill in bills:
        usage = add_usage(usage, bill.get("usage"))
    # Each settled request already accounts for its own returned model and rate.
    total = sum(b["amount"] for b in bills)
    return {**bills[-1], "usage": usage, "amount": total, "usd": total / 1_000_000,
            "requests": len(bills)}
