"""JSON CLI and stdio MCP access to one selected manuscript using the same revision service."""

import argparse
import json
import os
import sys

from . import writing as w
from . import writing_api, writing_build, writing_review, writing_sources
from .store import db, dump, initialize, require, uid

TOOLS = {
    "manuscript": ("List target and file revisions in the selected manuscript.", {}),
    "source": (
        "Read a frozen revision. Empty name lists manuscript and linked sources.",
        {"name": "string", "version": "string", "offset": "integer"},
    ),
    "history": ("List local versions and labels.", {}),
    "diagnostics": ("Read the selected manuscript's build log.", {"build": "string"}),
    "suggest": (
        "Propose a localized edit using zero-based Unicode offsets. No source is rewritten.",
        {
            "version": "string",
            "name": "string",
            "start": "integer",
            "end": "integer",
            "original": "string",
            "replacement": "string",
            "reason": "string",
        },
    ),
    "save": (
        "Save one UTF-8 file, checking its observed resource ID and revision.",
        {"name": "string", "id": "string", "rev": "integer", "text": "string"},
    ),
    "compile": ("Queue a local build of the selected version.", {"version": "string"}),
}


class Bridge:
    def __init__(self, mid, write=False):
        self.mid = mid
        self.names = list(TOOLS) if write else list(TOOLS)[:4]
        self.run = uid("mcp")

    def call(self, method, p):
        require(method in self.names, "Tool not permitted", 403)
        mid = self.mid
        with db(True) as c:
            s = w.refresh(c, mid)
            from .project_links import check_ai_access
            check_ai_access(c, mid, write=method not in list(TOOLS)[:4])
            if method == "history":
                return writing_review.versions(c, mid)
            if method == "diagnostics":
                row = c.execute(
                    "SELECT log FROM builds WHERE id=? AND owner=?", (p["build"], mid)
                ).fetchone()
                require(row, "Build missing", 404)
                return {
                    "log": row[0],
                    "diagnostics": writing_build.diagnostic(row[0] or "", s["files"]),
                }
            if method in ("source", "suggest"):
                version = p.get("version") or s["head"]
                frozen = w.history(c, mid, version)
                sources = writing_sources.source_order(c, mid, frozen)[0]
                context = {
                    "workspace_id": mid,
                    "screen": {"manuscript_version": version, "sources": sources},
                    "run_id": self.run,
                }
                if method == "source":
                    return writing_sources.ai_read(
                        c, context, {"source": p["name"], "offset": p.get("offset", 0)}
                    )
                return writing_review.suggest(c, context, {**p, "kind": "edit"})
            if method == "save":
                require(p["name"] in s["files"], "Choose an existing source")
                w.save(c, mid, s, [p], "MCP", "MCP", True)
            if method == "compile":
                require(s["head"] == p["version"], "Version changed", 409)
                return writing_build.request(c, mid)
            return {
                "version": s["head"],
                "files": s["files"],
                "active": s["active"],
                "targets": s["targets"],
                "builds": writing_build.summaries(c, mid, s),
            }

    def rpc(self, method, params):
        if method == "initialize":
            return {
                "protocolVersion": "2025-06-18",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "atlas-writing", "version": "1.6.124"},
            }
        if method == "ping":
            return {}
        if method == "tools/list":
            return {
                "tools": [
                    {
                        "name": n,
                        "description": TOOLS[n][0],
                        "inputSchema": {
                            "type": "object",
                            "properties": {
                                k: {"type": t} for k, t in TOOLS[n][1].items()
                            },
                            "required": list(TOOLS[n][1]),
                            "additionalProperties": False,
                        },
                    }
                    for n in self.names
                ]
            }
        if method == "tools/call":
            result = self.call(params["name"], params.get("arguments", {}))
            return {"content": [{"type": "text", "text": dump(result)}]}
        raise ValueError("Unknown method")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data", required=True)
    parser.add_argument("--manuscript")
    parser.add_argument("--allow-write", action="store_true")
    parser.add_argument("action", choices=["list", "mcp", *TOOLS])
    parser.add_argument("params", nargs="?", default="{}")
    args = parser.parse_args()
    os.environ["ATLAS_DATA"] = args.data
    initialize()
    if args.action == "list":
        print(
            dump(
                [
                    {"id": p["id"], "title": p["title"]}
                    for p in writing_api.projects()["items"]
                ]
            )
        )
        return
    require(args.manuscript, "Select --manuscript ID")
    bridge = Bridge(args.manuscript, args.allow_write)
    if args.action != "mcp":
        print(dump(bridge.call(args.action, json.loads(args.params))))
        return
    for line in sys.stdin:
        msg = {}
        try:
            request = json.loads(line)
            require(isinstance(request, dict), "Invalid MCP request")
            msg = request
            if "id" not in msg:
                continue
            reply = {"result": bridge.rpc(msg["method"], msg.get("params", {}))}
        except (w.AtlasError, ValueError, KeyError, TypeError, OSError) as exc:
            reply = {"error": {"code": -32602, "message": str(exc)}}
        print(dump({"jsonrpc": "2.0", "id": msg.get("id"), **reply}), flush=True)


if __name__ == "__main__":
    main()
