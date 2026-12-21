"""One project-local namespace for Atlas-owned files. Never follow a moved link."""
import json
import os
from pathlib import Path

from .store import require


def area(root, name):
    from .exploration import directory
    path = Path(root) / ".atlas" / name
    with directory(path, True):
        return path


def trash(root):
    # Old recovery receipts refer to slots, not absolute paths. Keep old
    # batches addressable, without creating another trash in that project.
    old = root / ".atlas-trash"
    if os.path.lexists(old):
        require(old.is_dir() and old.resolve() == old, "Invalid recovery folder", 409)
        return old
    return area(root, "trash")


def check_agent_file(path):
    # An existing user document remains editable. Creating a new README
    # requires a deliberate action in the file tree, never a tool side effect.
    require(path.name.casefold() != "readme.md" or path.is_file(),
            "Atlas does not create README.md automatically. Use the file tree to create it.", 403)


def agent_profile(root):
    # A shell or a subprocess must not bypass the agent file tool.
    base = json.dumps(str(root), ensure_ascii=False)
    return (f'(deny file-write-create (regex (string-append "^" (regex-quote {base}) '
            '"/(.*/)?[Rr][Ee][Aa][Dd][Mm][Ee][.][Mm][Dd]$")))')


def runtime_cache(scratch):
    """Prevent language runtimes from leaving their caches next to source."""
    return {"PYTHONDONTWRITEBYTECODE": "1", "MPLCONFIGDIR": str(scratch / "mpl"),
            "XDG_CACHE_HOME": str(scratch), "IPYTHONDIR": str(scratch / "ipython"),
            "JUPYTER_RUNTIME_DIR": str(scratch), "CLANG_MODULE_CACHE_PATH": str(scratch / "clang-cache"),
            "R_HISTFILE": os.devnull, "LESSHISTFILE": "-", "PYTHON_HISTORY": os.devnull}

