"""Inspect a registered runtime or a file's active runtime, without changing its selection."""

import importlib.metadata
import json
import os
import re
import subprocess
import sys
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from . import research_access
from . import research_environments as envs
from . import research_venvs as venvs
from . import runtime_detection as detection
from .store import AtlasError, db, dump, require, sha

UNSUPPORTED = "此运行程序没有可用的包管理器"
READ_ERROR = "无法读取此环境的软件包，请检查运行程序和环境路径"
CHANGED = "环境或软件包已更改，请刷新后重试"
INVALID = "请输入有效的软件包名称或版本要求"
FAILED = "软件包操作失败，请检查软件包名称、版本和下载源"


@dataclass
class Inventory:
    manager: str
    location: Path
    items: list
    write: Callable[[str, str], None] | None = None
    reason: str = ""


def item(name, version, removable=False):
    return {"name": str(name), "version": str(version or ""), "removable": removable}


def run(args, *, cwd=None, extra=None, modifying=False):
    # All commands and flags are constructed here. User-provided names are
    # validated separately, passed as data and never interpolated into code.
    with venvs.scratch_space() as (scratch, environment):
        for key in ("NODE_OPTIONS", "NODE_PATH", "R_PROFILE", "R_PROFILE_USER"):
            environment.pop(key, None)
        if Path(args[0]).name == "sage":
            environment.update(envs.runtime_env(scratch, family="sage", cwd=scratch))
        environment.update(extra or {})
        if Path(args[0]).name in ("R", "Rscript") and " " in str(scratch):
            environment["TMPDIR"] = "."
        result = subprocess.run(
            args,
            cwd=cwd or scratch,
            env=environment,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            check=False,
            text=True,
            errors="replace",
        )
        require(result.returncode == 0, FAILED if modifying else READ_ERROR, 424)
        return result.stdout.strip()


PY_PACKAGES = (
    detection.PYTHON_PATHS
    + """
from importlib.metadata import distributions
items = []
for dist in distributions(path=list(dict.fromkeys(paths))):
    name = dist.metadata.get("Name")
    if name:
        items.append((name, dist.version, str(dist.locate_file(""))))
print(json.dumps([prefix, items]))
"""
)


def python_packages(data, binary, row, sage=False):
    prefix = binary.parent.parent
    if sage:
        raw = run([binary, "-python", "-ISB", "-c", PY_PACKAGES, binary])
        prefix, records = json.loads(raw.splitlines()[-1])
        return Inventory(
            "SageMath · Python", Path(prefix), [item(n, v) for n, v, _ in records]
        )

    require(
        detection.PYTHON_NAME.fullmatch(binary.name) or row.get("custom"),
        UNSUPPORTED,
        424,
    )
    # Avoid launching a notebook or an arbitrary program from a downloaded project.
    if row.get("probe_on_request") and not row.get("custom"):
        require(
            (prefix / "pyvenv.cfg").is_file() or (prefix / "conda-meta").is_dir(),
            UNSUPPORTED,
            424,
        )
        paths = [
            *prefix.glob("lib/python*/site-packages"),
            prefix / "Lib/site-packages",
        ]
        records = [
            (d.metadata.get("Name"), d.version, str(d.locate_file("")))
            for d in importlib.metadata.distributions(path=paths)
        ]
    else:
        raw = run([binary, "-ISB", "-c", PY_PACKAGES, binary])
        root, records = json.loads(raw.splitlines()[-1])
        prefix = Path(root)

    def same_venv(r):
        return (
            r.get("custom")
            and r.get("venv") == str(prefix)
            and r["target"] == str(venvs.interpreter(prefix))
            and binary.resolve() == Path(r["target"]).resolve()
        )

    profile = next((r for r in data["choices"]["python"] if same_venv(r)), None)
    protected = prefix.resolve() in (
        Path(sys.prefix).resolve(),
        Path(sys.base_prefix).resolve(),
    )
    packages = {}
    pip = False
    for name, version, directory in records:
        if not name:
            continue
        key = re.sub(r"[-_.]+", "-", name.lower())
        local = Path(directory).resolve().is_relative_to(prefix.resolve())
        pip |= key == "pip"
        packages.setdefault(
            key, item(name, version, local and key not in ("pip", "ipykernel"))
        )

    def change(action, value):
        venvs.packages(
            profile["id"], {"action": action, "package": value}, expected=prefix
        )

    is_env = (prefix / "pyvenv.cfg").is_file() or (prefix / "conda-meta").is_dir()
    reason = (
        "Atlas 自身的环境为只读"
        if protected
        else "当前环境仅供查看"
        if not is_env
        else "请在运行环境中打开此虚拟环境后再管理依赖"
        if not profile
        else "此环境未安装 pip"
        if not pip
        else ""
    )
    return Inventory(
        "pip" if pip else "Python",
        prefix,
        list(packages.values()),
        None if reason else change,
        reason,
    )


def project_dir(data, path, names):
    if not data["project_folder"]:
        return None
    root = Path(data["project_folder"])
    folder = (root / path).parent if path else root
    while folder.is_relative_to(root):
        if any(
            (folder / name).exists() and not (folder / name).is_symlink()
            for name in names
        ):
            return folder
        if folder == root:
            break
        folder = folder.parent
    return root


def read_manifest(path):
    if not path.is_file() or path.is_symlink() or path.stat().st_size > 4_000_000:
        return {}
    data = json.loads(path.read_text(encoding="utf-8"))
    return data if isinstance(data, dict) else {}


def node_packages(data, binary, path):
    folder = project_dir(data, path, ("package.json", "node_modules"))
    root = (
        Path(data["project_folder"])
        if folder
        else binary.resolve().parent.parent / "lib"
    )
    if (
        not folder
        and not (root / "node_modules").is_dir()
        and (root.parent / "node_modules").is_dir()
    ):
        root = root.parent
    location = folder or root
    descriptor = location / "package.json"
    manifest = read_manifest(descriptor) if folder else {}
    declared = {
        k
        for key in ("dependencies", "devDependencies", "optionalDependencies")
        if isinstance(manifest.get(key), dict)
        for k in manifest[key]
    }
    modules = location / "node_modules"
    require(not modules.is_symlink(), "文件链接不能超出课题目录", 403)
    packages = []
    for parent in modules.iterdir() if modules.is_dir() else ():
        if parent.name.startswith(".") or not parent.resolve().is_relative_to(root):
            continue
        entries = (
            parent.iterdir()
            if parent.name.startswith("@") and parent.is_dir()
            else (parent,)
        )
        for entry in entries:
            if not entry.resolve().is_relative_to(root):
                continue
            try:
                package = read_manifest(entry / "package.json")
            except (OSError, ValueError):
                continue
            if package.get("name"):
                name = entry.relative_to(modules).as_posix()
                packages.append(item(name, package.get("version"), name in declared))
    # Match the runtime installation and the project's lockfile. Never use
    # another Node installation's global tools or change its global packages.
    manager = str(manifest.get("packageManager") or "").split("@")[0]
    if not manager:
        manager = next(
            (
                m
                for name, m in (
                    ("pnpm-lock.yaml", "pnpm"),
                    ("yarn.lock", "yarn"),
                    ("bun.lock", "bun"),
                    ("bun.lockb", "bun"),
                    ("package-lock.json", "npm"),
                )
                if (location / name).exists()
            ),
            "",
        )
    tool = None
    for name in (manager,) if manager else ("npm", "pnpm"):
        if name not in ("npm", "pnpm"):
            continue
        sibling = binary.parent / name
        if envs.executable(sibling):
            tool = [sibling]
        elif name == "pnpm":
            pnpm = binary.parent.parent / "node_modules/pnpm/bin/pnpm.cjs"
            if pnpm.is_file():
                tool = [binary, pnpm]
        if tool:
            manager = name
            break

    def change(action, value):
        require(
            re.fullmatch(
                r"(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*(?:@[a-zA-Z0-9][a-zA-Z0-9.+-]*)?",
                value,
            ),
            INVALID,
        )
        args = ["add" if action == "install" else "remove", "--ignore-scripts", value]
        if manager == "npm":
            args[0] = action
        elif action == "install":
            args[1:1] = ["--ignore-workspace", "--ignore-pnpmfile"]
        else:
            # pnpm remove accepts these as config overrides only.
            args = [
                "remove",
                "--ignore-workspace",
                "--config.ignore-scripts=true",
                "--config.ignore-pnpmfile=true",
                value,
            ]
        run(
            [*tool, *args],
            cwd=location,
            modifying=True,
            extra={
                "PATH": str(binary.parent) + os.pathsep + os.environ.get("PATH", ""),
                "npm_config_ignore_scripts": "true",
                "npm_config_audit": "false",
                "npm_config_fund": "false",
                "npm_config_global": "false",
            },
        )

    reason = (
        "请打开包含 package.json 的课题以管理项目依赖"
        if not folder or not descriptor.is_file() or descriptor.is_symlink()
        else "未找到匹配此项目的 npm 或 pnpm"
        if not tool
        else ""
    )
    return Inventory(
        manager if manager in ("npm", "pnpm") else "Node.js",
        location,
        packages,
        None if reason else change,
        reason,
    )


def julia_packages(data, binary, row):
    project = row.get("julia_project") or data.get("julia_project")
    args = [binary, "--startup-file=no", "--history-file=no", "--color=no"]
    if project:
        args.append("--project=" + project)
    # Pkg.dependencies reads the active manifest without resolving, updating
    # the registry, precompiling the project, or importing its dependencies.
    listing = """
using Pkg
println(Base.active_project())
for p in values(Pkg.dependencies())
    if p.name !== nothing && (p.source === nothing || isdir(p.source))
        println(p.name, '\\t', something(p.version, "-"), '\\t', p.is_direct_dep)
    end
end
"""
    lines = run(
        [*args, "-e", listing], extra={"JULIA_PKG_OFFLINE": "true"}
    ).splitlines()
    require(lines and Path(lines[0]).is_absolute(), READ_ERROR, 424)
    folder = Path(lines[0]).parent
    packages = [
        item(n, v, direct == "true")
        for n, v, direct in (
            line.split("\t") for line in lines[1:] if line.count("\t") == 2
        )
    ]
    editable = (
        project
        and folder.resolve() == Path(project)
        and folder == folder.resolve()
        and os.access(folder, os.W_OK)
        and Path(lines[0]).is_file()
        and not Path(lines[0]).is_symlink()
        and not any(x.is_symlink() for x in folder.glob("*Manifest*.toml"))
    )

    def change(action, value):
        require(
            re.fullmatch(r"[A-Za-z]\w*(?:@\d+(?:\.\d+){0,2})?", value, re.ASCII),
            INVALID,
        )
        name, _, version = value.partition("@")
        if action == "uninstall":
            expression = "using Pkg; Pkg.rm(ARGS[1])"
        elif version:
            expression = (
                "using Pkg; Pkg.add(PackageSpec(name=ARGS[1], version=ARGS[2]))"
            )
        else:
            expression = "using Pkg; Pkg.add(ARGS[1])"
        run([*args, "-e", expression, name, version], modifying=True)

    return Inventory(
        "Pkg",
        folder,
        packages,
        change if editable else None,
        "" if editable else "请先选择一个可写的 Julia 项目环境",
    )


def r_packages(binary):
    args = [binary, "--vanilla"]
    if binary.name == "R":
        args.append("--slave")
    listing = r"""
libs <- .libPaths()
cat(libs[1], R.home(), sep="\t"); cat("\n")
p <- installed.packages(lib.loc=libs, noCache=TRUE)
for(i in seq_len(nrow(p))) {
  cat(p[i,"Package"], p[i,"Version"], p[i,"LibPath"], ifelse(is.na(p[i,"Priority"]), "user", "base"), sep="\t"); cat("\n")
}
"""
    lines = run([*args, "-e", listing]).splitlines()
    lib, home = map(Path, lines[0].split("\t"))
    require(lib.is_absolute() and home.is_absolute(), READ_ERROR, 424)
    # A system library may also be writable on single-user machines. Only
    # modify the leading user library, never a base or recommended package.
    editable = (
        lib.is_dir()
        and os.access(lib, os.W_OK)
        and lib.resolve().is_relative_to(Path.home().resolve())
        and not lib.resolve().is_relative_to(home.resolve())
    )
    packages = {}
    for line in lines[1:]:
        name, version, location, category = line.split("\t")
        packages.setdefault(
            name, item(name, version, Path(location) == lib and category == "user")
        )

    def change(action, value):
        require(re.fullmatch(r"[A-Za-z][A-Za-z0-9.]*", value), INVALID)
        expression = (
            'install.packages(args[1], lib=args[2], repos="https://cloud.r-project.org"); '
            "stopifnot(args[1] %in% rownames(installed.packages(lib.loc=args[2], noCache=TRUE)))"
            if action == "install"
            else "remove.packages(args[1], lib=args[2])"
        )
        run(
            [
                *args,
                "-e",
                "args <- commandArgs(trailingOnly=TRUE); " + expression,
                *(["--args"] if binary.name == "R" else []),
                value,
                lib,
            ],
            modifying=True,
        )

    return Inventory(
        "R",
        lib,
        list(packages.values()),
        change if editable else None,
        "" if editable else "当前 R 库为只读",
    )


def tex_packages(binary):
    # Read the selected TeX Live installation's local database, including
    # installations where the launcher is a symlink to a Perl script.
    base = binary.parent.resolve().parent.parent
    database = base / "tlpkg/texlive.tlpdb"
    require(database.is_file(), "未找到此环境的 TeX Live 本地包数据库", 424)
    packages = []
    fields = {}

    def add():
        if fields.get("category") == "Package" and fields.get("name"):
            revision = fields.get("revision")
            packages.append(
                item(
                    fields["name"],
                    fields.get("catalogue-version")
                    or ("r" + revision if revision else ""),
                )
            )
        fields.clear()

    with database.open(encoding="utf-8", errors="replace") as source:
        for line in source:
            if line == "\n":
                add()
            elif line.startswith(
                ("name ", "category ", "catalogue-version ", "revision ")
            ):
                key, value = line.split(" ", 1)
                fields[key] = value.strip()
    add()
    return Inventory("TeX Live", base, packages)


def paclets(binary):
    with venvs.scratch_space() as (scratch, _):
        script = scratch / "packages.wl"
        script.write_text(
            'Print[ExportString[({#["Name"], #["Version"]}& /@ PacletFind[]),'
            '"RawJSON","Compact"->True]];\n'
        )
        mode = "-file" if binary.name.lower().startswith("wolframscript") else "-script"
        output = run([binary, mode, script])
        records = json.loads(output.splitlines()[-1])
    return Inventory("Paclet", binary.parent, [item(n, v) for n, v in records])


def native_libraries(binary):
    tool = next(
        (
            binary.parent / name
            for name in ("pkg-config", "pkgconf")
            if envs.executable(binary.parent / name)
        ),
        None,
    )
    require(tool is not None, "该工具链没有 pkg-config", 424)
    folders = run([tool, "--variable=pc_path", "pkg-config"])
    roots = os.pathsep.join(
        [os.getenv("PKG_CONFIG_PATH", ""), os.getenv("PKG_CONFIG_LIBDIR", folders)]
    )
    packages = {}
    for path in roots.split(os.pathsep):
        if not Path(path).is_absolute():
            continue
        for pc in Path(path).glob("*.pc"):
            with pc.open(encoding="utf-8", errors="replace") as src:
                version = next(
                    (
                        s.partition(":")[2].strip()
                        for s in src
                        if s.startswith("Version:")
                    ),
                    "",
                )
            packages.setdefault(pc.stem, item(pc.stem, version))
    return Inventory("pkg-config", tool.parent, list(packages.values()))


def inspect(data, row, path):
    family = row["family"]
    require(row["kind"] != "live", "外部内核连接不提供本地软件包列表", 424)
    binary = Path(row.get("binary") or row["target"])
    require(binary.is_absolute() and envs.executable(binary), "运行环境不可用", 424)
    if row["kind"] in ("kernel", "python-kernel"):
        if detection.kernel_python(row):
            family = "python"
        elif family == "jupyter":
            family = row.get("language", "").casefold()
            family = {
                "wolfram language": "wolfram",
                "mathematica": "wolfram",
                "sagemath": "sage",
                "nodejs": "javascript",
            }.get(family, family)
        if row["kind"] == "kernel":
            spec = json.loads(Path(row["target"]).read_text())
            require(
                not spec.get("env"), "内核使用自定义启动参数，请选择对应的语言环境", 424
            )
            if family == "julia":
                option = next(
                    (v[10:] for v in spec["argv"][1:] if v.startswith("--project=")), ""
                )
                if option:
                    require(
                        option == "@." or option == data.get("julia_project"),
                        "内核使用自定义启动参数，请选择对应的语言环境",
                        424,
                    )
    if family == "python":
        return python_packages(data, binary, row)
    if family == "javascript":
        result = node_packages(data, binary, path)
        if row.get("probe_on_request") and not row.get("custom"):
            result.write = None
            result.reason = "当前环境仅供查看"
        return result
    require(not row.get("probe_on_request"), UNSUPPORTED, 424)
    if family == "latex":
        return tex_packages(binary)
    if family in ("c", "cpp", "fortran"):
        return native_libraries(binary)
    require(
        (
            row.get("custom")
            or binary.name in envs.LANGUAGES.get(family, ("", (), ()))[2]
            or (family == "r" and binary.name == "R")
        ),
        UNSUPPORTED,
        424,
    )
    if family == "julia":
        return julia_packages(data, binary, row)
    if family == "r":
        return r_packages(binary)
    if family == "sage":
        return python_packages(data, binary, row, sage=True)
    if family == "wolfram":
        return paclets(Path(row.get("wolfram_kernel") or binary))
    raise AtlasError(UNSUPPORTED, 424)


def manage(p):
    action = p.get("action", "list")
    require(action in ("list", "install", "uninstall"), "依赖操作无效")
    family, selection = p.get("family"), p.get("selection")
    require(isinstance(family, str) and family in envs.LANGUAGES, "不支持的运行语言")
    require(isinstance(selection, str) and selection, "运行环境不可用")
    scope = [p.get(key, "") for key in ("project", "folder_key", "path")]
    require(all(isinstance(k, str) for k in scope), "课题文件路径无效")
    path = scope[2]
    with db() as c:
        data = envs.catalog(c, *scope)
    row = envs.selected_runtime(data["choices"][family], selection)
    require(
        row
        and (
            row.get("available") or row.get("unavailable_reason") == "ipykernel_missing"
        ),
        "运行环境不可用",
        424,
    )
    try:
        result = inspect(data, row, path)
        directory = result.location
        if result.write and (
            research_access.is_run_snapshot(path)
            or (
                data["project_folder"]
                and directory.is_relative_to(data["project_folder"])
                and not research_access.writable(Path(data["project_folder"]))
            )
        ):
            result.write = None
            result.reason = (
                "运行快照为只读"
                if research_access.is_run_snapshot(path)
                else "此关联文件夹为只读"
            )
        signature = sha(
            dump(
                [
                    scope,
                    family,
                    selection,
                    data["revision"],
                    row.get("binary"),
                    row["target"],
                    result.manager,
                    str(directory),
                    sorted((i["name"], i["version"]) for i in result.items),
                ]
            ).encode()
        )
        if action != "list":
            require(result.write, result.reason or "当前环境仅供查看", 403)
            require(p.get("context") == signature, CHANGED, 409)
            value = p.get("package")
            require(
                isinstance(value, str)
                and 0 < len(value) <= 200
                and value.strip() == value,
                INVALID,
            )
            if action == "uninstall":
                require(
                    any(i["removable"] and i["name"] == value for i in result.items),
                    CHANGED,
                    409,
                )
            if result.manager == "pip":
                result.write(
                    action, value
                )  # already protected by the environment lease
            else:
                with venvs.lease(directory):
                    with db() as c:
                        envs.scope(c, *scope)
                        require(
                            envs.stored(c)["revision"] == data["revision"], CHANGED, 409
                        )
                    result.write(action, value)
            return manage({**p, "action": "list"})
        if not result.write:
            for pkg in result.items:
                pkg["removable"] = False
        return {
            "manager": result.manager,
            "location": str(directory),
            "writable": bool(result.write),
            "reason": result.reason,
            "context": signature,
            "packages": sorted(result.items, key=lambda i: i["name"].casefold()),
        }
    except (OSError, ValueError, TypeError, IndexError) as exc:
        raise AtlasError(READ_ERROR if action == "list" else FAILED, 424) from exc
