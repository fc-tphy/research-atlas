"""Shared, on-demand file viewer. Resolve identities in their original workspace."""

import base64
import io
import lzma
import os
from pathlib import Path
import stat
import struct
import subprocess
import sys
import tarfile
import tempfile
import zipfile
import zlib
from xml.etree import ElementTree as ET

from fastapi.responses import FileResponse, JSONResponse, Response

from . import file_sharing, native_host
from . import preview_content as preview
from .store import AtlasError, data_path, db, get, require

HEADERS = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}


def local_file(ref):
    kind = ref.get("kind")
    if kind == "writing":
        from . import documents, workspace_files

        with db() as c:
            get(c, ref["id"], "manuscript")
            path = workspace_files.visible_path(documents.manuscript_folder(c, ref["id"]), ref["path"])
        return path, path.name
    if kind == "exploration":
        from . import exploration, exploration_files

        with db() as c:
            project = exploration.project(c, ref["id"])
            s = exploration.owned(c, ref["id"], "source", ref["source"])
            if s.get("local"):
                path = exploration_files.resolve(project, s["file"])
                exploration_files.check_local_source(path, s)
                return path, path.name
            if s["kind"] == "work":
                return file_sharing.asset_file(c, s["asset"])
            return file_sharing.linked_file(c, project, s["id"])
    require(kind in {"asset", "research"}, "Unknown preview location", 404)
    return file_sharing.saved_file(ref)


def quick_look(ref):
    require(native_host.available(), "Quick Look requires the Mac app.", 424)
    path, name = local_file(ref)
    require(path.is_file() and not path.is_symlink(), "File unavailable", 404)
    return native_host.call("quickLook", path=str(path), filename=Path(name).name)


def converted(raw, suffix):
    from .writing_figures import convert

    require(len(raw) <= 64 * preview.LIMIT, "Image too large to preview", 413)
    # A private temporary workspace, never an adjacent file in the user's project.
    root = data_path("runtime/preview-temp")
    root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=root) as scratch:
        pdf = suffix in {".ps", ".eps"}
        output = convert(raw, suffix, ".pdf" if pdf else ".png", Path(scratch))
    return Response(output, media_type="application/pdf" if pdf else "image/png", headers=HEADERS)


def legacy_text(src, suffix, size):
    """Ask macOS for plain text, without opening the document in an editor."""
    from .documents import tex_command

    require(size <= 12 * preview.LIMIT, "Document too large for preview", 413)
    root = data_path("runtime/preview-temp")
    root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=root) as scratch:
        args = ["/usr/bin/textutil", "-format", suffix[1:], "-convert", "txt", "-encoding", "UTF-8",
                "-noload", "-nostore", "-stdin", "-stdout"]
        try:
            job = subprocess.run(
                tex_command(args, Path(scratch), isolate_processes=True), input=src.read(size),
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=12, cwd=scratch,
                env={"HOME": scratch, "TMPDIR": scratch, "PATH": "/usr/bin:/bin"},
            )
        except (OSError, subprocess.TimeoutExpired):
            return {"pages": [], "fallback": "native"}
        if job.returncode or not job.stdout:
            return {"pages": [], "fallback": "native"}
        return preview.plain(job.stdout, len(job.stdout))


def render(ref, media=False):
    path = None
    remote = ref["kind"] == "remote"
    if remote:
        from .remote_ssh import peer_for_view

        peer = peer_for_view(ref["id"], for_chat=False)
        name = ref["path"]
        result = peer.call({"op": "preview", "path": name}, view_id=ref["id"])
        raw = base64.b64decode(result["content"], validate=True)
        size = len(raw)
    else:
        path, name = local_file(ref)
        require(path.is_file() and not path.is_symlink(), "File unavailable", 404)
        size = path.stat().st_size
    suffix = Path(name).suffix.lower()
    if media:
        if suffix in preview.MEDIA:
            mime = preview.MEDIA[suffix]
            if path:
                return FileResponse(path, media_type=mime, headers=HEADERS)
            return Response(raw, media_type=mime, headers=HEADERS)
        require(suffix in preview.RASTER | {".eps", ".ps"}, "Not a supported image", 415)
    with (io.BytesIO(raw) if remote else os.fdopen(
            os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb")) as src:
        if path:
            metadata = os.fstat(src.fileno())
            require(stat.S_ISREG(metadata.st_mode), "File unavailable", 404)
            size = metadata.st_size
        if media:
            return converted(src.read(64 * preview.LIMIT + 1), suffix)
        try:
            if suffix in {".rtf", ".doc"} and sys.platform == "darwin":
                data = legacy_text(src, suffix, size)
            elif suffix in preview.IMAGES and size <= 12 * preview.LIMIT:
                # Never serve an SVG as an executable document on the app origin.
                mime = {".svg": "svg+xml", ".jpg": "jpeg"}.get(suffix, suffix[1:])
                data = {"image": "data:image/" + mime + ";base64," +
                        base64.b64encode(src.read(12 * preview.LIMIT)).decode("ascii")}
            else:
                data = preview.content(name, src, size)
        except (KeyError, ValueError, IndexError, OverflowError, EOFError, RuntimeError, NotImplementedError,
                zipfile.BadZipFile, ET.ParseError, OSError, tarfile.TarError, lzma.LZMAError,
                zlib.error, struct.error, AtlasError) as error:
            data = {"pages": [], "fallback": "limit" if isinstance(error, AtlasError)
                    and error.status == 413 else "invalid"}
    return JSONResponse({**data, "size": size}, headers=HEADERS)
