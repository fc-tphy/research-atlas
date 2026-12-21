"""Conversation history and transferable files for the four workspaces."""

import base64
import binascii
import os
import re
import struct
import tempfile
from pathlib import Path

from .store import (
    NAMES,
    atomic,
    data_dir,
    data_path,
    decoded,
    dump,
    now,
    preferences,
    require,
    set_setting,
    setting,
    sha,
    within,
)


# The editable title may exactly match the placeholder. A deliberate name
# always wins over a draft or the automatic title from the first message.
UNTITLED = """c.title IN ('新会话','New conversation')
    AND NOT EXISTS (SELECT 1 FROM settings WHERE key='chat.named.' || c.id)
    AND NOT EXISTS (SELECT 1 FROM runs WHERE conversation=c.id)"""


def initial_title(c, cid, title=None):
    if title is None:
        return "新会话" if preferences(c)["language"] == "zh" else "New conversation"
    if title in ("新会话", "New conversation"):
        set_setting(c, "chat.named." + cid, True)
    return title


def workspace(name):
    require(name in NAMES, "工作区不存在", 404)
    return name


def folder(name):
    path = data_path("workspace-files/" + workspace(name))
    path.mkdir(parents=True, exist_ok=True)
    return path


def active_folder(c, snapshot, *, write=False):
    """Resolve a bound writing or exploration workspace with its current grants."""
    owner = snapshot.get("workspace_id")
    if not owner:
        return None
    if snapshot["workspace_type"] == "writing":
        from . import documents, project_links

        project_links.manuscript(c, owner, ai=True)
        project_links.check_ai_access(c, owner, write=write)
        require(not write or snapshot.get("manuscript_access") not in ("local", "read"),
                "Manuscript is read-only for this turn", 403)
        return documents.manuscript_folder(c, owner)
    if snapshot["workspace_type"] == "learning" and (
        snapshot.get("exploration") or setting(c, "explore.project." + owner)
    ):
        from . import exploration, exploration_ai

        pid = exploration_ai.guard(c, snapshot)
        return data_dir() / exploration.project(c, pid, ai=True)["dir"]
    return None


def project_path(root, name):
    parts = Path(name).parts
    require(parts and not Path(name).is_absolute() and
            not any(x.startswith(".") and x != ".latexmkrc" for x in parts)
            and all(not root.joinpath(*parts[:i]).is_symlink() for i in range(1, len(parts)+1)),
            "Choose a file inside the open project", 403)
    return within(root, name)


def cli_directory(path):
    if Path(path) == data_path("workspace-files/research"):
        path = data_path("runtime/research-cli-workdir")
        path.mkdir(parents=True, exist_ok=True)
    return path


def file_path(name, relative, *, c=None, snapshot=None):
    require(
        isinstance(relative, str)
        and relative
        and not Path(relative).is_absolute()
        and ".." not in Path(relative).parts,
        "请输入工作区相对路径",
    )
    if relative.startswith("@project/"):
        from . import project_attachments
        from .store import db

        if c is not None:
            return project_attachments.resolve(c, name, relative, snapshot)
        with db() as conn:
            return project_attachments.resolve(conn, name, relative, snapshot)
    base = folder(name)
    # A shared file cannot indirectly expose another conversation's runtime.
    require(
        not any(
            (base / Path(*Path(relative).parts[:i])).is_symlink()
            for i in range(1, len(Path(relative).parts) + 1)
        ),
        "工作区文件不能经符号链接访问",
    )
    path = within(base, relative)
    if name == "research":
        from .research_access import shared_exclusions
        from .store import db
        with db() as c:
            require(not any(path.is_relative_to(root) for root in shared_exclusions(c, base)),
                    "请通过当前课题访问该文件", 403)
    return path


def _mentions_link(text, path):
    """Check complete Markdown destinations before decoding URI escapes."""
    from html import unescape
    from urllib.parse import unquote

    for match in re.finditer(r"(?:\]\(\s*|^ {0,3}\[[^\]\n]+\]:[ \t]*)(?:<([^<>\n]+)>|([^\s<>]+))",
                             text or "", re.M):
        raw = match[1] or match[2]
        if match[2]:
            # The closing delimiter is not part of a bare link. Keep balanced
            # parentheses in names such as "figure(1).png".
            depth = 0
            for token in re.finditer(r"\\.|[()]", raw):
                if token[0] == "(":
                    depth += 1
                elif token[0] == ")":
                    if not depth:
                        raw = raw[:token.start()]
                        break
                    depth -= 1
        dest = unescape(re.sub(r"\\([^\w\s])", r"\1", raw))
        if unquote(re.split(r"[?#]", dest, 1)[0]) == path:
            return True
    return False


def _linked_export(c, snapshot, run, dest, project_file):
    """Resolve local links for a person viewing the reply, never for an AI tool."""
    import hashlib
    import json
    import stat

    from . import research_access, research_locations as locations
    from .store import AtlasError

    binding = locations.snapshot_binding(c, snapshot)
    locations.external(dest, binding)
    grant = locations.eligible(c, locations.owner(snapshot), binding, dest, False, False, "")
    require(grant and grant["scope"] != "once" and grant["mode"] != "none",
            "This file has no current access grant", 403)
    require(dest.resolve() == dest, "The destination changed", 403)
    if research_access.readable(grant["mode"]):
        require(dest.is_file(), "Linked file not found", 404)
        return dest

    # A write-only export is not a readable location. Only a specific output
    # approved for this turn can identify an identical, readable project file.
    approval = c.execute(
        """SELECT request FROM approvals WHERE id=? AND run=? AND method=? AND decision=?""",
        (grant.get("request"), run, locations.TOOL, grant["id"]),
    ).fetchone()
    request = json.loads(approval[0]) if approval else {}
    require(not grant["directory"] and request.get("action") in ("write", "download")
            and request.get("path") == str(dest), "This export is not readable", 403)

    def digest(path, size):
        parent = locations.open_directory(path.parent)
        try:
            fd = os.open(path.name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=parent)
        finally:
            os.close(parent)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(fd)
            require(stat.S_ISREG(info.st_mode) and info.st_size == size, "File changed", 409)
            return hashlib.file_digest(stream, "sha256").digest()

    # Previous releases recorded project outputs in the file listing, without
    # mapping them to the user's chosen export name. Never guess by name or
    # size, scan other folders, or send bytes from a write-only destination.
    require(dest.is_file(), "Linked file not found", 404)
    size = dest.stat().st_size
    rows = c.execute(
        """SELECT data FROM events WHERE run=? AND type='tool'
           AND json_extract(data,'$.name')='list_workspace_files' ORDER BY cursor DESC""", (run,))
    seen = set()
    fingerprint = None
    for row in rows:
        for item in (json.loads(row[0]).get("receipt") or {}).get("items", []):
            name = item.get("path")
            if not name or name in seen or item.get("directory") or item.get("bytes") != size:
                continue
            seen.add(name)
            if Path(name).suffix.lower() != dest.suffix.lower():
                continue
            try:
                source = project_file(name)
                source_hash = digest(source, size)
            except (OSError, AtlasError):
                continue
            if fingerprint is None:
                fingerprint = digest(dest, size)
            if source_hash == fingerprint:
                return source
    raise AtlasError("No matching project copy is available for this export", 409)


def linked_file(c, module, cid, run, path):
    """Resolve an assistant link in its original workspace, never the currently active one."""
    import json

    from . import chat_transcript, project_attachments

    chat(c, module, cid)
    row = c.execute("SELECT snapshot,answer FROM runs WHERE id=? AND conversation=?", (run, cid)).fetchone()
    require(row, "Message not found", 404)
    s = json.loads(row[0])
    require(s.get("module_chat") and not s.get("analysis_only") and s["workspace_type"] == module,
            "Message not available in this workspace", 403)
    dest = Path(path)
    require(0 < len(path) <= 4096 and dest.parts and ".." not in dest.parts
            and "\\" not in path and not any(ord(ch) < 32 for ch in path), "Invalid file link", 403)

    # A user attachment is a link in its own right, even if the model never
    # mentions it. Check the stored turn, not the currently active project.
    if (path in s.get("workspace_files", []) or path in s.get("initial_workspace_files", [])
            or any(path in json.loads(t[0]).get("workspace_files", []) for t in
                   c.execute("SELECT payload FROM turn_steers WHERE run=?", (run,)))):
        return file_path(module, path, c=c, snapshot=s)

    # A steer can leave earlier visible links outside of the final answer.
    if not _mentions_link(row[1], path):
        cuts = [(r[0], json.loads(r[1]).get("after_cursor"), r[2]) for r in c.execute(
            "SELECT id,payload,created FROM turn_steers WHERE run=? ORDER BY rowid", (run,))]
        require(any(_mentions_link(part.get("text"), path)
                    for part in chat_transcript.timeline(c, run, cuts, row[1] or "")),
                "This file was not linked in the message", 404)

    if path.startswith(project_attachments.PREFIX):
        require(path in s.get("workspace_files", []), "Unknown project attachment", 404)
        return project_attachments.resolve(c, module, path, s)
    owner = s.get("workspace_id")
    bound = owner and (module == "writing" or (module == "research" and s.get("research_folder"))
                       or (module == "learning" and (s.get("exploration") or setting(c, "explore.project." + owner))))
    # This is a user opening an existing reply, not an active model tool call.
    # Recheck the project identity, current permissions, and symlinks on each GET.
    if bound:
        root, _ = project_attachments.directory(c, module, owner, s)
    else:
        root = folder(module)

    def project_file(rel):
        file = project_path(root, rel)
        if bound:
            project_attachments.check(c, module, owner, rel)
        else:
            file = file_path(module, rel, c=c, snapshot=s)
        require(file.is_file(), "File not found", 404)
        return file

    if dest.is_absolute():
        if not dest.is_relative_to(root):
            return _linked_export(c, s, run, dest, project_file)
        dest = dest.relative_to(root)
    return project_file(dest.as_posix())


def upload_file(name, filename, raw, *, scope=""):
    require(
        isinstance(filename, str)
        and 0 < len(filename) <= 240
        and Path(filename).name == filename
        and not filename.startswith(".")
        and not re.search(r"[\x00-\x1f]", filename),
        "附件名称无效",
    )
    require(len(raw) <= 48 * 1024 * 1024, "单个附件最多 48 MiB")
    if scope and name in ("writing", "research", "learning"):
        from . import project_attachments
        from .store import db

        with db(True) as c:
            if name != "learning" or setting(c, "explore.project." + str(scope)):
                return project_attachments.upload(c, name, scope, filename, raw)
    base = Path(filename)
    with tempfile.NamedTemporaryFile(dir=folder(name), prefix=".upload-") as temp:
        temp.write(raw)
        temp.flush()
        for n in range(1000):
            label = filename if n == 0 else f"{base.stem} ({n}){base.suffix}"
            dest = file_path(name, label)
            try:
                os.link(temp.name, dest)
            except FileExistsError:
                continue
            return {"name": label, "bytes": len(raw)}
    require(False, "同名附件过多，请更换文件名")


def freeze_images(name, files, *, c=None, snapshot=None):
    """Only images explicitly attached to this turn become model inputs."""
    images = []
    extensions = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".apng"}
    for relative in dict.fromkeys(files):
        if Path(relative).suffix.lower() not in extensions:
            continue
        source = file_path(name, relative, c=c, snapshot=snapshot)
        require(source.stat().st_size <= 48 * 1024 * 1024, "图像附件最多 48 MiB")
        raw = source.read_bytes()
        if raw.startswith(b"\x89PNG\r\n\x1a\n"):
            ext = "png"
        elif raw.startswith(b"\xff\xd8\xff"):
            ext = "jpg"
        elif raw.startswith((b"GIF87a", b"GIF89a")):
            ext = "gif"
        elif raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
            ext = "webp"
        else:
            continue
        digest = sha(raw)
        dest = data_path(f"runtime/chat-images/{digest}.{ext}")
        if not relative.startswith("@project/") and not dest.exists():
            atomic(dest, raw)
        images.append({"name": relative, "sha256": digest, "format": ext})
    return images


def image_dimensions(raw):
    """Read dimensions for image budgeting without decoding or retaining a second image."""
    if raw.startswith(b"\x89PNG\r\n\x1a\n") and len(raw) >= 24 and raw[12:16] == b"IHDR":
        return struct.unpack(">II", raw[16:24])
    if raw.startswith((b"GIF87a",b"GIF89a")) and len(raw) >= 10:
        return struct.unpack("<HH", raw[6:10])
    if raw.startswith(b"RIFF") and raw[8:12] == b"WEBP" and len(raw) >= 30:
        if raw[12:16] == b"VP8X" and not raw[20] & 2:
            return tuple(1 + int.from_bytes(raw[i:i+3], "little") for i in (24, 27))
        if raw[12:16] == b"VP8 " and raw[23:26] == b"\x9d\x01\x2a":
            return tuple(n & 16383 for n in struct.unpack("<HH", raw[26:30]))
        if raw[12:16] == b"VP8L" and raw[20] == 47:
            value = int.from_bytes(raw[21:25], "little")
            return (value & 16383) + 1, ((value >> 14) & 16383) + 1
    if raw.startswith(b"\xff\xd8"):
        cursor = 2
        while cursor + 9 <= len(raw) and raw[cursor] == 255:
            kind = raw[cursor + 1]
            if kind in (192, 193, 194):
                height, width = struct.unpack(">HH", raw[cursor + 5:cursor + 9])
                return width, height
            length = int.from_bytes(raw[cursor + 2:cursor + 4], "big")
            if length < 2 or kind == 218:
                break
            cursor += length + 2


def reference_frames(c, snapshot):
    """Only explicit attachments from the current turn go to a vision transport."""
    frames = []
    for index, image in enumerate(snapshot.get("workspace_images", []), 1):
        path = file_path(snapshot["workspace_type"], image["name"], c=c, snapshot=snapshot)
        require(path.is_file() and path.stat().st_size <= 48 * 1024**2, "图片已移动，请重新附上", 404)
        if path.stat().st_size > 4 * 1024**2:
            continue
        raw = path.read_bytes()
        require(sha(raw) == image["sha256"], "图片已改变，请重新附上", 409)
        mime = {"jpg":"image/jpeg", "png":"image/png", "webp":"image/webp", "gif":"image/gif"}[image["format"]]
        size = image_dimensions(raw)
        if size and min(size) > 0 and max(size) <= 4096 and len(raw) <= 4 * 1024**2:
            frames.append((index, raw, mime, size))
    return frames


def selection_path(run, index=0):
    # Keep the original name for older turns. Indexes are assigned locally.
    name = "selection.png" if not index else f"selection-{index}.png"
    return data_path(f"runtime/turns/{run}/{name}")


def selection_images(snapshot, run=None):
    """Yield paths and individual image metadata in the user's attachment order."""
    if not snapshot.get("visual"):
        return
    first = dict(snapshot["visual"])
    rest = first.pop("more", [])
    for index, pic in enumerate([first, *rest]):
        yield selection_path(run or snapshot["run_id"], index), pic


def selection_png(data):
    require(
        isinstance(data, str) and data.startswith("data:image/png;base64,")
        and len(data) < 1_400_000,
        "选区图像无效或过大",
    )
    try:
        raw = base64.b64decode(data.split(",", 1)[1], validate=True)
    except (binascii.Error, ValueError):
        require(False, "选区图像无效或过大")
    require(
        len(raw) > 32 and raw.startswith(b"\x89PNG\r\n\x1a\n") and raw[12:16] == b"IHDR"
        and all(0 < n <= 1200 for n in struct.unpack(">II", raw[16:24])),
        "选区 PNG 尺寸无效",
    )
    return raw


def image_input(name, image, *, snapshot=None):
    if image["name"].startswith("@project/"):
        # Revalidate the same bytes in the selected folder, including for steers.
        return file_path(name, image["name"], snapshot=snapshot)
    dest = data_path("runtime/chat-images/" + image["sha256"] + "." + image["format"])
    if not dest.is_file():
        source = file_path(name, image["name"])
        require(source.is_file(), "图片已移动，请重新附上")
        raw = source.read_bytes()
        require(sha(raw) == image["sha256"], "图片已改变，请重新附上")
        atomic(dest, raw)
    return dest


VISIBLE = """NOT EXISTS (SELECT 1 FROM runs hidden WHERE hidden.conversation=c.id
    AND json_extract(hidden.snapshot,'$.analysis_only')=1)"""


def chat(c, name, cid):
    workspace(name)
    row = c.execute(
        f"SELECT c.*, ({UNTITLED}) AS untitled FROM conversations c WHERE c.workspace=? AND c.id=? AND {VISIBLE}",
        (name, cid),
    ).fetchone()
    require(row, "此对话不在当前模块", 404)
    return row


def history(c, name, search="", archived=False, offset=0):
    workspace(name)
    title = f"""CASE WHEN {UNTITLED}
        THEN COALESCE(NULLIF(substr(json_extract(st.draft,'$.text'),1,40),''),c.title)
        ELSE c.title END"""
    query = f"""SELECT c.id,{title} title,COALESCE(st.archived,0) archived,
          max(c.created,coalesce(st.updated,0),coalesce((SELECT max(r.created) FROM runs r WHERE r.conversation=c.id),0)) updated,
          (SELECT status FROM runs r WHERE r.conversation=c.id ORDER BY created DESC LIMIT 1) status
       FROM conversations c LEFT JOIN chat_state st ON st.conversation=c.id
       WHERE c.workspace=? AND coalesce(st.archived,0)=? AND {VISIBLE}
       AND instr(lower({title}),lower(?))>0
       ORDER BY updated DESC,c.id LIMIT 51 OFFSET ?"""
    rows = [
        dict(r)
        for r in c.execute(query, (name, int(archived), search[:300], max(0, offset)))
    ]
    return {
        "items": rows[:50],
        "next": offset + 50 if len(rows) > 50 else None,
        "active": setting(c, "chat.active." + name, ""),
    }


def state(c, name, cid):
    cv = chat(c, name, cid)
    d = decoded(
        c.execute("SELECT * FROM chat_state WHERE conversation=?", (cid,)).fetchone(),
        "draft",
    )
    return {
        "id": cid,
        "title": cv["title"],
        "untitled": bool(cv["untitled"]),
        "draft": d["draft"] if d else {},
        "rev": d["rev"] if d else 0,
        "archived": bool(d and d["archived"]),
    }


def delete_chat(c, name, cid):
    from . import connection_usage, jobs, journal

    chat(c, name, cid)
    if setting(c, "chat.companion") == cid:
        require(not c.execute(
            "SELECT 1 FROM runs WHERE conversation=? AND status IN ('queued','running','waiting')", (cid,)
        ).fetchone(), "此会话已有进行中的任务", 409)
        c.execute("DELETE FROM settings WHERE key='chat.companion'")
    connection_usage.preserve_before_delete(c, cid)
    turns = "SELECT id FROM runs WHERE conversation=?"
    agent_jobs = f"""SELECT id FROM jobs
        WHERE kind='agent' AND json_extract(payload,'$.run') IN ({turns})"""
    active_jobs = c.execute(
        agent_jobs + " AND status IN ('queued','running')", (cid,)
    ).fetchall()
    for (job_id,) in active_jobs:
        jobs.cancel(c, job_id)

    # Turn crops are private to the conversation. Workspace uploads and library originals are shared.
    crops = c.execute(
        f"""SELECT id FROM runs WHERE conversation=? AND json_type(snapshot,'$.visual')='object'
            UNION SELECT json_extract(payload,'$.context.run_id') FROM turn_steers
            WHERE run IN ({turns}) AND json_type(payload,'$.context.visual')='object'""",
        (cid, cid),
    )
    for (run,) in crops:
        folder = selection_path(run).parent
        for path in folder.glob("selection*.png"):
            if re.fullmatch(r"selection(?:-[0-9]+)?\.png", path.name) and path.is_file() and not path.is_symlink():
                journal.replace(c, path, None)

    # Unsaved theme renders belong to this conversation. Saved sets retain a
    # content-addressed copy in the library, without relying on the chat folder.
    for (run,) in c.execute(
        "SELECT id FROM runs WHERE conversation=? AND json_extract(snapshot,'$.theme_design.generated')=1",
        (cid,),
    ):
        for path in data_path("runtime/turns/" + run).glob("theme*"):
            if (re.fullmatch(r"theme(?:-[a-f0-9]{64})?\.(png|jpg|webp|gif)", path.name)
                    and not path.is_symlink() and path.is_file()):
                journal.replace(c, path, None)

    # Client retries must not return an old draft or frozen turn from the HTTP response cache.
    c.execute(
        f"""DELETE FROM receipts WHERE key GLOB 'http:*' AND json_extract(result,'$.body.id') IN (
            SELECT ? UNION ALL {turns}
            UNION ALL SELECT id FROM turn_steers WHERE run IN ({turns})
            UNION ALL {agent_jobs})""",
        (cid, cid, cid, cid),
    )
    c.execute(
        f"DELETE FROM receipts WHERE key GLOB 'run_*:*' AND substr(key,1,instr(key,':')-1) IN ({turns})",
        (cid,),
    )
    c.execute(f"DELETE FROM chat_jobs WHERE job IN ({agent_jobs})", (cid,))
    c.execute(f"DELETE FROM jobs WHERE id IN ({agent_jobs})", (cid,))
    for table in ("turn_steers", "approvals", "events"):
        c.execute(f"DELETE FROM {table} WHERE run IN ({turns})", (cid,))
    from . import approval_memory, research_locations
    approval_memory.forget(c, conversation=cid)
    c.execute("DELETE FROM settings WHERE key GLOB ? AND json_extract(value,'$.conversation')=?",
              (research_locations.PREFIX + "*", cid))
    c.execute("DELETE FROM runs WHERE conversation=?", (cid,))
    c.execute("DELETE FROM reader_threads WHERE conversation=?", (cid,))
    c.execute("DELETE FROM settings WHERE key=?", ("chat.named." + cid,))
    c.execute("DELETE FROM chat_state WHERE conversation=?", (cid,))
    c.execute("DELETE FROM conversations WHERE id=?", (cid,))
    if setting(c, "chat.active." + name, "") == cid:
        set_setting(c, "chat.active." + name, "")
    return {"deleted": cid}


def edit_chat(c, name, cid, p):
    st = state(c, name, cid)
    c.execute(
        "INSERT OR IGNORE INTO chat_state(conversation,updated) VALUES(?,?)",
        (cid, now()),
    )
    if "title" in p:
        title = str(p["title"]).strip()
        require(0 < len(title) <= 160, "请输入对话名称")
        c.execute("UPDATE conversations SET title=? WHERE id=?", (initial_title(c, cid, title), cid))
    if "archived" in p:
        c.execute(
            "UPDATE chat_state SET archived=?,updated=? WHERE conversation=?",
            (int(bool(p["archived"])), now(), cid),
        )
        if p["archived"] and setting(c, "chat.active." + name, "") == cid:
            set_setting(c, "chat.active." + name, "")
    if p.get("select"):
        require(not p.get("archived", st["archived"]), "请先恢复对话")
        set_setting(c, "chat.active." + name, cid)
    if "draft" in p:
        draft = p["draft"]
        require(isinstance(draft, dict), "草稿过长")
        packed = dump(draft)
        clips = draft.get("clips", [])
        require(isinstance(clips, list) and len(clips) <= 100, "选区来源过多")
        image_bytes = 0
        for clip in [draft.get("clip"), draft.get("selection"), *clips]:
            if isinstance(clip, dict) and clip.get("image") is not None:
                selection_png(clip["image"])
                image_bytes += len(clip["image"])
        require(len(packed) - image_bytes <= 150000, "草稿过长")
        revision = c.execute(
            "UPDATE chat_state SET draft=?,rev=rev+1,updated=? WHERE conversation=? AND rev=?",
            (packed, now(), cid, p.get("rev")),
        ).rowcount
        require(revision, "另一窗口已保存不同草稿，本窗口的文字保留在本地", 409)
    return state(c, name, cid)
