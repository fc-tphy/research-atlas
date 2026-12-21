"""Optional local artwork packs. A pack describes existing files, not model-provided paths."""

from functools import lru_cache
import json
import re

from .store import ROOT, dump, sha


def _file(folder, entry):
    name, digest = entry["file"], entry["sha256"]
    if not (re.fullmatch(r"[\w-]+\.png", name) and re.fullmatch("[a-f0-9]{64}", digest)):
        raise ValueError("Invalid artwork")
    path = folder / name
    if not path.is_file() or path.is_symlink():
        raise ValueError("Missing artwork")
    return path, digest


@lru_cache(maxsize=1)
def catalog():
    packs, originals, large = [], {}, {}
    for manifest in sorted((ROOT / "web/dist").glob("*/sources.json")):
        folder = manifest.parent
        if folder.is_symlink() or manifest.is_symlink() or not re.fullmatch(r"[\w-]+", folder.name):
            continue
        try:
            cfg = json.loads(manifest.read_text())
            count = int(cfg["count"])
            entries = cfg["append"]
            keys = [_file(folder, entry) for entry in entries]
            hd = {_file(folder, entry)[1]: _file(folder, entry["hd"])
                  for entry in [*entries, *cfg.get("renditions", [])] if "hd" in entry}
            remap = {int(k): int(v) for k, v in cfg["remap"].items()}
            n = count + len(keys)
            if (not 1 <= count <= n <= 40 or len(cfg["labels"]) != n
                    or not all(1 <= v <= n for v in remap.values())):
                continue
            packs.append((count, cfg["match"], [digest for _, digest in keys], remap,
                          {"id": folder.name, "labels": cfg["labels"]}))
            originals.update({digest: path for path, digest in keys})
            large.update(hd)
        except (ValueError, KeyError, TypeError, OSError):
            continue
    return packs, originals, large


def expand(item):
    """Retain the saved ID and the first N source numbers. Only old layouts need remapping."""
    keys = item.get("images") or []
    if keys:
        for count, fingerprint, extra, remap, info in catalog()[0]:
            if len(keys) < count or sha(dump(keys[:count]).encode()) != fingerprint:
                continue
            if len(keys) > count:
                if keys[count:count + len(extra)] == extra:
                    return item, info
                continue

            def upgrade(style):
                if "layers" not in style:
                    return style
                return {**style, "layers": [
                    {**v, "source": remap[v["source"]]}
                    if v.get("role", "subject") == "subject" and v["source"] in remap else v
                    for v in style["layers"]
                ]}

            result = {**upgrade(item), "images": [*keys, *extra]}
            if "modules" in item:
                result["modules"] = {k: upgrade(v) for k, v in item["modules"].items()}
            return result, info
    return item, None


def original(key):
    return catalog()[1].get(key)


def high_resolution(digest):
    value = catalog()[2].get(digest)
    if value:
        path, expected = value
        if path.is_file() and not path.is_symlink():
            data = path.read_bytes()
            if sha(data) == expected:
                return data
    return None

