"""Verified local archives. Restore installs a validated staging directory atomically."""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import tempfile
import time
import zipfile
from contextlib import closing, nullcontext
from pathlib import Path, PurePosixPath
from typing import NamedTuple

from .documents import filepath, revision_bytes, scan
from .library import bibtex
from .store import (
    ROOT,
    AtlasError,
    atomic_writer,
    data_dir,
    data_path,
    db,
    decoded,
    dump,
    file_sha,
    get,
    now,
    require,
    sha,
    setting,
    uid,
    within,
)


class _Revision(NamedTuple):
    owner: str
    filename: str
    revision: int


def _stream_digest(source, target=None):
    digest = hashlib.sha256()
    while chunk := source.read(256 * 1024):
        digest.update(chunk)
        if target is not None:
            target.write(chunk)
    return digest.hexdigest()


def _archive_entry(z, name, data):
    # Set the uncompressed size up front so zipfile can select ZIP64.
    info = zipfile.ZipInfo(name, time.localtime()[:6])
    info.compress_type = z.compression
    if isinstance(data, Path):
        with data.open("rb") as source:
            info.file_size = os.fstat(source.fileno()).st_size
            with z.open(info, "w") as out:
                return _stream_digest(source, out)
    info.file_size = len(data)
    with z.open(info, "w") as out:
        view = memoryview(data)
        for pos in range(0, len(data), 256 * 1024):
            out.write(view[pos : pos + 256 * 1024])
    return sha(data)


def backup(mode="full", scope=None, private=False, attachments=True, idem=None, *, destination=None, external=False, scheduled=False):
    import fcntl

    with data_path("runtime/backup.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        return _backup(mode, scope, private, attachments, idem, destination, external, scheduled)


def _backup(mode, scope, private, attachments, idem, destination=None, external=False, scheduled=False):
    require(mode in ("full", "project", "metadata"), "无效导出类型")
    if mode == "project":
        require(scope, "便携项目包需要目标对象")
    ident = "export_" + sha(idem.encode())[:20] if idem else uid("export")
    dest = (destination or data_path("backups")) / (ident + ".zip")
    signature = sha(dump([mode, scope, private, attachments]).encode())
    if idem and dest.is_file():
        manifest = verify(dest)
        require(manifest.get("command") == signature, "幂等标识已用于其他导出", 409)
        return {
            "id": ident,
            "filename": dest.name,
            "files": len(manifest["files"]),
            "missing_assets": manifest["missing_assets"],
            "includes": manifest["includes"],
            "sha256": file_sha(dest),
        }
    with tempfile.TemporaryDirectory(dir=data_path("cache")) as td:
        stage = Path(td)
        contents = {}
        expected_assets = {}
        missing = []
        with db(mode == "full") as lock:
            if mode == "full":
                for o in lock.execute(
                    "SELECT id FROM objects WHERE deleted=0 AND kind IN ('note','concept','equation','manuscript','understanding')"
                ).fetchall():
                    if binding := setting(lock, "writing.folder." + o[0]):
                        root = Path(binding["root"])
                        if not root.is_dir() or root.resolve()!=root or root.stat().st_ino!=binding["inode"]:
                            missing.append(o[0])
                            continue
                        from .writing import refresh
                        refresh(lock, o[0])
                    else:
                        scan(lock, o[0])
                lock.commit()
            # Pin a single WAL read snapshot for the archive and its database.
            # Compression and checksums may take minutes. Do not block writers.
            lock.execute("BEGIN")
            if mode == "project":
                get(lock, scope)
                allowed = {scope}
                # Traverse children within their owning scope and the evidence chain, never another project.
                todo = [scope]
                while todo:
                    node = todo.pop()
                    for e in lock.execute(
                        "SELECT source,target,kind,scope FROM edges WHERE source=? OR target=?",
                        (node, node),
                    ):
                        other = e["target"] if e["source"] == node else e["source"]
                        if other in allowed:
                            continue
                        obj = get(lock, other, deleted=True)
                        if (
                            obj["deleted"]
                            or obj["kind"] in ("project", "course", "manuscript")
                            and e["scope"] != scope
                        ):
                            continue
                        if e["scope"] not in ("", scope):
                            continue
                        if (
                            node != scope
                            and e["scope"] != scope
                            and not (
                                e["source"] == node
                                and e["kind"]
                                in ("derived_from", "supports", "uses_resource")
                            )
                        ):
                            continue
                        if (
                            obj["kind"]
                            in (
                                "note",
                                "understanding",
                                "feedback",
                                "learning_evidence",
                                "decision",
                                "contribution",
                            )
                            and not private
                        ):
                            continue
                        allowed.add(other)
                        todo.append(other)
            else:
                allowed = {
                    x[0] for x in lock.execute("SELECT id FROM objects WHERE deleted=0")
                }
            works = [
                r
                for r in lock.execute(
                    "SELECT * FROM objects WHERE kind='work' AND deleted=0"
                )
                if r["id"] in allowed
            ]
            rows = [
                decoded(r, "data")
                for r in (
                    works
                    if mode == "metadata"
                    else lock.execute("SELECT * FROM objects WHERE deleted=0")
                )
                if r["id"] in allowed
            ]
            if mode != "full" and not private:
                for r in rows:
                    for key in (
                        "organization",
                        "scores",
                        "private",
                        "user_scores",
                        "personal_rating",
                        "tags",
                        "locked",
                        "rejected_tags",
                        "analysis_policy",
                        "favorite",
                        "preferred_asset",
                    ):
                        r["data"].pop(key, None)
            from . import catalog

            if catalog.has_schema(lock):
                private_fields = private or mode == "full"
                transfer = {
                    "library": catalog.info(lock),
                    "concepts": [
                        decoded(x, "data")
                        for x in lock.execute("SELECT * FROM library_concepts")
                    ],
                    "assertions": [
                        decoded(x, "data")
                        for x in lock.execute("SELECT * FROM library_assertions")
                        if x["work"] in allowed
                        and (private_fields or x["origin"] != "curated")
                    ],
                }
                if private_fields:
                    transfer["cards"] = [
                        decoded(x, "data")
                        for x in lock.execute("SELECT * FROM literature_cards")
                        if x["work"] in allowed
                        and (mode != "project" or x["scope"] in ("", scope))
                    ]
                    transfer["memberships"] = [
                        decoded(x, "data")
                        for x in lock.execute("SELECT * FROM library_members")
                        if x["work"] in allowed
                    ]
                contents["literature.json"] = dump(transfer).encode()
            contents["objects.json"] = dump(rows).encode()
            contents["relations.json"] = dump(
                [
                    decoded(e, "data")
                    for e in lock.execute("SELECT * FROM edges")
                    if e["source"] in allowed
                    and e["target"] in allowed
                    and (mode != "project" or e["scope"] in ("", scope))
                    and (mode != "metadata" or e["kind"] == "references")
                    and (private or mode == "full" or e["kind"] != "reading_assignment")
                ]
            ).encode()
            contents["references.bib"] = bibtex(lock, [w["id"] for w in works]).encode()
            contents["citekeys.json"] = dump(
                [
                    dict(k)
                    for k in lock.execute("SELECT * FROM citekeys")
                    if k["work"] in allowed
                ]
            ).encode()
            contents["versions.json"] = dump(
                [
                    dict(v)
                    for v in lock.execute("SELECT * FROM versions")
                    if v["work"] in allowed
                ]
            ).encode()
            all_assets = [
                dict(a)
                for a in lock.execute(
                    "SELECT a.*,v.work,v.label FROM assets a JOIN versions v ON a.version=v.id"
                )
                if a["work"] in allowed
            ]
            contents["assets.json"] = dump(all_assets).encode()
            from .library_storage import inventory
            inventory_path = stage / "Library.csv"
            titles = {w["id"]: w["title"] for w in works}
            with inventory_path.open("wb") as output:
                for chunk in inventory({**item, "title": titles.get(item["work"], "")}
                                       for item in all_assets):
                    output.write(chunk)
            contents["Library.csv"] = inventory_path
            if mode == "full":
                dest_db = stage / "atlas.sqlite"
                # Close the staging connection before zipping the database.
                # Otherwise SQLite may keep the binding edits in a separate WAL.
                with closing(sqlite3.connect(dest_db)) as snapshot, snapshot:
                    lock.backup(snapshot, pages=256)
                    from .storage_projects import pack_locations
                    pack_locations(lock, snapshot, contents, missing, external)
                    snapshot.execute("DELETE FROM settings WHERE key GLOB 'writing.folder.*' OR key GLOB 'writing.session.*' OR key GLOB 'writing.device.*' OR key GLOB 'writing.connections.*'")
                    # Never reopen the original external directory when a
                    # portable backup is restored into a different library.
                    from . import exploration, project_history

                    # A full backup is an explicit portable export. Materialize
                    # revisions only inside that export, never in the live DB.
                    from .store import LOCAL_DOCUMENT, passage_row
                    for row in lock.execute("SELECT * FROM passages WHERE category='document' AND body LIKE ?",
                                            (LOCAL_DOCUMENT + "%",)):
                        snapshot.execute("UPDATE passages SET body=? WHERE id=?",
                                         (passage_row(lock, row)["body"], row["id"]))
                    for rev in lock.execute(
                        "SELECT rowid,owner,body,sha FROM revisions WHERE body=?",
                        (project_history.MARKER,),
                    ):
                        if rev["owner"] not in allowed:
                            continue
                        try:
                            raw = revision_bytes(lock, rev["owner"], rev)
                        except (OSError, AtlasError):
                            missing.append(rev["owner"] + "/" + rev["sha"])
                            continue
                        snapshot.execute("UPDATE revisions SET body=? WHERE rowid=?", (raw, rev["rowid"]))
                        del raw
                    for item in exploration.rows(lock, "history"):
                        if item["project"] in allowed and item.pop("local", False):
                            try:
                                root = data_dir() / exploration.project(lock, item["project"])["dir"]
                                item["text"] = project_history.read(root, item["version"]).decode()
                            except (OSError, AtlasError):
                                missing.append(item["id"])
                                continue
                            exploration.put(snapshot, "history", item)

                    snapshot.execute("DELETE FROM settings WHERE key GLOB 'explore.parent.*' OR key GLOB 'writing.parent.*'")
                    for project in exploration.rows(lock, "project"):
                        if Path(project["dir"]).is_absolute():
                            exploration.put(snapshot, "project", {
                                **project, "dir": "notes/exploration/" + project["id"],
                                "identity": None,
                            })
                contents["atlas.sqlite"] = dest_db
            if mode != "metadata":
                for r in lock.execute("SELECT * FROM files"):
                    if r["owner"] not in allowed:
                        continue
                    if setting(lock,"writing.folder."+r["owner"]):
                        path=data_path("projects/"+r["owner"]+"/"+r["name"])
                    else:
                        path = filepath(lock, r["owner"], r["name"])
                    rel = (path.relative_to(data_dir()).as_posix() if path.is_relative_to(data_dir())
                           else "projects/" + r["owner"] + "/" + r["name"])
                    # Store exact revision even if an external editor changes the file while archiving.
                    contents[rel] = _Revision(r["owner"], r["name"], r["rev"])
                if attachments or mode == "full":
                    for a in all_assets:
                        if expected_assets.get(a["rel"]) == a["sha"]:
                            continue
                        path = data_path(a["rel"])
                        if path.is_file() and file_sha(path) == a["sha"]:
                            contents[a["rel"]] = path
                            expected_assets[a["rel"]] = a["sha"]
                        else:
                            missing.append(a["id"])
            if mode == "full":
                for p in exploration.rows(lock, "project"):
                    external = Path(p["dir"]).is_absolute()
                    prefix = Path("notes/exploration") / p["id"] if external else Path(p["dir"])
                    try:
                        exploration.verify_folder(p)
                    except (AtlasError, OSError):
                        missing.append(p["id"])
                        continue
                    contents[(prefix / "atlas-project.id").as_posix()] = p["id"].encode()
                    names = set()
                    for group,field in (("note","name"), ("source","file"), ("handoff","file")):
                        names.update(row[field] for row in exploration.rows(lock,group)
                                     if row["project"]==p["id"] and row.get(field))
                    for name in names:
                        name = exploration.clean(name)
                        path = data_dir() / p["dir"] / name
                        if path.is_file() and path.resolve() == path and path.stat().st_nlink == 1:
                            contents[(prefix / name).as_posix()] = path
                        else:
                            missing.append(p["id"]+"/"+name)
                shared = data_path("workspace-files")
                if shared.is_dir():
                    for path in shared.rglob("*"):
                        if (
                            path.is_file()
                            and not path.is_symlink()
                            and not any(x.startswith(".") for x in path.relative_to(shared).parts)
                            and path.resolve().is_relative_to(shared)
                        ):
                            contents[path.relative_to(data_dir()).as_posix()] = path
                from . import project_outputs

                for owner, ref in lock.execute("SELECT owner,pdf FROM builds WHERE pdf IS NOT NULL"):
                    if project_outputs.available(lock, owner, ref):
                        pdf = project_outputs.pdf_path(lock, owner, ref)
                        contents[ref] = pdf
                        for suffix in (".synctex.gz", ".synctex"):
                            mapping = pdf.with_suffix(suffix)
                            if mapping.is_file() and not mapping.is_symlink():
                                contents[str(Path(ref).with_suffix(suffix))] = mapping
            schema = lock.execute("PRAGMA user_version").fetchone()[0]
            contents["RESTORE.txt"] = (
                b"To restore a full backup, run this command in the Research Atlas folder.\n\n"
                b"  ./atlasctl restore <archive.zip> <new-data-directory>\n\n"
                b"Use a new or empty directory. For portable projects and metadata exports, unzip the archive directly.\n"
            )
            staging = stage / "archive.zip"
            hashes = {}
            with zipfile.ZipFile(staging, "w", zipfile.ZIP_DEFLATED) as z:
                for name, data in contents.items():
                    # Read just one exact revision at a time under the snapshot lock.
                    if isinstance(data, _Revision):
                        rev = lock.execute(
                            "SELECT body,sha FROM revisions WHERE owner=? AND name=? AND rev=?", data
                        ).fetchone()
                        try:
                            data = revision_bytes(lock, data.owner, rev)
                        except (AtlasError, OSError):
                            missing.append(name)
                            continue
                        finally:
                            del rev
                    hashes[name] = _archive_entry(z, name, data)
                    if name in expected_assets:
                        require(hashes[name] == expected_assets[name], "校验失败 " + name)
                manifest = {
                    "format": 1,
                    "command": signature,
                    "mode": mode,
                    "scheduled": scheduled,
                    "external_projects": external,
                    "scope": scope,
                    "schema": schema,
                    "created": now(),
                    "files": hashes,
                    "missing_assets": missing,
                    "includes": {
                        "private_notes": private or mode == "full",
                        "chats": mode == "full",
                        "scores": private or mode == "full",
                        "attachments": mode != "metadata"
                        and (attachments or mode == "full"),
                    },
                }
                z.writestr("manifest.json", dump(manifest))
        verify(staging)
        if destination:
            # Publish on the backup volume only after validating the entire copy.
            with tempfile.TemporaryDirectory(prefix=".atlas-verify-", dir=destination) as temp:
                copy = Path(temp) / dest.name
                with staging.open("rb") as source, atomic_writer(copy, mode=0o600) as out:
                    digest = _stream_digest(source, out)
                require(file_sha(copy) == digest and not os.path.lexists(dest), "Backup copy failed verification")
                os.replace(copy, dest)
        else:
            os.replace(staging, dest)
    return {
        "id": ident,
        "filename": dest.name,
        "files": len(hashes),
        "missing_assets": missing,
        "includes": manifest["includes"],
        "sha256": file_sha(dest),
    }


def _manifest(z):
    infos = z.infolist()
    names = z.namelist()
    require(
        len(names) == len(set(names)) and len(names) < 100000, "归档条目重复或过多"
    )
    require(sum(f.file_size for f in infos) <= 20 * 1024**3, "归档展开体积过大")
    require("manifest.json" in names, "缺少校验清单")
    m = json.loads(z.read("manifest.json"))
    require(m.get("format") == 1, "归档版本不支持")
    require(set(names) == set(m["files"]) | {"manifest.json"}, "归档与清单不一致")
    for n in m["files"]:
        p = PurePosixPath(n)
        require(
            not p.is_absolute()
            and not any(i in (".", "..") or i.startswith(".") for i in p.parts)
            and "\\" not in n,
            "归档路径无效",
        )
    return m


def _verify_entries(z, manifest, stage=None):
    # Check every entry, even export-only metadata. Restore hashes the bytes
    # as they enter the private stage and publishes nothing before all checks.
    for name, digest in manifest["files"].items():
        path = None
        if stage is not None and (
            name == "atlas.sqlite"
            or name.split("/", 1)[0] in ("assets", "notes", "projects", "workspace-files", "builds")
        ):
            path = within(stage, name)
        writer = atomic_writer(path) if path is not None else nullcontext()
        with z.open(name) as source, writer as out:
            require(_stream_digest(source, out) == digest, "校验失败 " + name)
        if path is not None and name.startswith("assets/"):
            path.chmod(0o400)


def verify(path):
    with zipfile.ZipFile(path) as z:
        manifest = _manifest(z)
        _verify_entries(z, manifest)
        return manifest


def restore(archive, target):
    return _restore_files(within(ROOT, archive), within(ROOT, target))


def _restore_files(archive, target):
    """Extract an already selected archive into a fresh directory inside ROOT."""
    require(
        not target.exists() or target.is_dir() and not any(target.iterdir()),
        "恢复目标必须是新目录或空目录",
        409,
    )
    with zipfile.ZipFile(archive) as z:
        m = _manifest(z)
        require(
            m["mode"] == "full" and "atlas.sqlite" in m["files"], "只有完整备份可恢复数据库"
        )
        target.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=target.parent) as temp:
            stage = Path(temp) / "restored"
            stage.mkdir()
            _verify_entries(z, m, stage)
            c = sqlite3.connect(stage / "atlas.sqlite")
            try:
                require(
                    c.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
                    and not c.execute("PRAGMA foreign_key_check").fetchall(),
                    "数据库完整性验证失败",
                )
                from .storage_projects import restore_locations
                restore_locations(c, stage, target)
                c.execute("UPDATE jobs SET expires=0 WHERE status='running'")
                for aid in m["missing_assets"]:
                    c.execute(
                        "UPDATE assets SET state='missing',error='请重新定位原件' WHERE id=?",
                        (aid,),
                    )
                c.commit()
            finally:
                c.close()
            os.replace(stage, target)
    return {
        "target": str(target.relative_to(ROOT)),
        "verified": len(m["files"]),
        "missing_assets": m["missing_assets"],
    }
