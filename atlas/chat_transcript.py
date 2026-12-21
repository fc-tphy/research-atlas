"""Place public assistant messages on the same timeline as in-turn user input."""

from bisect import bisect_left
import json


def timeline(c, run, steers, answer, *, activity=(), messages=None, tail=""):
    """Interleave public messages, steering and receipt IDs, never tool payloads.

    A steer can split a single message. Otherwise use the completed messages
    already fetched with activity and let the UI append to the live stream.
    """
    # Older steers have a commit timestamp but no event cursor.
    cuts = [
        cursor if cursor is not None else c.execute(
            "SELECT coalesce(max(cursor),0) FROM events WHERE run=? AND created<=?", (run, created)
        ).fetchone()[0]
        for _, cursor, created in steers
    ]
    groups = [[] for _ in range(len(steers) + 1)]
    pending = {}
    finals = []
    last_message = ""

    if steers or messages is None:
        rows = c.execute(
            "SELECT cursor,type,data FROM events WHERE run=? AND type IN ('text','message') ORDER BY cursor", (run,)
        )
        events = ((cursor, kind, json.loads(raw)) for cursor, kind, raw in rows)
    else:
        events = ((cursor, "message", data) for cursor, data in messages)

    for cursor, kind, data in events:
        body = data.get("text") or ""
        key = data.get("item_id")
        parts = pending.setdefault(key, [])
        slot = bisect_left(cuts, cursor)
        segment = parts[-1][1] if parts and parts[-1][0] == slot else None
        if kind == "message":
            pending.pop(key)
            if not body:
                continue
            last_message = body
            if data.get("phase") == "final_answer":
                finals.append(body)
            # A completion repeats the whole native message, even when the user
            # steered halfway through its deltas. Keep already displayed prefixes.
            prefix = "".join(part["text"] for index, part in parts if index < slot)
            body = body.removeprefix(prefix)
        if segment is not None:
            segment["text"] = body if kind == "message" else segment["text"] + body
        elif body:
            segment = {"key": str(cursor), "text": body}
            groups[slot].append(segment)
            parts.append((slot, segment))

    # Runs from older adapters can have only a stored answer, or end without
    # an item/completed event. Don't repeat a final answer already in the log.
    unfinished = ["".join(part["text"] for _, part in parts) for parts in pending.values()]
    if answer and answer not in [last_message, "\n\n".join(finals), *unfinished]:
        groups[-1].append({"key": "answer", "text": answer})
    if not steers and tail.strip() and tail != last_message:
        groups[-1].append({"key": "stream", "live": True})

    for item in activity:
        if item["kind"] in ("tool", "tool_error"):
            cursor = item["cursor"]
            groups[bisect_left(cuts, cursor)].append({"key": str(cursor), "op": cursor})
    result = []
    for index, group in enumerate(groups):
        if index:
            result.append({"steer": steers[index - 1][0]})
        for part in sorted(group, key=lambda p: int(p["key"]) if p["key"].isdecimal() else float("inf")):
            if "op" in part:
                if not result or "operations" not in result[-1]:
                    result.append({"key": part["key"], "operations": []})
                result[-1]["operations"].append(part["op"])
            elif part.get("live") or part["text"].strip():
                result.append(part)
    return result
