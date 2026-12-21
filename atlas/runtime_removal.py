"""Remove runtime choices by catalog identity, never by a client-supplied path."""

import contextlib
import json
import os
import shutil
import sys
from pathlib import Path
from uuid import uuid4

from .store import AtlasError, data_dir, db, dump, require, set_setting, sha

CHANGED = "运行环境已更改"
PROTECTED = "此位置包含项目、共享程序或其他文件，只能移除配置。"
JULIA_FILES = {"Project.toml", "JuliaProject.toml", "Manifest.toml", "JuliaManifest.toml"}


def detect_prefix(row):
    """Keep the launcher directory, not the shared interpreter behind a symlink."""
    if row["kind"] == "live" or row.get("julia_project") or row.get("venv"):
        return
    path = Path(row.get("binary") or row["target"])
    if not path.is_absolute() or path.parent.name not in ("bin", "Scripts"):
        return
    prefix = path.parent.parent
    if (prefix / "pyvenv.cfg").is_file() or (prefix / "conda-meta").is_dir():
        row["venv"] = str(prefix)


def key(row):
    if row.get("venv"):
        return "venv:" + row["venv"]
    return row["family"] + ":" + row["id"]


def filter_choices(choices, registry):
    hidden = set(registry.get("hidden_runtimes", ()))
    removed = {}
    for family, rows in choices.items():
        visible = []
        for row in rows:
            detect_prefix(row)
            k = key(row)
            if k in hidden:
                path = row.get("venv") or row.get("binary") or row["target"]
                entry = removed.setdefault(k, {
                    "key": k, "families": [], "path": path,
                    "label": Path(path).name if row.get("venv") else row["label"],
                })
                if family not in entry["families"]:
                    entry["families"].append(family)
            else:
                visible.append(row)
        choices[family] = visible
    return list(removed.values())


def unhide(registry, row):
    if registry.get("hidden_runtimes"):
        registry["hidden_runtimes"] = [
            k for k in registry["hidden_runtimes"] if k != key(row)
        ]


def protected_roots(c):
    library = data_dir()
    for p in (Path.home(), Path(sys.prefix), Path(sys.base_prefix), library, Path(__file__)):
        yield p.resolve()
    for raw, in c.execute(
        "SELECT value FROM settings WHERE key GLOB 'research.project.*' "
        "OR key GLOB 'writing.folder.*' OR key GLOB 'explore.project.*'"
    ):
        binding = json.loads(raw)
        if not isinstance(binding, dict):
            continue
        location = binding.get("root") or binding.get("dir")
        if isinstance(location, str) and location:
            location = library / location
            try:
                yield location.resolve()
            except (ValueError, OSError, RuntimeError):
                yield location


def disk_identity(folder, kind, roots):
    """A directory is disposable only if it is a standalone environment."""
    try:
        if (not folder.is_absolute() or folder.resolve(strict=True) != folder
                or folder.is_mount() or (folder / ".git").exists()
                or any(p.is_relative_to(folder) for p in roots)):
            return ""
        if kind == "julia":
            files = list(folder.iterdir())
            if not any(f.name in ("Project.toml", "JuliaProject.toml") for f in files):
                return ""
            if any(f.name not in JULIA_FILES or f.is_symlink() or not f.is_file() for f in files):
                return ""
            markers = sorted(files)
        elif (folder / "conda-meta").is_dir():
            if ((folder / "conda-meta").is_symlink() or (folder / "condabin").exists()
                    or (folder / "envs").exists() or (folder / "pkgs").exists()):
                return ""
            markers = [folder / "conda-meta/history"]
        else:
            cfg = folder / "pyvenv.cfg"
            binary = folder / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
            if (binary.parent.is_symlink() or not (binary.is_file() or binary.is_symlink())
                    or not cfg.is_file() or cfg.is_symlink() or cfg.stat().st_size > 65536):
                return ""
            if not any(line.partition("=")[0].strip().lower() == "home" and line.partition("=")[2].strip()
                       for line in cfg.read_text(errors="replace").splitlines()):
                return ""
            markers = [cfg]
        if any(p.is_symlink() or not p.is_file() for p in markers):
            return ""
        st = folder.stat()
        stamp = [(p.name, p.stat().st_ino, p.stat().st_mtime_ns) for p in markers]
        return sha(dump([str(folder), st.st_dev, st.st_ino, stamp]).encode())
    except (OSError, ValueError, RuntimeError):
        return ""


def describe(c, data, family=""):
    roots = None
    names = {r["venv"]: r["label"] for r in data["choices"]["python"]
             if r.get("venv") and r.get("custom")}
    checked = {}
    for language, rows in data["choices"].items():
        if family and family != language and not (family == "jupyter" and language == "python"):
            continue
        for row in rows:
            kind = "julia" if row.get("julia_project") else "venv" if row.get("venv") else "runtime"
            path = row.get("julia_project") or row.get("venv") or row.get("binary") or row["target"]
            label = names.get(path, Path(path).name) if kind == "venv" else row["label"]
            if kind != "runtime" and path not in checked:
                if roots is None:
                    roots = tuple(protected_roots(c))
                checked[path] = disk_identity(Path(path), kind, roots)
            stamp = checked.get(path, "") if kind != "runtime" else ""
            row["removal"] = {
                "kind": kind, "path": path, "label": label, "disk": bool(stamp),
                "missing": kind != "runtime" and not stamp and not os.path.lexists(path),
                "token": sha(dump([key(row), path, label, stamp, data["revision"]]).encode()),
            }


def forget(c, reg, data, row):
    """Clear aliases in defaults and all file overrides, scoped to their language."""
    removed = {}
    for family, choices in data["choices"].items():
        names, retained = set(), set()
        ids = removed[family] = set()
        for other in choices:
            match = key(other) == key(row)
            group = names if match else retained
            group.update(other.get("kernel_names", ()))
            if other.get("name"):
                group.add(other["name"])
            if match:
                ids.update([other["id"], *other.get("aliases", ())])
        ids.update("kernel:" + name for name in names - retained)
    if row.get("venv"):
        removed["jupyter"].add("venv-kernel:" + row["venv"])
    for ident, profile in list(reg["profiles"].items()):
        if ident in removed[profile["family"]]:
            del reg["profiles"][ident]

    def clean(values):
        return {f: ident for f, ident in values.items() if ident not in removed.get(f, ())}

    reg["defaults"] = clean(reg["defaults"])
    for name, raw in c.execute(
        "SELECT key,value FROM settings WHERE key LIKE 'research.file-environment.%'"
    ).fetchall():
        old = json.loads(raw)
        new = clean(old)
        if old != new:
            set_setting(c, name, new)


def change(p, registered=""):
    from . import research_environments as envs, research_venvs as venvs

    quarantine = None
    with contextlib.ExitStack() as locks:
        try:
            with db(True) as c:
                reg = envs.stored(c)
                scope = [p.get(k, "") for k in ("project", "folder_key", "path")]
                require(all(isinstance(v, str) for v in scope), CHANGED, 409)
                data = envs.catalog(c, *scope)
                if not registered:
                    require(p.get("revision") == reg["revision"], CHANGED, 409)
                hidden = set(reg.get("hidden_runtimes", ()))
                if p.get("op") == "restore":
                    require(not registered, CHANGED, 409)
                    item = next((r for r in data["removed_runtimes"] if r["key"] == p.get("key")), None)
                    require(item, CHANGED, 409)
                    hidden.remove(item["key"])
                else:
                    require(p.get("op", "remove") == "remove", CHANGED)
                    if registered:
                        profile = reg["profiles"].get(registered)
                        require(profile and profile.get("venv"), "运行环境不可用", 404)
                        family, ident = profile["family"], registered
                    else:
                        family, ident = p.get("family"), p.get("selection")
                    require(isinstance(family, str) and family in envs.LANGUAGES and isinstance(ident, str), CHANGED)
                    describe(c, data, family)
                    row = envs.selected_runtime(data["choices"][family], ident)
                    require(row, CHANGED, 409)
                    target = row["removal"]
                    require(registered or target["token"] == p.get("token"), CHANGED, 409)
                    require(p.get("confirm") == target["label"], "请输入环境名称以确认", 409)
                    directory = row.get("venv") or row.get("julia_project")
                    if family == "jupyter" and not directory:
                        from . import kernel_catalog

                        require(not p.get("delete_files"), PROTECTED, 403)
                        return kernel_catalog.change(c, {
                            **p, "op": "remove", "selection": row.get("choice_id") or row["id"],
                            "kernel_key": row["kernel_key"],
                        })
                    if directory:
                        folder = Path(directory)
                        locks.enter_context(venvs.lease(folder))
                        venvs.idle(c, folder)
                    if p.get("delete_files") is True:
                        require(directory and target["disk"], PROTECTED, 403)
                        # Recheck after acquiring the lease, before taking ownership.
                        original = folder.lstat()
                        if registered:
                            require(profile.get("venv_identity") == [original.st_dev, original.st_ino], CHANGED, 409)
                        describe(c, data, family)
                        require(target == envs.selected_runtime(data["choices"][family], ident)["removal"], CHANGED, 409)
                        quarantine = folder.with_name(".atlas-remove-" + str(uuid4()))
                        folder.rename(quarantine)
                        require(os.path.samestat(original, quarantine.lstat()), CHANGED, 409)
                    elif row.get("venv") or not row.get("custom"):
                        hidden.add(key(row))
                    forget(c, reg, data, row)
                reg["hidden_runtimes"] = sorted(hidden)
                reg["revision"] += 1
                set_setting(c, envs.REGISTRY, reg)
        except BaseException:
            if quarantine and quarantine.exists() and not folder.exists():
                quarantine.rename(folder)
            raise
        if quarantine:
            try:
                shutil.rmtree(quarantine)
            except OSError as exc:
                # The settings were committed. Make the remaining files locatable.
                raise AtlasError(f"Runtime removed. Some files could not be deleted in {quarantine}", 409) from exc
    return {"removed": p.get("op") != "restore", "revision": reg["revision"]}
