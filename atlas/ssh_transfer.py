"""Chunked copies between two open roots. Embedded verbatim in the SSH helper."""
import base64
import ctypes
import hashlib
import os
from pathlib import Path
import shutil
import stat
import sys
import tempfile


_CHUNK = 512 * 1024
_SKIP = {".git", ".venv", "venv", ".ds_store", "node_modules", "__pycache__", ".atlas", ".atlas-trash"}


def _guard(ok, message="Invalid transfer path"):
    if not ok:
        raise ValueError(message)


def _name(value):
    _guard(isinstance(value, str) and value not in ("", ".", "..") and
           not any(ord(ch) < 32 or ch in "/\\" for ch in value))
    if os.name == "nt":
        _guard(windows_relative(value))
    _guard(value.casefold() not in _SKIP and not value.startswith(".atlas-transfer-"))
    return value


def _redirect(path):
    info = path.lstat()
    return stat.S_ISLNK(info.st_mode) or getattr(info, "st_reparse_tag", 0) == 0xA0000003


def _identity(path):
    info = path.lstat()
    _guard(not _redirect(path) and path.resolve() == path, "File links cannot be transferred")
    return info.st_dev, info.st_ino


def _stamp(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


def _packets(root, path, skipped):
    # Only regular files and directories, never devices, FIFOs or links.
    key = "" if root == path else path.relative_to(root).as_posix()
    _identity(path)
    info = path.stat()
    if stat.S_ISDIR(info.st_mode):
        yield {"kind": "directory", "key": key}
        with os.scandir(path) as entries:
            for entry in entries:
                if entry.name.casefold() in _SKIP or entry.name.startswith(".atlas-transfer-"):
                    skipped[0] += 1
                    continue
                yield from _packets(root, path / _name(entry.name), skipped)
        _guard(_stamp(path.stat()) == _stamp(info), "Source changed during transfer")
        return
    _guard(stat.S_ISREG(info.st_mode), "Only files and folders can be transferred")
    digest = hashlib.sha256()
    with path.open("rb") as source:
        _guard(_stamp(os.fstat(source.fileno())) == _stamp(info), "Source changed during transfer")
        yield {"kind": "file", "key": key, "size": info.st_size, "executable": bool(info.st_mode & 0o100)}
        for block in iter(lambda: source.read(_CHUNK), b""):
            digest.update(block)
            yield {"kind": "block", "data": base64.b64encode(block).decode("ascii")}
        _guard(_stamp(os.fstat(source.fileno())) == _stamp(info) == _stamp(path.stat()),
               "Source changed during transfer")
    yield {"kind": "end", "digest": digest.hexdigest()}


def _batches(source):
    batch, size, skipped = [], 0, [0]
    for packet in _packets(source, source, skipped):
        batch.append(packet)
        size += len(packet.get("data", "")) + len(packet.get("key", "")) + 96
        if size >= _CHUNK or len(batch) >= 128:
            yield {"frames": batch}
            batch, size = [], 0
    yield {"frames": batch, "done": True, "skipped": skipped[0]}


def _publish(src, dest):
    # An item arriving from Finder or another session during the transfer
    # must win the race. Never use replace() for the final publication.
    if sys.platform.startswith("linux") or sys.platform == "darwin":
        libc = ctypes.CDLL(None, use_errno=True)
        if sys.platform == "darwin":
            status = libc.renamex_np(os.fsencode(src), os.fsencode(dest), 4)
        else:
            status = libc.renameat2(-100, os.fsencode(src), -100, os.fsencode(dest), 1)
        if status:
            number = ctypes.get_errno()
            raise OSError(number, os.strerror(number), str(dest))
    elif os.name == "nt":
        src.rename(dest)
    else:
        raise ValueError("Exclusive rename is unavailable")


class TransferEndpoint:
    """One in-flight copy per workspace. The destination is picked by the user."""
    def __init__(self):
        self.reader = self.stream = self.stage = None

    @property
    def active(self):
        return self.reader is not None or self.stage is not None

    def close(self):
        if self.reader is not None:
            self.reader.close()
            self.reader = None
        if self.stream is not None:
            self.stream.close()
            self.stream = None
        if self.stage is not None:
            try:
                if _identity(self.stage) == self.stage_id:
                    shutil.rmtree(self.stage)
            except (OSError, ValueError):
                pass
            self.stage = None

    def start(self, destination):
        _name(destination.name)
        _guard(not os.path.lexists(destination), "Destination already exists")
        self.parent_id = _identity(destination.parent)
        self.destination = destination
        self.stage = Path(tempfile.mkdtemp(dir=destination.parent, prefix=".atlas-transfer-"))
        self.stage_id = _identity(self.stage)
        self.files = self.total = 0

    def accept(self, batch):
        _guard(self.stage is not None and _identity(self.stage) == self.stage_id, "Destination changed")
        root = self.stage / "item"
        for event in batch["frames"]:
            kind = event["kind"]
            if kind in ("directory", "file"):
                _guard(self.stream is None)
                parts = [_name(n) for n in event["key"].split("/")] if event["key"] else []
                path = root.joinpath(*parts)
                _guard(path.resolve() == path)
                if kind == "directory":
                    path.mkdir(mode=0o700)
                else:
                    self.stream = path.open("xb")
                    self.size = event["size"]
                    self.digest = hashlib.sha256()
                    self.executable = event.get("executable") is True
            elif kind == "block":
                _guard(self.stream is not None)
                raw = base64.b64decode(event["data"], validate=True)
                _guard(len(raw) <= _CHUNK and self.stream.tell() + len(raw) <= self.size)
                self.digest.update(raw)
                self.stream.write(raw)
                self.total += len(raw)
            elif kind == "end":
                _guard(self.stream is not None and self.stream.tell() == self.size
                       and self.digest.hexdigest() == event["digest"], "Transfer verification failed")
                if self.executable and os.name != "nt":
                    os.fchmod(self.stream.fileno(), 0o700)
                self.stream.close()
                self.stream = None
                self.files += 1
            else:
                raise ValueError("Invalid transfer packet")
        return {"bytes": self.total, "files": self.files}

    def finish(self):
        _guard(self.stream is None and self.stage is not None and _identity(self.stage) == self.stage_id
               and _identity(self.destination.parent) == self.parent_id, "Destination changed")
        try:
            _publish(self.stage / "item", self.destination)
        except FileExistsError:
            raise ValueError("Destination already exists") from None
        self.close()

    def dispatch(self, req, resolve):
        op = req["action"]
        if op in ("send", "receive"):
            _guard(not self.active, "Transfer in progress")
            path = resolve(req["path"])
            if op == "send":
                self.reader = _batches(path)
            else:
                self.start(path)
        elif op == "next":
            return next(self.reader)
        elif op == "write":
            return self.accept(req["batch"])
        elif op == "finish":
            self.finish()
        elif op == "cancel":
            self.close()
        else:
            raise ValueError("Unknown transfer action")
        return {}
