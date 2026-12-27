"""Replay completed client commands inside the transaction that performed their writes."""

import contextvars
import functools
import json

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from .store import db, dump, in_transaction, require, sha

request_key = contextvars.ContextVar("atlas_http_key", default="")


class AtlasRouter(APIRouter):
    def add_api_route(self, path, endpoint, **options):
        methods = set(options.get("methods") or ("GET",))
        if methods & {"POST", "PATCH", "DELETE"} and path not in (
            "/exports",
            # Cleanup previews are read-only. Confirmed plans use their own
            # snapshot token and release the writer between small batches.
            "/jobs/cleanup",
            "/choose-folder",
            "/choose-runtime-file",
            "/environments/choose-folder",
            "/environments/venv",
            "/discovery/results",
            "/query",
            "/filter",
            "/folder-memberships",
            "/{pid}/tree/branches",  # Read-only, expanded paths can exceed URL limits.
            "/binding",
            "/resolve",
            # Desktop commands may wait for the user. Never hold a database write lock over a dialog.
            "/file-preview",
            "/{name}/conversations/{cid}/turns/{run}/file-action",
            "/share-file",
            "/share-file/attachments",
            "/assets/{aid}/save-pdf",
            "/assets/{aid}/reveal",
            "/assets/{aid}/open-local",
        ):
            original = endpoint

            @functools.wraps(original)
            def endpoint(*args, **kwargs):
                if path == "/reader" and kwargs.get("private_view"):
                    return original(*args, **kwargs)
                key = request_key.get()
                frequent = path == "/reader" and (kwargs.get("p") or {}).get("op") in (
                    "position",
                    "layout",
                    "focus",
                )
                if not key or frequent:
                    return original(*args, **kwargs)
                digest = sha(dump([path, sorted(methods), args, kwargs]).encode())
                with db(True) as c:
                    row = c.execute(
                        "SELECT input_hash,result FROM receipts WHERE key=?",
                        ("http:" + key,),
                    ).fetchone()
                    if row:
                        require(row[0] == digest, "同一幂等标识已用于其他操作", 409)
                        saved = json.loads(row[1])
                        return JSONResponse(saved["body"], status_code=saved["code"])
                    token = in_transaction.set(c)
                    try:
                        response = original(*args, **kwargs)
                    finally:
                        in_transaction.reset(token)
                    code = (
                        response.status_code
                        if isinstance(response, JSONResponse)
                        else 200
                    )
                    body = (
                        json.loads(response.body)
                        if isinstance(response, JSONResponse)
                        else response
                    )
                    c.execute(
                        "INSERT INTO receipts VALUES(?,?,?)",
                        ("http:" + key, digest, dump({"code": code, "body": body})),
                    )
                    return response

        return super().add_api_route(path, endpoint, **options)
