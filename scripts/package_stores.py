#!/usr/bin/env python3
"""Build clean store submission archives for Chrome Web Store and Firefox Add-ons (AMO)."""

import json
import os
import pathlib
import shutil
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
EXT_DIR = ROOT / "extension"
DIST_DIR = ROOT / "dist"
BUILD_DIR = ROOT / "build"
CHROME_CWS_EXT_ID = "kanebohekmaaeoemecikigfiggdlnanm"


EXCLUDED_REL_PATHS = {
    "manifest.json",
    "PRIVACY.md",
    "README.md",
    "icons/icon-512.png",
    "src/utils/monarchEnhancementsLogic.js",
}


def iter_extension_files():
    for path in sorted(EXT_DIR.rglob("*")):
        if path.is_dir():
            continue
        rel = path.relative_to(EXT_DIR)
        if any(part.startswith(".") for part in rel.parts):
            continue
        rel_posix = rel.as_posix()
        if rel_posix in EXCLUDED_REL_PATHS:
            continue
        yield path, rel_posix


def build_chrome_manifest(base: dict) -> dict:
    manifest = json.loads(json.dumps(base))
    manifest.pop("browser_specific_settings", None)
    manifest["background"] = {
        "service_worker": "src/background/serviceWorker.js",
        "type": "module",
    }
    return manifest


def build_firefox_manifest(base: dict) -> dict:
    manifest = json.loads(json.dumps(base))
    manifest["background"] = {
        "scripts": ["src/background/serviceWorker.js"],
        "type": "module",
    }
    manifest["browser_specific_settings"] = {
        "gecko": {
            "id": "milkweed@cwmoriarty.com",
            "strict_min_version": "142.0",
            "data_collection_permissions": {
                "required": ["none"],
            },
        },
        "gecko_android": {
            "strict_min_version": "142.0",
        },
    }
    return manifest


def write_zip(out_path: pathlib.Path, manifest_obj: dict):
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("manifest.json", json.dumps(manifest_obj, indent=2) + "\n")
        for abs_path, arcname in iter_extension_files():
            zf.write(abs_path, arcname)


def detect_local_chrome_cws_public_key() -> str | None:
    """Read the public `key` from an installed CWS Milkweed build so local unpacked builds keep the same ID and storage."""
    chrome_root = pathlib.Path(os.path.expanduser("~/Library/Application Support/Google/Chrome"))
    saved = ROOT / "scripts" / "chrome_cws_public_key.txt"
    if saved.exists():
        text = saved.read_text(encoding="utf-8").strip()
        if len(text) >= 128:
            return text
    if not chrome_root.exists():
        return None
    candidates = sorted(
        chrome_root.glob(f"*/Extensions/{CHROME_CWS_EXT_ID}/*/manifest.json"),
        reverse=True,
    )
    for mf in candidates:
        try:
            data = json.loads(mf.read_text(encoding="utf-8"))
            key = data.get("key")
            if isinstance(key, str) and len(key) >= 128:
                (ROOT / "scripts" / "chrome_cws_public_key.txt").write_text(key + "\n", encoding="utf-8")
                return key
        except Exception:
            continue
    return None


def write_unpacked_dir(out_dir: pathlib.Path, manifest_obj: dict):
    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "manifest.json").write_text(json.dumps(manifest_obj, indent=2) + "\n", encoding="utf-8")
    for abs_path, arcname in iter_extension_files():
        dest = out_dir / arcname
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(abs_path, dest)


def main():
    base = json.loads((EXT_DIR / "manifest.json").read_text(encoding="utf-8"))
    version = base.get("version", "0.0.0")
    chrome_manifest = build_chrome_manifest(base)
    firefox_manifest = build_firefox_manifest(base)

    chrome_zip = DIST_DIR / "milkweed-chrome.zip"
    firefox_zip = DIST_DIR / "milkweed-firefox.zip"
    write_zip(chrome_zip, chrome_manifest)
    write_zip(firefox_zip, firefox_manifest)

    cws_dir = DIST_DIR / "chrome-web-store"
    if cws_dir.exists():
        shutil.copy2(chrome_zip, cws_dir / f"1-milkweed-chrome-v{version}.zip")
        shutil.copy2(chrome_zip, cws_dir / "1-milkweed-chrome.zip")

    local_chrome_manifest = dict(chrome_manifest)
    cws_key = detect_local_chrome_cws_public_key()
    if cws_key:
        local_chrome_manifest["key"] = cws_key
    chrome_unpacked = BUILD_DIR / "chrome-ext"
    firefox_unpacked = BUILD_DIR / "firefox-ext"
    write_unpacked_dir(chrome_unpacked, local_chrome_manifest)
    write_unpacked_dir(firefox_unpacked, firefox_manifest)

    print(f"Built {chrome_zip} ({chrome_zip.stat().st_size:,} bytes)")
    print(f"Built {firefox_zip} ({firefox_zip.stat().st_size:,} bytes)")
    print(f"Staged unpacked Chrome build at {chrome_unpacked} (same CWS ID: {bool(cws_key)})")
    print(f"Staged unpacked Firefox build at {firefox_unpacked}")


if __name__ == "__main__":
    main()
