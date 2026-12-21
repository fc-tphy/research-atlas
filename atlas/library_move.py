"""Offline desktop operations. Invoked by the Mac launcher, never with HTTP paths."""
import fcntl
import json
import os
from pathlib import Path
import shutil
import sqlite3
import tempfile
from contextlib import closing

from .store import atomic, file_sha, require, sha, set_setting, within


def rebase_research(c, before, after):
    """Only app-owned research directories move with a library. Never rewrite user text."""
    for key, value in c.execute("SELECT key,value FROM settings WHERE key GLOB 'research.project.*'").fetchall():
        b = json.loads(value)
        if not b or not b.get("root"):
            continue
        old = Path(b["root"])
        if not old.is_relative_to(before / "workspace-files/research"):
            continue
        new = after / old.relative_to(before)
        previous = sha(str(old).encode())
        b.update(root=str(new), folder_key=b.get("folder_key") or previous)
        set_setting(c, key, b)
        c.execute("DELETE FROM settings WHERE key=?", ("research.location." + previous,))
        set_setting(c, "research.location." + sha(str(new).encode()), key.split(".")[-1])


def _clone(src, dst):
    """One streaming copy and a second independent read of the destination."""
    import hashlib

    digest = hashlib.sha256()
    with src.open("rb") as source, dst.open("xb") as out:
        initial = os.fstat(source.fileno())
        for block in iter(lambda: source.read(1024 * 1024), b""):
            out.write(block)
            digest.update(block)
        out.flush()
        os.fsync(out.fileno())
    final = src.stat()
    require((initial.st_ino, initial.st_size, initial.st_mtime_ns) ==
            (final.st_ino, final.st_size, final.st_mtime_ns)
            and file_sha(dst) == digest.hexdigest(), "A file changed during migration")
    shutil.copystat(src, dst)


def copy_library(source, target, port=None):
    """Stage on the destination disk. Publish only a fully verified library."""
    source = source.resolve(strict=True)
    require(target.is_absolute() and target.parent.resolve(strict=True) == target.parent and
            target.name not in ("", ".", "..") and not os.path.lexists(target) and
            not target.is_relative_to(source), "Choose a new location outside the current library")
    require((source / "atlas.sqlite").is_file() and not (source / "atlas.sqlite").is_symlink(),
            "Missing database")
    with (source / "runtime/service.lock").open("a") as lock, \
            (source / "runtime/backup.lock").open("a") as backup:
        for stream in (lock, backup):
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with tempfile.TemporaryDirectory(prefix=".atlas-copy-", dir=target.parent) as tmp:
            stage = Path(tmp) / "library"
            stage.mkdir(mode=0o700)
            for folder, dirs, filenames in os.walk(source, onerror=_raise):
                root = Path(folder)
                rel = root.relative_to(source)
                if root == source and ".runtime" in dirs:
                    dirs.remove(".runtime")
                destination = stage / rel
                for name in dirs + filenames:
                    entry = root / name
                    if entry.is_symlink():
                        # Never dereference or copy a link to an external login or file.
                        if entry.name == "auth.json" and rel.parts[:2] == ("runtime", "cli"):
                            continue
                        raise ValueError("Symbolic link in library: " + str(rel / name))
                    if name in dirs:
                        (destination / name).mkdir(mode=0o700)
                    elif entry.is_file() and not (root == source and name == "atlas.sqlite-shm"):
                        _clone(entry, destination / name)
            with closing(sqlite3.connect(stage / "atlas.sqlite")) as c, c:
                require(c.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
                        and not c.execute("PRAGMA foreign_key_check").fetchone(), "Library verification failed")
                rebase_research(c, source, target)
                c.execute("DELETE FROM settings WHERE key GLOB 'research.folder.*' OR key GLOB 'writing.parent.*' OR key GLOB 'explore.parent.*'")
            if port and 1024 <= port <= 65535:
                name = "control-" + sha(str(target).encode())[:14] + ".port"
                atomic(within(stage, ".runtime/" + name), str(port).encode(), mode=0o600)
            require(not os.path.lexists(target), "Destination exists")
            os.rename(stage, target)


def _raise(exc):
    raise exc
