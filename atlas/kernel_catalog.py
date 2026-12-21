"""Present one Jupyter launcher per environment and launch configuration."""

import json
from pathlib import Path

from .store import dump, require, set_setting, sha


def ordinary_ipykernel(meta):
    """Only collapse launchers equivalent to Atlas's built-in ipykernel command."""
    args = meta["argv"][1:]
    if args[:1] == ["-Xfrozen_modules=off"]:
        args = args[1:]
    return (
        not meta.get("env")
        and not meta.get("metadata", {}).get("kernel_provisioner")
        and meta.get("interrupt_mode", "signal") == "signal"
        and args in (["-m", "ipykernel_launcher", "-f", "{connection_file}"],
                     ["-m", "ipykernel", "-f", "{connection_file}"])
    )


def identity(row):
    # The executable alone is not a key: two venvs can symlink to the same Python.
    if row["kind"] == "python-kernel" or row.get("ordinary_ipykernel"):
        binary = Path(row.get("binary") or row["target"])
        try:
            directory = binary.parent.resolve()
            target = binary.resolve()
            default = directory / "python"
            if default.resolve() == target and (
                (directory.parent / "pyvenv.cfg").is_file() or (directory.parent / "conda-meta").is_dir()
            ):
                target = default
            key = ["python", str(directory), str(target)]
        except (OSError, RuntimeError):
            key = ["unresolved", str(binary)]
    else:
        key = [row["kind"], row["target"]]
    return sha(dump(key).encode())


def unhide(registry, profile):
    if registry.get("hidden_kernels") and profile["family"] == "jupyter":
        hidden = registry["hidden_kernels"]
        key = identity(profile)
        if key in hidden:
            hidden.remove(key)


def combine(rows, hidden):
    groups = {}
    for row in rows:
        groups.setdefault(identity(row), []).append(row)
    visible, removed = [], []
    for key, group in groups.items():
        # Keep the user label and profile editable. Preserve the discovered names
        # and IDs so notebook metadata and older file preferences still resolve.
        best = max(group, key=lambda r: (r["available"], r.get("custom", False), r["kind"] == "kernel"))
        row = {**best, "kernel_key": key}
        if len(group) > 1:
            row["aliases"] = [r["id"] for r in group if r["id"] != row["id"]]
            row["merged_sources"] = [
                "user profile" if r.get("custom") else
                "kernel.json" if r["kind"] == "kernel" else "environment ipykernel"
                for r in group
            ]
            row["kernel_names"] = list(dict.fromkeys(r["name"] for r in group if r.get("name")))
            for item in group:
                for field in ("venv", "environment_name", "project_environment", "name", "language", "probe_on_request"):
                    if field in item:
                        row.setdefault(field, item[field])
        if key in hidden:
            removed.append({k: row[k] for k in ("kernel_key", "label", "venv", "target") if k in row})
        else:
            visible.append(row)
    return visible, removed


def _in_use(c, key):
    from . import research_kernels

    if research_kernels.using_kernel(key):
        return True
    for job in c.execute(
        "SELECT json_extract(payload,'$.runtime.kernel_key') FROM jobs WHERE kind='research_run' "
        "AND (status IN ('queued','running') OR (stage='stopping' AND expires>unixepoch()))"
    ):
        if job[0] == key:
            return True
    return False


def change(c, p):
    """Remove Atlas settings only. No interpreter, spec or connection file is touched."""
    from . import research_environments as envs

    registry = envs.stored(c)
    require(registry["revision"] == p.get("revision"), "运行环境已更改", 409)
    data = envs.catalog(c, p.get("project", ""), p.get("folder_key", ""), p.get("path", ""))
    key = p.get("kernel_key")
    hidden = set(registry.get("hidden_kernels", []))
    if p.get("op") == "restore":
        require(any(r["kernel_key"] == key for r in data["removed_kernels"]), "运行环境已更改", 409)
        hidden.remove(key)
    else:
        require(p.get("op") == "remove", "内核操作无效")
        row = next((r for r in data["choices"]["jupyter"] if r["kernel_key"] == key), None)
        require(row and row["id"] == p.get("selection"), "运行环境已更改", 409)
        require(not _in_use(c, key), "内核正在使用，请先停止计算并关闭或断开内核。", 409)
        ids = {row["id"], *row.get("aliases", [])}
        if row.get("venv") and (row["kind"] == "python-kernel" or row.get("ordinary_ipykernel")):
            ids.add("venv-kernel:" + row["venv"])
        for ident in ids:
            registry["profiles"].pop(ident, None)
        if row["kind"] != "live":
            hidden.add(key)
        # A named default may refer to a different environment in another
        # project. Drop it only when no other visible kernel has this name.
        names = set(row.get("kernel_names", []))
        if row.get("name"):
            names.add(row["name"])
        for other in data["choices"]["jupyter"]:
            if other["kernel_key"] != key:
                names.difference_update(other.get("kernel_names", []))
                names.discard(other.get("name"))
        ids.update("kernel:" + name for name in names)
        if registry["defaults"].get("jupyter") in ids:
            del registry["defaults"]["jupyter"]
        for setting_key, raw in c.execute(
            "SELECT key,value FROM settings WHERE key LIKE 'research.file-environment.%'"
        ).fetchall():
            values = json.loads(raw)
            if values.get("jupyter") in ids:
                del values["jupyter"]
                set_setting(c, setting_key, values)
    registry["hidden_kernels"] = sorted(hidden)
    registry["revision"] += 1
    set_setting(c, envs.REGISTRY, registry)
    return {"revision": registry["revision"]}
