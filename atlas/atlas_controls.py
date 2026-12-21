"""Approval-bound operations on the currently visible Atlas workspace."""
import json
import re

from . import approval_memory, native_host, research_locations
from .store import require

_MODULES = {"literature": "Literature", "research": "Research", "writing": "Writing", "learning": "Explore"}
_FIELDS = {"click": (), "double_click": (), "right_click": (), "hover": (), "connect_ssh": (),
           "fill": ("text",), "select": ("option",), "scroll": ("deltaX", "deltaY"),
           "drag": ("deltaX", "deltaY", "target", "targetLabel")}


def _ssh_destination(c, run, data):
    """Use the form seen during this turn, never a model-provided connection."""
    from .agent_authority import METHOD
    from .remote_ssh import destination
    require(c is not None and run, "Read Remote SSH in the current conversation first", 403)
    records = c.execute("""SELECT t.result FROM approvals a JOIN receipts t
        ON t.key='action:'||a.id WHERE a.run=? AND a.method=?
        AND json_extract(a.request,'$.kind')='interface'
        AND json_extract(a.request,'$.action')='read'
        AND instr(t.result,?)>0 ORDER BY a.rowid DESC""", (run, METHOD, data["control"]))
    for record, in records:
        reply = json.loads(record)
        if reply.get("status") != "ok" or reply.get("workspace") != "research":
            continue
        for item in reply.get("controls", []):
            if (item.get("control") == data["control"] and item.get("label") == data["label"]
                    and item.get("actions") == ["connect_ssh"] and item.get("role") == "ssh-connect"):
                config = item.get("connection")
                require(isinstance(config, dict) and set(config) ==
                        {"host", "port", "folder", "python", "system", "ai_read"}
                        and isinstance(config["ai_read"], bool)
                        and all(isinstance(v, str) and len(v) <= 4096 and not re.search(
                            r"[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]", v)
                                for k, v in config.items() if k != "ai_read")
                        and config["system"] in ("auto", "posix", "windows"), "Invalid SSH form")
                destination(config)
                return config
    require(False, "Read the Remote SSH connection button in this turn first", 403)


def plan(snapshot, action, data, c=None):
    module = snapshot.get("workspace_type")
    require(module in _MODULES and snapshot.get("module_chat") and not snapshot.get("analysis_only")
            and snapshot.get("mode") == "agent", "Atlas controls require an interactive agent chat", 403)

    def text(key, limit, empty=False):
        v = data.get(key)
        require(isinstance(v, str) and (empty or v.strip()) and len(v) <= limit and
                not re.search(r"[\x00-\x1f\x7f]", v), "Invalid control field: " + key)
        return v

    def handle(key):
        require(re.fullmatch("[a-f0-9]{16}", text(key, 16)), "Read the current Atlas controls first")

    if action == "read":
        require(set(data) <= {"filter", "offset"}, "Use only filter and offset for read")
        if "filter" in data:
            text("filter", 160, True)
        offset = data.get("offset", 0)
        require(type(offset) is int and 0 <= offset <= 100000, "Invalid control offset")
    else:
        require(action in _FIELDS and set(data) <= {"control", "label", *_FIELDS[action]},
                "Use an action and fields returned by atlas_ui read")
        handle("control")
        text("label", 180)
        if action in ("fill", "select"):
            text("text" if action == "fill" else "option", 512, action == "fill")
        elif action == "drag" and {"target", "targetLabel"}.intersection(data):
            handle("target")
            text("targetLabel", 180)
            require(data["control"] != data["target"] and not {"deltaX", "deltaY"}.intersection(data),
                    "Choose a different target or specify a displacement")
        elif action in ("scroll", "drag"):
            xy = [data.get(k, 0) for k in ("deltaX", "deltaY")]
            require(all(type(v) is int and abs(v) <= 100000 for v in xy) and any(xy),
                    "Supply nonzero movement in whole CSS pixels")
    request = {"kind": "interface", "action": action,
               "access": "read" if action == "read" else "navigate",
               "target": "Atlas · " + _MODULES[module], "preview": dict(data),
               "auth": ["none"], "onceOnly": True}
    if action == "connect_ssh":
        require(module == "research", "SSH is available in Research only", 403)
        config = _ssh_destination(c, snapshot.get("run_id"), data)
        request.update(access=action, connection=config, target="Remote SSH · " + config["host"])
    return {"request": request}


def perform(c, run, ident):
    """Resolve only the stored, approved request, never caller-provided DOM instructions."""
    from .agent_authority import METHOD
    row = c.execute("""SELECT a.request,a.decision,r.snapshot,t.result,t.input_hash
        FROM approvals a JOIN runs r ON r.id=a.run JOIN receipts t ON t.key='action:'||a.id
        WHERE a.run=? AND a.id=? AND a.method=? AND r.status IN ('running','waiting')""",
                    (run, ident, METHOD)).fetchone()
    require(row and json.loads(row[3]).get("status") == "started", "Expired Atlas action", 403)
    req, decision, snapshot = json.loads(row[0]), row[1], json.loads(row[2])
    require(req.get("kind") == "interface" and req.get("signature") == row[4]
            and req["owner"] == research_locations.owner(snapshot)
            and req["binding"] == snapshot.get("access_key", ""), "Workspace changed", 403)
    research_locations.snapshot_binding(c, snapshot)
    if decision and decision.startswith("consent_"):
        approval_memory.for_action(c, req, decision)
    else:
        require(decision == "once:none", "Permission required", 403)
    expected = plan(snapshot, req["action"], req["preview"], c)["request"]
    require(all(req.get(k) == v for k, v in expected.items()), "Atlas action changed", 403)
    module = snapshot["workspace_type"]
    project = "" if module == "literature" else snapshot.get("workspace_id") or ""
    return native_host.call("atlasUI", workspace=module, project=project, run=run,
                            ticket=ident, operation=req["action"], data=req["preview"],
                            **({"connection": expected["connection"]} if "connection" in expected else {}))
