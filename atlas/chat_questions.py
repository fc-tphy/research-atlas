"""Interactive chat replies. A choice is a user message, never an approval."""

import json
import re
import time

from .store import db, dump, require, setting, sha, uid


def questions(values):
    """Normalize native async messages and tool questions without losing order."""
    if not isinstance(values, list) or not 1 <= len(values) <= 20:
        return []
    result = []
    for src in values:
        if not isinstance(src, dict) or src.get("isSecret"):
            return []
        title = src.get("title") or src.get("question")
        options = src.get("options") or []
        if not isinstance(title, str) or not title.strip() or not isinstance(options, list):
            return []
        choices = []
        for opt in options:
            if isinstance(opt, str):
                opt = {"label": opt}
            if not isinstance(opt, dict) or not isinstance(opt.get("label"), str) or not opt["label"].strip():
                return []
            choice = {"label": opt["label"].strip()}
            if isinstance(opt.get("description"), str) and opt["description"].strip():
                choice["description"] = opt["description"].strip()
            choices.append(choice)
        result.append({"title": title.strip(), "options": choices})
    return result


def as_text(items):
    return "\n\n".join("\n".join([q["title"], *("- " + o["label"] for o in q["options"])]) for q in items)


def message(item):
    items = questions(item.get("questions"))
    if not items and item.get("delivery") == "async" and not item.get("questions"):
        parsed = plain_question(item.get("text") or "")
        if parsed:
            items = parsed[0]
    return {
        "item_id": item.get("id"), "phase": item.get("phase"),
        "text": item.get("text") or as_text(items),
        **({"questions": items} if items else {}),
    }


# Text-only providers and older Atlas messages. Only enhance a short, flat,
# trailing choice list directly following a question. Keep links and code intact.
_OPTION = re.compile(r"^(?:[-*+•]|(?:\d{1,2}|[A-Ha-h])[.)、：:）])\s+(.+)$")


def plain_question(text):
    lines = text.rstrip().splitlines()
    labels = []
    while lines:
        if not lines[-1].strip():
            lines.pop()
            continue
        m = _OPTION.fullmatch(lines[-1].rstrip())
        if not m:
            break
        label = m[1].strip()
        if not label or len(label) > 400 or len(labels) >= 10 or re.search(r"`|\[|<|https?://", label):
            return None
        labels.append(re.sub(r"\*\*([^*]+)\*\*", r"\1", label))
        lines.pop()
    if len(labels) < 2 or len(set(labels)) != len(labels) or not lines:
        return None
    title = lines[-1].strip()
    if (len(title) > 650 or title.startswith((">", "-", "#", "|")) or
            not re.search(r"[?？]|(?:请选择|请选|选择一项|\b(?:choose|pick|select)\b).*[:：]$", title, re.I) or
            re.search(r"`|\[|<|https?://", title) or re.search(r"(?m)^\s*(?:```|~~~)", text)):
        return None
    return questions([{"title": title, "options": labels[::-1]}]), "\n".join(lines[:-1]).rstrip()


def pending(c, row):
    """Only the newest turn can accept a reply. Do not promote streaming deltas."""
    live = row["status"] in ("running", "waiting")
    if not live and row["status"] != "succeeded":
        return
    run = row["id"]
    if live:
        req = c.execute("""
            SELECT data FROM events q WHERE run=? AND type='input_request'
            AND NOT EXISTS (SELECT 1 FROM events r WHERE r.run=q.run AND r.cursor>q.cursor
                AND r.type IN ('input_reply','input_closed')
                AND json_extract(r.data,'$.id')=json_extract(q.data,'$.id'))
            ORDER BY cursor LIMIT 1""", (run,)).fetchone()
        if req:
            return {**json.loads(req[0]), "native": True}

    recent = c.execute("""
        SELECT cursor,data FROM events WHERE run=? AND type='message'
        AND cursor>coalesce((SELECT max(json_extract(payload,'$.after_cursor')) FROM turn_steers
                            WHERE run=?),0)
        ORDER BY CASE WHEN ? AND json_type(data,'$.questions')='array' THEN 0 ELSE 1 END,
                 cursor DESC LIMIT 1""", (run, run, live)).fetchone()
    data = json.loads(recent[1]) if recent else {}
    text = data.get("text") or ""
    items = data.get("questions")
    prefix = ""
    if items:
        # Only remove the repeated question block. Preserve preceding links or caveats.
        prefix = text.rstrip().removesuffix(as_text(items)).rstrip()
        if len(items) == 1:
            prefix = prefix.removesuffix(items[0]["title"]).rstrip()
    else:
        if not live:
            if not recent and c.execute("SELECT 1 FROM turn_steers WHERE run=?", (run,)).fetchone():
                return
            if data.get("phase") == "commentary" and row["answer"] != text:
                return
            text = row["answer"] or ""
        if not text or (live and data.get("phase") != "final_answer"):
            return
        parsed = plain_question(text)
        if not parsed:
            return
        items, prefix = parsed
    key = sha(dump([run, recent[0] if recent else 0, items]).encode())
    return {"id": key, "questions": items, "text": text, "prefix": prefix}


def decorate(c, row):
    question = pending(c, row)
    if question:
        row["question"] = question


def answered(c, run):
    # Native tool answers don't otherwise appear in turns or in steering history.
    pairs = c.execute("""
        SELECT q.data, a.data, a.created FROM events q JOIN events a ON a.run=q.run
        AND json_extract(q.data,'$.id')=json_extract(a.data,'$.id')
        WHERE q.run=? AND q.type='input_request' AND a.type='input_reply'
        ORDER BY a.cursor""", (run,))
    for request, response, created in pairs:
        for q, a in zip(json.loads(request)["questions"], json.loads(response)["answers"]):
            yield created, {"title": q["title"], "answer": a}


def history(c, row):
    for _, pair in answered(c, row["id"]):
        row.setdefault("question_history", []).append(pair)


def reply(c, workspace, cid, run, payload):
    from . import assistant, chat_steering, module_chat

    require(not module_chat.state(c, workspace, cid)["archived"], "请先恢复已归档的对话", 409)
    row = c.execute("""SELECT id,status,answer FROM runs WHERE conversation=?
                       ORDER BY created DESC,rowid DESC LIMIT 1""", (cid,)).fetchone()
    card = row and row["id"] == run and pending(c, row)
    require(card and card["id"] == payload.get("id"), "问题已更新或已回答", 409)
    answers = payload.get("answers")
    items = card["questions"]
    require(isinstance(answers, list) and len(answers) == len(items)
            and all(isinstance(a, str) and a.strip() for a in answers), "请回答每个问题")
    answers = [a.strip() for a in answers]
    prompt = answers[0] if len(items) == 1 else "\n".join(
        q["title"] + "\n" + a for q, a in zip(items, answers))
    require(len(prompt) <= 48000 and prompt != "/compact", "请输入有效的回答")
    if card.get("native"):
        assistant.event(c, run, "input_reply", {"id": card["id"], "answers": answers})
        return {"id": run}
    if row["status"] != "succeeded":
        chat_steering.enqueue(c, workspace, cid, run, {"prompt": prompt, "message_id": uid("reply")})
        return {"id": run}
    # The model finished while the user was choosing. Only an explicit send
    # starts the next turn, using the same conversation and current model.
    route = payload.get("route")
    require(isinstance(route, dict) and route.get("connection") and route.get("model"), "请选择模型连接")
    context = payload.get("context") or {}
    require(isinstance(context, dict), "无效的对话上下文")
    turn = assistant.submit(c, {
        **{k: context[k] for k in ("screen", "screen_client", "screen_seq", "scope_id",
                                   "current_object_id", "reader", "selected_ids") if k in context},
        "workspace": workspace, "module_chat": True, "conversation_id": cid,
        "prompt": prompt, **{k: route.get(k, "") for k in ("connection", "model", "effort")},
    })
    return {"id": turn["id"]}


class NativeRequests:
    """Answer app-server requests on their owning connection without blocking its event pump."""

    def __init__(self, run):
        self.run = run
        self.open = {}
        self.after = 0

    def receive(self, rpc, request, write):
        raw = request["params"].get("questions")
        items = questions(raw)
        keys = [q.get("id") for q in raw] if items else []
        if not keys or not all(isinstance(k, str) and k for k in keys) or len(set(keys)) != len(keys):
            rpc.send({"id": request["id"], "result": {"answers": {}}})
            return
        ident = uid("question")
        self.open[ident] = (request["id"], keys)
        write("input_request", {"id": ident, "questions": items})

    def resolved(self, request_id, write):
        for ident, (rid, _) in list(self.open.items()):
            if rid == request_id:
                del self.open[ident]
                write("input_closed", {"id": ident})

    def poll(self, rpc):
        if not self.open or time.monotonic() < self.after:
            return
        self.after = time.monotonic() + 0.2
        with db() as c:
            rows = c.execute("SELECT data FROM events WHERE run=? AND type='input_reply'", (self.run,)).fetchall()
        for row in rows:
            data = json.loads(row[0])
            target = self.open.pop(data["id"], None)
            if target:
                rid, keys = target
                rpc.send({"id": rid, "result": {"answers": {
                    k: {"answers": [a]} for k, a in zip(keys, data["answers"])
                }}})
        return not self.open
