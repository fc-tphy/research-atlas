"""Local LaTeX builds and bidirectional SyncTeX for frozen manuscript revisions."""

import gzip
import os
import platform
import re
import signal
import subprocess
import tempfile
import time
from pathlib import Path

from . import documents as docs
from . import jobs, project_outputs, writing
from .store import (
    AtlasError,
    atomic,
    data_path,
    db,
    dump,
    now,
    require,
    set_setting,
    setting,
    uid,
    within,
)

TOOLS = (
    "latexmk",
    *writing.ENGINES,
    "bibtex",
    "biber",
    "makeindex",
    "makeglossaries",
    "synctex",
    "kpsewhich",
    "Rscript",
    "dvips",
    "ps2pdf",
)


def executable(tool, directory=""):
    path = str(Path(directory) / tool) if directory else docs.tool_path(tool)
    if path and os.access(path, os.X_OK):
        return path
    return None


def native_biber(path):
    """MacTeX bundles both CPU architectures. Keep its extraction inside the project."""
    lipo = Path("/Library/Developer/CommandLineTools/usr/bin/lipo")
    if not path or platform.system() != "Darwin" or not lipo.is_file():
        return path
    binary = Path(path).resolve()
    with binary.open("rb") as stream:
        if stream.read(4) != bytes.fromhex("cafebabe"):
            return path
    arch = platform.machine()
    stamp = writing.sha(f"{binary}:{binary.stat().st_mtime_ns}:{arch}".encode())[:20]
    root = data_path("cache/tex-tools/" + stamp)
    tool = root / "biber"
    if not tool.exists():
        root.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=root) as tmp:
            output = Path(tmp) / "biber"
            result = subprocess.run(
                [str(lipo), str(binary), "-thin", arch, "-output", str(output)],
                check=False,
                cwd=tmp,
                env={"HOME": tmp, "TMPDIR": tmp, "PATH": "/usr/bin:/bin"},
                capture_output=True,
            )
            if result.returncode:
                return path
            os.replace(output, tool)
    return str(tool)


def environments(directory=""):
    require(
        not directory or Path(directory).is_absolute(),
        "Choose an absolute TeX bin directory",
    )
    result = []
    for name in TOOLS:
        path = executable(name, directory)
        info = {"name": name, "path": path, "available": False}
        if path:
            try:
                arg = "-v" if name == "latexmk" else "--version"
                if name in ("makeindex", "synctex", "makeglossaries", "ps2pdf"):
                    arg = {
                        "makeindex": "-h",
                        "synctex": "help",
                        "makeglossaries": "--version",
                        "ps2pdf": "-h",
                    }[name]
                with tempfile.TemporaryDirectory(dir=data_path("cache")) as tmp:
                    program = native_biber(path) if name == "biber" else path
                    result_line = subprocess.run(
                        [program, arg],
                        check=False,
                        cwd=tmp,
                        env={
                            "PATH": str(Path(path).parent) + ":/usr/bin:/bin",
                            "HOME": tmp,
                            "TMPDIR": tmp,
                        },
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.STDOUT,
                        text=True,
                        errors="replace",
                    )
                lines = result_line.stdout.strip().splitlines()
                info.update(
                    available=result_line.returncode == 0
                    or name in ("makeindex", "ps2pdf", "synctex"),
                    version=next(
                        (line for line in lines if re.search(r"\d+\.\d+", line)),
                        lines[0] if lines else "",
                    )[:175],
                )
            except OSError as e:
                info["error"] = str(e)
        result.append(info)
    return result


def target(s):
    return next((t for t in s["targets"] if t["id"] == s["active"]), None)


def configure(c, mid, s, p):
    if p.get("select"):
        require(
            any(t["id"] == p["select"] for t in s["targets"]), "Unknown build target"
        )
        s["active"] = p["select"]
    else:
        name, engine = p["root"], p["engine"]
        require(
            name in s["files"]
            and name.lower().endswith((".md", ".markdown", ".tex", ".ltx", ".latex", ".rnw")),
            "Choose a root document",
        )
        require(engine in writing.ENGINES, "Invalid engine")
        cwd = p.get("cwd", "").strip().strip("/")
        require(not cwd or cwd in s["folders"], "Unknown working directory")
        recipe = p.get("recipe", "latexmk")
        require(recipe in ("latexmk", "direct", "knitr"), "Unsupported recipe")
        t = next((r for r in s["targets"] if r["id"] == p.get("id")), None)
        if not t:
            t = writing.target_for(name, s["files"][name], "")
            s["targets"].append(t)
        t.update(
            resource=s["files"][name]["id"],
            label=p.get("label") or name,
            engine=engine,
            cwd=cwd,
            recipe=recipe,
        )
        s["active"] = t["id"]
        directory = p.get("bin", "").strip()
        require(
            not directory
            or (Path(directory).is_absolute() and Path(directory).is_dir()),
            "Invalid TeX bin directory",
        )
        trusted = {
            n: r["sha"]
            for n, r in s["files"].items()
            if Path(n).name in docs.CONFIG or n.lower().endswith(".rnw")
        }
        set_setting(
            c,
            "writing.device." + mid + "." + t["id"],
            {"bin": directory, "trusted": trusted if p.get("trust") else {}},
        )
    # An explicit choice in Build settings takes precedence over editor focus.
    # Automatically discovered targets keep following the editor until then.
    s["pinned_target"] = "" if p.get("follow_editor") else s["active"]
    writing.snapshot(c, mid, s, "user", "Build target")


def request(c, mid, run=None, clean=False, entry=None, *, state=None):
    s = state if state is not None else writing.refresh(c, mid)
    t = target(s)
    if entry:
        ref = s["files"].get(entry)
        require(ref and entry.lower().endswith((".tex", ".ltx", ".rnw", ".latex")), "Select a TeX source")
        if not t or t["resource"] != ref["id"]:
            t = next((v for v in s["targets"] if v["resource"] == ref["id"]), None)
            if not t:
                t = writing.target_for(entry, ref, writing.text(c, mid, entry, ref))
                if "/" in entry:
                    t["cwd"] = str(Path(entry).parent)
                if not s.get("pinned_target"):
                    s["targets"].append(t)
            # A named one-off build (e.g. a command from chat) must not
            # replace the user's pinned target or its per-target settings.
            if not s.get("pinned_target"):
                s["active"] = t["id"]
                writing.snapshot(c, mid, s, "cli" if run else "user", "Select compile target")
    require(t, "Choose a root document")
    root = writing.name_for(s, t["resource"])
    require(root, "The root document is missing", 409)
    for row in c.execute(
        """SELECT j.id,j.status,b.id AS bid,b.seq,b.digest FROM jobs j JOIN builds b ON b.id=json_extract(j.payload,'$.id')
                             WHERE b.owner=? AND j.kind='build' AND j.status IN ('running','queued')""",
        (mid,),
    ).fetchall():
        config = setting(c, "writing.build." + row["bid"])
        if not config or config["target"]["id"] != t["id"]:
            continue
        if row["digest"] == s["digest"] and not clean and not run:
            return {
                "id": row["bid"],
                "job_id": row["id"],
                "digest": row["digest"],
                "seq": row["seq"],
            }
        if row["status"] == "queued" and not run:
            jobs.cancel(c, row["id"])
    seq = c.execute(
        "SELECT coalesce(max(seq),0)+1 FROM builds WHERE owner=?", (mid,)
    ).fetchone()[0]
    bid = uid("build")
    c.execute(
        "INSERT INTO builds(id,owner,seq,manifest,digest,entry,engine,status,created) VALUES(?,?,?,?,?,?,?,'queued',?)",
        (bid, mid, seq, dump(s["files"]), s["digest"], root, t["engine"], now()),
    )
    device = setting(c, "writing.device." + mid + "." + t["id"], {})
    set_setting(
        c,
        "writing.build." + bid,
        {"target": t, "version": s["head"], "device": device, "clean": clean, "replace_pdf": True},
    )
    jid = jobs.enqueue(c, "build", {"id": bid, "run": run}, "build:" + bid, mid)
    return {"id": bid, "job_id": jid, "seq": seq, "digest": s["digest"]}


def diagnostic(log, manifest):
    result, seen = [], set()
    for line in log.splitlines():
        raw = line.strip()
        match = re.match(
            r"^(.+?\.(?:tex|sty|cls|bib|ltx)):(\d+):\s*(.+)", raw, re.IGNORECASE
        )
        if match:
            file = max((n for n in manifest if match[1] == n or match[1].endswith("/" + n)), key=len, default=match[1])
            severity, message, lineno = "error", match[3], int(match[2])
        elif re.search(
            r"Warning:|Overfull|Underfull|^! |^Error|^Missing |^I couldn't|^Package .* Error:",
            raw,
            re.IGNORECASE,
        ):
            found = re.search(r"(?:line[s]? |l\.)(\d+)", raw)
            lineno = int(found[1]) if found else None
            severity = (
                "warning"
                if re.search(r"Warning:|Overfull|Underfull", raw, re.IGNORECASE)
                else "error"
            )
            file, message = None, raw
        else:
            continue
        if (file, lineno, message) not in seen:
            result.append(
                {"file": file, "severity": severity, "message": message, "line": lineno}
            )
            seen.add((file, lineno, message))
    return result


def run_build(folder, entry, config, manifest, check=lambda: None, *, out=None):
    # PAR (Biber) can unpack hundreds of MB. Keep generated tool files off the saved artifact path.
    with tempfile.TemporaryDirectory(prefix="tex-tmp-", dir=out or folder) as tmp:
        return _run(folder, entry, config, manifest, check, tmp, out)


def _run(folder, entry, config, manifest, check, tmp, out):
    t, device = config["target"], config.get("device", {})
    directory = device.get("bin", "")
    biber = None
    if any(
        n.endswith((".tex", ".sty", ".cls"))
        and b"biblatex" in (folder / n).read_bytes()
        for n in manifest
    ):
        biber = native_biber(executable("biber", directory))

    def tool(name):
        if name == "biber" and biber:
            return biber
        value = executable(name, directory) or (
            docs.tool_path(name) if name == "Rscript" else None
        )
        require(value, "Missing executable: " + name, 424)
        return value

    cwd = project_outputs.checked(folder, t["cwd"]) if t["cwd"] else folder
    cwd.mkdir(parents=True, exist_ok=True)
    products = out or cwd
    source = os.path.relpath(folder / entry, cwd)
    stem = Path(entry).stem
    require(
        re.fullmatch(r"[\w .()\-+,]+", stem) and not stem.startswith("-"),
        "Unsupported LaTeX job name",
    )
    if docs.is_markdown(entry):
        source = stem + ".tex"
        (cwd / source).write_text(docs.markdown_tex((folder / entry).read_text()))
    engine = tool(t["engine"])
    env = {
        "HOME": str(tmp),
        "TMPDIR": tmp,
        "PATH": str(Path(engine).parent)
        + ":/Library/TeX/texbin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin",
        "TEXMFVAR": str(Path(tmp) / ".texvar"),
        "TEXMFCONFIG": str(Path(tmp) / ".texconfig"),
        "TEXMFCACHE": str(Path(tmp) / ".texcache"),
        "openin_any": "p",
        "openout_any": "p",
        "max_print_line": "400",
        "LC_CTYPE": "UTF-8",
    }
    for key in ("TEXMFVAR", "TEXMFCONFIG", "TEXMFCACHE"):
        Path(env[key]).mkdir(exist_ok=True)
    if out:
        # If TeX reads last run's .bbl from cwd, latexmk sends BibTeX to
        # the source directory. Shadow generated inputs in the job area.
        # Never mask an author-supplied .bbl tracked by the manifest.
        for ext in (".bbl", ".ind", ".gls"):
            existing = cwd / (stem + ext)
            if existing.is_file() and existing.relative_to(folder).as_posix() not in manifest:
                (out / existing.name).touch()
        for name in manifest:
            # TeX does not create subdirectories for \include auxiliaries.
            path = folder / name
            if path.suffix.lower() == ".tex" and path.is_relative_to(cwd):
                (out / path.relative_to(cwd).parent).mkdir(parents=True, exist_ok=True)
        for variable in ("BIBINPUTS", "BSTINPUTS", "TEXINPUTS"):
            env[variable] = os.pathsep.join((str(out), str(cwd), ""))
    if t["engine"] == "lualatex":
        env["TEXMFCACHE"] = os.path.relpath(tmp, cwd)
    allowed = [str(Path(engine).parent.resolve())]
    if biber:
        allowed.append(str(Path(biber).parent))
        env["PATH"] = str(Path(biber).parent) + ":" + env["PATH"]
    output = products / (stem + ".pdf")
    output.unlink(missing_ok=True)
    logpath = products / ".atlas-build.log"
    commands = []

    def run(args, where=cwd):
        check()
        commands.append(args)
        with logpath.open("ab") as log:
            log.write(("\n$ " + " ".join(args) + "\n").encode())
            log.flush()
            proc = subprocess.Popen(
                docs.tex_command(
                    args, out or folder, isolate_processes=True, readonly_dirs=[folder, *allowed],
                    working_dir=where,
                ),
                cwd=where,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
            try:
                while proc.poll() is None:
                    check()
                    time.sleep(0.11)
                return proc.returncode
            finally:
                if proc.poll() is None:
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    proc.wait()

    trusted = device.get("trusted", {})

    def approved(n):
        return n in trusted and trusted[n] == manifest.get(n, {}).get("sha")

    if t["recipe"] == "knitr":
        require(
            approved(entry), "Enable the local recipe for this version of the R source"
        )
        status = run(
            [
                tool("Rscript"),
                "--vanilla",
                "-e",
                "a=commandArgs(TRUE); knitr::knit(a[1],output=a[2])",
                source,
                stem + ".tex",
            ]
        )
        require(
            not status, "knitr failed: " + logpath.read_text(errors="replace")[-2000:]
        )
        source = stem + ".tex"
    flags = [
        "-synctex=1",
        "-interaction=nonstopmode",
        "-file-line-error",
        "-recorder",
        "-no-shell-escape",
    ]
    if config.get("legacy"):
        flags.append("-no-parse-first-line")
    if t["recipe"] != "direct" and executable("latexmk", directory):
        mode = {
            "pdflatex": "-pdf",
            "xelatex": "-xelatex",
            "lualatex": "-lualatex",
            "latex": "-pdfps",
        }[t["engine"]]
        args = [tool("latexmk"), "-norc"]
        if out:
            args.append("-outdir=" + str(out))
        for name in manifest:
            if Path(name).name in docs.CONFIG and approved(name):
                args += ["-r", str(folder / name)]
        status = run([*args, mode, *flags, "./" + source])
        if (
            not status
            and (products / (stem + ".glo")).is_file()
            and executable("makeglossaries", directory)
        ):
            status = run([tool("makeglossaries"), stem], products) or run(
                [*args, mode, *flags, "./" + source]
            )
    else:
        if out:
            flags.append("-output-directory=" + str(out))
        args = [engine, *flags, "-halt-on-error", "./" + source]
        status = run(args)
        aux = products / (stem + ".aux")
        if not status and (products / (stem + ".bcf")).is_file():
            status = run([tool("biber"), stem], products)
        elif (
            not status
            and aux.exists()
            and r"\bibdata" in aux.read_text(errors="ignore")
        ):
            status = run([tool("bibtex"), stem], products)
        for ext, program in ((".idx", "makeindex"), (".glo", "makeglossaries")):
            if not status and (products / (stem + ext)).is_file():
                status = run([tool(program), stem], products)
        if not status:
            status = run(args) or run(args)
        if not status and t["engine"] == "latex":
            status = run([tool("dvips"), stem + ".dvi"], products) or run(
                [tool("ps2pdf"), stem + ".ps"], products
            )
    deps = set()
    fls = products / (stem + ".fls")
    if fls.exists():
        for line in fls.read_text(errors="replace").splitlines():
            if line.startswith("INPUT "):
                path = (cwd / line[6:]).resolve()
                if (
                    path.is_relative_to(folder)
                    and (rel := path.relative_to(folder).as_posix()) in manifest
                ):
                    deps.add(rel)
    log = logpath.read_text(errors="replace")
    ok = status == 0 and output.is_file() and not output.is_symlink()
    if ok:
        with output.open("rb") as stream:
            ok = stream.read(5) == b"%PDF-"
    return {
        "status": "succeeded" if ok else "failed",
        "args": commands,
        "dependencies": sorted(deps),
        "log": log[-150000:],
        "pdf": output if ok else None,
        "exit": status,
        "diagnostics": diagnostic(log, manifest),
        "finished": now(),
    }


def _current(root, manifest):
    for name, ref in manifest.items():
        path = project_outputs.checked(root, docs.safe_name(name))
        if not path.is_file() or project_outputs.digest(path) != ref["sha"]:
            return False
    return True


def _relocate_synctex(pdf, staged, manifest):
    """Keep source links valid when the temporary source tree goes away."""
    for suffix in (".synctex.gz", ".synctex"):
        path = pdf.with_suffix(suffix)
        if not path.is_file():
            continue
        require(path.resolve() == path and path.stat().st_nlink == 1,
                "Unexpected linked SyncTeX output", 409)
        stream = gzip.open if suffix.endswith(".gz") else open
        # SyncTeX can record absolute paths, including for nested inputs.
        # Use the same PDF-relative input names as shared manuscripts.
        with tempfile.TemporaryDirectory(dir=staged) as tmp:
            updated = Path(tmp) / path.name
            with stream(path, "rb") as src, stream(updated, "wb") as dest:
                for line in src:
                    if line.startswith(b"Input:"):
                        prefix, sep, value = line[6:].partition(b":")
                        name = os.path.relpath(pdf.parent / os.fsdecode(value.rstrip()), staged)
                        if sep and name in manifest:
                            relative = os.path.relpath(staged / name, pdf.parent)
                            line = b"Input:" + prefix + b":" + os.fsencode(relative) + b"\n"
                    dest.write(line)
            updated.replace(path)


def compile_snapshot(build, check, scratch, config):
    """Read live files in their working directory. Stage only unfinished output."""
    owner, entry = build["owner"], build["entry"]
    target = config["target"]
    with db() as c:
        root = docs.manuscript_folder(c, owner)
    dest = project_outputs.checked(root, target["cwd"]) if target["cwd"] else root
    require(dest.is_dir(), "Build folder is missing", 409)
    # LuaTeX probes its cache with io.open. Under openout_any=p it must
    # be a non-hidden, relative path. Keep the sandbox intact for all engines.
    prefix = "atlas-tex-tmp-" if target["engine"] == "lualatex" else ".atlas-tex-"
    area = Path(scratch.enter_context(tempfile.TemporaryDirectory(prefix=prefix, dir=dest)))
    # A PDF copied in from Finder is readable as a project file, but it
    # cannot be an input to its own build. Keep figures in other folders.
    pdf_name = (dest / (Path(entry).stem + ".pdf")).relative_to(root).as_posix()
    manifest = {n: ref for n, ref in build["manifest"].items() if n != pdf_name}
    build = {**build, "manifest": manifest}
    # A new -outdir alone still lets TeX read stale .aux/.toc files from
    # the working directory. A clean build sees only manuscript inputs,
    # inside the same temporary project directory used for frozen builds.
    frozen = not _current(root, manifest)
    clean = bool(config.get("clean"))
    if clean or frozen or docs.is_markdown(entry) or target["recipe"] == "knitr":
        with db() as c:
            for name, ref in manifest.items():
                raw = writing.body(c, owner, name, ref["rev"])
                require(writing.sha(raw) == ref["sha"], "Source revision mismatch")
                atomic(within(area, docs.safe_name(name)), raw)
        result = run_build(area, entry, config, manifest, check)
        products = area / target["cwd"]
        if result["pdf"]:
            _relocate_synctex(result["pdf"], area, manifest)
    else:
        result = run_build(root, entry, config, manifest, check, out=area)
        products = area
    result["_pending"] = (build, root, dest, products, frozen, clean)
    return result


def publish_build(c, result):
    """Called after jobs.perform has checked its lease under the writer lock."""
    build, root, dest, products, frozen, clean = result.pop("_pending")
    owner, stem = build["owner"], Path(build["entry"]).stem
    require(docs.manuscript_folder(c, owner) == root, "Manuscript folder changed", 409)
    success = result["status"] == "succeeded"
    result["pdf"] = None
    if not frozen:
        require(_current(root, build["manifest"]), "Source changed during compilation. Compile again.", 409)
    relative = dest.relative_to(root)
    ref = project_outputs.reference(root, owner, dest / (stem + ".pdf"))
    newer = c.execute(
        "SELECT 1 FROM builds WHERE owner=? AND seq>? AND pdf=? AND status='succeeded'",
        (owner, build["seq"], ref),
    ).fetchone()
    if frozen or newer:
        # An old lease finishing after a new build must not roll back the live PDF.
        if not success:
            return None
        dest = project_outputs.checked(root, ".atlas/builds/" + build["id"]) / relative
        ref = project_outputs.reference(root, owner, dest / (stem + ".pdf"))
    files = project_outputs.products(products, stem, success)
    if clean:
        # A manuscript may supply a .bbl or .ps as an input. The staged
        # copy is not a generated file and must not replace the original.
        files = ((n, p) for n, p in files if (relative / n).as_posix() not in build["manifest"])
    if frozen or newer:
        files = ((name, path) for name, path in files if name.endswith((".pdf", ".synctex.gz", ".synctex")))
    else:
        files = project_outputs.output_layout(root, dest, files, stem, build["manifest"])
    files = list(files)
    new_dirs = {p.relative_to(root).as_posix() for name, _ in files
                for p in (dest / name).parents if p.is_relative_to(root) and not p.exists()}
    written = project_outputs.publish(c, owner, root, dest, files)
    if new_dirs and not (frozen or newer):
        key = "writing.build-dirs." + owner
        set_setting(c, key, sorted(set(setting(c, key, [])) | new_dirs))
    if success and not (frozen or newer):
        # Retire only verified old Atlas auxiliaries, never a user's sidecars.
        dirs = {dest}
        if clean:
            dirs.add(project_outputs.auxiliary_dir(root, dest)[0])
        for directory in dirs:
            project_outputs.clean_obsolete(c, owner, root, directory, stem, written, sources=build['manifest'])
    if success:
        # Each path names exactly one live result, never serve a newer paper
        # at a previous build URL. Legacy data/builds files are unaffected.
        c.execute("UPDATE builds SET pdf=NULL WHERE owner=? AND pdf=?", (owner, ref))
        result["pdf"] = ref
        return dest / (stem + ".pdf")


def _matches_source(c, mid, s, row, config, output):
    """Compare against an already verified product, including pre-fix builds."""
    if row["digest"] == s["digest"]:
        return True
    # An earlier scan could count the previous copy of this very PDF
    # as an input. Never exclude arbitrary PDFs (figures), or accept a
    # historical clean build that skipped publishing a colliding output.
    if not output or not config or not config.get("version"):
        return False
    if config.get("clean") and not config.get("replace_pdf"):
        return False
    expected = Path(config["target"]["cwd"]) / (Path(row["entry"]).stem + ".pdf")
    if output != expected.as_posix() or output in s["files"]:
        return False
    snapshot = setting(c, "writing.history." + mid + "." + config["version"])
    if not snapshot or snapshot["digest"] != row["digest"] or output not in snapshot["files"]:
        return False
    return (
        snapshot["targets"] == s["targets"]
        and snapshot["folders"] == s["folders"]
        and {n: r for n, r in snapshot["files"].items() if n != output} == s["files"]
    )


def summaries(c, mid, s):
    latest = pdf = None
    for row in c.execute(
        """SELECT b.id,b.seq,b.digest,b.entry,b.engine,b.pdf,b.status,b.created,j.id AS job,
                            j.status AS job_status,j.stage,j.error FROM builds b LEFT JOIN jobs j ON j.idem='build:'||b.id
                            WHERE b.owner=? ORDER BY b.seq DESC""",
        (mid,),
    ):
        config = setting(c, "writing.build." + row["id"])
        if config and config["target"]["id"] != s.get("active"):
            continue
        if not config and row["entry"] != writing.name_for(
            s, (target(s) or {}).get("resource")
        ):
            continue
        item = {
            k: row[k]
            for k in (
                "id",
                "seq",
                "digest",
                "entry",
                "engine",
                "created",
                "job",
                "error",
                "stage",
            )
        }
        item["status"] = row["job_status"] or row["status"]
        item["version"] = config and config.get("version")
        # The entry name can change or be reused while an older PDF is visible.
        item["resource"] = config and config["target"].get("resource")
        if not latest:
            latest = item
        if row["status"] == "succeeded":
            # A successful job owns the current result. If it disappeared,
            # the user removed/replaced it. Never resurrect a legacy copy.
            if not row["pdf"] or not project_outputs.available(c, mid, row["pdf"]):
                break
            if row["pdf"].startswith("builds/") and setting(c, "writing.folder." + mid):
                # Pre-1.6.14 copies belong to the build history. A bound
                # folder must not show them as if they were live project files.
                break
            pdf = item
            if not row["pdf"].startswith("builds/"):
                file = project_outputs.pdf_path(c, mid, row["pdf"])
                pdf["path"] = file.relative_to(docs.manuscript_folder(c, mid)).as_posix()
            pdf["source_current"] = _matches_source(c, mid, s, row, config, pdf.get("path"))
            break
    outputs = project_outputs.visible(c, mid)
    return {"latest": latest, "pdf": pdf, "outputs": outputs,
            "output_ids": project_outputs.output_ids(c, mid, outputs)}


def sync(c, mid, p, s):
    row = c.execute(
        "SELECT * FROM builds WHERE owner=? AND id=? AND status='succeeded'",
        (mid, p["build"]),
    ).fetchone()
    require(row and row["pdf"], "PDF unavailable", 404)
    config = setting(c, "writing.build." + row["id"])
    require(config, "This build has no SyncTeX map", 404)
    pdf = project_outputs.pdf_path(c, mid, row["pdf"])
    output = None if row["pdf"].startswith("builds/") else pdf.relative_to(
        docs.manuscript_folder(c, mid)
    ).as_posix()
    current = _matches_source(c, mid, s, row, config, output)
    require(
        current or p.get("allow_stale") is True,
        "Source changed. Compile again before synchronizing.",
        409,
    )
    def translate(name, line, forward):
        if not p.get("allow_stale"):
            return line
        import json
        from difflib import SequenceMatcher
        ref = json.loads(row["manifest"]).get(name)
        live = s["files"][name]
        require(ref and ref["id"] == live["id"], "Compile again to map this source", 409)
        draft = (p.get("drafts") or {}).get(name)
        if draft is None and ref["rev"] == live["rev"]:
            return line
        old = writing.text(c, mid, name, ref).splitlines()
        new = (draft if isinstance(draft, str) else writing.text(c, mid, name, live)).splitlines()
        a, b = (new, old) if forward else (old, new)
        for _, i, j, start, end in SequenceMatcher(None, a, b).get_opcodes():
            if i <= line - 1 < j:
                return max(1, min(len(b), start + 1 + min(max(0, end-start-1), line-1-i)))
        return max(1, min(line, len(b)))
    cwd = pdf.parent
    root = (
        cwd.parents[len(Path(config["target"]["cwd"]).parts) - 1]
        if config["target"]["cwd"]
        else cwd
    )
    tool = executable("synctex", config.get("device", {}).get("bin", ""))
    require(
        tool
        and (
            pdf.with_suffix(".synctex.gz").exists()
            or pdf.with_suffix(".synctex").exists()
        ),
        "This build has no SyncTeX map",
        404,
    )
    if p.get("name"):
        name = docs.safe_name(p["name"])
        require(name in s["files"], "Select a manuscript file")
        column = max(0, int(p.get("column", 0)))
        arg = ["view", "-i", f"{translate(name, int(p['line']), True)}:{column}:{root / name}", "-o", str(pdf)]
    else:
        arg = ["edit", "-o", f"{int(p['page'])}:{float(p['x'])}:{float(p['y'])}:{pdf}"]
    result = subprocess.run(
        [tool, *arg],
        check=False,
        cwd=cwd,
        capture_output=True,
        text=True,
        errors="replace",
    )
    # The same line can produce a footer and text on the following page.
    # Keep each box intact and let the viewer compare only the candidate pages.
    positions = {}
    outside = False
    for block in re.split(r"(?m)^(?=Page:|Input:)", result.stdout):
        fields = dict(re.findall(r"(?m)^(\w+):(.+)$", block))
        if "Input" in fields and "Line" in fields:
            name = os.path.relpath((cwd / fields["Input"].strip()).resolve(), root)
            if name in s["files"]:
                return {"name": name, "line": translate(name, int(fields["Line"]), False)}
            outside = True
        if not {"Page", "x", "y"} <= fields.keys():
            continue
        page = int(fields["Page"])
        if page in positions:
            continue
        position = {"page": page, "x": float(fields["x"]), "y": float(fields["y"])}
        # SyncTeX reports the bottom edge of the enclosing line, in PDF points.
        if {"h", "v", "W", "H"} <= fields.keys():
            x, bottom, width, height = (float(fields[k]) for k in ("h", "v", "W", "H"))
            if width > 0 and height > 0:
                position["box"] = [x, bottom - height, width, height]
        positions[page] = position
        if len(positions) == 4:
            break
    if positions:
        first, *others = positions.values()
        if others:
            first["alternatives"] = others
        return first
    require(not outside, "The selected location belongs to a generated or system file")
    raise AtlasError("No matching source location in this build", 404)
