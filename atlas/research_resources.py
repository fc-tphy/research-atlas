"""Resource use of one Atlas-launched computation and its local subprocesses."""

import os
import signal
import sys
import threading
import time

import psutil


class RunResources:
    def __init__(self, process, started, *, external_kernel=False, kernel_process=None):
        self.process = process
        self.started = started
        self.started_at = time.time() - (time.monotonic() - started)
        self.external_kernel = external_kernel
        self.kernel_process = kernel_process
        self.done = threading.Event()
        self.ended = None
        self.exit_usage = None
        self.last_sample = None
        self.previous_cpu = {}
        self.cpu_seconds = 0.0
        self.peak_memory = None
        self.partial = False
        try:
            self.root = None if external_kernel else psutil.Process(kernel_process[0] if kernel_process else process.pid)
            if kernel_process and self.root:
                if self.root.create_time() == kernel_process[1]:
                    self._sample_tree()
                    self.cpu_seconds = 0.0  # Exclude CPU time spent on earlier cells.
                else:
                    self.root = None
                    self.partial = True
        except psutil.NoSuchProcess:
            self.root = None
        except (psutil.Error, OSError):
            self.root = None
            self.partial = True
        threading.Thread(target=self._wait, daemon=True).start()

    def _wait(self):
        # Only this thread reaps this PID. wait4 includes short-lived children
        # the launcher waited for, even when they exit between live samples.
        try:
            if hasattr(os, "wait4"):
                _, status, self.exit_usage = os.wait4(self.process.pid, 0)
                self.process.returncode = os.waitstatus_to_exitcode(status)
            else:
                self.process.wait()
        except (ChildProcessError, OSError):
            self.process.wait()
        finally:
            self.ended = time.monotonic()
            self.done.set()

    def stop(self, *, notebook):
        if self.done.is_set():
            return
        try:
            if notebook:
                # The notebook runner interrupts and disconnects a borrowed kernel.
                os.kill(self.process.pid, signal.SIGTERM)
                if self.done.wait(5):
                    return
            os.killpg(self.process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        self.done.wait()

    def _sample_tree(self):
        if self.root is None:
            return None, None
        tree_available = True
        try:
            children = self.root.children(recursive=True)
        except psutil.NoSuchProcess:
            return None, None
        except (psutil.Error, OSError):
            children = []
            self.partial = True
            tree_available = False
        observed = {}
        rss = None
        for process in [self.root, *children]:
            try:
                with process.oneshot():
                    times = process.cpu_times()
                    cpu = times.user + times.system
                    observed[process] = cpu
                    self.cpu_seconds += max(0, cpu - self.previous_cpu.get(process, 0))
                    rss = (rss or 0) + process.memory_info().rss
            except psutil.NoSuchProcess:
                continue
            except (psutil.Error, OSError):
                self.partial = True
                if process in self.previous_cpu and process not in observed:
                    observed[process] = self.previous_cpu[process]
        if not tree_available:
            # A temporarily inaccessible descendant may reappear at the next sample.
            self.previous_cpu.update(observed)
        else:
            self.previous_cpu = observed
        return (self.cpu_seconds if observed else None), rss

    def snapshot(self):
        finished = self.done.is_set()
        stamp = self.ended if finished else time.monotonic()
        elapsed = max(0.0, stamp - self.started)
        usage = {
            "scope": "external_kernel" if self.external_kernel else "process_tree",
            "started_at": self.started_at,
            "elapsed_seconds": elapsed,
            "finished": finished,
        }
        if self.external_kernel:
            return usage

        cpu = rss = percent = None
        if finished:
            if self.kernel_process:
                cpu, rss = self._sample_tree()
                if rss is not None:
                    self.peak_memory = max(self.peak_memory or 0, rss)
                if cpu is None and self.last_sample:
                    cpu = self.cpu_seconds
            elif self.exit_usage is not None:
                native = self.exit_usage
                cpu = max(self.cpu_seconds, native.ru_utime + native.ru_stime)
                native_peak = native.ru_maxrss * (
                    1 if sys.platform == "darwin" else 1024
                )
                if native_peak:
                    self.peak_memory = max(self.peak_memory or 0, native_peak)
            elif self.last_sample is not None:
                cpu = self.cpu_seconds
        else:
            cpu, rss = self._sample_tree()
            if rss is not None:
                self.peak_memory = max(self.peak_memory or 0, rss)
            if cpu is not None:
                if self.last_sample is not None:
                    last_time, last_cpu = self.last_sample
                    if stamp > last_time:
                        percent = 100 * (cpu - last_cpu) / (stamp - last_time)
                self.last_sample = stamp, cpu
        return {
            **usage,
            "cpu_percent": percent,
            "cpu_seconds": cpu,
            "average_cpu_percent": 100 * cpu / elapsed
            if finished and elapsed and cpu is not None
            else None,
            "rss_bytes": rss,
            "peak_rss_bytes": self.peak_memory,
            "partial": self.partial,
        }
