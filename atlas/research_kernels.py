"""User-started kernels scoped to one project folder, file and selected runtime."""

import atexit
import contextlib
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import weakref
from pathlib import Path

from . import research_access as access, research_environments as envs, research_space as space
from .notebook_runner import make_manager
from .research_venvs import lease
from .store import AtlasError, data_dir, data_path, db, require, uid

_sessions = {}
_lock = threading.RLock()
_transitions = weakref.WeakValueDictionary()


class FileKernel:
    def __init__(self, runtime, root, cwd):
        self.runtime = runtime
        self.token = uid("kernel")
        self.manager = None
        self.resources = contextlib.ExitStack()
        try:
            parent = data_path("runtime/editor-kernels")
            parent.mkdir(parents=True, exist_ok=True)
            scratch = Path(self.resources.enter_context(tempfile.TemporaryDirectory(dir=parent)))
            self.lockfile = scratch / "execution.lock"
            self.lockfile.touch(mode=0o600)
            self.connection = runtime["target"]
            if runtime["kind"] == "live":
                return
            # Keep sockets and credentials private. Notebook files and any
            # transient output awaiting the run manifest belong to the project.
            self.output = Path(self.resources.enter_context(
                tempfile.TemporaryDirectory(prefix="output-", dir=scratch)
            ))
            if directory := runtime.get("venv") or runtime.get("julia_project"):
                self.resources.enter_context(lease(directory, shared=True))
            from jupyter_client import KernelManager

            prefix = []
            if sys.platform == "darwin":
                subpath = lambda path: "(subpath " + json.dumps(str(path), ensure_ascii=False) + ")"
                profile = (
                    "(version 1)(allow default)(deny file-write*)"
                    f'(allow file-write* {subpath(root)} {subpath(scratch)} (literal "/dev/null"))'
                    + access.run_archive_profile(root)
                )
                prefix = ["/usr/bin/sandbox-exec", "-p", profile]
            self.manager = make_manager(KernelManager, runtime, scratch, prefix=prefix)
            environment = {k: os.environ[k] for k in
                           ("HOME", "PATH", "LANG", "LC_ALL", "LC_CTYPE", "USER", "SYSTEMROOT")
                           if k in os.environ}
            binary = Path(runtime.get("wolfram_kernel") or runtime.get("binary") or runtime["target"])
            language = (runtime.get("language") or runtime.get("family") or "").lower()
            from .managed_files import runtime_cache
            environment.update(runtime_cache(scratch))
            environment.update(envs.runtime_env(scratch, family=language, cwd=cwd), ATLAS_OUTPUT_DIR=str(self.output),
                               PATH=str(binary.parent) + os.pathsep + os.environ.get("PATH", os.defpath))
            log = self.resources.enter_context((scratch / "kernel.log").open("ab"))
            with contextlib.ExitStack() as handles:
                options = {}
                if os.name == "posix" and runtime.get("family") == "wolfram" and runtime["kind"] != "kernel":
                    # WolframKernel exits on SIGINT when connected to pipes. Give
                    # only this bridge a private terminal before sandboxing it.
                    import tty
                    master, slave = os.openpty()
                    handles.callback(os.close, master)
                    handles.callback(os.close, slave)
                    tty.setraw(slave)
                    options["pass_fds"] = (master, slave)
                    environment["ATLAS_WL_TTY"] = f"{master},{slave}"
                self.manager.start_kernel(cwd=str(cwd), env=environment, stdin=subprocess.DEVNULL,
                                          stdout=log, stderr=log, **options)
            self.connection = self.manager.connection_file
        except BaseException:
            self.close()
            raise

    def close(self):
        try:
            if self.manager and self.manager.has_kernel:
                self.manager.shutdown_kernel(now=True)
        finally:
            self.resources.close()

    def state(self):
        row = self.runtime
        spec = row.get("kind") == "kernel"
        return {"id": self.token, "runtime": row["id"], "owned": self.manager is not None,
                "label": row.get("label"), "specification": row["target"] if spec else None,
                "executable": row.get("wolfram_kernel") or row.get("binary")
                or (row["target"] if self.manager and not spec else None)}

    def uses(self, runtime):
        # Pinning the already-inherited kernel must preserve the notebook's variables.
        if runtime.get("kernel_key") and self.runtime.get("kernel_key") == runtime["kernel_key"]:
            return True
        return (
            self.runtime.get("choice_id", self.runtime["id"]) == runtime.get("choice_id", runtime["id"])
            and self.runtime["target"] == runtime["target"]
            and self.runtime.get("binary") == runtime.get("binary")
            and self.runtime.get("wolfram_kernel") == runtime.get("wolfram_kernel")
        )

    def client(self):
        row = {**self.runtime, "kind": "live", "target": self.connection,
               "interactive": self.token, "interactive_lock": str(self.lockfile)}
        if self.manager:
            import psutil
            pid = self.manager.provisioner.pid
            row["editor_outputs"] = str(self.output)
            try:
                row["kernel_process"] = [pid, psutil.Process(pid).create_time()]
            except psutil.NoSuchProcess as exc:
                raise AtlasError("内核已退出，请重新运行", 409) from exc
        return row


def _key(pid, folder, name):
    return data_dir(), pid, folder, access.relative(name)


def using_kernel(key):
    with _lock:
        return any(owner[0] == data_dir() and session.runtime.get("kernel_key") == key
                   for owner, session in _sessions.items())


def active(pid, folder, name):
    with _lock:
        session = _sessions.get(_key(pid, folder, name))
        return session.state() if session else None


def attach(pid, folder, name, token, selected):
    with _lock:
        session = _sessions.get(_key(pid, folder, name))
        require(session and session.token == token and session.uses(selected),
                "运行环境已更改", 409)
        return session.client()


def interrupt(pid, folder, name, token):
    with _lock:
        session = _sessions.get(_key(pid, folder, name))
        if session and session.token == token and session.manager and session.manager.is_alive():
            session.manager.interrupt_kernel()


def command(pid, message):
    op, folder = message.get("op"), message.get("folder_key")
    name = access.relative(message.get("path", ""))
    require(op in ("start", "restart", "shutdown") and folder, "内核操作无效")
    key = _key(pid, folder, name)
    # Two panes can request the same file while its previous kernel is
    # retiring. Serialize only transitions for this file, never other files.
    with _lock:
        transition = _transitions.setdefault(key, threading.Lock())
    with transition:
        return _transition(key, op, message)


def _transition(key, op, message):
    _, pid, folder, name = key
    # Resolve the same per-file environment as the run queue. Never accept a client executable.
    with db() as c:
        access.check_folder(space.binding(c, pid), folder)
        root = space.path_for(c, pid, write=True)
        path = space.path_for(c, pid, name)
        family = envs.FAMILY.get(path.suffix.lower())
        family = {".nb": "wolfram", ".cnb": "cadabra"}.get(path.suffix.lower(), family)
        if path.suffix.lower() in (".md", ".markdown", ".qmd", ".rmd"):
            family = message.get("family") or "python"
        require(family in ("python", "jupyter", "wolfram", "r", "julia", "sage", "cadabra", "maxima") and not access.is_run_snapshot(name), "内核操作无效")
        if op != "shutdown":
            embedded = ""
            if family == "jupyter":
                try:
                    embedded = json.loads(path.read_text()).get("metadata", {}).get("kernelspec", {}).get("name", "")
                except (OSError, ValueError, AttributeError):
                    raise AtlasError("Notebook 格式无效")
            runtime = envs.resolve(envs.catalog(c, pid, folder, name), family, embedded)
            require(runtime and runtime["available"] and runtime["id"] == message.get("runtime"),
                    "所选运行环境不可用，请在文件上方选择环境", 424)
            require(family in ("python", "jupyter", "wolfram") or runtime["kind"] == "kernel", "请选择此语言的 Jupyter 内核", 424)
    # Do not hold a SQLite write transaction during kernel launch or shutdown.
    with _lock:
        old = _sessions.get(key)
        if op in ("shutdown", "restart"):
            require(old and old.token == message.get("session"), "内核会话已改变", 409)
            if op == "restart":
                require(old.manager is not None, "请在原应用中重启外部内核", 409)
        if old and op == "start" and old.uses(runtime) and (
            old.manager is None or old.manager.is_alive()
        ):
            old.runtime = runtime
            return old.state()
        if old:
            _sessions.pop(key)
    if old:
        from . import jobs
        with db(True) as c:
            for row in c.execute("SELECT id FROM jobs WHERE kind='research_run' AND scope=? "
                                 "AND status IN ('queued','running') AND json_extract(payload,'$.interactive_session')=?",
                                 (pid, old.token)).fetchall():
                jobs.cancel(c, row["id"])
        old.close()
        if path.suffix.lower() == ".ipynb":
            # The worker may still be merging completed cells after cancellation.
            # A new kernel must not expose a file revision that is about to change.
            # Wait outside the session lock and write transaction, only for this
            # session's active lease. Completed cells retain their outputs.
            with db() as c:
                while _busy(c, old.token):
                    time.sleep(0.05)
    if op == "shutdown":
        return {"id": None}
    with _lock:
        session = _sessions.get(key)
        if not session:
            try:
                session = FileKernel(runtime, root, path.parent)
            except (OSError, RuntimeError, ValueError) as exc:
                raise AtlasError(str(exc), 424) from exc
            _sessions[key] = session
        require(session.uses(runtime), "运行环境已更改", 409)
        return session.state()


def retire(pid=None, folder=None, paths=None):
    with _lock:
        selected = []
        for key in list(_sessions):
            if pid is not None and key[:3] != (data_dir(), pid, folder):
                continue
            if paths is not None and not any(key[3] == p or key[3].startswith(p + "/") for p in paths):
                continue
            selected.append(_sessions.pop(key))
    for session in selected:
        session.close()


atexit.register(retire)


def _busy(c, token):
    return bool(c.execute(
        "SELECT 1 FROM jobs WHERE kind='research_run' AND "
        "(status IN ('queued','running') OR (stage='stopping' AND expires>unixepoch())) "
        "AND json_extract(payload,'$.interactive_session')=? LIMIT 1", (token,)
    ).fetchone())


def inspectable(c, pid, folder, binding):
    """Only list sessions belonging to files the current project allows reading."""
    with _lock:
        candidates = [(key[3], session) for key, session in _sessions.items()
                      if key[:3] == (data_dir(), pid, folder)]
    for path, session in candidates:
        if not access.readable(access.effective(access.policy(binding), path)):
            continue
        try:
            if not space.path_for(c, pid, path).is_file():
                continue
        except (OSError, AtlasError):
            continue
        runtime = session.runtime
        language = runtime.get("language") or envs.LANGUAGES[runtime["family"]][0]
        yield path, session.token, {"file": path, "language": language, "label": runtime.get("label"),
                                    "owned": session.manager is not None, "busy": _busy(c, session.token)}


@contextlib.contextmanager
def _inspect_client(c, pid, folder, name, token, *, iopub=False):
    import fcntl

    with _lock:
        session = _sessions.get(_key(pid, folder, name))
        require(session and (not token or token == session.token), "当前文件没有已连接的内核", 409)
        require(not _busy(c, session.token), "内核正在计算，请稍后读取变量", 409)
        if session.manager:
            require(session.manager.is_alive(), "内核已退出", 409)
            client = session.manager.client()
        else:
            from jupyter_client import BlockingKernelClient
            client = BlockingKernelClient(connection_file=session.connection)
            client.load_connection_file()
        guard = session.lockfile.open("rb")
    # Never queue an inspection behind a calculation or interrupt that calculation.
    with guard:
        try:
            fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise AtlasError("内核正在计算，请稍后读取变量", 409) from None
        try:
            client.start_channels(hb=False, iopub=iopub, stdin=False)
            yield client, session.lockfile.parent if session.manager else None
        finally:
            client.stop_channels()


def variables(c, pid, folder, name, offset, variable="", *, token=None):
    from . import kernel_inspection

    with _inspect_client(c, pid, folder, name, token) as (client, scratch):
        return kernel_inspection.read(client, scratch, offset, variable)


def inspect_editor(pid, message, *, controls=False):
    folder, token = message.get("folder_key"), message.get("session")
    name = access.relative(message.get("path", ""))
    with db() as c:
        access.check_folder(space.binding(c, pid), folder)
        require(isinstance(token, str) and token and space.path_for(c, pid, name).is_file()
                and not access.is_run_snapshot(name), "当前文件没有已连接的内核", 409)
        if not controls:
            return variables(c, pid, folder, name, message.get("offset", 0),
                             message.get("variable", ""), token=token)
        from . import notebook_widgets
        require(name.lower().endswith(".ipynb"), "无效的动态控件")
        space.path_for(c, pid, name, write=True)
        with _inspect_client(c, pid, folder, name, token, iopub=True) as (client, _):
            return notebook_widgets.interact(client, message)


def wolfram_view(pid, message):
    """Redraw an existing control in its owning kernel without rerunning a cell."""
    import fcntl
    import math
    import queue
    import re

    folder = message.get("folder_key")
    name = access.relative(message.get("path", ""))
    token = message.get("session")
    widget = message.get("widget")
    values = message.get("values")
    require(isinstance(widget, str) and re.fullmatch(r"ATLAS_[a-f0-9]{36}", widget), "无效的动态控件")
    require(isinstance(values, list) and 0 < len(values) <= 64 and
            all(type(v) in (int, float) and abs(v) <= sys.float_info.max and math.isfinite(v)
                for v in values), "无效的控件参数")
    stale = "请重新运行单元格以连接动态控件"
    with db() as c:
        access.check_folder(space.binding(c, pid), folder)
        space.path_for(c, pid, write=True)
        require(space.path_for(c, pid, name).is_file() and not access.is_run_snapshot(name), stale, 409)
        with _lock:
            session = _sessions.get(_key(pid, folder, name))
            require(session and session.token == token and session.manager and
                    session.runtime.get("family") == "wolfram" and
                    session.runtime.get("kind") == "executable" and session.manager.is_alive(), stale, 409)
            require(not _busy(c, token), "内核正在计算，请稍后再试", 409)
            client = session.manager.client()
            guard = session.lockfile.open("rb")

    # Same lease as a regular cell. Never queue slider history as research jobs.
    with guard:
        try:
            fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise AtlasError("内核正在计算，请稍后再试", 409) from None
        try:
            client.start_channels(hb=False, stdin=False, iopub=False)
            ident = client.execute("", silent=True, store_history=False, allow_stdin=False,
                                   stop_on_error=False, user_expressions={"atlas_widget":
                                   json.dumps({"widget": widget, "values": values}, allow_nan=False)})
            while True:
                try:
                    msg = client.get_shell_msg(timeout=0.5)
                except queue.Empty:
                    with _lock:
                        require(_sessions.get(_key(pid, folder, name)) is session and
                                session.manager.is_alive(), stale, 409)
                    continue
                if msg.get("parent_header", {}).get("msg_id") == ident:
                    reply = msg["content"]
                    break
            result = reply.get("user_expressions", {}).get("atlas_widget")
            require(reply.get("status") == "ok" and isinstance(result, dict), stale, 409)
            return result
        finally:
            client.stop_channels()

