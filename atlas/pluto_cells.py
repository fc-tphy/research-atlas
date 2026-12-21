"""Explicit dependency runs for exported Pluto notebooks. Never run while editing."""
import re

from .store import require

_MARKER = re.compile(r"^# ╔═╡ (?P<id>[\da-fA-F-]{36}|Cell order:)[ \t]*$", re.M)
_NAME = r"[^\W\d]\w*!?"
_DECL = re.compile(rf"(?m)^[ \t]*(?:(?:global|const)\s+)?({_NAME})\s*(?:\([^()\n]*\)\s*)?=(?!=|>)"
                   rf"|^[ \t]*(?:function|struct|@bind)\s+({_NAME})\b")
_IGNORE = re.compile(r'"""[\s\S]*?"""|"(?:\\.|[^"\\])*"|#[=][\s\S]*?=[#]|#[^\n]*')


def linked(text, block):
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    markers = list(_MARKER.finditer(text))
    require(markers and isinstance(block, dict), "请选择 Pluto 代码单元")
    bodies, defs, refs, imports = {}, {}, {}, []
    selected = None
    units = prev = 0
    for i, marker in enumerate(markers):
        ident = marker["id"]
        if ident == "Cell order:":
            break
        start = marker.end() + 1
        stop = markers[i+1].start() if i+1 < len(markers) else len(text)
        body = text[start:stop]
        if ident in ("00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002"):
            continue
        if not body.strip() or body.lstrip().startswith('md"'):
            continue
        require(ident not in bodies, "Pluto 单元标识重复")
        units += len(text[prev:start].encode("utf-16-le")) // 2
        prev = start
        pos = block.get("from")
        if type(pos) is int and units <= pos < units + len(body.encode("utf-16-le")) // 2:
            selected = ident
        bodies[ident] = body
        plain = _IGNORE.sub(" ", body)
        refs[ident] = set(re.findall(_NAME, plain))
        if re.match(r"\s*(?:using|import)\s", plain):
            imports.append(ident)
        for row in _DECL.finditer(plain):
            name = row[1] or row[2]
            defs.setdefault(name, set()).add(ident)
    require(selected is not None, "请选择 Pluto 代码单元")
    dependencies = {}
    consumers = {i: set() for i in bodies}
    for i, names in refs.items():
        parents = {source for name in names for source in defs.get(name, ()) if source != i}
        dependencies[i] = parents
        for source in parents:
            consumers[source].add(i)
    # Start with downstream users. Adding a required input must not pull in
    # unrelated consumers of that input (which may have side effects).
    wanted, pending = set(), [selected]
    while pending:
        i = pending.pop()
        if i not in wanted:
            wanted.add(i)
            pending.extend(consumers[i])
    pending = [*wanted, *imports]
    wanted.clear()
    while pending:
        i = pending.pop()
        if i not in wanted:
            require(all(len(defs.get(k, ())) <= 1 for k in refs[i]),
                    "多个单元定义了同一名称，请分开运行")
            wanted.add(i)
            pending.extend(dependencies[i])
    import_set = set(imports)
    ready = [i for i in bodies if i in wanted and not dependencies[i]]
    ready.sort(key=lambda i: i not in import_set)
    order = []
    for i in ready:
        order.append(i)
        for child in sorted(consumers[i] & wanted):
            dependencies[child].remove(i)
            if not dependencies[child]:
                ready.append(child)
    require(len(order) == len(wanted), "Pluto 单元存在循环依赖")
    preamble = text[:markers[0].start()]
    code = "\n\n".join([preamble, *(bodies[i] for i in order)])
    return code, order
