#!/usr/bin/env bash
# Builds, Developer-ID signs, Apple-notarizes, staples, and packages Milkweed.app
# into dist/Milkweed-Safari.dmg and dist/Milkweed-Safari.zip for direct distribution.
#
# Usage:
#   1. Make sure your "Developer ID Application" certificate is installed in Keychain
#      (Xcode -> Settings -> Accounts -> Manage Certificates -> + -> Developer ID Application).
#   2. Provide notarization credentials via EITHER:
#      a) Keychain profile (one-time setup):
#         xcrun notarytool store-credentials "milkweed-notary" --apple-id "you@example.com" --team-id "TEAMID"
#         NOTARY_PROFILE="milkweed-notary" ./scripts/package_safari_dmg.sh
#      b) App Store Connect API Key env vars:
#         APP_STORE_CONNECT_API_KEY_P8="..." APP_STORE_CONNECT_KEY_ID="..." APP_STORE_CONNECT_ISSUER_ID="..." ./scripts/package_safari_dmg.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
OUT_DIR="${REPO_ROOT}/build/safari"
DIST_DIR="${REPO_ROOT}/dist"
VERSION="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1], encoding="utf-8"))["version"])' "${REPO_ROOT}/extension/manifest.json")"
BUILD_NUMBER="${BUILD_NUMBER:-$(date -u +%Y%m%d.%H%M%S)}"
VERSIONED_DMG="${DIST_DIR}/Milkweed-Safari-v${VERSION}.dmg"
VERSIONED_ZIP="${DIST_DIR}/Milkweed-Safari-v${VERSION}.zip"

# 1. Discover Developer ID Application identity & Team ID if not explicitly passed
if [[ -z "${APP_IDENTITY:-}" ]]; then
  APP_IDENTITY="$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -n 1)"
fi

if [[ -z "${APP_IDENTITY}" ]]; then
  echo "Error: No 'Developer ID Application' certificate found in Keychain." >&2
  echo "Open Xcode -> Settings -> Accounts -> sign into your Apple Developer account -> Manage Certificates -> '+' -> Developer ID Application." >&2
  exit 1
fi

if [[ -z "${TEAM_ID:-}" ]]; then
  TEAM_ID="$(echo "${APP_IDENTITY}" | sed -n 's/.*(\([A-Z0-9]\{10\}\)).*/\1/p')"
fi

echo "Using signing identity: ${APP_IDENTITY} (Team: ${TEAM_ID:-auto})"

# 2. Generate fresh Safari Xcode project
"${SCRIPT_DIR}/build_safari.sh"

# 3. Compile Universal (arm64 + x86_64) Release build (signed explicitly in step 4)
DERIVED_DIR="${OUT_DIR}/DerivedDataRelease"
rm -rf "${DERIVED_DIR}"

xcodebuild \
  -project "${OUT_DIR}/Milkweed/Milkweed.xcodeproj" \
  -scheme "Milkweed" \
  -configuration Release \
  -derivedDataPath "${DERIVED_DIR}" \
  MARKETING_VERSION="${VERSION}" \
  CURRENT_PROJECT_VERSION="${BUILD_NUMBER}" \
  ARCHS="arm64 x86_64" \
  ONLY_ACTIVE_ARCH=NO \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY="" \
  -quiet build

APP_BUNDLE="${DERIVED_DIR}/Build/Products/Release/Milkweed.app"
APPEX_BUNDLE="${APP_BUNDLE}/Contents/PlugIns/Milkweed Extension.appex"

# 4. Sign inside-out (extension .appex first, then outer .app) with Hardened Runtime + timestamp
ENT_DIR="${OUT_DIR}/entitlements"
mkdir -p "${ENT_DIR}"
cat > "${ENT_DIR}/safari_ext.entitlements" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.app-sandbox</key>
  <true/>
  <key>com.apple.security.network.client</key>
  <true/>
</dict>
</plist>
EOF

xattr -cr "${APP_BUNDLE}"
find "${APP_BUNDLE}" -name '._*' -delete

codesign --force --timestamp --options runtime \
  --entitlements "${ENT_DIR}/safari_ext.entitlements" \
  --sign "${APP_IDENTITY}" \
  "${APPEX_BUNDLE}"

codesign --force --timestamp --options runtime \
  --entitlements "${ENT_DIR}/safari_ext.entitlements" \
  --sign "${APP_IDENTITY}" \
  "${APP_BUNDLE}"

codesign --verify --deep --strict --verbose=2 "${APP_BUNDLE}"

# 5. Assemble & sign DMG (with /Applications drag-and-drop link)
mkdir -p "${DIST_DIR}"
umask 077
SAFE_TMP="$(mktemp -d)"
API_KEY_FILE="${SAFE_TMP}/milkweed-asc-key.p8"
DMG_STAGING="${SAFE_TMP}/dmg-stage"
trap 'rm -rf "${SAFE_TMP}"' EXIT

rm -rf "${VERSIONED_DMG}" "${VERSIONED_ZIP}" "${DIST_DIR}/Milkweed-Safari.dmg" "${DIST_DIR}/Milkweed-Safari.zip"
mkdir -p "${DMG_STAGING}"
cp -R "${APP_BUNDLE}" "${DMG_STAGING}/Milkweed.app"
ln -s /Applications "${DMG_STAGING}/Applications"

hdiutil create \
  -volname "Milkweed v${VERSION} for Safari" \
  -srcfolder "${DMG_STAGING}" \
  -ov \
  -format UDZO \
  "${VERSIONED_DMG}"

rm -rf "${DMG_STAGING}"
codesign --force --timestamp --sign "${APP_IDENTITY}" "${VERSIONED_DMG}"

# 6. Submit DMG for Apple Notarization (notarizes outer DMG + inner .app + .appex together)
if [[ -n "${NOTARY_PROFILE:-}" ]]; then
  xcrun notarytool submit "${VERSIONED_DMG}" \
    --keychain-profile "${NOTARY_PROFILE}" \
    --wait
elif [[ -n "${APP_STORE_CONNECT_KEY_PATH:-}" && -n "${APP_STORE_CONNECT_KEY_ID:-}" && -n "${APP_STORE_CONNECT_ISSUER_ID:-}" ]]; then
  xcrun notarytool submit "${VERSIONED_DMG}" \
    --key "${APP_STORE_CONNECT_KEY_PATH}" \
    --key-id "${APP_STORE_CONNECT_KEY_ID}" \
    --issuer "${APP_STORE_CONNECT_ISSUER_ID}" \
    --wait
elif [[ -n "${APP_STORE_CONNECT_API_KEY_P8:-}" && -n "${APP_STORE_CONNECT_KEY_ID:-}" && -n "${APP_STORE_CONNECT_ISSUER_ID:-}" ]]; then
  printf "%b" "${APP_STORE_CONNECT_API_KEY_P8}" > "${API_KEY_FILE}"
  chmod 600 "${API_KEY_FILE}"
  xcrun notarytool submit "${VERSIONED_DMG}" \
    --key "${API_KEY_FILE}" \
    --key-id "${APP_STORE_CONNECT_KEY_ID}" \
    --issuer "${APP_STORE_CONNECT_ISSUER_ID}" \
    --wait
  rm -f "${API_KEY_FILE}"
else
  echo "Error: Set NOTARY_PROFILE or APP_STORE_CONNECT_KEY_PATH / KEY_ID / ISSUER_ID to notarize." >&2
  exit 1
fi

# 7. Staple tickets to both DMG and .app, package ZIP, & validate Gatekeeper
xcrun stapler staple "${VERSIONED_DMG}"
xcrun stapler validate "${VERSIONED_DMG}"

xcrun stapler staple "${APP_BUNDLE}"
xcrun stapler validate "${APP_BUNDLE}"
spctl --assess --type execute --verbose "${APP_BUNDLE}"

/usr/bin/ditto --norsrc -c -k --keepParent "${APP_BUNDLE}" "${VERSIONED_ZIP}"
cp "${VERSIONED_DMG}" "${DIST_DIR}/Milkweed-Safari.dmg"
cp "${VERSIONED_ZIP}" "${DIST_DIR}/Milkweed-Safari.zip"

echo "✓ Notarized Safari DMG ready: ${VERSIONED_DMG}"
echo "✓ Notarized Safari ZIP ready: ${VERSIONED_ZIP}"
