"""Storage actions with explicit, bounded work. No arbitrary file paths in requests."""
import json
import os
import re
import sqlite3
import time
import zipfile
from pathlib import Path

from fastapi import APIRouter
from . import desktop, native_host, themes
from .store import (AtlasError, atomic_writer, data_dir, data_path, db, dump, file_sha,
                    preferences, require, set_setting, setting, sha, indexed_terms, passage_body)
from .storage_backups import operation, plan

router = APIRouter(prefix="/api/v1/storage")
PORTABLE = {"icon_size", "theme", "pdf_paper", "language", "exploration", "concurrency"}


@router.post("/library")
def library_action(p: dict):
    op = p.get("op")
    require(op in ("list", "open", "default", "recent", "move", "create", "restore"),
            "Invalid library action")
    if not native_host.available():
        require(op == "list", "Open the Mac app to manage library locations", 409)
        return {"desktop": False}
    name = str(p.get("name", "")).strip()
    if op in ("move", "create"):
        require(name and not name.startswith(".") and len(name.encode()) <= 200
                and not re.search(r"[/:\x00-\x1f]", name), "Choose a valid folder name")
    result = native_host.call("libraries", op=op, name=name, key=str(p.get("key", "")))
    require(not result.get("occupied"), "Choose a new folder outside the current library", 409)
    require(not result.get("unavailable"), "This library is offline", 409)
    return {"desktop": True, **result}


def _cache_files():
    # Never recurse through user paths, current builds, login state or CLI data.
    for group in ("model", "discovery"):
        directory = data_path("cache") / group
        if directory.is_dir() and not directory.is_symlink():
            for path in directory.glob("*.json"):
                if (re.fullmatch(r"[a-f0-9]{64}\.json", path.name) and not path.is_symlink()
                        and path.is_file() and path.stat().st_nlink == 1):
                    yield path


def clear_cache(days=0):
    size = count = 0
    cutoff = time.time() - days * 86400
    for path in _cache_files():
        try:
            info = path.stat()
            if info.st_mtime < cutoff:
                path.unlink()
                count += 1
                size += info.st_size
        except FileNotFoundError:
            pass
    return {"released": size, "files": count}


def details(c, sizes):
    prefs = preferences(c)
    chats = [dict(r) for r in c.execute("""SELECT workspace, count(*) AS n FROM conversations
                                          GROUP BY workspace ORDER BY n DESC""")]
    sets = [{"name": item["name"], "id": themes.theme_id(item), "images": len(themes.image_keys(item))}
            for raw in prefs.get("custom_themes", []) if (item := themes.recipe(raw))]
    result = {"name": prefs.get("library_name"), "themes": sets, "chats": chats,
              "plan": {key: value for key, value in plan().items() if key in ("clean", "compact")}}
    # dbstat aggregate mode walks b-tree headers without loading the image
    # and transcript overflow pages. The remaining bytes include free pages.
    groups = {"artwork": ("theme_images",), "history": ("conversations", "chat_state", "runs", "events", "approvals"),
              "settings": ("settings",)}
    try:
        for group, tables in groups.items():
            total = sum((c.execute("SELECT pgsize FROM dbstat WHERE aggregate=1 AND name=?", (table,))
                         .fetchone() or (0,))[0] for table in tables)
            sizes[group] = min(sizes.get("database", 0), total)
            sizes["database"] = sizes.get("database", 0) - sizes[group]
    except sqlite3.OperationalError:
        result["combined"] = True
    return result


@router.get("/cache")
def cache():
    return {"bytes": sum(f.stat().st_size for f in _cache_files())}


@router.post("/maintain")
def maintain(p: dict):
    op = p.get("op")
    with operation():
        if op == "clear":
            return clear_cache()
        if op == "check":
            from .library_storage import ORIGINALS
            with db() as c:
                require(c.execute("PRAGMA quick_check").fetchone()[0] == "ok" and
                        not c.execute("PRAGMA foreign_key_check").fetchone(), "Database check failed", 409)
                records = c.execute(ORIGINALS + " GROUP BY a.rel").fetchall()
            failed = []
            for row in records:
                try:
                    path = data_path(row["rel"])
                    if path.is_file() and file_sha(path) == row["sha"]:
                        continue
                except (OSError, AtlasError):
                    pass
                failed.append({"id": row["id"], "title": row["title"], "filename": row["filename"]})
            return {"checked": len(records), "issues": failed}
        if op == "reindex":
            with db(True) as c:
                c.execute("INSERT INTO fts(fts) VALUES('delete-all')")
                count = 0
                for row in c.execute("SELECT rowid,* FROM passages"):
                    body = passage_body(c, row)
                    c.execute("INSERT INTO fts(rowid,terms) VALUES(?,?)", (row["rowid"], indexed_terms(body)))
                    count += 1
                c.execute("INSERT INTO fts(fts) VALUES('integrity-check')")
            return {"indexed": count}
        raise AtlasError("Invalid maintenance operation")


@router.post("/replace-original")
def replace_original(p: dict):
    from .library_storage import ORIGINALS
    with db() as c:
        item = c.execute(ORIGINALS + " AND a.id=?", (p.get("id"),)).fetchone()
    require(item and re.fullmatch("assets/[a-f0-9]{2}/[a-f0-9]{64}", item["rel"]), "Unknown original", 404)
    selected = native_host.call("file")
    if not selected:
        return {"cancelled": True}
    source = Path(selected)
    require(source.is_file() and source.stat().st_size == item["size"], "Original file does not match")
    from .archives import _stream_digest
    with operation():
        path = data_path(item["rel"])
        with source.open("rb") as stream, atomic_writer(path, mode=0o400) as out:
            require(_stream_digest(stream, out) == item["sha"], "Original file does not match")
        with db(True) as c:
            c.execute("UPDATE assets SET state='verified',error=NULL WHERE rel=?", (item["rel"],))
    return {"repaired": item["filename"]}


def _save(name, extension):
    with db() as c:
        zh = preferences(c)["language"] == "zh"
    dest = desktop.choose_destination(name + "." + extension, "导出" if zh else "Export", extension=extension)
    if dest:
        require(not dest.resolve().is_relative_to(data_dir()) and dest.suffix.lower() == "." + extension,
                "Save outside this library")
    return dest


def _theme_pack(c, z, ident):
    saved = preferences(c).get("custom_themes", [])
    item = next((v for v in saved if themes.theme_id(v) == ident), None)
    require(item, "Select a saved theme", 404)
    # No source paths, chat contexts, machine-specific ids or secrets.
    keys = []
    for key in themes.image_keys(item):
        ref = themes.image_reference(c, key)
        filename = "Images/" + ref["sha256"] + "." + ref["format"]
        if filename not in z.namelist():
            raw, _ = themes.artwork(c, key)
            z.writestr(filename, raw)
            del raw
        keys.append(filename)
    z.writestr("theme.json", dump({"version": 1, "theme": themes.without_keys(item), "images": keys}))


def _read_theme(c, z):
    from .module_chat import image_dimensions
    require(len(z.namelist()) <= themes.MAX_ART + 1 and z.getinfo("theme.json").file_size <= 512 * 1024,
            "Invalid theme package")
    doc = json.loads(z.read("theme.json"))
    require(doc["version"] == 1 and isinstance(doc["theme"], dict) and isinstance(doc["images"], list) and
            len(doc["images"]) <= themes.MAX_ART, "Invalid theme")
    keys = []
    for name in doc["images"]:
        require(re.fullmatch(r"Images/[a-f0-9]{64}\.(jpg|png|gif|webp)", name)
                and z.getinfo(name).file_size <= 48 * 1024**2, "Invalid theme image")
        raw = z.read(name)
        digest = sha(raw)
        fmt = name.rsplit(".", 1)[1]
        size = image_dimensions(raw)
        require(Path(name).stem == digest and size and 0 < size[0] * size[1] <= 100000000,
                "Theme image failed verification")
        ref = {"sha256": digest, "format": fmt, "portable": True}
        key = sha(dump(ref).encode())
        set_setting(c, "theme.art." + key, ref)
        c.execute("CREATE TABLE IF NOT EXISTS theme_images (digest TEXT PRIMARY KEY, content BLOB NOT NULL)")
        c.execute("INSERT OR IGNORE INTO theme_images VALUES(?,?)", (digest, raw))
        keys.append(key)
        del raw
    item = themes.recipe({**themes.without_keys(doc["theme"]), **themes.references(keys)})
    require(item, "Invalid theme configuration")
    previous = preferences(c)
    for other in previous.get("custom_themes", []):
        if themes.without_keys(other) == themes.without_keys(item) and [
            themes.image_reference(c, key)["sha256"] for key in themes.image_keys(other)
        ] == [themes.image_reference(c, key)["sha256"] for key in keys]:
            return other["name"]
    set_setting(c, "preferences", themes.update(c, previous, {"save_theme": item}))
    return item["name"]


@router.post("/import")
def import_portable(p: dict):
    kind = p.get("kind")
    require(kind in ("theme", "preferences"), "Invalid import type")
    path = native_host.call("file")
    if not path:
        return {"cancelled": True}
    try:
        if kind == "theme":
            with zipfile.ZipFile(path) as z, db(True) as c:
                return {"imported": _read_theme(c, z)}
        from .api import set_prefs
        require(Path(path).stat().st_size < 16384, "Invalid settings")
        values = json.loads(Path(path).read_bytes())
        require(isinstance(values, dict) and values and set(values) <= PORTABLE, "Invalid settings")
        set_prefs(values)
        return {"imported": "Preferences"}
    except (OSError, ValueError, TypeError, AttributeError, KeyError, RuntimeError, zipfile.BadZipFile) as e:
        raise AtlasError("Import failed. Check the selected file.") from e


@router.post("/export")
def export_portable(p: dict):
    kind = p.get("kind")
    require(kind in ("theme", "preferences", "chats", "notes"), "Invalid export type")
    dest = _save("Atlas " + kind, "json" if kind == "preferences" else "zip")
    if not dest:
        return {"cancelled": True}
    with db() as c, atomic_writer(dest, mode=0o600, create_parents=False) as output:
        if kind == "preferences":
            prefs = {"theme": "light", "icon_size": 100, "pdf_paper": "auto", **preferences(c)}
            output.write(dump({k: v for k, v in prefs.items() if k in PORTABLE}).encode())
        else:
            with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as z:
                if kind == "theme":
                    _theme_pack(c, z, p.get("id"))
                elif kind == "chats":
                    for cid, title, workspace in c.execute("SELECT id,title,workspace FROM conversations"):
                        module = {"literature": "Literature", "research": "Research", "learning": "Explore",
                                  "writing": "Writing"}.get(workspace, "Other")
                        key = re.sub("[^a-zA-Z0-9_-]", "-", cid)
                        with z.open(module + "/" + key + ".md", "w", force_zip64=True) as md:
                            md.write(("# " + title + "\n").encode())
                            for prompt, answer in c.execute("SELECT prompt,answer FROM runs WHERE conversation=? ORDER BY created", (cid,)):
                                md.write(("\n## User\n\n" + prompt + "\n\n## Assistant\n\n" + (answer or "") + "\n").encode())
                else:
                    from .storage_projects import project_files
                    for path in project_files(data_path("notes"), portable=True):
                        z.write(path, path.relative_to(data_dir()).as_posix())
    return {"saved": str(dest)}
