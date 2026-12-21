"""Interactive, user-operated terminals attached to a specific project folder."""

import atexit
import base64
import errno
import fcntl
import json
import os
import pty
import pwd
import re
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import threading
from contextlib import ExitStack
from pathlib import Path

from . import (
    research_access,
    research_space,
    research_environments as engines,
    research_venvs,
)
from .store import data_dir, data_path, db, require, sha

SCROLLBACK_BYTES = 256 * 1024
sessions = {}
registry = threading.Lock()


def dimensions(cols, rows):
    require(isinstance(cols, int) and isinstance(rows, int), "终端尺寸无效")
    return struct.pack("HHHH", max(2, min(rows, 512)), max(2, min(cols, 1024)), 0, 0)


def debug_runtime(pid, folder, choice):
    """Resolve a user-initiated debug session against the saved project file."""
    try:
        spec = json.loads(choice[6:])
    except (ValueError, RecursionError):
        spec = None
    require(isinstance(spec, dict), "调试参数无效")
    rel = research_access.relative(spec.get("path", ""))
    line = spec.get("line", 0)
    family = engines.FAMILY.get(Path(rel).suffix.lower())
    require(family in ("c", "cpp", "fortran") and not research_access.is_run_snapshot(rel)
            and type(line) is int and 0 <= line <= 10000000 and not re.search(r"[\x00-\x1f\x60]", rel),
            "调试参数无效")
    with db() as c:
        research_access.check_folder(research_space.binding(c, pid), folder)
        src = research_space.path_for(c, pid, rel, write=True)
        require(src.is_file() and src.stat().st_size <= research_space.MAX_EDIT
                and sha(src.read_bytes()) == spec.get("revision"), "代码已更改，请重新运行", 409)
        selected = engines.resolve(engines.catalog(c, pid, folder, rel), family)
    lldb = shutil.which("lldb", path=os.pathsep.join([*os.get_exec_path(), *engines.EXTRA]))
    if lldb == "/usr/bin/lldb" and Path("/Library/Developer/CommandLineTools/usr/bin/lldb").is_file():
        lldb = "/Library/Developer/CommandLineTools/usr/bin/lldb"
    require(lldb and selected and selected["available"], "需要本机编译器和 LLDB", 424)
    return src.parent, {**selected, "debug": (lldb, src, line), "label": "LLDB · " + src.name}


def shell_command(root, scratch, tty, runtime=None):
    shell = pwd.getpwuid(os.getuid()).pw_shell or "/bin/sh"
    name = Path(shell).name
    flags = {"zsh": ["-f"], "bash": ["--noprofile", "--norc"]}.get(name, [])
    command = [shell, *flags, "-i"]
    if runtime:
        name = runtime["label"]
        command = [runtime["target"]]
        if runtime.get("debug"):
            lldb, source, line = runtime["debug"]
            # Source and paths are positional arguments, never interpolated into shell input.
            name_arg = source.name.replace("\\", "\\\\").replace('"', '\\"')
            stop = (f'breakpoint set --file "{name_arg}" --line {line}' if line
                    else "breakpoint set --name main")
            command = ["/bin/sh", "-c",
                       '"$1" -g -O0 "$2" -o "$3" && exec "$4" --no-lldbinit -o "$5" -o run -- "$3"',
                       "atlas-debug", runtime["target"], "./" + source.name,
                       str(Path(scratch) / "program"), lldb, stop]
        if runtime["family"] == "python":
            command.append("-i")
        if runtime.get("julia_project"):
            command.append("--project=" + runtime["julia_project"])
    if sys.platform == "darwin":
        require(shutil.which("sandbox-exec"), "缺少课题终端运行环境", 424)
        writable = " ".join(
            f"(subpath {json.dumps(str(p), ensure_ascii=False)})"
            for p in (root, scratch)
        )
        devices = " ".join(
            f"(literal {json.dumps(p, ensure_ascii=False)})"
            for p in (tty, "/dev/tty", "/dev/null")
        )
        profile = (
            f"(version 1)(allow default)(deny file-write*)(allow file-write* {writable} {devices})"
            "(deny appleevent-send)(deny signal)(allow signal (target same-sandbox))"
        )
        return ["/usr/bin/sandbox-exec", "-p", profile, *command], name
    from .documents import tex_command

    return tex_command(command, root, [scratch]), name


class Session:
    def __init__(self, root, cols, rows, runtime=None, choice="shell", cwd=None):
        size = dimensions(cols, rows)
        self.output = bytearray()
        self.end = 0
        self.code = None
        self.changed = threading.Condition()
        self.input_lock = threading.Lock()
        self.choice = choice
        self.usage = ExitStack()
        tmp = data_path("runtime/command-temp")
        tmp.mkdir(parents=True, exist_ok=True)
        self.scratch = tempfile.TemporaryDirectory(prefix=".atlas-terminal-", dir=tmp)
        master, slave = pty.openpty()
        self.master = master
        try:
            fcntl.ioctl(slave, termios.TIOCSWINSZ, size)
            if runtime and (directory := runtime.get("venv") or runtime.get("julia_project")):
                self.usage.enter_context(
                    research_venvs.lease(directory, shared=True)
                )
            args, self.shell = shell_command(
                root, self.scratch.name, os.ttyname(slave), runtime
            )
            env = {
                k: os.environ[k]
                for k in (
                    "HOME",
                    "USER",
                    "LOGNAME",
                    "LANG",
                    "LC_ALL",
                    "LC_CTYPE",
                    "PATH",
                )
                if k in os.environ
            }
            from .managed_files import runtime_cache
            env.update(runtime_cache(Path(self.scratch.name)))
            env.update(
                TERM="xterm-256color",
                COLORTERM="truecolor",
                TMPDIR=self.scratch.name,
                XDG_CACHE_HOME=self.scratch.name,
                HISTFILE="/dev/null",
                PS1="%1~ %# " if self.shell == "zsh" else "$ ",
            )
            if runtime:
                env.update(engines.runtime_env(Path(self.scratch.name)))
                env.update(
                    PATH=str(Path(runtime["target"]).parent)
                    + os.pathsep
                    + env.get("PATH", os.defpath),
                    PYTHON_HISTORY=os.devnull,
                )
                if runtime.get("debug"):
                    env.update(CLANG_MODULE_CACHE_PATH=self.scratch.name, HOME=self.scratch.name)
                if runtime.get("venv"):
                    env["VIRTUAL_ENV"] = runtime["venv"]
                if runtime["family"] == "julia":
                    env.update(
                        JULIA_DEPOT_PATH=os.pathsep.join(
                            [self.scratch.name, str(Path.home() / ".julia"), ""]
                        ),
                        JULIA_HISTORY=os.devnull,
                    )
            # Claim the controlling TTY after setsid, in a fresh interpreter. Running
            # Python in a preexec_fn would deadlock a multithreaded web process.
            setup = "import os,sys,fcntl,termios;fcntl.ioctl(0,termios.TIOCSCTTY,0);os.execv(sys.argv[1],sys.argv[1:])"
            self.process = subprocess.Popen(
                [sys.executable, "-IB", "-c", setup, *args],
                cwd=cwd or root,
                env=env,
                stdin=slave,
                stdout=slave,
                stderr=slave,
                start_new_session=True,
            )
        except BaseException:
            os.close(master)
            self.usage.close()
            self.scratch.cleanup()

            raise
        finally:
            os.close(slave)
        self.reader = threading.Thread(target=self._collect, daemon=True)
        self.reader.start()

    def _collect(self):
        try:
            while chunk := os.read(self.master, 32768):
                with self.changed:
                    self.output.extend(chunk)
                    self.end += len(chunk)
                    if len(self.output) > SCROLLBACK_BYTES:
                        del self.output[:-SCROLLBACK_BYTES]
                    self.changed.notify_all()
        except OSError as exc:
            if exc.errno != errno.EIO:
                raise
        finally:
            code = self.process.wait()
            with self.changed:
                self.code = code
                self.changed.notify_all()
            with self.input_lock:
                os.close(self.master)
                self.master = -1
            self.usage.close()
            self.scratch.cleanup()

    def read(self, offset):
        with self.changed:
            require(0 <= offset <= self.end, "终端输出位置无效")
            self.changed.wait_for(
                lambda: offset < self.end or self.code is not None, timeout=8
            )
            first = self.end - len(self.output)
            start = max(offset, first)
            chunk = self.output[start - first : start - first + 32768]
            end = start + len(chunk)
            return {
                "bytes": base64.b64encode(chunk).decode(),
                "offset": end,
                "truncated": start != offset,
                "exit": self.code if end == self.end else None,
            }

    def input(self, message):
        with self.input_lock:
            require(self.process.poll() is None and self.master >= 0, "终端已结束", 409)
            if message["op"] == "resize":
                size = dimensions(message.get("cols"), message.get("rows"))
                fcntl.ioctl(self.master, termios.TIOCSWINSZ, size)
            else:
                value = message.get("text")
                require(isinstance(value, str) and len(value) <= 65536, "终端输入过长")
                remaining = memoryview(value.encode())
                while remaining:
                    remaining = remaining[os.write(self.master, remaining) :]

    def close(self):
        if self.process.poll() is None:
            groups = {self.process.pid}
            try:
                foreground = os.tcgetpgrp(self.master)
                if foreground > 0:
                    groups.add(foreground)
            except OSError:
                pass
            for sig in (signal.SIGHUP, signal.SIGKILL):
                for group in groups:
                    try:
                        os.killpg(group, sig)
                    except ProcessLookupError:
                        pass
                try:
                    self.process.wait(timeout=0.7)
                    break
                except subprocess.TimeoutExpired:
                    pass
        self.reader.join(timeout=2)


def resolve(pid, client, folder):
    require(
        isinstance(client, str) and re.fullmatch(r"[a-f0-9-]{36}", client),
        "终端会话无效",
    )
    with db() as c:
        binding = research_space.binding(c, pid)
        require(
            folder and folder == research_access.folder_key(binding),
            "课题文件夹已更改",
            409,
        )
        root = research_space.path_for(c, pid)
    return (data_dir(), pid, folder, client), root


def interactive_choices(pid, folder):
    with db() as c:
        data = engines.catalog(c, pid, folder)
    choices = {"shell": None}
    for family in ("python", "wolfram", "sage", "cadabra", "maxima", "julia"):
        current = engines.resolve(data, family)
        if current and current["available"]:
            if (
                family == "julia"
                and data["julia_project"]
                and not current.get("julia_project")
            ):
                current = {**current, "julia_project": data["julia_project"]}
            choices[family] = current
        for profile in data["choices"][family]:
            if (
                profile.get("custom")
                and profile["available"]
                and (not current or current["id"] != profile["id"])
            ):
                choices[family + "|" + profile["id"]] = profile
    return choices


def list_sessions(pid, folder):
    choices = interactive_choices(pid, folder)
    scratch = data_path("runtime/environment-checks")
    scratch.mkdir(parents=True, exist_ok=True)
    labels = {}
    for key, row in choices.items():
        if row is None:
            labels[key] = "Shell"
            continue
        engines.detection.describe_row(row, engines.LANGUAGES, scratch)
        language = engines.LANGUAGES[row["family"]][0]
        version = row.get("version", "")
        name = row["label"]
        if version and version not in name:
            language += " " + version
        labels[key] = (
            language
            if name.lower() in ("python", "python3", language.lower())
            else f"{language} · {name}"
        )
    with registry:
        active = [
            {"id": k[3], "choice": s.choice, "label": s.shell}
            for k, s in sessions.items()
            if k[:3] == (data_dir(), pid, folder) and s.code is None
        ]
    return {
        "choices": [{"key": key, "label": label} for key, label in labels.items()],
        "active": active,
    }


def command(pid, client, message):
    op = message.get("op")
    require(op in ("open", "write", "resize", "close"), "终端操作无效")
    with registry:
        key, root = resolve(pid, client, message.get("folder_key"))
        session = sessions.get(key)
        if op == "open":
            choice = message.get("choice", "shell")
            if message.get("reuse_choice") and (session is None or session.code is not None):
                for other_key, other in sessions.items():
                    if (other_key[:3] == key[:3] and other.choice == choice
                            and other.code is None and other.process.poll() is None):
                        return {"id": other_key[3], "shell": other.shell, "exit": None}
            if not session:
                if message.get("existing_only"):
                    return {"missing": True}
                directory = root
                engine_choice = choice
                if isinstance(choice, str) and choice.startswith("shell:"):
                    with db() as c:
                        research_access.check_folder(
                            research_space.binding(c, pid), message.get("folder_key")
                        )
                        directory = research_space.path_for(c, pid, choice[6:])
                    require(directory.is_dir(), "文件夹不存在", 404)
                    engine_choice = "shell"
                if isinstance(choice, str) and choice.startswith("debug:"):
                    directory, runtime = debug_runtime(pid, message.get("folder_key"), choice)
                    options = {choice: runtime}
                else:
                    options = (
                        interactive_choices(pid, message.get("folder_key"))
                        if engine_choice != "shell"
                        else {"shell": None}
                    )
                require(engine_choice in options, "运行环境不可用", 424)
                for old in list(sessions):
                    if sessions[old].code is not None and len(sessions) >= 32:
                        sessions.pop(old)
                require(len(sessions) < 32, "请先关闭一个终端", 409)
                session = Session(
                    root,
                    message.get("cols", 80),
                    message.get("rows", 24),
                    options[engine_choice],
                    choice,
                    cwd=directory,
                )
                sessions[key] = session
            require(session.choice == choice, "运行环境已更改", 409)
            return {"id": client, "shell": session.shell, "exit": session.code}
        if op == "close":
            sessions.pop(key, None)
    if op == "close":
        if session:
            session.close()
    else:
        require(session, "终端会话不存在", 404)
        session.input(message)
    return {"ok": True}


def _shared(pid, folder, binding):
    grants = research_access.policy(binding)
    with registry:
        return [s for key, s in reversed(sessions.items()) if key[:3] == (data_dir(), pid, folder)
                and research_access.readable(research_access.effective(
                    grants, s.choice[6:] if s.choice.startswith("shell:") else ""))]


def summaries(pid, folder, binding):
    return [{"shell": s.shell, "active": s.code is None,
             "directory": s.choice[6:] if s.choice.startswith("shell:") else "",
             "output": f"current-screen:terminal:{i}"} for i, s in enumerate(_shared(pid, folder, binding))]


def scrollback(pid, folder, binding):
    """Snapshot displayed output only. Never query shell history files or input."""
    rows = []
    for session in _shared(pid, folder, binding):
        with session.changed:
            body = bytes(session.output)
            truncated = session.end > len(body)
        text = re.sub(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))", "", body.decode(errors="replace"))
        rows.append((session.shell, text.replace("\r\n", "\n").replace("\r", "\n"), truncated))
    return rows


def output(pid, client, folder, offset):
    key, _ = resolve(pid, client, folder)
    with registry:
        session = sessions.get(key)
    require(session, "终端会话不存在", 404)
    return session.read(offset)


def retire(pid=None, folder=None):
    with registry:
        retired = [
            sessions.pop(key)
            for key in list(sessions)
            if pid is None or key[:3] == (data_dir(), pid, folder)
        ]
    for session in retired:
        session.close()


atexit.register(retire)
