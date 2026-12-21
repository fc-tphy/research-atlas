"""Private duplex channel between a local Atlas server and its Mac window.

Only server code can request fixed native actions. The UI never supplies host
paths to a desktop renderer bridge. Receipt handling stays off the HTTP loop.
"""
import json
import os
import socket
import threading
import time
import uuid

from .store import AtlasError, PACKAGED, RESOURCES, db, dump, preferences

_lock = threading.Lock()
_host = None


def binary(name):
    if PACKAGED:
        return RESOURCES / "atlas-native" / name
    return None


def available():
    return _host is not None


def language_changed(language):
    host = _host
    if host is not None:
        try:
            host.send({"event": "language", "language": language})
        except OSError:
            pass


def call(action, **options):
    host = _host
    if host is None:
        raise AtlasError("Desktop window disconnected", 503)
    return host.call(action, options)


class Channel:
    def __init__(self, stream):
        self.stream = stream
        self.writer = threading.Lock()
        self.waiters = {}
        self.lock = threading.Lock()
        self.closed = False

    def send(self, message):
        with self.writer:
            self.stream.sendall((dump(message) + "\n").encode())

    def call(self, action, options):
        key = uuid.uuid4().hex
        signal = threading.Event()
        with self.lock:
            if self.closed:
                raise AtlasError("Desktop window disconnected", 503)
            self.waiters[key] = [signal, None]
        try:
            self.send({"id": key, "action": action, "options": options})
            signal.wait()
            row = self.waiters[key][1]
            if row is None or row.get("error"):
                raise AtlasError("Could not complete the desktop action", 503)
            return row.get("value")
        except OSError as exc:
            raise AtlasError("Desktop window disconnected", 503) from exc
        finally:
            with self.lock:
                self.waiters.pop(key, None)

    def receive(self, worker_pid, quit_service, owned):
        global _host
        prompted = quit = False
        try:
            with self.stream.makefile("rb") as incoming:
                for line in incoming:
                    reply = json.loads(line)
                    if reply.get("event") == "closing":
                        activity = _activity(worker_pid)
                        prompted = bool(activity)
                        self.send({"event": "activity", "busy": bool(activity),
                                   "owned": owned, "activity": activity})
                    elif reply.get("event") == "site-transfer":
                        from .site_transfers import native_progress
                        native_progress(reply)
                    elif reply.get("event") == "detach":
                        if owned and reply.get("quit") is True:
                            quit = True
                        break
                    else:
                        with self.lock:
                            slot = self.waiters.get(reply.get("id"))
                            if slot:
                                slot[1] = reply
                                slot[0].set()
        except (OSError, ValueError, AttributeError):
            pass
        finally:
            with _lock:
                if _host is self:
                    _host = None
            with self.lock:
                self.closed = True
                for signal, _ in self.waiters.values():
                    signal.set()
            self.stream.close()
            # A broken connection must never interrupt work. Only a positive
            # response to a busy prompt asks the worker to cancel active jobs.
            if owned and (quit or not _activity(worker_pid)):
                quit_service(interrupt=quit and prompted)


def _activity(worker_pid):
    """Send only the reasons to prompt, never command lines or file names."""
    from .service_update import _service_children
    from .storage_backups import busy
    activity = {}
    try:
        # Opening a file can briefly launch a version probe (e.g. latexmk).
        # Recheck before prompting, without holding a database lock or
        # terminating any process. A persistent or unverifiable session wins.
        try:
            children = _service_children(os.getpid(), worker_pid())
        except AtlasError:
            children = None
        if children is None or children:
            time.sleep(0.4)
            children = _service_children(os.getpid(), worker_pid())
        for kind, name, _ in children:
            key = {"notebook kernel": "kernels", "terminal": "terminals"}.get(kind, "processes")
            if name.lower() == "ssh":
                key = "ssh"
            activity[key] = activity.get(key, 0) + 1
        with db() as c:
            if c.execute(
                "SELECT 1 FROM jobs WHERE status IN ('queued','running') LIMIT 1"
            ).fetchone() or c.execute(
                "SELECT 1 FROM runs WHERE status IN ('queued','running','waiting') LIMIT 1"
            ).fetchone():
                activity["tasks"] = True
    except Exception:
        activity["unknown"] = True
    if busy():
        activity["storage"] = True
    return activity


def connect(stream, port, worker_pid, quit_service, *, owned):
    from .api import app, csrf
    global _host
    channel = Channel(stream)
    with _lock:
        if _host is not None:
            stream.close()
            return False
        with db() as c:
            language = preferences(c)["language"]
        channel.send({"event": "ready", "port": port, "version": app.version,
                      "csrf": csrf, "language": language, "owned": owned})
        _host = channel
    threading.Thread(target=channel.receive, args=(worker_pid, quit_service, owned),
                     name="atlas-mac-window", daemon=True).start()
    return True


def attach(client, port, worker_pid, quit_service):
    # The control socket is 0600. Only accept a same-user, connected Unix
    # socket passed with SCM_RIGHTS, never a pathname or a TCP callback.
    client.sendall(b"ready")
    msg, fds, _, _ = socket.recv_fds(client, 1, 1)
    if not fds:
        return
    fd = fds[0]
    try:
        stream = socket.socket(fileno=fd)
    except OSError:
        os.close(fd)
        return
    try:
        stream.set_inheritable(False)
        if msg != b"D" or stream.family != socket.AF_UNIX or stream.type != socket.SOCK_STREAM:
            stream.close()
            return
        stream.getpeername()
        stream.setblocking(True)
        # A bundled server left running for notebooks remains app-owned on reopen.
        ok = connect(stream, port, worker_pid, quit_service, owned=PACKAGED)
    except OSError:
        stream.close()
        raise
    client.sendall(b"accepted" if ok else b"busy")
