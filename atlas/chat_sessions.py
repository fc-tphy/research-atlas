"""Keep the currently loaded Codex conversation ready between worker jobs."""

from dataclasses import dataclass
import json
import time
from threading import Event, Lock

from .store import AtlasError, dump, set_setting, setting, sha


def native_tools(module):
    """One registration per module, independent of the visible file and chat mode.

    Codex binds dynamicTools at thread/start. The actual permissions are still
    checked against the live turn by assistant.available on every call.
    """
    from . import assistant

    scope = {"module_chat": True, "workspace_type": module, "mode": "agent",
             "write_targets": [], "current_kind": ""}
    if module == "literature":
        scope["catalog"] = {}
    return assistant.tool_specs(scope)


def context_key(module):
    # Neither resume nor fork can install a new tool. Include descriptions
    # too: new actions can be added without changing a tool's JSON schema.
    fingerprint = sha(dump(native_tools(module)).encode())[:24]
    return f"module-chat-v7/{module}/{fingerprint}"


def signature(cid, images, login, cli_path=""):
    try:
        stat = login.stat()
        identity = (str(login), stat.st_dev, stat.st_ino, stat.st_mtime_ns)
    except FileNotFoundError:
        identity = (str(login),)
    return cid, tuple(sorted({str(p.resolve()) for p in images})), identity, cli_path


def request_prepare(c, module, cid):
    from . import module_chat

    cv = module_chat.chat(c, module, cid)
    if cv["thread"] and cv["context_key"] == context_key(module):
        set_setting(c, "runtime.chat_prepare." + module, {
            "module": module, "cid": cid, "thread": cv["thread"],
        })
        c.wake_worker = True


def next_prepare(c):
    row = c.execute("SELECT key,value FROM settings WHERE key GLOB 'runtime.chat_prepare.*' ORDER BY rowid LIMIT 1").fetchone()
    if not row:
        return None
    c.execute("DELETE FROM settings WHERE key=?", (row["key"],))
    request = json.loads(row["value"])
    eligible = c.execute("""SELECT 1 FROM conversations cv LEFT JOIN chat_state st ON st.conversation=cv.id
        WHERE cv.id=? AND cv.thread=? AND cv.context_key=? AND coalesce(st.archived,0)=0 AND NOT EXISTS
        (SELECT 1 FROM runs WHERE conversation=cv.id AND status IN ('queued','running','waiting'))""",
        (request["cid"], request["thread"], context_key(request["module"]))).fetchone()
    if eligible:
        from . import model_connections
        conn = model_connections.definition(c, "codex")
        if conn.get("disconnected"):
            return None
        request["cli_path"] = conn.get("cli_path", "")
        request["model"] = model_connections.catalog(c, conn)["default"]
        return request


@dataclass
class LoadedThread:
    rpc: object
    signature: tuple
    negotiated: dict
    transport: tuple
    last_turn: str
    context_fields: dict


class ModuleSessions:
    """One idle process per module. An active process has exactly one owner."""

    def __init__(self):
        self.lock = Lock()
        self.idle = {}
        self.preparing = {}
        self.last_used = {}

    def take(self, folder, signature, thread, check=lambda: None):
        with self.lock:
            pending = self.preparing.get((folder, signature[0]))
        if pending:
            while not pending.wait(0.15):
                check()
        with self.lock:
            saved = self.idle.pop(folder, None)
            self.last_used.pop(folder, None)
        if saved is None:
            return None
        if (saved.signature == signature and saved.negotiated["thread"]["id"] == thread
                and saved.rpc.proc.poll() is None):
            return saved
        saved.rpc.close()
        return None

    def put(self, folder, saved, expected=...):
        saved.rpc.detach_login()
        saved.rpc.other = lambda message: None
        with self.lock:
            replaced = self.idle.get(folder)
            if expected is ... or replaced is expected:
                self.idle[folder] = saved
                self.last_used[folder] = time.monotonic()
            else:
                replaced = saved
        if replaced:
            replaced.rpc.close()

    def release_inactive(self, executor):
        # Only cached, acknowledged threads are in idle. Keep the most recently
        # used process warm. Other modules can resume their persisted thread.
        with self.lock:
            if len(self.last_used) < 2:
                return
            newest = max(self.last_used, key=self.last_used.get)
            cutoff = time.monotonic() - 15 * 60
            expired = [folder for folder, stamp in self.last_used.items()
                       if folder != newest and stamp < cutoff
                       and not any(key[0] == folder for key in self.preparing)]
            stale = [self.idle.pop(folder) for folder in expired]
            for folder in expired:
                del self.last_used[folder]
        for saved in stale:
            executor.submit(saved.rpc.close)

    def prepare(self, executor, request):
        from . import assistant, chat_transport, module_chat

        folder = module_chat.folder(request["module"])
        cid, thread = request["cid"], request["thread"]
        cli_path = request.get("cli_path", "")
        sig = signature(cid, [], assistant.login_source(), cli_path)
        with self.lock:
            old = self.idle.get(folder)
            if old and old.signature == sig and old.negotiated["thread"]["id"] == thread and old.rpc.proc.poll() is None:
                self.last_used[folder] = time.monotonic()
                return None
            if (folder, cid) in self.preparing:
                return None
            finished = self.preparing[folder, cid] = Event()

        def load():
            rpc = None
            try:
                rpc = assistant.RPC(folder, "module-" + request["module"], cli_path=cli_path)
                rpc.init()
                config = chat_transport.read_config(rpc, folder, lambda: None)
                fallback_key, options = chat_transport.transport_options(config)
                key = chat_transport.session_route(config, fallback_key)
                if not key or chat_transport.needs_transport_fork(rpc, thread, options, lambda: None):
                    return
                opts = assistant.native_options(folder, request["model"], request["module"], options)
                negotiated = rpc.request("thread/resume", {**opts, "threadId": thread, "excludeTurns": True})
                self.put(folder, LoadedThread(rpc, sig, negotiated, (key, options), "", {}), expected=old)
                rpc = None
            except (OSError, AtlasError):
                # The normal send path reconnects and reports an error if it still cannot launch.
                pass
            finally:
                try:
                    if rpc:
                        rpc.close()
                finally:
                    with self.lock:
                        self.preparing.pop((folder, cid), None)
                        finished.set()

        return executor.submit(load)

    def close(self):
        with self.lock:
            idle, self.idle = self.idle, {}
            self.last_used.clear()
        for saved in idle.values():
            saved.rpc.close()
