"""Move literature-specific relationships along with an explicitly merged Work."""

from .store import require, dump

TABLES = (
    "library_assertions",
    "literature_cards",
    "literature_jobs",
    "reader_tabs",
    "library_members",
)


def transfer(c, source, target):
    saved = []
    for table in TABLES:
        columns = [r[1] for r in c.execute("PRAGMA table_info(" + table + ")")]
        for r in c.execute(
            "SELECT * FROM " + table + " WHERE work=?", (source,)
        ).fetchall():
            before = dict(r)
            after = {**before, "work": target}
            if table == "library_members":
                # Keep both provenance rows if the destination already owns this relationship.
                if c.execute(
                    "SELECT 1 FROM library_members WHERE node=? AND work=? AND source=?",
                    (r["node"], target, r["source"]),
                ).fetchone():
                    after["source"] = "merged:" + source + ":" + r["source"]
            if table == "literature_jobs":
                from . import appraisal, jobs

                original = appraisal.lane(c, source, r["version"], r["scope"])
                if original["data"]["status"] in (
                    "analyzing",
                    "queued",
                    "waiting_parse",
                ):
                    for jid in (
                        original["data"].get("job_id"),
                        original["data"].get("model_job"),
                    ):
                        if jid:
                            jobs.cancel(c, jid)
                    after.update(
                        data=dump(
                            {
                                **original["data"],
                                "status": "paused",
                                "stage": "identity_changed",
                            }
                        ),
                        run=None,
                    )
                    before.update(data=after["data"], run=None)
            c.execute(
                "DELETE FROM "
                + table
                + " WHERE rowid=(SELECT rowid FROM "
                + table
                + " WHERE "
                + " AND ".join(k + " IS ?" for k in columns if k not in ("data", "run"))
                + " LIMIT 1)",
                tuple(r[k] for k in columns if k not in ("data", "run")),
            )
            c.execute(
                "INSERT INTO "
                + table
                + "("
                + ",".join(columns)
                + ") VALUES("
                + ",".join("?" for _ in columns)
                + ")",
                tuple(after[k] for k in columns),
            )
            saved.append({"table": table, "before": before, "after": after})
    return saved


def restore(c, saved):
    for pair in reversed(saved):
        table = pair["table"]
        require(table in TABLES, "合并记录无效")
        before, after = pair["before"], pair["after"]
        keys = list(after)
        found = c.execute(
            "SELECT rowid FROM "
            + table
            + " WHERE "
            + " AND ".join(k + " IS ?" for k in keys),
            tuple(after[k] for k in keys),
        ).fetchone()
        require(found, "合并后的阅读状态或目录已有新修改", 409)
        c.execute("DELETE FROM " + table + " WHERE rowid=?", (found[0],))
        c.execute(
            "INSERT INTO "
            + table
            + "("
            + ",".join(keys)
            + ") VALUES("
            + ",".join("?" for k in keys)
            + ")",
            tuple(before[k] for k in keys),
        )
