"""Jupyter client subprocess for one explicit probe or reproducible notebook run."""

import asyncio
import contextlib
import fcntl
import json
import os
import shutil
import signal
import sys
import tempfile
import time
from pathlib import Path


def connection_metadata(path):
    try:
        if path.stat().st_size > 65536:
            return False
        info = json.loads(path.read_text())
        return (
            info.get("transport") in ("tcp", "ipc")
            and isinstance(info.get("ip"), str)
            and isinstance(info.get("key"), str)
            and all(
                isinstance(info.get(k + "_port"), int) and info[k + "_port"] > 0
                for k in ("shell", "iopub", "stdin", "control", "hb")
            )
        )
    except (OSError, ValueError, AttributeError):
        return False


def make_manager(manager_class, runtime, scratch, *, prefix=()):
    from jupyter_client.kernelspec import KernelSpecManager

    name = runtime.get("name") or ("atlas-wolfram" if runtime.get("family") == "wolfram" else "atlas-python")
    if runtime["kind"] == "kernel":
        spec = Path(runtime["target"])
        meta = json.loads(spec.read_text())
        meta["argv"] = [
            arg.replace("{resource_dir}", str(spec.parent))
            for arg in meta["argv"]
        ]
        meta["argv"][0] = runtime["binary"]
    elif runtime.get("family") == "wolfram":
        meta = {
            "argv": [sys.executable, "-IB", str(Path(__file__).with_name("wolfram_kernel.py")),
                     runtime.get("wolfram_kernel", runtime["target"]), "-f", "{connection_file}"],
            "language": "Wolfram Language", "display_name": runtime["label"],
            "interrupt_mode": "message" if os.name == "posix" else "signal",
        }
    else:
        meta = {
            "argv": [
                runtime["target"],
                "-m",
                "ipykernel_launcher",
                "-f",
                "{connection_file}",
            ],
            "language": "python",
            "display_name": runtime["label"],
        }
    # A bundled kernel is a fresh interpreter and does not inherit the
    # launcher's -B. Do not let it add bytecode to a signed application.
    if ((Path(__file__).resolve().parents[1] / "atlas-desktop.json").is_file()
            and Path(meta["argv"][0]).resolve() == Path(sys.executable).resolve()):
        meta["argv"].insert(1, "-B")
    meta["argv"] = [*prefix, *meta["argv"]]
    specs = scratch / "kernels"
    folder = specs / name
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "kernel.json").write_text(json.dumps(meta))
    options = {}
    if os.environ.get("ATLAS_KERNEL_IPC") == "1":
        options.update(
            transport="ipc", ip=os.path.relpath(scratch / "kernel", Path.cwd())
        )
    return manager_class(
        kernel_name=name,
        connection_file=str(scratch / "connection.json"),
        kernel_spec_manager=KernelSpecManager(
            kernel_dirs=[str(specs)], ensure_native_kernel=False
        ),
        **options,
    )


def output_files(directory):
    entries = {}
    for folder, dirs, files in os.walk(directory):
        path = Path(folder)
        dirs[:] = [d for d in dirs if not (path / d).is_symlink()]
        for name in files:
            item = path / name
            if not item.is_symlink() and item.is_file():
                stat = item.stat()
                entries[item.relative_to(directory)] = (stat.st_mtime_ns, stat.st_size)
    return entries


class CellMeter:
    """Time a single execution and sample the Atlas-owned kernel, never a borrowed one."""

    def __init__(self, runtime, manager):
        import psutil
        self.root = self.timer = None
        self.previous = {}
        self.cpu = 0.0
        self.peak = 0
        self.partial = False
        try:
            identity = runtime.get("kernel_process")
            if identity:
                proc = psutil.Process(identity[0])
                if proc.create_time() == identity[1]:
                    self.root = proc
            elif manager and getattr(manager.provisioner, "pid", None):
                self.root = psutil.Process(manager.provisioner.pid)
        except (psutil.Error, OSError, AttributeError):
            self.partial = True
        if self.root:
            self.sample(first=True)
        self.started = time.monotonic()

    def sample(self, first=False, last=False):
        import psutil
        memory = 0
        try:
            children = self.root.children(recursive=True)
        except (psutil.Error, OSError):
            self.partial = True
            children = []
        for proc in [self.root, *children]:
            try:
                with proc.oneshot():
                    times = proc.cpu_times()
                    seconds = times.user + times.system
                    if not first:
                        self.cpu += max(0, seconds - self.previous.get(proc, 0))
                    self.previous[proc] = seconds
                    memory += proc.memory_info().rss
            except (psutil.Error, OSError):
                self.partial = True
        self.peak = max(self.peak, memory)
        if not last:
            self.timer = asyncio.get_running_loop().call_later(0.2, self.sample)

    def finish(self):
        elapsed = max(0, time.monotonic() - self.started)
        result = {"finished": True, "elapsed_seconds": elapsed,
                  "scope": "process_tree" if self.root else "external_kernel"}
        if self.root:
            self.timer.cancel()
            self.sample(last=True)
            if self.previous and elapsed:
                result["average_cpu_percent"] = 100 * self.cpu / elapsed
            if self.peak:
                result["peak_rss_bytes"] = self.peak
            result["partial"] = self.partial
        return result


class CellProgress:
    """Publish changed cells independently so polling a busy notebook stays cheap."""

    def __init__(self, scratch, book):
        self.scratch, self.book = scratch, book
        self.active = self.timer = None
        self.changed = set()
        self.versions = {}
        self.usage = {}
        self.revision = 0

    def write(self, name, value):
        with tempfile.NamedTemporaryFile(mode="w", dir=self.scratch, delete=False) as stream:
            json.dump(value, stream, ensure_ascii=False, separators=(",", ":"))
        os.replace(stream.name, self.scratch / name)

    def mark(self, index):
        self.changed.add(index)
        if self.timer is None:
            self.timer = asyncio.get_running_loop().call_later(0.12, self.flush)

    def flush(self):
        if self.timer:
            self.timer.cancel()
            self.timer = None
        self.revision += 1
        for index in self.changed:
            cell = self.book.cells[index]
            self.write(f"editor-cell-{index}.json", {
                "_revision": self.revision,
                "count": cell.get("execution_count"), "outputs": cell.get("outputs", []),
                "resources": self.usage.get(str(index)),
            })
            self.versions[index] = self.revision
        self.changed.clear()
        self.write("editor-progress.json", {
            "active": self.active, "revision": self.revision, "versions": self.versions,
        })


async def wait_for_kernel(client, runtime):
    """Handshake only. Never retry an execution request or restart a kernel."""
    identity = runtime.get("kernel_process")
    if not identity:
        return await client.wait_for_ready(timeout=20)
    import psutil

    # A file kernel is started in the web service, so this worker connects
    # as a client without a KernelManager. A missed initial heartbeat can
    # look like a dead kernel while it is still loading its libraries.
    deadline = time.monotonic() + 20
    while True:
        try:
            return await client.wait_for_ready(timeout=max(1, deadline - time.monotonic()))
        except RuntimeError as exc:
            if "Kernel died before replying to kernel_info" not in str(exc):
                raise
            try:
                proc = psutil.Process(identity[0])
                alive = proc.create_time() == identity[1] and proc.status() != psutil.STATUS_ZOMBIE
            except psutil.Error:
                alive = False
            if not alive:
                raise
            if time.monotonic() >= deadline:
                raise RuntimeError("Kernel process is running but has not answered kernel_info") from exc
            await asyncio.sleep(0.1)


async def run(mode, runtime, source=None, destination=None):
    from jupyter_client import AsyncKernelClient, AsyncKernelManager

    scratch = Path(os.environ["JUPYTER_RUNTIME_DIR"])
    km, kc, interrupted = None, None, False
    task = asyncio.current_task()

    def cancel():
        nonlocal interrupted
        interrupted = True
        task.cancel()

    loop = asyncio.get_running_loop()
    loop.add_signal_handler(signal.SIGTERM, cancel)
    try:
        if runtime["kind"] == "live":
            kc = AsyncKernelClient(connection_file=runtime["target"])
            kc.load_connection_file()
        else:
            km = make_manager(AsyncKernelManager, runtime, scratch)
            await km.start_kernel(cwd=str(Path.cwd()))
            kc = km.client()
        kc.start_channels()
        await wait_for_kernel(kc, runtime)
        msg_id = kc.kernel_info()
        while True:
            reply = await kc.get_shell_msg(timeout=20)
            if reply.get("parent_header", {}).get("msg_id") == msg_id:
                break
        info = reply["content"].get("language_info") or {}
        if mode == "probe":
            language = info.get("name", "")
            implementation = reply["content"].get("implementation", "")
            print(
                json.dumps(
                    {
                        "version_language": "Python"
                        if language.lower() == "python"
                        else language,
                        "version": info.get("version", ""),
                        "kernel_implementation": "IPython"
                        if implementation == "ipython"
                        else implementation,
                        "kernel_version": reply["content"].get(
                            "implementation_version", ""
                        ),
                    }
                )
            )
            return
        import nbformat
        from nbclient import NotebookClient

        book = nbformat.read(source, as_version=4)
        book.metadata["language_info"] = info
        if runtime["kind"] != "live":
            book.metadata["kernelspec"] = {
                "name": km.kernel_name,
                "display_name": runtime["label"],
                "language": info.get("name", ""),
            }
        progress = CellProgress(scratch, book) if runtime.get("interactive") and runtime.get("editor_progress") else None

        class EditorClient(NotebookClient):
            def process_message(self, msg, cell, cell_index):
                result = super().process_message(msg, cell, cell_index)
                if progress and msg["msg_type"] in {
                    "execute_input", "stream", "execute_result", "display_data",
                    "update_display_data", "error", "clear_output",
                }:
                    progress.mark(cell_index)
                    display = (msg["content"].get("transient") or {}).get("display_id")
                    if display:
                        for index in self._display_id_map.get(display, {}):
                            progress.mark(index)
                return result

        # Sending comm updates from the IOPub callback can race execute_reply
        # on kernels with concurrent shell processing. Coalesce each Output's
        # streams, then publish only after the cell's reply and idle status.
        from nbclient.output_widget import OutputWidget
        changed_widgets = {}

        class BufferedOutput(OutputWidget):
            def sync_state(self):
                changed_widgets[self.comm_id] = self

        client = EditorClient(book, timeout=None, allow_errors=False)
        client.widget_registry["@jupyter-widgets/output"]["OutputModel"] = BufferedOutput
        client.kc = kc
        executed = []
        try:
            for index, cell in enumerate(book.cells):
                if progress and cell.cell_type == "code":
                    progress.active = index
                    progress.mark(index)
                    progress.flush()
                    meter = CellMeter(runtime, km)
                try:
                    await client.async_execute_cell(cell, index)
                    for widget in changed_widgets.values():
                        OutputWidget.sync_state(widget)
                    changed_widgets.clear()
                finally:
                    if progress and cell.cell_type == "code":
                        progress.usage[str(index)] = meter.finish()
                        progress.active = None
                        progress.mark(index)
                        progress.flush()
                    if cell.cell_type == "code" and (cell.execution_count is not None or cell.outputs):
                        executed.append(index)
            client.set_widgets_metadata()
        finally:
            if runtime.get("interactive"):
                book.metadata["atlas_executed_cells"] = executed
            if progress:
                book.metadata["atlas_cell_resources"] = progress.usage
            nbformat.write(book, destination)
    finally:
        if kc is not None:
            # A borrowed kernel belongs to its owner. Interrupt our running work on
            # cancellation, but never shut down the user's existing session.
            if interrupted and km is None and mode != "probe":
                kc.control_channel.send(kc.session.msg("interrupt_request"))
            kc.stop_channels()
        if km is not None and km.has_kernel:
            await km.shutdown_kernel(now=True)


if __name__ == "__main__":
    try:
        runtime = json.loads(sys.argv[2])
        with contextlib.ExitStack() as stack:
            if runtime.get("interactive_lock"):
                guard = stack.enter_context(open(runtime["interactive_lock"], "rb"))
                fcntl.flock(guard, fcntl.LOCK_EX)
            output = Path(runtime["editor_outputs"]) if runtime.get("editor_outputs") else None
            before = output_files(output) if output else {}
            try:
                asyncio.run(run(sys.argv[1], runtime, *sys.argv[3:]))
            finally:
                if output:
                    for name, stamp in output_files(output).items():
                        if before.get(name) != stamp:
                            target = Path(sys.argv[4]).parent / "files" / name
                            target.parent.mkdir(parents=True, exist_ok=True)
                            shutil.copyfile(output / name, target)
    except Exception as exc:
        print(str(exc) or type(exc).__name__, file=sys.stderr)
        raise SystemExit(1)
