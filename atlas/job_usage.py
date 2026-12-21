"""Read token receipts for a single AI job without reading its prompts or transcript."""

import json
from itertools import chain

from .chat_usage import counter_delta, token_counts


def native_baseline(c, run):
    def previous(thread):
        return c.execute(
            """SELECT coalesce(nullif(p.usage,'null'),
                     (SELECT data FROM events WHERE run=p.id AND type='usage' ORDER BY cursor DESC LIMIT 1))
               FROM runs p WHERE p.conversation=? AND p.backend='codex' AND p.thread=?
               AND (p.created,p.rowid)<(?,?) ORDER BY p.created DESC,p.rowid DESC LIMIT 1""",
            (run["conversation"], thread, run["created"], run["rowid"]),
        ).fetchone()

    prior = previous(run["thread"])
    if prior is None and run["module_chat"]:
        fork = c.execute(
            """SELECT json_extract(data,'$.previous_thread') FROM events WHERE run=?
               AND type='continuity' AND json_extract(data,'$.history')='fork' ORDER BY cursor DESC LIMIT 1""",
            (run["id"],),
        ).fetchone()
        if fork:
            prior = previous(fork[0])
            if prior is None:
                return None
    if prior is None:
        return {}
    return token_counts((json.loads(prior[0] or "null") or {}).get("total")) or None


def _native(c, run, saved, detail):
    if not run["thread"]:
        return None
    if not saved or run["status"] != "succeeded":
        last = c.execute("SELECT data FROM events WHERE run=? AND type='usage' ORDER BY cursor DESC LIMIT 1",
                         (run["id"],)).fetchone()
        if last:
            saved = json.loads(last[0])
    if not saved:
        return None
    baseline = native_baseline(c, run)
    counts = counter_delta(token_counts(saved.get("total")), baseline)
    result = {"counts": counts}
    if detail:
        calls, previous = [], baseline
        events = c.execute("SELECT data FROM events WHERE run=? AND type='usage' ORDER BY cursor", (run["id"],))
        # Older runs can have a final receipt only on the run itself.
        for snapshot in chain((json.loads(row[0]) for row in events), [saved]):
            current = token_counts(snapshot.get("total"))
            if "totalTokens" not in current:
                continue
            if previous and current["totalTokens"] <= previous.get("totalTokens", -1):
                continue  # Some native notifications replay the previous meter.
            increment = counter_delta(current, previous)
            latest = token_counts(snapshot.get("last"))
            if 0 < latest.get("totalTokens", 0) <= increment.get("totalTokens", 0):
                calls.append(latest)
            previous = current
        result.update(calls=calls, complete_calls=counts.get("totalTokens") == sum(v["totalTokens"] for v in calls))
    return result if counts or (detail and result["calls"]) else None


def _requests(c, run, saved, detail):
    by_number = {}
    number = 0
    last_bill = {}
    exact_receipts = False
    local_cache = False
    for kind, data in c.execute(
        """SELECT type,data FROM events WHERE run=? AND type IN ('request_usage','api_cost','cache')
           ORDER BY cursor""", (run["id"],),
    ):
        report = json.loads(data)
        if kind == "cache" or report.get("status") == "local_cache":
            local_cache = local_cache or bool(report.get("hit") or report.get("status") == "local_cache")
            continue
        if kind == "request_usage" or "request_usage" in report:
            number += 1
            exact_receipts = True
            call = token_counts(report.get("request_usage"))
        else:
            # Earlier API workers recorded a running bill. With unpriced requests
            # a multi-request bill may repeat just one request's usage.
            ordinal = report.get("requests", number + 1)
            current = token_counts(report.get("usage")) if ordinal == 1 or report.get("status") == "metered" else {}
            call = counter_delta(current, last_bill) if ordinal == number + 1 else {}
            last_bill = current or None
            number = ordinal
        by_number[number] = call
    if local_cache and not by_number:
        return {"counts": {"totalTokens": 0}, "local_cache": True}
    if run["backend"] == "api" and not exact_receipts and (not by_number or any("totalTokens" not in x for x in by_number.values())):
        # Recover individual settlements from older workers, including unpriced models.
        prefix = "api_cost:????-??:" + run["id"]
        for key, value in c.execute("SELECT key,value FROM settings WHERE key GLOB ? OR key GLOB ?",
                                    (prefix, prefix + ":[0-9]*")):
            suffix = key.split(":", 2)[2].split(":")
            index = int(suffix[1]) if len(suffix) == 2 and suffix[1].isdecimal() else 0
            recovered = token_counts(json.loads(value).get("usage"))
            if "totalTokens" in recovered:
                by_number[index+1] = recovered
    calls = [by_number[i] for i in sorted(by_number)]
    known = [call for call in calls if "totalTokens" in call]
    incomplete = len(known) != max(by_number, default=0)
    # Optional provider fields are totals only when all counted calls supply them.
    counts = {}
    if known:
        shared = set.intersection(*(set(call) for call in known))
        counts = {key: sum(call[key] for call in known) for key in shared}
    if not exact_receipts:
        counts = token_counts(saved) or last_bill or counts
    if not counts and not calls:
        return None
    result = {"counts": counts, "partial": incomplete and (exact_receipts or not last_bill)}
    if detail:
        result.update(calls=calls, complete_calls=not incomplete and counts.get("totalTokens") == sum(
            call["totalTokens"] for call in known))
    return result


def _resumed(c, ident, detail):
    """Each new Codex thread restarts its counters. HTTP receipts are per call."""
    calls, previous = [], {}
    partial = False
    for kind, data in c.execute(
        """SELECT type,data FROM events WHERE run=? AND type IN
           ('analysis_retry','usage','request_usage','api_cost') ORDER BY cursor""", (ident,)
    ):
        if kind == "analysis_retry":
            previous = {}
            continue
        receipt = json.loads(data)
        if kind == "usage":
            current = token_counts(receipt.get("total"))
            if current.get("totalTokens", 0) <= previous.get("totalTokens", 0):
                continue
            increment = counter_delta(current, previous)
            previous = current
        else:
            increment = token_counts(receipt.get("request_usage"))
        if "totalTokens" in increment:
            calls.append(increment)
        else:
            partial = True
    if not calls:
        return None
    shared = set.intersection(*(set(call) for call in calls))
    result = {"counts": {k: sum(call[k] for call in calls) for k in shared}, "partial": partial}
    if detail:
        result.update(calls=calls, complete_calls=not partial)
    return result


def report(c, ident, *, detail=False):
    run = c.execute(
        """SELECT rowid,id,backend,thread,conversation,created,status,usage,
                  json_extract(snapshot,'$.module_chat') AS module_chat FROM runs WHERE id=?""", (ident,),
    ).fetchone()
    if not run:
        return None
    if not run["module_chat"] and c.execute(
        "SELECT 1 FROM events WHERE run=? AND type='analysis_retry' LIMIT 1", (ident,)
    ).fetchone():
        return _resumed(c, ident, detail)
    saved = json.loads(run["usage"] or "null")
    if run["backend"] == "codex":
        return _native(c, run, saved, detail)
    if run["backend"] in ("api", "ollama", "cli"):
        return _requests(c, run, saved, detail)
    return None
