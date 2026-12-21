"""One-way converters and self-contained, independently checked submission packages."""

import io
import json
import re
import subprocess
import tempfile
import zipfile
from pathlib import Path

from . import writing as w
from . import writing_build as build
from .store import AtlasError, atomic, data_path, require, within


def archive(files, folders=()):
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w", zipfile.ZIP_DEFLATED) as z:
        for d in folders:
            z.writestr(w.valid_dir(d) + "/", b"")
        for name, raw in files.items():
            z.writestr(w.docs.safe_name(name), raw)
    return stream.getvalue()


def convert(folder, args):
    import pypandoc

    tool = Path(pypandoc.get_pandoc_path()).resolve()
    cmd = w.docs.tex_command(
        [str(tool), *args],
        folder,
        readonly_dirs=[str(tool.parent)],
        isolate_processes=True,
    )
    result = subprocess.run(
        cmd,
        check=False,
        cwd=folder,
        env={
            "PATH": "/usr/bin:/bin",
            "HOME": str(folder),
            "TMPDIR": str(folder),
            "LC_CTYPE": "UTF-8",
        },
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        errors="replace",
    )
    require(result.returncode == 0, result.stderr[-2000:] or "Pandoc failed", 422)
    return result.stderr[-4000:]


def ingest(filename, raw, folders=None, *, parent=None):
    suffix = Path(filename).suffix.lower()
    if suffix == ".zip":
        return w.unpack(raw, folders), ""
    require(
        suffix in (".docx", ".md", ".markdown"),
        "Import a ZIP, DOCX or Markdown document",
    )
    fmt = "docx" if suffix == ".docx" else "markdown"
    with tempfile.TemporaryDirectory(prefix=".atlas-import-", dir=parent or data_path("projects")) as tmp:
        folder = Path(tmp)
        original = "original/input." + ("docx" if fmt == "docx" else "md")
        atomic(folder / original, raw)
        report = convert(
            folder,
            [
                original,
                "-f",
                fmt,
                "-t",
                "latex",
                "--standalone",
                "--extract-media=assets",
                "-o",
                "main.tex",
            ],
        )
        files = {
            w.docs.safe_name(p.relative_to(folder).as_posix()): p.read_bytes()
            for p in folder.rglob("*")
            if p.is_file()
            and not p.is_symlink()
            and (
                p == folder / original
                or p == folder / "main.tex"
                or p.is_relative_to(folder / "assets")
            )
        }
        return (
            files,
            "Pandoc "
            + fmt
            + " → LaTeX. Original retained at "
            + original
            + ". Verify equations, references and styles.\n"
            + report,
        )


def export(c, mid, s, kind, verify=False):
    t = build.target(s)
    entry = w.name_for(s, t["resource"]) if t else None
    device = w.setting(c, "writing.device." + mid + "." + s["active"], {})
    files = w.files_at(c, mid, s)
    if kind == "zip" and not verify:
        return archive(files, s["folders"]), ""
    if kind == "zip":
        files = {n: v for n, v in files.items() if not n.startswith("original/")}
    require(entry, "Select a root document")
    require(kind in ("zip", "md", "docx", "html"), "Unsupported export format")
    from .managed_files import area
    with tempfile.TemporaryDirectory(prefix="export-", dir=area(w.docs.manuscript_folder(c, mid), "tmp")) as tmp:
        folder = Path(tmp)
        for n, data in files.items():
            atomic(within(folder, w.docs.safe_name(n)), data)
        if kind != "zip":
            fmt = {"md": "markdown", "docx": "docx", "html": "html5"}[kind]
            args = [
                "./" + entry,
                "-f",
                "markdown" if w.docs.is_markdown(entry) else "latex",
                "-t",
                fmt,
                "--standalone",
                "--resource-path=.:" + str(Path(entry).parent),
                "-o",
                ".converted." + kind,
            ]
            if kind == "html":
                args += ["--embed-resources", "--mathml"]
            bib = [n for n in files if n.endswith(".bib")]
            if bib:
                args += ["--citeproc", *["--bibliography=./" + n for n in bib]]
            warnings = convert(folder, args)
            report = (
                "Pandoc → "
                + fmt
                + ". Check custom commands, references, equations and layout. "
                + warnings
            )
            if kind == "md" and any(
                n.endswith((".png", ".jpg", ".pdf")) for n in files
            ):
                report += " Image paths require the corresponding files from the source package."
            return (folder / (".converted." + kind)).read_bytes(), report
        config = {"target": t, "device": device}
        try:
            result = build.run_build(folder, entry, config, s["files"])
            ok = result["status"] == "succeeded"
            report = (
                "Verified in a fresh directory."
                if ok
                else "Build failed.\n" + result["log"][-3000:]
            )
            if ok:
                pdf = result["pdf"]
                for ext in (".bbl", ".ind", ".gls"):
                    extra = pdf.with_suffix(ext)
                    if extra.is_file() and not extra.is_symlink():
                        files[extra.relative_to(folder).as_posix()] = extra.read_bytes()
                log = pdf.with_suffix(".log")
                final_log = (
                    log.read_text(errors="replace") if log.is_file() else result["log"]
                )
                if re.search(
                    r"undefined (?:citations?|references?)|not found|Citation .+ undefined",
                    final_log,
                    re.IGNORECASE,
                ):
                    report = "PDF generated. Unresolved dependencies or references. Check the build log."
        except (AtlasError, OSError) as exc:
            report = "Unverified. " + str(exc)
        # No absolute paths, private project records or host-specific compiler configuration.
        note = (
            "Atlas build instructions\n"
            + json.dumps(
                {
                    "root": entry,
                    "engine": t["engine"],
                    "cwd": t["cwd"],
                    "recipe": t["recipe"],
                    "source": s.get("head") or s.get("id"),
                },
                indent=2,
            )
            + "\n"
            + report.splitlines()[0]
        )
        name = "ATLAS-BUILD.txt"
        while name in files:
            name = "ATLAS-" + name
        files[name] = note.encode()
        return archive(files), report
