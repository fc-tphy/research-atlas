"""Launch an isolated embedded service or join a running local Atlas library."""
import errno
import os
import socket
import sys
import uuid
from pathlib import Path

from . import control
from .store import ROOT, PACKAGED, atomic, data_dir


def _bind_desktop(listener):
    # Chromium keys drafts and reading positions by origin within each library
    # partition. Keep that origin stable even when 8765 belongs to another app.
    hint = control.socket_path().with_suffix(".port")
    override = os.environ.get("ATLAS_DESKTOP_PORT")
    saved = None
    if override is None and not hint.is_symlink() and hint.is_file():
        try:
            with hint.open("rb") as source:
                port = int(source.read(16))
            if 1024 <= port <= 65535:
                saved = port
        except (ValueError, OSError):
            pass
    preferred = int(override) if override is not None else (saved or 8765)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        listener.bind(("127.0.0.1", preferred))
    except OSError as exc:
        if exc.errno != errno.EADDRINUSE:
            raise
        listener.bind(("127.0.0.1", 0))
    listener.listen()
    # A temporary conflict must not replace a library's established origin.
    if override is None and saved is None and not hint.is_symlink():
        try:
            atomic(hint, str(listener.getsockname()[1]).encode("ascii"), mode=0o600)
        except OSError:
            pass  # A missing hint must not prevent access to the library.


def _connect_desktop(client, generation, status):
    address = control.socket_path()
    if generation:
        temporary = address.with_suffix(".next.sock" if generation == 1 else f".next{generation}.sock")
        try:
            client.connect(control._unix_name(temporary))
            return
        except FileNotFoundError:
            # During an update manage() atomically promotes the pending socket
            # between our status request and connect(). Only follow that same
            # service, never a different owner of the previous address.
            current, latest = control.active_control("status")
            if current or not latest.get("running") or any(
                status[k] != latest[k] for k in ("pid", "data", "port")
            ):
                raise
    client.connect(control._unix_name(address))


def main():
    if not PACKAGED or Path.cwd() != ROOT or not Path(os.environ["ATLAS_DESKTOP_HOME"]).is_absolute():
        raise RuntimeError("Launch Research Atlas.app to select a library")
    os.umask(0o077)
    if len(sys.argv) == 4 and sys.argv[1] == "--copy-library":
        from .library_move import copy_library
        copy_library(data_dir(), Path(sys.argv[2]), int(sys.argv[3]))
        return
    if sys.argv[1:] == ["--new-library"]:
        from .store import initialize
        initialize()
        return
    if len(sys.argv) == 3 and sys.argv[1] == "--restore":
        # An explicit selection from the app's native file and folder panels.
        # No endpoint accepts arbitrary backup paths over HTTP.
        from .archives import _restore_files
        from .store import dump, within
        source = Path(sys.argv[2])
        if not source.is_absolute() or not source.is_file() or source.suffix.lower() != ".zip":
            raise ValueError("Select an Atlas backup ZIP")
        target = within(ROOT, "Atlas-Restored-" + uuid.uuid4().hex[:10])
        print(dump(_restore_files(source, target)))
        return
    frontend = socket.socket(fileno=3)
    frontend.set_inheritable(False)
    frontend.setblocking(True)
    (ROOT / ".runtime").mkdir(exist_ok=True)
    try:
        generation, status = control.active_control("status")
    except (FileNotFoundError, ConnectionRefusedError):
        status = None
    if status:
        if not status.get("running") or status["data"] != str(data_dir().relative_to(ROOT)):
            raise RuntimeError("Library is busy. Wait for the running service to finish updating.")
        # Transfer only the inherited socket. No general desktop API on localhost.
        with socket.socket(socket.AF_UNIX) as client:
            _connect_desktop(client, generation, status)
            client.sendall(b"desktop-v1\n")
            if client.recv(16) != b"ready":
                raise RuntimeError("Update the existing Atlas service before opening this library.")
            socket.send_fds(client, [b"D"], [frontend.fileno()])
            if client.recv(16) != b"accepted":
                raise RuntimeError("This library is already open in a desktop window.")
        frontend.close()
        return
    with socket.socket() as listener:
        _bind_desktop(listener)
        control.serve(listener.getsockname()[1], incoming=listener, desktop=frontend)


if __name__ == "__main__":
    main()
