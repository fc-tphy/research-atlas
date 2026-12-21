"""Queue real scientific computations and preserve the inputs and outputs of each run."""

import contextlib
import tempfile
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

from . import (
    documents,
    jobs,
    project_outputs,
    research_access as access,
    research_space as space,
    research_environments as environments,
    research_fragments as fragments,
    research_kernels as kernels_service,
)
from .store import atomic, db, dump, file_sha, require, sha, uid
from .research_venvs import lease
from .research_resources import RunResources


def engines(root):
    choices = environments.discovered(root)
    result = {}
    for ext, family in environments.FAMILY.items():
        row = next((r for r in choices[family] if r["available"]), None)
        result[ext] = {
            "name": environments.LANGUAGES[family][0],
            "executable": (sys.executable if family == "jupyter" else row["target"])
            if row
            else None,
        }
    return result


def queue(c, pid, p, *, ai=False):
    base = space.path_for(c, pid, write=True)
    name = str(p.get("path", ""))
    b = space.binding(c, pid)
    if ai:
        require(access.can_run(b, name), "此位置的 AI 文件权限不允许该操作", 403)
    f = space.path_for(c, pid, name)
    require(f.is_file(), "文件不存在", 404)
    ext = f.suffix.lower()
    cell = p.get("cell")
    target, session = p.get("target"), p.get("kernel_session")
    require(not (ai and (target is not None or session)), "已有内核使用其自身权限，请从文件工具栏运行", 403)
    execution = None
    if target is not None:
        require(not cell and not access.is_run_snapshot(access.relative(name)) and f.stat().st_size <= space.MAX_EDIT, "运行输入无效")
        raw, ext, _, execution = fragments.fragment(f.read_bytes(), ext, target, p.get("revision"))
    elif cell:
        require(ext in (".md", ".markdown", ".qmd", ".rmd") and isinstance(cell, str), "计算单元无效")
        raw, ext = fragments.named_markdown_cell(f.read_text(), cell)
    else:
        raw = f.read_bytes()
    family = environments.FAMILY.get(ext)
    require(family, "此文件格式不能直接运行")
    embedded = ""
    render = p.get("render")
    if family in ("quarto", "rmarkdown") or render is not None:
        require(not ai and family in ("quarto", "rmarkdown") and render in ("html", "pdf")
                and not (target or session or cell), "请选择 HTML 或 PDF 输出")
        require(p.get("revision") == sha(raw), "源文件已更改，请重新生成", 409)
    if ext == ".ipynb":
        try:
            notebook = json.loads(raw)
            require(isinstance(notebook.get("cells"), list), "Notebook 格式无效")
            embedded = (notebook.get("metadata", {}).get("kernelspec") or {}).get(
                "name", ""
            )
        except (ValueError, AttributeError, TypeError):
            require(False, "Notebook 格式无效")
    options = environments.catalog(c, pid, access.folder_key(b), name)
    selected = environments.resolve(options, family, embedded)
    require(
        selected and selected["available"],
        "所选运行环境不可用，请在文件上方选择环境",
        424,
    )
    require(
        not (ai and selected["kind"] == "live"),
        "已有内核使用其自身权限，请从文件工具栏运行",
        403,
    )
    if selected["kind"] == "kernel":
        selected = {**selected, "spec_sha": file_sha(Path(selected["target"]))}
    if directory := selected.get("venv") or selected.get("julia_project"):
        with lease(directory, shared=True):
            pass  # Once queued, the job reserves this runtime until completion.
    client = selected
    if session:
        require(execution and (family in ("python", "jupyter", "wolfram") or selected["kind"] == "kernel"), "内核操作无效")
        client = kernels_service.attach(pid, access.folder_key(b), name, session, selected)
        require(not c.execute(
            "SELECT 1 FROM jobs WHERE kind='research_run' AND (status IN ('queued','running') "
            "OR (stage='stopping' AND expires>unixepoch())) "
            "AND json_extract(payload,'$.interactive_session')=?", (session,),
        ).fetchone(), "此文件正在运行", 409)
    if ext != ".ipynb" and (session or selected["kind"] == "kernel"):
        raw, ext = fragments.code_notebook(raw), ".ipynb"
    elif isinstance(raw, list):
        raw = b"\n\n".join(raw)
    if (
        family == "julia"
        and options["julia_project"]
        and not selected.get("julia_project")
    ):
        selected = {**selected, "julia_project": options["julia_project"]}
    engine = {
        "name": environments.LANGUAGES[family][0],
        "executable": sys.executable if ext == ".ipynb" else selected.get("wolfram_kernel", selected["target"]),
        "runtime": selected,
    }
    run = uid("run")
    run_dir = base / "runs" / run
    require(not (base / "runs").is_symlink(), "运行目录无效")
    # Rollback only the known input files if enqueue fails. An unexpected
    # file left by another process makes rmdir fail safely.
    from . import journal
    location = {"project": pid, "folder_key": access.folder_key(b), "pending_run": run}
    for path in (run_dir.parent, run_dir, run_dir / "outputs"):
        if path == run_dir.parent and path.is_dir():
            continue
        require(not os.path.lexists(path), "Invalid run directory", 409)
        journal.record(c, {**location, "file": path.relative_to(base).as_posix(), "directory": True})
        path.mkdir()

    def record_input(path, payload):
        require(not os.path.lexists(path), "Run folder changed", 409)
        journal.record(c, {**location, "file": path.relative_to(base).as_posix(), "after": sha(payload)})
        atomic(path, payload, create_parents=False)

    snap = run_dir / ("source" + ext)
    record_input(snap, raw)
    conventions = base / "conventions" / ("init" + ext)
    if (
        not conventions.parent.is_symlink()
        and conventions.is_file()
        and not conventions.is_symlink()
        and (
            not ai
            or access.readable(access.effective(
                access.policy(b), conventions.relative_to(base).as_posix()
            ))
        )
    ):
        record_input(run_dir / ("init" + ext), conventions.read_bytes())
    manifest = {
        "project": pid,
        "run": run,
        "name": name,
        "cell": cell,
        "ext": ext,
        "engine": engine,
        "sha": sha(raw),
        "source": snap.relative_to(base).as_posix(),
        "cwd": str(f.parent),
        "outputs": [],
    }
    if render:
        manifest["render"] = render
    if execution:
        manifest["execution"] = execution
    record_input(run_dir / "run.json", dump(manifest).encode())
    ident = jobs.enqueue(
        c,
        "research_run",
        {
            "project": pid,
            "run": run,
            "name": name,
            "input_sha": manifest["sha"],
            "engine": engine["executable"],
            "runtime": client if session else selected,
            "interactive_session": session,
            "editor_execution": execution is not None,
            "render": render,
            "editor_cell": execution.get("index") if execution else None,
            "editor_blocks": bool(execution and execution.get("blocks")),
            "folder": sha(str(base).encode()),
            "ai": ai,
            "grant_revision": access.policy(b)["revision"] if ai else None,
        },
        scope=pid,
    )
    return {"id": ident, "run": run}


def changed_files(base, grants=None):
    found = {}
    for root, dirs, names in os.walk(base):
        dirs[:] = [
            d
            for d in dirs
            if d not in space.SKIP
            and not d.startswith(".")
            and not access.is_run_snapshot((Path(root) / d).relative_to(base).as_posix())
            and not (Path(root) / d).is_symlink()
            and (
                grants is None
                or access.visible(
                    grants, (Path(root) / d).relative_to(base).as_posix(), True
                )
            )
            and not (Path(root) / d / "pyvenv.cfg").is_file()
        ]
        for name in names:
            f = Path(root) / name
            if name.startswith(".") or f.is_symlink() or not f.is_file():
                continue
            if (
                grants is not None
                and access.effective(grants, f.relative_to(base).as_posix()) != "write"
            ):
                continue
            stat = f.stat()
            found[f.relative_to(base)] = (stat.st_size, stat.st_mtime_ns)
    return found


def maxima_batch_failed(diagnostics):
    # Some Maxima builds return zero even after aborting a batch on an
    # evaluation error. Do not treat ordinary Lisp startup messages as errors.
    marker = re.compile(rb"(?im)^[ \t]*(?:-- an error\. To debug this try: debugmode\(true\);|Maxima encountered a Lisp error:)")
    tail = b""
    while chunk := diagnostics.read(65536):
        data = tail + chunk
        if marker.search(data):
            return True
        tail = data[-100:]
    return False


def execute(p, check, report=None):
    # The progress API reads tmp/ while a job runs. Only remove the exact
    # directory we created, never a replacement from Finder or a retry.
    with contextlib.ExitStack() as stack:
        return _execute(p, check, report, stack)


def _clear_scratch(path, original):
    try:
        if os.path.samestat(path.lstat(), original):
            shutil.rmtree(path)
    except OSError:
        # A folder can be moved or unmounted during cancellation.
        pass


def _execute(p, check, report, stack):
    def verify_access(c):
        b = space.binding(c, p["project"])
        require(
            p.get("folder") in (None, sha(b["root"].encode())),
            "课题文件夹已切换，请重新打开",
            409,
        )
        if p.get("ai"):
            require(
                access.can_run(b, p["name"])
                and access.policy(b)["revision"] == p["grant_revision"],
                "课题文件权限已更改，请重新运行",
                403,
            )
        return b

    with db() as c:
        b = verify_access(c)
        grants = access.policy(b) if p.get("ai") else None
        base = space.path_for(c, p["project"], write=True)
        area = space.path_for(c, p["project"], "runs/" + p["run"])
        manifest_path = space.path_for(c, p["project"], "runs/" + p["run"] + "/run.json")
        with manifest_path.open() as stream:
            manifest_identity = os.fstat(stream.fileno())
            manifest = json.load(stream)
        ext = manifest["ext"]
        require(
            ext in environments.FAMILY
            and manifest["project"] == p["project"]
            and manifest["run"] == p["run"],
            "运行输入已改变",
            409,
        )
        source = space.path_for(c, p["project"], "runs/" + p["run"] + "/source" + ext)
        cwd = space.path_for(c, p["project"], p["name"]).parent

    def check_record():
        # An owner can remove the record from Finder or their project terminal.
        try:
            current = manifest_path.lstat()
        except FileNotFoundError:
            current = None
        require(current is not None and os.path.samestat(current, manifest_identity), "该运行记录已删除", 404)

    engine = p.get("engine") or manifest["engine"]["executable"]
    require(
        source.is_file()
        and file_sha(source) == p.get("input_sha", manifest["sha"]),
        "运行输入已改变",
        409,
    )
    output = area / "outputs"
    scratch = area / "tmp"
    if scratch.exists():
        # A prior crashed attempt may have left files. Do not reuse them.
        require(scratch.is_dir() and scratch.resolve() == scratch, "Invalid run folder", 409)
        scratch = Path(stack.enter_context(tempfile.TemporaryDirectory(dir=area, prefix="tmp-")))
    else:
        scratch.mkdir(mode=0o700)
        stack.callback(_clear_scratch, scratch, scratch.lstat())
    init = area / ("init" + ext)
    program = source
    # Whole files run from their actual path so __file__, include() and
    # sibling output paths agree with the editor. A queued older revision,
    # fragment or initialization wrapper still needs the recorded input.
    entry = cwd / Path(p["name"]).name
    if (not init.exists() and ext != ".ipynb" and not manifest.get("cell")
            and entry.suffix.lower() == ext and entry.is_file() and entry.resolve() == entry
            and project_outputs.digest(entry) == p.get("input_sha", manifest["sha"])):
        program = entry
    if init.exists() and ext != ".ipynb":
        program = scratch / ("program" + ext)
        atomic(program, init.read_bytes() + b"\n" + source.read_bytes(), create_parents=False)
    args = [engine, str(program)]
    if ext in (".wl", ".wls", ".wf"):
        if manifest.get("execution"):
            # Match an Input cell: evaluate once and show its final non-Null value.
            entry = scratch / "evaluate.wl"
            atomic(entry, ("With[{value=Get[" + json.dumps(str(program), ensure_ascii=False)
                           + "]}, If[value =!= Null, Print[value]]]\n").encode(), create_parents=False)
            program = entry
        args = [
            engine,
            "-file"
            if Path(engine).name.casefold().startswith("wolframscript")
            else "-script",
            str(program),
        ]
    if ext == ".mac":
        # Some ECL builds misdecode a non-ASCII command-line batch path.
        # The immutable snapshot is identical and has an ASCII basename.
        if program == entry and not entry.name.isascii():
            program = source
        args = [engine, "--very-quiet", "-b", "./" + os.path.relpath(program, cwd)]
    runtime = p.get("runtime")
    family = environments.FAMILY[ext]
    compiled = family in ("c", "cpp", "fortran")
    compiler_helper = Path(__file__).with_name("research_compile.py")
    node_helper = Path(__file__).with_name("research_node.cjs")
    node = family == "javascript" and Path(engine).resolve().name.lower() in {"node", "nodejs", "node.exe", "nodejs.exe"}
    rendering = family in ("quarto", "rmarkdown")
    if rendering:
        fmt = p.get("render")
        require(not p.get("ai") and fmt in ("pdf", "html") and program == entry and not entry.is_symlink(),
                "源文件已更改，请重新生成", 409)
        stem = entry.stem
        require(stem and not stem.startswith(("-", ".")), "Unsupported document filename", 422)
        result_name = stem + "." + fmt
        rendered = scratch / "rendered"
        rendered.mkdir(exist_ok=False)
        if family == "quarto":
            args = [engine, "render", entry.name, "--to", fmt, "--output-dir", str(rendered),
                    "--output", result_name, *(["--embed-resources"] if fmt == "html" else [])]
        else:
            args = [engine, "--vanilla", "-e",
                    # R rejects an absolute temp path containing spaces. Keep knitr
                    # and tinytex in the source directory when TMPDIR is relative.
                    "a <- commandArgs(TRUE); options(tinytex.install_packages=FALSE); "
                    "dest <- file.path(a[4],a[3]); suffix <- tools::file_ext(a[3]); "
                    "temp <- tempfile('atlas-',tmpdir='.',fileext=paste0('.',suffix)); "
                    "result <- rmarkdown::render(a[1],output_format=a[2],"
                    "output_file=basename(temp),quiet=FALSE); "
                    "stopifnot(file.rename(result,dest))",
                    entry.name, fmt + "_document", result_name, str(rendered)]
    elif compiled:
        args = [
            sys.executable,
            "-IB",
            str(compiler_helper),
            family,
            engine,
            str(program),
            str(scratch),
            str(cwd),
        ]
    elif node:
        if entry.suffix.lower() not in environments.LANGUAGES["javascript"][1]:
            entry = entry.with_suffix(entry.suffix + ext)
        args = [engine, str(node_helper), str(program), str(entry)]
    elif family == "latex":
        stem = Path(p["name"]).stem
        require(stem and not stem.startswith(("-", ".")), "Unsupported TeX filename", 422)
        full_document = not (manifest.get("execution") or manifest.get("cell"))
        if not init.exists() and full_document:
            original = cwd / Path(p["name"]).name
            require(original.is_file() and not original.is_symlink()
                    and project_outputs.digest(original) == manifest["sha"],
                    "Source changed. Typeset the current version again.", 409)
            program = Path("./" + original.name)
        # TeX opens chapter.aux relative to the output directory. Prepare
        # only the folders named by this document, without scanning the project.
        for include in re.findall(r"\\include\s*\{([^{}]+)\}", source.read_text(errors="replace")):
            parent = Path(include).parent
            if parent.parts and not parent.is_absolute() and all(not x.startswith(".") for x in parent.parts):
                project_outputs.checked(scratch, parent).mkdir(parents=True, exist_ok=True)
        flags = ["-norc", "-pdf"] if Path(engine).name == "latexmk" else []
        args = [
            engine,
            *flags,
            "-interaction=nonstopmode",
            "-halt-on-error",
            "-no-shell-escape",
            "-synctex=1",
            "-jobname=" + stem,
            "-output-directory=" + str(scratch),
            str(program) if program.is_absolute() else "./" + str(program),
        ]
    elif family == "julia":
        project = (runtime or {}).get("julia_project")
        args = [engine, *(["--project=" + project] if project else [])]
        if manifest.get("execution") or manifest.get("cell"):
            # Julia normally discards the final value in script mode. Show it
            # for a cell exactly once, honoring REPL semicolon suppression.
            args.extend(["-e", (
                "import REPL; let file = popfirst!(ARGS); "
                "silent = REPL.ends_with_semicolon(read(file, String)); "
                "value = Base.include(Main, file); "
                "if !silent && value !== nothing; "
                'show(stdout, MIME"text/plain"(), value); println(); end; end'
            )])
        args.append(str(program))
    if ext == ".ipynb" and runtime:
        if runtime["kind"] == "kernel":
            require(
                file_sha(Path(runtime["target"])) == runtime["spec_sha"],
                "运行环境已更改",
                409,
            )
        args = [
            engine,
            "-IB",
            str(environments.HELPER),
            "run",
            dump({**runtime, "editor_progress": bool(manifest.get("execution", {}).get("cells")
                                                     or manifest.get("execution", {}).get("blocks"))}),
            str(source),
            str(output / "result.ipynb"),
        ]
    elif ext == ".ipynb":
        # Jobs queued by older releases carry the original nbconvert executable.
        notebook = json.loads(source.read_text())
        kernel = notebook.get("metadata", {}).get("kernelspec", {}).get("name")
        require(kernel, "Notebook 未绑定内核")
        # nbconvert executes relative paths from the input notebook's directory.
        args = [
            engine,
            "--to",
            "notebook",
            "--execute",
            "--ExecutePreprocessor.timeout=-1",
            "--ExecutePreprocessor.kernel_name=" + kernel,
            "--output-dir=" + str(output),
            "--output=result.ipynb",
            "--stdin",
        ]
    from .managed_files import runtime_cache
    env = {
        **os.environ,
        **runtime_cache(scratch),
        **environments.runtime_env(scratch, family=(runtime or {}).get("language") or family, cwd=cwd),
        "MPLCONFIGDIR": str(scratch),
        "XDG_CACHE_HOME": str(scratch),
        "JUPYTER_RUNTIME_DIR": str(scratch),
        "PYTHONDONTWRITEBYTECODE": "1",
        "ATLAS_OUTPUT_DIR": str(output),
        "PYTHONPATH": str(cwd),
        "CLANG_MODULE_CACHE_PATH": str(scratch / "clang-cache"),
        "PATH": str(Path(engine).parent)
        + os.pathsep
        + os.environ.get("PATH", os.defpath),
        "TEXMFVAR": str(scratch / "tex-var"),
        "TEXMFCONFIG": str(scratch / "tex-config"),
    }
    if rendering:
        env.update(PATH=os.pathsep.join([env["PATH"], *environments.EXTRA]),
                   QUARTO_CACHE_DIR=str(scratch / "quarto-cache"), DENO_DIR=str(scratch / "deno"),
                   XDG_DATA_HOME=str(scratch / "data"), XDG_CONFIG_HOME=str(scratch / "config"))
        if family == "quarto":
            env["HOME"] = str(scratch)
        if family == "rmarkdown" and not shutil.which("pandoc", path=env["PATH"]):
            quarto = shutil.which("quarto", path=env["PATH"])
            if quarto:
                env["RSTUDIO_PANDOC"] = str(Path(quarto).resolve().parent / "tools" / os.uname().machine)
    if family == "latex":
        for variable in ("TEXINPUTS", "BIBINPUTS", "BSTINPUTS"):
            env[variable] = os.pathsep.join((str(scratch), str(cwd), ""))
        if Path(engine).name == "latexmk" and (cwd / (stem + ".bbl")).is_file():
            (scratch / (stem + ".bbl")).touch()
    if ext == ".ipynb" and runtime and p.get("ai"):
        env["ATLAS_KERNEL_IPC"] = "1"
    for key in list(env):
        if any(
            k in key.upper()
            for k in ("TOKEN", "API_KEY", "MODEL_KEY", "PASSWORD", "SECRET")
        ):
            env.pop(key)
    if sys.platform == "darwin" and shutil.which("sandbox-exec"):
        archive_rules = access.run_archive_profile(base)
        output_rules = (
            "(allow file-write* (subpath "
            + json.dumps(str(output), ensure_ascii=False)
            + ") (subpath "
            + json.dumps(str(scratch), ensure_ascii=False)
            + ') (literal "/dev/null"))'
        )
        profile = (
            "(version 1)(allow default)(deny file-write*)(allow file-write* (subpath "
            + json.dumps(str(base), ensure_ascii=False)
            + "))"
            + archive_rules + output_rules
        )
        if p.get("ai"):
            # Apply the same personal-file read boundary as a project terminal.
            reads = [Path(engine).resolve()]
            if compiled:
                reads.extend([compiler_helper, Path(sys.executable).resolve()])
            if node:
                reads.append(node_helper)
            runtime_dirs = [Path(sys.prefix), Path(sys.base_prefix)]
            if runtime and runtime.get("venv"):
                venv = Path(runtime["venv"])
                reads.append(venv / "pyvenv.cfg")
                runtime_dirs.extend(
                    venv / part for part in ("bin", "lib", "share/jupyter")
                )
            if ext == ".ipynb" and runtime:
                reads.extend([environments.HELPER, Path(runtime["target"]).resolve()])
                if runtime.get("binary"):
                    reads.append(Path(runtime["binary"]).resolve())
            args = documents.tex_command(
                args,
                base,
                isolate_processes=True,
                read_files=reads,
                readonly_dirs=runtime_dirs,
                internet=True,
            )
            if ext == ".ipynb" and runtime:
                where = json.dumps(str(scratch), ensure_ascii=False)
                args[2] += (
                    f"(allow network* (local unix-socket (subpath {where})) (remote unix-socket (subpath {where})))"
                )
            args[2] += access.command_profile(b)
            from .managed_files import agent_profile
            args[2] += archive_rules + output_rules + agent_profile(base)
        else:
            args = ["/usr/bin/sandbox-exec", "-p", profile, *args]
    elif p.get("ai"):
        require(False, "本机缺少受控计算环境", 424)
    # A whole-file run archives project changes. Concurrent cell runs have their
    # own snapshots and explicit output paths, so must not attribute ambient changes.
    output_notice = None
    before = None if p.get("editor_execution") or family == "latex" or rendering else changed_files(base, grants)
    with (
        (area / "stdout.txt").open("wb") as out,
        (area / "stderr.txt").open("w+b") as err,
        source.open("rb") as stdin,
    ):
        started = time.monotonic()
        proc = subprocess.Popen(
            args,
            cwd=cwd,
            env=env,
            stdin=stdin if ext == ".ipynb" else subprocess.DEVNULL,
            stdout=out,
            stderr=err,
            start_new_session=True,
        )
        monitor = RunResources(
            proc, started,
            external_kernel=bool(runtime and runtime["kind"] == "live" and not runtime.get("kernel_process")),
            kernel_process=(runtime or {}).get("kernel_process"),
        )
        try:
            next_sample = 0.0
            while not monitor.done.is_set():
                now = time.monotonic()
                if report and now >= next_sample:
                    report(monitor.snapshot())
                    next_sample = now + 1
                check()
                check_record()
                if p.get("ai"):
                    with db() as c:
                        verify_access(c)
                monitor.done.wait(0.2)
        finally:
            monitor.stop(notebook=bool(ext == ".ipynb" and runtime))
            resources = monitor.snapshot()
            if report:
                report(resources)
            if manifest.get("execution", {}).get("cells") and not p.get("ai"):
                with db(True) as c:
                    # A queued request hasn't run yet and may concern a different
                    # cell. Only a newer execution that actually started can
                    # supersede this one. apply_outputs verifies each cell's ID
                    # and source against the live notebook before merging.
                    latest = c.execute(
                        "SELECT json_extract(payload,'$.run') FROM jobs WHERE kind='research_run' AND scope=? AND attempt>0 "
                        "AND json_extract(payload,'$.name')=? AND json_extract(payload,'$.folder')=? "
                        "ORDER BY rowid DESC LIMIT 1", (p["project"], p["name"], p["folder"]),
                    ).fetchone()
                    if latest and latest[0] == p["run"] and sha(space.binding(c, p["project"])["root"].encode()) == p["folder"]:
                        output_notice = fragments.apply_outputs(c, p["project"], p["name"], output / "result.ipynb", manifest["execution"])
                # The saved notebook and immutable run result now own the outputs.
                (scratch / "editor-progress.json").unlink(missing_ok=True)
                for entry in manifest["execution"]["cells"]:
                    (scratch / f"editor-cell-{entry['snapshot']}.json").unlink(missing_ok=True)
        succeeded = proc.returncode == 0
        if succeeded and family == "maxima":
            err.seek(0)
            succeeded = not maxima_batch_failed(err)
    check_record()
    published = []
    if family == "latex" or (rendering and succeeded):
        ok = proc.returncode == 0
        if rendering:
            full_document = True
            product = rendered / result_name
            require(product.is_file() and product.resolve() == product and product.stat().st_size,
                    "未生成文档，请查看运行日志", 424)
            files = [(result_name, product)]
        else:
            files = list(project_outputs.products(scratch, stem, ok))
        if ok and (not rendering or fmt == "pdf"):
            pdf = dict(files).get(stem + ".pdf")
            require(pdf, "未生成 PDF", 424)
            with pdf.open("rb") as stream:
                require(stream.read(5) == b"%PDF-", "Invalid TeX PDF", 424)
        check()
        with db(True) as c:
            binding = verify_access(c)
            check_record()
            latest = c.execute(
                "SELECT json_extract(payload,'$.run') FROM jobs WHERE kind='research_run' AND scope=? "
                "AND json_extract(payload,'$.name')=? AND json_extract(payload,'$.folder')=? "
                "ORDER BY rowid DESC LIMIT 1", (p["project"], p["name"], p["folder"]),
            ).fetchone()
            require(latest and latest[0] == p["run"], "A newer typesetting request superseded this run.", 409)
            if full_document:
                original = space.path_for(c, p["project"], p["name"])
                require(original.is_file() and project_outputs.digest(original) == manifest["sha"],
                        "Source changed. Typeset the current version again.", 409)
            if not rendering:
                files = list(project_outputs.output_layout(base, cwd, files, stem, {p["name"]}))
            published = project_outputs.publish(
                c, p["project"], base, cwd, files,
                research={"ai": p.get("ai"), "folder_key": access.folder_key(binding)},
            )
            if ok and not rendering:
                project_outputs.clean_obsolete(c, p["project"], base, cwd, stem, published,
                                              research={"ai": p.get("ai"), "folder_key": access.folder_key(binding)})
                manifest["tex_pdf"] = str(Path(p["name"]).with_suffix(".pdf"))
        for _, src in files:
            src.unlink(missing_ok=True)
    for rel, stamp in (changed_files(base, grants).items() if before is not None else ()):
        if before.get(rel) != stamp and rel.as_posix() != p["name"]:
            check_record()
            # The result already belongs to this project. Reference its actual
            # path so opening it from the run never edits a detached copy.
            published.append(rel.as_posix())
    manifest.update(
        exit_code=proc.returncode,
        outputs=published + [
            f.relative_to(base).as_posix()
            for f in output.rglob("*")
            if f.is_file() and not f.is_symlink()
        ],
    )
    check_record()
    atomic(manifest_path, dump(manifest).encode(), create_parents=False)
    return {
        "status": "succeeded" if succeeded else "failed",
        **({"output_notice": output_notice} if output_notice else {}),
        "exit_code": proc.returncode,
        "run": p["run"],
        "resources": resources,
    }


def kernels(root):
    return environments.kernels(root)
