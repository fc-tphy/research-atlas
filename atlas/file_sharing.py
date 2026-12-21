"""Share saved files from the local UI. Never accept a host path or a recipient."""

import contextlib
import json
import mimetypes
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading

from . import catalog, documents, library, native_host, project_outputs
from .store import ROOT, AtlasError, data_path, db, get, preferences, require, sha


def asset_file(c, aid):
    original = library.asset(c, aid)
    get(c, original["work"], "work")
    return library.verified_asset_path(original), original["filename"]


def linked_file(c, project, sid):
    """Match the exact version behind a link in Explore before handing it off."""
    from . import exploration, exploration_files, research_space

    source = exploration.owned(c, project["id"], "source", sid)
    kind = source["kind"]
    if kind == "note":
        note = exploration.find(c, "note", source["note"])
        other = exploration.project(c, note["project"])
        path = exploration_files.resolve(other, note["name"])
    elif kind == "research":
        path = research_space.path_for(c, source["owner"], source["path"])
        require(path.is_file() and path.stat().st_nlink == 1, "文件不存在", 404)
    elif kind == "writing":
        get(c, source["owner"], "manuscript")
        path = documents.filepath(c, source["owner"], source["path"])
    else:
        require(source.get("file") and not source.get("local"), "请选择文件")
        path = exploration_files.resolve(project, source["file"], attachment=True)
    expected = source.get("sha") or source.get("version")
    require(path.is_file() and project_outputs.digest(path) == expected,
            "附件已移动或内容已改变", 409)
    return path, source.get("filename") or path.name


def resolve(c, ref):
    kind, owner, name = ref.get("kind"), ref.get("id"), ref.get("path", "")
    require(isinstance(owner, str) and owner and isinstance(name, str), "请选择文件")
    if kind == "asset":
        return asset_file(c, owner)
    if kind == "build":
        return project_outputs.build_pdf(c, owner)
    if kind == "research":
        from . import research_access, research_space

        binding = research_space.binding(c, owner)
        research_access.check_folder(binding, ref.get("folder_key") or "")
        path = research_space.path_for(c, owner, name)
    elif kind == "writing":
        get(c, owner, "manuscript")
        path = (project_outputs.file if ref.get("output") else documents.filepath)(
            c, owner, name
        )
    elif kind == "exploration":
        from . import exploration, exploration_files

        project = exploration.project(c, owner)
        if ref.get("source"):
            return linked_file(c, project, ref["source"])
        path = exploration_files.resolve(project, name)
    else:
        raise AtlasError("请选择文件")
    return path, path.name


def attachment_choices(works):
    """Resolve the entire selection in one request, including off-screen rows."""
    require(isinstance(works, list) and works, "请选择文件")
    groups = []
    with db() as c:
        for ref in works:
            require(isinstance(ref, dict) and isinstance(ref.get("id"), str), "请选择文件")
            wid = ref["id"]
            result = catalog.resolver(c, wid, node_id=ref.get("node"))
            choices = [{k: a[k] for k in ("id", "filename", "label")}
                       for a in result["choices"] if a["readable"]]
            groups.append({
                "title": c.execute("SELECT title FROM objects WHERE id=?", (wid,)).fetchone()[0],
                "choices": choices,
                "preferred": (result["asset"] or {}).get("id"),
            })
    return groups


def _saved_file(c, ref):
    require(isinstance(ref, dict), "请选择文件")
    path, name = resolve(c, ref)
    require(path.is_file() and not path.is_symlink(), "文件不存在", 404)
    name = Path(name.replace("\\", "/")).name
    require(name and name not in (".", "..") and all(ord(ch) >= 32 for ch in name),
            "文件名无效")
    return path, name


def saved_files(refs):
    require(isinstance(refs, list) and refs, "请选择文件")
    # Validate every item before staging any copies or presenting the picker.
    with db() as c:
        return [_saved_file(c, ref) for ref in refs]


def saved_file(ref):
    return saved_files([ref])[0]


def _picker():
    """Compile the small AppKit bridge once per source revision, as for Vision."""
    if sys.platform != "darwin":
        return None
    if binary := native_host.binary("share"):
        return binary, dict(os.environ)
    cache = ROOT / ".runtime" / "share"
    source = Path(__file__).with_name("share_picker.m")
    try:
        cache.mkdir(parents=True, exist_ok=True)
        binary = cache / ("picker-" + sha(source.read_bytes())[:16])
        env = {**os.environ, "TMPDIR": str(cache), "CFFIXED_USER_HOME": str(cache),
               "XDG_CACHE_HOME": str(cache)}
        if not binary.is_file():
            # App instances for different libraries may start concurrently.
            if not Path("/usr/bin/clang").is_file():
                return None
            with tempfile.TemporaryDirectory(dir=cache) as build:
                output = Path(build) / "share"
                subprocess.run(
                    ["/usr/bin/clang", "-fobjc-arc", "-fblocks",
                     "-fmodules-cache-path=" + str(cache / "modules"), "-framework",
                     "AppKit", "-framework", "UniformTypeIdentifiers", str(source), "-o", str(output)], env=env, check=True,
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                )
                output.replace(binary)
        return binary, env
    except (OSError, subprocess.CalledProcessError):
        return None


@contextlib.contextmanager
def named_file(path, name):
    if path.name == name:
        yield path
        return
    # Library originals are content-addressed. Never rename or hard-link them.
    root = data_path("runtime/sharing")
    root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=root) as directory:
        target = Path(directory) / name
        shutil.copyfile(path, target)
        yield target


_showing = threading.Lock()


def _release_when_done(reader, staged):
    """The native watcher closes its pipe when a copied or opened file is released."""
    with staged:
        reader.read(1)


def _watch_copy(binary, env, result, staged):
    with staged:
        subprocess.run([str(binary), result["watch"], str(result["owner"])], env=env,
                       stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)


def _handoff(binary, env, files):
    with db() as c:
        language = preferences(c)["language"]
    env = {**env, "ATLAS_SHARE_LANGUAGE": language}
    env.pop("ATLAS_STAGED_SHARE", None)
    with contextlib.ExitStack() as stack:
        paths = [str(stack.enter_context(named_file(path, name)))
                 for path, (name, _) in files.items()]
        if native_host.available():
            temporary = any(path.name != name for path, (name, _) in files.items())
            result = native_host.call("share", paths=paths, language=language, temporary=temporary)
            if result["code"] == 5 and temporary:
                require(result.get("watch") in ("--clipboard", "--application") and
                        isinstance(result.get("owner"), int), "Invalid sharing response", 503)
                staged = stack.pop_all()
                try:
                    threading.Thread(target=_watch_copy, args=(binary, env, result, staged),
                                     name="desktop-share-release", daemon=True).start()
                except BaseException:
                    staged.close()
                    raise
                return 0
            return result["code"]
        args = [str(binary)]
        request = json.dumps(paths).encode()
        # Directly named project files need no temporary storage or watcher.
        if all(path.name == name for path, (name, _) in files.items()):
            try:
                return subprocess.run(args, input=request, env=env).returncode
            except OSError:
                return 3
        env["ATLAS_STAGED_SHARE"] = "1"
        r, w = os.pipe()
        reader = stack.enter_context(os.fdopen(r, "rb"))
        with os.fdopen(w, "wb") as writer:
            try:
                code = subprocess.run(args, input=request, env=env, stdout=writer).returncode
            except OSError:
                return 3
        if code == 5:
            # Never block the UI, the picker lock, or a database transaction on a paste.
            staged = stack.pop_all()
            try:
                threading.Thread(target=_release_when_done, args=(reader, staged),
                                 name="share-file-release", daemon=True).start()
            except BaseException:
                staged.close()
                raise
            return 0
        return code


def show(files):
    """Hand all items to one picker and retain names while a recipient needs them."""
    unique = {}
    for i, (path, name) in enumerate(files):
        unique.setdefault(path, (name, i))
    require(unique, "请选择文件")
    require(_showing.acquire(blocking=False), "请先关闭已打开的分享菜单", 409)
    try:
        picker = _picker()
        if picker:
            code = _handoff(*picker, unique)
            if code in (0, 2):
                return {"status": "shared" if code == 0 else "cancelled"}
            require(code != 6, "所选应用无法打开这些文件，请选择其他应用", 409)
            require(code != 7, "无法复制文件，请重试", 409)
            require(code == 3, "系统分享未能完成", 502)
        info = [{"index": i, "name": name,
                 "type": mimetypes.guess_type(name)[0] or "application/octet-stream"}
                for name, i in unique.values()]
        if len(files) == 1:
            return {"status": "browser", "name": info[0]["name"], "type": info[0]["type"]}
        return {"status": "browser", "files": info}
    except OSError as exc:
        raise AtlasError("无法准备分享文件", 409) from exc
    finally:
        _showing.release()
