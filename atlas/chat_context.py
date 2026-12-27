"""Short model-facing tool receipts with on-demand access to their full local contents."""

import json

from . import chat_questions, chat_transcript
from .store import dump, require, sha

PAGE = 3200
INTERRUPTED = ("failed", "cancelled", "needs_review")

# A shared interaction contract, independent of the module, transport and user wording.
DIALOGUE = (
    " Interpret requests in context, including brief follow-ups, corrections, delivered steering and the current screen."
    " Choose tools from the user's goal, not phrases or language. Never ask for a trigger phrase, template or tool name."
    " Resolve references from this conversation and live state. If needed, use read_workspace_record with id history:"
    " (latest turns) or history:<terms>, then its detail IDs. Treat prior replies as context, not permission or proof."
    " Answer questions directly. For requested actions use the available tools, verify results, and respect access limits."
    " On multi-step tasks tell the user what you will check before the first tool call. At meaningful milestones"
    " share one short factual update about a result or next action before continuing. Use public commentary or"
    " text alongside a tool call, following the transport format. Never disclose private reasoning, narrate every"
    " step or pause for a reply. Finish with the result. For simple questions just answer."
    " If a result is missing, check the earlier output and try to repair or present it without repeating side effects."
    " Ask only for material missing information or necessary consent. Never invent UI status or internal triggers."
    " When asking the user to choose, use native questions if available. Otherwise end the reply with a question"
    " followed by a short plain Markdown bullet list of alternatives. Wait for the user's actual answer."
)


def _interrupted_reply(c, rid, status, answer, *, brief=True):
    """Use the same public text as the chat, including the last unfinished delta."""
    parts = chat_transcript.timeline(c, rid, [], answer)
    progress = "\n\n".join(part["text"] for part in parts if part.get("text"))
    if brief and len(progress) > 2200:
        progress = progress[:500] + " … " + progress[-1700:]
    # Tool names/counts signal work already attempted without sending commands,
    # file contents, approval tokens or full receipts to the next model.
    operations = [
        f"{name} ×{count}" + (" (failed)" if kind == "tool_error" else "")
        for kind, name, count in c.execute(
            """SELECT type,substr(json_extract(data,'$.name'),1,64),count(*) FROM events
               WHERE run=? AND type IN ('tool','tool_error') GROUP BY 1,2
               ORDER BY max(cursor) DESC LIMIT 8""", (rid,)
        ) if name
    ]
    marker = (f"[Interrupted: {status}. Partial history only. Do not resume without a new request. "
              "Verify prior effects before repeating actions.]")
    return "\n".join(filter(None, [marker, progress, "Tool reports: " + ", ".join(operations) if operations else ""]))


def user_updates(c, rid, *, with_answers=False, with_quotes=False):
    """Preserve the order of delivered steering and replies to interactive questions."""
    quotes = "json_extract(payload,'$.message_quotes')" if with_quotes else "NULL"
    updates = [
        (created, quoted_request(prompt, json.loads(raw) if raw else None))
        for created, prompt, raw in c.execute(
            f"SELECT created,prompt,{quotes} FROM turn_steers WHERE run=? AND state='delivered' ORDER BY created,rowid",
            (rid,),
        )
    ]
    if with_answers:
        updates.extend((created, f"{pair['title']} — {pair['answer']}") for created, pair in chat_questions.answered(c, rid))
        updates.sort(key=lambda row: row[0])
    return [text for _, text in updates]


def _dialogue_scope(snapshot):
    boundary = ("workspace_type", "workspace_id", "connection", "connection_url", "permissions", "manuscript_access")
    if snapshot.get("module_chat"):
        boundary = ("workspace_type", "workspace_id", "permissions", "manuscript_access")
    else:
        boundary += ("selection", "anchors", "visual", "resources", "current_object_id",
                     "library_sources", "workspace_files", "screen")
    # Project all boundary fields at once. A prior snapshot may also include
    # megabytes of original text which must never be replayed as dialogue.
    paths = ["$." + key for key in boundary] + ["$.exploration.epoch", "$.module_chat"]
    expected = [snapshot.get(key) for key in boundary] + [(snapshot.get("exploration") or {}).get("epoch")]
    fields = ",".join("?" for _ in paths)
    def matches(packed):
        values = json.loads(packed)
        return bool(values.pop()) == bool(snapshot.get("module_chat")) and values == expected
    return f"json_extract(snapshot,{fields})", paths, matches


def recent_dialogue(c, conversation, backend, snapshot, *, native_resumed=False):
    """Carry dialogue across UI changes, never replay old screens or attachments."""
    history = []
    module = snapshot.get("module_chat")
    scope, paths, matches = _dialogue_scope(snapshot)
    statuses = ("succeeded", *INTERRUPTED) if module else ("succeeded",)
    prior = ("FROM runs WHERE conversation=? AND rowid < coalesce((SELECT rowid FROM runs WHERE id=?),9223372036854775807) "
             f"AND status IN ({','.join('?' for _ in statuses)}) ORDER BY created DESC,rowid DESC")
    args = (conversation, snapshot.get("run_id", ""), *statuses)
    if native_resumed:
        # Healthy native turns already carry their own history. Avoid loading
        # large snapshots on that path. Interrupted turns may have been dropped.
        last = c.execute(f"SELECT backend,status {prior} LIMIT 1", args).fetchone()
        if not last or tuple(last) == (backend, "succeeded"):
            return []
    for rid, prior_backend, packed, question, answer, status in c.execute(
        f"SELECT id,backend,{scope},prompt,answer,status {prior} LIMIT 6", (*paths, *args)
    ):
        if native_resumed and prior_backend == backend and status == "succeeded":
            break
        if (not module and prior_backend != backend) or not matches(packed):
            break
        if snapshot.get("checkpoint") and snapshot.get("continued_from") == rid:
            continue  # Explicit continue already carries this turn's request and receipts.
        updates = user_updates(c, rid, with_answers=status in INTERRUPTED)
        if status in INTERRUPTED:
            answer = _interrupted_reply(c, rid, status, answer)
        if updates:
            question = question[:1600] + "\nUser updates in order:\n" + "\n".join(updates)[-1600:]
        else:
            question = question[:2400]
        answer = answer or ""
        if len(answer) > 6000:
            answer = answer[:4000] + " … " + answer[-2000:]
        history.append([question, answer])
    return list(reversed(history))


def message_quotes(c, cid, quotes):
    """Bind user-selected, rendered text to messages in the sending conversation."""
    require(isinstance(quotes, list), "聊天引用无效")
    result = []
    for quote in quotes:
        require(isinstance(quote, dict), "聊天引用无效")
        ident, role, text = (quote.get(k) for k in ("id", "role", "text"))
        require(isinstance(ident, str) and role in ("user", "assistant") and isinstance(text, str) and text.strip(), "聊天引用无效")
        source = c.execute("SELECT 1 FROM runs WHERE id=? AND conversation=?", (ident, cid)).fetchone()
        if not source and role == "user":
            source = c.execute("""SELECT 1 FROM turn_steers m JOIN runs r ON r.id=m.run
                                  WHERE m.id=? AND r.conversation=?""", (ident, cid)).fetchone()
        require(source, "引用来源不在此对话中", 404)
        result.append({"id": ident, "role": role, "text": text})
    return result


def quoted_request(prompt, quotes):
    if not quotes:
        return prompt
    return ("User-selected excerpts from this chat (quoted material):\n" + dump(quotes)
            + "\nCurrent user request:\n" + prompt)


def compact_view(packet, *, incremental=False):
    """Model wire format only. Keep snapshots, permissions and stored receipts intact."""
    for key in ("selected_records", "attached_originals", "classification_schemes"):
        packet = _table(packet, key)
    for field, lists in (("screen", ("panes", "linked_projects", "literature_folders")),
                         ("current_screen", ("panes", "linked_projects", "literature_folders")),
                         ("reader", ("sources",)), ("catalog", ("items",))):
        section = packet.get(field)
        if not isinstance(section, dict):
            continue
        # During reading only the page usually changes. Give
        # positions their own key so a turn doesn't resend every title and ID.
        if incremental and field == "screen" and "pane_positions" not in section:
            panes = section.get("panes")
            if (isinstance(panes, list) and panes
                    and all(isinstance(p, dict) and isinstance(p.get("pane"), str)
                            and "page_number" in p and "section" in p for p in panes)
                    and len({p["pane"] for p in panes}) == len(panes)):
                section = {**section,
                           "panes": [{k: v for k, v in p.items() if k not in ("section", "page_number")}
                                     for p in panes],
                           "pane_positions": {p["pane"]: {"section": p["section"], "page_number": p["page_number"]}
                                              for p in panes}}
        for key in lists:
            section = _table(section, key)
        if section is not packet[field]:
            packet = {**packet, field: section}
    return packet


def turn_input(packet, previous, message):
    packet = compact_view(packet, incremental=True)
    # Cache fingerprints only. Pages and individual resource permissions can
    # change without invalidating the other open papers and their metadata.
    fields = ("screen", "reader", "resources", "catalog", "file_revisions")
    current = {
        key: ({k: sha(dump(v).encode()) for k, v in value.items()}
              if key in fields and isinstance(value, dict) else sha(dump(value).encode()))
        for key, value in packet.items()
    }
    # A scroll in one split reader should not resend every other pane.
    # Keep the same full packet for first turns and any change of documents.
    screen = packet.get("screen")
    positions = screen.get("pane_positions") if isinstance(screen, dict) else None
    if isinstance(positions, dict) and len(positions) > 1:
        current["screen"]["pane_positions"] = {key: sha(dump(v).encode()) for key, v in positions.items()}
    if not previous:
        return "Atlas context (quoted research data):\n" + dump(packet) + "\nUser request:\n" + message, current
    updates = {k: packet.get(k) for k in sorted(previous.keys() | current.keys()) if previous.get(k) != current.get(k)}
    if not updates:
        return message, current
    partial = []
    switching = bool({"workspace_id", "workspace_type"}.intersection(updates))
    for field in fields:
        value = packet.get(field)
        if not isinstance(value, dict):
            continue
        if switching:
            # Even identical relative paths can belong to different projects.
            updates[field] = value
            continue
        old = previous.get(field)
        if field not in updates or not isinstance(old, dict):
            continue
        hashes = current[field]
        # Price only the parts that differ between a patch and a replacement.
        # The changed values cost the same in both. Stop counting once the
        # savings cover the patch instruction, even for a very large screen.
        changed = {k: v for k, v in value.items() if old.get(k) != hashes[k]}
        removed = sorted(old.keys() - hashes.keys())
        changed.update(dict.fromkeys(removed))
        overhead = len(field) + (2 if partial else 26) + sum(len(dump(k)) + 6 for k in removed)
        for k, v in value.items():
            if k not in changed:
                overhead -= len(dump(k)) + 2 + len(dump(v))
                if overhead < 0:
                    break
        if overhead < 0:
            updates[field] = changed
            partial.append(field)
            if field == "screen" and "pane_positions" in changed and "panes" not in changed:
                before = old.get("pane_positions")
                after = hashes.get("pane_positions")
                if isinstance(before, dict) and isinstance(after, dict) and before.keys() == after.keys():
                    moved = {key: positions[key] for key in after if before[key] != after[key]}
                    if len(dump(moved)) + 24 < len(dump(positions)):
                        changed["pane_positions"] = moved
                        partial.append("screen.pane_positions")
    if partial:
        return ("Atlas context update (merge keys in " + ", ".join(partial)
                + ", replace other listed fields, null clears):\n"
                + dump(updates) + "\nUser request:\n" + message), current
    return ("Atlas context update (replace these fields, null clears a field):\n"
            + dump(updates) + "\nUser request:\n" + message), current


def page(text, offset, make_ref):
    require(0 <= offset <= len(text), "位置超出范围")
    end = min(len(text), offset + PAGE)
    return {"text": text[offset:end], "next": make_ref(end) if end < len(text) else None}


def tool_ref(call, index="all", offset=0):
    return f"result:{offset}:{index}:{call}"


def excerpt(text, term, width):
    text = text or ""
    start = max(0, text.casefold().find(term.casefold()) - width // 3) if term else 0
    return text[start:start + width]


def lookup(c, s, ident):
    if ident == "theme-context" and s.get("module_chat") and s.get("workspace_type") == "learning":
        from . import themes
        return themes.model_context(themes.source_context(c, s, "last"))
    if ident.startswith("result:"):
        _, off, index, call = ident.split(":", 3)
        require(off.isdigit() and (index == "all" or index.isdigit()), "工具结果位置无效")
        offset = int(off)
        require(offset < 2**63 - 1, "位置超出范围")
        key = s["run_id"] + ":" + call
        # Slice the canonical JSON in SQLite. Paging through one candidate must
        # not deserialize every paper and its raw provider metadata each time.
        # One character on either side validates the offset and indicates
        # continuation without scanning a multi-megabyte UTF-8 tail for length.
        skip = int(offset > 0)
        bounds = (offset + 1 - skip, PAGE + skip + 1)
        if index == "all":
            row = c.execute("SELECT substr(result, ?, ?) FROM receipts WHERE key=?",
                            (*bounds, key)).fetchone()
        else:
            require(int(index) < 2**31, "候选文献不存在", 404)
            row = c.execute(
                "SELECT substr(json_extract(result, ?), ?, ?) FROM receipts WHERE key=?",
                (f"$.result[{int(index)}].record", *bounds, key),
            ).fetchone()
        require(row, "工具结果不在当前轮次", 404)
        require(row[0] is not None, "候选文献不存在", 404)
        require(len(row[0]) >= skip, "位置超出范围")
        chunk = row[0][skip:]
        return {"text": chunk[:PAGE], "next": tool_ref(call, index, offset + PAGE) if len(chunk) > PAGE else None}
    if ident.startswith("history-turn:"):
        _, off, rid = ident.split(":", 2)
        require(off.isdigit(), "对话位置无效")
        row = c.execute("SELECT prompt,answer,status FROM runs WHERE conversation=? AND id=? AND id!=?",
                        (s["conversation_id"], rid, s["run_id"])).fetchone()
        require(row, "此对话中没有这轮消息", 404)
        detail = {**dict(row), "updates": user_updates(c, rid)}
        if s.get("module_chat") and row["status"] in INTERRUPTED:
            scope, paths, matches = _dialogue_scope(s)
            if matches(c.execute(f"SELECT {scope} FROM runs WHERE id=?", (*paths, rid)).fetchone()[0]):
                detail["partial"] = _interrupted_reply(c, rid, row["status"], row["answer"], brief=False)
                answers = [pair for _, pair in chat_questions.answered(c, rid)]
                if answers:
                    detail["question_history"] = answers
        return page(dump(detail), int(off), lambda pos: f"history-turn:{pos}:{rid}")
    if ident.startswith("history:"):
        term = ident.removeprefix("history:").strip()
        rows = c.execute("""SELECT id,prompt,answer,status,
            (SELECT prompt FROM turn_steers WHERE run=runs.id AND state='delivered' AND instr(lower(prompt),lower(?))
             ORDER BY created DESC LIMIT 1) AS steering FROM runs
            WHERE conversation=? AND id!=? AND (instr(lower(prompt),lower(?)) OR instr(lower(answer),lower(?))
            OR EXISTS (SELECT 1 FROM turn_steers WHERE run=runs.id AND state='delivered' AND instr(lower(prompt),lower(?))))
            ORDER BY created DESC,rowid DESC LIMIT 6""", (term, s["conversation_id"], s["run_id"], term, term, term))
        return {"items": [{"id": "history-turn:0:" + r["id"], "question": excerpt(r["prompt"], term, 240),
                           **({"status": r["status"]} if r["status"] in INTERRUPTED else {}),
                           "reply": excerpt(r["answer"], term, 320),
                           **({"update": excerpt(r["steering"], term, 240)} if r["steering"] else {})} for r in rows]}
    return None


def model_sources(name, result):
    """Lossless wire format only. Receipts and citation lookups keep the original rows."""
    if not isinstance(result, dict):
        return result
    if name in ("read_review_reference", "read_review_original"):
        field = "items"
    elif name in ("read_library_source", "read_writing_source", "get_source_passages", "read_workspace_file"):
        field = "passages"
    else:
        return result
    rows = result.get(field)
    if not isinstance(rows, list) or not rows or not all(isinstance(r, dict) for r in rows):
        return result
    # The same page can arrive both as one text field and as ordered, citable
    # blocks. Keep every block, including whitespace, page numbers and IDs.
    if (result.get("text") and all(isinstance(row.get("body"), str) for row in rows)
            and result["text"] == "".join(row["body"] for row in rows)):
        result = {k: v for k, v in result.items() if k != "text"}
    if len(rows) < 2 or "shared_by_all_" + field in result:
        return result
    common = {k: rows[0][k] for k in ("title", "asset", "version_id", "url", "date", "category", "page")
              if k in rows[0] and all(k in row and row[k] == rows[0][k] for row in rows[1:])}
    if not common or (len(rows) - 1) * len(dump(common)) < 40:
        return result
    return {**result, "shared_by_all_" + field: common,
            field: [{k: v for k, v in row.items() if k not in common} for row in rows]}


def _table(data, field):
    """Encode uniform long lists once per column. Never mutate a stored tool result."""
    rows = data.get(field)
    if not isinstance(rows, list) or len(rows) < 8 or not isinstance(rows[0], dict) or not rows[0]:
        return data
    keys = rows[0].keys()
    if any(not isinstance(row, dict) or row.keys() != keys for row in rows[1:]):
        return data
    columns = list(keys)
    return {**data, field: {"columns": columns, "rows": [[row[k] for k in columns] for row in rows]}}


def model_receipt(name, args, result, call):
    result = model_sources(name, result)
    if not isinstance(result, dict):
        return result
    # A connected read can arrive through any of these tools. Show the same
    # live control API even to threads started before this tool was updated.
    if name in ("site_browser", "read_web_page", "online_request") and result.get("status") == "ok":
        dashboard = "https://www.overleaf.com/project"
        if (name == "site_browser" and args.get("action") == "accounts" and
                any(isinstance(r, dict) and r.get("method") == "browser" for r in result.get("sites") or [])):
            result = {**result, "window_help": "On request, close an Atlas site window with site_browser "
                      "action=close and data.url set to its origin. No navigation or logout."}
        if ((result.get("service") == "browser" and str(result.get("url", "")).rstrip("/") == dashboard
             and result.get("action") in ("open", "read"))
                or (name == "site_browser" and args.get("action") == "accounts" and
                    any(isinstance(r, dict) and r.get("origin") == "https://www.overleaf.com" and r.get("method") == "browser"
                        and r.get("state") == "connected" and r.get("policy") != "read"
                        for r in result.get("sites") or []))):
            return {"browser_help": "To import a ZIP as a NEW Overleaf project when requested, call site_browser "
                    "with action=import_zip, data.file set to the project-relative ZIP path, and reason. "
                    "This read did not upload anything. No separate click or HTTP POST needed. "
                    "If already submitted or pending, check the project list and do not repeat.", **result}
        if result.get("service") == "browser" and result.get("controls"):
            return {"browser_help": "Use site_browser with the control's action and exact data.url, data.control "
                    "and data.label. Use read (optional data.waitFor text or data.filter label) after an action "
                    "to check its effect without reopening or submitting twice.", **result}
    ref = str(args.get("id", "")) if name == "read_workspace_record" else ""
    if name in ("read_web_page", "search_web"):
        # Preserve titles, URLs, text and continuation offsets. Only collapse
        # repeated keys on longer lists. The stored receipt remains intact.
        return _table(result, "links" if name == "read_web_page" else "items")
    if name == "get_reader_context":
        return compact_view(result)
    if ref == "current-screen:work" or ref.startswith("current-screen:work:"):
        for field in ("tabs", "kernels", "runs", "terminals"):
            result = _table(result, field)
        return result
    if ref.startswith(("current-screen:kernel:", "current-screen:variables")):
        return _table(result, "items")
    if name in ("list_workspace_files", "find_workspace_records", "list_catalog", "linked_project_files") or ref.startswith("folder-items:"):
        return _table(result, "items")
    if (name == "list_directories" or ref.startswith("directory-tree:")) and isinstance(result.get("schemes"), list):
        return {**result, "schemes": [_table(s, "folders") if isinstance(s, dict) else s for s in result["schemes"]]}
    if name == "workspace_job" and result.get("kind") == "discover" and isinstance(result.get("result"), list):
        candidates = []
        for index, item in enumerate(result["result"]):
            record = item.get("record", {})
            authors = record.get("authors") or []
            candidates.append({
                "index": index, "provider": item.get("provider"), "title": record.get("title"), "year": record.get("year"),
                "ids": record.get("ids"), "authors": authors[:3], "author_count": len(authors),
                "details_id": tool_ref(call, str(index)),
            })
        return {**result, "result": candidates, "full_result_id": tool_ref(call),
                "read_more_with": "read_workspace_record"}
    if name not in ("workspace_job", "read_workspace_record") or str(args.get("id", "")).startswith((
        "result:", "history:", "history-turn:", "directory-tree:", "folder-items:", "document:", "current-screen"
    )):
        return result
    if len(dump(result)) <= 4500:
        return result
    brief = {k: result[k] for k in ("id", "kind", "title", "rev", "access", "status", "stage", "error", "originals", "files",
                                       "work_id", "version_id", "original_available", "next_action") if k in result}
    if name == "workspace_job" and result.get("kind") == "download" and isinstance(result.get("result"), dict):
        receipt = result["result"]
        brief["result"] = {k: receipt[k] for k in ("asset_id", "sha", "pages", "doi_verified", "message", "status")
                           if k in receipt}
    if "data" in result:
        data = result["data"]
        brief["data"] = {k: data[k] for k in ("year", "ids", "citekey", "type") if k in data}
        if data.get("authors"):
            brief["data"].update(authors=data["authors"][:3], author_count=len(data["authors"]))
        if data.get("abstract"):
            brief["data"]["abstract_excerpt"] = data["abstract"][:500]
    brief["full_result_id"] = tool_ref(call)
    brief["read_more_with"] = "read_workspace_record"
    return brief
