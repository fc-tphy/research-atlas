"""One OpenSSH transport per connected research workspace, with no local project mirror."""
import base64
import copy
import ipaddress
import json
import os
from pathlib import Path, PureWindowsPath
import re
import secrets
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import zlib

from fastapi import APIRouter, Response

from .ssh_workspace import Task
from .store import AtlasError, data_dir, data_path, require

# Do not route these commands through AtlasRouter's SQLite receipts. They
# can wait on user input/network, and remote file contents must stay out of the library.
router = APIRouter(prefix="/api/v1/remote")
_peers = {}
_lock = threading.Lock()


_SPACE = " \t\u00a0\u202f\u3000"
_NAME = r"[a-zA-Z0-9_][\w.-]*"
_BAD_HOST = "Enter an SSH alias, hostname or user@host"
_BAD_IP = "Invalid IPv6 address"
_BAD_PORT = "Invalid SSH port"


def _port(value):
    if value is None or value == "":
        return ""
    value = str(value).strip(_SPACE)
    require(re.fullmatch(r"[0-9]{1,5}", value) and 0 < int(value) <= 65535, _BAD_PORT)
    return str(int(value))


def destination(payload):
    """Return the unbracketed OpenSSH destination and its separate port."""
    raw = payload.get("host")
    require(isinstance(raw, str) and len(raw) <= 320 and not re.search(r"[\0\r\n]", raw), _BAD_HOST)
    user, at, host = raw.strip(_SPACE).rpartition("@")
    require(not at or re.fullmatch(_NAME, user), _BAD_HOST)
    port = _port(payload.get("port"))
    inline = ""
    # Strip paste artifacts only beside IPv6 delimiters. Never merge two
    # address fragments, or interpret the last hextet as a port.
    if host.count(":") >= 2 or "[" in host or "]" in host:
        host = re.sub(r"[ \t\u00a0\u202f\u3000]*:[ \t\u00a0\u202f\u3000]*", ":", host)
        if "[" in host or "]" in host:
            match = re.fullmatch(r"\[([^\[\]]+)\](?::([0-9]+))?", host)
            require(match, _BAD_IP)
            host, inline = match.groups()
        address, scope, zone = host.partition("%")
        require(not scope or re.fullmatch(_NAME, zone), _BAD_IP)
        try:
            ipaddress.IPv6Address(address)
        except ValueError:
            raise AtlasError(_BAD_IP) from None
    else:
        if ":" in host:
            host, inline = host.split(":")
            require(inline, _BAD_PORT)
        require(re.fullmatch(_NAME, host), _BAD_HOST)
    inline = _port(inline)
    require(not (port and inline and port != inline), "Conflicting SSH ports")
    return user + at + host, port or inline


# Keep the launcher small enough for cmd.exe. Only stream the helper once
# Python has started. Neither shell startup nor a failed login sees the RPC.
_LAUNCH = ("import sys,base64,zlib;sys.version_info >= (3,8) or sys.exit('Atlas requires remote Python 3.8+');"
           "print('ATLAS/1 READY',flush=True);"
           "exec(zlib.decompress(base64.b64decode(sys.stdin.buffer.readline())))")
_PROBE = "echo ATLAS-OS-%OS%-$env:OS"
# A secondary channel can use only the private authenticated session. Never
# silently start another connection if that session has already gone away.
_MUX = ["-S", "./control", "-F", "/dev/null", "-o", "BatchMode=yes", "-o", "ProxyCommand=/usr/bin/false"]


def _system(payload):
    system = payload.get("system") or "auto"
    require(system in ("auto", "posix", "windows"), "Invalid SSH system")
    path = payload.get("python") or ""
    require(isinstance(path, str) and not re.search(r"[\0\r\n]", path), "Enter an absolute Python 3 path")
    if path and path != "python3":
        if re.match(r"^[a-zA-Z]:[\\/]", path) and system != "posix":
            return "windows"
        require(path.startswith("/") and system != "windows", "Enter an absolute Python 3 path")
        return "posix"
    return system


def _windows_launcher(path):
    # Use the same argument syntax from both cmd.exe and PowerShell logins.
    # The optional path is a literal value, never evaluated as script text.
    template = Path(__file__).with_name("ssh_windows.ps1").read_text(encoding="utf-8")
    literal = base64.b64encode((path if path != "python3" else "").encode()).decode("ascii")
    script = template.replace("__LAUNCH__", _LAUNCH.replace("'", "''")).replace("__PYTHON__", literal)
    encoded = base64.b64encode(script.encode("utf-16le")).decode("ascii")
    cmd = "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand " + encoded
    require(len(cmd) < 8000, "Windows Python path too long")
    return cmd


def command(payload):
    host, port = destination(payload)
    bootstrap = payload.get("python") or "python3"
    remote = (_windows_launcher(bootstrap) if _system(payload) == "windows" else
              shlex.join([bootstrap, "-I", "-B", "-u", "-c", _LAUNCH]))
    args = ["/usr/bin/ssh", "-T", "-o", "ForwardAgent=no", "-o", "ForwardX11=no",
            "-o", "ClearAllForwardings=yes", "-o", "StrictHostKeyChecking=ask",
            "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
            "-o", "ConnectTimeout=15", "-o", "ControlMaster=no", "-o", "ControlPath=none",
            "-o", "PermitLocalCommand=no", "-o", "UpdateHostKeys=no"]
    if port:
        args += ["-p", port]
    return [*args, "--", host, remote]


def _diagnostic(data):
    # Trust-on-first-use is informational. It must not mask the actual failure.
    return "\n".join(s for s in data.decode(errors="replace").strip().splitlines()
                     if not s.startswith("Warning: Permanently added ")).strip()[:2000]


def _detect(argv, cwd, env):
    # A short-lived private master lets detection and launch share one login.
    # Relative socket names also work under long macOS Application Support paths.
    probe = [argv[0], "-M", "-S", "./control", "-o", "ControlPersist=6s", *argv[1:-1], _PROBE]
    with tempfile.TemporaryFile(dir=cwd) as log:
        result = subprocess.run(probe, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=log,
                                env=env, cwd=cwd, start_new_session=True)
        log.seek(max(0, log.tell() - 2000))
        detail = _diagnostic(log.read(2000))
    if result.returncode:
        raise AtlasError(detail or f"SSH login or system check failed (exit {result.returncode})", 502)
    # cmd expands %OS%, PowerShell expands $env:OS, a POSIX shell does neither.
    marker = next((v for v in result.stdout.splitlines() if b"ATLAS-OS-" in v), None)
    require(marker is not None, "SSH system check failed. Choose a server system.", 502)
    return "windows" if b"WINDOWS_NT" in marker.upper() else "posix"


def _support():
    # Only standalone, non-privileged helpers cross SSH. Never include the
    # local store, library, service credentials or Python environment.
    from . import live_context
    import inspect
    sources = {f: Path(__file__).with_name(f).read_text(encoding="utf-8") for f in (
        "ssh_jupyter.py", "kernel_queries.py", "kernel_inspection.py", "notebook_widgets.py",
        "wolfram_kernel.py", "wolfram_session.wls")}
    sources["live_context.py"] = "import re\n" + inspect.getsource(live_context.redact)
    sources["store.py"] = ("class AtlasError(ValueError):\n"
                           " def __init__(self,msg,status=400): super().__init__(msg)\n"
                           "def require(ok,msg,status=400):\n if not ok: raise AtlasError(msg,status)\n")
    return sources


def _workspace_source():
    source = Path(__file__).with_name("ssh_workspace.py").read_bytes()
    source = source.replace(b"# EMBED_TRANSFER", Path(__file__).with_name("ssh_transfer.py").read_bytes())
    helper = Path(__file__).with_name("ssh_execution.py").read_bytes()
    return source.replace(b"# EMBED_EXECUTION", b"_ATLAS_SUPPORT = " + repr(_support()).encode() + b"\n" + helper)


class Peer:
    def __init__(self, payload):
        argv = command(payload)
        self.library = data_dir()
        self.host, self.port = destination(payload)
        self.view_id = secrets.token_urlsafe(18)
        self.ai_read = payload.get("ai_read",True) is True
        self.lock = threading.RLock()
        self.slot = ""
        self.channels = {"": self}
        self.transfer = None
        self.diagnostics = b""
        self.ready = False
        self.closed = False
        self.terminal = None
        self.root = ""
        folder = data_path("runtime/ssh")
        folder.mkdir(mode=0o700, exist_ok=True)
        # Read the system client's existing trust list; keep new host approvals
        # in this library, never overwrite the user's ~/.ssh files.
        known = str(folder / "known_hosts")
        require(not re.search(r'[%\r\n"\\$]', known), "SSH trust path contains unsupported characters")
        argv[1:1] = ["-o", 'UserKnownHostsFile="' + known + '" ~/.ssh/known_hosts']
        env = {k: v for k, v in os.environ.items() if k in (
            "HOME", "USER", "LOGNAME", "SHELL", "LANG", "PATH", "SSH_AUTH_SOCK", "TMPDIR")}
        self.temp = tempfile.TemporaryDirectory(dir=folder)
        if sys.platform == "darwin":
            helper = Path(self.temp.name) / "askpass"
            shutil.copyfile(Path(__file__).with_name("ssh_askpass.sh"), helper)
            helper.chmod(0o700)
            env.update(SSH_ASKPASS=str(helper), SSH_ASKPASS_REQUIRE="force", DISPLAY=":0")
        else:
            argv[1:1] = ["-o", "BatchMode=yes"]
        try:
            self.system = _system(payload)
            if self.system == "auto":
                self.system = _detect(argv, self.temp.name, env)
                if self.system == "windows":
                    argv[-1] = _windows_launcher("")
                argv[1:1] = _MUX
            elif self.system == "windows":
                argv[1:1] = ["-M", "-S", "./control", "-o", "ControlPersist=no"]
            self.child = subprocess.Popen(argv, start_new_session=True, env=env, stdin=subprocess.PIPE,
                                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=self.temp.name)
        except BaseException:
            self._cleanup()
            raise
        self.reader = threading.Thread(target=self._stderr, daemon=True)
        self.reader.start()

    def _stderr(self):
        try:
            while chunk := self.child.stderr.read1(4096):
                self.diagnostics = (self.diagnostics + chunk)[-2000:]
        except (ValueError, OSError):
            pass

    def call(self, request, *, view_id=None, for_chat=False):
        with self.lock:
            require(not self.closed, "SSH disconnected", 410)
            if view_id is not None:
                require(not self.closed and view_id == self.view_id and self.child.poll() is None, "SSH workspace changed", 410)
            if for_chat:
                require(self.ai_read and view_id, "Remote folder access disabled", 403)
                require(request["op"] in ("status", "list", "read", "tools") or
                        (request["op"] == "kernel" and request.get("action") == "variables" and
                         set(request) == {"op", "action", "path"}), "Read-only remote access", 403)
            op = request["op"]
            if op == "folder" and self.transfer and self.transfer.running:
                raise AtlasError("Transfer in progress", 409)
            if op == "ai-access":
                self.ai_read = request.get("allow") is True
                return {"ai_read": self.ai_read}
            if self.system == "windows":
                if op == "terminal":
                    require(self.terminal is None or self.terminal.code is not None, "Already running")
                    require(self.root and self.child.poll() is None, "SSH disconnected", 410)
                    # Use a real PTY on a second channel of this SSH connection.
                    # Only the system ssh executable is ever run locally.
                    folder = base64.b64encode(self.root.encode()).decode("ascii")
                    script = "Set-Location -LiteralPath ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + folder + "')))"
                    encoded = base64.b64encode(script.encode("utf-16le")).decode("ascii")
                    remote = "powershell.exe -NoLogo -NoProfile -NoExit -EncodedCommand " + encoded
                    self.terminal = Task(["/usr/bin/ssh", "-tt", *_MUX, "atlas", remote],
                                         self.temp.name, terminal=True)
                    return {}
                if op == "input" or (op == "stop" and not request.get("path")):
                    require(self.terminal is not None, "Terminal closed", 409)
                    if op == "stop":
                        self.terminal.stop(signal.SIGKILL if request.get("force") else signal.SIGTERM)
                    else:
                        try:
                            self.terminal.send_input(request)
                        except (ValueError, OSError, KeyError, TypeError) as exc:
                            raise AtlasError(str(exc), 409) from exc
                    return {}
                if op == "folder" and self.terminal is not None:
                    require(self.terminal.code is not None, "Stop running tasks and the terminal first", 409)
            try:
                if self.ready:
                    self._send(request)
                # Login banners may precede the first framed response.
                for _ in range(64):
                    line = self.child.stdout.readline(56 * 1024 * 1024)
                    if not line or not line.endswith(b"\n"):
                        break
                    if not self.ready:
                        if line.rstrip().endswith(b"ATLAS/1 READY"):
                            source = _workspace_source()
                            self.child.stdin.write(base64.b64encode(zlib.compress(source)) + b"\n")
                            self.ready = True
                            self._send(request)
                        continue
                    if line.startswith(b"ATLAS/1 "):
                        message = json.loads(line[8:])
                        if "error" in message:
                            raise AtlasError(str(message["error"])[:900], 409)
                        if isinstance(message.get("ok"), dict):
                            result = message["ok"]
                            if op in ("hello", "folder"):
                                self.root = result.get("root", "")
                                if op == "folder":
                                    self.view_id = secrets.token_urlsafe(18)
                                    result["view_id"] = self.view_id
                                self.terminal = None
                            if op == "status" and self.terminal is not None:
                                offset = int(request.get("offsets", {}).get("", 0))
                                result["jobs"][""] = self.terminal.state(offset)
                            return result
                        break
            except (OSError, ValueError, AttributeError):
                pass
            self._terminate()
            info = _diagnostic(self.diagnostics)
            stage = "workspace" if self.ready else self.system + " launcher"
            why = f"SSH {stage} stopped (exit {self.child.returncode})"
            raise AtlasError(why + ("\n" + info if info else ""), 502)

    def _send(self, request):
        payload = dict(request, workspace=self.slot)
        self.child.stdin.write(json.dumps(payload, ensure_ascii=True).encode() + b"\n")
        self.child.stdin.flush()

    def attach(self, folder):
        # Share only the authenticated transport and its serialisation lock.
        # Each logical workspace gets separate credentials, access and PTY.
        with self.lock:
            slot = secrets.token_urlsafe(18)
            info = self.call({"op": "attach", "new": slot, "folder": folder})
            peer = copy.copy(self)
            peer.slot = slot
            peer.root = info["root"]
            peer.view_id = secrets.token_urlsafe(18)
            peer.terminal = peer.transfer = None
            self.channels[slot] = peer
            token = secrets.token_urlsafe(32)
            with _lock:
                _peers[token] = peer
            return {**info, "session": token, "view_id": peer.view_id, "ai_read": peer.ai_read}

    def _cleanup(self):
        if (Path(self.temp.name) / "control").is_socket():
            try:
                subprocess.run(["/usr/bin/ssh", "-F", "/dev/null", "-S", "./control", "-O", "exit", "atlas"],
                               cwd=self.temp.name, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, timeout=2)
            except (OSError, subprocess.TimeoutExpired):
                pass  # The master also expires on its own.
        self.temp.cleanup()

    def _stop_local(self):
        self.closed = True
        if self.transfer:
            self.transfer.cancel.set()
        if self.terminal is not None:
            self.terminal.stop()

    def close(self):
        with self.lock:
            if self.closed:
                return
            if len(self.channels) > 1 and self.child.poll() is None:
                try:
                    self.call({"op": "detach"})
                except AtlasError:
                    if not self.closed:
                        raise
                    return
                self._stop_local()
                self.channels.pop(self.slot, None)
                return
            self._terminate()

    def _terminate(self):
        for sibling in self.channels.values():
            sibling._stop_local()
        self.channels.clear()
        try:
            self.child.stdin.close()
        except OSError:
            pass
        try:
            self.child.wait(timeout=6 if self.ready else 1)
        except subprocess.TimeoutExpired:
            self.child.terminate()
            try:
                self.child.wait(timeout=1)
            except subprocess.TimeoutExpired:
                self.child.kill()
                self.child.wait()
        # A failed connection can deliver its useful diagnostic after stdout EOF.
        self.reader.join(timeout=0.3)
        self.child.stdout.close()
        self.child.stderr.close()
        self._cleanup()


def shutdown():
    with _lock:
        peers = list(_peers.values())
        _peers.clear()
    for peer in peers:
        peer.close()


@router.post("/connect")
def connect(p: dict):
    folder = p.get("folder") or "~"
    require(isinstance(folder, str) and len(folder) <= 4096 and "\0" not in folder, "Invalid folder")
    peer = Peer(p)
    try:
        result = peer.call({"op": "hello", "folder": folder})
        root = result.get("root")
        require(isinstance(root, str) and (PureWindowsPath(root).is_absolute() if peer.system == "windows"
                                          else root.startswith("/")), "Invalid SSH response")
    except BaseException:
        peer.close()
        raise
    token = secrets.token_urlsafe(32)
    with _lock:
        dead = [_peers.pop(k) for k, v in list(_peers.items()) if v.child.poll() is not None]
        _peers[token] = peer
    for old in dead:
        old.close()
    host, port = destination(p)
    return {"session": token, "view_id": peer.view_id, "host": host, "port": port, "root": result["root"],
            "python": result["python"], "system": peer.system, "ai_read": peer.ai_read}


@router.post("/command")
def execute(p: dict):
    token = p.pop("session", "")
    require(isinstance(token, str), "Invalid session")
    with _lock:
        peer = _peers.get(token)
        require(peer and peer.library == data_dir(), "SSH disconnected", 410)
        if p.get("op") == "close":
            _peers.pop(token)
    if p.get("op") == "close":
        with peer.lock:
            peer.close()
        return {}
    if p.get("op") in ("transfer", "transfer-status", "transfer-cancel"):
        from .remote_transfer import transfer
        return transfer(peer, p)
    if p.get("op") in ("folder", "add-folder"):
        with peer.lock:
            require(p.get("view_id", peer.view_id) == peer.view_id, "SSH workspace changed", 409)
            if p["op"] == "add-folder":
                return peer.attach(p.get("folder"))
            try:
                return peer.call(p)
            except AtlasError as exc:
                if p.get("keep_busy") and str(exc) in (
                    "Stop running tasks and the terminal first", "Shut down the kernels before changing folders",
                    "Transfer in progress"
                ):
                    return peer.attach(p["folder"])
                raise
    require(p.get("op") in ("tools", "environment-info", "environment-trash", "list", "filter", "read", "save", "create", "move", "copy", "trash", "folder", "browse", "packages",
                            "run", "status", "stop", "terminal", "input", "preview", "execution", "evaluate", "kernel", "specs", "ai-access"), "Unknown command")
    try:
        return peer.call(p, view_id=p.pop("view_id", None))
    except AtlasError as error:
        if error.status == 502:
            with _lock:
                _peers.pop(token, None)
        raise


def peer_for_view(view, *, for_chat=True):
    with _lock:
        peer = next((p for p in _peers.values() if p.view_id == view and p.library == data_dir()), None)
        require(peer and not peer.closed and peer.child.poll() is None, "SSH workspace disconnected", 410)
        require(not for_chat or peer.ai_read, "Remote folder access disabled", 403)
        return peer


@router.get("/media")
def media(view: str, path: str):
    # No session credential in a URL. This temporary view expires with the
    # directory. Only renderable media, never arbitrary HTML or scripts.
    mime = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
            ".webp": "image/webp", ".pdf": "application/pdf"}.get(Path(path).suffix.lower())
    require(mime, "Unsupported preview", 415)
    peer = peer_for_view(view, for_chat=False)
    record = peer.call({"op": "preview", "path": path}, view_id=view)
    return Response(base64.b64decode(record["content"], validate=True), media_type=mime,
                    headers={"Cache-Control":"private, no-store", "X-Content-Type-Options":"nosniff",
                             "Content-Security-Policy":"default-src 'none'; sandbox"})
