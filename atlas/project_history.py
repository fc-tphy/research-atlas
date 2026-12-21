"""Content-addressed revision data for projects opened from disk.

A selected folder is the storage boundary. Only the digest lives in the
library. Previous inline revisions and explicit portable exports remain readable.
"""

import os
import re
import sqlite3
from contextlib import closing, contextmanager
import zlib
from pathlib import Path

from .store import AtlasError, require, sha

MARKER = b"\0atlas-project-revision-v1\0"
SUBDIR = ".atlas/history"
LIMIT = 64 * 1024**2


def filename(digest):
    require(re.fullmatch("[0-9a-f]{64}", digest), "Invalid revision identifier", 409)
    return digest + ".z"


def unpack(raw, digest):
    require(raw, "Project revision unavailable. Check .atlas/history in this folder.", 409)
    try:
        parser = zlib.decompressobj()
        data = parser.decompress(raw, LIMIT + 1)
        require(parser.eof and not parser.unused_data and len(data) <= LIMIT and sha(data) == digest,
                "Project revision changed", 409)
        return data
    except zlib.error as exc:
        raise AtlasError("Unreadable project revision", 409) from exc


# New revisions share one compact, project-local object store. Old hash.z
# files remain immutable and readable. No migration on open or on read.
PACK = "versions.sqlite3"
SCHEMA = ("CREATE TABLE versions (id TEXT PRIMARY KEY, base TEXT, "
          "prefix INTEGER, suffix INTEGER, data BLOB NOT NULL) WITHOUT ROWID")
INLINE = b"\0atlas-zlib-v1\0"


def compact(raw):
    if len(raw) < 1024 or len(raw) > LIMIT:
        return raw
    packed = INLINE + zlib.compress(raw, 1)
    return packed if len(packed) < len(raw) * .9 else raw


def expand(value, digest):
    if value.startswith(INLINE) and sha(value) != digest:
        return unpack(value[len(INLINE):], digest)
    return value


@contextmanager
def versions(folder, write=False):
    """Only open our own store and never initialize an existing unrelated file."""
    path = folder / PACK
    require(folder.resolve() == folder, "History directory changed", 409)
    for suffix in ("", "-journal", "-wal", "-shm"):
        file = folder / (PACK + suffix)
        if os.path.lexists(file):
            require(not file.is_symlink() and file.is_file() and file.stat().st_nlink == 1,
                    "Invalid project history file", 409)
    new = write and not path.exists()
    if new:
        path.touch(mode=0o600, exist_ok=False)
    try:
        uri = path.as_uri() + ("?mode=rw" if write else "?mode=ro")
        with closing(sqlite3.connect(uri, uri=True)) as con, con:
            con.execute("PRAGMA trusted_schema=OFF")
            con.execute("PRAGMA temp_store=MEMORY")
            if new:
                con.execute("PRAGMA auto_vacuum=INCREMENTAL")
                con.execute(SCHEMA)
            else:
                require(con.execute("SELECT sql FROM sqlite_master LIMIT 2").fetchall() == [(SCHEMA,)],
                        "Unrecognized history store", 409)
            yield con
    except sqlite3.Error as exc:
        raise AtlasError("Cannot open project history. Check .atlas/history.", 409) from exc


def _bytes(con, key, *, base_only=False):
    row = con.execute("SELECT base,prefix,suffix,data FROM versions WHERE id=?", (key,)).fetchone()
    require(row is not None, "Project revision unavailable", 409)
    base, left, right, packed = row
    if not base:
        return unpack(packed, key)
    require(not base_only, "Invalid history base", 409)
    old = _bytes(con, base, base_only=True)
    require(type(left) == type(right) == int and min(left, right) >= 0 and left + right <= len(old),
            "Invalid history offsets", 409)
    try:
        parser = zlib.decompressobj()
        body = parser.decompress(packed, LIMIT - left - right + 1)
    except zlib.error as exc:
        raise AtlasError("Unreadable project revision", 409) from exc
    raw = old[:left] + body + old[len(old) - right:]
    require(parser.eof and not parser.unused_data and len(raw) <= LIMIT and sha(raw) == key,
            "Project revision changed", 409)
    return raw


def read(root, digest):
    from .exploration import directory, read_at

    folder = Path(root) / SUBDIR
    with directory(folder) as fd:
        old = read_at(fd, filename(digest), LIMIT + 1024**2)
        if old is not None:
            return unpack(old, digest)
        with versions(folder) as con:
            return _bytes(con, digest)


def _common(a, b, maximum, *, tail=False):
    # Skip equal blocks before a binary search. Edits near the end of a
    # long notebook should not need a Python loop over every character.
    start = 0
    while maximum - start >= 65536:
        i = start + 65536
        if (a[-i:len(a)-start] != b[-i:len(b)-start] if tail else a[start:i] != b[start:i]):
            maximum = i - 1
            break
        start = i
    while start < maximum:
        i = (start + maximum + 1) // 2
        if (a[-i:len(a)-start] == b[-i:len(b)-start] if tail else a[start:i] == b[start:i]):
            start = i
        else:
            maximum = i - 1
    return start


def _encode(con, raw, previous):
    # At most one hop to a full checkpoint, even after years of edits.
    if previous and 512 <= len(raw) <= 8 * 1024**2:
        row = con.execute("SELECT coalesce(base,id) FROM versions WHERE id=?", (previous,)).fetchone()
        if row:
            old = _bytes(con, row[0], base_only=True)
            limit = min(len(old), len(raw))
            left = _common(old, raw, limit)
            right = _common(old, raw, limit - left, tail=True)
            if left + right >= len(raw) * .7:
                return row[0], left, right, zlib.compress(raw[left:len(raw)-right], 1)
    return None, 0, 0, zlib.compress(raw, 1)


def save(c, root, raw, digest, previous=None):
    from . import journal
    from .exploration import directory, read_at

    require(len(raw) <= LIMIT, "File is too large", 413)
    folder = Path(root) / SUBDIR
    with directory(folder, True) as fd:
        old = read_at(fd, filename(digest), LIMIT + 1024**2)
        if old is not None:
            require(unpack(old, digest) == raw, "Project revision changed", 409)
            return
        with versions(folder, True) as con:
            if con.execute("SELECT 1 FROM versions WHERE id=?", (digest,)).fetchone():
                require(_bytes(con, digest) == raw, "Project revision changed", 409)
                return
            encoded = _encode(con, raw, previous)
            journal.record(c, {"history_root": str(root), "object": digest})
            con.execute("INSERT INTO versions VALUES(?,?,?,?,?)", (digest, *encoded))


def rollback(entry):
    from .exploration import directory, read_at

    folder = Path(entry["history_root"]) / SUBDIR
    with directory(folder) as fd:
        if entry.get("object"):
            key = entry["object"]
            with versions(folder, True) as con:
                if con.execute("SELECT 1 FROM versions WHERE id=?", (key,)).fetchone():
                    _bytes(con, key)
                    con.execute("DELETE FROM versions WHERE id=? AND NOT EXISTS "
                                "(SELECT 1 FROM versions WHERE base=?)", (key, key))
            return
        name = entry["file"]
        require(name == filename(name[:-2]), "Invalid history file", 409)
        data = read_at(fd, name, LIMIT + 1024**2)
        if data is not None:
            require(sha(data) == entry["after"], "Project revision changed", 409)
            os.unlink(name, dir_fd=fd)
