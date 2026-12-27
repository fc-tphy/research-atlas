"""Per-turn, read-only access to explicitly selected library originals."""

from pypdf import PdfReader

from . import catalog, formats, library
from .library import verified_asset_path as original
from .store import dump, get, require


def describe(a):
    return {
        "asset_id": a["id"],
        "work_id": a["work"],
        "version_id": a["version"],
        "name": a["filename"],
        "sha256": a["sha"],
        "format": formats.kind(a["filename"]),
        "sections": a.get("pages"),
        "state": a["state"],
    }


def attach(c, requests):
    require(
        isinstance(requests, list) and len(requests) <= 40,
        "一条消息最多附上 40 份馆藏原件",
    )
    sources = []
    seen = set()
    for item in requests:
        require(
            isinstance(item, dict) and isinstance(item.get("asset_id"), str),
            "请选择具体的馆藏原件",
        )
        a = library.asset(c, item["asset_id"])
        get(c, a["work"], "work")
        for key, column in (
            ("work_id", "work"),
            ("version_id", "version"),
            ("sha256", "sha"),
        ):
            require(
                not item.get(key) or item[key] == a[column],
                "条目与所选原件不匹配，请重新选择",
                409,
            )
        if a["id"] not in seen:
            original(a)
            sources.append(describe(a))
            seen.add(a["id"])
    return sources


def shell_paths(c, sources):
    paths = []
    for src in sources:
        a = library.asset(c, src["asset_id"])
        require(a["sha"] == src["sha256"], "所附原件版本已改变", 409)
        paths.append(original(a))
    return paths


def for_model(sources):
    return [
        {**src, "shell_variable": f"ATLAS_SOURCE_{i}"}
        for i, src in enumerate(sources, 1)
    ]


def images(c, sources):
    import mimetypes

    image_sources = [s for s in sources if s["format"] == "image"]
    return [
        (mimetypes.guess_type(s["name"])[0] or "image/png", path)
        for s, path in zip(image_sources, shell_paths(c, image_sources))
    ]


def resolve(c, s, ident):
    """Accept native IDs returned by search, reader, bibliography or source passages."""
    prefix, _, _ = str(ident).partition(":")
    if prefix.startswith("asset_"):
        a = library.asset(c, prefix)
        obj = get(c, a["work"], "work")
        candidates = [a]
    else:
        version = None
        if prefix.startswith("version_"):
            row = c.execute(
                "SELECT work FROM versions WHERE id=?", (prefix,)
            ).fetchone()
            require(row, "找不到该馆藏版本", 404)
            version, prefix = prefix, row["work"]
        obj = get(c, prefix, "work")
        resolution = catalog.resolver(c, obj["id"], version_id=version)
        candidates = [
            dict(a, work=obj["id"])
            for a in resolution["choices"]
            if not version or a["version"] == version
        ]
    explicit = {src["asset_id"] for src in s.get("library_sources", [])}
    if (
        s.get("turn_consent") == obj["id"]
        and s.get("permissions", {}).get(obj["id"]) == "full"
    ):
        explicit.update(
            a["asset_id"]
            for a in s.get("reader", {}).get("sources", [])
            if a["work_id"] == obj["id"]
        )
    from .module_tools import library_chat
    public_full = (library_chat(s) or bool(s.get("exploration"))) and obj["data"].get("ai_scope") == "full"
    if s.get("workspace_type") == "research" and obj["data"].get("ai_scope") == "full":
        from .research_space import owns_paper
        public_full = public_full or owns_paper(c, s, obj["id"])
    allowed = [a for a in candidates if a["id"] in explicit or public_full]
    return obj, candidates, allowed


def metadata(c, s, ident):
    obj, candidates, allowed = resolve(c, s, ident)
    authorized = {a["id"] for a in allowed}
    return {
        "id": obj["id"],
        "kind": "work",
        "title": obj["title"],
        "rev": obj["rev"],
        "access": obj["data"].get("ai_scope", "local"),
        "originals": [
            {**describe(a), "can_read": a["id"] in authorized} for a in candidates
        ],
        "status": "ready"
        if allowed
        else "needs_attachment"
        if candidates
        else "metadata_only",
    }


def read(c, s, ident, section=0, offset=0):
    _, candidates, allowed = resolve(c, s, ident)
    pinned = {a["asset_id"] for a in s.get("library_sources", [])}
    chosen = [a for a in allowed if a["id"] in pinned]
    if len(chosen) == 1:
        allowed = chosen
    if len(allowed) != 1:
        info = metadata(c, s, ident)
        info["status"] = "choose_original" if allowed else info["status"]
        info["next_action"] = (
            "Use an exact readable asset_id."
            if allowed
            else "Ask the user to attach an original with 附给 Codex. Stop attempting alternate tools for this file."
            if candidates
            else "No original. Use literature_workflow download with data.work and optionally data.url, or attach with data.work and data.path for a verified PDF."
        )
        return info
    a = allowed[0]
    path = original(a)
    count = c.execute(
        "SELECT count(*) FROM extraction_sections WHERE asset=?", (a["id"],)
    ).fetchone()[0]
    require(
        type(section) is int and type(offset) is int and offset >= 0,
        "页或章节和偏移量必须是整数",
    )
    part = None
    if not count and formats.kind(a["filename"]) == "pdf":
        # Allow page reads immediately after attachment, while indexing is queued.
        with path.open("rb") as stream, PdfReader(stream) as doc:
            count = len(doc.pages)
            if count and -count <= section < count:
                part = formats.pdf_section(section % count, doc.pages[section])
    elif not count:
        parts = formats.asset_sections(a)
        count = len(parts)
        if count and -count <= section < count:
            part = parts[section]
    result = describe(a) | {"sections": count}
    if not count:
        return {
            **result,
            "status": "no_text",
            "next_action": "Use the attached original's shell variable in workspace write mode. Images explicitly attached are also sent as image input.",
        }
    if section < 0:
        section += count
    require(0 <= section < count, f"页或章节超出范围，可用 0 至 {count - 1}，末页用 -1")
    if part is None:
        row = c.execute(
            "SELECT title,body FROM extraction_sections WHERE asset=? AND seq=?",
            (a["id"], section),
        ).fetchone()
        title, body = row["title"], row["body"]
    else:
        title, body = part["title"], part["body"]
    text = body[offset : offset + 12000]
    nxt = (
        {"section": section, "offset": offset + len(text)}
        if offset + len(text) < len(body)
        else ({"section": section + 1, "offset": 0} if section + 1 < count else None)
    )
    blocks = []
    for start in range(offset, offset + len(text), 1600):
        blocks.append(
            {
                "id": f"{a['id']}:{section}:{start // 1600}",
                "asset": a["id"],
                "page": section,
                "body": body[start : min(start + 1600, offset + len(text))],
            }
        )
    return {
        **result,
        "status": "ok" if body.strip() else "no_text_on_page",
        "section": section,
        "heading": title,
        "text": text,
        "passages": blocks,
        "next": nxt,
    }


def remember_citations(c, snapshot, answer):
    """Expose locations the assistant actually read, including originals attached mid-turn."""
    import json
    import re

    wanted = set(re.findall(r"\basset_[0-9a-f]{20}:\d+:\d+\b", answer))
    if not wanted:
        return
    for row in c.execute(
        """SELECT json_extract(data,'$.receipt') FROM events WHERE run=? AND type='tool'
         AND json_type(data,'$.receipt.passages')='array' AND json_type(data,'$.receipt.work_id')='text'""",
        (snapshot["run_id"],),
    ):
        receipt = json.loads(row[0])
        wid = receipt["work_id"]
        found = [p for p in receipt["passages"] if p["id"] in wanted]
        if not found:
            continue
        if wid not in snapshot["resources"]:
            obj = get(c, wid, deleted=True)
            snapshot["resources"][wid] = {
                "id": wid,
                "kind": "work",
                "title": obj["title"],
            }
        known = {p["id"]: p for p in snapshot["passages"].get(wid, [])}
        known.update({p["id"]: p for p in found})
        snapshot["passages"][wid] = list(known.values())
        wanted.difference_update(p["id"] for p in found)
    c.execute(
        "UPDATE runs SET snapshot=? WHERE id=?", (dump(snapshot), snapshot["run_id"])
    )
