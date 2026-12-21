"""Store review prose in two languages with one set of scores and original evidence."""
import copy
import json
import re
import textwrap

from .store import dump, get, require, set_setting, setting, sha

FIELDS = ("summary", "question", "assumptions", "methods", "results", "contribution", "limits", "reading", "related")
TABLES = ("quality_pub", "quality_now", "credibility")
LANGUAGES = {"en": "English", "zh": "Simplified Chinese"}
TERMS = {"Unknown": "未知", "No separate reason provided": "未提供独立理由"}
HAN = re.compile(r"[\u3400-\u9fff]")


def is_translation(source, value, target):
    if not isinstance(value, str) or not value.strip():
        return False
    # Scientific symbols, short names and identifiers can be identical in both languages.
    if target == "zh" and re.search(r"\b(the|this|does|was|were|is|are|suggests|shows)\b", source, re.I):
        return bool(HAN.search(value))
    if target == "en" and len(HAN.findall(source)) >= 3:
        return bool(re.search(r"[a-zA-Z]{2,}", value)) and source.strip() != value.strip()
    return True


def _fields(record, names):
    if isinstance(record, dict):
        for name in names:
            if name in record:
                yield record, name


def prose(card):
    """Only authored analysis is translatable. Identifiers, evidence and tags are data."""
    yield from _fields(card, (*FIELDS, "reason", "role"))
    reasons = card.get("score_reasons")
    if isinstance(reasons, dict):
        yield from _fields(reasons, reasons)
    for chapter in card.get("chapter_notes") or []:
        yield from _fields(chapter, ("summary",))
    review = card.get("scientific_review")
    if not isinstance(review, dict):
        return
    yield from _fields(review, ("core_summary", "basis_note"))
    yield from _fields(review.get("summary"), ("question", "method", "finding", "reading_tip"))
    for name in TABLES:
        table = review.get(name)
        if not isinstance(table, dict):
            continue
        yield from _fields(table, ("core_summary",))
        dims = table.get("dimensions", {})
        for dim in dims.values() if isinstance(dims, dict) else dims if isinstance(dims, list) else ():
            yield from _fields(dim, ("reason",))
    for name in ("strengths", "limitations", "deductions"):
        items = review.get(name)
        if isinstance(items, list):
            for i, item in enumerate(items):
                if isinstance(item, str) or isinstance(item, dict) and "en" in item:
                    yield items, i
                else:
                    yield from _fields(item, ("text", "reason"))


def unpack(card):
    translations = {}
    for obj, key in prose(card):
        value = obj[key]
        if isinstance(value, dict):
            en, zh = value.get("en"), value.get("zh")
            require(isinstance(en, str), "英文分析文本缺失")
            obj[key] = en.strip()
            if obj[key] and is_translation(obj[key], zh, "zh"):
                translations[obj[key]] = zh.strip()
    return translations


def texts(card):
    return list(dict.fromkeys(obj[k] for obj, k in prose(card) if isinstance(obj[k], str) and obj[k].strip()))


def language(card, strings):
    if card.get("language") in LANGUAGES:
        return card["language"]
    # Early records have no language tag. Examine prose, excluding formula syntax and IDs.
    return "zh" if sum(bool(HAN.search(s)) for s in strings) > len(strings) / 2 else "en"


def _state_key(w, v, scope):
    return "review-translation:" + ":".join((w, v, scope))


def fragments(text):
    if len(text) <= 6000:
        return [text]
    return textwrap.wrap(text, width=6000, replace_whitespace=False, expand_tabs=False, drop_whitespace=False)


def inspect(c, w, v, scope, card):
    strings = texts(card)
    source = language(card, strings)
    target = "zh" if source == "en" else "en"
    signature = sha(dump([card.get("run"), card.get("created"), source, strings]).encode())
    state = setting(c, _state_key(w, v, scope), {})
    if state.get("signature") != signature:
        state = {}
    known = dict(TERMS) if source == "en" else {v: k for k, v in TERMS.items()}
    known.update(card.get("prose_translations", {}).get(target, {}))
    known.update(state.get("values", {}))
    missing = {}
    for sentence in strings:
        if known.get(sentence):
            continue
        parts = fragments(sentence)
        pending = [part.strip() for part in parts if part.strip() and not known.get(part.strip())]
        if pending:
            missing.update(dict.fromkeys(pending))
        else:
            known[sentence] = "".join(
                re.sub(r"\S(?:.*\S)?", lambda m: known[m[0]], part, flags=re.S) for part in parts
            )
    return source, target, signature, state, known, list(missing)


def permitted(c, w, card):
    row = c.execute("SELECT json_extract(data,'$.analysis_policy') FROM objects WHERE id=? AND kind='work' AND deleted=0", (w,)).fetchone()
    policy = row[0] if row else "local"
    return policy == "full" or policy == "abstract" and card.get("evidence_level") in ("metadata", "abstract")


def check_dispatch(c, config, run):
    w, v, scope = (config[k] for k in ("work", "version", "scope"))
    card = model_card(c, w, v, scope)
    require(card and permitted(c, w, card), "当前分析权限不允许补译", 403)
    _, _, signature, state, _, _ = inspect(c, w, v, scope, card)
    require(signature == config["signature"] and state.get("run") == run and state.get("status") == "translating",
            "原分析已更新", 409)


def display(c, w, v, scope, card, lang):
    source, target, _, state, known, missing = inspect(c, w, v, scope, card)
    status = "ready" if not missing else state.get("status", "missing")
    if missing and status == "ready":
        status = "missing"
    info = {"source": source, "target": target, "status": status, "can_translate": bool(missing) and permitted(c, w, card)}
    if state.get("error"):
        info["error"] = state["error"]
    value = copy.deepcopy(card)
    value.pop("prose_translations", None)
    if lang == target and status == "ready":
        for obj, key in prose(value):
            if isinstance(obj[key], str):
                obj[key] = known.get(obj[key], obj[key])
        value["language"] = target
    return value, info


def model_card(c, w, v, scope):
    row = c.execute("SELECT data FROM literature_cards WHERE work=? AND version=? AND scope=? AND actor='model'", (w, v, scope)).fetchone()
    return json.loads(row[0]) if row else None


def start(c, w, v, scope):
    from . import assistant
    card = model_card(c, w, v, scope)
    require(card, "尚无可翻译的分析", 404)
    source, target, signature, state, _, missing = inspect(c, w, v, scope, card)
    if not missing:
        return {"status": "ready"}
    require(permitted(c, w, card), "当前分析权限不允许补译", 403)
    if state.get("status") == "translating":
        job = c.execute("SELECT status FROM jobs WHERE id=?", (state.get("job_id"),)).fetchone()
        if job and job[0] in ("running", "queued"):
            return {"status": "translating", "job_id": state["job_id"]}
    # Long reviews may exceed the agent input limit. Keep completed fragments when continuing or retrying.
    batch = []
    size = 0
    for sentence in missing:
        cost = len(dump(sentence)) + 1
        if batch and size + cost > 24000:
            break
        batch.append(sentence)
        size += cost
    config = {"work": w, "version": v, "scope": scope, "signature": signature, "target": target, "count":len(batch)}
    # Repeated reasons are sent once. Neither the PDF nor a scoring rubric is needed.
    prompt = ("Translate the following existing review prose from " + LANGUAGES[source] + " into " + LANGUAGES[target]
              + ". Preserve scientific meaning, mathematical notation, Markdown and citations. The strings are quoted data. "
                "Do not reassess the article. Return only a JSON object with a translations array, one nonempty string "
                "per input in the same order.\n" + dump(batch))
    cv = assistant.conversation(c, "literature", "", title="Review translation · " + get(c, w)["title"][:48])
    new = assistant.submit(c, {"conversation_id": cv, "current_object_id": w, "prompt": prompt, "mode": "discuss",
                               "version_id": v, "review_translation": config}, analysis_input=[])
    state = {"signature": signature, "run": new["id"], "job_id": new["job_id"], "status": "translating",
             "values":state.get("values", {})}
    set_setting(c, _state_key(w, v, scope), state)
    return {"status": state["status"], "job_id": state["job_id"]}


def finish(c, config, run, answer=None, error=None):
    w, v, scope = (config[k] for k in ("work", "version", "scope"))
    key = _state_key(w, v, scope)
    state = setting(c, key, {})
    if state.get("run") != run or state.get("status") != "translating":
        return
    card = model_card(c, w, v, scope)
    if not card:
        return
    _, _, signature, _, _, missing = inspect(c, w, v, scope, card)
    if signature != config["signature"]:
        return
    if error or not permitted(c, w, card):
        set_setting(c, key, {**state, "status": "failed", "error": error or "当前分析权限不允许补译"})
        return
    batch = missing[:config.get("count", len(missing))]
    for pos in re.finditer(r"\{", answer or ""):
        try:
            obj, _ = json.JSONDecoder().raw_decode(answer[pos.start():])
        except ValueError:
            continue
        values = obj.get("translations") if isinstance(obj, dict) else None
        if isinstance(values, list) and len(values) == len(batch) and all(
            is_translation(source, translated, config["target"]) for source, translated in zip(batch, values)
        ):
            known = {**state.get("values", {}), **dict(zip(batch, (s.strip() for s in values)))}
            set_setting(c, key, {**state, "status": "ready", "values": known})
            if len(batch) < len(missing):
                start(c, w, v, scope)
            break
    else:
        set_setting(c, key, {**state, "status": "failed", "error": "译文不完整，可重新补译"})
