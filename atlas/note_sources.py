"""Cite objects from an immutable PDF or its accompanying TeX in a reading notebook."""
import io
import math
import re
import struct
import zlib

from pypdf import PdfReader, PdfWriter, Transformation
from pypdf.generic import ContentStream, RectangleObject

from . import library
from .store import require


def _source_tex(c, asset, label, quote):
    """Use an explicitly tagged equation or verified source text; numbering by position is unreliable."""
    found = set()
    for row in c.execute("SELECT id FROM assets WHERE version=? AND lower(filename) LIKE '%.tex'", (asset["version"],)):
        source = library.asset_bytes(library.asset(c, row[0])).decode("utf-8", errors="replace")
        source = re.sub(r"(?<!\\)%[^\n]*", "", source)
        for m in re.finditer(r"\\begin\{(equation\*?|align\*?|gather\*?|displaymath)\}([\s\S]*?)\\end\{\1\}", source):
            body = m[2].strip()
            tags = re.findall(r"\\tag\*?\{([^{}]+)\}", body)
            names = re.findall(r"\\label\{([^{}]+)\}", body)
            math_body = re.sub(r"\\(?:label|tag\*?)\{[^{}]*\}", "", body).strip()
            exact_tag = label and (label in tags or any(n in ("eq:"+label,"equation:"+label) for n in names))
            if exact_tag or (quote and "".join(quote.split()) == "".join(math_body.split())):
                if m[1].startswith(("align", "gather")):
                    env = "aligned" if m[1].startswith("align") else "gathered"
                    math_body = "\\begin{" + env + "}\n" + math_body + "\n\\end{" + env + "}"
                found.add(math_body)
    if len(found) == 1:
        return found.pop()


def _literal_math(text):
    # Only transcribe an explicit, one-line mathematical expression. Stacked
    # fractions, matrices and drawings keep their original PDF representation.
    if not text or len(text) > 450 or "\n" in text:
        return
    math_text = text.strip().strip("$")
    if not re.search(r"[=<>≤≥≈≃∝]", math_text) or re.search(r"\b[A-Za-z]{5,}\b|[#$%{}\\]", math_text):
        return
    symbols = {"α":"\\alpha ", "β":"\\beta ", "γ":"\\gamma ", "δ":"\\delta ", "Δ":"\\Delta ",
               "θ":"\\theta ", "λ":"\\lambda ", "μ":"\\mu ", "π":"\\pi ", "σ":"\\sigma ",
               "φ":"\\phi ", "ω":"\\omega ", "Ω":"\\Omega ", "∝":"\\propto ", "≤":"\\le ",
               "≥":"\\ge ", "≈":"\\approx ", "≃":"\\simeq ", "×":"\\times ", "−":"-", "·":"\\cdot "}
    supers, subs = "⁰¹²³⁴⁵⁶⁷⁸⁹", "₀₁₂₃₄₅₆₇₈₉"
    for alphabet, op in [(supers,"^"), (subs,"_")]:
        math_text = re.sub("["+alphabet+"]+", lambda m:op+"{"+ "".join(str(alphabet.index(ch)) for ch in m[0])+"}", math_text)
    if re.search(r"[^A-Za-z0-9+/\-^_{}=<>().,\s" + "".join(symbols) + "]", math_text):
        return
    return "".join(symbols.get(c,c) for c in math_text)


def _math_line(page, region, label):
    """Read a single baseline from the selected original, never flatten stacked formulae."""
    content = page.get_contents()
    if content is None or any(op == b"Tr" and args and int(args[0]) == 3 for args,op in content.operations):
        return
    l,b,r,t = region
    pieces = []
    def visit(text, cm, tm, font, size):
        if not text.strip():
            return
        matrix = Transformation(tuple(tm)).transform(Transformation(tuple(cm)))
        x,y = matrix.apply_on((0,0))
        em = abs(size) * math.hypot(matrix.ctm[2],matrix.ctm[3])
        if not (l-1 <= x <= r+1 and b <= y + .32*em <= t):
            return
        pieces.append((x,y,em,text.strip()))
    page.extract_text(visitor_text=visit)
    if not pieces:
        return
    max_h = max(row[2] for row in pieces)
    if max(row[1] for row in pieces)-min(row[1] for row in pieces) > max_h*.28:
        return
    words = [v[3] for v in sorted(pieces)]
    text = " ".join(words)
    if label:
        text = re.sub(r"\s*\("+re.escape(label)+r"\)\s*$","",text)
    return _literal_math(text)


def _images(stream, resources, reader, transform, depth=0):
    if stream is None or not resources or depth > 8:
        return
    resources = resources.get_object()
    objects = resources.get("/XObject", {})
    objects = objects.get_object() if hasattr(objects, "get_object") else objects
    stack = []
    for args, op in ContentStream(stream, reader).operations:
        if op == b"q":
            stack.append(transform)
        elif op == b"Q" and stack:
            transform = stack.pop()
        elif op == b"cm":
            transform = Transformation(tuple(float(v) for v in args)).transform(transform)
        elif op == b"Do" and args and args[0] in objects:
            obj = objects[args[0]].get_object()
            if obj.get("/Subtype") == "/Form":
                form = Transformation(tuple(float(v) for v in obj.get("/Matrix", [1,0,0,1,0,0]))).transform(transform)
                yield from _images(obj, obj.get("/Resources", resources).get_object(), reader, form, depth+1)
            elif obj.get("/Subtype") == "/Image":
                points = [transform.apply_on(p) for p in ((0,0),(0,1),(1,0),(1,1))]
                yield obj, (min(p[0] for p in points), min(p[1] for p in points),
                            max(p[0] for p in points), max(p[1] for p in points))


def _original_image(page, reader, region):
    box_area = (region[2]-region[0])*(region[3]-region[1])
    matches = []
    overlaps = 0
    for obj, (l,b,r,t) in _images(page.get_contents(), page.get("/Resources"), reader, Transformation()):
        overlap = max(0,min(r,region[2])-max(l,region[0]))*max(0,min(t,region[3])-max(b,region[1]))
        if overlap > max(1,box_area*.005):
            overlaps += 1
        if overlap > .82*(r-l)*(t-b) and overlap > .70*box_area:
            matches.append(obj)
    if len(matches) != 1 or overlaps != 1:
        return
    # A raster may have separate axis labels, legends or math painted over it.
    # Keep that drawing together when those text objects intersect the selection.
    overlaid = False
    def text_in_image(text, cm, tm, font, size):
        nonlocal overlaid
        if text.strip():
            x,y = Transformation(tuple(tm)).transform(Transformation(tuple(cm))).apply_on((0,0))
            if region[0] <= x <= region[2] and region[1] <= y <= region[3]:
                overlaid = True
    page.extract_text(visitor_text=text_in_image)
    if overlaid:
        return
    obj = matches[0]
    if any(k in obj for k in ("/SMask", "/Mask", "/Decode")) or obj.get("/ImageMask"):
        return
    colors = obj.get("/ColorSpace")
    if colors not in ("/DeviceRGB", "/DeviceGray") or int(obj.get("/BitsPerComponent",0)) != 8:
        return
    w,h = int(obj["/Width"]),int(obj["/Height"])
    if not 0 < w*h <= 24_000_000:
        return
    filters = obj.get("/Filter", [])
    if not isinstance(filters, list):
        filters = [filters]
    raw = obj.get_data()
    if filters and filters[-1] == "/DCTDecode" and raw.startswith(b"\xff\xd8"):
        return "jpg", raw
    channels = 3 if colors == "/DeviceRGB" else 1
    if len(raw) != w*h*channels:
        return
    def chunk(tag,data):
        return struct.pack(">I",len(data))+tag+data+struct.pack(">I",zlib.crc32(tag+data))
    pixels = b"".join(b"\0"+raw[i:i+w*channels] for i in range(0,len(raw),w*channels))
    return "png", (b"\x89PNG\r\n\x1a\n"+chunk(b"IHDR",struct.pack(">IIBBBBB",w,h,8,2 if channels==3 else 0,0,0,0))
                   +chunk(b"IDAT",zlib.compress(pixels))+chunk(b"IEND",b""))


def cite(c, asset, loc, kind, label):
    quote = loc.get("quote","")
    if kind == "text" and quote:
        return None, None, None
    require(asset["filename"].lower().endswith(".pdf"), "需要 PDF 原件")
    reader = PdfReader(io.BytesIO(library.asset_bytes(asset)))
    page = reader.pages[int(loc.get("pdf_page_index",0))]
    rects = loc["rects"]
    require(rects and all(r[2]>r[0] and r[3]>r[1] for r in rects), "需要原文选区")
    x0,y0,x1,y1 = map(float,page.cropbox)
    w,h = x1-x0,y1-y0
    left = x0+w*min(r[0] for r in rects)
    right = x0+w*max(r[2] for r in rects)
    bottom = y1-h*max(r[3] for r in rects)
    top = y1-h*min(r[1] for r in rects)
    require(all(math.isfinite(v) for v in (left,bottom,right,top)), "需要原文选区")
    if kind == "equation":
        math_body = _source_tex(c, asset, label, quote) or _literal_math(quote) or (not quote and _math_line(page,(left,bottom,right,top),label))
        if math_body:
            return None, None, math_body
    else:
        original = _original_image(page, reader, (left,bottom,right,top))
        if original:
            return original[0], original[1], None
    # Preserve drawing operators, fonts and image objects; cropping the PDF has
    # no dependency on screen pixels, browser zoom or the current reader theme.
    page.cropbox = RectangleObject((left,bottom,right,top))
    writer = PdfWriter()
    dest = writer.add_blank_page(width=right-left,height=top-bottom)
    dest.merge_translated_page(page,-left,-bottom,over=False)
    if page.rotation:
        dest.rotate(page.rotation)
    if "/Annots" in dest:
        del dest["/Annots"]
    stream = io.BytesIO()
    writer.write(stream)
    return "pdf", stream.getvalue(), None
