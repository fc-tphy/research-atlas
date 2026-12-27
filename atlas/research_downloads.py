"""Downloads with an explicitly selected, identity-checked destination."""

import asyncio
import json
import os
import stat
import time
from pathlib import Path
from urllib.parse import urljoin

import httpx

from . import chat_approval
from . import approval_memory as memory, connectors, desktop, io_wait, research_access, research_locations
from .store import AtlasError, db, dump, require, set_setting, setting, sha, uid

TOOL = "request_file_download"


def identity(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    return [info.st_dev, info.st_ino, info.st_mtime_ns, info.st_size]


def _spec(req):
    return memory.purpose("download", "download", httpx.URL(req["url"]).host + " / " + req["filename"],
                          req["url"], req["filename"])


def _saved_choice(c, request, run):
    grant = memory.lookup(c, _spec(request), memory.conversation(c, run))
    if not grant:
        return None
    dest = Path(grant["path"])
    try:
        if identity(dest.parent)[:2] != grant["directory"] or dest.parent.resolve(strict=True) != dest.parent:
            return None
        # A remembered destination never permits overwriting an existing file.
        candidate, n = dest, 1
        while os.path.lexists(candidate):
            n += 1
            candidate = dest.with_name(f"{dest.stem}_{n}{dest.suffix}")
        return dump(dict(path=str(candidate), directory=grant["directory"], previous=None, consent=grant["id"]))
    except (OSError, TypeError, RuntimeError):
        return None


def choose(ident, scope="once"):
    require(scope in ("once", *memory.SCOPES), "授权范围无效")
    with db() as c:
        row = c.execute(
            """SELECT a.request,r.snapshot,r.conversation FROM approvals a JOIN runs r ON r.id=a.run
               WHERE a.id=? AND a.method=? AND a.decision IS NULL AND r.status IN ('running','waiting')""",
            (ident, TOOL),
        ).fetchone()
        require(row, "此授权请求已结束", 409)
        request = json.loads(row[0])
        snapshot = json.loads(row[1])
        chinese = setting(c, "preferences", {}).get("language") == "zh"
    dest = desktop.choose_destination(
        request["filename"],
        ("仅保存此次下载" if chinese else "Save this download once") if scope == "once"
        else ("保存并记住下载目录" if chinese else "Save and remember folder"),
        source=request["url"],
    )
    decision = "decline"
    if dest is not None:
        require(dest.is_absolute() and not dest.is_symlink(), "请选择普通文件", 400)
        require(not dest.exists() or dest.is_file(), "请选择普通文件", 400)
        parent = dest.parent.resolve(strict=True)
        dest = parent / dest.name
        decision = dump(
            {
                "path": str(dest),
                "directory": identity(parent)[:2],
                "previous": identity(dest),
            }
        )
    with db(True) as c:
        binding = research_locations.snapshot_binding(c, snapshot)
        if dest is not None and (binding.get("module") or not dest.is_relative_to(Path(binding["root"]))):
            grant = research_locations.put(
                c,
                research_locations.owner(snapshot),
                binding,
                dest,
                "write_only",
                "once",
                request=ident,
            )
            # The download owns this grant. Other tool calls cannot consume it.
            set_setting(
                c, research_locations.PREFIX + grant["id"], {**grant, "used": True}
            )
            decision = dump({**json.loads(decision), "grant": grant["id"]})
        if dest is not None and scope in memory.SCOPES:
            choice = json.loads(decision)
            saved = memory.remember(c, _spec(request), row[2], scope, path=str(dest), directory=choice["directory"])
            decision = dump({**choice, "consent": saved["id"]})
        wrote = c.execute(
            """UPDATE approvals SET decision=? WHERE id=? AND method=? AND decision IS NULL
               AND run IN (SELECT id FROM runs WHERE status IN ('running','waiting'))""",
            (decision, ident, TOOL),
        ).rowcount
        require(wrote == 1, "此授权请求已结束", 409)
    return {"selected": dest is not None}


async def transfer(url, output, progress=None):
    async with httpx.AsyncClient(trust_env=False, timeout=None) as client:
        for _ in range(8):
            address, headers, extensions = await asyncio.to_thread(
                connectors.public_target, url
            )
            async with client.stream(
                "GET", address, headers=headers, extensions=extensions
            ) as response:
                if response.is_redirect and response.headers.get("location"):
                    url = urljoin(url, response.headers["location"])
                    continue
                require(response.is_success, f"HTTP {response.status_code}", 502)
                size = response.headers.get("content-length", "")
                total = int(size) if size.isdecimal() and not response.headers.get("content-encoding") else 0
                async for chunk in response.aiter_bytes():
                    output.write(chunk)
                    if progress:
                        progress("download", output.tell(), total)
                return
    raise AtlasError("网页重定向过多", 502)


def save(url, choice, check, *, content=None, progress=None):
    dest = Path(choice["path"])
    from .research_locations import open_directory

    fd = open_directory(dest.parent)
    tmp = ".atlas-" + uid("download")
    try:
        info = os.fstat(fd)
        require(
            [info.st_dev, info.st_ino] == choice["directory"], "保存位置已改变", 409
        )
        with os.fdopen(
            os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=fd), "wb"
        ) as out:
            if content is None:
                io_wait.wait_for_io(lambda: transfer(url, out, progress) if progress else transfer(url, out), check)
            else:
                out.write(content)
            out.flush()
            os.fsync(out.fileno())
            size = out.tell()
        check()
        if choice["previous"] is None:
            os.link(tmp, dest.name, src_dir_fd=fd, dst_dir_fd=fd)
        else:
            stats = os.stat(dest.name, dir_fd=fd, follow_symlinks=False)
            require(
                stat.S_ISREG(stats.st_mode)
                and [stats.st_dev, stats.st_ino, stats.st_mtime_ns, stats.st_size]
                == choice["previous"],
                "保存位置已改变",
                409,
            )
            os.replace(tmp, dest.name, src_dir_fd=fd, dst_dir_fd=fd)
        return {"status": "saved", "filename": dest.name, "bytes": size}
    finally:
        try:
            os.unlink(tmp, dir_fd=fd)
        except FileNotFoundError:
            pass
        os.close(fd)


def execute(snapshot, arguments, call_id, check):
    from .assistant import available, event

    require(TOOL in available(snapshot), "工具超出会话权限", 403)
    url, name = arguments.get("url"), arguments.get("filename")
    require(
        isinstance(name, str)
        and 0 < len(name.encode()) <= 240
        and name not in (".", "..")
        and not any(ch in "/\\" or ord(ch) < 32 for ch in name),
        "文件名无效",
    )
    require(
        isinstance(url, str) and len(url) <= 8192 and url.startswith("https://"),
        "请输入公开 HTTPS 下载地址",
    )
    run = snapshot["run_id"]
    ident = "download_" + sha(dump([run, call_id]).encode())[:32]
    request = {"url": url, "filename": name}
    with db(True) as c:
        check(c)
        research_locations.snapshot_binding(c, snapshot)
        saved = _saved_choice(c, request, run)
        if c.execute(
            "INSERT OR IGNORE INTO approvals VALUES(?,?,?,?,?)",
            (ident, run, TOOL, dump(request), saved),
        ).rowcount and not saved:
            event(c, run, "approval", {"id": ident, "method": TOOL, "request": request})
    while True:
        check()
        with db() as c:
            research_locations.snapshot_binding(c, snapshot)
            row = c.execute(
                "SELECT request,decision FROM approvals WHERE id=? AND run=?",
                (ident, run),
            ).fetchone()
            require(row and json.loads(row[0]) == request, "此授权请求已结束", 409)
            decision = row[1]
        if decision:
            break
        time.sleep(0.3)
        chat_approval.poll(check, ident)
    if decision in ("superseded", "cancelled"):
        return chat_approval.skipped()
    if decision == "decline":
        return {"status": "declined"}
    require(decision.startswith("{"), "此授权请求已结束", 409)
    choice = json.loads(decision)
    if "status" in choice:
        return choice
    with db(True) as c:
        check(c)
        require(
            c.execute(
                "UPDATE approvals SET decision='saving' WHERE id=? AND decision=?",
                (ident, decision),
            ).rowcount,
            "此授权请求已结束",
            409,
        )

    def still_allowed():
        with db() as c:
            check(c)
            research_locations.snapshot_binding(c, snapshot)
            if choice.get("consent"):
                grant = memory.lookup(c, _spec(request), memory.conversation(c, run))
                require(grant.get("id") == choice["consent"], "授权已失效", 403)
            if choice.get("grant"):
                grant = setting(c, research_locations.PREFIX + choice["grant"])
                require(
                    grant
                    and grant["path"] == choice["path"]
                    and research_access.writeable_mode(grant["mode"])
                    and grant["request"] == ident,
                    "此授权请求已结束",
                    403,
                )

    result = {"status": "failed"}
    try:
        from .site_transfers import reporter
        with reporter(run, ident) as progress:
            progress("download")
            def monitor():
                still_allowed()
                progress()
            still_allowed()
            result = save(url, choice, monitor, progress=progress)
        return result
    finally:
        with db(True) as c:
            c.execute(
                "UPDATE approvals SET decision=? WHERE id=? AND decision='saving'",
                (dump(result), ident),
            )
            event(c, run, "tool", {"name": TOOL, "receipt": result})
