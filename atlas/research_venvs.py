"""Manage shared Python runtimes at explicit, user-selected filesystem locations."""

import contextlib
import fcntl
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from uuid import UUID, uuid4

from packaging.requirements import InvalidRequirement, Requirement

from . import kernel_catalog, research_environments as envs, runtime_removal
from .store import AtlasError, data_path, db, dump, require, set_setting, sha, uid

MARKER = ".research-atlas-venv"

_BOOTSTRAP = """
import ensurepip, runpy, sys
from pathlib import Path
wheels = sorted(Path(ensurepip.__file__).with_name("_bundled").glob("*.whl"))
pip = next((str(w) for w in wheels if w.name.startswith("pip-")), None)
if pip:
    sys.path.insert(0, pip)
    sys.argv = ["pip", "install", "--no-index", "--no-compile", *map(str, wheels)]
    runpy.run_module("pip", run_name="__main__")
else:
    ensurepip.bootstrap(default_pip=True)
"""


def existing_folder(value):
    require(isinstance(value, str) and value.strip(), "请选择已有的保存目录")
    try:
        path = Path(value).expanduser()
        require(path.is_absolute(), "请选择已有的保存目录")
        path = path.resolve(strict=True)
    except (OSError, ValueError, RuntimeError) as exc:
        raise AtlasError("请选择已有的保存目录") from exc
    require(path.is_dir(), "请选择已有的保存目录")
    return path


def folder_name(value):
    require(
        isinstance(value, str)
        and value.strip()
        and value not in (".", "..")
        and value == Path(value).name
        and "\x00" not in value,
        "请填写单个环境文件夹名称",
    )
    return value


def display_name(value, default):
    label = value.strip() if isinstance(value, str) else ""
    label = label or default
    require(isinstance(label, str) and 0 < len(label) <= 100, "请填写运行环境名称")
    return label


def interpreter(folder):
    return folder / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


@contextlib.contextmanager
def scratch_space():
    area = data_path("runtime/venv-builds")
    area.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=area) as tmp:
        scratch = Path(tmp)
        environment = {
            **os.environ,
            **envs.runtime_env(scratch),
            "PIP_CACHE_DIR": str(data_path("runtime/pip-cache")),
            "PIP_CONFIG_FILE": os.devnull,
            "PIP_DISABLE_PIP_VERSION_CHECK": "1",
            "PIP_NO_INPUT": "1",
        }
        for variable in (
            "PYTHONHOME",
            "PYTHONPATH",
            "PYTHONUSERBASE",
            "VIRTUAL_ENV",
            "__PYVENV_LAUNCHER__",
            "PIP_TARGET",
            "PIP_PREFIX",
            "PIP_ROOT",
            "PIP_USER",
            "PIP_LOG",
        ):
            environment.pop(variable, None)
        yield scratch, environment


def run_python(args, scratch, environment, error):
    try:
        command = subprocess.run(
            args,
            cwd=scratch,
            env=environment,
            capture_output=True,
            text=True,
            errors="replace",
        )
    except OSError as exc:
        raise AtlasError(error, 424) from exc
    require(command.returncode == 0, error, 424)
    return command.stdout.strip()


def receipt(c, key, digest):
    row = c.execute(
        "SELECT input_hash,result FROM receipts WHERE key=?", (key,)
    ).fetchone()
    if row:
        require(row[0] == digest, "同一幂等标识已用于其他操作", 409)
        return json.loads(row[1])


@contextlib.contextmanager
def lease(directory, *, shared=False):
    folder = data_path("runtime/environment-locks")
    folder.mkdir(parents=True, exist_ok=True)
    with (folder / sha(str(directory).encode())).open("a") as lock:
        try:
            fcntl.flock(
                lock, (fcntl.LOCK_SH if shared else fcntl.LOCK_EX) | fcntl.LOCK_NB
            )
        except BlockingIOError as exc:
            raise AtlasError("环境正在使用，请稍后重试", 409) from exc
        yield


def register(c, folder, label, kernel, owner=""):
    registry = envs.stored(c)
    python = interpreter(folder)
    identity = folder.stat()
    result = {"directory": str(folder), "interpreter": str(python), "profiles": {}}
    for family in ("python", "jupyter") if kernel else ("python",):
        found = next(
            (
                r
                for r in registry["profiles"].values()
                if r.get("venv") == str(folder) and r["family"] == family
            ),
            None,
        )
        ident = found["id"] if found else "local:" + sha(str(python).encode())[:20]
        if not found and (family != "python" or ident in registry["profiles"]):
            ident = uid("environment")
        row = {
            **(found or {}),
            "id": ident,
            "target": str(python),
            "family": family,
            "kind": "python-kernel" if family == "jupyter" else "executable",
            "venv": str(folder),
            "venv_identity": [identity.st_dev, identity.st_ino],
            "label": label,
        }
        if owner:
            row["venv_owner"] = owner
        kernel_catalog.unhide(registry, row)
        runtime_removal.unhide(registry, row)
        registry["profiles"][ident] = row
        result["profiles"][family] = ident
    registry["revision"] += 1
    set_setting(c, envs.REGISTRY, registry)
    return result


def check_python(python, scratch, environment):
    # Importing ipykernel starts the entire IPython/Jupyter stack. Check the
    # modules here and reserve the live startup probe for Test connection.
    raw = run_python(
        [str(python), "-IB", "-c",
         "import json,sys;from importlib.util import find_spec;"
         "print(json.dumps([sys.prefix,find_spec('pip') is not None,"
         "all(find_spec(m) for m in ('ipykernel','ipykernel_launcher'))]))"],
        scratch, environment, "新环境未通过解释器验证",
    )
    try:
        prefix, pip, kernel = json.loads(raw)
        require(isinstance(prefix, str) and type(pip) is bool and type(kernel) is bool,
                "新环境未通过解释器验证", 424)
    except (ValueError, TypeError) as exc:
        raise AtlasError("新环境未通过解释器验证", 424) from exc
    return Path(prefix).resolve(), pip, kernel


def validate_kernel(python):
    with scratch_space() as (scratch, environment):
        _, _, kernel = check_python(python, scratch, environment)
    require(kernel, "该环境尚未安装 ipykernel，可在包管理中安装", 424)


def install_kernel(python, scratch, environment):
    # Keep a complete, version-specific set of wheels. Repeated installs don't
    # have to query the index once for every transitive Jupyter dependency.
    tag = run_python(
        [str(python), "-IB", "-c",
         "import sys,sysconfig;print(sys.version,sys.implementation.cache_tag,"
         "sysconfig.get_platform(),sysconfig.get_config_var('SOABI'))"],
        scratch, environment, "新环境未通过解释器验证",
    )
    sources = {k: v for k, v in environment.items() if k.startswith("PIP_")}
    key = sha(dump([tag, sources]).encode())
    cache = data_path("runtime/kernel-wheels") / key
    pip = [str(python), "-IB", "-m", "pip"]
    error = "安装 ipykernel 失败，请检查网络或基础 Python 版本后重试"
    install = [*pip, "install", "--no-compile", "ipykernel"]
    with contextlib.suppress(OSError, AtlasError), lease(cache, shared=True):
        if cache.is_dir() and time.time() - cache.stat().st_mtime < 7 * 86400:
            run_python([*install, "--no-index", "--find-links", str(cache)], scratch, environment, error)
            return
    wheels = scratch / "wheels"
    run_python([*pip, "wheel", "--wheel-dir", str(wheels), "ipykernel"], scratch, environment, error)
    run_python([*install, "--no-index", "--find-links", str(wheels)], scratch, environment, error)
    # Never publish a partial set, even if two environments are being created.
    with contextlib.suppress(OSError, AtlasError):
        cache.parent.mkdir(parents=True, exist_ok=True)
        with lease(cache):
            if cache.is_dir():
                cache.rename(scratch / "old-wheels")
            wheels.rename(cache)


def warm_kernel(folder, owner):
    # macOS can spend seconds loading newly installed native modules once.
    # Only prime the new installation, never a borrowed interpreter or notebook.
    with contextlib.suppress(AtlasError, OSError, RuntimeError), lease(folder, shared=True):
        marker = folder / MARKER
        if folder != folder.resolve() or marker.is_symlink() or marker.read_text() != owner:
            return
        with scratch_space() as (scratch, _):
            environment = {k: os.environ[k] for k in ("PATH", "LANG", "LC_ALL") if k in os.environ}
            environment.update(envs.runtime_env(scratch), HOME=str(scratch))
            run_python(
                [str(interpreter(folder)), "-IB", "-c", "import zmq, tornado.speedups"],
                scratch, environment, "新环境未通过解释器验证",
            )


def create(p, background_tasks=None):
    name = folder_name(p.get("name"))
    folder = existing_folder(p.get("parent"))
    label = display_name(p.get("label"), name)
    base = p.get("base_python")
    require(isinstance(base, str) and base.strip(), "请选择可执行的基础 Python")
    binary = Path(base).expanduser()
    require(
        binary.is_absolute() and envs.executable(binary), "请选择可执行的基础 Python"
    )
    kernel = p.get("jupyter", False)
    require(isinstance(kernel, bool), "Jupyter 选项无效")
    try:
        request_id = str(UUID(str(p.get("request_id", ""))))
    except ValueError as exc:
        raise AtlasError("创建请求标识无效") from exc
    destination = folder / name
    key = "research.venv:" + request_id
    digest = sha(dump([str(destination), str(binary), kernel, label]).encode())
    with lease(destination), scratch_space() as (scratch, environment):
        with db() as c:
            previous = receipt(c, key, digest)
            if previous:
                return previous
        try:
            destination.mkdir(mode=0o700)
        except FileExistsError as exc:
            raise AtlasError("该位置已存在文件或文件夹，请更换环境名称", 409) from exc
        except OSError as exc:
            raise AtlasError("无法在所选目录创建文件夹", 403) from exc
        owned = destination.stat()
        try:
            # Activation and package launchers embed the final path.
            run_python(
                [str(binary), "-IB", "-m", "venv", "--without-pip", str(destination)],
                scratch,
                environment,
                "创建失败，请检查基础 Python 是否支持 venv 和 ensurepip",
            )
            python = interpreter(destination)
            # Use the selected Python's own bundled pip. Avoid compiling hundreds
            # of unused pip modules in each new environment.
            run_python(
                [str(python), "-IB", "-c", _BOOTSTRAP],
                scratch, environment, "创建失败，请检查基础 Python 是否支持 venv 和 ensurepip",
            )
            if kernel:
                install_kernel(python, scratch, environment)
            prefix, pip, ready = check_python(python, scratch, environment)
            require(
                prefix == destination and pip and (not kernel or ready), "新环境未通过解释器验证", 424
            )
            token = str(uuid4())
            (destination / MARKER).write_text(token)
            with db(True) as c:
                receipt(c, key, digest)
                result = register(c, destination, label, kernel, token)
                c.execute(
                    "INSERT INTO receipts VALUES(?,?,?)", (key, digest, dump(result))
                )
        except BaseException:
            if (
                destination.exists()
                and not destination.is_symlink()
                and os.path.samestat(owned, destination.stat())
            ):
                shutil.rmtree(destination)
            raise
    if kernel and sys.platform == "darwin" and background_tasks is not None:
        background_tasks.add_task(warm_kernel, destination, token)
    return result


def attach(p):
    folder = existing_folder(p.get("directory"))
    python = interpreter(folder)
    require(
        envs.executable(python)
        and ((folder / "pyvenv.cfg").is_file() or (folder / "conda-meta").is_dir()),
        "请选择包含 Python 的虚拟环境目录",
    )
    with lease(folder), scratch_space() as (scratch, environment):
        prefix, _, kernel = check_python(python, scratch, environment)
        require(prefix == folder, "新环境未通过解释器验证")
        if p.get("family") == "jupyter":
            require(
                kernel, "该环境尚未安装 ipykernel，可在包管理中安装", 424
            )
        with db(True) as c:
            return register(
                c, folder, display_name(p.get("label"), folder.name), kernel
            )


def profile(c, ident):
    row = envs.stored(c)["profiles"].get(ident)
    require(row and row.get("venv"), "运行环境不可用", 404)
    return row


def idle(c, folder):
    require(
        not c.execute(
            "SELECT 1 FROM jobs WHERE kind='research_run' AND "
            "(status IN ('queued','running') OR (status='cancelled' AND stage='stopping' AND expires>unixepoch())) "
            "AND (json_extract(payload,'$.runtime.venv')=? OR json_extract(payload,'$.runtime.target')=? "
            "OR json_extract(payload,'$.runtime.julia_project')=?) LIMIT 1",
            (str(folder), str(interpreter(folder)), str(folder)),
        ).fetchone(),
        "环境正在使用，请稍后重试",
        409,
    )


def packages(ident, p, *, expected=None):
    with db() as c:
        row = profile(c, ident)
    folder = Path(row["venv"])
    if expected is not None:
        require(folder == expected, "运行环境已更改", 409)
    require(
        folder.is_dir() and not folder.is_symlink() and interpreter(folder).is_file(),
        "运行环境不可用",
        424,
    )
    action = p.get("action", "list")
    require(action in ("install", "uninstall", "list"), "依赖操作无效")
    with (
        lease(folder, shared=action == "list"),
        scratch_space() as (scratch, environment),
    ):
        with db() as c:
            current = profile(c, ident)
            require(current["venv"] == str(folder) and current["target"] == str(interpreter(folder)),
                    "运行环境已更改", 409)
            if action != "list":
                idle(c, folder)
        pip = [str(interpreter(folder)), "-IB", "-m", "pip"]
        if action != "list":
            prefix = run_python(
                [str(interpreter(folder)), "-IB", "-c", "import sys;print(sys.prefix)"],
                scratch,
                environment,
                "新环境未通过解释器验证",
            )
            require(
                Path(prefix).resolve() == folder.resolve(),
                "新环境未通过解释器验证",
                409,
            )
            require(
                folder.resolve()
                not in (Path(sys.prefix).resolve(), Path(sys.base_prefix).resolve()),
                "Atlas 自身的环境为只读",
                403,
            )
            try:
                requirement = Requirement(p.get("package", ""))
            except (InvalidRequirement, TypeError) as exc:
                raise AtlasError("请输入有效的软件包名称或版本要求") from exc
            require(
                not requirement.url
                and (action == "install" or str(requirement) == requirement.name),
                "请输入有效的软件包名称或版本要求",
            )
            if action == "uninstall":
                require(
                    requirement.name.lower() not in ("pip", "ipykernel"),
                    "请保留环境管理和内核所需的软件包",
                )
            run_python(
                [
                    *pip,
                    action,
                    *(["-y"] if action == "uninstall" else []),
                    str(requirement),
                ],
                scratch,
                environment,
                "软件包操作失败，请检查软件包名称、版本和下载源",
            )
            if action == "install" and requirement.name.lower() == "ipykernel":
                with db(True) as c:
                    register(c, folder, row["label"], True, row.get("venv_owner", ""))
            if expected is not None:
                # The multi-language panel re-reads the same catalog after a change.
                return
        raw = run_python(
            [*pip, "list", "--format=json"],
            scratch,
            environment,
            "无法读取此环境的软件包，请确认已安装 pip",
        )
        return {"packages": json.loads(raw)}


def remove(ident, p):
    from .runtime_removal import change

    return change(p, registered=ident)
