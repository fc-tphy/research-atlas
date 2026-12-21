"""Run tools on shared workspace files, with a kernel-enforced per-module filesystem."""

import json
import os
import shutil
import shlex
import re
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from .documents import tex_command
from .module_chat import active_folder, folder
from .store import AtlasError, PACKAGED, ROOT, data_path, db, dump, require, setting, sha


def _project_python(c, snapshot, binding, root, explicit=None):
    """Prefer an applied file setting, never a highlighted but unapplied menu item."""
    from . import chat_screen, research_access as access, research_environments as runtimes, research_locations as locations
    pid = snapshot["workspace_id"]
    screen = chat_screen.current(c, snapshot) if snapshot.get("run_id") else snapshot.get("screen")
    screen = screen or {}
    if (screen.get("workspace") or {}).get("id", pid) != pid:
        screen = {}
    path = (screen.get("file") or {}).get("path") or ""
    runtime = screen.get("runtime") or {}
    notebook = path.lower().endswith(".ipynb")
    family = "jupyter" if notebook else "python"
    candidates = []
    if runtime.get("family") == family and runtime.get("project", pid) == pid and runtime.get("path", path) == path:
        for k in ("session", "effective"):
            current = runtime.get(k) or {}
            if folder := current.get("environment"):
                candidates.append(Path(folder))
            elif current.get("executable"):
                exe = Path(current["executable"])
                if exe.parent.name == "bin" and exe.name.startswith("python"):
                    candidates.append(exe.parent.parent)
    reg = runtimes.stored(c)
    try:
        override = setting(c, runtimes.file_setting(pid, root, path), {}).get(family) if path else None
        selected = override or reg["defaults"].get(family)
        venv = reg["profiles"].get(selected, {}).get("venv")
        if venv:
            candidates.append(Path(venv))
        elif not candidates and (selected or runtime.get("embedded")):
            data = runtimes.catalog(c, pid, snapshot["research_folder"], path)
            row = runtimes.resolve(data, family, runtime.get("embedded", ""))
            if row and row.get("available") and row.get("venv"):
                candidates.append(Path(row["venv"]))
    except (AtlasError, ValueError, OSError):
        # A stale tab or kernelspec must not disable the project terminal.
        pass
    candidates.append(root / ".venv")
    if explicit:
        candidates.append(explicit)
    for path in dict.fromkeys(candidates):
        if not path.is_absolute() or path.resolve() != path:
            continue
        profile = ""
        if path.is_relative_to(root):
            if not access.readable(access.effective(access.policy(binding), str(path.relative_to(root)))):
                continue
        elif path != explicit:
            grant = locations.eligible(c, pid, binding, path, True, False, "")
            if not grant or grant["scope"] == "once":
                continue
            profile = locations.command_profile(c, pid, binding, path, "read", "")
        if ((path / "pyvenv.cfg").is_file() or (path / "conda-meta").is_dir()) and (
                not (path / "bin").is_symlink() and runtimes.executable(path / "bin/python")):
            return path, profile
    return None, ""


def _interpreter(command, env, root):
    """Only label direct invocations whose executable can be identified."""
    try:
        lexer = shlex.shlex(command, posix=True, punctuation_chars=";&|<>")
        lexer.whitespace_split = True
        tokens = list(lexer)
        while ";" in tokens and tokens[0] in ("which", "type", "command", "pwd"):
            tokens = tokens[tokens.index(";") + 1:]
        if tokens and re.fullmatch(r"(?:.*/)?python(?:3(?:\.\d+)?)?", tokens[0]):
            exe = tokens[0]
            if "/" in exe:
                return str(root / exe)
            found = shutil.which(exe, path=env["PATH"])
            if found and env.get("TMPDIR") and Path(found).parent == Path(env["TMPDIR"]) / "bin":
                return str(Path(found).resolve())
            return found
    except ValueError:
        pass
    return None


def execute(
    module,
    command,
    check=lambda: None,
    *,
    source_paths=(),
    snapshot=None,
    location_profile="",
    authorized_environment=None,
):
    require(sys.platform == "darwin", "此版本的工作区终端需要 macOS")
    require(shutil.which("sandbox-exec"), "本机缺少工作区终端所需的 sandbox-exec", 424)
    require(
        isinstance(command, str) and 0 < len(command.strip()) <= 20000, "命令为空或过长"
    )
    bound = None
    if snapshot and module in ("writing", "learning"):
        with db() as c:
            bound = active_folder(c, snapshot, write=True)
    root = bound or folder(module)
    exclusions = [root / ".git", root / ".atlas"] if bound else []
    if bound and module == "learning":
        exclusions.extend((root / "atlas-project.id", root / "attachments"))
    project = module == "research" and snapshot and snapshot.get("research_folder")
    if module == "research":
        from . import research_access as access, research_space

        with db() as c:
            if project:
                b = access.snapshot_binding(c, snapshot)
                require(
                    access.visible(access.policy(b), "", True),
                    "此位置的 AI 文件权限不允许该操作",
                    403,
                )
                root = research_space.path_for(c, snapshot["workspace_id"])
                exclusions = [root / ".git"]
            else:
                exclusions = access.shared_exclusions(c, root)
    tmp = data_path("runtime/command-temp")
    tmp.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".atlas-cmd-", dir=tmp) as directory:
        scratch = Path(directory)
        env = {
            "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/Library/TeX/texbin",
            "LANG": "en_US.UTF-8",
            "TMPDIR": str(scratch),
            "XDG_CACHE_HOME": str(scratch),
            "PYTHONDONTWRITEBYTECODE": "1",
            "HOME": str(scratch),
            "PIP_CACHE_DIR": str(scratch / "pip-cache"),
            "PIP_DISABLE_PIP_VERSION_CHECK": "1",
        }
        from .managed_files import agent_profile, runtime_cache
        env.update(runtime_cache(scratch))
        # Finder may only expose the macOS developer-tools stub. Use the
        # bundled runtime for every desktop workspace, with per-call aliases
        # in the scratch directory. Project virtual environments still win.
        runtime_dirs = []
        runtime_files = []
        prefix = Path(sys.prefix)
        if (
            not PACKAGED
            and prefix != Path(sys.base_prefix)
            and prefix.resolve() == (ROOT / ".venv").resolve()
        ):
            # The desktop app can also attach to a running atlasctl service.
            # Grant only the runtime files, never the checkout or the library.
            env["PATH"] = str(prefix / "bin") + ":" + env["PATH"]
            runtime_dirs.extend([prefix / "bin", prefix / "lib", Path(sys.base_prefix)])
            runtime_files.append(prefix / "pyvenv.cfg")
        elif PACKAGED or project:
            runtime_dirs.append(Path(sys.base_prefix))
            base_bin = scratch / "bin"
            base_bin.mkdir()
            for name in ("python", "python3"):
                (base_bin / name).symlink_to(Path(sys._base_executable).resolve())
            env["PATH"] = str(base_bin) + ":" + env["PATH"]
        runtime_profile = ""
        if project:
            with db() as c:
                local_env, runtime_profile = _project_python(c, snapshot, b, root, authorized_environment)
            if local_env:
                env.update(
                    VIRTUAL_ENV=str(local_env),
                    PATH=str(local_env / "bin") + ":" + env["PATH"],
                )
        with (scratch / "output").open("w+b") as output:
            env.update(
                {
                    f"ATLAS_SOURCE_{i}": str(path)
                    for i, path in enumerate(source_paths, 1)
                }
            )
            args = tex_command(
                ["/bin/sh", "-c", command],
                root,
                [scratch],
                isolate_processes=True,
                read_files=[*source_paths, *runtime_files],
                excluded_dirs=exclusions,
                readonly_dirs=runtime_dirs,
                internet=True,
            )
            if runtime_profile:
                args[2] += runtime_profile
            if location_profile:
                args[2] += location_profile
            if bound:
                args[2] += "(deny file-write-unlink (literal " + json.dumps(str(root), ensure_ascii=False) + "))"
            if project:
                args[2] += access.command_profile(b)
                args[2] += access.run_archive_profile(root)
            args[2] += "(deny file-read* file-write* (subpath " + json.dumps(str(root / ".git"), ensure_ascii=False) + "))"
            args[2] += agent_profile(root)
            proc = subprocess.Popen(
                args,
                cwd=root,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=output,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
            output_limit_reached = False
            try:
                while proc.poll() is None:
                    check()
                    if bound:
                        with db() as c:
                            require(active_folder(c, snapshot, write=True) == root,
                                    "The active project folder changed", 409)
                    if project:
                        with db() as c:
                            if runtime_profile:
                                from . import research_locations as locations
                                pid = snapshot["workspace_id"]
                                grant = locations.eligible(c, pid, b, local_env, True, False, "")
                                require(grant and grant["scope"] != "once" and
                                        locations.command_profile(c, pid, b, local_env, "read", "") == runtime_profile,
                                        "此授权请求已结束", 403)
                            require(
                                access.policy(access.snapshot_binding(c, snapshot))[
                                    "revision"
                                ]
                                == access.policy(b)["revision"],
                                "此位置的 AI 文件权限不允许该操作",
                                403,
                            )
                    if os.fstat(output.fileno()).st_size > 4 * 1024 * 1024:
                        output_limit_reached = True
                        break
                    time.sleep(0.15)
            finally:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                proc.wait()
            output.seek(0)
            buf = output.read(24000)
            return {
                "exit_code": proc.returncode,
                **({"interpreter": exe} if (exe := _interpreter(command, env, root)) else {}),
                "output": buf.decode("utf-8", "replace"),
                "truncated": os.fstat(output.fileno()).st_size > len(buf),
                "interrupted": output_limit_reached,
            }


def _tex_command(command):
    """Recognize a standalone typeset request. Never silently drop a second command."""
    tools = {"latexmk", "latex", "xelatex", "pdflatex", "lualatex"}
    if not any(name in command for name in tools):
        return None
    try:
        lex = shlex.shlex(command, posix=True, punctuation_chars=";&|<>()")
        lex.whitespace_split = True
        args = list(lex)
    except ValueError:
        return None
    folder = "."
    if len(args) > 3 and args[0] == "cd" and args[2] == "&&":
        folder, args = args[1], args[3:]
    if not args:
        return None
    if Path(args[0]).name not in tools:
        return None
    if any(a in {"--help", "-help", "-v", "--version", "-version"} for a in args[1:]):
        return None
    # Custom shell expansion, output switches and pipelines do not have
    # the semantics of a single Atlas job. Never execute part of them.
    sources = [a for a in args[1:] if not a.startswith("-")]
    require(len(sources) == 1 and "\n" not in command.strip()
            and Path(sources[0]).suffix.lower() in {".tex", ".ltx", ".latex"}
            and all(re.fullmatch(r"--?(?:pdf|pdfxe|pdflua|synctex(?:=\d)?|file-line-error|halt-on-error|"
                                 r"interaction=\w+|nonstopmode|no-shell-escape|recorder|quiet|silent|g|f|norc)", a)
                    for a in args[1:] if a.startswith("-")),
            "Run a single TeX file using the configured project build. Run other commands separately.")
    return Path(folder) / sources[0]


def _queue_typeset(c, snapshot, command, workspace):
    kind, owner = snapshot["workspace_type"], snapshot.get("workspace_id")
    if not owner or kind not in ("writing", "research"):
        return None
    path = _tex_command(command)
    if path is None:
        return None
    from . import jobs, module_tools, research_access, research_runs, research_space
    if kind == "writing":
        root = active_folder(c, snapshot, write=True)
    else:
        research_access.snapshot_binding(c, snapshot)
        root = research_space.path_for(c, owner, write=True)
    source = root / path
    require(source.is_relative_to(root) and source.resolve() == source and source.is_file(),
            "Select a TeX source inside the authorized project", 403)
    entry = source.relative_to(root).as_posix()
    if kind == "writing":
        job = module_tools.build_for_chat(c, owner, snapshot["run_id"], entry)["job_id"]
    else:
        job = research_runs.queue(c, owner, {"path": entry}, ai=True)["id"]
        jobs.register_chat_job(c, job, kind)
    if workspace != kind:
        c.execute("UPDATE chat_jobs SET workspace=? WHERE job=?", (workspace, job))
    return {"job_id": job, "status": "queued", "entry": entry,
            "output": "Queued using project build settings. Check workspace_job before reporting the result."}


def call(snapshot, arguments, key, check, pulse):
    from . import assistant, chat_sources

    require(
        snapshot["mode"] == "agent"
        and "run_workspace_command" in assistant.available(snapshot),
        "工具超出会话权限",
        403,
    )
    signature = sha(dump(arguments).encode())
    with db(True) as c:
        check(c)
        old = c.execute(
            "SELECT input_hash,result FROM receipts WHERE key=?", (key,)
        ).fetchone()
        if old:
            require(old[0] == signature, "同一操作的输入已改变", 409)
            return json.loads(old[1])
        c.execute(
            "INSERT INTO receipts VALUES(?,?,?)",
            (
                key,
                signature,
                dump(
                    {
                        "status": "started",
                        "message": "该命令已开始，重试前请先核对工作文件",
                    }
                ),
            ),
        )
        workspace = snapshot["workspace_type"]
        if arguments.get("project"):
            from . import linked_tools
            snapshot = linked_tools.shell(c, snapshot, arguments["project"])
        result = _queue_typeset(c, snapshot, arguments["command"], workspace)
        if result is not None:
            c.execute("UPDATE receipts SET result=? WHERE key=?", (dump(result), key))
            assistant.event(c, snapshot["run_id"], "tool", {
                "name": "run_workspace_command", "command": arguments["command"], "receipt": result,
            })
            return result
        paths = list(chat_sources.shell_paths(c, snapshot.get("library_sources", [])))
        if snapshot.get("exploration") or snapshot["workspace_type"] == "writing" and snapshot.get("workspace_id"):
            from .module_chat import file_path

            paths.extend(file_path(snapshot["workspace_type"], name, c=c, snapshot=snapshot)
                         for name in snapshot.get("workspace_files", []))
    result = execute(
        snapshot["workspace_type"],
        arguments["command"],
        pulse,
        source_paths=paths,
        snapshot=snapshot,
    )
    with db(True) as c:
        check(c)
        c.execute("UPDATE receipts SET result=? WHERE key=?", (dump(result), key))
        assistant.event(
            c,
            snapshot["run_id"],
            "tool",
            {
                "name": "run_workspace_command",
                "command": arguments["command"],
                "receipt": result,
            },
        )
    return result
