"""On-demand read-only SSH views for a foreground Research conversation.

Only labels and revocable record IDs travel with the screen. Connection handles
and unsaved text stay in the service's per-run live context.
"""
import json
import re
from urllib.parse import quote, unquote

from . import live_context, remote_ssh
from .store import AtlasError, require, sha

_PRIVATE = re.compile(r"(?i)(?:^\.|^id_(?:rsa|dsa|ecdsa|ed25519)|\.(?:pem|key|pfx|p12|kdbx)$|"
                      r"(?:^|[-_.])(?:passwords?|credentials?|secrets?|tokens?)(?:$|[-_.]))")


def visible(path):
    return (isinstance(path, str) and 0 < len(path) <= 4096 and not re.search(r'[:\\\x00-\x1f]', path)
            and all(part and not _PRIVATE.search(part) for part in path.split("/")))


def capture(run, views, live, flags):
    private, public = {}, []
    if isinstance(views, list):
        for raw in views:
            if not isinstance(raw, dict) or not isinstance(raw.get("view"), str):
                continue
            view = raw["view"]
            try:
                peer = remote_ssh.peer_for_view(view)
            except AtlasError:
                continue
            key = sha(view.encode())[:16]
            if key in private:
                continue
            file = raw.get("file") if visible(raw.get("file")) else ""
            row = {"host": peer.host, "port": peer.port, "root": peer.root, "active": raw.get("active") is True,
                   "file": file, "record": "current-screen:ssh:" + key}
            public.append(row)
            tabs = {}
            for tab in raw.get("tabs") or []:
                if not isinstance(tab, dict) or not visible(tab.get("path")):
                    continue
                item = {k: tab[k] for k in ("cell", "line", "column") if type(tab.get(k)) is int}
                if flags["share_editor"] and isinstance(tab.get("text"), str):
                    item["text"] = tab["text"]
                tabs[tab["path"]] = item
            state = {"view": view, "tabs": tabs, "panel": raw.get("panel", "")}
            if visible(raw.get("selected")):
                state["selected"] = raw["selected"]
            if file and flags["share_editor"] and isinstance(raw.get("selection"), str):
                state["selection"] = raw["selection"][:4000]
            if isinstance(raw.get("defaults"), dict):
                state["runtimes"] = raw["defaults"]
            private[key] = state
    if private:
        content = json.dumps(private, ensure_ascii=False).encode()
        require(len(content) <= live_context.MAX_BYTES // 2, "远程草稿过大，请先保存部分文件。", 413)
        live.update(ssh=public, ssh_version=live_context._put(run, "ssh", content))
    else:
        live_context.purge(run, "ssh")


def notebook(text):
    try:
        cells = json.loads(text)["cells"]
        return "\n\n".join(f"[{i}] " + "".join(cell.get("source", "")) for i, cell in enumerate(cells))
    except (ValueError, KeyError, TypeError, AttributeError):
        raise AtlasError("Cannot read notebook cells", 422)


def read(run, live, parts, flags):
    private = json.loads(live_context._get(run, "ssh", live["ssh_version"]))
    available = {}
    for row in live["ssh"]:
        key = row["record"].split(":")[-1]
        try:
            peer = remote_ssh.peer_for_view(private[key]["view"])
        except AtlasError:
            continue
        available[key] = row, peer
    if len(parts) == 1:
        rows = [item[0] for item in available.values()]
        return {"servers": rows, "active": next((r["record"] for r in rows if r["active"]), "local"),
                "local": live.get("work"), "access": "read-only"}
    key = parts[1]
    require(key in available, "Remote folder is no longer shared", 403)
    row, peer = available[key]
    state = private[key]

    def call(op, **kwargs):
        return peer.call({"op": op, **kwargs}, view_id=state["view"], for_chat=True)

    def ref(kind, path="", offset=0):
        return f'{row["record"]}:{kind}:{quote(path, safe="/")}:{offset}'

    def data():
        if len(parts) == 2:
            status = call("status")
            tabs = []
            for name, tab in state["tabs"].items():
                tabs.append({"path": name, "id": ref("file", name),
                             "draft": flags["share_editor"] and "text" in tab,
                             **{k: v for k, v in tab.items() if k != "text"}})
            result = {**row, "folder": ref("folder"), "tools": row["record"] + ":tools",
                      "tabs": tabs, "panel": state["panel"], "selected": state.get("selected", ""),
                      "runtimes": state.get("runtimes", {}),
                      "jobs": [{"path": name, "code": job["code"], "output": ref("output", name)}
                               for name, job in status["jobs"].items() if visible(name)]}
            if flags["share_editor"] and state.get("selection"):
                result["selection"] = state["selection"]
            if flags["share_terminal"] and "" in status["jobs"]:
                result["terminal"] = ref("terminal")
            if flags["share_variables"]:
                result["kernels"] = [{"path": name, "variables": ref("variables", name)}
                                     for name in status["kernels"] if visible(name)]
            return result
        if parts[2:] == ["tools"]:
            return call("tools")
        require(len(parts) == 5 and re.fullmatch("[0-9]{1,9}", parts[-1]), "Invalid SSH record")
        kind, path, offset = parts[2], unquote(parts[3]), int(parts[4])
        require(visible(path) or (not path and kind in ("folder", "terminal")), "Path not shared", 403)
        if kind == "folder":
            entries = [entry for entry in call("list", path=path)["entries"]
                       if not entry["link"] and visible(entry["name"])]
            items = [{"name": e["name"], "folder": e["folder"],
                      "id": ref("folder" if e["folder"] else "file", (path + "/" if path else "") + e["name"])}
                     for e in entries[offset:offset+60]]
            pos = offset + len(items)
            return {"items": items, "next": ref("folder", path, pos) if pos < len(entries) else None}
        if kind == "variables":
            require(flags["share_variables"], "Kernel sharing disabled", 403)
            return call("kernel", path=path, action="variables")
        draft = False
        if kind == "file":
            tab = state["tabs"].get(path, {})
            draft = flags["share_editor"] and "text" in tab
            text = tab["text"] if draft else call("read", path=path)["text"]
            if not draft and path.lower().endswith(".ipynb"):
                text = notebook(text)
        else:
            require((kind == "terminal" and not path and flags["share_terminal"])
                    or (kind == "output" and path), "Output not shared", 403)
            job = call("status")["jobs"].get(path)
            require(job, "Task closed", 410)
            text = job["text"]
        return {"host": peer.host, "path": path, "draft": draft,
                **live_context.page(live_context.redact(text), offset, ":".join(parts[:-1]))}

    def clean(obj):
        if isinstance(obj, dict):
            return {k: clean(v) for k, v in obj.items()}
        if isinstance(obj, list):
            return [clean(v) for v in obj]
        return live_context.redact(obj) if isinstance(obj, str) else obj

    return clean(data())
