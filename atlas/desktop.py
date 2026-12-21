"""Desktop file actions on originals held by the local library."""

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

from . import formats, native_host, theme_style
from .store import AtlasError, data_path, require


def font_families():
    """Enumerate local family names only when the user opens theme details."""
    if native_host.available():
        names = native_host.call("fonts")
        return sorted({name for name in names if theme_style.FAMILY.fullmatch(name)
                       and not name.startswith(".")}, key=str.casefold)
    try:
        if sys.platform == "darwin":
            script = ('ObjC.import("AppKit"); '
                      'JSON.stringify(ObjC.deepUnwrap($.NSFontManager.sharedFontManager.availableFontFamilies))')
            names = json.loads(subprocess.check_output(
                ["/usr/bin/osascript", "-l", "JavaScript", "-e", script],
                text=True, stderr=subprocess.DEVNULL,
            ))
        elif shutil.which("fc-list"):
            names = subprocess.check_output(
                ["fc-list", "--format=%{family[0]}\\n"], text=True, stderr=subprocess.DEVNULL
            ).splitlines()
        else:
            return []
    except (OSError, ValueError, subprocess.SubprocessError):
        return []
    return sorted({name for name in names if theme_style.FAMILY.fullmatch(name)
                   and not name.startswith(".")}, key=str.casefold)


_MAC_SAVE_PANEL = """
ObjC.import("AppKit");
function run(args) {
    const app = $.NSApplication.sharedApplication;
    app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
    app.activateIgnoringOtherApps(true);
    const panel = $.NSSavePanel.savePanel;
    if (args[2]) panel.allowedFileTypes = [args[2]];
    if (args[3]) panel.message = args[3];
    panel.canCreateDirectories = true;
    panel.nameFieldStringValue = args[0];
    panel.title = args[1];
    return JSON.stringify(Number(panel.runModal) === Number($.NSModalResponseOK) ? ObjC.unwrap(panel.URL.path) : null);
}
"""

_TK_SAVE_PANEL = """
import json, sys, tkinter as tk
from tkinter import filedialog
root = tk.Tk()
root.withdraw()
try:
    ext = sys.argv[3]
    selected = filedialog.asksaveasfilename(parent=root, initialfile=sys.argv[1], title=sys.argv[2],
        defaultextension="."+ext if ext else "", filetypes=[("PDF", "*.pdf")] if ext else [],
        confirmoverwrite=True)
    print(json.dumps(selected or None))
finally:
    root.destroy()
"""


def choose_pdf_destination(filename, language):
    title = "将 PDF 另存为…" if language == "zh" else "Save PDF as…"
    return choose_destination(filename, title, extension="pdf")


def choose_destination(filename, title, *, extension="", source=""):
    if native_host.available():
        selected = native_host.call("save", filename=filename, title=title, extension=extension, source=source)
        return Path(selected) if selected else None
    if sys.platform == "darwin":
        command = ["/usr/bin/osascript", "-l", "JavaScript", "-"]
        script = _MAC_SAVE_PANEL
    else:
        # Tk dialogs need the main GUI thread, separate from the web server.
        command = [sys.executable, "-IB", "-"]
        script = _TK_SAVE_PANEL
    try:
        result = subprocess.run([*command, filename, title, extension, source], input=script, capture_output=True,
                                encoding="utf-8", check=True)
        selected = json.loads(result.stdout)
    except (OSError, subprocess.CalledProcessError, ValueError) as exc:
        raise AtlasError("无法打开系统保存窗口", 503) from exc
    return Path(selected) if selected else None


def save_pdf(asset, language):
    require(formats.kind(asset["filename"]) == "pdf", "请选择 PDF 原件", 415)
    source = data_path(asset["rel"])
    require(source.is_file(), "原件已移动，请在资料详情里重新定位", 410)
    filename = Path(asset["filename"].replace("\\", "/")).name
    destination = choose_pdf_destination(filename, language)
    if destination is None:
        return False
    require(destination.is_absolute() and destination.suffix.lower() == ".pdf", "请选择 PDF 文件名")
    require(not destination.resolve().is_relative_to(data_path("assets")), "请选择馆藏原件目录以外的位置")
    temporary = None
    try:
        # Only replace an existing destination after the entire original has been verified and written.
        with source.open("rb") as original, tempfile.NamedTemporaryFile(
            dir=destination.parent, prefix=".atlas-pdf-", delete=False
        ) as output:
            temporary = Path(output.name)
            digest = hashlib.sha256()
            while chunk := original.read(256 * 1024):
                digest.update(chunk)
                output.write(chunk)
            require(digest.hexdigest() == asset["sha"], "原件内容已改变，请重新选择附件", 409)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, destination)
    except OSError as exc:
        raise AtlasError("保存 PDF 失败，请检查目标位置和可用空间", 503) from exc
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
    return True


def open_folder(path):
    """Open a verified directory itself, without selecting its parent."""
    require(path.is_dir(), "Folder unavailable", 404)
    if native_host.available():
        require(native_host.call("folderOpen", path=str(path)), "Could not open folder", 503)
        return True
    opener = ("/usr/bin/open" if sys.platform == "darwin" else
              "explorer.exe" if sys.platform == "win32" else shutil.which("xdg-open"))
    require(opener, "No file manager available", 503)
    try:
        result = subprocess.run([opener, str(path)], stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    except OSError as exc:
        raise AtlasError("Could not open folder", 503) from exc
    require(result.returncode in ((0, 1) if sys.platform == "win32" else (0,)), "Could not open folder", 503)
    return True


def reveal_file(path):
    if native_host.available():
        require(native_host.call("reveal", path=str(path)), "无法在文件夹中显示附件", 503)
        return True
    def launch(args):
        return subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, check=False).returncode

    try:
        if sys.platform == "darwin":
            require(launch(["/usr/bin/open", "-R", str(path)]) == 0, "无法在文件夹中显示附件", 503)
        elif sys.platform == "win32":
            # Explorer handles the request in the running shell and can return 1 on success.
            require(launch(["explorer.exe", "/select," + str(path)]) in (0, 1), "无法在文件夹中显示附件", 503)
        else:
            bus = shutil.which("gdbus")
            if bus and launch([bus, "call", "--session", "--dest", "org.freedesktop.FileManager1",
                               "--object-path", "/org/freedesktop/FileManager1", "--method",
                               "org.freedesktop.FileManager1.ShowItems", json.dumps([path.as_uri()]), ""]) == 0:
                return True
            opener = shutil.which("xdg-open")
            require(opener and launch([opener, str(path.parent)]) == 0, "无法在文件夹中显示附件", 503)
            return False
    except OSError as exc:
        raise AtlasError("无法在文件夹中显示附件", 503) from exc
    return True
