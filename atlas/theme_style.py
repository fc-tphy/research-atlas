"""Declarative theme contract. No executable code, path lookups or external URLs."""

import re

MODES = ("light", "dark", "sage")
MODULES = ("literature", "research", "writing", "learning")
FIELDS = {"fonts", "ui", "files", "iconMap", "welcome", "ornaments", "chat"}
HEX = re.compile(r"#[a-fA-F0-9]{6}")
FAMILY = re.compile(r"[\w .-]{1,64}")
ICON = re.compile(r"[a-z][a-z0-9-]{0,63}")
OUTLINE = re.compile(r"[Mm][0-9 .,+MmZzLlHhVvCcSsQqTtAa-]{4,1023}")
SLOTS = {"ui", "reading", "code", "heading", "chat"}
AREAS = ("rail", "header", "sidebar", "tabs", "toolbar", "footer", "welcome", "chat", "composer")
SURFACES = {"surface", "rail", "paper", "bg", "hover", "selected"}


def merge(original, changes):
    """Sparse edits preserve sibling variants. Lists (including layers) replace in full."""
    result = dict(original)
    for key, value in changes.items():
        if value is None:
            result.pop(key, None)
        elif isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = merge(result[key], value)
        else:
            result[key] = value
    return result


def resolve(item, module="", mode=None):
    scoped = item.get("modules", {}).get(module, {})
    mode = mode or scoped.get("mode", item["mode"])
    variant = item.get("modes", {}).get(mode, {})
    style = merge(merge(item, scoped), variant)
    return {**merge(style, variant.get("modules", {}).get(module, {})), "mode": mode}


def valid(data, count):
    def source(n):
        return type(n) is int and 1 <= n <= count

    def number(a, b):
        return lambda n: type(n) in (int, float) and a <= n <= b

    def color(v):
        return isinstance(v, str) and HEX.fullmatch(v)

    def font(v):
        return isinstance(v, str) and v.strip() and FAMILY.fullmatch(v)

    def fields(obj, rules):
        return isinstance(obj, dict) and all(k in rules and rules[k](v) for k, v in obj.items())

    def art(obj):
        return bool(obj) and fields(obj, {
            "source": source, "color": color, "opacity": number(0, 35),
            "pattern": lambda v: v in ("dots", "grid", "lines", "rings", "stars", "none"),
            "x": number(0, 100), "y": number(0, 100), "size": number(8, 1200),
            "repeat": lambda v: type(v) is bool,
        }) and ("source" in obj or "pattern" in obj)

    if not fields(data.get("ornaments", {}), dict.fromkeys(AREAS, art)):
        return False
    if not fields(data.get("chat", {}), {
        **dict.fromkeys(("panel", "user", "assistant", "composer", "ink", "accent"), color),
        "style": lambda v: v in ("plain", "bubble", "line"),
        "radius": number(0, 24), "spacing": number(4, 32),
    }):
        return False
    if not fields(data.get("fonts", {}), dict.fromkeys(SLOTS, font)):
        return False
    if not fields(data.get("ui", {}), {**dict.fromkeys(SURFACES, color),
            "avatar": source, "radius": number(0, 18), "stroke": number(1, 3),
            "readingSize": number(12, 24), "codeSize": number(11, 22)}):
        return False
    if not fields(data.get("welcome", {}), {
        "align": lambda v: v in ("left", "center", "right"),
        "panel": lambda v: v in ("plain", "card", "glass"),
        "actions": lambda v: v in ("row", "column", "grid"),
        "x": number(0, 100), "y": number(0, 100),
        "width": number(240, 720), "source": source, "size": number(32, 220),
    }):
        return False
    icons = data.get("iconMap", {})
    files = data.get("files", {})
    if not isinstance(icons, dict) or len(icons) > 512 or not isinstance(files, dict) or len(files) > 256:
        return False
    for key, spec in icons.items():
        if (not ICON.fullmatch(key) or not spec or not fields(spec, {
                "color": color, "source": source, "stroke": number(1, 3),
                "outline": lambda v: isinstance(v, str) and OUTLINE.fullmatch(v),
        }) or ("source" in spec and "outline" in spec)):
            return False
    for key, spec in files.items():
        if (key in ("", "__proto__", "prototype", "constructor") or len(key) > 256 or not key.isprintable() or key.startswith("/") or ".." in key.split("/")
                or not spec or not fields(spec, {"background": color, "ink": color, "font": font,
                                                   "size": number(11, 26), "art": art})):
            return False
    return True


GUIDE = (
    " Advanced fields at root, in modules, modes.light/dark/sage and modes.<mode>.modules.<module> "
    "(last wins, maps merge): fonts {ui,heading,reading,chat,code} single installed family each; "
    "ui {avatar:source number,radius:0-18,stroke:1-3,readingSize:12-24,codeSize:11-22,"
    "surface,rail,paper,bg,hover,selected (hex)}; files maps * / .ext / basename / exact project-relative "
    "name to {background,ink (hex),font,size:11-26,art:ornament}, e.g. {\".tex\":{\"background\":\"#faf7f1\"}}. "
    "iconMap maps lucide kebab-case glyphs (e.g. file-text, plus, search, folder-open, pencil, settings) "
    "or nav-literature/nav-research/nav-writing/nav-learning/nav-jobs/nav-models/nav-settings to "
    "{color:hex,stroke:1-3, source:1-based image OR outline:24x24 SVG path data M... (no markup)}. "
    "welcome controls empty editor only "
    "{panel:plain|card|glass,align:left|center|right,actions:row|column|grid,width:240-720,source,size:32-220,"
    "x,y:0-100 percent of free space, 0 top/left, 100 bottom/right}. Keep the panel clear of the subject. "
    "ornaments maps rail/header/sidebar/tabs/toolbar/footer/welcome/chat/composer to ornament "
    "{source OR pattern:dots|grid|lines|rings|stars|none,color:hex,opacity:0-35 percent,x,y:0-100,size:8-1200px,repeat:boolean}. "
    "Define file rules in files or modes.<mode>.files so the same file looks consistent across modules. "
    "Reserve module-specific file rules for explicitly distinct designs. "
    "Use subtle low-opacity art for files, e.g. files={\"notes/a.md\":{\"art\":{\"source\":2,\"x\":90,\"opacity\":9}}}. "
    "chat {style:plain|bubble|line, panel,user,assistant,composer,ink,accent (hex),radius:0-24,spacing:4-32}. "
    "Choose mode-specific layouts, motifs and chat treatments, not just palettes. "
    "Any source or ui.avatar can be a 1-based image number or a project-relative image path like Art/avatar.png. "
    "Use existing generated files directly. Do not merely link them in prose. "
    "All optional. For animated GIF/WebP/APNG use mask:none without upscaling. "
    "Do not edit application files. No scripts, CSS, remote assets or absolute paths."
)
