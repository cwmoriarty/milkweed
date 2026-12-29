#!/usr/bin/env bash
# Converts the Milkweed Manifest V3 extension into a native macOS Safari Web Extension Xcode project
# (and optionally compiles Milkweed.app locally via `--build`).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
EXT_DIR="${REPO_ROOT}/extension"
STAGE_DIR="${REPO_ROOT}/build/safari-ext"
OUT_DIR="${REPO_ROOT}/build/safari"

if ! command -v xcrun >/dev/null 2>&1; then
  echo "Error: Xcode Command Line Tools (xcrun) are required on macOS to build for Safari." >&2
  exit 1
fi

rm -rf "${STAGE_DIR}" "${OUT_DIR}/Milkweed"
mkdir -p "${STAGE_DIR}" "${OUT_DIR}"
cp -R "${EXT_DIR}/." "${STAGE_DIR}/"

# Bundle src/background/serviceWorker.js into a single classic script and strip unsupported
# Safari manifest keys (`background.type`, `browser_specific_settings`) so Safari runs cleanly
# with zero converter warnings.
python3 - "${STAGE_DIR}" <<'PY'
import json
import pathlib
import re
import sys

stage = pathlib.Path(sys.argv[1]).resolve()

# 1. Clean manifest.json for Safari MV3
manifest_path = stage / "manifest.json"
manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
manifest.pop("browser_specific_settings", None)
if isinstance(manifest.get("options_ui"), dict):
    manifest["options_ui"].pop("open_in_tab", None)
if (stage / "icons/icon-512.png").exists():
    manifest.setdefault("icons", {})["512"] = "icons/icon-512.png"

# Promote optional_host_permissions into host_permissions for Safari so Safari's per-site
# permission manager lists all retailers cleanly without popover-closing runtime sheet failures,
# and register shopPayProxy.js / retailerProxy.js on exact HTTPS origins for SameSite=Lax support.
host_perms = []
for origin in list(manifest.get("host_permissions", [])) + list(manifest.pop("optional_host_permissions", [])):
    if origin not in host_perms:
        host_perms.append(origin)
manifest["host_permissions"] = host_perms

# Remove non-runtime docs/test helper files from Safari bundle stage
for unused in ("PRIVACY.md", "README.md", "src/utils/monarchEnhancementsLogic.js"):
    unused_path = stage / unused
    if unused_path.exists():
        unused_path.unlink()

cs_list = list(manifest.get("content_scripts", []))
if not any("shopPayProxy.js" in cs.get("js", []) for cs in cs_list):
    cs_list.append({
        "matches": [
            "https://shop.com/*",
            "https://www.shop.com/*",
            "https://shop.app/*",
            "https://pay.shop.app/*",
        ],
        "js": ["src/content/shopPayProxy.js"],
        "run_at": "document_idle",
    })
if not any("retailerProxy.js" in cs.get("js", []) for cs in cs_list):
    cs_list.append({
        "matches": [
            "https://www.target.com/*",
            "https://www.walmart.com/*",
            "https://www.costco.com/*",
        ],
        "js": ["src/content/retailerProxy.js"],
        "run_at": "document_idle",
    })
manifest["content_scripts"] = cs_list

manifest["background"] = {
    "service_worker": "src/background/serviceWorker.js",
}
manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

# 2. Bundle ES module imports of serviceWorker.js into isolated IIFE scopes (readable, unminified)
entry = (stage / "src/background/serviceWorker.js").resolve()
visited = []
visiting = set()

import_re = re.compile(r'^\s*import\s*\{([^}]+)\}\s*from\s*["\']([^"\']+)["\']\s*;?\s*$', re.M)
export_decl_re = re.compile(r'^export\s+(async\s+function|function|class|const|let)\s+([A-Za-z0-9_$]+)', re.M)

def collect(mod_path: pathlib.Path):
    if mod_path in visited or mod_path in visiting:
        return
    visiting.add(mod_path)
    src = mod_path.read_text(encoding="utf-8")
    for m in import_re.finditer(src):
        dep = (mod_path.parent / m.group(2)).resolve()
        collect(dep)
    visiting.remove(mod_path)
    visited.append(mod_path)

collect(entry)

chunks = [
    "// Auto-assembled plain-JS Safari background worker (from extension/src ES modules)",
    "const __milkweedModules = Object.create(null);",
]

for mod_path in visited:
    rel = mod_path.relative_to(stage).as_posix()
    src = mod_path.read_text(encoding="utf-8")

    def repl_import(m):
        specifiers = ",".join(
            part.strip().replace(" as ", ": ")
            for part in m.group(1).split(",")
            if part.strip()
        )
        dep_rel = (mod_path.parent / m.group(2)).resolve().relative_to(stage).as_posix()
        return f'const {{ {specifiers} }} = __milkweedModules["{dep_rel}"];'

    src = import_re.sub(repl_import, src)
    exported = []

    def repl_export(m):
        kind, name = m.group(1), m.group(2)
        exported.append(name)
        return f"{kind} {name}"

    src = export_decl_re.sub(repl_export, src)
    exports_str = ", ".join(exported)
    chunks.append(
        f'__milkweedModules["{rel}"] = (() => {{\n{src}\nreturn {{ {exports_str} }};\n}})();'
    )

entry.write_text("\n\n".join(chunks) + "\n", encoding="utf-8")
PY

if command -v node >/dev/null 2>&1; then
  node --check "${STAGE_DIR}/src/background/serviceWorker.js"
fi

xcrun safari-web-extension-converter "${STAGE_DIR}" \
  --project-location "${OUT_DIR}" \
  --app-name "Milkweed" \
  --bundle-identifier "com.cwmoriarty.Milkweed" \
  --macos-only \
  --swift \
  --no-open \
  --force

echo "✓ Safari Web Extension Xcode project generated at: ${OUT_DIR}/Milkweed/Milkweed.xcodeproj"

if [[ "${1:-}" == "--build" ]]; then
  VERSION="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1], encoding="utf-8"))["version"])' "${EXT_DIR}/manifest.json")"
  BUILD_NUMBER="$(date -u +%Y%m%d.%H%M%S)"
  echo "Building unsigned local Release Milkweed.app (v${VERSION}, build ${BUILD_NUMBER}) for Safari smoke testing..."
  xcodebuild \
    -project "${OUT_DIR}/Milkweed/Milkweed.xcodeproj" \
    -scheme "Milkweed" \
    -configuration Release \
    -derivedDataPath "${OUT_DIR}/DerivedData" \
    MARKETING_VERSION="${VERSION}" \
    CURRENT_PROJECT_VERSION="${BUILD_NUMBER}" \
    CODE_SIGNING_ALLOWED=NO \
    CODE_SIGNING_REQUIRED=NO \
    CODE_SIGN_IDENTITY="" \
    -quiet build
  echo "✓ Local Safari app built at: ${OUT_DIR}/DerivedData/Build/Products/Release/Milkweed.app"
fi
