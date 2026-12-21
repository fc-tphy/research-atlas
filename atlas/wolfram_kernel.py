"""Jupyter transport for file-scoped sessions using the selected Wolfram executable."""

import json
import os
import secrets
import select
import signal
import subprocess
import sys
import threading
from pathlib import Path

from ipykernel.kernelapp import IPKernelApp
from ipykernel.kernelbase import Kernel


class WolframKernel(Kernel):
    implementation = "Research Atlas"
    implementation_version = "1"
    language = "Wolfram Language"
    language_info = {"name": language, "mimetype": "text/x-mathematica", "file_extension": ".wl"}
    banner = "Wolfram Language"
    process = None
    evaluating = False
    interrupt_sent = False

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        tty = os.environ.pop("ATLAS_WL_TTY", "")
        self.terminal = tuple(map(int, tty.split(","))) if tty else None
        self.lock = threading.Lock()

    def _send_interrupt_children(self):
        if not self.terminal:
            return super()._send_interrupt_children()
        # The jobs worker and the interrupt button can both send a request.
        # Never signal the bridge itself or interrupt the following input.
        with self.lock:
            if self.evaluating and not self.interrupt_sent and self.process.poll() is None:
                self.interrupt_sent = True
                self.process.send_signal(signal.SIGINT)

    def lines(self, proc):
        if not self.terminal:
            yield from proc.stdout
            return
        master, _ = self.terminal
        pending = bytearray()
        while True:
            # The bridge holds the slave for restarts, so an engine exit
            # doesn't close the descriptor. Check its status when idle.
            if not select.select([master], [], [], 0.25)[0]:
                if proc.poll() is not None:
                    return
                continue
            chunk = os.read(master, 65536)
            if not chunk:
                return
            pending.extend(chunk)
            while (end := pending.find(b"\n")) != -1:
                yield pending[:end + 1].decode("utf-8", "replace")
                del pending[:end + 1]
            if self.interrupt_sent and pending == b"Interrupt> ":
                # Abort just this evaluation. CheckAbort returns to the
                # same kernel, preserving definitions and live controls.
                os.write(master, b"a\n")
                pending.clear()

    def stop_engine(self):
        if self.process is None:
            return
        proc, self.process = self.process, None
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        if proc.stdin:
            proc.stdin.close()
            proc.stdout.close()

    def do_shutdown(self, restart):
        self.stop_engine()
        return super().do_shutdown(restart)

    def do_execute(self, code, silent, store_history=True, user_expressions=None, allow_stdin=False, **kwargs):
        # The live-view endpoint sends parameter values in a silent Jupyter
        # request. No user text goes into the command stream or cell history.
        update = user_expressions.get("atlas_widget") if silent and not code and user_expressions else None
        marker = "ATLAS_" + secrets.token_hex(18)
        scratch = Path(os.environ["TMPDIR"])
        source = scratch / (marker + ".wl")
        result = source.with_suffix(".json")
        request = source.with_suffix(".json.in")
        try:
            if self.process is None or self.process.poll() is not None:
                self.stop_engine()
                if update is not None:
                    raise RuntimeError("Rerun the cell to reconnect the controls.")
                script = Path(__file__).with_name("wolfram_session.wls")
                # -script consumes a script file and does not expose a stdin
                # stream. Use the kernel's line-oriented evaluation loop instead.
                if Path(ENGINE).name.casefold().startswith("wolframscript"):
                    raise RuntimeError("Select a local WolframKernel executable for interactive cells.")
                stream = subprocess.PIPE
                args = [ENGINE, "-noprompt"]
                if self.terminal:
                    import termios
                    _, stream = self.terminal
                    termios.tcflush(stream, termios.TCIOFLUSH)
                    args.append("-rawterm")
                self.process = subprocess.Popen(
                    args, stdin=stream, stdout=stream,
                    stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace",
                    bufsize=1, env={**os.environ, "ATLAS_WL_BRIDGE": str(script)},
                )
                self.write('Get[Environment["ATLAS_WL_BRIDGE"]];\n')
            if update is None:
                source.write_text(code, encoding="utf-8")
                call = f'evaluate["{marker}", {self.execution_count}]'
            else:
                request.write_text(update, encoding="utf-8")
                call = f'refresh["{marker}"]'
            proc = self.process
            self.write(
                # Also guard rendering, which may itself start a long computation.
                f'CheckAbort[Atlas`Private`{call}, $Aborted];'
                f'WriteString["stdout", "{marker}\\n"];\n'
            )
            with self.lock:
                self.evaluating = True
            last = ""
            for line in self.lines(proc):
                if line.rstrip().endswith(marker):
                    if not result.is_file():
                        raise RuntimeError(last or "Wolfram did not return cell data.")
                    leading = line[:line.rindex(marker)]
                    if leading and not silent:
                        self.send_response(self.iopub_socket, "stream", {"name": "stdout", "text": leading})
                    break
                last = line.strip() or last
                if not silent:
                    self.send_response(self.iopub_socket, "stream", {"name": "stdout", "text": line})
            else:
                raise RuntimeError(last or "Wolfram Engine exited before returning a result.")
            reply = json.loads(result.read_bytes())
            if reply.get("error"):
                raise RuntimeError(reply["error"])
            if reply.get("data") and not silent:
                self.send_response(self.iopub_socket, "execute_result", {
                    "execution_count": self.execution_count, "data": reply["data"], "metadata": {},
                })
            expressions = {"atlas_widget": reply["data"]} if update is not None else {}
            return {"status": "ok", "execution_count": self.execution_count, "payload": [], "user_expressions": expressions}
        except (OSError, RuntimeError, ValueError, KeyboardInterrupt) as exc:
            if isinstance(exc, KeyboardInterrupt):
                self.stop_engine()
            value = str(exc) or "Evaluation interrupted. The Wolfram process will start fresh on the next input."
            msg = {"ename": type(exc).__name__, "evalue": value, "traceback": [value]}
            if not silent:
                self.send_response(self.iopub_socket, "error", msg)
            return {"status": "error", "execution_count": self.execution_count, **msg}
        finally:
            with self.lock:
                self.evaluating = self.interrupt_sent = False
            source.unlink(missing_ok=True)
            result.unlink(missing_ok=True)
            request.unlink(missing_ok=True)

    def write(self, line):
        if self.terminal:
            os.write(self.terminal[0], line.encode("utf-8"))
        else:
            self.process.stdin.write(line)
            self.process.stdin.flush()


if __name__ == "__main__":
    ENGINE = sys.argv.pop(1)
    IPKernelApp.launch_instance(kernel_class=WolframKernel)
