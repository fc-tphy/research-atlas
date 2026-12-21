"""Optional local raster effects. Rendering never mutates the source or the theme."""
from collections import OrderedDict
from functools import lru_cache
from io import BytesIO
import os
from pathlib import Path
import subprocess
import sys
import threading
import tempfile

from .store import ROOT, sha


_lock = threading.Lock()
_cache = OrderedDict()
_MAX_BYTES = 24 * 1024**2

# One decoder at a time, including on a cold start with several surfaces
# requesting the same 4K picture. Retain only small encoded derivatives.
preview_slot = threading.Lock()
_previews = OrderedDict()
_PREVIEW_BYTES = 6 * 1024**2
_STEPS = (96, 192, 320, 512, 768, 1024, 1280, 1600, 1920, 2560, 3200, 3840)


def preview_box(width, height):
    def step(n):
        return next((v for v in _STEPS if n <= v), 0) if n > 0 else 0

    if max(width, height) > _STEPS[-1] or min(width, height) < 0:
        return 0, 0
    return step(width), step(height)


def preview(rendered, box):
    """Fit for CSS cover, preserving aspect, alpha and animation. Caller owns preview_slot."""
    raw, media, effects = rendered
    if not any(box):
        return rendered
    moving = animated(raw)
    if moving and (media != "image/png" or max(box) > 192):
        return rendered
    digest = sha(raw)
    cached = cached_preview(digest, box)
    if cached:
        return cached, "image/png", effects
    try:
        data = _animated_preview(raw, box) if moving else _thumbnail(raw, box)
    except (ImportError, OSError, subprocess.SubprocessError):
        return rendered
    if not data:
        return rendered
    if len(data) <= _PREVIEW_BYTES:
        _previews[digest, box] = data
        while len(_previews) > 48 or sum(map(len, _previews.values())) > _PREVIEW_BYTES:
            _previews.popitem(last=False)
    return data, "image/png", effects


def cached_preview(digest, box):
    key = digest, box
    if key in _previews:
        _previews.move_to_end(key)
        return _previews[key]


def _animated_preview(raw, box):
    """Small APNG avatars only. Never turn an animation into a still image."""
    from PIL import Image
    try:
        with Image.open(BytesIO(raw)) as source:
            w, h = source.size
            count = source.n_frames
            scale = max(box[0] / w, box[1] / h)
            size = max(1, round(w * scale)), max(1, round(h * scale))
            if (source.format != "PNG" or source.info.get("default_image")
                    or not 2 <= count <= 160 or w*h*count > 24_000_000
                    or scale > 0.6 or size[0]*size[1]*count > 4_000_000):
                return None
            loop = source.info.get("loop", 0)
            frames, durations = [], []
            for n in range(count):
                source.seek(n)
                frames.append(source.convert("RGBA").resize(size, Image.Resampling.LANCZOS))
                durations.append(source.info["duration"])
            out = BytesIO()
            frames[0].save(out, "PNG", save_all=True, append_images=frames[1:],
                           duration=durations, loop=loop, disposal=0, blend=0, compress_level=2)
        # Encoders may merge duplicate frames or round fractional delays.
        # Keep the source if any timing would change.
        if out.tell() >= len(raw):
            return None
        with Image.open(out) as check:
            if check.n_frames != count or check.info.get("loop") != loop:
                return None
            for i, duration in enumerate(durations):
                check.seek(i)
                if check.info.get("duration") != duration:
                    return None
        return out.getvalue()
    except (Image.DecompressionBombError, OSError, ValueError, SyntaxError,
            OverflowError, EOFError, KeyError, TypeError, AttributeError):
        return None


def _thumbnail(raw, box):
    from . import native_host

    if native_host.binary("effects"):
        binary, env = helper()
        if binary:
            proc = subprocess.run([str(binary), "preview", *map(str, box)], env=env,
                                  input=raw, capture_output=True, timeout=30)
            if proc.returncode == 6:  # ImageIO recommends the original.
                return None
            if not proc.returncode and proc.stdout.startswith(b"\x89PNG\r\n\x1a\n"):
                return proc.stdout
    from PIL import Image, ImageOps
    try:

        with Image.open(BytesIO(raw)) as image:
            w, h = image.size
            if w * h > 48_000_000 or getattr(image, "is_animated", False):
                return None
            if image.getexif().get(274) in (5, 6, 7, 8):
                w, h = h, w
            scale = max(box[0] / w, box[1] / h)
            if scale >= 0.95:
                return None
            # JPEG decoders can skip full-resolution allocation.
            image.draft(None, (int(image.width * scale), int(image.height * scale)))
            if image.getexif().get(274, 1) != 1:
                ImageOps.exif_transpose(image, in_place=True)
            profile = image.info.get("icc_profile")
            if image.mode not in ("RGB", "RGBA", "L", "LA") or "transparency" in image.info:
                if image.mode == "CMYK":
                    return None
                image = image.convert("RGBA")
            image.thumbnail((max(1, round(w * scale)), max(1, round(h * scale))),
                            Image.Resampling.LANCZOS, reducing_gap=2.0)
            stream = BytesIO()
            image.save(stream, "PNG", compress_level=2, icc_profile=profile)
            data = stream.getvalue()
    except (Image.DecompressionBombError, OSError, ValueError, SyntaxError, OverflowError, EOFError):
        return None
    return data


@lru_cache(maxsize=1)
def helper():
    source = Path(__file__).with_suffix(".m")
    root = ROOT / ".runtime" / "theme-effects"
    root.mkdir(parents=True, exist_ok=True)
    from . import native_host
    binary = native_host.binary("effects") or root / ("effects-" + sha(source.read_bytes())[:16])
    env = {**os.environ, "TMPDIR": str(root), "XDG_CACHE_HOME": str(root)}
    if not binary.is_file():
        with tempfile.TemporaryDirectory(dir=root) as build:
            executable = Path(build) / "effects"
            frameworks = ("Foundation", "CoreGraphics", "VideoToolbox", "CoreMedia", "CoreVideo",
                          "CoreImage", "ImageIO", "Vision")
            result = subprocess.run(
                ["/usr/bin/clang", "-fobjc-arc", "-fmodules-cache-path=" + str(root / "modules"),
                 *(arg for framework in frameworks for arg in ("-framework", framework)),
                 str(source), "-o", str(executable)], env=env, capture_output=True, timeout=60,
            )
            if result.returncode:
                return None, env
            executable.replace(binary)
    return binary, env


def animated(raw):
    # The native enhancement pipeline produces one still frame. Keep animated files intact.
    if raw.startswith((b"GIF87a", b"GIF89a")):
        return True
    if raw.startswith(b"RIFF") and raw[8:16] == b"WEBPVP8X" and len(raw) > 20:
        return bool(raw[20] & 2)
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        offset = 8
        while offset + 12 <= len(raw):
            chunk = raw[offset + 4:offset + 8]
            if chunk == b"acTL":
                return True
            if chunk in (b"IDAT", b"IEND"):
                break
            offset += int.from_bytes(raw[offset:offset + 4], "big") + 12
    return False


def render(raw, media, cutout, upscale):
    unchanged = raw, media, "00"
    if sys.platform != "darwin" or not (cutout or upscale) or animated(raw):
        return unchanged
    key = sha(raw), cutout, upscale
    with _lock:
        if key in _cache:
            _cache.move_to_end(key)
            return _cache[key] or unchanged
        try:
            binary, env = helper()
            if not binary:
                return unchanged
            proc = subprocess.run([str(binary), str(int(cutout)), str(int(upscale))],
                                  env=env, input=raw, capture_output=True, timeout=45)
            data = proc.stdout
            if (proc.returncode or data[:2] not in (b"01", b"10", b"11")
                    or data[2:10] != b"\x89PNG\r\n\x1a\n"):
                value = None
            else:
                value = (data[2:], "image/png", data[:2].decode("ascii"))
            _cache[key] = value
            while len(_cache) > 32 or sum(len(v[0]) for v in _cache.values() if v) > _MAX_BYTES:
                _cache.popitem(last=False)
            return value or unchanged
        except (OSError, subprocess.SubprocessError):
            return unchanged
