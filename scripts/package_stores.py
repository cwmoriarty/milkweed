#!/usr/bin/env python3
"""Build clean store submission archives for Chrome Web Store and Firefox Add-ons (AMO)."""

import json
import pathlib
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
EXT_DIR = ROOT / "extension"
DIST_DIR = ROOT / "dist"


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


def main():
    base = json.loads((EXT_DIR / "manifest.json").read_text(encoding="utf-8"))
    chrome_zip = DIST_DIR / "milkweed-chrome.zip"
    firefox_zip = DIST_DIR / "milkweed-firefox.zip"
    write_zip(chrome_zip, build_chrome_manifest(base))
    write_zip(firefox_zip, build_firefox_manifest(base))
    print(f"Built {chrome_zip} ({chrome_zip.stat().st_size:,} bytes)")
    print(f"Built {firefox_zip} ({firefox_zip.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
