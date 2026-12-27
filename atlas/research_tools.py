"""Scoped research chat operations use the same files and runs as the workbench."""

from . import agent_authority, research_access as access, research_runs, research_space as space
from .store import require

READ = {
    "use_local_path": (
        "To request access to a local path or use a grant, perform an action (list, read, write, mkdir, download, command). "
        "Supply an absolute path and short reason. data accepts offset or section for reading, text for writing, "
        "or a public HTTPS url for downloading. For an installation or command that needs this extra path, "
        "set data.command and data.access to read, write_only or write (read and write). "
        "Atlas asks the user and waits if the needed right is missing.",
        {"action": "string", "path": "string", "reason": "string", "data": "object"},
    ),
    "list_project_files": (
        "List a directory in the active research project. Use an empty path for its root.",
        {"path": "string"},
    ),
    "read_project_file": (
        "Read the active project's file in chunks, including immutable run inputs. Offset is a character index.",
        {"path": "string", "offset": "integer"},
    ),
    "get_project_workspace": (
        "List the active project's linked papers, recent calculations and files.",
        {},
    ),
    "get_project_run": (
        "Read a project run's status, output files and recent terminal log.",
        {"job": "string"},
    ),
}
WRITE = {
    **agent_authority.TOOLS,
    "request_file_download": (
        "Download a public HTTPS file (including a portable engine or installer) to a location the user chooses. "
        "Atlas asks for a save location unless an existing grant matches this download. Wait for the receipt.",
        {"url": "string", "filename": "string"},
    ),
    "create_project_folder": (
        "Create a directory in the active research project, including missing parent directories.",
        {"path": "string"},
    ),
    "save_project_file": (
        "Save a UTF-8 file in the active project, using its current revision hash. An empty revision creates a new file; a trailing slash with empty text and revision creates a directory.",
        {"path": "string", "text": "string", "revision": "string"},
    ),
    "run_project_file": (
        "Run a saved scientific script, notebook or named Markdown cell in the active project. Use an empty cell for a standalone file.",
        {"path": "string", "cell": "string"},
    ),
    "include_project_reference": (
        "Include an existing library work in this research project and all its linked folders.",
        {"work": "string"},
    ),
}


def call(c, snapshot, name, payload):
    from . import research_api

    pid = snapshot.get("workspace_id")
    require(pid and snapshot["workspace_type"] == "research", "请先打开一个课题", 409)
    b = access.snapshot_binding(c, snapshot)
    if name == "list_project_files":
        access.check(b, payload["path"], directory=True)
        return {
            "items": space.children(c, pid, payload["path"], grants=access.policy(b))
        }
    if name == "get_project_workspace":
        from . import research_locations

        result = space.state(c, pid, ai=True)
        location_binding = research_locations.snapshot_binding(c, snapshot) if snapshot.get("module_chat") else b
        return {
            **({"work_state": "current-screen:work"} if snapshot.get("screen_client") else {}),
            "authorized_locations": [{k: g[k] for k in ("path", "mode", "scope")} for g in
                                     research_locations.visible(c, pid, location_binding) if not g["used"]],
            "default_file_access": access.policy(b)["default"],
            "can_run_commands": access.visible(access.policy(b), "", True),
            **{
                k: result[k]
                for k in ("node", "view", "directories", "references", "files", "runs", "readonly")
            },
        }
    if name == "read_project_file":
        access.check(b, payload["path"])
        file = space.file(c, pid, payload["path"])
        if "text" not in file:
            return {
                **file,
                "next_action": "For a PDF or ebook use read_workspace_file with a page or chapter number.",
            }
        body = file.pop("text", "")
        offset = max(0, int(payload.get("offset", 0)))
        return {
            **file,
            "text": body[offset : offset + 14000],
            "next_offset": offset + 14000 if offset + 14000 < len(body) else None,
        }
    if name == "get_project_run":
        from . import jobs

        job = jobs.job(c, payload["job"])
        require(
            job["scope"] == pid and job["kind"] == "research_run",
            "运行不属于此课题",
            404,
        )
        access.check(b, job["payload"]["name"])
        for file in ("run.json", "stdout.txt", "stderr.txt"):
            access.check(b, "runs/" + job["payload"]["run"] + "/" + file)
        return research_api.computation(pid, payload["job"])
    if name == "create_project_folder":
        access.check(b, payload["path"], write=True)
        return space.save_file(c, pid, {"path": payload["path"], "directory": True})
    if name == "save_project_file":
        access.check(b, payload["path"], write=True)
        if (
            payload["path"].endswith("/")
            and not payload.get("text")
            and not payload.get("revision")
        ):
            return space.save_file(c, pid, {"path": payload["path"], "directory": True})
        from .managed_files import check_agent_file
        check_agent_file(space.path_for(c, pid, payload["path"], write=True))
        result = space.save_file(
            c, pid, {**payload, "revision": payload["revision"] or None}
        )
        return {k: result[k] for k in ("path", "revision", "size") if k in result}
    if name == "run_project_file":
        require(
            access.can_run(b, payload["path"]), "此位置的 AI 文件权限不允许该操作", 403
        )
        return research_runs.queue(c, pid, payload, ai=True)
    if name == "include_project_reference":
        return space.add(c, pid, payload["work"])


def _pdf_attachment(name, args):
    from pathlib import Path

    if name == "literature_workflow" and args.get("action") in ("download", "attach"):
        params = args.get("data")
    elif name == "import_workspace_file" and (args.get("work") or args.get("work_id")):
        params = args
    else:
        return None
    if isinstance(params, dict) and isinstance(params.get("path"), str) and Path(params["path"]).expanduser().is_absolute():
        return params
    return None


def interactive(snapshot, name, args):
    if not snapshot.get("module_chat") or snapshot.get("analysis_only"):
        return False
    if name in ("use_local_path", "request_file_download") or name in agent_authority.TOOLS:
        return True
    if _pdf_attachment(name, args):
        return True
    from pathlib import Path
    return name in ("list_project_files", "read_project_file", "save_project_file", "create_project_folder",
                    "list_workspace_files", "read_workspace_file") and Path(args.get("path", "")).expanduser().is_absolute()


def interact(snapshot, name, args, key, check):
    from . import assistant, research_downloads, research_locations
    require(name in assistant.available(snapshot), "工具超出会话权限", 403)
    if params := _pdf_attachment(name, args):
        from . import module_tools
        return module_tools.attach_authorized_pdf(snapshot, params, key, check)
    if name in agent_authority.TOOLS:
        return agent_authority.call(snapshot, name, args, key, check)
    if name == "request_file_download":
        return research_downloads.execute(snapshot, args, key, check)
    if name == "use_local_path":
        payload = {**(args.get("data") or {}), **args}
    else:
        from pathlib import Path
        from .store import db
        root = None
        if snapshot.get("research_folder"):
            with db() as c:
                check(c)
                root = Path(access.snapshot_binding(c, snapshot)["root"])
        target = Path(args["path"]).expanduser().resolve()
        if root and target.is_relative_to(root):
            # An absolute path copied from the explorer uses the same policy as its relative form.
            local = {**args, "path": target.relative_to(root).as_posix()}
            with db(name in WRITE) as c:
                check(c)
                return assistant.call_tool(c, snapshot, name, local)
        action = {"list_project_files": "list", "list_workspace_files": "list", "read_workspace_file": "read",
                  "read_project_file": "read", "save_project_file": "write", "create_project_folder": "mkdir"}[name]
        payload = {**args, "action": action}
    return research_locations.use(snapshot, payload, key, check)
