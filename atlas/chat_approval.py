"""Keep the owning chat responsive while a tool waits for a decision."""

import queue

from .store import db, dump


class Withdrawn(Exception):
    """The server stopped waiting for the request, so no reply is due."""


def skipped():
    return {"status": "not_executed", "message": (
        "Request set aside without authorization. Follow the user's update first. "
        "Request permission again only if still needed."
    )}


class WaitingCheck:
    """Forward the normal lease check. Only pump events outside DB transactions."""

    def __init__(self, check, pump):
        self.check = check
        self.pump = pump

    def __call__(self, *args, **kwargs):
        return self.check(*args, **kwargs)


def poll(check, ident):
    if isinstance(check, WaitingCheck):
        check.pump(ident)


class Inbox:
    """Dispatch notifications/acks in order, keeping RPC commands behind the gate."""

    def __init__(self):
        self.held = {}

    def next(self, rpc, pulse):
        if self.held:
            pulse()
            if self.held:
                return self.held.pop(next(iter(self.held)))
        return rpc.next(pulse)

    def drain(self, rpc, request, ident, handle, finished):
        incoming = getattr(rpc, "q", None)
        if incoming is None:
            return
        while True:
            try:
                message = incoming.get_nowait()
            except queue.Empty:
                return
            if message is None:
                # Let RPC.next report the disconnect through its usual recovery path.
                incoming.put(None)
                self.held.clear()
                break
            if "method" in message and "id" in message:
                self.held[message["id"]] = message
                continue
            handle(message)
            if finished():
                self.held.clear()
                break
            params = message.get("params") or {}
            if message.get("method") == "serverRequest/resolved":
                resolved = params.get("requestId")
                self.held.pop(resolved, None)
                if resolved == request["id"]:
                    break
            if message.get("method") == "item/completed":
                item = params.get("item") or {}
                if item.get("type") in ("dynamicToolCall", "commandExecution", "fileChange") and item.get("id"):
                    def matches(req):
                        p = req.get("params") or {}
                        return (p.get("callId") or p.get("itemId")) == item["id"]
                    for key, req in list(self.held.items()):
                        if matches(req):
                            self.held.pop(key)
                    if matches(request):
                        break
        with db(True) as c:
            c.execute("UPDATE approvals SET decision='cancelled' WHERE id=? AND decision IS NULL", (ident,))
        raise Withdrawn()

    def set_aside(self, rpc):
        """Settle already queued calls without running a stale batch after a steer."""
        for key, message in list(self.held.items()):
            method = message.get("method")
            if method == "item/tool/call":
                result = {"success": False, "contentItems": [{"type": "inputText", "text": dump(skipped())}]}
            elif method in ("item/commandExecution/requestApproval", "item/fileChange/requestApproval"):
                result = {"decision": "decline"}
            else:
                continue
            rpc.send({"id": key, "result": result})
            self.held.pop(key)
