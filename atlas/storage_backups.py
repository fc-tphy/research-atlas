"""Local backup plans. Schedules and destination grants never travel in portable ZIPs."""
import json
import os
from pathlib import Path
import re
import threading
import time
import zipfile
from contextlib import contextmanager

from fastapi import APIRouter
from fastapi.responses import FileResponse

from . import archives
from .store import AtlasError, atomic, data_path, data_dir, db, dump, file_sha, require, sha, setting

router = APIRouter(prefix="/api/v1/storage")
_guard = threading.Lock()
_state = threading.Lock()
_PERIOD = {"daily": 86400, "weekly": 604800}
_ARCHIVE = re.compile(r"export_[a-f0-9]{20}\.zip")
_defaults = {"frequency": "off", "keep": 5, "external": False, "compact": True,
             "clean": False, "destination": "", "last": 0, "attempt": 0, "error": ""}


def busy():
    return _guard.locked()


@contextmanager
def operation():
    require(_guard.acquire(blocking=False), "Another storage operation is in progress", 409)
    try:
        yield
    finally:
        _guard.release()


def plan():
    path = data_path("runtime/storage-plan.json")
    return {**_defaults, **(json.loads(path.read_text()) if path.is_file() else {})}


def _save(**updates):
    with _state:
        data = {**plan(), **updates}
        atomic(data_path("runtime/storage-plan.json"), dump(data).encode(), mode=0o600)


def _destination(p):
    if not p.get("destination"):
        return data_path("backups")
    path = Path(p["destination"])
    try:
        info = path.stat()
        require(path.resolve() == path and path.is_dir() and
                [info.st_dev, info.st_ino] == p.get("identity") and
                not path.is_relative_to(data_dir()), "Backup folder is unavailable", 409)
    except OSError as e:
        raise AtlasError("Backup folder is unavailable", 409) from e
    return path


def _outside_projects(path):
    from .storage_projects import project_rows
    with db() as c:
        for row in project_rows(c):
            if row["external"] and not row["detached"]:
                require(not path.is_relative_to(row["path"]), "Choose a backup folder outside your projects")


@router.post("/plan")
def change_plan(p: dict):
    require(p and set(p) <= {"frequency", "keep", "external", "compact", "clean", "folder"}, "Invalid settings")
    for key in ("external", "compact", "clean"):
        require(key not in p or type(p[key]) is bool, "Invalid setting")
    require(p.get("frequency", "off") in ("off", "daily", "weekly")
            and p.get("keep", 5) in (0, 3, 5, 10, 20), "Invalid schedule")
    updates = dict(p)
    folder = updates.pop("folder", None)
    if folder == "choose":
        from .research_api import select_local_folder
        from .library_storage import _folder
        selected = select_local_folder()
        if selected.get("cancelled"):
            return selected
        parent = Path(selected["path"])
        require(not parent.is_relative_to(data_dir()), "Choose a folder outside your library")
        with db() as c:
            key = c.execute("SELECT id FROM catalog_info").fetchone()[0]
        directory = "Atlas Backups - " + sha(key.encode())[:12]
        _outside_projects(parent / directory)
        root = _folder(parent, directory)
        info = root.stat()
        updates.update(destination=str(root), identity=[info.st_dev, info.st_ino], last=0, attempt=0, error="")
    elif folder == "reset":
        updates.update(destination="", identity=None, last=0, attempt=0, error="")
    else:
        require(folder is None, "Invalid folder")
    with operation():
        _save(**updates)
    return {}


def _stamp(path):
    info = path.stat()
    return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns]


def _verified():
    path = data_path("runtime/verified-backups.json")
    return json.loads(path.read_text()) if path.is_file() else {}


def _record(path, *, scheduled=False, missing=0, digest=None):
    history = _verified()
    prior = history.get(path.name, {})
    info = _stamp(path)
    history[path.name] = {"stamp": info, "at": time.time(), "missing": missing,
                          "scheduled": scheduled or (prior.get("stamp") == info and prior.get("scheduled")),
                          "sha": digest or prior.get("sha")}
    atomic(data_path("runtime/verified-backups.json"), dump(history).encode(), mode=0o600)


def _prune(root, keep):
    if not keep:
        return
    candidates = []
    for name, rec in _verified().items():
        if not _ARCHIVE.fullmatch(name) or not rec.get("scheduled") or rec["missing"] or not rec.get("sha"):
            continue
        path = root / name
        if not path.is_symlink() and path.is_file() and rec["stamp"] == _stamp(path):
            candidates.append((rec["at"], path, rec))
    for _, path, rec in sorted(candidates, reverse=True)[keep:]:
        if file_sha(path) == rec["sha"] and not path.is_symlink() and _stamp(path) == rec["stamp"]:
            path.unlink()


def _entries(root, source, verified, originals):
    for path in root.glob("export_*.zip"):
        if not _ARCHIVE.fullmatch(path.name) or path.is_symlink() or not path.is_file():
            continue
        info = _stamp(path)
        check = verified.get(path.name, {})
        try:
            with zipfile.ZipFile(path) as z:
                require(z.getinfo("manifest.json").file_size <= 32 * 1024**2, "Invalid manifest")
                m = json.loads(z.read("manifest.json"))
                require(m.get("mode") in ("full", "metadata", "project"), "Unknown backup")
                require(isinstance(m.get("files"), dict), "Invalid manifest")
                entry = {"covered": sum(m["files"].get(rel) == digest for rel, digest in originals),
                         "mode": m["mode"], "created": float(m["created"]),
                         "scheduled": bool(m.get("scheduled")), "external": bool(m.get("external_projects")),
                         "missing": len(m.get("missing_assets", [])), "files": len(m["files"])}
        except (OSError, KeyError, ValueError, TypeError, AttributeError, RuntimeError, zipfile.BadZipFile, AtlasError):
            entry = {"mode": "damaged", "created": info[3] / 1e9}
        if info == check.get("failed"):
            entry["mode"] = "damaged"
        yield {**entry, "size": info[2], "id": path.stem, "source": source,
               "verified": check.get("at", 0) if entry["mode"] != "damaged" and info == check.get("stamp") else 0}


@router.get("/backups")
def backups():
    p = plan()
    history = _verified()
    from .library_storage import ORIGINALS
    with db() as c:
        originals = c.execute("SELECT DISTINCT rel,sha FROM (" + ORIGINALS + ")").fetchall()
    rows = list(_entries(data_path("backups"), "local", history, originals))
    offline = False
    if p["destination"]:
        try:
            rows.extend(_entries(_destination(p), "chosen", history, originals))
        except (AtlasError, OSError):
            offline = True
    return {"items": sorted(rows, key=lambda r: -r["created"]),
            "originals": len(originals), "plan": {k: p[k] for k in _defaults}, "offline": offline, "busy": busy(),
            "location": p["destination"] or str(data_path("backups"))}


def _archive(ident, source):
    require(_ARCHIVE.fullmatch(ident + ".zip") and source in ("local", "chosen"), "Invalid backup")
    folder = data_path("backups") if source == "local" else _destination(plan())
    path = folder / (ident + ".zip")
    require(path.is_file() and not path.is_symlink(), "Backup unavailable", 404)
    return path


@router.get("/backups/{source}/{ident}")
def download(source: str, ident: str):
    path = _archive(ident, source)
    return FileResponse(path, filename=path.name, media_type="application/zip")


@router.post("/backup")
def archive_action(p: dict):
    from .desktop import open_folder, reveal_file
    op = p.get("op")
    if op == "show":
        open_folder(_destination(plan()))
        return {}
    if op == "reveal":
        reveal_file(_archive(str(p.get("id")), p.get("source")))
        return {}
    with operation():
        if op == "verify":
            path = _archive(str(p.get("id")), p.get("source"))
            before = _stamp(path)
            try:
                result = archives.verify(path)
                require(before == _stamp(path), "Backup changed during verification")
            except (AtlasError, OSError, KeyError, ValueError, TypeError, AttributeError, RuntimeError, zipfile.BadZipFile) as e:
                history = _verified()
                history[path.name] = {"failed": before}
                atomic(data_path("runtime/verified-backups.json"), dump(history).encode(), mode=0o600)
                raise AtlasError("Backup failed verification", 409) from e
            count = len(result.get("missing_assets", []))
            _record(path, missing=count)
            return {"files": len(result["files"]), "missing": count}
        require(op == "now", "Invalid backup operation")
        return _full(plan())


def _full(p, *, scheduled=False):
    folder = _destination(p)
    if p["destination"]:
        _outside_projects(folder)
    result = archives.backup(destination=folder if p["destination"] else None,
                             external=p["external"], scheduled=scheduled)
    path = folder / result["filename"]
    missing = len(result["missing_assets"])
    _record(path, scheduled=scheduled, missing=missing, digest=result["sha256"])
    _save(attempt=time.time(), error="incomplete" if missing else "",
          **({} if missing else {"last": time.time()}))
    if scheduled and not missing:
        _prune(folder, p["keep"])
    return {"files": result["files"], "missing": missing, "saved": str(path)}


def due(p, stamp):
    return (p["frequency"] in _PERIOD and stamp - p["last"] >= _PERIOD[p["frequency"]]
            and stamp - p["attempt"] >= 3600)


def tick():
    p = plan()
    stamp = time.time()
    cleanup = p["clean"] and stamp - p.get("cleaned", 0) > 86400
    if busy() or not (cleanup or due(p, stamp)):
        return
    with db() as c:
        if (c.execute("SELECT 1 FROM jobs WHERE status='running' LIMIT 1").fetchone()
                or c.execute("SELECT 1 FROM runs WHERE status IN ('running','waiting') LIMIT 1").fetchone()):
            return
    with operation():
        p = plan()
        if cleanup and p["clean"]:
            from .storage_admin import clear_cache
            clear_cache(days=30)
            _save(cleaned=stamp)
        if due(p, stamp):
            try:
                _full(p, scheduled=True)
            except Exception:
                _save(attempt=stamp, error="failed")
                raise


@contextmanager
def scheduler():
    import asyncio
    import logging
    from . import task_retention
    async def loop():
        while True:
            await asyncio.sleep(60)
            try:
                if data_path("runtime/storage-plan.json").exists():
                    await asyncio.to_thread(tick)
            except Exception:
                logging.getLogger(__name__).exception("Storage maintenance skipped")
            try:
                await asyncio.to_thread(task_retention.tick)
            except Exception:
                logging.getLogger(__name__).exception("Task history maintenance skipped")
    task = asyncio.create_task(loop())
    try:
        yield
    finally:
        task.cancel()
