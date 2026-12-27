"""Keep native tool calls open while Atlas workers finish their jobs."""

import time

from .store import db, dump


def wait_for_download(snapshot, args, key, check):
    """Wait locally between API calls, never holding a transaction while a worker downloads."""
    if args.get("wait") is False or not isinstance(args.get("id"), str):
        return
    while True:
        with db() as c:
            check(c)
            pending = c.execute(
                """SELECT 1 FROM jobs j JOIN chat_jobs cj ON cj.job=j.id
                   WHERE j.id=? AND cj.workspace=? AND j.kind='download' AND j.status IN ('queued','running')
                   AND NOT EXISTS (SELECT 1 FROM receipts WHERE key=?)
                   AND NOT EXISTS (SELECT 1 FROM turn_steers WHERE run=? AND state='pending')""",
                (args["id"], snapshot["workspace_type"], key, snapshot["run_id"]),
            ).fetchone()
        if not pending:
            return
        time.sleep(0.5)


class WorkspaceJobs:
    def __init__(self):
        self.pending = {}
        self.reported = set()
        self.next_check = 0

    def defer(self, message, workspace, run):
        params = message["params"]
        args = params["arguments"]
        ident = args.get("id")
        if not isinstance(ident, str):
            return False
        with db() as c:
            waiting = c.execute(
                """SELECT 1 FROM jobs j JOIN chat_jobs cj ON cj.job=j.id
                   WHERE j.id=? AND cj.workspace=? AND j.kind!='agent' AND j.status IN ('queued','running')
                   AND NOT EXISTS (SELECT 1 FROM receipts WHERE key=?)""",
                (ident, workspace, run + ":" + params["callId"]),
            ).fetchone()
        if not waiting:
            return False
        if args.get("wait") is False and ident not in self.reported:
            self.reported.add(ident)
            return False
        self.pending[message["id"]] = (ident, message)
        return True

    def ready(self, *, steering=False):
        if steering:
            self.reported.clear()
        if not self.pending or (not steering and time.monotonic() < self.next_check):
            return []
        self.next_check = time.monotonic() + 0.5
        waiting = set()
        if not steering:
            ids = list({ident for ident, _ in self.pending.values()})
            with db() as c:
                waiting.update(r[0] for r in c.execute(
                    """SELECT id FROM jobs WHERE id IN (SELECT value FROM json_each(?))
                       AND status IN ('queued','running')""", (dump(ids),)
                ))
        ready = [key for key, (ident, _) in self.pending.items() if ident not in waiting]
        return [self.pending.pop(key)[1] for key in ready]
