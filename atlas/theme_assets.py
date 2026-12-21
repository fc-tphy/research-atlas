"""Resolve explicit image slots inside the originating Explore project."""

import re
from copy import deepcopy
from pathlib import Path
from urllib.parse import unquote

from . import exploration, project_attachments
from .store import dump, require, sha


def slots(style):
    """Only walk known image slots, never arbitrary model data or CSS."""
    if not isinstance(style, dict):
        return
    for field, name in (("ui", "avatar"), ("welcome", "source")):
        obj = style.get(field)
        if isinstance(obj, dict):
            yield obj, name
    files = style.get("files")
    if isinstance(files, dict):
        for spec in files.values():
            if isinstance(spec, dict) and isinstance(spec.get("art"), dict):
                yield spec["art"], "source"
    for field in ("layers", "iconMap", "ornaments"):
        group = style.get(field)
        if isinstance(group, (list, dict)):
            for obj in (group if isinstance(group, list) else group.values()):
                if isinstance(obj, dict):
                    yield obj, "source"
    for field in ("modes", "modules"):
        group = style.get(field)
        if isinstance(group, dict):
            for value in group.values():
                yield from slots(value)


def read(c, snapshot, path):
    require(snapshot.get("workspace_type") == "learning" and snapshot.get("workspace_id"),
            "Open the Explore project to use its artwork.", 403)
    root, _ = project_attachments.directory(c, "learning", snapshot["workspace_id"], snapshot)
    name = Path(exploration.clean(path))
    require(name.suffix.lower() in (".png", ".apng", ".gif", ".webp", ".jpg", ".jpeg"),
            "Choose a PNG, APNG, GIF, WebP or JPEG image.")
    with exploration.directory(root / name.parent) as fd:
        raw = exploration.read_at(fd, name.name, project_attachments.LIMIT)
    require(raw, "Theme image is missing from this project.", 404)
    return raw


def reference(c, snapshot, path):
    from .module_chat import image_dimensions

    raw = read(c, snapshot, path)
    size = image_dimensions(raw)
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        fmt = "png"
    elif raw.startswith((b"GIF87a", b"GIF89a")):
        fmt = "gif"
    elif raw.startswith(b"\xff\xd8\xff"):
        fmt = "jpg"
    elif raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        fmt = "webp"
    else:
        fmt = None
    require(fmt and size and min(size) > 0 and size[0] * size[1] <= 64 * 1024**2,
            "Invalid or oversized theme image.")
    return {"project_path": path, "sha256": sha(raw), "format": fmt,
            "workspace_type": "learning", "workspace_id": snapshot["workspace_id"],
            "exploration": {"epoch": snapshot["exploration"]["epoch"]}}


def resolve(c, snapshot, style, keys, limit):
    """Return a numeric recipe and deferred registrations. Never promote a path on error."""
    style = deepcopy(style)
    keys, refs, paths = list(keys), {}, {}
    for obj, field in slots(style):
        path = obj.get(field)
        if not isinstance(path, str):
            continue
        if path not in paths:
            require(len(paths) < limit, "主题图片最多 40 张")
            ref = reference(c, snapshot, path)
            key = sha(dump(ref).encode())
            if key not in keys:
                require(len(keys) < limit, "主题图片最多 40 张")
                keys.append(key)
            paths[path] = keys.index(key) + 1
            refs[key] = ref
        obj[field] = paths[path]
    return style, keys, refs


# Older providers exported artwork in links and could only specify a placeholder
# number. Offer these unambiguous exports to the user. Never guess from chat text.
_EXPORT = re.compile(r"\]\(\s*<?([^\n<>()?#]{1,850}\.(?:a?png|gif|webp|jpe?g))>?\s*\)", re.I)
_ROLE = re.compile(r"(?:^|[_.-])(avatar)$", re.I)


def linked(answer):
    candidates = {"avatar": set()}
    for path in _EXPORT.findall(answer):
        name = unquote(path)
        if name.startswith(("/", ".")) or ":" in name or "\\" in name or ".." in name.split("/"):
            continue
        role = _ROLE.search(Path(name).stem)
        if role:
            candidates[role[1].lower()].add(name)
    return {role: next(iter(paths)) for role, paths in candidates.items() if len(paths) == 1}
