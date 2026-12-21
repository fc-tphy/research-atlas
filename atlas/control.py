from __future__ import annotations

import argparse
import fcntl
import json
import os
import signal
import socket
import subprocess
import sys
import threading
import time

from .store import (
    PACKAGED,
    ROOT,
    AtlasError,
    atomic,
    data_dir,
    data_path,
    db,
    dump,
    initialize,
    require,
    setting,
    set_setting,
    sha,
)


def socket_path():
    return (
        ROOT / ".runtime" / ("control-" + sha(str(data_dir()).encode())[:14] + ".sock")
    )


def _unix_name(address):
    # The CLI and its children start in ROOT. The absolute checkout path can
    # exceed the macOS Unix socket name limit, especially in extracted builds.
    return os.path.relpath(address, ROOT) if os.getcwd() == str(ROOT) else str(address)


def _control_at(address, msg):
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(2)
        client.connect(_unix_name(address))
        client.sendall((msg + "\n").encode())
        return json.loads(client.recv(4096))


def _pending_controls(address):
    # The first successor retains the legacy name. Subsequent generations
    # must never unlink a predecessor's socket while it is draining streams.
    for path in address.parent.glob(address.stem + ".next*.sock"):
        suffix = path.stem[len(address.stem + ".next"):]
        if suffix == "" or suffix.isdigit():
            yield int(suffix or 1), path


def active_control(msg):
    address = socket_path()
    for generation, path in sorted(_pending_controls(address), reverse=True):
        try:
            return generation, _control_at(path, msg)
        except (FileNotFoundError, ConnectionRefusedError):
            continue
    return 0, _control_at(address, msg)


def control(msg):
    return active_control(msg)[1]


def gate_path(generation=1):
    return data_path("runtime/worker-start" + (f"-{generation}" if generation > 1 else "") + ".lock")


def sample():
    from . import documents, library
    from .store import create, link

    require(data_dir().name == "demo", "演示数据仅能写入名为 demo 的独立目录")
    with db(True) as c:
        if setting(c, "demo_seeded", False):
            return
        fix = ROOT / "tests" / "fixtures"
        title = "corner.py: Scatterplot matrices in Python"
        w = library.import_record(
            c,
            {
                "title": title,
                "authors": ["Daniel Foreman-Mackey"],
                "doi": "10.21105/joss.00024",
                "year": "2016",
                "citekey": "ForemanMackey2016",
                "url": "https://joss.theoj.org/papers/10.21105/joss.00024",
            },
            "JOSS",
            analysis_policy="local",
            fetch_original=False,
        )
        if (fix / "corner-2016.pdf").exists():
            library.attach(
                c,
                w["version_id"],
                "corner-2016.pdf",
                (fix / "corner-2016.pdf").read_bytes(),
                "JOSS · CC BY 4.0",
            )
        if (fix / "pdf/sample-00.pdf").is_file():
            library.import_file(
                c,
                "calibration.pdf",
                (fix / "pdf/sample-00.pdf").read_bytes(),
                analysis_policy="local",
            )
        proj = create(
            c,
            "project",
            "Visual checks for posterior samples",
            {"goal": "Compare marginal distributions and correlations between samples.", "sample": True},
        )
        course = create(
            c,
            "course",
            "From scatterplots to parameter inference",
            {"goal": "Practice interpreting two-dimensional projections of synthetic samples.", "sample": True},
        )
        question = create(
            c,
            "question",
            "How do correlations differ from single-parameter distributions?",
            {"status": "proposed", "sample": True},
        )
        link(c, question["id"], proj["id"], "belongs_to", proj["id"])
        link(
            c,
            proj["id"],
            w["work"]["id"],
            "uses_resource",
            proj["id"],
            purpose="Method reference",
        )
        unit = create(
            c, "unit", "Reading two-dimensional projections", {"body": "Identify correlated parameters and compare coordinate conventions."}
        )
        link(c, unit["id"], course["id"], "belongs_to", course["id"])
        documents.make_note(
            c,
            "Projections and marginal distributions",
            "Record the sample range before interpreting the two-dimensional projections.",
            targets=[course["id"], proj["id"]],
        )
        documents.make_manuscript(
            c,
            "Notes on scatterplot matrices",
            files={
                "main.tex": documents.STARTER.replace(
                    "Untitled manuscript", "Notes on scatterplot matrices"
                ).replace(
                    r"\section{Introduction}",
                    r"\section{Method}" + "\n" + r"\input{method}",
                ),
                "method.tex": "We compare sample projections in a fixed coordinate system.\n",
            },
        )
        library.organize(
            c,
            [
                {
                    "id": w["work"]["id"],
                    "tags": ["M/Visualization"],
                    "groups": ["Methods"],
                    "reason": "Read the methods section of the software paper first.",
                    "position": 1,
                }
            ],
        )
        set_setting(c, "demo_seeded", True)


def serve(port, *, incoming=None, worker_gate=None, generation=1, desktop=None):
    import uvicorn
    from . import live_context
    from .api import app
    from .assistant import clear_inactive_login_references

    initialize()
    lock = data_path("runtime/service.lock").open("a")
    address = socket_path()
    sock = address
    def acquire_service():
        # An older supervisor waiting for the primary socket must promote
        # first, even when several generations finish almost simultaneously.
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if generation > 1 and any(n < generation for n, _ in _pending_controls(address)):
            fcntl.flock(lock, fcntl.LOCK_UN)
            raise BlockingIOError

    try:
        acquire_service()
    except BlockingIOError:
        if incoming is None or worker_gate is None:
            lock.close()
            raise AtlasError("此数据库已有服务运行")
        sock = address.with_suffix(".next.sock" if generation == 1 else f".next{generation}.sock")
    if sock == address and worker_gate is not None:
        worker_gate.close()
        worker_gate = None
    clear_inactive_login_references()
    sock.parent.mkdir(exist_ok=True)
    sock.unlink(missing_ok=True)
    listener = socket.socket(socket.AF_UNIX)
    listener.bind(_unix_name(sock))
    os.chmod(sock, 0o600)
    listener.listen()
    listener.settimeout(0.5)
    server = uvicorn.Server(
        uvicorn.Config(
            app, host="127.0.0.1", port=port, log_level="warning", access_log=False
        )
    )
    stop = threading.Event()
    interrupt_worker = threading.Event()
    child = None

    def worker_pid():
        # A window can outlive a worker restart.
        return child.pid

    def quit_service(*, interrupt):
        if interrupt:
            interrupt_worker.set()
        server.should_exit = True

    def manage():
        nonlocal child, sock, worker_gate, desktop
        last_cleanup = time.monotonic()
        while not stop.is_set():
            if time.monotonic() - last_cleanup >= 10:
                last_cleanup = time.monotonic()
                try:
                    from . import web_access
                    live_context.discard_finished()
                    web_access.discard_finished()
                except Exception:
                    import logging
                    logging.exception("Live chat buffer cleanup failed")
            if worker_gate is not None:
                try:
                    acquire_service()
                except BlockingIOError:
                    pass
                else:
                    # The predecessor unlinks its control socket before releasing
                    # the service lock. Established connections keep working.
                    os.replace(sock, address)
                    sock = address
                    worker_gate.close()
                    worker_gate = None
            if desktop is not None and server.started and child is not None:
                from . import native_host
                native_host.connect(desktop, port, worker_pid, quit_service, owned=True)
                desktop = None
            if child is None or child.poll() is not None:
                gate_fd = () if worker_gate is None else (worker_gate.fileno(),)
                child = subprocess.Popen(
                    [sys.executable, *(["-I", "-B"] if PACKAGED else []), "-m", "atlas.control", "worker",
                     *(["--worker-gate-fd", str(gate_fd[0]), "--generation", str(generation)] if gate_fd else [])],
                    cwd=ROOT,
                    env={**os.environ, **live_context.worker_env(port)},
                    pass_fds=gate_fd,
                )
            try:
                client, _ = listener.accept()
            except socket.timeout:
                continue
            except OSError:
                return
            with client:
                client.settimeout(2)
                try:
                    msg = client.recv(100).decode().strip()
                    if msg == "desktop-v1" and sys.platform == "darwin" and server.started:
                        from . import native_host
                        native_host.attach(client, port, worker_pid, quit_service)
                        continue
                    if msg == "stop":
                        server.should_exit = True
                    client.sendall(
                        dump(
                            {
                                "running": server.started,
                                "pid": os.getpid(),
                                "worker": child.pid,
                                "port": port,
                                "data": str(data_dir().relative_to(ROOT)),
                            }
                        ).encode()
                    )
                except OSError:
                    pass

    thread = threading.Thread(target=manage, daemon=True)
    thread.start()
    try:
        server.run(sockets=[incoming] if incoming is not None else None)
    finally:
        stop.set()
        listener.close()
        thread.join(3)
        if child and child.poll() is None:
            if interrupt_worker.is_set():
                # Let the worker release its own leases and reap computations
                # launched in separate process groups before it exits.
                child.send_signal(signal.SIGUSR1)
            else:
                child.terminate()
            try:
                child.wait(8 if interrupt_worker.is_set() else 5)
            except subprocess.TimeoutExpired:
                if interrupt_worker.is_set():
                    _stop_worker_children(child)
                child.kill()
                child.wait()
        clear_inactive_login_references()
        sock.unlink(missing_ok=True)
        if worker_gate is not None:
            worker_gate.close()
        lock.close()


def _stop_worker_children(worker):
    """Last resort for a non-cooperative tool belonging to this worker only."""
    import psutil

    if worker.poll() is not None:
        return
    try:
        children = psutil.Process(worker.pid).children(recursive=True)
    except psutil.Error:
        return
    for child in reversed(children):
        try:
            child.kill()
        except psutil.Error:
            pass


def start(port, use_available_port=False, *, reload=False):
    if not reload:
        return _start(port, use_available_port, False)
    # Serialize only the port handover. Stream lifetimes are independent.
    with data_path("runtime/reload.lock").open("a") as launch:
        try:
            fcntl.flock(launch, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise AtlasError("A workspace update is already in progress") from exc
        return _start(port, use_available_port, True)


def _start(port, use_available_port, reload):
    previous = None
    try:
        current = control("status")
    except OSError:
        pass
    else:
        if not reload:
            return current
        require(current["running"], "A workspace update is already in progress")
        previous = current["pid"]
        port = current["port"]
        use_available_port = False
    if use_available_port:
        preferred = port
        for candidate in (preferred, *range(max(preferred + 1, 8767), preferred + 32)):
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
                probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                try:
                    probe.bind(("127.0.0.1", candidate))
                except OSError:
                    continue
                port = candidate
                break
        else:
            raise AtlasError("未找到可用的本机端口，请用 --port 指定")
    out = data_path("runtime/service.log")
    with out.open("ab") as log:
        attempt_start = log.tell()
        proc = subprocess.Popen(
            [sys.executable, "-m", "atlas.control", "serve", "--port", str(port),
             *(["--handover"] if previous is not None else [])],
            cwd=ROOT,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=log,
            start_new_session=True,
        )
    while True:
        if proc.poll() is not None:
            # The log is shared by every launch. Older failures can describe
            # sessions that have already closed.
            with out.open("rb") as log:
                end = log.seek(0, os.SEEK_END)
                log.seek(max(attempt_start, end - 2400))
                details = log.read().decode(errors="replace").strip().splitlines()
            raise AtlasError(details[-1] if details else "本地服务启动失败")
        try:
            result = control("status")
            if result["running"] and result["pid"] == proc.pid:
                return result
        except OSError:
            pass
        time.sleep(0.1)


def main():
    parser = argparse.ArgumentParser(description="Research Atlas · 本地科研工作台")
    parser.add_argument(
        "command",
        nargs="?",
        default="start",
        choices=[
            "start",
            "reload",
            "serve",
            "stop",
            "status",
            "worker",
            "demo",
            "doctor",
            "backup",
            "restore",
            "reindex",
            "openapi",
            "test",
        ],
    )
    parser.add_argument("args", nargs="*")
    parser.add_argument("--data", default=None)
    parser.add_argument("--port", type=int, default=None)
    parser.add_argument("--worker-gate-fd", type=int, help=argparse.SUPPRESS)
    parser.add_argument("--generation", type=int, default=1, help=argparse.SUPPRESS)
    parser.add_argument("--handover", action="store_true", help=argparse.SUPPRESS)
    ns = parser.parse_args()
    if ns.data:
        os.environ["ATLAS_DATA"] = ns.data
    elif ns.command == "demo":
        os.environ["ATLAS_DATA"] = "demo"
    port = ns.port or (8766 if data_dir().name == "demo" else 8765)
    if ns.command == "restore":
        from .archives import restore

        require(len(ns.args) == 2, "用法：./atlasctl restore 项目内备份.zip 新数据目录")
        print(dump(restore(*ns.args)))
        return
    if ns.command in ("status", "stop"):
        try:
            result = control(ns.command)
            if ns.command == "stop":
                for _ in range(60):
                    try:
                        same = control("status")["pid"] == result["pid"]
                    except (FileNotFoundError, ConnectionRefusedError, ConnectionResetError):
                        break
                    if not same:
                        break
                    time.sleep(0.1)
            print("已停止" if ns.command == "stop" else dump(result))
        except (FileNotFoundError, ConnectionRefusedError):
            print("此资料库未运行")
        return
    if ns.command == "test":
        import unittest

        raise SystemExit(
            not unittest.TextTestRunner(verbosity=2)
            .run(unittest.defaultTestLoader.discover(str(ROOT / "tests")))
            .wasSuccessful()
        )
    initialize()
    if ns.command in ("start", "demo", "reload"):
        if ns.command == "demo":
            sample()
        r = start(port, use_available_port=ns.port is None, reload=ns.command == "reload")
        print(f"Research Atlas  http://127.0.0.1:{r['port']}  [{r['data']}]")
    elif ns.command == "serve":
        if ns.handover:
            from .service_update import replace
            replace(port)
        else:
            serve(port)
    elif ns.command == "worker":
        from . import live_context
        live_context.connect_worker()
        from .jobs import worker

        # A live update can drain the previous scheduler while its model calls finish.
        # flock is released by the kernel if the updater exits unexpectedly.
        gate_file = gate_path(ns.generation)
        if ns.worker_gate_fd is None:
            with gate_file.open("a") as gate:
                fcntl.flock(gate, fcntl.LOCK_SH)
        else:
            # Our supervisor owns the exclusive startup gate during a handover.
            with os.fdopen(ns.worker_gate_fd, "a") as inherited:
                require(os.path.samestat(os.fstat(inherited.fileno()), gate_file.stat()),
                        "Invalid worker startup lock")
                fcntl.flock(inherited, fcntl.LOCK_EX | fcntl.LOCK_NB)
        drain = threading.Event()
        signal.signal(signal.SIGINT, lambda *_: drain.set())
        interrupt = threading.Event()
        def stop_from_desktop(*_):
            interrupt.set()
            drain.set()
        if PACKAGED:
            signal.signal(signal.SIGUSR1, stop_from_desktop)
        worker(drain, interrupt=interrupt)
    elif ns.command == "doctor":
        from .assistant import probe
        from .documents import tool_path

        try:
            cli = probe()
        except Exception as e:
            cli = {"error": str(e)}
        print(
            json.dumps(
                {
                    "python": sys.version.split()[0],
                    "data": str(data_dir()),
                    "codex": cli,
                    "pdflatex": tool_path("pdflatex"),
                    "xelatex": tool_path("xelatex"),
                    "web_dist": (ROOT / "web/dist/index.html").exists(),
                },
                ensure_ascii=False,
                indent=2,
            )
        )
    elif ns.command == "backup":
        from .archives import backup

        print(dump(backup()))
    elif ns.command == "reindex":
        from .maintenance import rebuild

        print(dump(rebuild()))
    elif ns.command == "openapi":
        from .api import app

        atomic(
            ROOT / "docs/openapi.json",
            (json.dumps(app.openapi(), ensure_ascii=False, indent=2) + "\n").encode(),
        )


if __name__ == "__main__":
    try:
        main()
    except (AtlasError, OSError) as e:
        print(str(e), file=sys.stderr)
        sys.exit(1)
