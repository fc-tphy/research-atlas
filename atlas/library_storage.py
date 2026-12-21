"""On-demand library inventory, incremental originals export and idle WAL housekeeping."""
import csv
import fcntl
import hashlib
import io
import json
import tempfile
import os
from pathlib import Path
import re
import sqlite3
import stat
import threading
from contextlib import closing
from datetime import datetime

from fastapi import APIRouter
from fastapi.responses import StreamingResponse

from .store import AtlasError, atomic_writer, data_dir, data_path, db, file_sha, require

# Never put a scan, verification, native panel or copy inside a writer transaction.
router = APIRouter(prefix="/api/v1/storage")
ORIGINALS = """SELECT a.id, a.filename, a.size, a.sha, a.rel, a.state, v.work, v.label, o.title
               FROM assets a JOIN versions v ON v.id=a.version JOIN objects o ON o.id=v.work
               WHERE o.deleted=0"""
WAL = re.compile(r"(?:logs|state|thread_history|turn_metadata|queue|memories)_\d+\.sqlite-wal")
GROUPS = {
    "assets": "originals", "notes": "notes", "projects": "projects", "builds": "projects",
    "workspace-files": "projects", "extracted": "database", "indexes": "database",
    "runtime": "runtime", "cache": "cache", "backups": "backups",
}
_active = threading.Lock()


def _measure(folder, category, totals):
    try:
        with os.scandir(folder) as entries:
            for entry in entries:
                try:
                    if entry.is_symlink():
                        continue
                    group = category
                    if group is None:
                        group = ("database" if entry.name.startswith("atlas.sqlite")
                                 else GROUPS.get(entry.name, "other"))
                    elif group == "runtime" and entry.name == "cli":
                        group = "cli"
                    if entry.is_dir(follow_symlinks=False):
                        _measure(entry.path, group, totals)
                    elif entry.is_file(follow_symlinks=False):
                        size = entry.stat(follow_symlinks=False).st_size
                        if group == "cli" and WAL.fullmatch(entry.name):
                            group = "cli_wal"
                        totals[group] = totals.get(group, 0) + size
                except FileNotFoundError:
                    pass  # a temporary file can disappear during the scan
    except FileNotFoundError:
        pass


@router.get("")
def overview():
    root = data_dir()
    sizes = {}
    _measure(root, None, sizes)
    with db() as c:
        works = c.execute("SELECT count(*) FROM objects WHERE kind='work' AND deleted=0").fetchone()[0]
        assets = dict(c.execute("""SELECT count(*) AS originals,coalesce(sum(n),0) AS links,
                     coalesce(sum((n-1)*bytes),0) AS shared FROM
                     (SELECT rel,count(*) AS n,max(size) AS bytes FROM (""" + ORIGINALS + """) GROUP BY rel)""").fetchone())
        from .storage_admin import details
        extra = details(c, sizes)
    return {"root": str(root), "sizes": sizes, "total": sum(sizes.values()), "works": works, **assets, **extra}


@router.get("/originals")
def originals(q: str = "", offset: int = 0):
    require(0 <= offset and len(q) <= 512, "Invalid search")
    with db() as c:
        rows = c.execute(ORIGINALS + """
            AND (instr(lower(o.title),lower(?)) OR instr(lower(a.filename),lower(?))
                 OR instr(a.sha,lower(?)))
            ORDER BY a.size DESC,a.id LIMIT 26 OFFSET ?""", (q, q, q, offset)).fetchall()
    return {"items": [dict(row) for row in rows[:25]], "more": len(rows) > 25}


@router.post("/open")
def open_location(p: dict):
    from .desktop import open_folder, reveal_file
    target = p.get("target")
    if target == "original":
        with db() as c:
            item = c.execute(ORIGINALS + " AND a.id=?", (p["id"],)).fetchone()
        require(item, "Unknown attachment", 404)
        path = data_path(item["rel"])
        require(path.is_file(), "Original unavailable", 404)
        reveal_file(path)
    else:
        require(target in ("library", "backups", "assets", "notes", "workspace-files", "projects", "runtime/cli", "cache"), "Unknown folder")
        open_folder(data_dir() if target == "library" else data_path(target))
    return {}


def _safe_cell(value):
    text = str(value)
    return "'" + text if text.lstrip().startswith(("=", "+", "-", "@")) else text


def inventory(rows):
    buffer = io.StringIO(newline="")
    writer = csv.writer(buffer)
    buffer.write("\ufeff")
    writer.writerow(["Title", "Version", "Filename", "Bytes", "SHA-256", "Path", "Work ID", "Asset ID"])
    for row in rows:
        writer.writerow([_safe_cell(row[key]) for key in (
            "title", "label", "filename", "size", "sha", "rel", "work", "id")])
        if buffer.tell() > 65536:
            yield buffer.getvalue().encode()
            buffer.seek(0)
            buffer.truncate()
    if buffer.tell():
        yield buffer.getvalue().encode()


@router.get("/inventory.csv")
def index_file():
    db_url = data_path("atlas.sqlite").as_uri() + "?mode=ro"
    def stream():
        # Each chunk can be resumed on a different ASGI worker. This one
        # read-only connection belongs to a single sequential generator.
        with closing(sqlite3.connect(db_url, uri=True, check_same_thread=False)) as c:
            c.row_factory = sqlite3.Row
            yield from inventory(c.execute(ORIGINALS + " ORDER BY o.title,a.id"))
    return StreamingResponse(stream(), media_type="text/csv",
                             headers={"Content-Disposition": 'attachment; filename="Library.csv"'})


def _folder(parent, name):
    p = parent / name
    require(not p.is_symlink(), "Choose a backup folder without symbolic links")
    p.mkdir(mode=0o700, exist_ok=True)
    require(p.is_dir() and p.resolve() == p, "Invalid backup folder")
    return p


def copy_originals(parent):
    """Archive immutable files once per digest. Publish a fresh index only after verification."""
    parent = Path(parent).resolve(strict=True)
    require(not parent.is_relative_to(data_dir()), "Choose a destination outside this library")
    # Snapshot only metadata. A slow external disk should neither pin the
    # library WAL for the whole copy nor require all titles in memory.
    with tempfile.SpooledTemporaryFile(max_size=1024**2, dir=data_path("cache")) as snapshot:
        with db() as c:
            library = c.execute("SELECT id FROM catalog_info").fetchone()[0]
            for row in c.execute(ORIGINALS + " ORDER BY a.sha,o.title,a.id"):
                snapshot.write((json.dumps(dict(row), ensure_ascii=False) + "\n").encode())
        snapshot.seek(0)
        return _copy_snapshot(parent, library, (json.loads(line) for line in snapshot))


def _copy_snapshot(parent, library, rows):
    root = _folder(parent, "Atlas Originals - " + hashlib.sha256(library.encode()).hexdigest()[:12])
    require(not root.is_relative_to(data_dir()), "Choose a destination outside this library")
    copied = reused = size = 0

    def copy_rows():
        nonlocal copied, reused, size
        previous = prefix = None
        for row in rows:
            digest = row["sha"]
            require(re.fullmatch("[0-9a-f]{64}", digest), "Invalid attachment digest")
            if digest == previous:
                row["rel"] = relative
                yield row
                continue
            if prefix != digest[:2]:
                prefix = digest[:2]
                folder = _folder(root, prefix)
                index = {m[1]: p for p in folder.iterdir()
                         if (m := re.search(r" -- ([a-f0-9]{64})\.[a-z0-9]{1,10}$", p.name))}
            dest = index.get(digest)
            if dest:
                require(not dest.is_symlink() and dest.is_file() and file_sha(dest) == digest,
                        "Existing backup failed verification: " + dest.name, 409)
                reused += 1
            else:
                src = data_path(row["rel"])
                require(src.is_file(), "Missing original: " + row["filename"], 409)
                title = re.sub(r'[\x00-\x1f/\\:*?"<>|]', " ", row["title"]).strip(" .") or "Paper"
                title = title.encode()[:132].decode(errors="ignore")
                suffix = Path(row["filename"]).suffix.lower()
                suffix = suffix if suffix in (".pdf", ".jpg", ".png", ".txt", ".tex", ".md", ".bib", ".epub") else ".bin"
                dest = folder / (title + " -- " + digest + suffix)
                require(not os.path.lexists(dest), "Backup destination occupied", 409)
                hasher = hashlib.sha256()
                with src.open("rb") as source, atomic_writer(dest, mode=0o600, create_parents=False) as out:
                    while chunk := source.read(256 * 1024):
                        hasher.update(chunk)
                        out.write(chunk)
                    require(hasher.hexdigest() == digest, "Original changed: " + row["filename"], 409)
                require(file_sha(dest) == digest, "Copy failed verification: " + dest.name, 409)
                copied += 1
                size += dest.stat().st_size
            previous = digest
            relative = row["rel"] = dest.relative_to(root).as_posix()
            yield row
    catalog = root / datetime.now().strftime("Library-%Y-%m-%d-%H%M%S-%f.csv")
    with atomic_writer(catalog, mode=0o600, create_parents=False) as out:
        for chunk in inventory(copy_rows()):
            out.write(chunk)
    return {"copied": copied, "reused": reused, "bytes": size, "catalog": str(catalog)}


@router.post("/originals")
def incremental():
    from .research_api import select_local_folder
    pick = select_local_folder()
    if pick.get("cancelled"):
        return {"cancelled": True}
    require(_active.acquire(blocking=False), "An originals backup is already running", 409)
    try:
        return copy_originals(pick["path"])
    except OSError as error:
        raise AtlasError(str(error), 409) from error
    finally:
        _active.release()


@router.post("/verify")
def verify_backup(p: dict):
    from .archives import verify
    import zipfile
    ident = p.get("id", "")
    require(re.fullmatch("export_[0-9a-f]{20}", ident), "Invalid backup")
    path = data_path("backups/" + ident + ".zip")
    try:
        m = verify(path)
    except (OSError, ValueError, KeyError, zipfile.BadZipFile, RuntimeError, TypeError) as exc:
        raise AtlasError("Backup failed verification", 409) from exc
    return {"files": len(m["files"]), "missing": len(m.get("missing_assets", [])),
            "mode": m["mode"], "created": m.get("created")}


def _regular(path):
    try:
        info = path.lstat()
        return stat.S_ISREG(info.st_mode) and info.st_nlink == 1
    except OSError:
        return False


def _checkpoint(folder):
    # No file deletion or truncation by Atlas. SQLite merges committed WAL frames
    # itself. Keep existing threads, prompts, log records and recovery state.
    result = {"checked": 0, "skipped": 0, "released": 0}
    if folder.is_symlink() or not folder.is_dir():
        return result
    try:
        candidates = [p for p in folder.iterdir() if WAL.fullmatch(p.name) and _regular(p) and p.stat().st_size]
        if not candidates:
            return result
        fd = os.open(folder / "atlas-process.lock", os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if os.path.lexists(folder / "auth.json"):
                result["skipped"] += len(candidates)
                return result
            for wal in candidates:
                main = wal.with_name(wal.name[:-4])
                peers = [main, wal, wal.with_name(main.name + "-shm"), wal.with_name(main.name + "-journal")]
                try:
                    if not _regular(main) or not _regular(wal) or any(
                        os.path.lexists(f) and not _regular(f) for f in peers
                    ):
                        result["skipped"] += 1
                        continue
                    before = sum(f.stat().st_size for f in peers if f.exists())
                    with closing(sqlite3.connect(main.as_uri()+"?mode=rw", uri=True, timeout=0)) as c:
                        c.execute("PRAGMA trusted_schema=OFF")
                        status = c.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
                    if status[0]:
                        result["skipped"] += 1
                    else:
                        result["checked"] += 1
                        result["released"] += max(0, before - sum(f.stat().st_size for f in peers if f.exists()))
                except (OSError, sqlite3.Error):
                    result["skipped"] += 1
    except OSError:
        result["skipped"] += 1
    return result


@router.post("/compact")
def compact():
    total = {"checked": 0, "skipped": 0, "released": 0}
    root = data_path("runtime/cli")
    if root.is_dir():
        for folder in root.iterdir():
            for k, v in _checkpoint(folder).items():
                total[k] += v
    return total


_pending = set()
_schedule_lock = threading.Lock()


def schedule_checkpoint(folder):
    # Idle connections are parked, not closed. Perform disk work only after
    # the CLI exits, in a single short-lived thread shared by the worker.
    def drain():
        while True:
            with _schedule_lock:
                if not _pending:
                    return
                item = next(iter(_pending))
            try:
                from .storage_backups import plan
                if plan()["compact"]:
                    _checkpoint(item)
            except (ValueError, OSError):
                pass
            with _schedule_lock:
                _pending.discard(item)

    with _schedule_lock:
        idle = not _pending
        _pending.add(folder)
        if idle:
            threading.Thread(target=drain, daemon=True, name="atlas-wal").start()
