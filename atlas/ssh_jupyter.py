"""Jupyter bridge run by the selected interpreter on the SSH host (Python 3.8+).

One process per file. The protocol goes through private pipes, never through
the workbench's shell or the local computer's Python installation.
"""
import subprocess
import json
import math
import os
from pathlib import Path
import queue
import re
import sys
import tempfile
import threading
import time


def emit(**message):
    sys.stdout.buffer.write(json.dumps(message, ensure_ascii=True, allow_nan=False).encode() + b"\n")
    sys.stdout.buffer.flush()


def kernel(config, scratch):
    from jupyter_client import KernelManager
    from jupyter_client.kernelspec import KernelSpecManager
    if config.get("spec"):
        return KernelManager(kernel_name=config["spec"], connection_file=str(scratch / "conn.json"))
    cmd = [sys.executable, "-B", "-m", "ipykernel_launcher"]
    language = "python"
    if config.get("wolfram"):
        for filename in ("wolfram_kernel.py", "wolfram_session.wls"):
            (scratch / filename).write_text(config["support"][filename], encoding="utf-8")
        cmd = [sys.executable, "-B", str(scratch / "wolfram_kernel.py"), config["wolfram"]]
        language = "Wolfram Language"
    else:
        import ipykernel  # fail before starting the kernel if not installed
    folder = scratch / "atlas"
    folder.mkdir()
    (folder / "kernel.json").write_text(json.dumps({
        "display_name": "Atlas", "language": language, "argv": cmd + ["-f", "{connection_file}"],
    }), encoding="utf-8")
    return KernelManager(kernel_name="atlas", connection_file=str(scratch / "conn.json"),
                         kernel_spec_manager=KernelSpecManager(kernel_dirs=[str(scratch)], ensure_native_kernel=False))


def wolfram_view(client, req):
    widget, values = req["widget"], req["values"]
    if not (isinstance(widget, str) and re.fullmatch(r"ATLAS_[a-f0-9]{36}", widget) and
            isinstance(values, list) and 0 < len(values) <= 64 and
            all(type(n) in (int, float) and math.isfinite(n) for n in values)):
        raise ValueError("Invalid widget parameters")
    ident = client.execute("", silent=True, store_history=False, allow_stdin=False,
                           user_expressions={"atlas_widget": json.dumps({"widget": widget, "values": values})})
    while True:
        msg = client.get_shell_msg(timeout=5)
        if msg.get("parent_header", {}).get("msg_id") == ident:
            return msg["content"]["user_expressions"]["atlas_widget"]


def evaluate(client, manager, req):
    code = req["code"]
    count, outputs, used = None, [], 0
    started = time.monotonic()
    process = None
    try:
        import psutil
        process = psutil.Process(manager.provisioner.pid)
        before = sum(process.cpu_times()[:2])
        peak = process.memory_info().rss
    except Exception:
        process = None
    ident = client.execute(code, allow_stdin=False, stop_on_error=True)
    clear, overflow = False, False
    deadline, pending = started, False
    while True:
        try:
            msg = client.get_iopub_msg(timeout=0.5)
        except queue.Empty:
            if pending and used < 131072:
                emit(progress=True, count=count, outputs=outputs)
                deadline, pending = time.monotonic() + .4, False
            if not manager.is_alive():
                raise RuntimeError("Remote kernel exited")
            continue
        if msg.get("parent_header", {}).get("msg_id") != ident:
            continue
        kind, content = msg["msg_type"], msg["content"]
        if kind == "status" and content["execution_state"] == "idle":
            break
        if kind == "execute_input":
            count = content.get("execution_count")
        if kind == "clear_output":
            clear = True
            if not content.get("wait"):
                outputs, used = [], 0
        if kind not in ("stream", "execute_result", "display_data", "error", "update_display_data"):
            continue
        if clear:
            outputs, used, clear, overflow = [], 0, False, False
        fields = {"stream": ("name", "text"), "error": ("ename", "evalue", "traceback"),
                  "execute_result": ("data", "metadata", "execution_count")}.get(kind, ("data", "metadata"))
        row = {k: content[k] for k in fields if k in content}
        row["output_type"] = "display_data" if kind == "update_display_data" else kind
        size = len(json.dumps(row, ensure_ascii=False).encode())
        if used + size <= 6 * 1024**2 and len(outputs) < 4096 and not overflow:
            used += size
            if kind == "update_display_data" and outputs and outputs[-1]["output_type"] == "display_data":
                outputs[-1] = row
            elif kind == "stream" and outputs and outputs[-1].get("name") == row["name"]:
                outputs[-1]["text"] += row["text"]
            else:
                outputs.append(row)
        elif not overflow:
            overflow = True
            outputs.append({"output_type": "stream", "name": "stderr", "text": "\n[Output limit reached]\n"})
        pending = True
        if time.monotonic() >= deadline and used < 131072:
            emit(progress=True, count=count, outputs=outputs)
            deadline, pending = time.monotonic() + .4, False
    while True:
        reply = client.get_shell_msg(timeout=5)
        if reply.get("parent_header", {}).get("msg_id") == ident:
            break
    meta = reply["content"]
    resources = {"finished": True, "elapsed_seconds": time.monotonic() - started}
    if process:
        try:
            resources.update(average_cpu_percent=(sum(process.cpu_times()[:2])-before)*100 /
                             max(resources["elapsed_seconds"], .001), peak_rss_bytes=max(peak, process.memory_info().rss))
        except Exception:
            pass
    error = "" if meta["status"] == "ok" else (meta.get("ename", "Execution error") + ": " + meta.get("evalue", ""))
    return {"count": meta.get("execution_count", count), "outputs": outputs, "resources": resources, "error": error}


def main():
    cfg = json.loads(sys.stdin.buffer.readline())
    inbox = queue.Queue()
    with tempfile.TemporaryDirectory(prefix=".atlas-session-") as d:
        scratch = Path(d)
        # These are the same bounded inspection and widget helpers as on the
        # desktop. They live in this process's private temporary directory.
        package = scratch / "_atlas"
        package.mkdir()
        (package / "__init__.py").touch()
        for filename in ("store.py", "live_context.py", "kernel_inspection.py", "kernel_queries.py", "notebook_widgets.py"):
            (package / filename).write_text(cfg["support"][filename], encoding="utf-8")
        sys.path.insert(0, d)
        manager = kernel(cfg, scratch)
        client = None
        done = threading.Event()
        try:
            manager.start_kernel(stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                 env={**os.environ, "TMPDIR": d, "TMP": d, "TEMP": d, "IPYTHONDIR": str(scratch / "ipython"),
                                      "XDG_CACHE_HOME": d, "JUPYTER_RUNTIME_DIR": d, "PYTHONDONTWRITEBYTECODE": "1",
                                      "R_HISTFILE": os.devnull, "MPLCONFIGDIR": str(scratch / "mpl")})
            client = manager.blocking_client()
            client.start_channels()
            client.wait_for_ready(timeout=45)
            emit(ready=True)
            # The Jupyter socket stays on the main thread. A separate input
            # reader can interrupt a busy kernel or stop it if SSH disappears.
            def listen():
                try:
                    for line in sys.stdin.buffer:
                        item = json.loads(line)
                        if item["action"] == "interrupt":
                            manager.interrupt_kernel()
                        elif item["action"] == "shutdown":
                            break
                        else:
                            inbox.put(item)
                finally:
                    done.set()
                    inbox.put(None)
                    if manager.has_kernel:
                        manager.shutdown_kernel(now=True)
            listener = threading.Thread(target=listen, daemon=True)
            listener.start()
            while True:
                req = inbox.get()
                if not req or done.is_set():
                    listener.join(4)
                    break
                try:
                    action = req["action"]
                    if action == "execute":
                        emit(**evaluate(client, manager, req))
                    elif action == "variables":
                        from _atlas.kernel_inspection import read
                        emit(result=read(client, scratch, req.get("offset", 0), req.get("variable", "")))
                    elif action == "widget":
                        from _atlas.notebook_widgets import interact
                        emit(result=interact(client, req))
                    elif action == "wolfram":
                        emit(result=wolfram_view(client, req))
                except Exception as exc:
                    emit(error=str(exc) or type(exc).__name__)
        finally:
            if client:
                client.stop_channels()
            if not done.is_set() and manager.has_kernel:
                manager.shutdown_kernel(now=True)


if __name__ == "__main__":
    try:
        main()
    except ImportError as exc:
        emit(error=f"{sys.executable} · {exc}. Install ipykernel and jupyter_client in the selected remote environment.")
    except Exception as exc:
        emit(error=str(exc) or type(exc).__name__)

