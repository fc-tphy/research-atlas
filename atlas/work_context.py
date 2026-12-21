"""Read project activity through the same folder and path grants as the explorer."""

import json
from itertools import islice
from pathlib import Path

from . import ai_permissions, live_context as live, research_access as access, research_kernels as kernels, research_space as space
from .store import AtlasError, dump, require, sha


def _visible(binding, name):
    try:
        return isinstance(name, str) and access.readable(access.effective(access.policy(binding), name))
    except AtlasError:
        return False


def _file(c, pid, binding, path):
    if not path or not _visible(binding, path):
        return False
    try:
        return space.path_for(c, pid, path).is_file()
    except (AtlasError, OSError):
        return False


def capture(c, pid, run, raw, folder, drafts):
    """Only a version goes into the chat record. Draft text stays in memory."""
    state = raw.get("project_state")
    if not isinstance(state, dict) or raw.get("editor_folder") != folder:
        return None
    binding = space.binding(c, pid)
    if folder != access.folder_key(binding):
        return None
    tabs = []
    for entry in state.get("tabs") or []:
        if not isinstance(entry, dict):
            continue
        path = entry.get("path")
        paper = entry.get("paper")
        if _file(c, pid, binding, path):
            tab = {"path": path}
            if drafts and isinstance(entry.get("text"), str) and not access.is_run_snapshot(path):
                tab["text"] = entry["text"]
        elif isinstance(paper, str) and space.owns_paper(c, {"workspace_id": pid}, paper):
            tab = {"paper": paper}
        else:
            continue
        for field in ("pane", "cell", "line", "column"):
            if type(entry.get(field)) is int and 0 <= entry[field] < 2**31:
                tab[field] = entry[field]
        tabs.append(tab)
    result = {"tabs": tabs}
    if type(state.get("active_pane")) is int:
        result["active_pane"] = state["active_pane"]
    if state.get("panel") in ("run", "terminal"):
        result["panel"] = state["panel"]
    for field in ("selected", "expanded"):
        paths = state.get(field)
        if isinstance(paths, list):
            result[field] = [name for name in paths if _visible(binding, name)]
    encoded = dump(result).encode()
    if len(encoded) > live.MAX_BYTES // 2:
        for tab in tabs:
            tab.pop("text", None)
        result["drafts_truncated"] = True
        encoded = dump(result).encode()
    return live._put(run, "work", encoded)


def _tabs(c, pid, binding, screen, run, target=""):
    current = screen.get("file", {}).get("path")
    version = screen["live"].get("work_version")
    data = {}
    if version:
        try:
            data = json.loads(live._get(run, "work", version))
        except AtlasError:
            data["refresh_needed"] = True
    tabs = []
    can_read = ai_permissions.defaults(c)["share_editor"]
    for tab in data.pop("tabs", []):
        if "paper" in tab:
            if space.owns_paper(c, {"workspace_id": pid}, tab["paper"]):
                tabs.append(tab)
            continue
        path = tab["path"]
        if not _file(c, pid, binding, path):
            continue
        text = tab.pop("text", None)
        if can_read and text is not None:
            key = sha((run + "/" + path).encode())[:24]
            if key == target:
                return path, text
            tab.update(unsaved=True, characters=len(text), draft="current-screen:draft:" + key)
        if path == current and "editor" in screen["live"]:
            tab.update(unsaved=True, characters=screen["live"]["characters"], draft="current-screen:editor")
        tabs.append(tab)
    require(not target, "草稿已保存、关闭或权限已更改", 409)
    for field in ("selected", "expanded"):
        data[field] = [name for name in data.get(field, []) if _visible(binding, name)]
    return {**data, "active_file": current, "tabs": tabs}


def _sessions(c, pid, binding, run):
    folder = access.folder_key(binding)
    for path, token, info in kernels.inspectable(c, pid, folder, binding):
        key = sha((run + "/" + token).encode())[:24]
        yield key, token, {**info, "variables": "current-screen:kernel:" + key + ":variables"}


def _jobs(c, pid, binding, path="", job=""):
    rows = c.execute("""
        SELECT id,status,stage,progress,created,updated,
            json_extract(payload,'$.name') AS file,json_extract(payload,'$.run') AS run,
            json_extract(payload,'$.editor_cell') AS cell,json_extract(result,'$.resources') AS usage
        FROM jobs WHERE scope=? AND kind='research_run' AND json_extract(payload,'$.folder')=?
            AND (?='' OR json_extract(payload,'$.name')=?) AND (?='' OR id=?)
        ORDER BY CASE WHEN status='running' THEN 0 WHEN status='queued' THEN 1 ELSE 2 END, rowid DESC
    """, (pid, sha(binding["root"].encode()), path, path, job, job))
    for item in space.existing_runs(Path(binding["root"]), rows):
        if _visible(binding, item["file"]) and _visible(binding, "runs/" + item["run"] + "/run.json"):
            row = dict(item)
            usage = row.pop("usage")
            if usage:
                row["resources"] = json.loads(usage)
            row["details"] = "current-screen:run:" + row["id"]
            yield row


def _output(c, pid, binding, row, offset):
    from . import research_api

    area = "runs/" + row["run"] + "/"
    # Read only paths allowed by the user's live file rules, including the
    # individual output files and cell preview files in the run archive.
    def readable(name):
        return _visible(binding, area + name)

    result = dict(row)
    text = []
    for name in ("stdout.txt", "stderr.txt"):
        if readable(name):
            path = space.path_for(c, pid, area + name)
            if path.is_file():
                with path.open("rb") as stream:
                    stream.seek(max(0, path.stat().st_size - 32000))
                    value = stream.read().decode("utf-8", "replace")
                if value:
                    text.append(name + "\n" + value)
    if readable("stderr.txt"):
        error = c.execute("SELECT error FROM jobs WHERE id=?", (row["id"],)).fetchone()[0]
        if error:
            result["error"] = live.redact(error)
    manifest = json.loads(space.path_for(c, pid, area + "run.json").read_bytes())
    result["files"] = [p for p in manifest.get("outputs", []) if isinstance(p, str)
                       and p.startswith(area) and _file(c, pid, binding, p)]

    def cell(index, outputs):
        chunks = []
        for output in outputs:
            if not isinstance(output, dict):
                continue
            data = output.get("data") or {}
            value = output.get("text") or data.get("text/plain") or data.get("text/latex") or output.get("traceback")
            if isinstance(value, list):
                value = "".join(x for x in value if isinstance(x, str))
            if value:
                chunks.append(str(value))
            if any(key.startswith("image/") for key in data):
                chunks.append("[figure]")
        if chunks:
            text.append("Cell " + str(index + 1) + "\n" + "\n".join(chunks))

    if row["status"] == "running" and readable("tmp/editor-progress.json"):
        # Do not read a cell preview until its path has been checked.
        state = research_api.notebook_progress(c, pid, row["run"], outputs=False)
        if state:
            result["active_cell"] = state["active"]
            for m in manifest.get("execution", {}).get("cells", []):
                name = f"tmp/editor-cell-{m['snapshot']}.json"
                version = state["versions"].get(str(m["snapshot"]))
                if version is not None and readable(name):
                    path = space.path_for(c, pid, area + name)
                    data = research_api.progress_cell(path, version)
                    if data is not None:
                        cell(m["index"], data.get("outputs", []))
    elif readable("outputs/result.ipynb"):
        notebook = space.path_for(c, pid, area + "outputs/result.ipynb")
        if notebook.is_file() and notebook.stat().st_size <= space.MAX_EDIT:
            mapping = {m["snapshot"]: m["index"] for m in manifest.get("execution", {}).get("cells", [])}
            for i, entry in enumerate(json.loads(notebook.read_bytes()).get("cells", [])):
                cell(mapping.get(i, i), entry.get("outputs", []))
    return {**result, **live.page(live.redact("\n".join(text)), offset, "run:" + row["id"])}


def _offset(parts):
    require(not parts or (len(parts) == 1 and parts[0].isascii() and parts[0].isdigit()
                           and len(parts[0]) <= 9), "位置超出范围")
    return int(parts[0]) if parts else 0


def read(c, snapshot, screen, binding, parts):
    pid, run = snapshot["workspace_id"], snapshot["run_id"]
    folder = access.folder_key(binding)
    flags = ai_permissions.defaults(c)
    require(screen["live"].get("work") and access.visible(access.policy(binding), "", True),
            "请检查课题文件权限", 403)
    path = screen.get("file", {}).get("path")
    kind = parts[0]
    if kind == "draft":
        require(flags["share_editor"] and len(parts) >= 2 and parts[1], "未共享草稿", 403)
        name, text = _tabs(c, pid, binding, screen, run, parts[1])
        return {"file": name, "unsaved": True, **live.page(text, _offset(parts[2:]), "draft:" + parts[1])}
    if kind == "work":
        start = _offset(parts[1:])
        result = _tabs(c, pid, binding, screen, run)
        if flags["share_variables"]:
            result["kernels"] = [info for _, _, info in _sessions(c, pid, binding, run)]
            jobs = list(islice(_jobs(c, pid, binding), start, start + 21))
            result["runs"] = jobs[:20]
            if len(jobs) > 20:
                result["next"] = "current-screen:work:" + str(start + 20)
        if flags["share_terminal"] and "terminal" in screen["live"]:
            from . import research_terminal
            result["terminals"] = research_terminal.summaries(pid, folder, binding)
        return result
    require(flags["share_variables"], "请检查课题文件权限", 403)
    if kind == "run":
        require(len(parts) >= 2 and parts[1], "运行编号无效")
        row = next(_jobs(c, pid, binding, job=parts[1]), None)
        require(row, "运行不可用", 404)
        return _output(c, pid, binding, row, _offset(parts[2:]))
    reference = ""
    token = None
    if kind == "kernel":
        require(len(parts) > 2, "内核编号无效")
        pair = next(((session, info) for key, session, info in _sessions(c, pid, binding, run)
                     if key == parts[1]), None)
        require(pair, "内核已关闭或权限已更改", 409)
        token, info = pair
        path, reference, parts = info["file"], "kernel:" + parts[1] + ":", parts[2:]
    require(parts[0] in ("variables", "variable"), "内核操作无效")
    if not _file(c, pid, binding, path):
        return {"status":"no_active_file", "work":"current-screen:work"}
    key = ""
    if parts[0] == "variable":
        require(len(parts) > 1 and parts[1], "变量名无效")
        key, parts = parts[1], parts[1:]
    try:
        report = kernels.variables(c, pid, folder, path, _offset(parts[1:]), key, token=token)
    except AtlasError as exc:
        if exc.status != 409:
            raise
        # A busy, closed or non-inspectable kernel still has useful evidence.
        recent = next(_jobs(c, pid, binding, path=path), None)
        return {"file": path, "status": "variables_unavailable", "reason": str(exc),
                "work": "current-screen:work", "latest_run": recent}
    if reference:
        for item, field in [(report, "next"), *((entry, "details") for entry in report.get("items", []))]:
            if field in item:
                item[field] = "current-screen:" + reference + item[field].removeprefix("current-screen:")
    return {"file": path, **report}
