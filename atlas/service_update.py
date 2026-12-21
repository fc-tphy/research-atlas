"""Replace the local HTTP service on its original port while current model calls finish."""

import errno
import fcntl
import http.client
import json
import os
import signal
import socket
import threading
import time

import psutil

from . import control
from .store import AtlasError, data_dir, db, require


def _active_stream(port, run, cursor):
    # Keep observing this actual run on the old HTTP server. Uvicorn releases its
    # listening port during graceful shutdown while finishing existing SSE streams.
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.request("GET", f"/api/v1/agent-runs/{run}/stream?after={cursor}")
        response = conn.getresponse()
        require(response.status == 200 and
                response.getheader("Content-Type", "").startswith("text/event-stream"),
                "Cannot follow the active run on the previous service")
        conn.sock.settimeout(None)
    except BaseException:
        conn.close()
        raise
    return conn, response


def _finish_stream(conn, response):
    try:
        while response.read(65536):
            pass
    except (OSError, http.client.HTTPException):
        pass
    finally:
        conn.close()


def _service_children(pid, worker):
    """Live sessions besides the scheduler, shared by reload and desktop quit."""
    try:
        children = psutil.Process(pid).children()
    except (psutil.NoSuchProcess, psutil.AccessDenied) as exc:
        raise AtlasError("Cannot verify the current Atlas service. Retry the update.") from exc
    require(any(child.pid == worker for child in children),
            "The Atlas worker changed. Retry the update.")
    sessions = []
    for child in children:
        if child.pid == worker:
            continue
        try:
            if child.status() == psutil.STATUS_ZOMBIE:
                continue
            name = child.name()
            if name.lower() in {"sh", "zsh", "bash", "fish", "dash", "ksh", "tcsh", "csh"}:
                kind = "terminal"
            else:
                args = child.cmdline()
                if any("ipykernel" in arg.lower() for arg in args) or "kernel" in name.lower():
                    kind = "notebook kernel"
                elif "-i" in args:
                    kind = "terminal"
                else:
                    kind = "process"
        except psutil.NoSuchProcess:
            continue
        except psutil.AccessDenied:
            name, kind = "unidentified", "process"
        sessions.append((kind, name, child.pid))
    return sessions


def _check_service_children(pid, worker):
    """A live session belongs to the predecessor until its owner ends it."""
    sessions = []
    hints = {}
    for kind, name, child_pid in _service_children(pid, worker):
        sessions.append(f"{kind} {name} (PID {child_pid})")
        if kind == "terminal":
            hints[kind] = "In Research > Terminal, choose Kill terminal (trash icon)."
        elif kind == "notebook kernel":
            hints[kind] = "In the notebook's Run options, choose Shut down kernel."
    if sessions:
        details = "Reload is waiting for " + ", ".join(sessions) + "."
        raise AtlasError(" ".join([details, *hints.values()]))


def replace(port):
    from . import api

    current_generation, old = control.active_control("status")
    generation = current_generation + 1
    require(old["port"] == port and old["data"] == str(data_dir().relative_to(control.ROOT)),
            "The active workspace changed during the update")
    request = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        request.request("GET", "/api/v1/bootstrap")
        response = request.getresponse()
        require(response.status == 200, "Cannot verify the current workspace")
        boot = json.load(response)
    finally:
        request.close()
    with db() as c:
        require(boot["library_id"] == c.execute("SELECT id FROM catalog_info").fetchone()[0],
                "The workspace library changed")

    # Bind a successor only for this loopback port and this managed library.
    incoming = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    incoming.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    gate = control.gate_path(generation).open("a")
    streams = []
    with incoming, gate:
        try:
            fcntl.flock(gate, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as e:
            raise AtlasError("A workspace update is already in progress") from e
        with db(True) as c:
            current = control.control("status")
            require(current["pid"] == old["pid"] and current["worker"] == old["worker"],
                    "The active service changed during the update")
            _check_service_children(old["pid"], old["worker"])
            active = c.execute(
                "SELECT j.kind,r.id,r.status,coalesce((SELECT max(cursor) FROM events WHERE run=r.id),0) "
                "FROM jobs j LEFT JOIN runs r ON j.kind='agent' AND r.id=json_extract(j.payload,'$.run') "
                "WHERE j.status='running'"
            ).fetchall()
            require(all(kind == "agent" and run and status in ("running", "waiting")
                        for kind, run, status, _ in active),
                    "A file or background operation is still completing")
            try:
                for _, run, _, cursor in active:
                    streams.append(_active_stream(port, run, max(0, cursor - 1)))
                os.kill(old["worker"], signal.SIGINT)
            except BaseException:
                for connection, _ in streams:
                    connection.close()
                raise
        for pair in streams:
            threading.Thread(target=_finish_stream, args=pair, daemon=True).start()
        control.control("stop")
        while True:
            try:
                incoming.bind(("127.0.0.1", port))
                break
            except OSError as e:
                if e.errno != errno.EADDRINUSE:
                    raise
                time.sleep(0.04)
        incoming.listen(128)
        incoming.setblocking(False)
        # Open pages can still save with their existing same-origin token.
        api.csrf = boot["token"]
        control.serve(port, incoming=incoming, worker_gate=gate, generation=generation)
