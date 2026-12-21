"""File write-ahead journal coordinated with the SQLite transaction committing its revisions."""

import json
import os
from pathlib import Path
import shutil
import stat
from .store import AtlasError, atomic, data_dir, data_path, dump, file_sha, sha, uid, within


def record(c, entry, before=None):
    directory = getattr(c, "file_journal", None)
    if directory is None:
        directory = data_path("runtime/file-journal/" + uid("txn"))
        directory.mkdir(parents=True)
        c.file_journal = directory
        c.execute(
            "INSERT INTO receipts VALUES(?,?,?)",
            ("fs:" + directory.name, "filesystem", "{}"),
        )
    manifest = directory / "manifest.json"
    entries = json.loads(manifest.read_text()) if manifest.exists() else []
    slot = str(len(entries))
    if before is not None:
        root = entry.get("root")
        if entry.get("project") and not root:
            from .research_space import path_for
            root = path_for(c, entry["project"], write=True)
        if root:
            # Only the transaction descriptor goes into the central journal.
            # Keep rollback bytes on the same volume as the user's file.
            root = Path(root)
            if not root.is_dir() or root.resolve() != root:
                raise AtlasError("Project folder has changed", 409)
            from .managed_files import area
            root = area(root, "tmp")
            entry = {**entry, "rollback_root": str(root)}
            slot_path = root / (".atlas-rollback-" + directory.name + "-" + slot)
            with slot_path.open("xb") as stream:
                os.fchmod(stream.fileno(), 0o600)
                stream.write(before)
                stream.flush()
                os.fsync(stream.fileno())
        else:
            atomic(directory / slot, before)
    entries.append(
        {
            **entry,
            "old": slot if before is not None else None,
            "before": sha(before) if before is not None else None,
        }
    )
    atomic(manifest, dump(entries).encode())


def replace(c, path, new, *, location=None):
    before = path.read_bytes() if path.is_file() else None
    if new is not None and before == new:
        return
    mode = stat.S_IMODE(path.stat().st_mode) if before is not None else None
    entry = location or {"file": path.relative_to(data_dir()).as_posix()}
    record(
        c,
        {**entry, "after": sha(new) if new is not None else None, "mode": mode},
        before,
    )
    if new is None:
        path.unlink(missing_ok=True)
    else:
        atomic(path, new, mode=mode)


def finish(directory, committed, c=None):
    if not directory or not directory.is_dir():
        return
    manifest = directory / "manifest.json"
    conflict = False
    entries = json.loads(manifest.read_text()) if manifest.is_file() else []

    def saved(e):
        if e.get("rollback_root"):
            root = Path(e["rollback_root"])
            if root.resolve() != root or not e["old"].isdecimal():
                raise AtlasError("Project folder changed", 409)
            return root / (".atlas-rollback-" + directory.name + "-" + e["old"])
        return directory / e["old"]

    if not committed:
        for e in reversed(entries):
            try:
                if "history_root" in e:
                    from . import project_history

                    project_history.rollback(e)
                    continue
                if "workspace_move" in e:
                    from .workspace_files import recover
                    recover(e)
                    continue
                if "explore_move" in e:
                    from .exploration_files import recover_move

                    recover_move(e)
                    continue
                if "explorer" in e:
                    from .research_explorer import recover_entry

                    recover_entry(c, e)
                    continue
                if "exploration" in e:
                    from . import exploration

                    root = Path(e["root"])
                    exploration.verify_folder({"id": e["exploration"], "dir": str(root),
                                               "identity": e.get("identity")})
                    path = within(root, exploration.clean(e["file"]))
                    if path != root / e["file"] or path.is_symlink():
                        conflict = True
                        continue
                elif "manuscript" in e:
                    root = Path(e["root"])
                    path = within(root, e["file"])
                    if path != root / e["file"]:
                        conflict = True
                        continue
                elif "project" in e:
                    from . import research_space, research_access

                    b = research_space.binding(c, e["project"])
                    research_access.check_folder(b, e["folder_key"])
                    # Committed snapshots are read-only. Only undo files created
                    # by this specific uncommitted queue operation, after checking
                    # folder identity and (below) each recorded content hash.
                    run = e.get("pending_run")
                    if run:
                        require_path = Path("runs") / run
                        name = Path(e["file"])
                        if (not run.startswith("run_") or Path(run).name != run or
                                not (name == Path("runs") and e.get("directory") or
                                     name.is_relative_to(require_path)) or e["old"] is not None or
                                c.execute("SELECT 1 FROM jobs WHERE kind='research_run' "
                                          "AND json_extract(payload,'$.run')=?", (run,)).fetchone()):
                            conflict = True
                            continue
                    path = research_space.path_for(c, e["project"], e["file"], write=not run)
                else:
                    path = within(data_dir(), e["file"])
                if e.get("directory"):
                    if path.exists():
                        path.rmdir()
                    continue
            except (AtlasError, OSError):
                conflict = True
                continue
            current = file_sha(path) if path.is_file() else None
            if current == e["before"]:
                continue
            if current != e["after"]:
                conflict = True
                continue
            if e["old"] is None:
                path.unlink(missing_ok=True)
            else:
                try:
                    source = saved(e)
                    data = source.read_bytes() if not source.is_symlink() else None
                    if data is None or sha(data) != e["before"]:
                        conflict = True
                        continue
                    atomic(path, data, mode=e.get("mode"))
                except (AtlasError, OSError):
                    conflict = True
    if not conflict:
        for e in entries:
            if e.get("rollback_root"):
                try:
                    source = saved(e)
                    if source.is_symlink() or (source.exists() and file_sha(source) != e["before"]):
                        conflict = True
                        continue
                    source.unlink(missing_ok=True)
                except (AtlasError, OSError):
                    conflict = True
    if conflict:
        dest = data_path("runtime/recovery-conflicts/" + directory.name)
        dest.parent.mkdir(exist_ok=True)
        directory.rename(dest)
    else:
        shutil.rmtree(directory, ignore_errors=True)


def recover(c):
    folder = data_path("runtime/file-journal")
    for directory in folder.iterdir() if folder.exists() else []:
        if not directory.is_dir() or directory.is_symlink():
            continue
        key = "fs:" + directory.name
        finish(
            directory,
            bool(c.execute("SELECT 1 FROM receipts WHERE key=?", (key,)).fetchone()),
            c,
        )
    c.execute("DELETE FROM receipts WHERE key LIKE 'fs:%'")
