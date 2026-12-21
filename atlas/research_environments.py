"""Research runtimes, library defaults and folder-scoped per-file choices."""

import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from . import (
    kernel_catalog,
    research_access as access,
    research_space as space,
    runtime_detection as detection,
    runtime_removal,
)
from .store import data_path, dump, require, set_setting, setting, sha, uid

# Family, label, extensions, interpreter names. The notebook runner uses Jupyter's protocol.
LANGUAGES = {
    "python": ("Python", (".py", ".pyw"), ("python3", "python")),
    "jupyter": ("Jupyter", (".ipynb",), ()),
    "cadabra": ("Cadabra", (".cdb",), ("cadabra2",)),
    "sage": ("SageMath", (".sage",), ("sage",)),
    "maxima": ("Maxima", (".mac",), ("maxima",)),
    "wolfram": (
        "Wolfram Language",
        (".wl", ".wls", ".wf"),
        ("wolframscript", "WolframKernel", "MathKernel"),
    ),
    "form": ("FORM", (".frm",), ("form", "tform")),
    "c": ("C", (".c",), ("cc", "clang", "gcc")),
    "cpp": ("C++", (".cpp", ".cc", ".cxx"), ("c++", "clang++", "g++")),
    "fortran": (
        "Fortran",
        (".f90", ".f", ".for", ".f95", ".f03", ".f08"),
        ("gfortran", "flang-new", "flang", "ifx"),
    ),
    "quarto": ("Quarto", (".qmd",), ("quarto",)),
    "rmarkdown": ("R Markdown", (".rmd",), ("Rscript",)),
    "latex": ("LaTeX", (".tex",), ("latexmk", "pdflatex", "lualatex", "xelatex")),
    "julia": ("Julia", (".jl",), ("julia",)),
    "r": ("R", (".r",), ("Rscript",)),
    "javascript": ("JavaScript", (".js", ".mjs", ".cjs"), ("node",)),
    "shell": ("Shell", (".sh",), ("sh",)),
}
FAMILY = {
    ext: lang for lang, (_, extensions, _) in LANGUAGES.items() for ext in extensions
}
EXTRA = (
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/Library/TeX/texbin",
    "/opt/gfortran/bin",
    "/Applications/quarto/bin",
    "/Applications/RStudio.app/Contents/Resources/app/quarto/bin",
    "/Applications/Julia.app/Contents/Resources/julia/bin",
    "/Applications/Mathematica.app/Contents/MacOS",
    "/Applications/Mathematica.app/Contents/Resources/Wolfram Player.app/Contents/MacOS",
    "/Applications/Wolfram.app/Contents/MacOS",
    "/Applications/Wolfram Engine.app/Contents/MacOS",
    "/Applications/Wolfram Desktop.app/Contents/MacOS",
    "/Applications/Cadabra2.app/Contents/MacOS",
    "/Applications/SageMath.app/Contents/Frameworks/Sage.framework/Versions/Current/venv/bin",
)
HELPER = Path(__file__).with_name("notebook_runner.py")
REGISTRY = "research.environments"


def executable(path):
    return Path(path).is_file() and os.access(path, os.X_OK)


def project_venvs(root):
    if not root:
        return []
    try:
        with os.scandir(root) as entries:
            others = sorted(Path(e.path) for e in entries if e.is_dir(follow_symlinks=False)
                            and e.name.casefold() not in space.EXCLUDED_NAMES)
    except OSError:
        others = []
    return [p for p in (root / ".venv", root / "venv", *others)
            if (p / "pyvenv.cfg").is_file() or (p / "conda-meta").is_dir()]


def kernel_spec(spec):
    meta = json.loads(spec.read_text())
    if not isinstance(meta.get("argv"), list) or not meta["argv"]:
        return None
    command = meta["argv"][0]
    if not isinstance(command, str) or not command:
        return None
    binary = command
    if not os.path.isabs(command):
        prefix = spec.parent.parent.parent.parent.parent
        owned = (prefix / "pyvenv.cfg").is_file() or (prefix / "conda-meta").is_dir()
        if owned and detection.PYTHON_NAME.fullmatch(command):
            binary = str(prefix / "bin" / command)
        else:
            binary = shutil.which(command, path=os.pathsep.join(
                [str(prefix / "bin"), *os.get_exec_path(), *EXTRA])) or command
    name = spec.parent.name
    row = {
        "id": "kernelspec:" + str(spec), "kind": "kernel", "family": "jupyter",
        "name": name, "label": str(meta.get("display_name") or name),
        "language": str(meta.get("language") or ""), "target": str(spec),
        "binary": binary, "available": os.path.isabs(binary) and executable(binary),
    }
    if detection.kernel_python(row) and kernel_catalog.ordinary_ipykernel(meta):
        row["ordinary_ipykernel"] = True
    prefix = Path(binary).parent.parent
    if os.path.isabs(binary) and ((prefix / "pyvenv.cfg").is_file() or (prefix / "conda-meta").is_dir()):
        row["venv"] = str(prefix)
    return row


def environment_kernel(folder):
    from .research_venvs import interpreter

    python = interpreter(folder)
    # Inspect the installation without running project code or launching a kernel.
    sites = list(folder.glob("lib/python*/site-packages")) + [folder / "Lib/site-packages"]
    cfg = folder / "pyvenv.cfg"
    if cfg.is_file():
        settings = dict(line.split("=", 1) for line in cfg.read_text(errors="replace").splitlines() if "=" in line)
        settings = {key.strip().lower(): value.strip() for key, value in settings.items()}
        if settings.get("include-system-site-packages", "").lower() == "true":
            base = Path(settings.get("home", "")).parent
            version = ".".join(settings.get("version", "").split(".")[:2])
            if base.is_absolute() and version:
                sites.extend([base / "lib" / ("python" + version) / "site-packages", base / "Lib/site-packages"])
    installed = any((site / "ipykernel_launcher.py").is_file() for site in sites)
    row = {"id": "venv-kernel:" + str(folder), "kind": "python-kernel", "family": "jupyter",
           "name": "python3", "label": "Python", "language": "python", "target": str(python),
           "venv": str(folder), "available": executable(python) and installed}
    if executable(python) and not installed:
        row["unavailable_reason"] = "ipykernel_missing"
    return row


def kernels(root=None, prefixes=(), pinned=()):
    project = project_venvs(root)
    registered = [Path(p) for p in prefixes]
    roots = [
        *(p / "share/jupyter" for p in project),
        *(Path(x) for x in os.getenv("JUPYTER_PATH", "").split(os.pathsep) if x),
        *(
            [Path(os.environ["JUPYTER_DATA_DIR"])]
            if os.environ.get("JUPYTER_DATA_DIR")
            else []
        ),
        Path.home() / "Library/Jupyter",
        Path.home() / ".local/share/jupyter",
        Path(sys.prefix) / "share/jupyter",
        Path("/opt/homebrew/share/jupyter"),
        Path("/usr/local/share/jupyter"),
        Path("/usr/share/jupyter"),
        *(p / "share/jupyter" for p in registered),
    ]
    specs = [spec.absolute() for parent in dict.fromkeys(roots)
             for spec in sorted((parent / "kernels").glob("*/kernel.json"))]
    # A library default explicitly pinned in another project still names the same kernel.
    specs.extend(Path(v.removeprefix("kernelspec:")) for v in pinned if v.startswith("kernelspec:/"))
    rows = []
    for spec in dict.fromkeys(specs):
        try:
            row = kernel_spec(spec)
            if row:
                rows.append(row)
        except (OSError, ValueError, IndexError, TypeError, AttributeError):
            continue
    with_python = {r.get("venv") for r in rows if r["name"] == "python3" and detection.kernel_python(r)}
    pinned_envs = [Path(v.removeprefix("venv-kernel:")) for v in pinned if v.startswith("venv-kernel:/")]
    for folder in dict.fromkeys([*project, *registered, *pinned_envs]):
        if str(folder) not in with_python or folder in pinned_envs:
            try:
                if (folder / "pyvenv.cfg").is_file() or (folder / "conda-meta").is_dir():
                    rows.append(environment_kernel(folder))
            except OSError:
                continue
    for row in rows:
        if row.get("venv"):
            folder = Path(row["venv"])
            row["project_environment"] = folder in project
            row["environment_name"] = (str(Path(folder.parent.name) / folder.name)
                                       if folder not in project and folder.name in (".venv", "venv")
                                       else folder.name)
    # A notebook typically records only "python3". Prefer the current project's
    # environment for that name, even when it has no separately installed spec.
    rows.sort(key=lambda row: project.index(Path(row["venv"])) if row.get("project_environment") else len(project))
    return rows


def discovered(root, prefixes=(), pinned=()):
    dirs = [
        *os.get_exec_path(),
        *EXTRA,
        *([str(root / ".venv/bin"), str(root / "venv/bin")] if root else []),
    ]
    choices = {}
    for family, (label, _, names) in LANGUAGES.items():
        if family == "jupyter":
            choices[family] = kernels(root, prefixes, pinned)
            continue
        paths = []
        if family == "python":
            paths = [
                sys.executable,
                *(
                    [str(root / ".venv/bin/python"), str(root / "venv/bin/python")]
                    if root
                    else []
                ),
            ]
        paths.extend(str(Path(d) / n) for d in dirs for n in names)
        if family in ("r", "rmarkdown"):
            paths.append("/Library/Frameworks/R.framework/Resources/bin/Rscript")
        elif family == "julia":
            paths.append(str(Path.home() / ".juliaup/bin/julia"))
        extra_pythons = set()
        if family == "python":
            additions = detection.python_paths(dirs)
            extra_pythons = set(additions).difference(paths)
            paths.extend(additions)
            # A custom-named project venv (e.g. .test) can also back a notebook.
            paths.extend(str(folder / "bin/python") for folder in project_venvs(root))
        rows, seen = [], set()
        seen_bases = set()
        for path in dict.fromkeys(paths):
            if not executable(path):
                continue
            # Preserve distinct virtual environments even when their executables are symlinks.
            identity = (Path(path).parent.resolve(), Path(path).resolve())
            if identity in seen:
                continue
            if family == "python":
                prefix = Path(path).parent.parent
                if (
                    not (prefix / "pyvenv.cfg").is_file()
                    and not (prefix / "conda-meta").is_dir()
                ):
                    if path in extra_pythons and identity[1] in seen_bases:
                        continue
                    seen_bases.add(identity[1])
            seen.add(identity)
            rows.append(
                {
                    "id": "local:" + sha(path.encode())[:20],
                    "family": family,
                    "kind": "executable",
                    "label": Path(path).name,
                    "target": path,
                    "available": True,
                }
            )
        choices[family] = rows
    # Native language kernels can also evaluate cells in that language's source files.
    languages = {"wolfram language": "wolfram", "mathematica": "wolfram", "wolfram": "wolfram",
                 "julia": "julia", "r": "r", "sage": "sage", "sagemath": "sage", "cadabra": "cadabra", "maxima": "maxima"}
    for kernel in choices["jupyter"]:
        family = languages.get(kernel["language"].casefold())
        if family:
            choices[family].append({**kernel, "family": family})
    if root:
        for rows in choices.values():
            for row in rows:
                program = Path(row.get("binary") or row["target"])
                if program.is_absolute() and program.resolve().is_relative_to(root):
                    row["probe_on_request"] = True
    return choices


def bundled_wolfram_kernel(target):
    """Resolve only the kernel shipped with a macOS WolframScript launcher.

    The launcher cannot start WSTP under the project write policy. Never
    delegate to a different installation or change a global configuration.
    """
    launcher = Path(target)
    if not launcher.name.casefold().startswith("wolframscript"):
        return None
    folder = launcher.resolve().parent
    if (folder.name != "MacOS" or folder.parent.name != "Contents"
            or folder.parent.parent.suffix != ".app"):
        return None
    kernel = folder / "WolframKernel"
    if executable(kernel) and kernel.resolve().is_relative_to(folder.parent):
        return str(kernel)
    return None


def file_setting(project, root, path):
    return "research.file-environment." + sha(
        dump([project, str(root), access.relative(path)]).encode()
    )


def scope(c, project="", folder_key="", path=""):
    if not project:
        require(not path and not folder_key, "请先打开一个课题")
        return None, ""
    binding = space.binding(c, project)
    require(bool(folder_key), "课题文件夹已切换，请重新打开", 409)
    access.check_folder(binding, folder_key)
    root = space.path_for(c, project)
    if not path:
        return root, ""
    file = space.path_for(c, project, path)
    require(file.is_file(), "文件不存在", 404)
    return root, file_setting(project, root, path)


def stored(c):
    return setting(c, REGISTRY, {"profiles": {}, "defaults": {}, "revision": 0})


def julia_project(root, path=""):
    if root:
        folder = (root / path).parent if path else root
        while folder.is_relative_to(root):
            for name in ("JuliaProject.toml", "Project.toml"):
                file = folder / name
                if file.is_file() and not file.is_symlink():
                    return str(folder)
            if folder == root:
                break
            folder = folder.parent
    return ""


def catalog(c, project="", folder_key="", path=""):
    root, file_key = scope(c, project, folder_key, path)
    reg = stored(c)
    overrides = setting(c, file_key, {}) if file_key else {}
    defaults = dict(reg["defaults"])
    if reg["profiles"].get(defaults.get("jupyter"), {}).get("kind") == "live":
        defaults.pop("jupyter")
    choices = discovered(
        root,
        dict.fromkeys(r["venv"] for r in reg["profiles"].values() if r.get("venv")),
        {*defaults.values(), *overrides.values()},
    )
    for profile in reg["profiles"].values():
        if profile["kind"] == "live" and (
            not path
            or profile.get("project", project) != project
            or profile.get("folder_key", folder_key) != folder_key
        ):
            continue
        target = Path(profile["target"])
        available = (
            target.is_file() if profile["kind"] == "live" else executable(target)
        )
        row = {**profile, "available": available, "custom": True}
        options = choices[profile["family"]]
        if profile.get("julia_project"):
            binary = profile["target"] or next(
                (
                    r["target"]
                    for r in options
                    if r["available"] and not r.get("julia_project")
                ),
                "",
            )
            directory = Path(profile["julia_project"])
            row.update(
                target=binary,
                available=bool(
                    binary
                    and executable(binary)
                    and any(
                        (directory / n).is_file()
                        for n in ("Project.toml", "JuliaProject.toml")
                    )
                ),
            )
        index = next(
            (i for i, option in enumerate(options) if option["id"] == row["id"]), None
        )
        if index is None:
            options.append(row)
        else:
            options[index] = row
    removed_runtimes = runtime_removal.filter_choices(choices, reg)
    for row in choices["wolfram"]:
        if row["kind"] == "executable" and row["available"]:
            kernel = bundled_wolfram_kernel(row["target"])
            if kernel:
                row["wolfram_kernel"] = kernel
    choices["jupyter"], removed = kernel_catalog.combine(
        choices["jupyter"], reg.get("hidden_kernels", ())
    )
    return {
        "removed_kernels": removed,
        "removed_runtimes": removed_runtimes,
        "choices": choices,
        "defaults": defaults,
        "overrides": overrides,
        "revision": reg["revision"],
        "languages": {k: v[0] for k, v in LANGUAGES.items()},
        "project_folder": str(root) if root else "",
        "julia_project": julia_project(root, path),
        "cell_document": Path(path).suffix.lower() in {".wl", ".wls", ".wf", ".nb", ".cnb", ".md", ".markdown", ".qmd", ".rmd", ".jl", ".mac"},
    }


def describe(data, family="", refresh=False):
    scratch = data_path("runtime/environment-checks")
    scratch.mkdir(parents=True, exist_ok=True)
    if refresh:
        detection.refresh()
    families = {family} if family else {"python", "jupyter"}
    if "jupyter" in families:
        families.add("python")
    for key in families:
        for row in data["choices"].get(key, ()):
            detection.describe_row(row, LANGUAGES, scratch)
            if row.get("wolfram_kernel") and not row.get("probe_on_request"):
                info = detection.metadata(row["wolfram_kernel"], "wolfram", scratch)
                row["wolfram_kernel_version"] = info.get("version", "")
    if "python" in families:
        data["base_pythons"] = detection.bases(data["choices"]["python"], scratch)
    return data


def inspect_python(target):
    require(isinstance(target, str) and target.strip(), "请选择可执行的基础 Python")
    binary = Path(target.strip()).expanduser()
    require(binary.is_absolute() and executable(binary), "请选择可执行的基础 Python")
    scratch = data_path("runtime/environment-checks")
    scratch.mkdir(parents=True, exist_ok=True)
    info = detection.metadata(str(binary), "python", scratch)
    require(info, "无法读取此 Python 的版本", 424)
    return {**info, "target": str(binary)}


def selected_runtime(choices, selected):
    if selected.startswith("kernel:"):
        # Older preferences and notebook metadata identify a kernel by name only.
        name = selected.removeprefix("kernel:")
        matches = [r for r in choices if r.get("name") == name or name in r.get("kernel_names", ())]
        if matches:
            row = next((r for r in matches if r["available"]), matches[0])
            return {**row, "choice_id": row["id"], "id": selected}
        return None
    for row in choices:
        if row["id"] == selected:
            return row
        if selected in row.get("aliases", ()):
            return {**row, "id": selected, "choice_id": row["id"]}
    return None


def resolve(data, family, embedded=""):
    choices = data["choices"][family]
    selected = data["overrides"].get(family) or data["defaults"].get(family)
    if not selected and family == "jupyter":
        if embedded:
            selected = "kernel:" + embedded
        elif any((row.get("name") == "python3" or "python3" in row.get("kernel_names", ()))
                 and row["available"] for row in choices):
            selected = "kernel:python3"
    if selected:
        return selected_runtime(choices, selected) or {
            "id": selected, "label": selected.partition(":")[2] or selected,
            "family": family, "available": False,
        }
    if data.get("cell_document") and family != "jupyter":
        kernel = next((row for row in choices if row["available"] and row["kind"] == "kernel"), None)
        if kernel:
            return kernel
    return next((row for row in choices if row["available"]), None)


def profile_from_form(family, form):
    require(
        isinstance(form, dict) and isinstance(form.get("target"), str),
        "请指定本地运行环境",
    )
    kind = form.get("kind")
    require(
        kind in (("python-kernel", "live") if family == "jupyter" else ("executable",)),
        "运行环境类型不匹配",
    )
    target = Path(form["target"].strip()).expanduser()
    require(target.is_absolute() and target.is_file(), "请选择存在的本地文件")
    if kind == "live":
        from .notebook_runner import connection_metadata

        require(connection_metadata(target), "请选择有效的 Jupyter 连接文件")
    else:
        require(executable(target), "此文件不可执行")
    label = str(form.get("label", "")).strip()
    require(0 < len(label) <= 100, "请填写运行环境名称")
    return {"label": label, "family": family, "kind": kind, "target": str(target)}


def selection(c, p):
    family = p.get("family")
    require(family in LANGUAGES, "不支持的运行语言")
    project, folder, path = (
        p.get("project", ""),
        p.get("folder_key", ""),
        p.get("path", ""),
    )
    _, file_key = scope(c, project, folder, path)
    require(not access.is_run_snapshot(access.relative(path)), "运行快照为只读", 403)
    reg = stored(c)
    selected = p.get("selection", "")
    changed_profile = False
    if "profile" in p:
        form = p["profile"]
        candidate = profile_from_form(family, form)
        selected = form.get("id")
        if not selected and candidate["kind"] == "python-kernel":
            key = kernel_catalog.identity(candidate)
            selected = next((ident for ident, existing in reg["profiles"].items()
                             if existing["kind"] == "python-kernel" and kernel_catalog.identity(existing) == key), None)
        # A second file can reuse a matching interpreter without editing its
        # shared name, ownership or the other file's kernel session.
        changed_profile = not selected or bool(form.get("id"))
        if form.get("id"):
            old = reg["profiles"].get(selected)
            require(old and old["family"] == family, "运行环境已更改", 409)
            require(reg["revision"] == p.get("revision"), "运行环境已更改", 409)
            if old.get("venv") and (old["target"] == candidate["target"] or
                    (old["kind"] == candidate["kind"] == "python-kernel" and
                     kernel_catalog.identity(old) == kernel_catalog.identity(candidate))):
                candidate.update(
                    {k: old[k] for k in ("venv", "venv_owner", "venv_identity") if k in old}
                )
            if old.get("julia_project"):
                candidate["julia_project"] = old["julia_project"]
        elif not selected:
            selected = uid("environment")
        if changed_profile:
            runtime_removal.detect_prefix(candidate)
            runtime_removal.unhide(reg, {**candidate, "id": selected})
            kernel_catalog.unhide(reg, candidate)
            reg["profiles"][selected] = {"id": selected, **candidate}
            if candidate.get("venv"):
                for sibling in reg["profiles"].values():
                    if sibling.get("venv") == candidate["venv"]:
                        sibling["label"] = candidate["label"]
    elif selected:
        data = catalog(c, project, folder, path)
        row = selected_runtime(data["choices"][family], selected)
        require(row and row["available"], "运行环境不可用", 424)
    selected_profile = reg["profiles"].get(selected, {})
    if selected_profile.get("kind") == "live":
        require(project and file_key, "请在课题文件中连接已有内核")
        connection = Path(selected_profile["target"]).resolve()
        require(
            not any(
                r.get("kind") == "live"
                and Path(r["target"]).resolve() == connection
                and r.get("project")
                and (r["project"], r.get("folder_key")) != (project, folder)
                for r in stored(c)["profiles"].values()
            ),
            "该内核已连接其他课题",
            409,
        )
        selected_profile.update(project=project, folder_key=folder)
    values = setting(c, file_key, {}) if file_key else reg["defaults"]
    require(values.get(family, "") == p.get("previous", ""), "运行环境已更改", 409)
    if selected:
        values[family] = selected
    else:
        values.pop(family, None)
    if file_key:
        set_setting(c, file_key, values)
    if not file_key or changed_profile or selected_profile.get("kind") == "live":
        reg["revision"] += 1
        set_setting(c, REGISTRY, reg)
    return {"selection": selected}


def runtime_env(scratch, *, family="", cwd=None):
    family = family.lower()
    if family == "rmarkdown":
        family = "r"
    if family == "sagemath":
        family = "sage"
    local = str(scratch)
    if family in ("r", "sage") and cwd and " " in local:
        # R rejects a TMPDIR containing spaces. Sage's GAP interface has
        # the same restriction. Stay in this run's own scratch directory.
        relative = os.path.relpath(scratch, cwd)
        if " " not in relative:
            local = relative
    env = {
        "TMPDIR": local if family == "r" else str(scratch),
        "IPYTHONDIR": str(scratch / "ipython"),
        "JUPYTER_RUNTIME_DIR": str(scratch),
        "JUPYTER_CONFIG_DIR": str(scratch / "config"),
        "MPLCONFIGDIR": str(scratch / "mpl"),
        "XDG_CACHE_HOME": str(scratch),
        "PYTHONDONTWRITEBYTECODE": "1",
    }
    # Fresh installations otherwise try to create ~/.sage or ~/.maxima.
    if family == "sage":
        env["DOT_SAGE"] = str(Path(local) / "sage")
    # Sage also starts Maxima for symbolic integration and simplification.
    if family in ("sage", "maxima"):
        env["MAXIMA_USERDIR"] = str(scratch / "maxima")
    if family == "julia":
        # Keep the user's installed IJulia and packages visible. Only the
        # first (writable) depot is local to the running script or kernel.
        depots = os.getenv("JULIA_DEPOT_PATH") or str(Path.home() / ".julia")
        env["JULIA_DEPOT_PATH"] = os.pathsep.join([str(scratch / "julia"), depots, ""])
    return env


def probe(row):
    require(row and row.get("available"), "运行环境不可用", 424)
    area = data_path("runtime/environment-checks")
    area.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=area) as directory:
        scratch = Path(directory)
        jupyter = row["family"] == "jupyter" or row["kind"] == "kernel"
        args = (
            [sys.executable, "-IB", str(HELPER), "probe", dump(row)]
            if jupyter
            else [
                row["target"],
                "-version" if row["family"] == "wolfram" else "--version",
            ]
        )
        if row["family"] == "shell":
            args = [row["target"], "-c", "printf '%s' \"$0\""]
        elif row["family"] == "form":
            args = [row["target"], "-v"]
        elif row["family"] == "latex" and Path(row["target"]).name == "latexmk":
            args = [row["target"], "-v"]
        env = {
            k: os.environ[k]
            for k in ("PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "SYSTEMROOT")
            if k in os.environ
        }
        try:
            result = subprocess.run(
                args,
                cwd=scratch,
                env={**env, **runtime_env(scratch, family=row.get("language") or row["family"], cwd=scratch)},
                capture_output=True,
                text=True,
                errors="replace",
            )
        except OSError:
            require(False, "无法启动运行环境", 424)
        lines = (result.stdout.strip() or result.stderr.strip()).splitlines()
        require(
            result.returncode == 0,
            (lines[-1][:240] if lines else "运行环境连接失败"),
            424,
        )
        detail = lines[-1][:240] if lines else row["label"]
        if jupyter and lines:
            info = json.loads(lines[-1])
            if detection.kernel_python(row):
                package = detection.metadata(
                    row.get("binary") or row["target"], "python", area
                ).get("kernel_version")
                if package:
                    info.update(
                        kernel_implementation="ipykernel", kernel_version=package
                    )
            detection.remember_version(row, info)
            language = (
                info.get("version_language", "") + " " + info.get("version", "")
            ).strip()
            kernel = (
                info.get("kernel_implementation", "")
                + " "
                + info.get("kernel_version", "")
            ).strip()
            detail = (
                " · ".join(label for label in (language, kernel) if label)
                or row["label"]
            )
        elif row["family"] != "shell":
            match = detection.VERSION.search(result.stdout or result.stderr)
            if match:
                detection.remember_version(
                    row,
                    {
                        "version": match[1],
                        "version_language": LANGUAGES[row["family"]][0],
                    },
                )
        return {"ok": True, "detail": detail}
