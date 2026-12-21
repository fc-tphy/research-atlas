"""Read display metadata for local runtimes without creating an environment or a kernel."""

import functools
import glob
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from threading import Lock

PYTHON_NAME = re.compile(r"(?:python(?:w|[23](?:\.\d+)?t?)?|pypy3?)(?:\.exe)?$", re.I)
VERSION = re.compile(
    r"(?<![\w.])v?(\d+\.\d+(?:\.\d+)*(?:(?:[-+]|rc|a|b)\w[\w.-]*)?)", re.I
)

# -I -S ignores user and environment startup hooks. Read package metadata without
# importing ipykernel or executing .pth files from the selected environment.
PYTHON_PATHS = """
import importlib.util, json, os, platform, sys, sysconfig
from pathlib import Path
exe = Path(sys.argv[1])
root = exe.parent.parent
cfg = root / 'pyvenv.cfg'
base = getattr(sys, '_base_executable', None) or sys.executable
prefix = str(root) if cfg.is_file() else sys.prefix
def sites(prefix):
    variables = dict(base=prefix, platbase=prefix)
    scheme = 'nt' if os.name == 'nt' else 'posix_prefix'
    return [sysconfig.get_path(key, scheme=scheme, vars=variables) for key in ('purelib','platlib')]
paths = sites(prefix)
settings = {}
if cfg.is_file():
    for line in cfg.read_text(errors='replace').splitlines():
        key, _, value = line.partition('=')
        settings[key.strip().lower()] = value.strip().lower()
    if settings.get('include-system-site-packages') == 'true':
        paths += sites(sys.base_prefix)
if not cfg.is_file() or settings.get('include-system-site-packages') == 'true':
    paths += [sysconfig.get_path('purelib'), sysconfig.get_path('platlib')]
"""

PYTHON_INFO = PYTHON_PATHS + """
kernel = ''
try:
    from importlib.metadata import Distribution
    dist = next(Distribution.discover(name='ipykernel', path=paths), None)
    if dist:
        kernel = dist.version
except (ImportError, OSError, ValueError):
    pass
print(json.dumps(dict(version=platform.python_version(), base_executable=base,
    can_create=all(importlib.util.find_spec(mod) is not None for mod in ('venv', 'ensurepip')),
    kernel_version=kernel)))
"""


def stamp(path):
    try:
        info = Path(path).stat()
        return (info.st_dev, info.st_ino, info.st_mtime_ns, info.st_size)
    except (OSError, ValueError):
        return None


def version_env(scratch):
    env = {
        key: os.environ[key]
        for key in ("PATH", "LANG", "LC_CTYPE", "SYSTEMROOT")
        if key in os.environ
    }
    return {
        **env,
        "LC_ALL": "C",
        "HOME": str(scratch),
        "TMPDIR": str(scratch),
        "XDG_CACHE_HOME": str(scratch),
        "XDG_CONFIG_HOME": str(scratch),
        "PYTHONDONTWRITEBYTECODE": "1",
        "HISTFILE": os.devnull,
    }


@functools.lru_cache(maxsize=256)
def _read(path, family, fingerprint, scratch):
    if family == "python":
        args = [path, "-ISB", "-c", PYTHON_INFO, path]
    else:
        flag = (
            "-v"
            if family == "form" or (family == "latex" and Path(path).name == "latexmk")
            else "--version"
        )
        if family == "wolfram":
            flag = "-version"
        if family == "shell" and Path(path).name in ("sh", "dash"):
            return {}
        args = [path, flag]
    try:
        result = subprocess.run(
            args,
            cwd=scratch,
            env=version_env(scratch),
            capture_output=True,
            text=True,
            errors="replace",
            stdin=subprocess.DEVNULL,
        )
        if result.returncode:
            return {}
        if family == "python":
            value = json.loads(result.stdout.strip().splitlines()[-1])
            return value if isinstance(value, dict) and value.get("version") else {}
        for line in (result.stdout + "\n" + result.stderr).splitlines():
            match = VERSION.search(line)
            if match:
                return {"version": match[1].rstrip(".-")}
    except (OSError, ValueError, IndexError):
        pass
    return {}


def metadata(path, family, scratch):
    if not path or not Path(path).is_absolute() or not os.access(path, os.X_OK):
        return {}
    signature = stamp(path)
    if not signature:
        return {}
    root = Path(path).parent.parent
    key = (signature, stamp(root / "pyvenv.cfg"))
    if family == "python":
        # Installing/removing ipykernel updates its site-packages directory.
        try:
            key += tuple(
                stamp(p) for p in sorted((root / "lib").glob("python*/site-packages"))
            )
        except OSError:
            pass
    return _read(str(path), family, key, str(scratch))


def kernel_python(row):
    if row.get("kind") == "python-kernel":
        return True
    return row.get("language", "").casefold() in ("python", "python3") and bool(
        PYTHON_NAME.fullmatch(Path(row.get("binary", "")).name)
    )


def missing_reason(binary):
    if not binary:
        return "executable_missing"
    path = Path(binary)
    if (
        sys.platform == "darwin"
        and len(path.parts) > 2
        and path.parts[:2] == ("/", "Volumes")
    ):
        if not (Path("/Volumes") / path.parts[2]).exists():
            return "volume_unmounted"
    if path.is_symlink() and not path.exists():
        return "broken_symlink"
    return "not_executable" if path.is_file() else "executable_missing"


def python_paths(dirs):
    # Look in interpreter registries and installation bins, never walk research folders.
    home = Path.home()
    bins = [Path(d) for d in dirs if d]
    for pattern in (
        str(Path(os.getenv("PYENV_ROOT", home / ".pyenv")) / "versions/*/bin"),
        str(
            Path(os.getenv("UV_PYTHON_INSTALL_DIR", home / ".local/share/uv/python"))
            / "*/bin"
        ),
        "/Library/Frameworks/Python.framework/Versions/*/bin",
        "/opt/homebrew/opt/python@*/bin",
        "/usr/local/opt/python@*/bin",
    ):
        bins.extend(Path(p) for p in sorted(glob.glob(pattern)))
    for key in ("VIRTUAL_ENV", "CONDA_PREFIX"):
        if os.environ.get(key):
            bins.append(Path(os.environ[key]) / "bin")
    try:
        bins.extend(
            Path(line) / "bin"
            for line in (home / ".conda/environments.txt").read_text().splitlines()
            if line.startswith("/")
        )
    except OSError:
        pass
    paths = []
    for directory in dict.fromkeys(bins):
        if directory.is_absolute():
            paths.extend(
                str(p)
                for p in sorted(directory.glob("python*"))
                if PYTHON_NAME.fullmatch(p.name)
            )
    base = getattr(sys, "_base_executable", "")
    if base:
        paths.append(base)
    return paths


_kernel_info = {}
_info_lock = Lock()


def kernel_key(row):
    path = row.get("target", "")
    return (
        row.get("family"),
        row.get("kind"),
        path,
        stamp(path),
        row.get("binary"),
        stamp(row["binary"]) if row.get("binary") else None,
    )


def remember_version(row, info):
    with _info_lock:
        if len(_kernel_info) >= 256:
            _kernel_info.pop(next(iter(_kernel_info)))
        _kernel_info[kernel_key(row)] = info


def refresh():
    _read.cache_clear()
    with _info_lock:
        _kernel_info.clear()


def describe_row(row, languages, scratch):
    family = row["family"]
    target = row.get("binary") or row.get("target")
    if not row.get("available"):
        row.setdefault("unavailable_reason", missing_reason(target))
        if row["unavailable_reason"] == "volume_unmounted":
            row["volume"] = Path(target).parts[2]
        return
    with _info_lock:
        observed = _kernel_info.get(kernel_key(row), {})
    if observed and (family == "jupyter" or row.get("kind") == "kernel" or row.get("probe_on_request")):
        row.update(observed)
        return
    if row.get("probe_on_request"):
        return
    if family == "jupyter":
        if kernel_python(row):
            family = "python"
        else:
            family = row.get("language", "").lower()
            if family not in languages or Path(target).name not in languages[family][2]:
                return
    # Custom commands and notebook launcher scripts may perform real work. Only
    # inspect an unrecognised command when the user explicitly tests it.
    if not (
        PYTHON_NAME.fullmatch(Path(target).name)
        if family == "python"
        else Path(target).name in languages[family][2]
    ):
        row.update(observed)
        return
    info = metadata(target, family, scratch)
    if info:
        row.update(info, version_language=languages[family][0])
        if family == "python" and row.get("kernel_version"):
            row["kernel_implementation"] = "ipykernel"


def bases(rows, scratch):
    found = {}
    for row in rows:
        base = row.get("base_executable")
        if not base:
            continue
        identity = str(Path(base).resolve())
        target = Path(row["target"])
        is_venv = (target.parent.parent / "pyvenv.cfg").is_file()
        candidate = str(base if is_venv else target)
        previous = found.get(identity)
        if previous and len(previous["target"]) <= len(candidate):
            continue
        info = metadata(candidate, "python", scratch)
        if info and info.get("can_create"):
            found[identity] = {
                "target": candidate,
                "version": info["version"],
                "base_executable": base,
            }
    return list(found.values())
