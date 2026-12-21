"""Wake the library's local job worker after a transaction commits."""

import os
import select
import stat
import time
from contextlib import contextmanager

from .store import data_path


def notify():
    path = data_path("runtime") / "jobs.wakeup"
    try:
        fd = os.open(path, os.O_WRONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    except OSError:
        return  # Offline workers recover pending work from SQLite on startup.
    try:
        if stat.S_ISFIFO(os.fstat(fd).st_mode):
            os.write(fd, b"1")
    except OSError:
        pass  # A full pipe already has a wake-up pending.
    finally:
        os.close(fd)


@contextmanager
def listener():
    path = data_path("runtime") / "jobs.wakeup"
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = None
    try:
        try:
            os.mkfifo(path, 0o600)
        except FileExistsError:
            pass
        candidate = os.open(path, os.O_RDWR | os.O_NONBLOCK | os.O_NOFOLLOW)
        if stat.S_ISFIFO(os.fstat(candidate).st_mode):
            fd = candidate
        else:
            os.close(candidate)
    except OSError:
        pass

    def wait(seconds):
        if fd is None:
            time.sleep(seconds)
        elif select.select([fd], [], [], seconds)[0]:
            try:
                os.read(fd, 65536)
            except BlockingIOError:
                pass  # Another listener consumed this notification first.

    try:
        yield wait
    finally:
        if fd is not None:
            os.close(fd)
