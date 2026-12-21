"""Read-only, bounded previews. Documents are data, never HTML, macros or scripts."""

import csv
import io
import json
import re
import struct
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

from .store import require

# Never expand archives to disk. These bounds are for the viewer only, not for
# saving, executing, copying or opening the original in its native application.
LIMIT = 1024 * 1024
MAX_ROWS, MAX_COLS = 500, 80
MAX_MEMBER = 8 * LIMIT
MAX_XML = 24 * LIMIT
OFFICE = {".docx", ".docm", ".pptx", ".pptm", ".xlsx", ".xlsm", ".odt", ".ods", ".odp"}
ARCHIVE = {".zip", ".npz", ".jar", ".whl", ".kmz", ".tar", ".tgz", ".gz", ".bz2", ".xz"}
RASTER = {".bmp", ".tif", ".tiff", ".ico", ".icns", ".avif", ".heic", ".heif",
          ".psd", ".jp2", ".jfif", ".jpe", ".ppm", ".pgm", ".pbm", ".pnm", ".tga"}
MEDIA = {
    ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".opus": "audio/ogg",
    ".flac": "audio/flac", ".aac": "audio/aac", ".m4a": "audio/mp4", ".oga": "audio/ogg",
    ".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
    ".ogv": "video/ogg", ".mkv": "video/x-matroska",
}
NATIVE = {".doc", ".xls", ".ppt", ".rtf", ".numbers", ".key", ".pages", ".7z", ".rar"}
IMAGES = {".jpg", ".jpeg", ".gif", ".png", ".webp", ".svg", ".avif"}
EXTRA = OFFICE | ARCHIVE | RASTER | MEDIA.keys() | NATIVE | IMAGES | {
    ".npy", ".eps", ".ps", ".csv", ".tsv", ".rst", ".org", ".json", ".xml", ".yaml",
    ".yml", ".log", ".py", ".jl", ".r", ".wl", ".ipynb", ".qmd", ".rmd", ".bib", ".toml",
}


def element_text(node, leaf="t"):
    return "".join(t.text or "" for t in node.iterfind(".//{*}" + leaf))


def col_index(address, default):
    name = re.match(r"([A-Z]{1,3})[0-9]+$", address)
    if not name:
        return default
    result = 0
    for char in name[1]:
        result = result * 26 + ord(char) - 64
    return result - 1


class Pages:
    """Bound the total response, including workbooks with repeated cells."""
    def __init__(self):
        self.items = []
        self.left = LIMIT
        self.cut = False
        self.cells = 20000

    def page(self, title="", table=False):
        if self.left <= 0 or len(self.items) >= 128 or (table and self.cells <= 0):
            self.cut = True
            return None
        item = {"title": title[:180], "rows" if table else "text": [] if table else ""}
        self.items.append(item)
        return item

    def text(self, item, text):
        if len(text) > self.left:
            self.cut = True
        item["text"] = text[:self.left]
        self.left -= len(item["text"])

    def row(self, item, cells):
        if self.left <= 0 or self.cells <= 0 or len(item["rows"]) >= MAX_ROWS:
            self.cut = True
            return False
        row = []
        for cell in cells:
            if len(row) >= MAX_COLS or self.cells <= 0 or self.left <= 0:
                self.cut = True
                break
            value = str(cell)
            out = value[:min(8192, self.left)]
            if len(value) != len(out):
                self.cut = True
            self.left -= len(out)
            self.cells -= 1
            row.append(out)
        item["rows"].append(row)
        return True


def workbook(xml, names, pages):
    strings = []
    if "xl/sharedStrings.xml" in names:
        strings = [element_text(node) for node in xml("xl/sharedStrings.xml").findall("{*}si")]
    # Relationship targets may be absolute paths *inside* the archive only.
    targets = {}
    if "xl/_rels/workbook.xml.rels" in names:
        for rel in xml("xl/_rels/workbook.xml.rels"):
            target = rel.get("Target", "")
            if rel.get("TargetMode") != "External":
                targets[rel.get("Id")] = target.lstrip("/") if target.startswith("/") else "xl/" + target
    for i, sheet in enumerate(xml("xl/workbook.xml").findall(".//{*}sheet"), 1):
        rid = next((v for k, v in sheet.attrib.items() if k.endswith("}id")), "")
        path = targets.get(rid, f"xl/worksheets/sheet{i}.xml")
        if path not in names:
            pages.cut = True
            continue
        item = pages.page(sheet.get("name", str(i)), table=True)
        if item is None:
            break
        for row in xml(path).iterfind(".//{*}row"):
            row_number = row.get("r", "")
            if row_number.isdecimal() and len(row_number) <= 7:
                while len(item["rows"]) + 1 < int(row_number):
                    if not pages.row(item, []):
                        break
            result = []
            for cell in row.findall("{*}c"):
                index = col_index(cell.get("r", ""), len(result))
                if index >= MAX_COLS:
                    pages.cut = True
                    continue
                value = cell.findtext("{*}v", "")
                if cell.get("t") == "s" and value.isdecimal() and len(value) < 10 and int(value) < len(strings):
                    value = strings[int(value)]
                elif cell.get("t") == "inlineStr":
                    value = element_text(cell)
                elif cell.get("t") == "b":
                    value = "TRUE" if value == "1" else "FALSE"
                elif not value and (formula := cell.findtext("{*}f")):
                    value = "=" + formula
                if index >= len(result):
                    result.extend([""] * (index + 1 - len(result)))
                result[index] = value
            if not pages.row(item, result):
                break


def office(book, suffix, pages):
    remaining = MAX_XML
    names = set(book.namelist())

    def xml(name):
        nonlocal remaining
        info = book.getinfo(name)
        require(info.file_size <= min(MAX_MEMBER, remaining), "Document preview size limit", 413)
        raw = book.read(info)
        remaining -= len(raw)
        require(b"<!DOCTYPE" not in raw.replace(b"\x00", b""), "Unsupported document structure", 422)
        return ET.fromstring(raw)

    if suffix in {".xlsx", ".xlsm"}:
        workbook(xml, names, pages)
    elif suffix in {".docx", ".docm"}:
        root = xml("word/document.xml")
        pages.text(pages.page(), "\n".join(element_text(n) for n in root.iterfind(".//{*}p")))
    elif suffix in {".pptx", ".pptm"}:
        slides = sorted((int(m[1]), n) for n in names if (m := re.fullmatch(r"ppt/slides/slide(\d{1,6})\.xml", n)))
        for index, path in slides:
            item = pages.page(str(index))
            if item is None:
                break
            pages.text(item, "\n".join(element_text(n) for n in xml(path).iterfind(".//{*}p")))
    else:
        root = xml("content.xml")
        if suffix == ".ods":
            for table in root.iterfind(".//{*}table"):
                title = next((v for k, v in table.attrib.items() if k.endswith("}name")), "")
                item = pages.page(title, table=True)
                if item is None:
                    break
                for row in table.iterfind(".//{*}table-row"):
                    values = []
                    for cell in row:
                        count = next((v for k, v in cell.attrib.items() if k.endswith("}number-columns-repeated")), "1")
                        n = min(MAX_COLS + 1, int(count[:6]))
                        values.extend(["".join(cell.itertext())[:8192]] * n)
                        if len(values) > MAX_COLS:
                            break
                    if not pages.row(item, values):
                        break
        else:
            slides = root.iterfind(".//{*}page") if suffix == ".odp" else [root]
            for i, slide in enumerate(slides, 1):
                item = pages.page(str(i) if suffix == ".odp" else "")
                if item is None:
                    break
                pages.text(item, "\n".join("".join(n.itertext()) for n in slide.iter()
                                          if n.tag.rsplit("}", 1)[-1] in {"p", "h"}))


def decode(raw, truncated=False):
    import codecs
    if raw.startswith((codecs.BOM_UTF32_LE, codecs.BOM_UTF32_BE)):
        encodings = ["utf-32"]
    elif raw.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
        encodings = ["utf-16"]
    elif b"\x00" in raw:
        return None
    else:
        encodings = ["utf-8-sig", "gb18030", "big5"]
    for encoding in encodings:
        try:
            text = codecs.getincrementaldecoder(encoding)().decode(raw, final=not truncated)
            if not re.search(r"[\x00-\x08\x0b\x0e-\x1a\x1c-\x1f]", text):
                return text
        except UnicodeError:
            pass
    return None


def array_preview(src, pages):
    """Only unpack primitive numbers. Never unpickle an object array."""
    start = src.read(8)
    require(start[:6] == b"\x93NUMPY" and len(start) == 8 and start[6] in (1, 2, 3),
            "Invalid NumPy file", 422)
    size = int.from_bytes(src.read(2 if start[6] == 1 else 4), "little")
    require(0 < size <= 65536, "Invalid NumPy header", 422)
    raw = src.read(size)
    require(len(raw) == size, "Incomplete NumPy header", 422)
    header = raw.decode("utf8" if start[6] == 3 else "latin1").strip()
    desc = re.search(r"""['"]descr['"]\s*:\s*['"]([<>=|])([bifu]\d)['"]""", header)
    shape = re.search(r"""['"]shape['"]\s*:\s*\(\s*(\d{1,16})\s*,\s*(\d{1,16})?\s*,?\s*\)""", header)
    code = {"b1": "?", "i1": "b", "i2": "h", "i4": "i", "i8": "q",
            "u1": "B", "u2": "H", "u4": "I", "u8": "Q", "f2": "e",
            "f4": "f", "f8": "d"}.get(desc[2] if desc else "")
    if not (shape and code and re.search(r"""['"]fortran_order['"]\s*:\s*False""", header)):
        pages.text(pages.page(), header)
        return
    rows, cols = int(shape[1]), int(shape[2] or 1)
    item = pages.page(table=True)
    if not rows or not cols:
        return
    cell = struct.Struct(("=" if desc[1] == "|" else desc[1]) + code)
    start = src.tell()
    require(src.seek(0, 2) >= start + rows * cols * cell.size, "Incomplete NumPy data", 422)
    pages.cut = rows > MAX_ROWS or cols > MAX_COLS
    for i in range(min(rows, MAX_ROWS)):
        src.seek(start + i * cols * cell.size)
        raw = src.read(cell.size * min(cols, MAX_COLS))
        if not pages.row(item, (v for v, in cell.iter_unpack(raw))):
            break


def notebook_preview(raw, pages):
    """Read saved cell sources and plain outputs only. No HTML or JS execution."""
    def text(value):
        if isinstance(value, list):
            return "".join(part for part in value if isinstance(part, str))
        return value if isinstance(value, str) else ""

    data = json.loads(raw)
    require(isinstance(data, dict) and isinstance(data.get("cells"), list), "Invalid notebook", 422)
    blocks = []
    left = LIMIT
    for cell in data["cells"]:
        if not isinstance(cell, dict):
            continue
        body = text(cell.get("source"))
        outputs = cell.get("outputs")
        if isinstance(outputs, list):
            for output in outputs:
                if not isinstance(output, dict):
                    continue
                values = output.get("data")
                saved = text(output.get("text")) or text(output.get("traceback"))
                if not saved and isinstance(values, dict):
                    saved = text(values.get("text/plain"))
                if saved:
                    body += "\n\n" + saved
        if body.strip():
            blocks.append(body[:left])
            left -= len(body) + 2
        if left <= 0:
            pages.cut = True
            break
    pages.text(pages.page(), "\n\n".join(blocks))


def content(name, src, size):
    """Accept a seekable binary stream. No extraction to the project directory."""
    suffix = Path(name).suffix.lower()
    pages = Pages()
    if suffix in OFFICE | {".zip", ".jar", ".whl", ".npz", ".kmz", ".epub"}:
        require(size <= 256 * LIMIT, "Archive too large for preview", 413)
        with zipfile.ZipFile(src) as book:
            require(len(book.filelist) <= 12000, "Too many archive entries", 413)
            if suffix in OFFICE:
                office(book, suffix, pages)
            elif suffix == ".epub":
                from .formats import sections
                require(size <= 32 * LIMIT and sum(i.file_size for i in book.filelist) <= MAX_XML,
                        "EPUB too large for preview", 413)
                src.seek(0)
                for section in sections({"filename": name, "id": ""}, src.read()):
                    item = pages.page(section["title"])
                    if item is None:
                        break
                    pages.text(item, section["body"])
            else:
                item = pages.page(table=True)
                for info in book.infolist():
                    if not pages.row(item, (info.filename, info.file_size)):
                        break
    elif suffix in {".tar", ".tgz", ".gz", ".bz2", ".xz"}:
        # The underlying compressed stream is bounded before tar parsing.
        import tarfile
        import gzip
        import bz2
        import lzma
        if suffix == ".tar":
            archive = src
        else:
            opener = {".xz": lzma.LZMAFile, ".bz2": bz2.BZ2File}.get(suffix, gzip.GzipFile)
            with (gzip.GzipFile(fileobj=src) if opener is gzip.GzipFile else opener(src)) as compressed:
                data = compressed.read(MAX_XML + 1)
            pages.cut = len(data) > MAX_XML
            if not name.lower().endswith((".tar.gz", ".tgz", ".tar.xz", ".tar.bz2")):
                result = plain(data[:4 * LIMIT], len(data), Path(Path(name).stem).suffix.lower())
                result["truncated"] = result.get("truncated", False) or pages.cut
                return result
            archive = io.BytesIO(data)
        with tarfile.open(fileobj=archive, mode="r:") as tar:
            item = pages.page(table=True)
            for info in tar:
                if not pages.row(item, (info.name, info.size)):
                    break
    elif suffix == ".npy":
        array_preview(src, pages)
    elif suffix == ".ipynb":
        require(size <= 12 * LIMIT, "Notebook too large to preview", 413)
        notebook_preview(src.read(size), pages)
    elif suffix in NATIVE:
        return {"pages": [], "fallback": "native"}
    else:
        return plain(src.read(4 * LIMIT), size, suffix)
    return {"pages": pages.items, "truncated": pages.cut}


def plain(raw, size, suffix=""):
    pages = Pages()
    pages.cut = len(raw) < size
    text = decode(raw, pages.cut)
    if text is None:
        return {"pages": [], "fallback": "binary"}
    if suffix in {".csv", ".tsv"}:
        item = pages.page(table=True)
        try:
            for row in csv.reader(io.StringIO(text), delimiter="\t" if suffix == ".tsv" else ","):
                if not pages.row(item, row):
                    break
        except csv.Error:
            pages = Pages()
            pages.cut = len(raw) < size
            pages.text(pages.page(), text)
    else:
        pages.text(pages.page(), text)
    return {"pages": pages.items, "truncated": pages.cut}
