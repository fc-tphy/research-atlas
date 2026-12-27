"""Bounded-memory PDF input for original downloads and local imports."""

import contextlib
import io
import mmap
import os
import stat
import tempfile

from pypdf import PdfReader

from .store import AtlasError, data_path, require


MEMORY_BYTES = 4 * 1024**2


def spool():
    return tempfile.SpooledTemporaryFile(max_size=MEMORY_BYTES, dir=data_path("runtime"))


def contents(stream):
    """Large buffers outlive their unlinked temporary file until the consumer closes them."""
    size = stream.tell()
    stream.seek(0)
    if size <= MEMORY_BYTES:
        return stream.read()
    return mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ)


def close(data):
    if isinstance(data, mmap.mmap):
        data.close()


def reader_input(data):
    if isinstance(data, (bytes, bytearray)):
        return io.BytesIO(data)
    data.seek(0)
    return data


def inspect(data):
    require(data[:5] == b"%PDF-", "文件签名不是 PDF")
    try:
        with PdfReader(reader_input(data)) as reader:
            pages = len(reader.pages)
            try:
                meta = reader.metadata or {}
            except Exception:
                # Some scans have valid pages but a broken or missing Info dictionary.
                meta = {}
            fields = {k: str(meta.get(k) or "").strip() for k in ("/Title", "/doi", "/DOI", "/Subject")}
    except Exception as exc:
        raise AtlasError("来源返回的 PDF 无法读取") from exc
    require(pages > 0, "来源返回空 PDF")
    return pages, fields


@contextlib.contextmanager
def snapshot(source, check=None):
    """Do not mmap a live file that may be replaced/truncated during verification."""
    before = os.fstat(source.fileno())
    require(stat.S_ISREG(before.st_mode), "请指定普通 PDF 文件")
    with spool() as target:
        while chunk := source.read(1024**2):
            if check:
                check()
            target.write(chunk)
        after = os.fstat(source.fileno())
        require((before.st_size, before.st_mtime_ns) == (after.st_size, after.st_mtime_ns)
                and target.tell() == before.st_size, "读取期间文件已改变，请重试", 409)
        data = contents(target)
    try:
        yield data
    finally:
        close(data)
