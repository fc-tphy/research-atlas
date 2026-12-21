"""Import dropped figures and insert their TeX in the same manuscript revision."""

import base64
import binascii
import io
import posixpath
import re
import shutil
import subprocess
import sys
import sysconfig
import tempfile
import unicodedata
from pathlib import Path

from . import documents as docs
from . import writing as w
from .store import AtlasError, db, get, require, setting, sha
from .writing_build import target

LIMIT = 64 * 1024**2
PNG = b"\x89PNG\r\n\x1a\n"


def convert(raw, extension, output, folder):
    """Use local image codecs only. Neither the filename nor TeX is a command."""
    from .managed_files import area
    with tempfile.TemporaryDirectory(prefix="figure-", dir=area(folder, "tmp")) as tmp:
        read_files = []
        readonly_dirs = []
        excluded_dirs = []
        directory = Path(tmp)
        source = directory / ("source" + extension)
        dest = directory / ("render" + output)
        source.write_bytes(raw)
        if extension in (".eps", ".ps") or output == ".eps":
            gs = shutil.which("gs") or "/usr/local/bin/gs"
            require(
                Path(gs).is_file(), "Ghostscript is required for EPS conversion", 424
            )
            args = [
                gs,
                "-dSAFER",
                "-dBATCH",
                "-dNOPAUSE",
                "-dEPSCrop",
                "-dFirstPage=1",
                "-dLastPage=1",
                "-sDEVICE=" + ("pdfwrite" if output == ".pdf" else "eps2write"),
                "-sOutputFile=" + dest.name,
                "-f",
                source.name,
            ]
        elif sys.platform == "darwin":
            helper = Path(__file__).with_name("writing_imageio.py").resolve()
            # The app may live in ~/Applications or on a mounted volume.
            # Allow just the isolated interpreter, stdlib and this helper.
            executable = Path(sys.executable).resolve()
            stdlib = Path(sysconfig.get_path("stdlib")).resolve()
            read_files = [helper, executable]
            readonly_dirs = [stdlib]
            args = [
                str(executable),
                "-I",
                "-B",
                "-S",
                str(helper),
                source.name,
                dest.name,
            ]
            if extension in (".pcx", ".xbm", ".xpm") and output == ".png":
                # These legacy formats aren't reliably decoded by ImageIO.
                # -S skips all site initialization; expose only the locked codec.
                from PIL import __file__ as pil_file
                codec = Path(pil_file).resolve().parent
                readonly_dirs.append(codec)
                args.append(str(codec))
            else:
                excluded_dirs = [stdlib / "site-packages"]
        else:
            cmd = shutil.which("magick") or shutil.which("convert")
            require(cmd, "No local image converter. Use a PNG, JPEG or PDF.", 424)
            args = [cmd, source.name + "[0]", "-auto-orient", dest.name]
        try:
            result = subprocess.run(
                docs.tex_command(
                    args, directory, isolate_processes=True, read_files=read_files,
                    readonly_dirs=readonly_dirs, excluded_dirs=excluded_dirs,
                ),
                cwd=directory,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                stdin=subprocess.DEVNULL,
                env={
                    "HOME": tmp,
                    "TMPDIR": tmp,
                    "XDG_CACHE_HOME": tmp,
                    "PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
                },
                check=False,
            )
        except OSError as exc:
            raise AtlasError("Cannot start local image converter", 424) from exc
        require(
            result.returncode == 0
            and dest.is_file()
            and 0 < dest.stat().st_size <= LIMIT,
            f"Cannot convert {extension} locally. Try a PNG, JPEG or PDF.",
            422,
        )
        data = dest.read_bytes()
        require(
            data.startswith({".pdf": b"%PDF-", ".png": PNG, ".eps": b"%!PS"}[output]),
            "Invalid image conversion",
            422,
        )
        return data


def render(raw, ext, legacy, raster=None, *, folder):
    pages = 1
    if raw.startswith(PNG):
        require(
            len(raw) >= 45 and raw[12:16] == b"IHDR" and b"IEND" in raw[-32:],
            "Incomplete PNG",
            422,
        )
        ext = ".png"
    elif raw.startswith(b"\xff\xd8\xff"):
        require(b"\xff\xd9" in raw[-1024:], "Incomplete JPEG", 422)
        ext = ext if ext in (".jpeg", ".jpg") else ".jpg"
    elif raw.startswith(b"%PDF-"):
        from pypdf import PdfReader
        from pypdf.errors import PyPdfError

        try:
            reader = PdfReader(io.BytesIO(raw), strict=False)
            pages = 0 if reader.is_encrypted else len(reader.pages)
            ok = pages > 0
        except (PyPdfError, OSError, ValueError, IndexError, KeyError, TypeError):
            ok = False
        require(ok, "The PDF is damaged, empty or encrypted", 422)
        ext = ".pdf"
    elif raw.startswith(b"%!PS"):
        ext = ".eps" if b"EPSF" in raw[:80] else ".ps"
    else:
        require(
            ext not in (".ps", ".eps", ".pdf", ".png", ".jpeg", ".jpg"),
            "Invalid figure data",
            422,
        )

    data, fmt = raw, ext
    if ext in (".svg", ".svgz") and raster:
        data, fmt = base64.b64decode(raster, validate=True), ".png"
        require(
            data.startswith(PNG) and b"IEND" in data[-32:], "Invalid SVG rendering", 422
        )
    elif fmt in (".eps", ".ps") and (not legacy or fmt == ".ps"):
        data, fmt = convert(data, fmt, ".pdf", folder), ".pdf"
    elif fmt not in (".eps", ".jpg", ".jpeg", ".png", ".pdf"):
        data, fmt = convert(data, fmt, ".png", folder), ".png"
    if legacy and fmt != ".eps":
        if fmt != ".pdf":
            data = convert(data, fmt, ".pdf", folder)
        data, fmt = convert(data, ".pdf", ".eps", folder), ".eps"
    return ext, data, fmt, pages


def prepare(mid, p):
    items = p.get("items")
    require(isinstance(items, list) and 1 <= len(items) <= 40, "Choose 1–40 images")
    # Do not hold the SQLite writer lock while decoding large images.
    with db() as c:
        get(c, mid, "manuscript")
        s = setting(c, "writing." + mid, {})
        role = setting(c, "writing.session." + mid, {}).get("role", "owner")
        require(role in ("owner", "editor"), "This action requires an editor", 403)
        require(
            p.get("head") and p["head"] == s.get("head"),
            "Manuscript changed. Drop again.",
            409,
        )
        require(target(s), "Select a TeX build target first")
        folder = docs.manuscript_folder(c, mid)
        legacy = target(s)["engine"] == "latex"
        blobs = []
        for item in items:
            existing = item.get("source")
            if existing:
                ref = s["files"].get(existing)
                require(ref, "Figure no longer exists", 409)
                name = Path(existing).name
                raw = w.body(c, mid, existing, ref["rev"])
            else:
                name = item["name"]
                require(
                    isinstance(name, str)
                    and name
                    and "/" not in name
                    and "\\" not in name,
                    "Invalid figure name",
                )
                try:
                    raw = base64.b64decode(item["data"], validate=True)
                except (ValueError, TypeError, binascii.Error) as exc:
                    raise AtlasError("Invalid image data") from exc
            ext = Path(name).suffix.lower()
            require(
                ext in docs.FIGURE_FORMATS
                or raw.startswith((PNG, b"\xff\xd8\xff", b"%PDF-")),
                f"Unsupported image format: {ext or name}",
                422,
            )
            require(0 < len(raw) <= LIMIT, "Empty or oversized figure", 413)
            blobs.append((existing, name, raw, ext, item.get("raster")))
    prepared = []
    for existing, name, raw, ext, raster in blobs:
        original_ext, converted, fmt, pages = render(raw, ext, legacy, raster, folder=folder)
        prepared.append((existing, name, raw, original_ext, converted, fmt, pages))
    return prepared


def insert(c, mid, s, p, prepared, author):
    name = p["name"]
    ref = s["files"].get(name)
    require(
        ref
        and ref["id"] == p.get("resource")
        and name.lower().endswith((".tex", ".ltx", ".latex", ".rnw")),
        "Drop images into a TeX source file",
        409,
    )
    text = w.text(c, mid, name, ref)
    at = p["offset"]
    require(isinstance(at, int) and 0 <= at <= len(text), "Invalid insertion point")
    t = target(s)
    cwd = t["cwd"]
    entry = w.name_for(s, t["resource"])
    if re.search(r"\\documentclass\b", text):
        entry = name
    require(
        entry and entry.lower().endswith((".tex", ".ltx", ".latex", ".rnw")),
        "Select a TeX root file",
    )
    main = text if entry == name else w.text(c, mid, entry, s["files"][entry])
    before = re.search(r"(?m)^[ \t]*\\begin\s*\{document\}", main)
    if entry == name and before:
        # A float cannot be placed in the preamble or after the document.
        at = max(at, before.end())
        end = re.search(r"(?m)^[ \t]*\\end\s*\{document\}", main)
        if end:
            at = min(at, end.start())

    taken = {k.casefold(): v["sha"] for k, v in s["files"].items()}
    taken.update({k.casefold(): None for k in s["folders"]})
    outputs = {}

    def store(stem, ext, data):
        digest = sha(data)
        n = 1
        while True:
            path = posixpath.join(
                cwd, "figures", stem + (f"-{n}" if n > 1 else "") + ext
            )
            key = path.casefold()
            if key not in taken:
                taken[key] = digest
                outputs[path] = data
                return path
            if taken[key] == digest and (path in outputs or path in s["files"]):
                return path
            n += 1

    labels = set()
    for n, f in s["files"].items():
        if (
            n.lower().endswith((".tex", ".latex", ".ltx", ".rnw"))
            and f["size"] <= 4_000_000
        ):
            labels.update(
                re.findall(rb"\\label\s*\{([^{}]+)\}", w.body(c, mid, n, f["rev"]))
            )
    blocks, resources = [], []
    for existing, filename, raw, ext, converted, fmt, pages in prepared:
        stem = (
            unicodedata.normalize("NFKD", Path(filename).stem)
            .encode("ascii", "ignore")
            .decode()
        )
        stem = re.sub(r"[^A-Za-z0-9_-]+", "-", stem).strip("-_")[:70] or "figure"
        original = existing or store(stem, ext, raw)
        rel = posixpath.relpath(original, cwd or ".")
        if fmt == ext and re.fullmatch(r"[\w/-]+\.[a-z]+", rel, re.ASCII):
            chosen = original
        else:
            chosen = store(stem, fmt, converted)
        include = posixpath.relpath(chosen, cwd or ".")
        key = "fig:" + Path(include).stem
        label, i = key, 1
        while label.encode() in labels:
            i += 1
            label = key + "-" + str(i)
        labels.add(label.encode())
        page = "page=1," if pages > 1 and fmt == ".pdf" else ""
        blocks.append(
            "\\begin{figure}[htbp]\n    \\centering\n"
            f"    \\includegraphics[{page}width=0.9\\linewidth]{{{include}}}\n"
            "    \\caption{Caption}\n"
            f"    \\label{{{label}}}\n\\end{{figure}}\n"
        )
        resources.append(
            {"original": original, "path": chosen, "label": label, "pages": pages}
        )

    newline = "\r\n" if "\r\n" in text else "\n"
    block = (("\n" if at and text[at - 1] != "\n" else "") + "\n".join(blocks)).replace(
        "\n", newline
    )
    changes = [{"at": at, "text": block}]
    edits = []
    if before:
        preamble = re.sub(r"(?m)(?<!\\)%.*$", "", main[: before.start()])
        if not re.search(
            r"\\(?:usepackage|RequirePackage)\s*(?:\[[^]]*\]\s*)?\{[^{}]*\bgraphicx\b",
            preamble,
        ):
            package = "\\usepackage{graphicx}" + ("\r\n" if "\r\n" in main else "\n")
            pos = before.start()
            if entry == name:
                changes.insert(0, {"at": pos, "text": package})
            else:
                edits.append(
                    {
                        **s["files"][entry],
                        "name": entry,
                        "text": main[:pos] + package + main[pos:],
                    }
                )
    for change in reversed(changes):
        pos = change["at"]
        text = text[:pos] + change["text"] + text[pos:]
    edits.append({**ref, "name": name, "text": text})
    for path, data in outputs.items():
        w.write_bytes(c, mid, s, path, data)
    w.save(c, mid, s, edits, author, "figure")
    return {"changes": changes, "figures": resources}
