"""Execution on the authenticated machine. Included in the in-memory SSH peer."""
import json
import os
from pathlib import Path
import queue
import secrets
import signal
import subprocess
import sys
import tempfile
import threading
import time

if __name__ != "__main__":
    from .ssh_workspace import Task, arguments, check, read, write, digest, TOOLS, TEXT_LIMIT, OUTPUT_LIMIT, WINDOWS


def support_files():
    # On a host these arrive with the in-memory peer. Local transport tests
    # load the same bundle from the application sources.
    if __name__ == "__main__":
        return _ATLAS_SUPPORT
    from .remote_ssh import _support
    return _support()


def program(path):
    exe = Path(path).expanduser()
    check(path and exe.is_absolute() and exe.is_file() and os.access(exe, os.X_OK),
          "Select an executable on this server")
    return exe


def specs(executable):
    exe = program(executable)
    script = """import json
from jupyter_client.kernelspec import KernelSpecManager
print(json.dumps([dict(name=k,label=v['spec']['display_name'],language=v['spec']['language'],
                       binary=v['spec']['argv'][0]) for k,v in KernelSpecManager().get_all_specs().items()]))"""
    result = subprocess.run([str(exe), "-IB", "-c", script], stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=12)
    if result.returncode:
        raise ValueError(result.stderr.decode("utf-8", "replace")[-480:] or "Jupyter is unavailable")
    return {"items": json.loads(result.stdout)}


class RemoteKernel:
    def __init__(self, path, req):
        self.key = (req["executable"], req.get("spec") or "", req.get("wolfram") or "")
        exe, spec, engine = self.key
        if engine:
            program(engine)
        self.id = secrets.token_hex(12)
        self.lock = threading.Lock()
        self.pipe = threading.Lock()
        self.ready = threading.Event()
        self.error = ""
        self.closed = False
        self.inbox = queue.Queue()
        self.proc = subprocess.Popen(
            [str(program(exe)), "-IB", "-u", "-c", "import sys,json;exec(json.loads(sys.stdin.buffer.readline()))"],
            cwd=path.parent, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            start_new_session=not WINDOWS, creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if WINDOWS else 0)
        threading.Thread(target=self._read, daemon=True).start()
        try:
            support = dict(support_files())
            self.send(support.pop("ssh_jupyter.py"))
            self.send({"spec": spec, "wolfram": engine, "support": support})
        except BaseException:
            self.close()
            raise

    def _read(self):
        try:
            for line in self.proc.stdout:
                result = json.loads(line)
                if not self.ready.is_set():
                    if not result.get("ready"):
                        self.error = result.get("error", "Remote kernel failed to start")
                    self.ready.set()
                else:
                    self.inbox.put(result)
        except (OSError, ValueError):
            pass
        finally:
            self.inbox.put(None)
            if not self.ready.is_set():
                self.error = "Remote kernel exited before startup. Check the selected interpreter and ipykernel."
                self.ready.set()
            self.proc.stdout.close()
            self.proc.wait()

    def public(self):
        if self.closed or self.error or self.proc.poll() is not None:
            return None
        return {"id": self.id, "owned": True, "runtime": self.key[0], "spec": self.key[1],
                "wolfram": self.key[2], "starting": not self.ready.is_set()}

    def send(self, body):
        with self.pipe:
            self.proc.stdin.write(json.dumps(body).encode() + b"\n")
            self.proc.stdin.flush()

    def request(self, message, progress=None, canceled=None):
        with self.lock:
            self.ready.wait()
            check(not self.error and not self.closed, self.error or "Remote kernel closed")
            if canceled and canceled():
                raise ValueError("Canceled before execution")
            self.send(message)
            while True:
                info = self.inbox.get()
                check(info is not None, "Remote kernel closed")
                if not info.get("progress"):
                    return info
                if progress:
                    progress(info)

    def close(self):
        if self.closed:
            return
        self.closed = True
        try:
            self.send({"action": "shutdown"})
        except (OSError, ValueError):
            pass
        try:
            self.proc.stdin.close()
        except OSError:
            pass
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            if WINDOWS:
                Task.stop(self)
            else:
                try:
                    os.killpg(self.proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            self.proc.wait()

    @property
    def process(self):
        return self.proc


def code_range(text, selection):
    if not selection:
        return text
    # CodeMirror and browser selection offsets are UTF-16 code units.
    content = text.replace("\r\n", "\n").replace("\r", "\n").encode("utf-16-le")
    return slice_selection(content, selection)


def slice_selection(content, selection):
    start, end = selection["from"], selection["to"]
    check(type(start) is int and type(end) is int and 0 <= start < end <= len(content)//2, "Invalid code range")
    return content[2*start:2*end].decode("utf-16-le")


def targets(path, raw, target):
    mode = target["mode"]
    if mode == "blocks":
        blocks = target.get("blocks")
        check(isinstance(blocks, list) and blocks and path.suffix.lower() != ".ipynb", "Invalid cells")
        content = raw.decode().replace("\r\n", "\n").replace("\r", "\n").encode("utf-16-le")
        todo, spans = [], []
        remaining = len(content) // 2
        for block in blocks:
            check(isinstance(block, dict), "Invalid code range")
            start, end = block.get("from"), block.get("to")
            check(type(start) is int and type(end) is int and 0 < end - start <= remaining, "Invalid code range")
            remaining -= end - start
            i = block["index"]
            check(type(i) is int and i >= 0 and (not todo or i > todo[-1][0])
                  and block["language"] == blocks[0]["language"], "Invalid cell order or language")
            source = slice_selection(content, block)
            code = block.get("decoded", source) if path.suffix.lower() in (".nb", ".cnb") else source
            check(isinstance(code, str) and code.strip(), "Invalid code cell")
            todo.append((i, None, source, code))
            spans.append((block["from"], block["to"]))
        spans.sort()
        check(all(a[1] <= b[0] for a, b in zip(spans, spans[1:])), "Overlapping cells")
        return None, todo
    check(mode in ("all", "cells", "cell", "selection", "line"), "Invalid selection")
    if path.suffix.lower() == ".ipynb":
        book = json.loads(raw)
        check(book.get("nbformat") == 4 and isinstance(book["cells"], list), "Expected a Jupyter 4 notebook")
        cells = book["cells"]
        indices = (list(range(len(cells))) if mode == "all" else target["indices"]
                   if mode == "cells" else [target["index"]])
        check(isinstance(indices, list) and all(type(i) is int and 0 <= i < len(cells) for i in indices),
              "Cell no longer exists")
        todo = []
        for i in dict.fromkeys(indices):
            cell = cells[i]
            if cell["cell_type"] == "code":
                source = "".join(cell["source"])
                todo.append((i, cell.get("id"), source, code_range(source, target.get("range"))))
        check(todo, "No code cells selected")
        return book, todo
    block = target.get("block")
    source = code_range(raw.decode(), block)
    # Native .nb and .cnb inputs are encoded strings/boxes, not runnable
    # slices. Use the same decoded cell the shared editor displays.
    code = target.get("decoded", source) if block else source
    check(isinstance(code, str) and len(code) <= TEXT_LIMIT, "Invalid cell")
    return None, [(target.get("index"), None, source, code_range(code, target.get("range")))]


class RemoteRun:
    def __init__(self, ws, req):
        self.id = secrets.token_hex(10)
        self.name = req["path"]
        self.path = ws.path(self.name)
        raw = read(self.path)
        self.rev = digest(raw)
        check(self.rev == req["revision"], "Remote file changed. Reload before running.")
        self.started = time.monotonic()
        self.ended = self.task = self.kernel = self.code = self.temp = None
        self.error = self.log = ""
        self.offset = self.version = 0
        self.progress, self.usage = {}, []
        self.active = self.inline = None
        self.canceled = False
        self.guard = threading.Lock()
        target = req.get("target")
        self.batch = (target or {}).get("mode") == "blocks"
        self.cell = (target or {}).get("index")
        self.book, self.todo = targets(self.path, raw, target) if target else (None, [])
        family = req["family"]
        if self.batch:
            check(family == target["blocks"][0]["language"] and family not in ("c", "cpp", "fortran", "form", "latex"),
                  "Invalid language for cells")
        exe = program(req["executable"])
        self.executable = str(exe)
        self.family = family
        if self.book or (target and family in ("python", "wolfram") and req.get("interactive")):
            self.kernel = get_kernel(ws, self.name, req)
            threading.Thread(target=self._execute, daemon=True).start()
            return
        check(family in TOOLS or req.get("render"), "Unknown language")
        path = self.path
        try:
            if target:
                suffix = {"python": ".py", "wolfram": ".wl", "r": ".R", "julia": ".jl", "shell": ".sh",
                          "cadabra": ".cdb", "javascript": ".js", "maxima": ".mac", "sage": ".sage"}.get(family, path.suffix)
                tmp = tempfile.NamedTemporaryFile(dir=path.parent, delete=False, prefix=".atlas-cell-", suffix=suffix)
                self.temp = path = Path(tmp.name)
                with tmp:
                    tmp.write("\n\n".join(row[3] for row in self.todo).encode())
            fmt = req.get("render")
            if fmt:
                check(fmt in ("html", "pdf"), "Invalid output format")
                if path.suffix.lower() == ".qmd":
                    argv = [str(exe), "render", path.name, "--to", fmt]
                else:
                    check(path.suffix.lower() == ".rmd", "Expected an R Markdown file")
                    argv = [str(exe), "-e", "a <- commandArgs(TRUE);rmarkdown::render(a[1],output_format=a[2])",
                            path.name, fmt + "_document"]
            else:
                argv = arguments(family, exe, path)
            self.task = Task(argv, path.parent, tex=path if family == "latex" else None)
            threading.Thread(target=self._wait, daemon=True).start()
        except BaseException:
            if self.temp:
                self.temp.unlink(missing_ok=True)
            raise

    def _wait(self):
        while self.task.code is None:
            time.sleep(.04)
        if self.temp:
            self.temp.unlink(missing_ok=True)
        if self.todo:
            self.inline = {"stdout": self.task.state(0)["text"], "resources": self.resources(),
                           "execution": {"block_hash": digest(self.todo[0][2].encode())}}
        self.ended = time.monotonic()
        self.code = self.task.code

    def resources(self):
        return {"finished": True, "elapsed_seconds": (self.ended or time.monotonic()) - self.started}

    def add(self, s):
        with self.guard:
            self.offset += len(s)
            self.log = (self.log + s)[-OUTPUT_LIMIT:]

    def _execute(self):
        code, output_size = 0, 0
        try:
            for idx, cell_id, source, snippet in self.todo:
                if self.canceled:
                    break
                self.active = idx
                identity = {"index": idx, "id": cell_id, "source_hash": digest(source.encode())}

                def update(result):
                    if self.book:
                        with self.guard:
                            self.version += 1
                            self.progress[idx] = {**identity, "version": self.version,
                                                  "outputs": result.get("outputs", []), "count": result.get("count")}
                update({})
                result = self.kernel.request({"action": "execute", "code": snippet}, update, lambda: self.canceled)
                if "outputs" not in result:
                    raise ValueError(result.get("error") or "No kernel response")
                if self.book or self.batch:
                    output_size += len(json.dumps(result["outputs"], ensure_ascii=False).encode())
                    check(output_size <= TEXT_LIMIT, "Notebook outputs exceed 8 MiB. Original file unchanged.")
                update(result)
                outputs, count = result["outputs"], result.get("count")
                for item in outputs:
                    text = item.get("text", item.get("data", {}).get("text/plain", ""))
                    if text:
                        self.add("".join(text) + ("" if text[-1:] == "\n" else "\n"))
                if self.book:
                    self.book["cells"][idx].update(outputs=outputs, execution_count=count)
                    self.usage.append({**identity, "resources": result.get("resources")})
                elif self.batch:
                    if not self.inline:
                        self.inline = {"cell_outputs": [], "cell_counts": [], "executed_blocks": [],
                                       "block_usage": {}, "execution": {"blocks": []},
                                       "kernel_session": self.kernel.id}
                    pos = len(self.inline["cell_outputs"])
                    self.inline["cell_outputs"].append(outputs)
                    self.inline["cell_counts"].append(count)
                    self.inline["executed_blocks"].append(pos)
                    self.inline["block_usage"][pos] = result.get("resources")
                    self.inline["execution"]["blocks"].append(
                        {"index": idx, "snapshot": pos, "block_hash": identity["source_hash"]})
                else:
                    self.inline = {"cell_outputs": [outputs], "cell_counts": [count],
                                   "resources": result.get("resources"), "kernel_session": self.kernel.id,
                                   "execution": {"block_hash": digest(source.encode())}}
                if result.get("error"):
                    code, self.error = 1, result["error"]
                    break
            if self.book and self.usage:
                # Never replace a newer file when an external editor or the user
                # has saved a change while computation was in progress.
                check(self.path.resolve() == self.path, "Remote file moved")
                text = json.dumps(self.book, ensure_ascii=False, indent=1, allow_nan=False) + "\n"
                write(self.path, text, self.rev)
        except Exception as exc:
            code, self.error = 1, str(exc)
        finally:
            if self.error:
                self.add(self.error + "\n")
            self.book, self.todo = None, []
            with self.guard:
                self.progress.clear()
                self.ended = time.monotonic()
                self.code = 130 if self.canceled else code

    def stop(self, sig=signal.SIGTERM):
        if self.code is not None:
            return
        self.canceled = True
        if self.task:
            self.task.stop(sig)
        elif self.kernel:
            if sig != signal.SIGTERM:
                self.kernel.close()
            elif self.kernel.public():
                self.kernel.send({"action": "interrupt"})

    def state(self, offset):
        if self.task:
            state = self.task.state(offset)
        else:
            with self.guard:
                start = self.offset - len(self.log)
                state = {"text": self.log[max(0, offset-start):], "truncated": offset < start, "offset": self.offset,
                         "elapsed": round((self.ended or time.monotonic()) - self.started, 2)}
        return {**state, "id": self.id, "code": self.code, "family": self.family}

    def public(self, req):
        with self.guard:
            state = "running" if self.code is None else "canceled" if self.canceled else "failed" if self.code else "succeeded"
            result = {"id": self.id, "cell_index": self.cell, "error": self.error, "status": state}
            if self.batch:
                result.update(block_batch=True, cell_index=self.active if self.code is None else None)
            if self.code is None and self.book:
                after = req.get("after", 0) if req.get("after_job") == self.id else 0
                result["progress"] = {"revision": self.version, "active": self.active,
                                      "cells": [v for v in self.progress.values() if v["version"] > after]}
            elif self.code is not None:
                if self.usage:
                    result["cell_usage"] = self.usage
                if self.inline:
                    result.update(self.inline)
            return result


def get_kernel(ws, name, req):
    kernel = ws.kernels.get(name)
    if kernel and kernel.public():
        check(kernel.key == (req["executable"], req.get("spec") or "", req.get("wolfram") or ""),
              "Restart the kernel to use the new environment")
        return kernel
    if kernel:
        kernel.close()
    kernel = RemoteKernel(ws.path(name), req)
    ws.kernels[name] = kernel
    return kernel


def execution(ws, req):
    op, name = req["op"], req["path"]
    path = ws.path(name)
    kernel = ws.kernels.get(name)
    task = ws.tasks.get(name)
    busy = task and task.code is None
    if op == "execution":
        result = {}
        if kernel and kernel.public():
            result["kernel"] = kernel.public()
        elif kernel and kernel.error:
            result["kernel_error"] = kernel.error
        if isinstance(task, RemoteRun):
            result["job"] = task.public(req)
            if task.family == "latex" and task.code == 0 and path.with_suffix(".pdf").is_file():
                result["preview_pdf"] = path.with_suffix(".pdf").relative_to(ws.root).as_posix()
        return result
    if op == "evaluate":
        check(not busy, "Already running")
        for key in list(ws.tasks):
            if len(ws.tasks) >= 16 and ws.tasks[key].code is not None:
                del ws.tasks[key]
        task = RemoteRun(ws, req)
        ws.tasks[name] = task
        return {"id": task.id, "kernel": task.kernel.public() if task.kernel else None}
    action = req["action"]
    check(not req.get("kernel") or (kernel and kernel.id == req["kernel"]), "Stale remote kernel")
    if action == "interrupt":
        check(not req.get("job") or (task and task.id == req["job"]), "Stale execution")
        if busy:
            task.stop()
        return {}
    if action in ("restart", "shutdown") and kernel:
        if busy:
            task.stop()
        ws.kernels.pop(name).close()
    if action == "shutdown":
        return {}
    if action in ("start", "restart"):
        check(not busy or action == "restart", "Already running")
        return {"kernel": get_kernel(ws, name, req).public()}
    check(action in ("variables", "widget", "wolfram") and kernel and kernel.public(), "No active remote kernel")
    check(not busy and kernel.ready.is_set(), "Kernel is busy")
    response = kernel.request(req)
    check("result" in response, response.get("error", "Kernel unavailable"))
    return response["result"]

