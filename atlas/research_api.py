"""Project files, bound references and computations for the research workspace."""

import json
import os
import subprocess
import sys
from pathlib import Path

from fastapi import BackgroundTasks, Body, Response
from fastapi.responses import FileResponse, JSONResponse

from . import (
    jobs,
    kernel_catalog,
    project_outputs,
    research_access as access,
    research_runs as runs,
    research_space as space,
    research_environments as envs,
    research_explorer as explorer,
    research_packages,
    research_venvs,
    runtime_removal,
    research_terminal as terminals,
    research_kernels as editor_kernels,
)
from .http_commands import AtlasRouter
from .store import AtlasError, db, dump, get, require, set_setting, setting, sha, uid

router = AtlasRouter(prefix="/api/v1/research-space")


@router.get("")
def index():
    with db() as c:
        rows = [
            dict(r)
            for r in c.execute(
                "SELECT id,title,updated FROM objects WHERE kind='project' AND deleted=0 ORDER BY updated DESC"
            )
        ]
        options = space.schemes(c)
        last = setting(c, "research.last_view", "work")
        return {
            "projects": rows,
            "schemes": options,
            "base": str(space.managed()),
            "view": last
            if last in {v["id"] for v in options}
            else next((v["id"] for v in options), ""),
        }


def select_local_folder(initial=None):
    from . import native_host
    if native_host.available():
        selected = native_host.call("folder", initial=str(initial) if initial else "")
        if not selected:
            return {"cancelled": True}
        path = Path(selected).resolve(strict=True)
        require(path.is_dir(), "请选择已有的保存目录")
        return {"path": str(path)}
    require(sys.platform == "darwin", "此系统无法打开目录选择器", 424)
    args = ["/usr/bin/osascript", "-e", "POSIX path of (choose folder)"]
    if initial is not None:
        # Pass the verified project location as data, including paths containing quotes.
        args = ["/usr/bin/osascript", "-e", """on run argv
    set startFolder to (POSIX file (item 1 of argv)) as alias
    return POSIX path of (choose folder default location startFolder)
end run""", str(initial)]
    result = subprocess.run(
        args,
        capture_output=True,
        text=True,
    )
    if result.returncode:
        if "-128" in result.stderr:
            return {"cancelled": True}
        require(False, "无法打开文件夹选择器", 424)
    try:
        path = Path(result.stdout.rstrip("\r\n")).resolve(strict=True)
    except (OSError, ValueError, RuntimeError) as exc:
        raise AtlasError("请选择已有的保存目录") from exc
    require(path.is_dir(), "请选择已有的保存目录")
    return {"path": str(path)}


@router.post("/environments/choose-folder")
def choose_environment_folder():
    return select_local_folder()


@router.post("/choose-folder")
def choose_folder(project: str = "", manuscript: str = ""):
    if project or manuscript:
        from .documents import manuscript_folder
        with db() as c:
            initial = manuscript_folder(c, manuscript) if manuscript else space.path_for(c, project)
        selected = select_local_folder(initial)
    else:
        selected = select_local_folder()
    if selected.get("cancelled"):
        return selected
    path = Path(selected["path"])
    require(
        path.is_dir() and path not in (Path("/"), Path.home()), "请选择具体的课题文件夹"
    )
    token = uid("folder")
    with db(True) as c:
        set_setting(c, "research.folder." + token, str(path))
    return {
        "folder_token": token,
        "path": str(path),
        "title": path.name,
        "readonly": not access.writable(path),
    }


@router.post("")
def create(p: dict):
    with db(True) as c:
        return space.start(c, p, p.get("existing"))


@router.get("/environments")
def environments(
    project: str = "",
    folder_key: str = "",
    path: str = "",
    kernel: str = "",
    family: str = "",
    refresh: bool = False,
):
    require(not family or family in envs.LANGUAGES, "不支持的运行语言")
    with db() as c:
        data = envs.catalog(c, project, folder_key, path)
        runtime_removal.describe(c, data, family)
    envs.describe(data, family, refresh)
    data["effective"] = {f: envs.resolve(data, f, kernel) for f in envs.LANGUAGES}
    inherited = {**data, "overrides": {}, "defaults": data["defaults"] if path else {}}
    data["inherited"] = {f: envs.resolve(inherited, f, kernel) for f in ([family] if family else envs.LANGUAGES)}
    return data


@router.put("/environments/python-info")
def inspect_python(p: dict):
    return envs.inspect_python(p.get("target"))


@router.put("/environments/selection")
def select_environment(p: dict):
    with db(True) as c:
        return envs.selection(c, p)


@router.put("/environments/kernel")
def change_kernel(p: dict):
    with db(True) as c:
        return kernel_catalog.change(c, p)


@router.post("/environments/venv")
def create_virtual_environment(p: dict, background_tasks: BackgroundTasks = None):
    return research_venvs.create(p, background_tasks)


@router.put("/environments/attach")
def attach_virtual_environment(p: dict):
    return research_venvs.attach(p)


@router.put("/environments/packages")
def runtime_packages(p: dict):
    return research_packages.manage(p)


@router.put("/environments/{ident}/packages")
def environment_packages(ident: str, p: dict):
    return research_venvs.packages(ident, p)


@router.put("/environments/remove")
def change_runtime(p: dict):
    return runtime_removal.change(p)


@router.put("/environments/{ident}/remove")
def remove_environment(ident: str, p: dict):
    return research_venvs.remove(ident, p)


@router.put("/environments/{ident}/name")
def rename_environment(ident: str, p: dict):
    with db(True) as c:
        registry = envs.stored(c)
        row = registry["profiles"].get(ident)
        require(row, "运行环境不可用", 404)
        label = research_venvs.display_name(p.get("label"), "")
        for other in registry["profiles"].values():
            if (
                other["id"] == ident
                or row.get("venv")
                and other.get("venv") == row["venv"]
            ):
                other["label"] = label
        registry["revision"] += 1
        set_setting(c, envs.REGISTRY, registry)
    return {"label": label}


@router.put("/environments/julia")
def named_julia_environment(p: dict):
    folder = research_venvs.existing_folder(p.get("directory"))
    creating = p.get("create") is True
    if creating:
        folder = folder / research_venvs.folder_name(p.get("name"))
    label = research_venvs.display_name(p.get("label"), folder.name)
    binary = str(p.get("executable") or "").strip()
    require(
        not binary or Path(binary).is_absolute() and envs.executable(binary),
        "此文件不可执行",
    )
    with research_venvs.lease(folder):
        if creating:
            try:
                folder.mkdir(mode=0o700)
            except FileExistsError as exc:
                raise AtlasError(
                    "该位置已存在文件或文件夹，请更换环境名称", 409
                ) from exc
            except OSError as exc:
                raise AtlasError("无法在所选目录创建文件夹", 403) from exc
        try:
            if creating:
                (folder / "Project.toml").write_text("[deps]\n")
            require(envs.julia_project(folder), "请选择包含 Project.toml 的 Julia 环境")
            with db(True) as c:
                registry = envs.stored(c)
                ident = next(
                    (
                        k
                        for k, r in registry["profiles"].items()
                        if r.get("julia_project") == str(folder)
                    ),
                    None,
                ) or uid("environment")
                registry["profiles"][ident] = {
                    "id": ident,
                    "kind": "executable",
                    "family": "julia",
                    "julia_project": str(folder),
                    "target": binary,
                    "label": label,
                }
                registry["revision"] += 1
                set_setting(c, envs.REGISTRY, registry)
        except BaseException:
            if creating:
                (folder / "Project.toml").unlink(missing_ok=True)
                folder.rmdir()
            raise
    return {"directory": str(folder), "profiles": {"julia": ident}}


@router.post("/{pid}/julia-environment")
def project_julia(pid: str, p: dict):
    with db(True) as c:
        root, _ = envs.scope(c, pid, p.get("folder_key", ""))
        current = envs.julia_project(root)
        if not current:
            space.save_file(
                c,
                pid,
                {
                    "path": "Project.toml",
                    "text": "[deps]\n",
                    "folder_key": p["folder_key"],
                },
            )
        return {"directory": str(root)}


@router.put("/environments/probe")
def probe_environment(p: dict):
    family = p.get("family")
    require(family in envs.LANGUAGES, "不支持的运行语言")
    with db() as c:
        data = envs.catalog(
            c, p.get("project", ""), p.get("folder_key", ""), p.get("path", "")
        )
    if "profile" in p:
        row = {**envs.profile_from_form(family, p["profile"]), "available": True}
        if p.get("validate_only") is True and row["kind"] == "python-kernel":
            research_venvs.validate_kernel(row["target"])
            return {"available": True}
    else:
        # Probe exactly what would be used by Apply, including inheritance.
        values = data["overrides"] if p.get("path") else data["defaults"]
        values[family] = p.get("selection", "")
        row = envs.resolve(data, family, p.get("kernel", ""))
    return envs.probe(row)


@router.post("/choose-runtime-file")
def choose_runtime_file():
    from . import native_host
    if native_host.available():
        selected = native_host.call("file")
        return {"path": selected} if selected else {"cancelled": True}
    require(sys.platform == "darwin", "此系统无法打开文件选择器", 424)
    result = subprocess.run(
        ["/usr/bin/osascript", "-e", "POSIX path of (choose file)"],
        capture_output=True,
        text=True,
    )
    if result.returncode:
        if "-128" in result.stderr:
            return {"cancelled": True}
        require(False, "无法打开文件选择器", 424)
    return {"path": result.stdout.rstrip("\r\n")}


@router.get("/{pid}")
def get_project(pid: str):
    with db() as c:
        return space.state(c, pid)


@router.patch("/{pid}")
def edit_project(pid: str, p: dict):
    with db(True) as c:
        old = access.folder_key(space.binding(c, pid))
        project = space.change(c, pid, p)
        new = access.folder_key(space.binding(c, pid))
    if new != old:
        terminals.retire(pid, old)
        editor_kernels.retire(pid, old)
    return project


@router.get("/{pid}/tree")
def tree(pid: str, path: str = "", folder_key: str | None = None):
    with db() as c:
        access.check_folder(space.binding(c, pid), folder_key)
        return space.children(c, pid, path)


@router.post("/{pid}/tree/branches")
def tree_branches(pid: str, paths: list[str], folder_key: str = Body(...), known: str = Body("")):
    """Refresh all visible branches together, using the same folder checks as tree()."""
    rows = {}
    with db() as c:
        access.check_folder(space.binding(c, pid), folder_key)
        for path in dict.fromkeys(paths):
            try:
                rows[path] = space.children(c, pid, path)
            except AtlasError as exc:
                if exc.status != 404:
                    raise
                rows[path] = []  # A branch may have been removed outside Atlas.
    snapshot = sha(dump(rows).encode())
    return {"unchanged": True} if snapshot == known else {"snapshot": snapshot, "branches": rows}


@router.get("/{pid}/locations")
def locations(pid: str, folder_key: str):
    from . import research_locations as loc
    with db() as c:
        binding = loc.binding(c, pid)
        access.check_folder(binding, folder_key)
        return loc.overview(c, pid, binding)


@router.put("/{pid}/locations")
def change_location(pid: str, p: dict):
    from . import research_locations as loc
    with db(True) as c:
        b = loc.binding(c, pid)
        access.check_folder(b, p["folder_key"])
        existing = next((g for g in loc.visible(c, pid, b, manage=True) if g["id"] == p.get("id")), None)
        if p.get("id"):
            require(existing, "该授权位置不存在", 404)
            if p.get("remove"):
                c.execute("DELETE FROM settings WHERE key=?", (loc.PREFIX + existing["id"],))
                return {"removed": True}
            require(not existing["used"] and not (existing["scope"] == "once" and existing["request"]),
                    "此授权请求已结束", 409)
        path = loc.location(p.get("path") or (existing or {}).get("path"))
        cid = (existing or {}).get("conversation", "")
        if p["scope"] == "conversation" and not existing:
            parent = next((g for g in loc.visible(c, pid, b, manage=True)
                           if g["id"] == p.get("parent_id") and g["scope"] == "conversation"), None)
            require(parent and parent["directory"] and Path(parent["path"]) in path.parents, "Invalid parent", 409)
            cid = parent["conversation"]
        # Editing a pre-upgrade Research grant must not silently share its rights.
        legacy = existing and existing["scope"] == "permanent" and not existing.get("all_modules")
        shared = p.get("all_modules") is True or (not legacy and p.get("all_modules") is not False)
        require(shared or b.get("module", "research") == "research", "权限设置无效")
        return loc.put(c, pid, b, path, p["mode"], p["scope"], fixed=existing["id"] if existing else None,
                       all_modules=shared, conversation=cid)


@router.get("/{pid}/locations/tree")
def location_tree(pid: str, folder_key: str, ident: str, path: str):
    from . import research_locations as loc
    with db() as c:
        b = loc.binding(c, pid)
        access.check_folder(b, folder_key)
        base = next((g for g in loc.visible(c, pid, b, manage=True) if g["id"] == ident and g["directory"]), None)
        target = loc.location(path)
        require(base and target.is_relative_to(Path(base["path"])) and target.is_dir(), "该授权位置不存在", 404)
        loc.external(target, b)
        return loc.browse(target)


@router.put("/{pid}/location-requests/{ident}")
def location_decision(pid: str, ident: str, p: dict):
    from . import research_locations as loc
    with db(True) as c:
        b = loc.binding(c, pid)
        access.check_folder(b, p["folder_key"])
        loc.decide(c, pid, b, ident, p["scope"], p.get("mode"))
    return {"updated": True}


@router.put("/download-requests/{ident}/choose")
def choose_download(ident: str, p: dict | None = None):
    from . import research_downloads
    return research_downloads.choose(ident, (p or {}).get("scope", "once"))


@router.post("/{pid}/explorer")
def explorer_action(pid: str, p: dict):
    with db(True) as c:
        result = explorer.apply(c, pid, p)
    if result.get("op") in ("move", "rename", "trash"):
        editor_kernels.retire(pid, p.get("folder_key"), [v["from"] for v in result["changes"] if v.get("from")])
    return result


@router.get("/{pid}/explorer/trash")
def explorer_trash(pid: str, folder_key: str):
    with db() as c:
        access.check_folder(space.binding(c, pid), folder_key)
        return explorer.trash_history(c, pid, space.path_for(c, pid))


@router.put("/{pid}/explorer/trash/{batch}/purge")
def purge_explorer_trash(pid: str, batch: str, p: dict):
    return explorer.purge_trash(pid, p.get("folder_key"), batch)


@router.get("/{pid}/explorer/search")
def explorer_search(pid: str, folder_key: str, q: str, offset: int = 0):
    with db() as c:
        access.check_folder(space.binding(c, pid), folder_key)
        return explorer.find(c, pid, q, offset)


@router.patch("/{pid}/file-access")
def file_access(pid: str, p: dict):
    with db(True) as c:
        return access.update(c, pid, p)


@router.get("/{pid}/papers/{work}")
def paper(pid: str, work: str):
    with db() as c:
        return space.paper(c, pid, work)


@router.get("/{pid}/paper-directory")
def paper_directory(pid: str, folder: str = ""):
    with db() as c:
        return space.paper_directory(c, pid, folder)


@router.get("/{pid}/sessions")
def project_sessions(pid: str, folder_key: str):
    return terminals.list_sessions(pid, folder_key)


@router.put("/{pid}/terminal/{client}")
def terminal_command(pid: str, client: str, p: dict):
    return terminals.command(pid, client, p)


@router.get("/{pid}/terminal/{client}")
def terminal_output(pid: str, client: str, folder_key: str, offset: int = 0):
    return JSONResponse(
        terminals.output(pid, client, folder_key, offset),
        headers={"Cache-Control": "no-store"},
    )


@router.get("/{pid}/file")
def file(pid: str, path: str, metadata: bool = False, folder_key: str | None = None,
         preview: bool = False):
    with db() as c:
        info = space.file(c, pid, path, metadata=metadata, folder_key=folder_key)
    # One request for an explicitly opened, small project PDF. Keep the
    # ordinary JSON contract for other clients, long paths and range reads.
    limit = 2 * 1024 * 1024
    if preview and folder_key and not metadata and info["type"] == ".pdf" and 0 < info["size"] < limit:
        header = json.dumps(info, ensure_ascii=True, separators=(",", ":"))
        if len(header) <= 4096:
            try:
                flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
                with os.fdopen(os.open(info["location"], flags), "rb") as stream:
                    unchanged = space.file_stamp(os.fstat(stream.fileno())) == info["stamp"]
                    data = stream.read(info["size"] + 1) if unchanged else b""
                    unchanged = unchanged and space.file_stamp(os.fstat(stream.fileno())) == info["stamp"]
            except OSError:
                unchanged = False
            if unchanged and len(data) == info["size"]:
                return Response(data, media_type="application/octet-stream", headers={
                    "X-Atlas-Pdf": header, "X-Content-Type-Options": "nosniff",
                    "Cache-Control": "no-store",
                })
            with db() as c:
                return space.file(c, pid, path, folder_key=folder_key)
    return info


@router.get("/{pid}/media")
def media(pid: str, path: str, folder_key: str | None = None):
    with db() as c:
        f = space.path_for(c, pid, path, folder_key=folder_key)
    require(
        f.is_file() and f.suffix.lower() in space.IMAGES | {".pdf"},
        "无法预览此文件",
        404,
    )
    return FileResponse(f, headers={"X-Content-Type-Options": "nosniff"})


@router.put("/{pid}/file")
def save_file(pid: str, p: dict):
    try:
        with db(True) as c:
            return space.save_file(c, pid, p)
    except PermissionError as exc:
        raise AtlasError("系统不允许更改此位置", 403) from exc


@router.post("/{pid}/references")
def add(pid: str, p: dict):
    with db(True) as c:
        return space.add(c, pid, p["work"])


@router.get("/{pid}/engines")
def engines(pid: str):
    with db() as c:
        root = space.path_for(c, pid)
    return runs.engines(root)


@router.post("/{pid}/runs")
def compute(pid: str, p: dict):
    with db(True) as c:
        access.check_folder(space.binding(c, pid), p.get("folder_key"))
        return runs.queue(c, pid, p)


def progress_cell(path: Path, expected: int):
    """Read only the output committed by the observed progress cursor."""
    try:
        if not path.is_file() or path.stat().st_size > space.MAX_EDIT:
            return None
        data = json.loads(path.read_bytes())
    except FileNotFoundError:
        return None  # Final notebook has replaced the preview.
    # The writer replaces each cell before advancing the shared cursor.
    # Defer a newer cell until the next poll. Older workers omit the tag.
    if data.pop("_revision", expected) != expected:
        return None
    return data


def notebook_progress(c, pid, run, after=0, *, outputs=True):
    area = "runs/" + run + "/"
    cursor = space.path_for(c, pid, area + "tmp/editor-progress.json")
    try:
        if not cursor.is_file() or cursor.stat().st_size > space.MAX_EDIT:
            return None
        state = json.loads(cursor.read_bytes())
        manifest = json.loads(space.path_for(c, pid, area + "run.json").read_bytes())
        execution = manifest.get("execution", {})
        mapping = execution.get("cells") or execution.get("blocks", [])
        active = next((m["index"] for m in mapping if m["snapshot"] == state["active"]), None)
        rows = []
        if not outputs:
            return {"active": active, "revision": state["revision"], "versions": state["versions"]}
        if state["revision"] > after:
            for m in mapping:
                snap = m["snapshot"]
                version = state["versions"].get(str(snap), 0)
                if version <= after:
                    continue
                part = space.path_for(c, pid, area + f"tmp/editor-cell-{snap}.json")
                data = progress_cell(part, version)
                if data is not None:
                    rows.append({**m, **data})
        return {"active": active, "revision": state["revision"], "cells": rows}
    except FileNotFoundError:
        # The worker removes the progress files when it commits the final notebook.
        return None


@router.get("/{pid}/file-execution")
def file_execution(pid: str, path: str, folder_key: str, after_job: str = "", after: int = 0):
    with db() as c:
        binding = space.binding(c, pid)
        access.check_folder(binding, folder_key)
        name = access.relative(path)
        rows = c.execute(
            "SELECT id,CASE WHEN status='cancelled' AND stage='stopping' AND expires>unixepoch() "
            "THEN 'stopping' ELSE status END AS status,error,json_extract(payload,'$.editor_cell') AS cell_index, "
            "json_extract(payload,'$.editor_blocks') AS editor_blocks, "
            "json_extract(result,'$.output_notice') AS output_notice, "
            "json_extract(payload,'$.run') AS run "
            "FROM jobs WHERE kind='research_run' AND scope=? AND "
            "json_extract(payload,'$.name')=? AND json_extract(payload,'$.folder')=? "
            "ORDER BY CASE WHEN status='running' THEN 0 WHEN status='queued' THEN 1 ELSE 2 END, "
            "jobs.rowid DESC", (pid, name, sha(binding["root"].encode())),
        )
        row = next(space.existing_runs(Path(binding["root"]), rows), None)
        job = dict(row) if row else None
        if job and job.pop("editor_blocks", False):
            job["block_batch"] = True
            if job["status"] in ("running", "stopping"):
                cursor = notebook_progress(c, pid, job["run"], outputs=False)
                if cursor:
                    job["cell_index"] = cursor["active"]
        if job and name.lower().endswith(".ipynb") and (job["id"] != after_job or job["status"] not in ("running","stopping","queued")):
            from .research_fragments import usage_key
            job["cell_usage"] = list(setting(c, usage_key(pid, folder_key, name), {}).values())
        if job and job["status"] in ("running", "stopping") and name.lower().endswith(".ipynb"):
            progress = notebook_progress(c, pid, job["run"], after if after_job == job["id"] else 0)
            if progress:
                job["progress"] = progress
        preview = None
        if Path(name).suffix.lower() == ".tex":
            previews = c.execute(
                "SELECT json_extract(payload,'$.run') AS run FROM jobs WHERE kind='research_run' AND scope=? "
                "AND status='succeeded' AND json_extract(payload,'$.name')=? AND json_extract(payload,'$.folder')=? "
                "ORDER BY rowid DESC", (pid, name, sha(binding["root"].encode())),
            )
            expected = str(Path(name).with_suffix(".pdf"))
            known = setting(c, project_outputs.key(pid, folder_key), {})
            if expected in known:
                path = space.path_for(c, pid, expected)
                if path.is_file() and project_outputs.digest(path) == known[expected]:
                    preview = expected
            if not preview and expected not in known:
                for row in space.existing_runs(Path(binding["root"]), previews):
                    # Versions up to 1.6.13 stored output under the run.
                    folder = "runs/" + row["run"] + "/outputs/"
                    for filename in dict.fromkeys((Path(expected).name, "result.pdf")):
                        if space.path_for(c, pid, folder + filename).is_file():
                            preview = folder + filename
                            break
                    if preview:
                        break
    return {"kernel": editor_kernels.active(pid, folder_key, name), "job": job,
            **({"preview_pdf":preview} if preview else {})}


@router.put("/{pid}/kernel-variables")
def kernel_variables(pid: str, p: dict):
    return JSONResponse(editor_kernels.inspect_editor(pid, p))


@router.put("/{pid}/notebook-widget")
def notebook_widget(pid: str, p: dict):
    return JSONResponse(editor_kernels.inspect_editor(pid, p, controls=True))


@router.put("/{pid}/wolfram-view")
def wolfram_view(pid: str, p: dict):
    return JSONResponse(editor_kernels.wolfram_view(pid, p))


@router.put("/{pid}/file-execution")
def control_execution(pid: str, p: dict):
    if p.get("op") != "interrupt":
        return editor_kernels.command(pid, p)
    with db(True) as c:
        binding = space.binding(c, pid)
        access.check_folder(binding, p.get("folder_key"))
        j = jobs.job(c, p.get("job"))
        require(j["kind"] == "research_run" and j["scope"] == pid
                and j["payload"].get("folder") == sha(binding["root"].encode())
                and j["payload"]["name"] == p.get("path"), "运行不属于此文件", 409)
        if p.get("cell_index") is not None:
            index = p["cell_index"]
            current = j["payload"].get("editor_cell")
            if current is None and (p["path"].lower().endswith(".ipynb") or j["payload"].get("editor_blocks")):
                progress = notebook_progress(c, pid, j["payload"]["run"], outputs=False)
                current = progress["active"] if progress else None
            require(type(index) is int and index == current and j["status"] in ("queued", "running"),
                    "单元已结束或切换", 409)
        jobs.cancel(c, j["id"])
        if j["status"] == "running":
            editor_kernels.interrupt(pid, p["folder_key"], p["path"], j["payload"].get("interactive_session"))
    return {"ok": True}


@router.get("/{pid}/runs/{job}")
def computation(pid: str, job: str, cell_output: bool = False):
    with db() as c:
        j = jobs.job(c, job)
        require(
            j["kind"] == "research_run" and j["scope"] == pid, "运行不属于此课题", 404
        )
        require(
            j["payload"].get("folder")
            in (None, sha(space.binding(c, pid)["root"].encode())),
            "该计算属于之前的课题文件夹",
            409,
        )
        area = "runs/" + j["payload"]["run"] + "/"
        try:
            manifest = json.loads(space.path_for(c, pid, area + "run.json").read_text())
        except FileNotFoundError as exc:
            raise AtlasError("该运行记录已删除", 404) from exc
        if not space.path_for(c, pid, manifest["source"]).is_file():
            manifest["source"] = None
        manifest["outputs"] = [name for name in manifest["outputs"]
                               if space.path_for(c, pid, name).is_file()]

        def tail(name):
            path = space.path_for(c, pid, area + name)
            if not path.is_file():
                return ""
            with path.open("rb") as stream:
                stream.seek(max(0, path.stat().st_size - 32000))
                return stream.read().decode("utf-8", "replace")

        inline = {}
        if manifest.get("execution") and manifest["ext"] == ".ipynb":
            saved = area + "outputs/result.ipynb"
            result = space.path_for(c, pid, saved)
            if j["status"] == "cancelled" and result.is_file() and saved not in manifest["outputs"]:
                manifest["outputs"].append(saved)
            if cell_output and result.is_file() and result.stat().st_size <= space.MAX_EDIT:
                try:
                    book = json.loads(result.read_bytes())
                    inline["cell_outputs"] = [cell.get("outputs", []) for cell in book["cells"]]
                    inline["cell_counts"] = [cell.get("execution_count") for cell in book["cells"]]
                    if j["payload"].get("editor_blocks"):
                        metadata = book.get("metadata", {})
                        inline["executed_blocks"] = metadata.get("atlas_executed_cells", [
                            i for i, cell in enumerate(book["cells"]) if cell.get("execution_count") is not None])
                        inline["block_usage"] = metadata.get("atlas_cell_resources", {})
                    if j["payload"].get("interactive_session"):
                        inline["kernel_session"] = j["payload"]["interactive_session"]
                except (ValueError, KeyError, TypeError):
                    pass
        return {
            **manifest,
            **inline,
            "job": job,
            "status": j["status"],
            "resources": (j.get("result") or {}).get("resources"),
            "error": j.get("error"),
            "stdout": tail("stdout.txt"),
            "stderr": tail("stderr.txt"),
        }


@router.get("/{pid}/records")
def records(pid: str):
    with db() as c:
        get(c, pid, "project")
        return [
            dict(r)
            for r in c.execute(
                """
            SELECT DISTINCT o.id,o.kind,o.title FROM edges e JOIN objects o ON o.id=e.source
            WHERE e.target=? AND o.deleted=0 AND o.kind IN
            ('question','result','decision','task','contribution','hypothesis','convention')
            ORDER BY o.updated DESC""",
                (pid,),
            )
        ]


@router.post("/{pid}/records")
def add_question(pid: str, p: dict):
    from .store import create, link

    with db(True) as c:
        get(c, pid, "project")
        title = str(p.get("title", "")).strip()
        require(0 < len(title) <= 500, "请填写研究问题")
        record = create(c, "question", title)
        link(c, record["id"], pid, "belongs_to", pid)
        return record


@router.post("/{pid}/reveal")
def reveal(pid: str, p: dict):
    from .desktop import reveal_file

    with db() as c:
        access.check_folder(space.binding(c, pid), p.get("folder_key"))
        path = space.path_for(c, pid, p["path"])
    require(path.is_file() or path.is_dir(), "文件不存在", 404)
    if p.get("open_folder"):
        from .desktop import open_folder
        open_folder(path)
    else:
        reveal_file(path)
    return {"path": p["path"]}


@router.post("/{pid}/open-native")
def open_native(pid: str, p: dict):
    with db() as c:
        access.check_folder(space.binding(c, pid), p.get("folder_key"))
        path = space.path_for(c, pid, p["path"])
    ext = path.suffix.lower()
    require(sys.platform == "darwin" and path.is_file(), "无法打开对应的原生应用", 424)
    if ext != ".cnb":
        editors = {
            ".nb": ("Mathematica", "Wolfram"), ".wl": ("Mathematica", "Wolfram", "Visual Studio Code"),
            ".wf": ("Mathematica", "Wolfram", "Visual Studio Code"),
            ".wls": ("Mathematica", "Wolfram", "Visual Studio Code"), ".tex": ("TeXShop", "Visual Studio Code"),
            ".r": ("RStudio", "Positron", "Visual Studio Code"), ".rmd": ("RStudio", "Positron", "Visual Studio Code"),
            ".qmd": ("RStudio", "Positron", "Visual Studio Code"), ".pdf": ("Preview",),
        }
        require(ext in editors or ext in envs.FAMILY or ext in {".md",".markdown",".txt",".yaml",".yml",".toml",".json"},
                "无法打开对应的原生应用", 424)
        for application in editors.get(ext, ("Visual Studio Code",)):
            opened = subprocess.run(
                ["/usr/bin/open", "-a", application, str(path)], capture_output=True
            )
            if opened.returncode == 0:
                return {"path": p["path"]}
        raise AtlasError("请安装或打开本机的 Mathematica 或 Wolfram 应用后重试" if ext==".nb" else "无法打开对应的原生应用", 424)
    opened = subprocess.run(["/usr/bin/open", str(path)], capture_output=True)
    require(opened.returncode == 0, "无法打开对应的原生应用", 424)
    return {"path": p["path"]}


@router.get("/{pid}/resources")
def resources(pid: str):
    with db() as c:
        return space.project_resources(c, pid)


@router.get("/{pid}/kernels")
def kernels(pid: str):
    with db() as c:
        folder = access.folder_key(space.binding(c, pid))
        return envs.catalog(c, pid, folder)["choices"]["jupyter"]
