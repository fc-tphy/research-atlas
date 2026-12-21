"""Extract precisely the editor's requested range from the saved file revision."""

import json
import re

from . import research_environments as environments
from .store import AtlasError, dump, require, set_setting, setting, sha


def named_markdown_cell(text, cell_id):
    aliases = {"bash": "shell", "c++": "cpp", "sagemath": "sage", "mathematica": "wolfram",
               "node": "javascript", "nodejs": "javascript"}
    active = None
    matches = []
    for line in text.splitlines(keepends=True):
        if active is None:
            opening = re.fullmatch(r"(`{3,}|~{3,})([^\r\n]*)[\r\n]*", line)
            if not opening:
                continue
            active, label = opening.groups()
            name = re.search(r"\{#([^\s}]+)\}", label)
            capture = name is not None and name[1] == cell_id
            body = []
            continue
        marker = line.rstrip()
        if len(marker) < len(active) or marker.strip(active[0]):
            if capture:
                body.append(line)
            continue
        if capture:
            token = re.match(r"\{?([\w.+-]+)", label.strip())
            lang = token[1].lower().lstrip(".") if token else ""
            family = aliases.get(lang, lang)
            if family not in environments.LANGUAGES:
                family = environments.FAMILY.get("." + lang)
            matches.append((family, "".join(body)))
        active = None
    require(len(matches) == 1, "计算单元已改变", 409)
    family, body = matches[0]
    require(family in environments.LANGUAGES and family != "jupyter", "计算单元已改变", 409)
    return body.encode(), environments.LANGUAGES[family][1][0]


def slice_text(text, span):
    # CodeMirror counts UTF-16 code units on a document with normalized newlines.
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return _slice_u16(text.encode("utf-16-le"), span)


def _slice_u16(raw, span):
    require(isinstance(span, dict), "代码范围已改变", 409)
    start, end = span.get("from"), span.get("to")
    require(type(start) is int and type(end) is int and 0 <= start <= end <= len(raw) // 2,
            "代码范围已改变", 409)
    try:
        return raw[start * 2:end * 2].decode("utf-16-le")
    except UnicodeError as exc:
        raise AtlasError("代码范围已改变", 409) from exc


def fragment(raw, ext, target, revision):
    require(isinstance(target, dict) and revision == sha(raw), "文件已更改，请重新打开后比较", 409)
    mode = target.get("mode")
    require(mode in ("all", "cells", "cell", "line", "selection", "blocks"), "运行方式无效")
    try:
        text = raw.decode()
    except UnicodeError as exc:
        raise AtlasError("此文件格式不能直接运行") from exc
    info = {"mode": mode}
    if ext == ".ipynb":
        require(mode != "blocks", "运行方式无效")
        try:
            book = json.loads(text)
            cells = book["cells"]
            require(book["nbformat"] == 4 and isinstance(cells, list), "Notebook 格式无效")
            grouped = mode in ("all", "cells")
            indices = range(len(cells)) if mode == "all" else [target.get("index")]
            if mode == "cells":
                indices = target.get("indices")
                require(isinstance(indices, list) and 0 < len(indices) <= len(cells)
                        and all(type(i) is int for i in indices) and indices == sorted(set(indices)),
                        "计算单元已改变", 409)
            outputs, chosen = [], []
            for index in indices:
                require(type(index) is int and 0 <= index < len(cells), "计算单元已改变", 409)
                cell = cells[index]
                if cell["cell_type"] != "code":
                    require(grouped, "请选择代码单元")
                    chosen.append(cell)
                    continue
                source = "".join(cell["source"])
                entry = {**cell, "outputs": [], "execution_count": None}
                if mode in ("line", "selection"):
                    entry["source"] = slice_text(source, target.get("range") or {})
                if not grouped:
                    require("".join(entry["source"]).strip(), "请选择要运行的代码")
                outputs.append({"snapshot": len(chosen), "index": index, "id": cell.get("id"),
                                "source_hash": sha(source.encode())})
                chosen.append(entry)
            require(outputs, "请选择代码单元")
            book["cells"] = chosen
            info.update(cells=outputs)
            if not grouped:
                info["index"] = indices[0]
            return dump(book).encode(), ext, "jupyter", info
        except (ValueError, TypeError, KeyError, AttributeError) as exc:
            raise AtlasError("Notebook 格式无效") from exc

    if mode == "blocks":
        # Slice a single saved revision. Preserve display order even for Pluto
        # where cell order on disk may differ. Never evaluate client-supplied text.
        blocks = target.get("blocks")
        require(isinstance(blocks, list) and 0 < len(blocks) <= len(text), "请选择代码单元")
        normalized = text.replace("\r\n", "\n").replace("\r", "\n").encode("utf-16-le")
        snippets, mapping, spans = [], [], []
        remaining = len(normalized) // 2
        family = None
        for block in blocks:
            require(isinstance(block, dict), "计算单元已改变", 409)
            start, end = block.get("from"), block.get("to")
            require(type(start) is int and type(end) is int and 0 < end - start <= remaining,
                    "代码范围已改变", 409)
            remaining -= end - start
            index = block.get("index")
            require(type(index) is int and index >= 0 and (not mapping or index > mapping[-1]["index"]),
                    "计算单元已改变", 409)
            snippet, suffix, lang, detail = _source_fragment(
                text, ext, {"mode": "cell", "index": index, "block": block}, normalized)
            require(lang not in ("c", "cpp", "fortran", "latex", "form", "quarto", "rmarkdown")
                    and lang == block.get("language") and family in (None, lang), "请选择同一语言的代码单元")
            family = lang
            mapping.append({"snapshot": len(snippets), "index": index, "block_hash": detail["block_hash"]})
            snippets.append(snippet)
            spans.append((block["from"], block["to"]))
        spans.sort()
        require(all(a[1] <= b[0] for a, b in zip(spans, spans[1:])), "计算单元已改变", 409)
        return snippets, suffix, family, {"mode": mode, "blocks": mapping}
    return _source_fragment(text, ext, target)


def _source_fragment(text, ext, target, normalized=None):
    mode = target["mode"]
    info = {"mode": mode}
    require(mode not in ("all", "cells"), "运行方式无效")
    block = target.get("block")
    family = environments.FAMILY.get(ext)
    if block is not None:
        require(isinstance(block, dict), "代码范围已改变")
        require(type(target.get("index")) is int and target["index"] >= 0, "计算单元已改变", 409)
        excerpt = _slice_u16(normalized, block) if normalized is not None else slice_text(text, block)
        info["block_hash"] = sha(excerpt.encode())
        if target.get("linked"):
            require(ext == ".jl" and mode == "cell", "请选择 Pluto 代码单元")
            from .pluto_cells import linked
            text, info["linked"] = linked(text, block)
        else:
            text = excerpt
        family = {".nb": "wolfram", ".cnb": "cadabra"}.get(ext, family)
        if ext in (".md", ".markdown", ".qmd", ".rmd"):
            family = block.get("language")
        if ext == ".cnb":
            try:
                text = json.loads(text)
            except ValueError as exc:
                raise AtlasError("计算单元已改变", 409) from exc
        if ext == ".nb":
            quoted = re.fullmatch(r'\s*(?:BoxData\[\s*)?("(?:\\.|[^"\\])*")\s*\]?\s*', text, re.S)
            if quoted:
                try:
                    text = json.loads(quoted[1])
                except ValueError:
                    # Wolfram supports escapes such as named characters that JSON cannot decode.
                    require(mode == "cell", "请选择完整的公式单元")
                    text = "ToExpression[" + quoted[1] + ", StandardForm]"
            elif text.strip().startswith("BoxData["):
                require(mode == "cell", "请选择完整的公式单元")
                text = "ToExpression[First[" + text.strip() + "], StandardForm]"
        info["index"] = target.get("index")
    require(isinstance(family, str) and family in environments.LANGUAGES and family != "jupyter",
            "此文件格式不能直接运行")
    if mode != "cell":
        require(family not in ("c", "cpp", "fortran", "latex", "form"), "此格式需要运行完整程序")
    require(isinstance(text, str), "请选择代码单元")
    if mode in ("line", "selection"):
        text = slice_text(text, target.get("range") or {})
    else:
        require(block is not None, "请选择代码单元")
    require(text.strip(), "请选择要运行的代码")
    suffixes = environments.LANGUAGES[family][1]
    return text.encode(), ext if ext in suffixes else suffixes[0], family, info


def code_notebook(code):
    snippets = code if isinstance(code, list) else [code]
    cells = [{"id": f"fragment-{i}" if len(snippets) > 1 else "fragment", "cell_type": "code",
              "metadata": {}, "source": snippet.decode(), "outputs": [], "execution_count": None}
             for i, snippet in enumerate(snippets)]
    return dump({"nbformat": 4, "nbformat_minor": 5, "metadata": {}, "cells": cells}).encode()


def usage_key(pid, folder_key, name):
    return "research.cell_usage." + pid + "." + sha(dump([folder_key, name]).encode())


def apply_outputs(c, pid, name, result, execution):
    """Merge evaluated cells by identity and source. The snapshot survives conflicting edits."""
    from . import research_space as space

    if not result.is_file() or result.is_symlink():
        return
    if result.stat().st_size > space.MAX_EDIT:
        return "输出过大，完整结果保留在运行记录中"
    try:
        current = space.file(c, pid, name)
        if "text" not in current:
            return "无法写回笔记本，请查看运行记录"
        book = json.loads(current["text"])
        completed = json.loads(result.read_bytes())
        cells = book["cells"]
        by_id = {cell["id"]: cell for cell in cells if cell.get("id")}
        executed = completed.get("metadata", {}).get("atlas_executed_cells")
        executed = set(executed) if executed is not None else None
        skipped = False
        from .research_access import folder_key
        key = usage_key(pid, folder_key(space.binding(c, pid)), name)
        def identity(cell, index):
            return "id:" + cell["id"] if cell.get("id") else "index:" + str(index)

        previous = setting(c, key, {})
        usage = {}
        for index, cell in enumerate(cells):
            ident = identity(cell, index)
            old = previous.get(ident)
            if old and old["source_hash"] == sha("".join(cell["source"]).encode()) and old["count"] == cell.get("execution_count"):
                usage[ident] = old
        measured = completed.get("metadata", {}).get("atlas_cell_resources", {})
        changed = False
        for origin in execution["cells"]:
            index, snap = origin["index"], origin["snapshot"]
            output = completed["cells"][snap]
            if executed is not None and snap not in executed:
                continue
            if output.get("execution_count") is None and not output.get("outputs"):
                continue
            cell = by_id.get(origin["id"]) if origin["id"] else (cells[index] if index < len(cells) else None)
            if not cell or cell["cell_type"] != "code" or sha("".join(cell["source"]).encode()) != origin["source_hash"]:
                skipped = True
                continue
            ident = identity(cell, index)
            usage.pop(ident, None)
            metrics = measured.get(str(snap))
            if isinstance(metrics, dict) and isinstance(metrics.get("elapsed_seconds"), (int,float)):
                usage[ident] = {**origin, "count": output.get("execution_count"), "resources": metrics}
            for field in ("outputs", "execution_count"):
                if cell.get(field) != output[field]:
                    cell[field] = output[field]
                    changed = True
        if changed:
            indent = re.search(r"\n([ \t]+)\"", current["text"])
            text = json.dumps(book, ensure_ascii=False, indent=indent[1] if indent else None)
            if current["text"].endswith("\n"):
                text += "\n"
            if len(text.encode()) <= space.MAX_EDIT:
                space.save_file(c, pid, {"path": name, "text": text, "revision": current["revision"]})
            else:
                return "输出过大，完整结果保留在运行记录中"
        if usage != previous:
            set_setting(c, key, usage)
        if skipped:
            return "已跳过更改过的单元，请查看运行记录"
    except (ValueError, KeyError, IndexError, TypeError, OSError, AtlasError):
        # A moved, superseded or non-editable notebook still has its complete run snapshot.
        return "无法写回笔记本，请查看运行记录"
