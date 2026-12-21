"""User-initiated copies. Only a bound project and a live SSH view can participate."""
import os
import secrets
import threading
from pathlib import Path

from . import research_space as space
from .research_explorer import stamp
from .ssh_transfer import TransferEndpoint, _batches, _name
from .store import AtlasError, data_dir, db, require


def pick_local(p):
    # The client can request a system dialog, never supply an absolute path.
    # No durable access grant or project registration is created.
    from .research_api import choose_runtime_file, select_local_folder
    mode = p["picker"]
    require((mode in ("file", "folder") and p.get("direction") == "upload")
            or (mode == "destination" and p.get("direction") == "download"
                and not p.get("target")), "Invalid transfer direction")
    response = choose_runtime_file() if mode == "file" else select_local_folder()
    if response.get("cancelled"):
        return None
    chosen = Path(response["path"])
    require(chosen.is_absolute() and chosen.resolve() == chosen, "Invalid transfer path")
    if mode == "file":
        require(chosen.is_file(), "Choose a file")
    else:
        require(chosen.is_dir(), "Choose a folder")
    if mode != "destination":
        require(chosen != Path.home() and not data_dir().is_relative_to(chosen), "Choose a specific folder")
        p["items"] = [{"path": chosen.name}]
        return chosen.parent
    return chosen


def _relative(value, *, root=False):
    require(isinstance(value, str) and (root or value), "Invalid transfer path")
    if value:
        for part in value.split("/"):
            _name(part)
    return value


class Transfer:
    def __init__(self, peer, p, chosen=None):
        self.id = secrets.token_urlsafe(16)
        self.view = peer.view_id
        self.project = p.get("project")
        self.key = p.get("folder_key")
        self.chosen = chosen
        require(self.chosen or (self.project and self.key), "Open a local project first")
        require(p.get("direction") in ("upload", "download"), "Invalid transfer direction")
        self.upload = p["direction"] == "upload"
        self.target = _relative(p.get("target", ""), root=True)
        self.items = p.get("items")
        require(isinstance(self.items, list) and self.items, "Choose files to copy")
        for item in self.items:
            require(isinstance(item, dict), "Invalid transfer path")
            _relative(item.get("path"))
        self.rename = _name(p["name"]) if p.get("name") and len(self.items) == 1 else None
        self.cancel = threading.Event()
        self.running = True
        self.report = {"id": self.id, "bytes": 0, "files": 0, "skipped": 0, "completed": 0}
        self.local("")

    def local(self, name):
        if self.chosen:
            require(not name or "/" not in name, "Invalid transfer path")
            return self.chosen / name
        with db() as conn:
            return space.path_for(conn, self.project, name, write=not self.upload, folder_key=self.key)

    def state(self):
        return {**self.report, "running": self.running}

    def check(self):
        if self.cancel.is_set():
            raise InterruptedError("Transfer canceled")

    def run(self, peer):
        try:
            for item in self.items:
                self.check()
                self.report["path"] = item["path"]
                self.copy(peer, item)
                self.report["completed"] += 1
        except (AtlasError, OSError, ValueError, InterruptedError) as exc:
            self.report["error"] = str(exc)[:500]
        except Exception:
            self.report["error"] = "Transfer failed"
        finally:
            self.running = False

    def copy(self, peer, item):
        path = item["path"]
        name = self.rename or path.split("/")[-1]
        dest = self.target + "/" + name if self.target else name
        local = self.local(path if self.upload else dest)
        receiver = TransferEndpoint()
        totals = self.report["bytes"], self.report["files"]

        def frame(action, **extra):
            return peer.call({"op": "transfer-frame", "action": action, **extra}, view_id=self.view)

        if self.upload:
            if item.get("stamp"):
                require(stamp(local) == item["stamp"], "Source changed during transfer")
        else:
            require(not os.path.lexists(local), "Destination already exists")
        active = False
        batches = None
        try:
            if self.upload:
                frame("receive", path=dest)
                active = True
                batches = _batches(local)
            else:
                receiver.start(local)
                frame("send", path=path)
                active = True
            while True:
                self.check()
                batch = next(batches) if self.upload else frame("next")
                self.check()
                result = frame("write", batch=batch) if self.upload else receiver.accept(batch)
                self.report["bytes"] = totals[0] + result["bytes"]
                self.report["files"] = totals[1] + result["files"]
                if batch.get("done"):
                    break
            self.check()
            require(self.local(path if self.upload else dest) == local, "Local folder changed")
            if self.upload:
                frame("finish")
                active = False
            else:
                receiver.finish()
            self.report["skipped"] += batch.get("skipped", 0)
        finally:
            receiver.close()
            if batches is not None:
                batches.close()
            if active and not peer.closed:
                frame("cancel")


def transfer(peer, p):
    if p["op"] == "transfer":
        chosen = None
        if p.get("picker"):
            require(p.get("view_id") == peer.view_id, "SSH workspace changed", 409)
            chosen = pick_local(p)
            if chosen is None:
                return {"cancelled": True}
        with peer.lock:
            require(not peer.closed and p.get("view_id") == peer.view_id, "SSH workspace changed", 409)
            require(not peer.transfer or not peer.transfer.running, "Transfer in progress", 409)
            try:
                job = Transfer(peer, p, chosen)
            except (OSError, ValueError) as exc:
                raise AtlasError(str(exc), 409) from exc
            peer.transfer = job
            threading.Thread(target=job.run, args=(peer,), daemon=True, name="ssh-copy").start()
    else:
        job = peer.transfer
        require(job and job.id == p.get("id"), "Transfer not found", 404)
        if p["op"] == "transfer-cancel":
            job.cancel.set()
    return job.state()
