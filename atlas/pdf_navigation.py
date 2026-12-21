"""Reading destinations grounded in a particular PDF's printed text and page coordinates."""
import json
import math
import re
import unicodedata
from collections import defaultdict

from .store import db, dump, require, set_setting, setting


def normalized(text):
    return " ".join(unicodedata.normalize("NFKC", text).split())


def page_text(page):
    """Return searchable text and positioned lines in the PDF's default viewing orientation."""
    crop = page.cropbox
    width, height = float(crop.width), float(crop.height)
    lines = []
    image_page = False
    hidden_text = False
    resources = page.get("/Resources") or {}
    objects = resources.get_object().get("/XObject") if resources else None
    xobjects = objects.get_object() if objects else {}

    def operand(op, args, cm, tm):
        nonlocal image_page, hidden_text
        if op == b"Tr" and args and args[0] == 3:
            hidden_text = True
        if op == b"Do" and args and args[0] in xobjects and width and height:
            obj = xobjects[args[0]].get_object()
            if obj.get("/Subtype") == "/Image" and abs(cm[0]*cm[3] - cm[1]*cm[2]) > .42*width*height:
                image_page = True

    def visit(text, cm, tm, font, size):
        if not text.strip() or width <= 0 or height <= 0:
            return
        a, b, c, d, e, f = cm
        x = tm[4] * a + tm[5] * c + e
        y = tm[4] * b + tm[5] * d + f
        em = abs(size) * math.hypot(tm[2] * a + tm[3] * c, tm[2] * b + tm[3] * d)
        if not all(math.isfinite(v) for v in (x, y, em)):
            return
        for index, row in enumerate(text.splitlines()):
            row = normalized(row)
            if not row:
                continue
            left = (x - float(crop.left)) / width
            top = 1 - (y + em * .65 - index * em - float(crop.bottom)) / height
            for _ in range((page.rotation % 360) // 90):
                left, top = 1 - top, left
            if 0 <= left <= 1 and 0 <= top <= 1:
                lines.append([row, round(left, 5), round(top, 5)])

    body = page.extract_text(visitor_text=visit, visitor_operand_before=operand) or ""
    links = 0
    annotations = page.get("/Annots")
    objects = annotations.get_object() if annotations is not None else []
    for item in objects if isinstance(objects, list) else []:
        annotation = item.get_object()
        if not isinstance(annotation, dict) or annotation.get("/Subtype") != "/Link":
            continue
        action = annotation.get("/A")
        action = action.get_object() if action is not None else None
        if annotation.get("/Dest") is not None or (isinstance(action, dict) and action.get("/S") == "/GoTo"):
            links += 1
    damaged = weak_text(body)
    corrupt_encoding = body.count("\ufffd") + body.count("(cid:") > 2 or (
        damaged and any(0xE000 <= ord(ch) <= 0xF8FF for ch in body)
    )
    return body, {"reader_lines": lines, "internal_links": links,
                  "needs_ocr": not body.strip() or corrupt_encoding or image_page and (damaged or hidden_text),
                  "weak_text": damaged}


def weak_text(text):
    letters = sum(ch.isalpha() for ch in text)
    damaged = text.count("\ufffd") + text.count("(cid:") + sum(0xE000 <= ord(ch) <= 0xF8FF for ch in text)
    return letters < 40 or damaged > max(2, letters // 50)


REFS = re.compile(r"^(?:references|bibliography|literature cited|参考文献)[.:]?$", re.I)
MAIN = re.compile(r"^((?:[IVXLCDM]+|\d+(?:\.\d+){0,4})[.)]?)\s+([^\W\d_].+)$")
SUB = re.compile(r"^\(?([a-z])\)\s+([A-Z][^\n]+)$")
CAPTION = re.compile(r"^(fig(?:ure)?\.?|tables?\.?|tab\.|图|表)\s*([A-Z]?\d+(?:\.\d+)*|[IVXLCDM]+)(?=\W|$)(.*)", re.I)
NUMBER = re.compile(r"^\s*(?:\[(\d+)\]|(\d+)[.)])\s*")
YEAR = re.compile(r"(?<!\d)((?:17|18|19|20)\d{2})([a-z]?)", re.I)
SURNAME = re.compile(r"^([^\W\d_][\w’'-]+),", re.U)
REPEAT = re.compile(r"^\s*(?:[.—–-]+|_{2,})\s*(?=(?:17|18|19|20)\d{2})")


def index_key(a):
    return "pdf-navigation:3:" + a["id"]


def previous(c, a):
    for version in (2, 1):
        index = setting(c, f"pdf-navigation:{version}:" + a["id"])
        if index and index.get("sha") == a["sha"]:
            return index


def cached(c, a):
    index = setting(c, index_key(a))
    return index if index and index["sha"] == a["sha"] else None


def coordinates(a, check=None):
    """Recover missing page geometry without reimporting a work or scheduling a review."""
    from . import formats, library
    with db() as c:
        if previous(c, a):
            stored = c.execute("SELECT seq,body,data FROM extraction_sections WHERE asset=? ORDER BY seq",
                               (a["id"],)).fetchall()
            if stored and len(stored) == a["pages"] and all(r["seq"] == n for n, r in enumerate(stored)):
                parts = [{"body": r["body"], "data": json.loads(r["data"])} for r in stored]
                if all("reader_lines" in p["data"] for p in parts):
                    return parts
    return formats.sections(a, library.asset_bytes(a), check)


def install_coordinates(c, a, parts):
    from . import library
    aid = a["id"]
    require(library.asset(c, aid)["sha"] == a["sha"], "PDF 已更改", 409)
    index = cached(c, a)
    if index:
        return index, False
    for i, part in enumerate(parts):
        c.execute("""UPDATE extraction_sections SET data=json_patch(data, json(?))
                     WHERE asset=? AND seq=?""", (dump(part["data"]), aid, i))
    pages = [part["data"] for part in parts]
    for seq, encoded in c.execute("""SELECT seq, json_extract(data,'$.ocr_lines') FROM extraction_sections
                                    WHERE asset=? AND json_extract(data,'$.ocr_lines') IS NOT NULL""", (aid,)):
        if 0 <= seq < len(pages):
            pages[seq]["ocr_lines"] = json.loads(encoded)
    index = build(c, a, pages)
    pending = False
    if any(not p["body"].strip() and not p["data"].get("ocr_lines") for p in parts):
        from .jobs import enqueue, job
        task = enqueue(c, "ocr", {"asset": aid}, "ocr:" + aid + ":coordinates")
        pending = job(c, task)["status"] in ("queued", "running")
    return index, pending


def scan(a, pages):
    targets, ocr = [], {}
    in_refs = False
    last_main = ""
    last_sub = ""
    native = 0
    for page, data in enumerate(pages):
        rows = data.get("reader_lines", [])
        if data.get("ocr_lines"):
            ocr[str(page)] = data["ocr_lines"]
            rows = [[line["text"], *line["box"][:2]] for line in data["ocr_lines"]]
        native += data.get("internal_links", 0)
        previous = None
        last_y = 0
        column_authors = {}
        for text, x, y in rows:
            def add(kind, label, **extra):
                target = dict(kind=kind, label=label, quote=text, page=page, x=x, y=y, **extra)
                targets.append(target)
                return target

            if REFS.fullmatch(text):
                in_refs = True
                add("section", text, title=text, depth=1)
                continue
            number = NUMBER.match(text)
            year = YEAR.search(text)
            surname = SURNAME.match(text[number.end():] if number else text)
            col = "left" if x < .5 else "right"
            repeated = REPEAT.match(text)
            plausible_number = number and (in_refs or (year and number[1] and int(number[1]) < 1900))
            if plausible_number or (in_refs and year and (surname or repeated)):
                author = surname[1] if surname else column_authors.get(col, "") if repeated else ""
                if author:
                    column_authors[col] = author
                date = (year[1] + year[2]).lower() if year else ""
                label = (number[1] or number[2]) if number else author + " " + date
                previous = add("citation", label, author=author, year=date, text=text)
                last_y = y
                continue
            if (in_refs and previous and x >= previous["x"] - .004 and x < previous["x"] + .12
                    and 0 < y - last_y < .026 and not re.match(r"^(?:©|\w+ [A-Z].*:)", text)):
                previous["text"] += " " + text
                last_y = y
                continue
            previous = None
            cap = CAPTION.match(text)
            if cap:
                tail = cap[3].strip()
                # Standalone TABLE labels are common in scans. Inline references have prose after the number.
                if not tail or re.match(r"^[.:：—–(]", tail):
                    kind = "table" if cap[1].lower().startswith(("tab", "表")) else "figure"
                    add(kind, cap[2], priority=3 if re.search(r"[—–]|:\s", tail) else 2 if tail else 1)
                continue
            if in_refs:
                continue
            if len(text) <= 95 and not text.endswith((";", "?", "!", ",")):
                heading = text
                # Correct common scan confusions only between consecutive Roman headings.
                suspect = re.fullmatch(r"(H|ll|in|lll)\.\s+(.+)", text)
                if suspect and suspect[2].isupper() and x > .2:
                    expected = {"I": ("II", ("H", "ll")), "II": ("III", ("in", "lll"))}.get(last_main)
                    if expected and suspect[1] in expected[1]:
                        heading = expected[0] + ". " + suspect[2]
                main = MAIN.match(heading)
                sub = SUB.match(unicodedata.normalize("NFKD", heading[0])[0] + heading[1:])

                if (main and not re.search(r"[=<>#]", heading) and not text.endswith(".")
                        and main[2][0].isupper() and len(main[2].split()) <= 12
                        and not re.search(r"\bVol\.\s*\d", text, re.I)):
                    label = main[1].rstrip(".)")
                    roman_list_item = (re.fullmatch(r"[IVXLCDM]+", last_main) and label.isdigit()
                                       and main[1].endswith(".") and x < .25 and not main[2].isupper())
                    if not roman_list_item and (re.fullmatch("[IVXLCDM]+", label) and main[1].endswith(".") or
                            re.fullmatch(r"\d{1,2}(?:\.\d+)*", label)):
                        last_main = label.split(".")[0]
                        last_sub = ""
                        add("section", label, title=heading, depth=1 + label.count("."))
                elif sub and not re.search(r"[=<>]", text):
                    nested = sub[1] in ("i", "v", "x") and last_sub
                    if not nested:
                        last_sub = sub[1]
                    add("section", last_main + (last_sub if nested else "") + sub[1],
                        title=text, depth=3 if nested else 2)
                elif re.fullmatch(r"abstract|acknowledg[e]?ments?|summary|appendix(?:\s+[a-z])?|摘要|结论", text, re.I):
                    add("section", text, title=text, depth=1)
            equation = re.search(r"\(\s*([A-Z]?\d+(?:[.-]\d+)*[a-z]?)\s*\)[.,]?$", text, re.I)
            if equation and equation.start() and (not re.search(r"[=≃≈∑∫]", text[:equation.start()])
                    or re.match(r"[A-Za-z]{3,}\s", text)):
                equation = None
            if equation:
                add("equation", equation[1])
    return {"asset": a["id"], "sha": a["sha"], "internal_links": native, "targets": targets, "ocr": ocr}


def build(c, a, pages):
    existing = cached(c, a) or previous(c, a)
    result = scan(a, pages)
    result["optical_pages"] = [i for i, part in enumerate(pages) if part.get("optical_preferred")]
    if any(part.get("supplemental_lines") for part in pages):
        optical = [{**part, "ocr_lines": part.get("supplemental_lines") or part.get("ocr_lines")} for part in pages]
        nearby = defaultdict(list)
        for t in result["targets"]:
            nearby[t["page"], t["kind"]].append(t)
        headings = [t["label"] for t in result["targets"] if t["kind"] == "section" and t["depth"] == 1]
        roman = any(re.fullmatch(r"[IVXLCDM]+", h) for h in headings) and not any(h.isdigit() for h in headings)
        for target in scan(a, optical)["targets"]:
            if not pages[target["page"]].get("supplemental_lines"):
                continue
            kind, label = target["kind"], target["label"]
            same_page = nearby[target["page"], kind]
            if kind == "section" and roman and label[0].isdigit():
                continue
            if kind == "citation" and not label.isdigit():
                author = target.get("author", "")
                if not author or not author[0].isupper() or len(author) <= 2 and author.isupper():
                    continue
                same_row = next((t for t in same_page if t.get("author") == author and
                                 abs(t["y"] - target["y"]) < .004 and abs(t["x"] - target["x"]) < .06), None)
                if same_row and re.fullmatch(r"\d{4}[a-z]", target.get("year", "")) and same_row.get("year") == target["year"][:4]:
                    same_row.update(label=label, year=target["year"])
                    continue
            if any(t["label"].casefold() == label.casefold() and (kind == "equation" or
                   abs(t["y"] - target["y"]) < .05 and abs(t["x"] - target["x"]) < .20) for t in same_page):
                continue
            same_page.append(target)
            result["targets"].append(target)
    if existing and existing["sha"] == a["sha"]:
        model_targets = [t for t in existing["targets"] if t.get("source") == "ai"]
        merge(result, model_targets)
    set_setting(c, index_key(a), result)
    return result


def merge(index, additions):
    for target in additions:
        for existing in index["targets"]:
            if (existing["kind"] == target["kind"] and existing["page"] == target["page"]
                    and existing["quote"] == target["quote"]):
                if existing["kind"] == "section" and existing.get("depth", 1) > 1:
                    # A printed "(e)" needs its enclosing section in references such as § IIIe.
                    part = target["label"].strip(" ().").casefold()
                    full = existing["label"].casefold()
                    if part and full != part and full.endswith(part) and re.fullmatch(r"[a-z]|[ivx]+", part):
                        target = {**target, "label": existing["label"], "depth": existing["depth"]}
                existing.update(target)
                break
        else:
            index["targets"].append(target)


def model_prompt():
    return (
        "\nThis PDF has missing reading links. Include reader_navigation, an array of printed destinations "
        "for sections, figures, tables, numbered equations and bibliography entries. For each use "
        "{kind: section|figure|table|equation|citation, label: printed number or first-author year, "
        "page: one-based PDF page, quote: distinctive verbatim text from one or more consecutive printed lines, "
        "depth: 1 or 2 for a heading, aliases: literal in-text citation forms}. "
        "Use author-year for unnumbered bibliography. Resolve repeated-author marks and OCR variants using the surrounding "
        "entries. Keep quotes in the original language and transcribe the printed text including OCR spelling. "
        "Use the original to verify uncertain labels and omit uncertain matches."
    )


def grounded_line(layers, quote):
    """Locate a unique printed occurrence, including hyphenated wraps in the same column."""
    def key(text):
        return "".join(ch for ch in normalized(text).casefold() if ch.isalnum())

    needle = key(quote)
    if not needle:
        return
    found = []
    for rows in layers:
        occurrences = []
        for i, (text, x, y) in enumerate(rows):
            combined = text
            previous_y = y
            for offset in range(4):
                if offset:
                    if i + offset >= len(rows):
                        break
                    line, xx, yy = rows[i + offset]
                    if abs(xx - x) > .12 or not -.002 <= yy - previous_y <= .045:
                        break
                    previous_y = yy
                    combined += " " + line
                joined = key(combined)
                pos = joined.find(needle)
                if ((normalized(quote).casefold() == normalized(combined).casefold()) or
                        len(needle) >= 8 and 0 <= pos < len(key(text))):
                    if not any(abs(x - item[1]) < .001 and abs(y - item[2]) < .001 for item in occurrences):
                        occurrences.append((text, x, y, combined))
                    break
        if len(occurrences) > 1:
            return
        if occurrences and not any(abs(occurrences[0][1] - item[1]) < .035 and
                                   abs(occurrences[0][2] - item[2]) < .013 for item in found):
            found.append(occurrences[0])
    if len(found) == 1:
        return found[0]


def apply_model(c, a, proposals):
    import json
    if not isinstance(proposals, list):
        return
    index = cached(c, a)
    if not index:
        return
    pages = {}
    additions = []
    for prop in proposals:
        if not isinstance(prop, dict) or type(prop.get("page")) is not int:
            continue
        page = prop["page"] - 1
        kind, label, quote = prop.get("kind"), prop.get("label"), prop.get("quote")
        if (kind not in ("section", "figure", "table", "equation", "citation") or
                not isinstance(label, str) or not 0 < len(label) <= 140 or
                not isinstance(quote, str) or not quote.strip() or not 0 <= page < a["pages"]):
            continue
        if page not in pages:
            row = c.execute("SELECT data FROM extraction_sections WHERE asset=? AND seq=?", (a["id"], page)).fetchone()
            data = json.loads(row[0]) if row else {}
            pages[page] = [data.get("reader_lines", []),
                           [[r["text"], *r["box"][:2]] for r in data.get("ocr_lines", [])],
                           [[r["text"], *r["box"][:2]] for r in data.get("supplemental_lines", [])]]
        match = grounded_line(pages[page], quote)
        if not match:
            continue
        text, x, y, printed = match
        target = dict(kind=kind, label=label.strip(), quote=text, page=page, x=x, y=y, source="ai")
        if kind == "section":
            local = next((t for t in index["targets"] if t["kind"] == kind and t["page"] == page and t["quote"] == text), {})
            target.update(title=local.get("title", text), depth=local.get("depth", 2 if prop.get("depth") == 2 else 1))
        if kind == "citation":
            # The bibliography text comes from the original. Corrected labels stay separate.
            existing = next((t["text"] for t in index["targets"] if t["kind"] == kind and
                             t["page"] == page and t["quote"] == text), "")
            target["text"] = max((existing, printed), key=len)
        aliases = prop.get("aliases")
        if isinstance(aliases, list):
            target["aliases"] = [s.strip() for s in aliases if isinstance(s, str) and 0 < len(s.strip()) <= 120]
        additions.append(target)
    if additions:
        merge(index, additions)
        set_setting(c, index_key(a), index)
