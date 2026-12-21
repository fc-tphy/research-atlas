"""Single image conversion helper run inside the manuscript sandbox on macOS."""

import ctypes as ffi
import sys
from pathlib import Path


def convert_legacy(source, output, codec):
    # Load the single approved package without adding site-packages to sys.path.
    from importlib.util import module_from_spec, spec_from_file_location

    spec = spec_from_file_location("PIL", codec / "__init__.py")
    package = sys.modules["PIL"] = module_from_spec(spec)
    spec.loader.exec_module(package)
    from PIL import Image

    with Image.open(source, formats=[source.suffix[1:].upper()]) as picture:
        if picture.width * picture.height > 32_000_000:
            return 1
        picture.convert("RGBA").save(output, format="PNG")
    return 0


def main():
    if len(sys.argv) == 4:
        return convert_legacy(*map(Path, sys.argv[1:]))
    # Use ImageIO in memory. sips tries to write into the user's system temp
    # directory even with TMPDIR set, which is outside the manuscript sandbox.
    cf = ffi.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
    image = ffi.CDLL("/System/Library/Frameworks/ImageIO.framework/ImageIO")
    ptr, size = ffi.c_void_p, ffi.c_long

    def call(lib, name, ret, *args):
        fn = getattr(lib, name)
        fn.restype = ret
        fn.argtypes = args
        return fn

    data = Path(sys.argv[1]).read_bytes()
    buf = call(cf, "CFDataCreate", ptr, ptr, ffi.c_char_p, size)(None, data, len(data))
    src = call(image, "CGImageSourceCreateWithData", ptr, ptr, ptr)(buf, None)
    if not src or not call(image, "CGImageSourceGetCount", size, ptr)(src):
        return 1
    fmt = b"com.adobe.pdf" if sys.argv[2].endswith(".pdf") else b"public.png"
    uti = call(cf, "CFStringCreateWithCString", ptr, ptr, ffi.c_char_p, ffi.c_uint32)(
        None, fmt, 0x08000100
    )
    out = call(cf, "CFDataCreateMutable", ptr, ptr, size)(None, 0)
    dest = call(image, "CGImageDestinationCreateWithData", ptr, ptr, ptr, size, ptr)(
        out, uti, 1, None
    )
    if not dest:
        return 1
    call(image, "CGImageDestinationAddImageFromSource", None, ptr, ptr, size, ptr)(
        dest, src, 0, None
    )
    if not call(image, "CGImageDestinationFinalize", ffi.c_bool, ptr)(dest):
        return 1
    length = call(cf, "CFDataGetLength", size, ptr)(out)
    if length <= 0 or length > 64 * 1024**2:
        return 1
    addr = call(cf, "CFDataGetBytePtr", ptr, ptr)(out)
    Path(sys.argv[2]).write_bytes(ffi.string_at(addr, length))
    return 0


if __name__ == "__main__":
    sys.exit(main())
