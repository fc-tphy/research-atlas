"""Independent, unprivileged manuscript relay. Run behind an HTTPS reverse proxy.

ATLAS_RELAY_KEY=... python -m atlas.writing_relay --database relay.sqlite
No access to Atlas data, no TeX execution, no desktop dependency.
"""

import argparse
import hashlib
import json
import os
import secrets
import sqlite3
import time
from pathlib import Path

from fastapi import FastAPI, Header, HTTPException, Request

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
roles = {"editor", "reviewer", "viewer"}


def check(value, message="Access denied", status=403):
    if not value:
        raise HTTPException(status, detail=message)


def digest(token):
    return hashlib.sha256(token.encode()).hexdigest()


def initialize(path, key):
    check(
        len(key) >= 16,
        "Set ATLAS_RELAY_KEY to a random secret of at least 16 characters",
        400,
    )
    app.state.path = path
    app.state.key = digest(key)
    with sqlite3.connect(path) as c:
        c.executescript("""
        CREATE TABLE IF NOT EXISTS members(room,id,token UNIQUE,name,role,last REAL,cursor,PRIMARY KEY(room,id));
        CREATE TABLE IF NOT EXISTS versions(room,gen INTEGER,name,time REAL,body,PRIMARY KEY(room,gen));
        CREATE TABLE IF NOT EXISTS pdf(room PRIMARY KEY,metadata,content);
        """)


def reviewer_only(old, new, name):
    for k in old.keys() | new.keys():
        if k not in ("comments", "messages", "changes"):
            check(new.get(k) == old.get(k))
    for kind in ("comments", "messages", "changes"):
        items = {i["id"]: i for i in new[kind]}
        check(len(items) == len(new[kind]))
        for before in old[kind]:
            after = items.pop(before["id"], {})
            if after == before:
                continue
            check(kind == "comments" and after)
            check({**after, "replies": before["replies"]} == before)
            replies = after["replies"]
            check(replies[: len(before["replies"])] == before["replies"])
            for reply in replies[len(before["replies"]) :]:
                reply["author"] = name
        for item in items.values():
            item["author"] = name
            if kind == "changes":
                check(item.get("proposal") is True and item.get("state") == "pending")
            if kind == "comments":
                check(not item.get("resolved") and not item.get("replies"))


def dispatch(c, p, token):
    cmd = p["action"]
    room = p.get("room", "")
    now = time.time()
    ident = secrets.token_hex(12)
    secret = secrets.token_urlsafe(32)
    if cmd == "create":
        check(secrets.compare_digest(app.state.key, digest(token)))
        room = secrets.token_hex(16)
        name = p["name"].strip()[:64]
        check(name and isinstance(p["body"], dict), "Invalid manuscript", 400)
        c.execute(
            "INSERT INTO members VALUES(?,?,?,?,?,?,?)",
            (room, ident, digest(secret), name, "owner", now, "{}"),
        )
        c.execute(
            "INSERT INTO versions VALUES(?,?,?,?,?)",
            (room, 1, name, now, json.dumps(p["body"])),
        )
        return {
            "room": room,
            "generation": 1,
            "role": "owner",
            "name": name,
            "token": secret,
        }
    member = c.execute(
        "SELECT * FROM members WHERE room=? AND token=?", (room, digest(token))
    ).fetchone()
    check(member)
    role, name = member["role"], member["name"]
    if cmd == "join":
        check(not name, "Invitation already used")
        name = p["name"].strip()[:64]
        check(
            name
            and not c.execute(
                "SELECT 1 FROM members WHERE room=? AND name=?", (room, name)
            ).fetchone(),
            "Choose a unique display name",
            409,
        )
        c.execute(
            "UPDATE members SET token=?,name=?,last=? WHERE room=? AND id=?",
            (digest(secret), name, now, room, member["id"]),
        )
    else:
        check(name)
    if cmd in ("invite", "role"):
        check(role == "owner")
        if cmd == "invite":
            check(p["role"] in roles)
            c.execute(
                "INSERT INTO members VALUES(?,?,?,?,?,?,?)",
                (room, ident, digest(secret), "", p["role"], 0, "{}"),
            )
        else:
            value = p["value"]
            check(value in roles | {"revoke", "owner"})
            row = c.execute(
                "SELECT * FROM members WHERE room=? AND id=?", (room, p["id"])
            ).fetchone()
            check(row and row["role"] != "owner")
            if value == "revoke":
                c.execute("DELETE FROM members WHERE room=? AND id=?", (room, p["id"]))
            else:
                if value == "owner":
                    check(row["name"])
                    c.execute(
                        "UPDATE members SET role='editor' WHERE room=? AND role='owner'",
                        (room,),
                    )
                c.execute(
                    "UPDATE members SET role=? WHERE room=? AND id=?",
                    (value, room, p["id"]),
                )
    if cmd in ("members", "invite", "role"):
        rows = [
            dict(r)
            for r in c.execute("SELECT id,name,role FROM members WHERE room=?", (room,))
        ]
        return {"members": rows, **({"invite": secret} if cmd == "invite" else {})}
    if cmd == "versions":
        return {
            "versions": [
                dict(r)
                for r in c.execute(
                    "SELECT gen,name,time FROM versions WHERE room=? ORDER BY gen DESC",
                    (room,),
                )
            ]
        }
    if cmd == "version":
        row = c.execute(
            "SELECT body FROM versions WHERE room=? AND gen=?", (room, p["gen"])
        ).fetchone()
        check(row, "Version missing", 404)
        return {"body": json.loads(row[0])}
    latest = c.execute(
        "SELECT * FROM versions WHERE room=? ORDER BY gen DESC LIMIT 1", (room,)
    ).fetchone()
    gen = latest["gen"]
    if cmd == "update":
        check(role != "viewer")
        check(p["generation"] == gen, "Version advanced, retry sync", 409)
        if role == "reviewer":
            reviewer_only(json.loads(latest["body"]), p["body"], name)
        gen += 1
        c.execute(
            "INSERT INTO versions VALUES(?,?,?,?,?)",
            (room, gen, name, now, json.dumps(p["body"])),
        )
        return {"generation": gen}
    if cmd == "publish":
        check(role in ("owner", "editor"))
        check(p["generation"] == gen, "Rebuild after synchronizing", 409)
        c.execute(
            "INSERT OR REPLACE INTO pdf VALUES(?,?,?)",
            (
                room,
                json.dumps({**p["published"], "author": name}),
                json.dumps(
                    {"pdf": p["pdf"], "map": p.get("map"), "report": p.get("report")}
                ),
            ),
        )
    pub = c.execute("SELECT metadata FROM pdf WHERE room=?", (room,)).fetchone()
    if cmd == "download":
        check(pub, "No shared PDF", 404)
        content = c.execute("SELECT content FROM pdf WHERE room=?", (room,)).fetchone()[
            0
        ]
        bundle = json.loads(content) if content.startswith("{") else {"pdf": content}
        return {
            **json.loads(pub[0]),
            "pdf": bundle["pdf"],
            "map": bundle.get("map"),
            "report": bundle.get("report"),
        }
    check(cmd in ("fetch", "join", "publish"), "Unknown action", 400)
    cursor = {k: p.get("cursor", {}).get(k) for k in ("resource", "start", "end")}
    c.execute(
        "UPDATE members SET last=?,cursor=? WHERE room=? AND id=?",
        (now, json.dumps(cursor), room, member["id"]),
    )
    peers = [
        {"id": r["id"], "name": r["name"], **json.loads(r["cursor"])}
        for r in c.execute(
            "SELECT * FROM members WHERE room=? AND id!=? AND last>?",
            (room, member["id"], now - 15),
        )
    ]
    return {
        "generation": gen,
        "role": role,
        "name": name,
        "room": room,
        "peers": peers,
        "published": json.loads(pub[0]) if pub else None,
        **({"token": secret} if cmd == "join" else {}),
        **({"body": json.loads(latest["body"])} if p.get("generation") != gen else {}),
    }


@app.post("/v1")
async def exchange(request: Request, authorization: str = Header("")):
    check(authorization.startswith("Bearer "))
    check(
        0 < int(request.headers.get("content-length", "0")) <= 100_000_000,
        "Payload exceeds relay limit",
        413,
    )
    body = await request.json()
    with sqlite3.connect(app.state.path) as c:
        c.row_factory = sqlite3.Row
        c.execute("BEGIN IMMEDIATE")
        return dispatch(c, body, authorization[7:])


if __name__ == "__main__":
    import uvicorn

    parser = argparse.ArgumentParser()
    parser.add_argument("--database", type=Path, required=True)
    parser.add_argument("--port", type=int, default=8788)
    args = parser.parse_args()
    os.umask(0o077)
    initialize(args.database, os.environ.get("ATLAS_RELAY_KEY", ""))
    uvicorn.run(app, host="127.0.0.1", port=args.port, access_log=False)
