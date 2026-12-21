"""In-memory peer sent over OpenSSH stdin/stdout. POSIX or Windows, Python 3.8+.

No listener, install, local path mapping or database. All paths and processes
in this file belong to the authenticated remote account.
"""
import base64
import codecs
import hashlib
import json
import ntpath
import os
from pathlib import Path, PureWindowsPath
import queue
import re
import signal
import shutil
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time

WINDOWS = os.name == "nt"
if not WINDOWS:
    import fcntl
    import pty
    import termios

TEXT_LIMIT = 8 * 1024 * 1024
OUTPUT_LIMIT = 128 * 1024
TOOLS = {
    "python": ("python3", "python"), "quarto": ("quarto",),
    "wolfram": ("WolframKernel", "wolframscript", "MathKernel"),
    "julia": ("julia",), "r": ("Rscript",), "javascript": ("node",),
    "shell": ("bash", "sh", "zsh"), "sage": ("sage",), "maxima": ("maxima",),
    "cadabra": ("cadabra2",), "form": ("form",),
    "latex": ("pdflatex", "xelatex", "lualatex"),
    "c": ("cc", "gcc", "clang"), "cpp": ("c++", "g++", "clang++"),
    "fortran": ("gfortran", "ifort", "ifx"),
}


def check(ok, message):
    if not ok:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def read(path):
    check(path.is_file() and path.stat().st_size <= TEXT_LIMIT, "Expected a text file up to 8 MiB")
    with path.open("rb") as src:
        data = src.read(TEXT_LIMIT + 1)
    check(len(data) <= TEXT_LIMIT and b"\0" not in data, "Expected a UTF-8 text file")
    return data


def write(path, text, revision):
    data = text.encode()
    check(len(data) <= TEXT_LIMIT, "Maximum text size is 8 MiB")
    previous = path.stat()
    check(previous.st_nlink == 1 and os.access(path, os.W_OK), "Read-only or multiply linked file")
    if digest(data) == revision:
        check(not path.is_symlink() and digest(read(path)) == revision, "Remote file changed. Reload before saving.")
        return {"revision": revision}
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".atlas-edit-")
    try:
        with os.fdopen(fd, "wb") as dest:
            dest.write(data)
            dest.flush()
            if not WINDOWS:
                os.fchmod(dest.fileno(), stat.S_IMODE(previous.st_mode) & 0o777)
            os.fsync(dest.fileno())
        check(not path.is_symlink() and digest(read(path)) == revision, "Remote file changed. Reload before saving.")
        os.replace(tmp, path)
    finally:
        if os.path.lexists(tmp):
            os.unlink(tmp)
    return {"revision": digest(data)}


def tools(root):
    result = []
    seen = set()

    def add(family, p):
        # Keep the venv launcher path. Resolving its symlink bypasses the venv.
        key = (family, p)
        if key in seen or not p.is_file() or not os.access(p, os.X_OK):
            return
        seen.add(key)
        label = p.name
        if family == "python":
            config = p.parent.parent / "pyvenv.cfg"
            if config.is_file():
                label = p.parent.parent.name
                try:
                    with config.open() as src:
                        for line in src.read(4096).splitlines():
                            if line.split("=")[0].strip() == "version":
                                label += " · Python " + line.split("=")[1].strip()
                                break
                except (OSError, UnicodeError):
                    pass
        result.append({"family": family, "path": p.as_posix(), "label": label})

    home = Path.home()

    def add_env(folder):
        if WINDOWS:
            add("python", folder / "Scripts/python.exe")
            add("python", folder / "python.exe")
        else:
            add("python", folder / "bin/python")

    for folder in (root / ".venv", root / "venv", root / "env", root):
        add_env(folder)
    # Match the local picker for custom-named environments such as .test.
    try:
        with os.scandir(root) as folders:
            for item in folders:
                if not item.is_dir(follow_symlinks=False) or item.name in (".atlas", ".git", ".atlas-trash"):
                    continue
                folder = Path(item.path)
                if not link(folder) and ((folder / "pyvenv.cfg").is_file() or (folder / "conda-meta").is_dir()):
                    add_env(folder)
    except OSError:
        pass
    add("python", Path(sys.executable))
    for name in (".virtualenvs", ".pyenv/versions", "miniconda3/envs", "anaconda3/envs", "miniforge3/envs", ".conda/envs"):
        try:
            for folder in (home / name).iterdir():
                add_env(folder)
        except OSError:
            pass
    extra = [
        "/usr/local/bin", "/opt/homebrew/bin", str(home / ".local/bin"),
        "/Applications/Wolfram.app/Contents/MacOS", "/Applications/Mathematica.app/Contents/MacOS",
        "/Applications/Wolfram Engine.app/Contents/MacOS",
    ]
    if WINDOWS:
        extra = []
        programs = Path(os.environ.get("ProgramFiles", "C:/Program Files"))
        local = Path(os.environ.get("LOCALAPPDATA", home / "AppData/Local"))
        for base, pattern, family in (
                (local, "Programs/Python/Python*/python.exe", "python"),
                (programs, "Python*/python.exe", "python"),
                (programs, "Wolfram Research/*/*/WolframKernel.exe", "wolfram"),
                (programs, "Wolfram Research/WolframScript/wolframscript.exe", "wolfram"),
                (programs, "R/R-*/bin/Rscript.exe", "r"),
                (local, "Programs/Julia*/bin/julia.exe", "julia")):
            try:
                for p in base.glob(pattern):
                    add(family, p)
            except OSError:
                pass
        for base in (home, Path(os.environ.get("ProgramData", "C:/ProgramData"))):
            for name in ("miniconda3", "anaconda3", "miniforge3"):
                add_env(base / name)
    for directory in dict.fromkeys(os.get_exec_path() + extra):
        if os.path.isabs(directory) and not (WINDOWS and Path(directory).name.lower() == "windowsapps"):
            for family, names in TOOLS.items():
                for name in names:
                    add(family, Path(directory) / (name + ".exe" if WINDOWS else name))
    if not WINDOWS:
        for p in Path("/usr/local/Wolfram").glob("*/*/Executables/WolframKernel"):
            add("wolfram", p)
    # Prefer the kernel for .wl files even when the script launcher occurs
    # earlier on PATH (the two launchers may use different installations).
    result.sort(key=lambda r: r["family"] == "wolfram" and "script" in r["label"].lower())
    return result


def arguments(family, executable, path):
    exe = str(executable)
    if family == "python":
        if path.suffix.lower() == ".ipynb":
            # A kernelspec named python3 can point to a different install.
            # Override its launcher in memory, preserving the original notebook.
            return [exe, "-B", "-u", "-c", """import nbformat,sys
from nbclient import NotebookClient
from jupyter_client import KernelManager
nb = nbformat.read(sys.argv[1], as_version=4)
km = KernelManager(kernel_name='python3')
km.kernel_spec.argv = [sys.executable, '-B', '-m', 'ipykernel_launcher', '-f', '{connection_file}']
client = NotebookClient(nb, km=km, timeout=None)
try:
    client.execute()
    for cell in nb.cells:
        for output in cell.get('outputs', []):
            print(output.get('text', output.get('data', {}).get('text/plain', '')))
finally:
    if km.has_kernel:
        km.shutdown_kernel(now=True)
""", str(path)]
        return [exe, "-B", "-u", str(path)]
    if family == "wolfram":
        return [exe, "-file" if executable.name.lower().startswith("wolframscript") else "-script", str(path)]
    if family == "maxima":
        return [exe, "--very-quiet", "-b", str(path)]
    if family == "latex":
        return [exe, "-interaction=nonstopmode", "-halt-on-error", "-file-line-error",
                "-no-shell-escape", "-synctex=1", "./" + path.name]
    if family in ("c", "cpp", "fortran"):
        # A unique temporary executable per invocation. Source and data paths
        # are argv entries, never fragments of shell code.
        return [sys.executable, "-IB", "-c",
                "import sys,subprocess,tempfile\nwith tempfile.TemporaryDirectory() as d:\n"
                " out=d+('/app.exe' if sys.platform=='win32' else '/app')\n rc=subprocess.call(sys.argv[1:]+['-o',out],cwd=d)\n"
                " sys.exit(rc or subprocess.call([out]))", exe, str(path)]
    return [exe, str(path)]


def remote_build(path):
    """Keep TeX intermediates together without evaluating arbitrary Perl."""
    folder = Path("build")
    rc = path.parent / ".latexmkrc"
    if not link(rc) and rc.is_file() and rc.stat().st_size < 128 * 1024:
        match = re.search(r"""(?m)^\s*\$out_dir\s*=\s*(['"])([\w ./-]+)\1\s*;""",
                          rc.read_text(errors="replace"))
        if match:
            value = Path(match[2])
            if value.parts and not value.anchor and not any(p.startswith(".") for p in value.parts):
                folder = value
    dest = path.parent / folder
    check(dest.resolve() == dest and not link(dest), "Invalid TeX output directory")
    dest.mkdir(parents=True, exist_ok=True)
    return dest


def publish_tex(source, revision, stage, success):
    check(source.resolve() == source and stage.resolve() == stage and not link(stage),
          "The build folder changed")
    check(digest(source.read_bytes()) == revision, "Source changed during compilation. Compile again.")
    if success:
        check((stage / (source.stem + ".pdf")).is_file(), "Missing compiled PDF")
    outputs = []
    for out in stage.rglob("*"):
        if link(out) or not out.is_file() or out.resolve() != out:
            continue
        rel = out.relative_to(stage)
        if rel.name == source.stem + ".pdf" and len(rel.parts) == 1:
            if not success:
                continue
            dest = source.parent / out.name
        elif rel.name in (source.stem + ".synctex.gz", source.stem + ".synctex") and len(rel.parts) == 1:
            if not success:
                continue
            dest = source.parent / out.name
        elif out.suffix.lower() in (".log", ".blg") or (success and out.suffix.lower() in
                (".aux", ".bbl", ".fls", ".out", ".toc", ".lof", ".lot", ".nav", ".snm",
                 ".vrb", ".bcf", ".idx", ".ind", ".ilg", ".fdb_latexmk")):
            dest = stage.parent / rel
        else:
            continue
        check(dest.resolve() == dest and not link(dest) and (not dest.exists() or dest.is_file()),
              "Invalid TeX product path")
        outputs.append((out, dest))
    for out, dest in sorted(outputs, key=lambda pair: pair[1].suffix == ".pdf"):
        dest.parent.mkdir(parents=True, exist_ok=True)
        os.replace(out, dest)


class Task:
    def __init__(self, argv, cwd, terminal=False, *, tex=None):
        self.master = None
        self.output = ""
        self.offset = 0
        self.lock = threading.Lock()
        self.started = time.monotonic()
        self.ended = None
        self.code = None
        slave = None
        if terminal:
            check(not WINDOWS, "Windows terminals use a separate SSH channel")
            self.master, slave = pty.openpty()
            self.pending = queue.Queue(maxsize=128)
            self.resize(90, 24)
            # This PTY bootstrap can also run from the signed Mac bundle.
            # Isolated Python ignores PYTHONDONTWRITEBYTECODE, so use -B.
            argv = [sys.executable, "-IB", "-c",
                    "import fcntl,termios,os,sys;fcntl.ioctl(0,termios.TIOCSCTTY,0);os.execv(sys.argv[1],sys.argv[1:])",
                    *argv]
        self.tex = tex
        self.stage = self.cache = None
        env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}
        try:
            if not terminal:
                self.cache = tempfile.TemporaryDirectory(prefix="atlas-run-")
                env.update(TMPDIR=self.cache.name, TEMP=self.cache.name, TMP=self.cache.name,
                           XDG_CACHE_HOME=self.cache.name, MPLCONFIGDIR=self.cache.name,
                           R_HISTFILE=os.devnull, CLANG_MODULE_CACHE_PATH=self.cache.name)
            if tex:
                raw = tex.read_bytes()
                self.revision = digest(raw)
                self.stage = tempfile.TemporaryDirectory(dir=remote_build(tex), prefix=".atlas-tex-")
                stage = Path(self.stage.name)
                for sub in re.findall(r"\\include\s*\{([\w ./-]+)\}", raw.decode(errors="replace")):
                    parent = Path(sub).parent
                    if not parent.anchor and all(not part.startswith(".") for part in parent.parts):
                        (stage / parent).mkdir(parents=True, exist_ok=True)
                argv = [argv[0], "-output-directory=" + str(stage), *argv[1:]]
            self.process = subprocess.Popen(
                argv, cwd=cwd, stdin=slave if terminal else subprocess.DEVNULL,
                stdout=slave if terminal else subprocess.PIPE, stderr=subprocess.STDOUT,
                start_new_session=not WINDOWS,
                creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if WINDOWS else 0,
                env={**env, **({"TERM": "xterm-256color"} if terminal else {}),
                     **({"PYTHONIOENCODING": "utf-8"} if WINDOWS else {})})
        except BaseException:
            for temp in (self.stage, self.cache):
                if temp:
                    temp.cleanup()
            if self.master is not None:
                os.close(self.master)
            raise
        finally:
            if slave is not None:
                os.close(slave)
        if terminal:
            threading.Thread(target=self._input, daemon=True).start()
        threading.Thread(target=self._drain, daemon=True).start()

    def _input(self):
        # A long paste can fill the PTY while the program is printing. Keep
        # draining output and accepting stop/status requests independently.
        with self.lock:
            if self.master is None:
                return
            fd = os.dup(self.master)
        try:
            while True:
                try:
                    data = self.pending.get(timeout=0.5)
                except queue.Empty:
                    if self.master is None:
                        return
                    continue
                data = memoryview(data)
                while data:
                    data = data[os.write(fd, data):]
        except OSError:
            pass
        finally:
            os.close(fd)

    def _drain(self):
        decode = codecs.getincrementaldecoder("utf-8")("replace")
        fd = self.master if self.master is not None else self.process.stdout.fileno()
        try:
            while True:
                chunk = os.read(fd, 16384)
                text = decode.decode(chunk, final=not chunk)
                with self.lock:
                    self.output += text
                    self.offset += len(text)
                    self.output = self.output[-OUTPUT_LIMIT:]
                if not chunk:
                    break
        except OSError:
            pass  # PTY hangup
        finally:
            if self.master is not None:
                with self.lock:
                    os.close(self.master)
                    self.master = None
            else:
                self.process.stdout.close()
            code = self.process.wait()
            try:
                if self.tex:
                    publish_tex(self.tex, self.revision, Path(self.stage.name), code == 0)
            except (OSError, ValueError) as exc:
                code = code or 1
                msg = "\n" + str(exc) + "\n"
                with self.lock:
                    self.output = (self.output + msg)[-OUTPUT_LIMIT:]
                    self.offset += len(msg)
            finally:
                for temp in (self.stage, self.cache):
                    if temp:
                        try:
                            temp.cleanup()
                        except OSError:
                            pass
            with self.lock:
                self.ended, self.code = time.monotonic(), code

    def state(self, offset):
        with self.lock:
            start = self.offset - len(self.output)
            return {"offset": self.offset, "text": self.output[max(0, offset - start):],
                    "truncated": offset < start, "code": self.code,
                    "elapsed": round((self.ended or time.monotonic()) - self.started, 2)}

    def resize(self, cols, rows):
        fcntl.ioctl(self.master, termios.TIOCSWINSZ,
                    struct.pack("HHHH", min(max(rows, 2), 1000), min(max(cols, 2), 2000), 0, 0))

    def send_input(self, req):
        with self.lock:
            check(self.master is not None, "Terminal closed")
            if "cols" in req:
                self.resize(req["cols"], req["rows"])
            if req.get("data"):
                data = req["data"].encode()
                check(len(data) <= 65536, "Terminal input chunk too large")
                check(not self.pending.full(), "Terminal input buffer full")
                self.pending.put_nowait(data)

    def stop(self, sig=signal.SIGTERM):
        if self.process.poll() is None:
            if WINDOWS:
                # There is no killpg on Windows. Limit termination to this
                # task's own process tree, including any notebook kernel.
                tool = Path(os.environ["SystemRoot"]) / "System32/taskkill.exe"
                try:
                    subprocess.run([str(tool), "/PID", str(self.process.pid), "/T", "/F"],
                                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL, timeout=3)
                except (OSError, subprocess.TimeoutExpired):
                    pass
                if self.process.poll() is None:
                    self.process.terminate()
                return
            with self.lock:
                if self.master is not None:
                    try:
                        foreground = os.tcgetpgrp(self.master)
                        if foreground > 0 and foreground != self.process.pid:
                            os.killpg(foreground, sig)
                    except OSError:
                        pass
            try:
                os.killpg(self.process.pid, sig)
            except ProcessLookupError:
                pass


def windows_relative(name):
    # The wire format always uses forward slashes. Reject drive-relative
    # paths, alternate streams, device names and Windows path aliases.
    if any(c in name for c in '\\:<>"|?*'):
        return False
    for part in name.split("/"):
        if not part or part.endswith((" ", ".")):
            return False
        reserved = ntpath.isreserved(part) if hasattr(ntpath, "isreserved") else PureWindowsPath(part).is_reserved()
        if reserved:
            return False
    return True


def link(path):
    if not WINDOWS:
        return path.is_symlink()
    try:
        info = path.lstat()
        # Cloud placeholders can also be reparse points. Only block links and
        # junctions which redirect the path outside the chosen hierarchy.
        return stat.S_ISLNK(info.st_mode) or getattr(info, "st_reparse_tag", 0) == getattr(
            stat, "IO_REPARSE_TAG_MOUNT_POINT", 0xA0000003)
    except FileNotFoundError:
        return False


def accessible_folder(folder, root=None):
    try:
        if isinstance(folder, Path):
            folder = str(folder)
        check(isinstance(folder, str) and len(folder) <= 4096 and "\0" not in folder, "Invalid folder")
        if WINDOWS and isinstance(folder, str) and len(folder) == 2 and folder[1] == ":":
            folder += "/"
        path = Path(folder or "~").expanduser()
        if root and not path.is_absolute():
            path = root / path
        path = path.resolve(strict=True)
        check(path.is_dir() and os.access(path, os.R_OK | os.X_OK), "Choose an accessible folder")
        return path
    except (OSError, RuntimeError) as exc:
        raise ValueError("Cannot open remote folder: " + str(exc)) from exc


def directory_rows(directory):
    # Individual Windows system directories can deny even a reparse-point
    # check. They must not prevent browsing the rest of the drive.
    with os.scandir(directory) as entries:
        for entry in entries:
            if entry.name.startswith(".atlas-transfer-"):
                continue
            try:
                redirect = link(Path(entry.path)) if WINDOWS else entry.is_symlink()
                yield {"name": entry.name, "folder": entry.is_dir(follow_symlinks=False), "link": redirect}
            except OSError:
                continue


if __name__ != "__main__":
    from .ssh_execution import execution, specs
    from .ssh_transfer import TransferEndpoint
# EMBED_TRANSFER
# EMBED_EXECUTION


def copy_entry(source, destination):
    check(not link(source), "Cannot copy symbolic links")
    if source.is_dir():
        destination.mkdir()
        for child in source.iterdir():
            copy_entry(child, destination / child.name)
    else:
        check(source.is_file(), "Cannot copy a special file")
        with source.open("rb") as src, destination.open("xb") as dest:
            shutil.copyfileobj(src, dest)
        shutil.copymode(source, destination)


def search_entries(root, query):
    # A filter should not tie up the SSH channel on a large shared filesystem.
    needle = query.strip().casefold()
    check(needle and len(needle) <= 512, "Invalid filter")
    pending, found, seen = [root], [], 0
    deadline = time.monotonic() + 1.5
    while pending:
        folder = pending.pop()
        try:
            with os.scandir(folder) as entries:
                for entry in entries:
                    if (entry.name in (".git", ".atlas", ".atlas-trash", "__pycache__")
                            or entry.name.startswith(".atlas-transfer-") or link(Path(entry.path))):
                        continue
                    is_dir = entry.is_dir(follow_symlinks=False)
                    if is_dir:
                        pending.append(Path(entry.path))
                    path = Path(entry.path).relative_to(root).as_posix()
                    if needle in path.casefold():
                        found.append({"name": path, "folder": is_dir})
                    seen += 1
                    if len(found) >= 200 or seen >= 30000 or time.monotonic() >= deadline:
                        return {"items": found, "partial": True}
        except OSError:
            continue
    return {"items": found, "partial": False}


class Workspace:
    def __init__(self, folder):
        self.root = accessible_folder(folder)
        self.tasks = {}
        self.kernels = {}
        self.transfers = TransferEndpoint()

    def path(self, name, root_ok=False):
        check(isinstance(name, str) and (root_ok or name) and not name.startswith("/")
              and not any(x in ("..", ".") for x in name.split("/")), "Invalid remote path")
        check(not WINDOWS or not name or windows_relative(name), "Invalid remote path")
        p = self.root / name
        check(not WINDOWS or not link(p), "Path outside the folder or symbolic link")
        check((root_ok or p != self.root) and p.resolve() == p, "Path outside the folder or symbolic link")
        return p

    def environment(self, req):
        """Only offer Trash inside this peer's opened folder. Never touch a system install."""
        executable = Path(req["executable"])
        check(executable.is_absolute() and ".." not in executable.parts, "Invalid remote runtime")
        info = {"kind": "runtime", "disk": False, "path": executable.as_posix(), "label": executable.name}
        folder = executable.parent
        if folder.name in ("bin", "Scripts"):
            folder = folder.parent
        elif not WINDOWS or executable.name.lower() != "python.exe":
            return info
        if self.root not in folder.parents:
            return info
        if any(folder == p or folder in p.parents for p in (Path.home(), Path(sys.prefix), Path(sys.base_prefix))):
            return info
        try:
            if (link(folder) or link(executable.parent) or folder.resolve() != folder
                    or folder.is_mount() or (folder / ".git").exists() or not executable.is_file()):
                return info
            if (folder / "conda-meta").is_dir():
                marker = folder / "conda-meta/history"
                if link(marker.parent) or any((folder / name).exists() for name in ("envs", "pkgs", "condabin")):
                    return info
            else:
                marker = folder / "pyvenv.cfg"
                if not marker.is_file() or link(marker) or marker.stat().st_size > 65536:
                    return info
                if not re.search(r"(?im)^home\s*=\s*\S", marker.read_text(errors="replace")):
                    return info
            if not marker.is_file() or link(marker):
                return info
            directory, signature = folder.stat(), marker.stat()
        except (OSError, RuntimeError, ValueError):
            return info
        stamp = [executable.as_posix(), directory.st_dev, directory.st_ino,
                 signature.st_ino, signature.st_mtime_ns]
        return {"kind": "venv", "disk": True, "path": folder.as_posix(), "label": folder.name,
                "token": digest(json.dumps(stamp).encode())}

    def dispatch(self, req):
        op = req["op"]
        name = req.get("path", "")
        if op in ("environment-info", "environment-trash"):
            target = self.environment(req)
            if op == "environment-info":
                return target
            check(target["disk"] and target["token"] == req.get("token")
                  and target["label"] == req.get("confirm"), "Remote environment changed. Select it again.")
            folder = Path(target["path"])
            for kernel in self.kernels.values():
                active = kernel.public() or {}
                check(not any(folder in Path(active.get(k) or "").parents for k in ("runtime", "wolfram")),
                      "Shut down the remote kernel first")
            check(not any(t.code is None and folder in Path(getattr(t, "executable", "")).parents
                          for t in self.tasks.values()), "Stop the running file first")
            return self.dispatch({"op": "trash", "path": folder.relative_to(self.root).as_posix()})
        if op in ("evaluate", "execution", "kernel"):
            return execution(self, req)
        if op == "specs":
            return specs(req["executable"])
        if op == "hello":
            return {"root": self.root.as_posix(), "home": Path.home().as_posix(), "python": sys.version.split()[0]}
        if op == "transfer-frame":
            return self.transfers.dispatch(req, self.path)
        if op in ("folder", "browse"):
            directory = accessible_folder(req["folder"], self.root)
            if op == "browse":
                children = sorted((r["name"] for r in directory_rows(directory)
                                   if r["folder"] and not r["link"]), key=str.casefold)
                drives = []
                if WINDOWS:
                    import ctypes
                    mask = ctypes.windll.kernel32.GetLogicalDrives()
                    drives = [chr(65+i) + ":/" for i in range(26) if mask & (1 << i)]
                return {"root": directory.as_posix(), "parent": directory.parent.as_posix(),
                        "folders": children, "drives": drives}
            check(not self.transfers.active, "Transfer in progress")
            check(all(t.code is not None for t in self.tasks.values()), "Stop running tasks and the terminal first")
            check(not any(k.public() for k in self.kernels.values()), "Shut down the kernels before changing folders")
            self.kernels.clear()
            self.root = directory
            self.tasks.clear()
            return {"root": directory.as_posix()}
        if op == "list":
            folder = self.path(name, True)
            rows = directory_rows(folder)
            return {"entries": sorted(rows, key=lambda r: (not r["folder"], r["name"].casefold()))}
        if op == "filter":
            return search_entries(self.root, req["query"])
        if op == "tools":
            return {"items": tools(self.root)}
        if op == "read":
            path = self.path(name)
            try:
                data = read(path)
                return {"text": data.decode(), "revision": digest(data)}
            except ValueError:
                if not req.get("allow_preview") or not path.is_file():
                    raise
                return {"size": path.stat().st_size, "preview_only": True}
        if op == "preview":
            file = self.path(name)
            check(file.is_file() and file.stat().st_size <= 24 * 1024**2, "Preview limit is 24 MiB")
            with file.open("rb") as stream:
                data = stream.read(24 * 1024**2 + 1)
            check(len(data) <= 24 * 1024**2, "Preview limit is 24 MiB")
            return {"content": base64.b64encode(data).decode()}
        if op == "save":
            return write(self.path(name), req["text"], req["revision"])
        if op == "create":
            target = self.path(name)
            if req.get("folder"):
                target.mkdir()
            else:
                if target.suffix.lower() == ".ipynb":
                    with target.open("x", encoding="utf-8") as out:
                        json.dump({"nbformat": 4, "nbformat_minor": 5, "metadata": {}, "cells": [
                            {"id": os.urandom(6).hex(), "cell_type": "code", "metadata": {}, "source": [],
                             "execution_count": None, "outputs": []}]}, out, indent=1)
                else:
                    target.touch(exist_ok=False)
            return {}
        if op == "copy":
            source, dest = self.path(name), self.path(req["target"])
            check(source not in dest.parents and not os.path.lexists(dest), "Invalid destination or already exists")
            copy_entry(source, dest)
            return {}
        if op in ("move", "trash"):
            source = self.path(name)
            check(not any(k.public() and (p == name or p.startswith(name + "/")) for p,k in self.kernels.items()),
                  "Shut down the kernel before moving this file")
            check(not any(t.code is None and (key == name or key.startswith(name + "/"))
                          for key, t in self.tasks.items()), "Stop the running file first")
            if op == "trash":
                trash = self.path(".atlas/trash")
                check(name.split("/")[0] not in (".atlas", ".atlas-trash"), "Already in Trash")
                trash.mkdir(parents=True, exist_ok=True)
                dest = trash / (str(time.time_ns()) + "-" + source.name)
            else:
                dest = self.path(req["target"])
            check(not os.path.lexists(dest), "Destination already exists")
            source.rename(dest)
            return {"target": dest.relative_to(self.root).as_posix()}
        if op in ("run", "terminal", "packages"):
            key = name if op == "run" else ("/packages" if op == "packages" else "")
            check(key not in self.tasks or self.tasks[key].code is not None, "Already running")
            for old in list(self.tasks):
                if len(self.tasks) >= 16 and self.tasks[old].code is not None:
                    del self.tasks[old]
            if op == "terminal":
                self.tasks[key] = Task([os.environ.get("SHELL") or "/bin/sh", "-i"], self.root, True)
            elif op == "packages":
                exe = Path(req["executable"]).expanduser()
                check(exe.is_absolute() and exe.is_file() and os.access(exe, os.X_OK), "Select a remote executable")
                flags = {
                    "python": ["-IB", "-m", "pip", "list", "--disable-pip-version-check"],
                    "julia": ["--startup-file=no", "--project=.", "-e", "using Pkg; Pkg.status()"],
                    "r": ["--vanilla", "-e", 'print(installed.packages()[,c("Package","Version")])'],
                    "wolfram": ["-code" if exe.name.lower().startswith("wolframscript") else "-run",
                                'Print[PacletFind[]];Quit[]'],
                }
                self.tasks[key] = Task([str(exe), *flags[req["family"]]], self.root)
            else:
                path = self.path(name)
                check(digest(read(path)) == req["revision"], "Remote file changed. Reload before running.")
                family = req["family"]
                exe = Path(req["executable"]).expanduser()
                check(family in TOOLS and exe.is_absolute() and exe.is_file() and os.access(exe, os.X_OK),
                      "Select a remote executable")
                self.tasks[key] = Task(arguments(family, exe, path), path.parent, tex=path if family == "latex" else None)
            if op != "terminal":
                self.tasks[key].executable = str(exe)
            return {}
        if op == "status":
            offsets = req.get("offsets", {})
            return {"jobs": {key: task.state(int(offsets.get(key, 0))) for key, task in self.tasks.items()},
                    "kernels": [name for name, k in self.kernels.items() if k.public()]}
        if op == "input":
            self.tasks[""].send_input(req)
            return {}
        if op == "stop":
            task = self.tasks[name]
            task.stop(signal.SIGKILL if req.get("force") and not WINDOWS else signal.SIGTERM)
            return {}
        raise ValueError("Unknown workspace command")

    def close(self):
        self.transfers.close()
        for kernel in self.kernels.values():
            kernel.close()
        for task in self.tasks.values():
            if not hasattr(task, "kernel") or task.kernel is None:
                task.stop(signal.SIGTERM if WINDOWS else signal.SIGHUP)
        for task in self.tasks.values():
            try:
                runner = getattr(task, "task", task)
                if runner:
                    runner.process.wait(timeout=0.3)
            except subprocess.TimeoutExpired:
                task.stop(signal.SIGTERM if WINDOWS else signal.SIGKILL)


def serve():
    # Each folder has its own tools, jobs, terminal and kernels. A single SSH
    # login carries their requests, including on password-only servers.
    workspaces = {}
    try:
        for line in sys.stdin.buffer:
            try:
                request = json.loads(line)
                slot = request.get("workspace", "")
                if not workspaces:
                    check(request["op"] == "hello", "Missing handshake")
                    workspaces[slot] = Workspace(request["folder"])
                if request["op"] == "close":
                    break
                workspace = workspaces[slot]
                if request["op"] == "attach":
                    new = request["new"]
                    check(new and new not in workspaces, "Invalid workspace")
                    child = Workspace(accessible_folder(request["folder"], workspace.root).as_posix())
                    workspaces[new] = child
                    result = {"ok": child.dispatch({"op": "hello"})}
                elif request["op"] == "detach":
                    workspaces.pop(slot).close()
                    result = {"ok": {}}
                else:
                    result = {"ok": workspace.dispatch(request)}
            except Exception as exc:
                result = {"error": str(exc)[:900]}
            sys.stdout.buffer.write(b"ATLAS/1 " + json.dumps(result, ensure_ascii=True).encode() + b"\n")
            sys.stdout.buffer.flush()
    finally:
        for workspace in workspaces.values():
            workspace.close()


if __name__ == "__main__":
    serve()
