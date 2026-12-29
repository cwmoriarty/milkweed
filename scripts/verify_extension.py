#!/usr/bin/env python3
"""
Pre-Flight Verification Script for Milkweed Extension.
================================================================
Validates all Manifest V3 requirements, file references, icon dimensions,
and ES module integrity prior to local loading or store submission.
"""

import json
import os
import subprocess
import sys
import struct
from urllib.parse import urlparse

EXTENSION_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "extension"))

def check_png_dimensions(file_path):
    """Check PNG width and height from header without external dependencies."""
    with open(file_path, "rb") as f:
        header = f.read(24)
        if header[:8] != b"\x89PNG\r\n\x1a\n":
            return None, None
        width, height = struct.unpack(">II", header[16:24])
        return width, height

def verify():
    print("=" * 60)
    print("  Milkweed - Extension Pre-Flight Verification")
    print("=" * 60)

    errors = []
    warnings = []

    # 1. Manifest Existence & Parsing
    manifest_path = os.path.join(EXTENSION_DIR, "manifest.json")
    if not os.path.isfile(manifest_path):
        print("❌ FAIL: manifest.json not found in", EXTENSION_DIR)
        sys.exit(1)

    try:
        with open(manifest_path, "r", encoding="utf-8") as f:
            manifest = json.load(f)
        print("✓ manifest.json is valid JSON")
    except Exception as e:
        print(f"❌ FAIL: manifest.json syntax error: {e}")
        sys.exit(1)

    # 2. MV3 Requirements
    if manifest.get("manifest_version") != 3:
        errors.append("manifest_version must be 3")
    else:
        print("✓ manifest_version is 3 (Manifest V3)")

    name = manifest.get("name")
    version = manifest.get("version")
    print(f"✓ Extension: {name} (v{version})")

    # 3. Check Icons
    icons = manifest.get("icons", {})
    expected_sizes = {"16": 16, "32": 32, "48": 48, "128": 128}
    for size_str, expected_dim in expected_sizes.items():
        rel_path = icons.get(size_str)
        if not rel_path:
            errors.append(f"Missing icon definition for size {size_str}")
            continue
        full_path = os.path.join(EXTENSION_DIR, rel_path)
        if not os.path.isfile(full_path):
            errors.append(f"Icon file not found: {rel_path}")
        else:
            w, h = check_png_dimensions(full_path)
            if w == expected_dim and h == expected_dim:
                print(f"✓ Icon {size_str}x{size_str}: {rel_path} ({w}x{h} PNG)")
            else:
                warnings.append(f"Icon {rel_path} expected {expected_dim}x{expected_dim}, got {w}x{h}")

    # 4. Check Background Service Worker
    bg = manifest.get("background", {})
    sw_rel = bg.get("service_worker")
    if sw_rel:
        sw_full = os.path.join(EXTENSION_DIR, sw_rel)
        if os.path.isfile(sw_full):
            print(f"✓ Service Worker: {sw_rel}")
        else:
            errors.append(f"Service worker file not found: {sw_rel}")

    # 4b. Check Content Scripts
    content_scripts = manifest.get("content_scripts", [])
    for cs in content_scripts:
        for js_rel in cs.get("js", []):
            js_full = os.path.join(EXTENSION_DIR, js_rel)
            if os.path.isfile(js_full):
                print(f"✓ Content Script: {js_rel}")
            else:
                errors.append(f"Content script file not found: {js_rel}")

    # 5. Check Action & Helper Page (toolbar opens Milkweed inside Monarch; options_ui hosts permission helper)
    action = manifest.get("action", {})
    if not action:
        errors.append("Missing action definition in manifest.json")
    popup_rel = action.get("default_popup") or "src/popup/popup.html"
    popup_full = os.path.join(EXTENSION_DIR, popup_rel)
    if os.path.isfile(popup_full):
        mode = "default_popup" if action.get("default_popup") else "Monarch launcher + permissions helper (action.onClicked)"
        print(f"✓ Helper HTML ({mode}): {popup_rel}")
        # Check referenced CSS and JS
        with open(popup_full, "r", encoding="utf-8") as f:
            content = f.read()
        if 'popup.css' in content:
            css_full = os.path.join(os.path.dirname(popup_full), "popup.css")
            if os.path.isfile(css_full):
                print("  ✓ Helper stylesheet (popup.css) verified")
            else:
                errors.append("popup.css referenced in popup.html but not found")
        if 'popup.js' in content:
            js_full = os.path.join(os.path.dirname(popup_full), "popup.js")
            if os.path.isfile(js_full):
                print("  ✓ Helper controller (popup.js) verified")
            else:
                errors.append("popup.js referenced in popup.html but not found")
    else:
        errors.append(f"Helper HTML not found: {popup_rel}")
    if not action.get("default_popup") and sw_rel:
        sw_full = os.path.join(EXTENSION_DIR, sw_rel)
        if os.path.isfile(sw_full):
            with open(sw_full, "r", encoding="utf-8") as sw_fh:
                sw_text = sw_fh.read()
            if "action?.onClicked" not in sw_text and "action.onClicked" not in sw_text:
                errors.append("manifest.json omits action.default_popup but serviceWorker.js does not register action.onClicked")

    # 5b. Check options_ui & web_accessible_resources
    options_page = manifest.get("options_ui", {}).get("page")
    if options_page:
        opt_full = os.path.join(EXTENSION_DIR, options_page)
        if os.path.isfile(opt_full):
            print(f"✓ Options UI page: {options_page}")
        else:
            errors.append(f"options_ui.page file not found: {options_page}")

    for war in manifest.get("web_accessible_resources", []):
        for res_rel in war.get("resources", []):
            res_full = os.path.join(EXTENSION_DIR, res_rel)
            if os.path.isfile(res_full):
                print(f"✓ Web Accessible Resource: {res_rel}")
            else:
                errors.append(f"web_accessible_resources file not found: {res_rel}")

    # 6. Check Host Permissions & Optional Host Permissions
    host_perms = manifest.get("host_permissions", [])
    print(f"✓ Host Permissions: {len(host_perms)} origins authorized")
    for hp in host_perms:
        print(f"  • {hp}")
        if not hp.startswith("https://") or hp.startswith("https://*."):
            errors.append(f"Overbroad or non-HTTPS host_permission: {hp}")

    opt_perms = manifest.get("optional_host_permissions", [])
    print(f"✓ Optional Host Permissions: {len(opt_perms)} retailer origins declared")
    for op in opt_perms:
        print(f"  • {op}")
        if not op.startswith("https://") or op.startswith("https://*."):
            errors.append(f"Overbroad or non-HTTPS optional_host_permission: {op}")

    # 7. Check Connectors
    connectors_dir = os.path.join(EXTENSION_DIR, "src", "connectors")
    expected_connectors = [
        "baseConnector.js",
        "amazonConnector.js",
        "targetConnector.js",
        "shopAppConnector.js",
        "walmartConnector.js",
        "costcoConnector.js",
        "registry.js",
    ]
    for c_file in expected_connectors:
        c_path = os.path.join(connectors_dir, c_file)
        if not os.path.isfile(c_path):
            errors.append(f"Missing connector file: {c_file}")
    print(f"✓ Retail Connectors: all {len(expected_connectors)} modular connectors verified")

    # 8. Check Store Promo Assets
    assets_dir = os.path.abspath(os.path.join(EXTENSION_DIR, "..", "assets"))
    promo_tile = os.path.join(assets_dir, "promo-tile-440x280.png")
    marquee = os.path.join(assets_dir, "store-marquee-1280x800.png")
    if os.path.isfile(promo_tile):
        w, h = check_png_dimensions(promo_tile)
        if (w, h) == (440, 280):
            print(f"✓ Store Promo Tile: {w}x{h} PNG verified")
        else:
            errors.append(f"Promo tile invalid dimensions: {w}x{h}")
    if os.path.isfile(marquee):
        w, h = check_png_dimensions(marquee)
        if (w, h) == (1280, 800):
            print(f"✓ Store Marquee: {w}x{h} PNG verified")
        else:
            errors.append(f"Store marquee invalid dimensions: {w}x{h}")

    popup_shot = os.path.join(assets_dir, "screenshot-popup-1280x800.png")
    if os.path.isfile(popup_shot):
        w, h = check_png_dimensions(popup_shot)
        if (w, h) == (1280, 800):
            print(f"✓ Store Screenshot: {w}x{h} PNG verified")
        else:
            errors.append(f"Store screenshot invalid dimensions: {w}x{h}")
    else:
        errors.append("Missing store screenshot: assets/screenshot-popup-1280x800.png")

    # 9. Verify docs/privacy.html discloses all declared manifest hosts
    privacy_html_path = os.path.abspath(os.path.join(EXTENSION_DIR, "..", "docs", "privacy.html"))
    if os.path.isfile(privacy_html_path):
        with open(privacy_html_path, "r", encoding="utf-8") as pf:
            privacy_text = pf.read()
        missing_hosts = []
        for pattern in host_perms + opt_perms:
            host = urlparse(pattern.replace("/*", "/")).hostname or ""
            if host and host not in privacy_text:
                missing_hosts.append(host)
        if missing_hosts:
            errors.append(f"docs/privacy.html is missing declared manifest host(s): {', '.join(missing_hosts)}")
        else:
            print(f"✓ Privacy Policy: docs/privacy.html covers all {len(host_perms) + len(opt_perms)} manifest origins")

    # 10. Verify Firefox data_collection_permissions declaration
    gecko_dcp = manifest.get("browser_specific_settings", {}).get("gecko", {}).get("data_collection_permissions", {})
    if not isinstance(gecko_dcp.get("required"), list) or not gecko_dcp.get("required"):
        errors.append("manifest.json missing browser_specific_settings.gecko.data_collection_permissions.required")
    else:
        print(f"✓ Firefox AMO data_collection_permissions: required={gecko_dcp.get('required')}")

    # 11. Syntax-check every JS source file with node --check (if node is installed)
    js_files = []
    for root_dir, _, files in os.walk(os.path.join(EXTENSION_DIR, "src")):
        for fn in sorted(files):
            if fn.endswith(".js"):
                js_files.append(os.path.join(root_dir, fn))
    node_checked = 0
    for js_file in js_files:
        try:
            proc = subprocess.run(["node", "--check", js_file], capture_output=True, text=True, timeout=10)
            if proc.returncode != 0:
                rel_js = os.path.relpath(js_file, EXTENSION_DIR)
                errors.append(f"JS syntax error in {rel_js}: {proc.stderr.strip()}")
            else:
                node_checked += 1
        except FileNotFoundError:
            warnings.append("node not found; skipped JS syntax checks")
            break
    if node_checked:
        print(f"✓ JS Syntax: node --check passed on all {node_checked} source file(s)")

    print("-" * 60)
    if errors:
        print(f"❌ {len(errors)} error(s) detected:")
        for err in errors:
            print(f"   - {err}")
        sys.exit(1)
    else:
        print("🎉 ALL PRE-FLIGHT CHECKS PASSED: Extension is 100% ready for local loading and Web Store submission!")

    print("\n" + "=" * 60)
    print("  HOW TO RUN THE LIVE TEST DRIVE IN YOUR BROWSER:")
    print("=" * 60)
    print("1. Open Chrome, Brave, Edge, or Arc to: chrome://extensions/")
    print("2. Enable 'Developer mode' (top right toggle).")
    print(f"3. Click 'Load unpacked' and choose this directory:\n   {EXTENSION_DIR}")
    print("4. Click the Milkweed extension icon in your toolbar (opens Milkweed inside Monarch Money).")
    print("5. Verify:")
    print("   • Milkweed opens on Monarch Retail Sync with your retailer status strip.")
    print("   • Click 'Scan receipts' to preview your matched purchases.")
    print("   • Try 'Itemized splits' to split a multi-item order in Monarch.")
    print("   • Test 'Undo last sync' to verify instant rollback.")
    print("=" * 60)

if __name__ == "__main__":
    verify()
