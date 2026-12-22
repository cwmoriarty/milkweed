#!/usr/bin/env bash
# Build, Developer-ID sign, notarize, and install Milkweed.app into /Applications for local Safari testing.
# Does not push, publish, or upload anything except the notarization request to Apple.
#
# Signing material is read from APPLE_KEYS_DIR (default: ~/Documents/dev/AppleKeys), which holds
# apple-signing.env, the Developer ID private key/certificates, and the App Store Connect .p8 key.
# A temporary keychain is created for codesign and deleted when the script exits.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
APPLE_KEYS_DIR="${APPLE_KEYS_DIR:-$HOME/Documents/dev/AppleKeys}"
ENV_FILE="${APPLE_KEYS_DIR}/apple-signing.env"

if [[ ! -f "${ENV_FILE}" ]]; then
  echo "Error: ${ENV_FILE} not found. Set APPLE_KEYS_DIR to your Apple signing keys directory." >&2
  exit 1
fi
# shellcheck source=/dev/null
source "${ENV_FILE}"

for f in "${DEVID_PRIVATE_KEY}" "${DEVID_CERT}" "${DEVID_INTERMEDIATE}" "${APP_STORE_CONNECT_KEY_PATH}"; do
  [[ -f "$f" ]] || { echo "Error: missing signing file: $f" >&2; exit 1; }
done

TMP_DIR="$(mktemp -d)"
KC="${TMP_DIR}/milkweed-local.keychain-db"
KPW="$(openssl rand -hex 16)"
ORIG_KCS=()
while IFS= read -r kc_line; do
  kc_clean="$(echo "${kc_line}" | sed -e 's/^[[:space:]]*//' -e 's/^"//' -e 's/"$//')"
  [[ -n "${kc_clean}" ]] && ORIG_KCS+=("${kc_clean}")
done < <(security list-keychains -d user)

cleanup() {
  if [[ ${#ORIG_KCS[@]} -gt 0 ]]; then
    security list-keychains -d user -s "${ORIG_KCS[@]}" >/dev/null 2>&1 || true
  fi
  security delete-keychain "${KC}" >/dev/null 2>&1 || true
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

security create-keychain -p "${KPW}" "${KC}"
security set-keychain-settings -lut 3600 "${KC}"
security unlock-keychain -p "${KPW}" "${KC}"
security import "${DEVID_INTERMEDIATE}" -k "${KC}" -T /usr/bin/codesign >/dev/null
security import "${DEVID_CERT}" -k "${KC}" -T /usr/bin/codesign >/dev/null
security import "${DEVID_PRIVATE_KEY}" -k "${KC}" -T /usr/bin/codesign >/dev/null
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "${KPW}" "${KC}" >/dev/null
security list-keychains -d user -s "${KC}" "${ORIG_KCS[@]}"

APP_IDENTITY="${APP_IDENTITY}" \
TEAM_ID="${TEAM_ID}" \
APP_STORE_CONNECT_KEY_PATH="${APP_STORE_CONNECT_KEY_PATH}" \
APP_STORE_CONNECT_KEY_ID="${APP_STORE_CONNECT_KEY_ID}" \
APP_STORE_CONNECT_ISSUER_ID="${APP_STORE_CONNECT_ISSUER_ID}" \
"${SCRIPT_DIR}/package_safari_dmg.sh"

osascript -e 'tell application "Safari" to quit' || true
osascript -e 'tell application "Milkweed" to quit' >/dev/null 2>&1 || true
pkill -f "Milkweed Extension" >/dev/null 2>&1 || true
sleep 1

pluginkit -r "/Applications/Milkweed.app/Contents/PlugIns/Milkweed Extension.appex" >/dev/null 2>&1 || true
APP_BUILD="${REPO_ROOT}/build/safari/DerivedDataRelease/Build/Products/Release/Milkweed.app"
rm -rf /Applications/Milkweed.app
/usr/bin/ditto "${APP_BUILD}" /Applications/Milkweed.app
# Remove build copies so PlugInKit only registers the /Applications extension
rm -rf "${REPO_ROOT}/build/safari/DerivedData" "${REPO_ROOT}/build/safari/DerivedDataRelease"

/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f -R -trusted /Applications/Milkweed.app
open -g -j /Applications/Milkweed.app || true
sleep 1
osascript -e 'tell application "Milkweed" to quit' >/dev/null 2>&1 || true
pluginkit -a "/Applications/Milkweed.app/Contents/PlugIns/Milkweed Extension.appex" || true
pluginkit -e use -i com.cwmoriarty.Milkweed.Extension || true

spctl --assess --type execute --verbose /Applications/Milkweed.app
grep '"version"' "/Applications/Milkweed.app/Contents/PlugIns/Milkweed Extension.appex/Contents/Resources/manifest.json"

if [[ "${OPEN_SAFARI_TABS:-1}" == "1" ]]; then
  open -a Safari "https://www.amazon.com/your-orders/orders" "https://www.target.com/orders" "https://shop.com/orders" "https://app.monarch.com/dashboard"
fi
