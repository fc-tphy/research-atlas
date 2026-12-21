#!/usr/bin/env python3
"""Build the Apple Silicon app and disk image without modifying a user's library."""
import argparse
import hashlib
import importlib.metadata
import re
import json
import os
import platform
import plistlib
import shutil
import struct
import subprocess
import tempfile
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
STAGE = ROOT / ".runtime/mac"
RELEASE = ROOT / "release"
PRODUCT = "Research Atlas"
BUNDLE = "org.researchatlas.desktop"
VERSION = json.loads((ROOT / "web/package.json").read_text())["version"]
ARTIFACT = "Research-Atlas-" + VERSION + "-arm64"
APP = RELEASE / "mac-arm64" / (PRODUCT + ".app")
DIST = RELEASE / (ARTIFACT + ".dmg")
ARCHIVES = {
    "electron-v45.7.0-darwin-arm64.zip": (
        "6ccded869a1211225ae94258a0988429fe02aedbdafd979e09fb91c9445a01b3",
        "https://github.com/electron/electron/releases/download/v45.7.0/electron-v45.7.0-darwin-arm64.zip"),
    "node-v45.7.0-headers.tar.gz": (
        "3d6e985f75983d473fc1f027c03ceb37b00be5b24bacd8449a502683933459d9",
        "https://artifacts.electronjs.org/headers/dist/v45.7.0/node-v45.7.0-headers.tar.gz"),
    "python-standalone.tar.gz": (
        "3bd0bed8be496ce15ab7cd4e6d0426a43d72c238c3e101a618f078b8204ce937",
        "https://api.github.com/repos/astral-sh/python-build-standalone/releases/assets/866113440"),
    "COPYING-PANDOC.md": (
        "9d56cac92294e206af026a5502bee0fed77200b08b51ec28aa63c9efda4dcfdd",
        "https://raw.githubusercontent.com/jgm/pandoc/3.9/COPYING.md"),
    "pandoc-3.9-arm64-macOS.zip": (
        "7d56ac6fe6fad0a7407bcd776aa142f61ca41838f286165f79d0584fa57b24d1",
        "https://api.github.com/repos/jgm/pandoc/releases/assets/350472393"),
}


def run(*args, **kwargs):
    subprocess.run(args, check=True, **kwargs)


def digest(file):
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def dependencies(tools, download):
    files = []
    for name, (checksum, url) in ARCHIVES.items():
        file = tools / name
        if not file.exists() and download:
            tools.mkdir(exist_ok=True, parents=True)
            tmp = file.with_suffix(".part")
            run("/usr/bin/curl", "--fail", "--location", "--retry", "3", "--speed-limit", "100", "--speed-time", "30",
                "-H", "Accept: application/octet-stream", url, "--output", tmp)
            if digest(tmp) != checksum:
                raise ValueError("Download mismatch: " + name)
            tmp.replace(file)
        if not file.is_file() or digest(file) != checksum:
            raise ValueError(f"Missing or unexpected archive: {file}")
        files.append(file)
    return files


def compile_objc(source, output, frameworks, *opts):
    run("/usr/bin/clang", "-O2", "-arch", "arm64", "-mmacosx-version-min=13.0",
        "-fobjc-arc", "-fblocks", "-fmodules-cache-path=" + str(STAGE / "modules"),
        *(arg for name in frameworks.split() for arg in ("-framework", name)), *opts, source, "-o", output)


def asar(resources):
    # Electron's ASAR header consists of two Chromium
    # Pickles followed by concatenated content. Seal both the header and files.
    manifest = {"name": "research-atlas", "productName": PRODUCT, "main": "main.cjs", "version": VERSION}
    data = b""
    files = {}
    sources = {name: (HERE / name).read_bytes()
               for name in ("main.cjs","service_channel.cjs","editor_paste.cjs","account_sites.cjs","site_controls.cjs","atlas_controls.cjs")}
    for name, body in {"package.json": json.dumps(manifest).encode(), **sources}.items():
        checksum = hashlib.sha256(body).hexdigest()
        if len(body) > 4194304:
            raise ValueError("ASAR input exceeds one block")
        files[name] = {"size": len(body), "offset": str(len(data)), "integrity": {
            "algorithm": "SHA256", "hash": checksum, "blockSize": 4194304, "blocks": [checksum]}}
        data += body
    header = json.dumps({"files": files}, separators=(",", ":")).encode()
    payload = struct.pack("<I", len(header)) + header
    payload += bytes(-len(payload) % 4)
    (resources / "app.asar").write_bytes(struct.pack("<III", 4, 4 + len(payload), len(payload)) + payload + data)
    return {"Resources/app.asar": {"algorithm": "SHA256", "hash": hashlib.sha256(header).hexdigest()}}


def branding(contents, stage):
    res = contents / "Resources"
    (res / "default_app.asar").unlink()
    (res / "electron.icns").unlink()
    iconset = stage / "Atlas.iconset"
    iconset.mkdir()
    compile_objc(HERE / "Icon.m", stage / "Icon", "AppKit")
    run(stage / "Icon", iconset)
    run("/usr/bin/iconutil", "-c", "icns", "-o", res / "Atlas.icns", iconset)
    fw = contents / "Frameworks"
    binary = fw / "Electron Framework.framework/Versions/A/Electron Framework"
    wire = b"dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX" + bytes([1, 9])
    import mmap
    with binary.open("r+b") as fp, mmap.mmap(fp.fileno(), 0) as image:
        offset = image.find(wire + b"101100011")
        if offset < 0:
            raise ValueError("Unrecognized Electron fuses")
        # No ELECTRON_RUN_AS_NODE, NODE_OPTIONS or inspect. Enforce the sealed ASAR.
        pos = offset + len(wire)
        image[pos:pos + 9] = b"000011011"
    for helper in list(fw.glob("Electron Helper*.app")):
        old = helper.stem
        new = old.replace("Electron", PRODUCT)
        plist = helper / "Contents/Info.plist"
        meta = plistlib.loads(plist.read_bytes())
        identifier = BUNDLE + "." + old.removeprefix("Electron ").replace(" ", "").replace("(", "").replace(")", "").lower()
        meta.update(CFBundleIdentifier=identifier, CFBundleName=new, CFBundleDisplayName=new,
                    CFBundleExecutable=new, CFBundleVersion=VERSION, CFBundleShortVersionString=VERSION)
        plist.write_bytes(plistlib.dumps(meta))
        (helper / "Contents/MacOS" / old).rename(helper / "Contents/MacOS" / new)
        helper.rename(helper.with_name(new + ".app"))
    (contents / "MacOS/Electron").rename(contents / "MacOS" / PRODUCT)
    plist = contents / "Info.plist"
    meta = plistlib.loads(plist.read_bytes())
    for key in list(meta):
        if key.endswith("UsageDescription") or key == "NSAppTransportSecurity":
            del meta[key]
    meta.update(CFBundleIdentifier=BUNDLE, CFBundleName=PRODUCT, CFBundleDisplayName=PRODUCT,
                CFBundleVersion=VERSION, CFBundleShortVersionString=VERSION, CFBundleExecutable=PRODUCT,
                CFBundleIconFile="Atlas.icns", LSApplicationCategoryType="public.app-category.education",
                # The arm64 Pandoc 3.9 release targets macOS 26.
                LSMinimumSystemVersion="26.0",
                ElectronAsarIntegrity=asar(res), NSAppTransportSecurity={"NSAllowsLocalNetworking": True},
                NSScreenCaptureUsageDescription="Share your chosen window or screen with Atlas when you request it.",
                NSDesktopFolderUsageDescription="Use files and projects you choose on your Desktop.",
                NSDocumentsFolderUsageDescription="Read and save your selected projects and documents.",
                NSDownloadsFolderUsageDescription="Import and save files you choose in Downloads.",
                NSRemovableVolumesUsageDescription="Open libraries and projects on your selected drive.",
                NSNetworkVolumesUsageDescription="Open libraries and projects on your selected network volume.")
    plist.write_bytes(plistlib.dumps(meta))


def locked_packages(deps, site):
    # Do not include stray files, local paths, editable installs or credentials
    # from a development virtual environment. Only copy locked wheel members.
    def normalize(name):
        return re.sub("[-_.]+", "-", name.lower())

    locked = {}
    for spec in (ROOT / "requirements.lock").read_text().splitlines():
        name, version = spec.split(";")[0].split("==")
        locked[normalize(name)] = version
    installed = {normalize(d.name): d for d in importlib.metadata.distributions(path=[str(deps)]) if d.name != "pip"}
    if {name: dist.version for name, dist in installed.items()} != locked:
        raise ValueError("Rebuild the arm64 .venv from requirements.lock")
    for dist in installed.values():
        for item in dist.files:
            if ".." in item.parts or item.name in {"direct_url.json", ".DS_Store"} or item.suffix in {".pyc", ".pyo"}:
                continue
            src = item.locate()
            if not src.resolve().is_relative_to(deps) or src.is_symlink() or item.is_absolute():
                raise ValueError(f"Non-portable dependency file: {item}")
            if item.as_posix().startswith("tornado/test/"):
                continue  # Test fixtures include a sample private key.
            if item.as_posix() == "pypandoc/files/pandoc":
                continue  # the locked wheel contains an Intel build
            dest = site / item
            dest.parent.mkdir(exist_ok=True, parents=True)
            shutil.copy(src, dest)
    kernel = Path("share/jupyter/kernels/python3")
    spec = json.loads((ROOT / ".venv" / kernel / "kernel.json").read_text())
    if spec["argv"] != ["python", "-m", "ipykernel_launcher", "-f", "{connection_file}"] or "env" in spec:
        raise ValueError("Expected the stock relocatable Jupyter Python kernel")
    dest = site.parents[2] / kernel
    dest.mkdir(exist_ok=True, parents=True)
    (dest / "kernel.json").write_text(json.dumps(spec))
    for icon in ("logo-32x32.png", "logo-64x64.png", "logo-svg.svg"):
        shutil.copyfile(ROOT / ".venv" / kernel / icon, dest / icon)


def populate(stage, archives):
    electron, headers, python, copying, pandoc = archives
    run("/usr/bin/ditto", "-x", "-k", electron, stage)
    app = stage / APP.name
    (stage / "Electron.app").rename(app)
    resources = app / "Contents/Resources"
    branding(app / "Contents", stage)
    shutil.copyfile(copying, resources / copying.name)
    shutil.copyfile(HERE / "ThirdParty.md", resources / "ThirdParty.md")
    for name in ("Inter-OFL.txt", "Noto-OFL.txt"):
        shutil.copyfile(ROOT / "web/src/fonts" / name, resources / name)
    for name in ("LICENSE", "LICENSES.chromium.html"):
        shutil.copyfile(stage / name, resources / name)
    run("/usr/bin/tar", "-xzf", python, "-C", resources)
    run("/usr/bin/tar", "-xzf", headers, "-C", stage)
    site = resources / "python/lib/python3.12/site-packages"
    deps = ROOT / ".venv/lib/python3.12/site-packages"
    if not site.is_dir() or not deps.is_dir():
        raise ValueError("Build requires the locked arm64 Python 3.12 environment")
    ignore = shutil.ignore_patterns("__pycache__", "*.pyc", "*.pyo", ".DS_Store", "pip", "pip-*.dist-info", "direct_url.json")
    for metadata in site.glob("*.dist-info/direct_url.json"):
        metadata.unlink()
    locked_packages(deps, site)
    tool = site / "pypandoc/files/pandoc"
    tool.parent.mkdir(exist_ok=True)
    with zipfile.ZipFile(pandoc) as archive, archive.open("pandoc-3.9-arm64/bin/pandoc") as src, tool.open("wb") as out:
        shutil.copyfileobj(src, out, 1024**2)
    tool.chmod(0o755)
    for folder in ("atlas", "migrations"):
        shutil.copytree(ROOT / folder, site / folder, ignore=ignore, symlinks=True)
    web = site / "web/dist"
    web.mkdir(parents=True)
    for name in ["assets", "pdfjs", "index.html", "THIRD-PARTY-LICENSES.md"]:
        item = ROOT / "web/dist" / name
        if item.is_dir():
            shutil.copytree(item, web / name, ignore=ignore, symlinks=True)
        else:
            shutil.copyfile(item, web / name)
    (site / "atlas-desktop.json").write_text(json.dumps({"version": VERSION, "arch": "arm64"}))
    native = site / "atlas-native"
    native.mkdir()
    compile_objc(HERE / "Native.m", resources / "AtlasNative.node", "AppKit CoreGraphics UniformTypeIdentifiers",
                 "-I" + str(stage / "node_headers/include/node"), "-bundle", "-undefined", "dynamic_lookup")
    for src, name, libs in [
        ("share_picker", "share", "AppKit UniformTypeIdentifiers"),
        ("ocr_vision", "vision", "AppKit PDFKit Vision"),
        ("theme_effects", "effects", "Foundation CoreGraphics VideoToolbox CoreMedia CoreVideo CoreImage ImageIO Vision")
    ]:
        compile_objc(ROOT / "atlas" / (src + ".m"), native / name, libs)
    for item in app.rglob("*"):
        if item.is_symlink() and (not item.resolve().is_relative_to(app) or item.readlink().is_absolute()):
            raise ValueError(f"Non-portable link: {item}")
        if item.name in {"atlas.sqlite", ".env", "auth.json", "sources.json", ".DS_Store"}:
            raise ValueError(f"Unexpected app resource: {item}")
    return app


def sign(target, identity, entitlements=None):
    flags = ["--timestamp=none"] if identity == "-" else ["--timestamp"]
    # Ad-hoc signatures have no Team ID, so hardened library validation
    # would reject our own Python extensions. Developer ID signs every
    # executable and dynamic library with the same team.
    if identity != "-" and target.suffix != ".dmg":
        flags += ["--options", "runtime"]
    if entitlements:
        flags += ["--entitlements", str(entitlements)]
    run("/usr/bin/codesign", "--force", "--sign", identity, *flags, target)


def sign_app(app, identity, stage):
    jit = stage / "jit.plist"
    jit.write_bytes(plistlib.dumps({"com.apple.security.cs.allow-jit": True}))
    bundles = []
    for item in app.rglob("*"):
        if item.is_symlink():
            continue
        if item.is_dir() and item.suffix in {".app", ".framework", ".xpc"}:
            bundles.append(item)
        if not item.is_file():
            continue
        with item.open("rb") as stream:
            magic = stream.read(4).hex()
        if magic not in {"cffaedfe", "feedfacf", "cafebabe", "cafebabf", "cefaedfe"}:
            continue
        if item.suffix == ".class":
            continue
        if item.name.startswith(PRODUCT) and item.parent.name == "MacOS":
            continue
        if item.parent.parent.parent.suffix == ".framework" and item.name == item.parent.parent.parent.stem:
            continue
        item.chmod(item.stat().st_mode | 0o200)
        sign(item, identity)
    for bundle in sorted(bundles, key=lambda p: len(p.parts), reverse=True):
        sign(bundle, identity, jit if bundle.suffix == ".app" else None)
    sign(app, identity, jit)
    run("/usr/bin/codesign", "--verify", "--deep", "--strict", app)


def notarize(item, profile, ticket_target):
    run("xcrun", "notarytool", "submit", item, "--keychain-profile", profile, "--wait")
    run("xcrun", "stapler", "staple", ticket_target)
    run("xcrun", "stapler", "validate", ticket_target)


def package(args):
    if platform.system() != "Darwin" or platform.machine() != "arm64":
        raise SystemExit("This target requires an Apple Silicon Mac.")
    if args.notary_profile and not args.identity.startswith("Developer ID Application:"):
        raise SystemExit("Use a Developer ID Application signing identity before notarizing.")
    STAGE.mkdir(exist_ok=True, parents=True)
    os.environ["TMPDIR"] = str(STAGE)
    APP.parent.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(dir=STAGE) as folder:
        stage = Path(folder)
        if not args.dmg_only:
            print("Checking runtime archives and building native components", flush=True)
            app = populate(stage, dependencies(args.tools.resolve(), args.download))
            print("Signing application and bundled binaries", flush=True)
            sign_app(app, args.identity, stage)
            if args.notary_profile:
                zipfile_path = stage / "Atlas.zip"
                run("ditto", "-c", "-k", "--keepParent", app, zipfile_path)
                notarize(zipfile_path, args.notary_profile, app)
            if APP.exists():
                APP.rename(stage / "Previous.app")
            try:
                app.rename(APP)
            except OSError:
                if (stage / "Previous.app").exists():
                    (stage / "Previous.app").rename(APP)
                raise
            print(APP, flush=True)
        if not args.app_only:
            run("codesign", "--verify", "--deep", "--strict", APP)
            volume = stage / "volume"
            volume.mkdir()
            run("ditto", APP, volume / APP.name)
            (volume / "Applications").symlink_to("/Applications", target_is_directory=True)
            dmg = stage / DIST.name
            run("hdiutil", "create", "-volname", PRODUCT, "-srcfolder", volume, "-format", "UDZO", dmg)
            sign(dmg, args.identity)
            if args.notary_profile:
                notarize(dmg, args.notary_profile, dmg)
            run("hdiutil", "verify", dmg)
            dmg.replace(DIST)
            checksum = digest(DIST)
            DIST.with_suffix(".dmg.sha256").write_text(f"{checksum}  {DIST.name}\n")
            print(DIST, checksum, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--tools", type=Path, default=ROOT.parent / "ResearchAtlas-mac-tools")
    parser.add_argument("--download", action="store_true")
    parser.add_argument("--versioned", action="store_true",
                        help="Keep the running application in place and build in a versioned directory")
    parser.add_argument("--identity", default="-")
    parser.add_argument("--notary-profile")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--app-only", action="store_true")
    group.add_argument("--dmg-only", action="store_true")
    options = parser.parse_args()
    if options.versioned:
        APP = RELEASE / ("mac-arm64-" + VERSION) / APP.name
    package(options)

