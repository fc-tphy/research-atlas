"""Publish TeX products in the project without turning them into source revisions."""

import re
from pathlib import Path

from . import journal
from .store import AtlasError, data_dir, data_path, require, set_setting, setting, within

# Only products of this job are eligible for publication. In particular, never
# copy a compiler's environment, user configuration or arbitrary source files.
PRODUCTS = {
    ".pdf", ".synctex.gz", ".synctex", ".aux", ".log", ".out", ".toc", ".fls",
    ".fdb_latexmk", ".bbl", ".blg", ".bcf", ".run.xml", ".lof", ".lot", ".loa",
    ".idx", ".ind", ".ilg", ".glo", ".gls", ".glg", ".acn", ".acr", ".alg",
    ".nav", ".snm", ".vrb", ".dvi", ".xdv", ".ps", ".brf", ".spl", ".ent",
    ".nlo", ".nls", ".nlg", ".bbl-SAVE-ERROR", ".listing", ".thm", ".lol",
}


def key(owner, folder_key=""):
    return "tex.products." + owner + ("." + folder_key if folder_key else "")


def digest(path):
    from .documents import _observed_digest

    info = path.stat()
    return _observed_digest(path, info.st_dev, info.st_ino, info.st_size,
                            info.st_mtime_ns, info.st_ctime_ns)


def checked(root, name):
    path = within(root, name)
    require(path == root / name and not path.is_symlink(),
            "Linked build paths are not supported", 403)
    return path


def visible(c, owner):
    """Only list live files that still belong to this compilation."""
    from .documents import manuscript_folder

    root = manuscript_folder(c, owner)
    names = []
    for name, saved in setting(c, key(owner), {}).items():
        if name.startswith("."):
            continue
        try:
            path = checked(root, name)
            if path.is_file() and digest(path) == saved:
                names.append(name)
        except (AtlasError, OSError):
            # Users can move, remove or replace files in their own projects.
            continue
    return sorted(names)


def file(c, owner, name):
    from .documents import manuscript_folder

    require(name and not name.startswith("."), "Unknown build file", 404)
    expected = setting(c, key(owner), {}).get(name)
    path = checked(manuscript_folder(c, owner), name)
    require(expected and path.is_file() and expected == digest(path), "Unknown build file", 404)
    return path


def output_ids(c, owner, names):
    from .documents import manuscript_folder

    root = manuscript_folder(c, owner)
    by_ref = {reference(root, owner, root / name): name for name in names if name.endswith(".pdf")}
    if not by_ref:
        return {}
    return {by_ref[row["pdf"]]: row["id"] for row in c.execute(
        "SELECT id,pdf FROM builds WHERE owner=? AND pdf IS NOT NULL AND status='succeeded'",
        (owner,),
    ) if row["pdf"] in by_ref}


def remove_pdf(c, owner, name, expected):
    from .documents import manuscript_folder

    root = manuscript_folder(c, owner)
    path = file(c, owner, name)
    require(expected and output_ids(c, owner, [name]).get(name) == expected
            and path.stat().st_nlink == 1, "Build changed. Refresh the file tree first.", 409)
    journal.replace(c, path, None, location={"manuscript": owner, "root": str(root), "file": name})
    known = setting(c, key(owner))
    known.pop(name)
    set_setting(c, key(owner), known)


def products(folder, stem, ok):
    # On failure only expose diagnostics. Keep the last good PDF and its map.
    allowed = PRODUCTS if ok else {".log", ".blg", ".ilg", ".glg"}
    for ext in sorted(allowed):
        path = folder / (stem + ext)
        if path.is_file():
            require(path.resolve() == path and path.stat().st_nlink == 1,
                    "Unexpected linked TeX output", 409)
            yield path.name, path
    # \include{chapters/part} also writes chapters/part.aux, independently
    # of the root job name. Only collect TeX's auxiliaries, never tool caches.
    if ok:
        for path in sorted(folder.rglob("*.aux")):
            rel = path.relative_to(folder)
            if path.name == stem + ".aux" and path.parent == folder:
                continue
            if any(p.startswith((".", "tex-tmp-")) for p in rel.parts):
                continue
            require(path.is_file() and path.resolve() == path and path.stat().st_nlink == 1,
                    "Unexpected linked TeX output", 409)
            yield rel.as_posix(), path


def publish(c, owner, root, dest, files, *, research=None):
    """Replace this job's products at their live paths, regardless of who last wrote them.

    File hashes identify verified build previews, not ownership of an output
    slot. The caller stages successful products separately from source files.
    """

    require(root == root.resolve() and dest.is_relative_to(root) and dest.resolve() == dest,
            "Project folder changed during compilation", 409)
    registry = key(owner, research["folder_key"] if research else "")
    known = setting(c, registry, {})
    changes = []
    for rel, src in files:
        name = (dest / rel).relative_to(root).as_posix()
        path = checked(root, name)
        if research:
            from . import research_access, research_space

            require(research_space.path_for(c, owner, name, write=True) == path,
                    "Project folder changed", 409)
            if research.get("ai"):
                research_access.check(research_space.binding(c, owner), name, write=True)
        if path.exists():
            require(path.is_file() and path.stat().st_nlink == 1,
                    f"Cannot replace linked or non-file output: {name}", 409)
        changes.append((name, path, src))
    for name, path, src in changes:
        if research:
            location = {"project": owner, "folder_key": research["folder_key"], "file": name}
        else:
            location = {"manuscript": owner, "root": str(root), "file": name}
        if not research and path.suffix == ".pdf" and path.is_relative_to(data_path("projects")):
            # A library attachment is immutable. When the next compilation
            # changes it, retain that previous version in this same project.
            rel = path.relative_to(data_dir()).as_posix()
            old = c.execute("SELECT sha FROM assets WHERE rel=?", (rel,)).fetchone()
            if old and old[0] != digest(src):
                archive = checked(root, ".atlas/versions/" + old[0])
                if not archive.exists():
                    require(path.is_file() and digest(path) == old[0],
                            "The linked PDF has moved. Relink it before compiling.", 409)
                    journal.replace(c, archive, path.read_bytes())
                require(archive.is_file() and digest(archive) == old[0], "Version file changed", 409)
                c.execute("UPDATE assets SET rel=? WHERE rel=? AND sha=?",
                          (archive.relative_to(data_dir()).as_posix(), rel, old[0]))
        journal.replace(c, path, src.read_bytes(), location=location)
        known[name] = digest(path)
    if changes:
        set_setting(c, registry, known)
    return [name for name, _, _ in changes]


def clean_obsolete(c, owner, root, dest, stem, written, *, research=None, sources=()):
    """Retire unchanged intermediates of this target only after a successful rebuild."""
    registry = key(owner, research["folder_key"] if research else "")
    known = setting(c, registry, {})
    # Chapter auxiliaries can be shared by several targets. Leave them and
    # previous PDFs/maps alone. Never glob the project or touch user edits.
    for ext in sorted(PRODUCTS - {".pdf", ".synctex.gz", ".synctex"}):
        name = (dest / (stem + ext)).relative_to(root).as_posix()
        if name in written or name in sources or name not in known:
            continue
        path = dest / (stem + ext)
        if path.is_symlink() or path.resolve() != path:
            continue
        if path.exists():
            if not path.is_file() or path.stat().st_nlink != 1 or digest(path) != known[name]:
                continue
            if research:
                from . import research_space, research_access
                if research.get("ai") and not research_access.writeable_mode(
                    research_access.effective(research_access.policy(research_space.binding(c, owner)), name)
                ):
                    continue
                location = {"project": owner, "folder_key": research["folder_key"], "file": name}
            else:
                location = {"manuscript": owner, "root": str(root), "file": name}
            journal.replace(c, path, None, location=location)
        known.pop(name)
    set_setting(c, registry, known)


def reference(root, owner, path):
    # Keep portable project-relative archive names, including for external folders.
    if root.is_relative_to(data_dir()):
        return path.relative_to(data_dir()).as_posix()
    return f"projects/{owner}/" + path.relative_to(root).as_posix()


def build_pdf(c, ident):
    r = c.execute(
        "SELECT pdf,entry,owner FROM builds WHERE id=? AND status='succeeded'", (ident,)
    ).fetchone()
    require(r and r["pdf"], "此构建没有已验证 PDF", 404)
    path = pdf_path(c, r["owner"], r["pdf"])
    require(path.is_file(), "此构建没有已验证 PDF", 404)
    return path, Path(r["entry"]).stem + ".pdf"


def pdf_path(c, owner, ref):
    """Resolve the binding on every access. Old internal builds stay readable."""
    from .documents import manuscript_folder

    require(ref, "PDF unavailable", 404)
    if ref.startswith("builds/"):
        return data_path(ref)
    root = manuscript_folder(c, owner)
    if root.is_relative_to(data_dir()):
        name = data_path(ref).relative_to(root).as_posix()
    else:
        name = Path(ref).relative_to(Path("projects") / owner).as_posix()
    path = checked(root, name)
    require(path.is_file() and path.suffix == ".pdf" and
            setting(c, key(owner), {}).get(name) == digest(path),
            "The compiled PDF was moved or changed. Compile again.", 404)
    return path


def available(c, owner, ref):
    try:
        return pdf_path(c, owner, ref).is_file()
    except (AtlasError, OSError, ValueError):
        return False



def auxiliary_dir(root, dest):
    # Read literal layout directives only. A latexmkrc is executable Perl.
    aux = "build"
    config = dest / ".latexmkrc"
    if not config.exists():
        config = root / ".latexmkrc"
    configured = False
    if config.is_file() and not config.is_symlink() and config.stat().st_size < 128 * 1024:
        rc = config.read_text(errors="replace")
        match = re.search(r"""(?m)^\s*\$out_dir\s*=\s*(['"])([\w ./-]+)\1\s*;""", rc)
        if match:
            folder = Path(match[2])
            if folder.parts and not folder.is_absolute() and not any(p.startswith(".") for p in folder.parts):
                aux = folder.as_posix()
                configured = True
    folder = dest / aux
    require(folder.resolve() == folder and folder.is_relative_to(root), "Invalid TeX output folder", 409)
    return folder, configured


def output_layout(root, dest, files, stem, manifest):
    folder, configured = auxiliary_dir(root, dest)
    for name, path in files:
        if name.endswith((".pdf", ".synctex", ".synctex.gz")):
            yield name, path
            # An external latexmk with out2_dir keeps the first-stage PDF too.
            # Refresh an existing build pair only, never create a second PDF.
            if (configured and folder != dest and name == stem + ".pdf" and
                    (folder / name).is_file() and (folder / (stem + ".fls")).is_file()):
                yield (folder / name).relative_to(dest).as_posix(), path
        else:
            out = folder / name
            if out.relative_to(root).as_posix() not in manifest:
                yield out.relative_to(dest).as_posix(), path
