"""Ephemeral per-action progress. No filenames, file contents or history writes."""
import json
import threading
import time
from contextlib import contextmanager

from .store import AtlasError, db, require

_lock = threading.Lock()
_active = {}


def status(run):
    with _lock:
        return [value.copy() for value in _active.values() if value["run"] == run]


def _update(run, ident, phase, done=0, total=0, index=1, count=1):
    require(phase in ("prepare", "upload", "download", "end"), "Invalid transfer")
    with _lock:
        current = _active.get(ident, {})
        if current and current["run"] != run:
            return False
        if phase == "end":
            _active.pop(ident, None)
            return True
        if current.get("cancelled"):
            return False
        _active[ident] = dict(run=run, id=ident, phase=phase, done=done, total=total, index=index, count=count)
        return True


def worker_progress(c, run, resource):
    args = json.loads(resource.partition(":")[2])
    ident = args[0]
    require(c.execute("SELECT 1 FROM approvals WHERE run=? AND id=?", (run, ident)).fetchone(),
            "Invalid transfer", 403)
    return {"active": _update(run, *args)}


def native_progress(message):
    ident = message.get("ticket")
    with _lock:
        row = _active.get(ident)
        if row and row.get("desktop") and message.get("phase") in ("prepare", "download"):
            row.update({key: message[key] for key in ("phase", "done", "total", "index", "count")})


def cancel(ident):
    with _lock:
        row = _active.get(ident)
        if not row or row.get("cancelled"):
            return {"cancelled": False}
        row["cancelled"] = True
    if row.get("desktop"):
        from .native_host import call
        call("siteAccount", op="cancelTransfer", ticket=ident)
    return {"cancelled": True}


@contextmanager
def desktop(run, ident):
    stop = threading.Event()
    with _lock:
        _active[ident] = dict(id=ident, run=run, phase="prepare", done=0, total=0, index=1, count=1, desktop=True)

    def watch():
        while not stop.wait(1):
            with db() as c:
                alive = c.execute("SELECT 1 FROM runs WHERE id=? AND status IN ('running','waiting','queued')",
                                  (run,)).fetchone()
            if not alive:
                try:
                    cancel(ident)
                except AtlasError:
                    pass
                return

    threading.Thread(target=watch, daemon=True).start()
    try:
        yield
    finally:
        stop.set()
        _update(run, ident, "end")


@contextmanager
def reporter(run, ident):
    from . import live_context
    last = 0
    latest = None

    def send(phase, done, total, index, count):
        args = [ident, phase, done, total, index, count]
        if live_context._parent:
            return live_context._from_parent({"run_id": run}, "transfer-update:" + json.dumps(args))["active"]
        return _update(run, *args)

    def report(phase=None, done=0, total=0, index=1, count=1):
        nonlocal latest, last
        if phase:
            latest = (phase, done, total, index, count)
        if latest and time.monotonic() - last >= .35:
            if not send(*latest):
                raise AtlasError("Transfer cancelled. Check the website before retrying.", 409)
            last = time.monotonic()

    try:
        yield report
    finally:
        if latest:
            try:
                send("end", 0, 0, 1, 1)
            except AtlasError:
                pass  # Owning run has already stopped.
