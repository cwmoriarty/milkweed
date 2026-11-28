#!/usr/bin/env bash
# Converts the Milkweed Manifest V3 extension into a native macOS Safari Web Extension Xcode project.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
EXT_DIR="${REPO_ROOT}/extension"
OUT_DIR="${REPO_ROOT}/build/safari"

if ! command -v xcrun >/dev/null 2>&1; then
  echo "Error: Xcode Command Line Tools (xcrun) are required on macOS to build for Safari." >&2
  exit 1
fi

mkdir -p "${OUT_DIR}"
xcrun safari-web-extension-converter "${EXT_DIR}" \
  --project-location "${OUT_DIR}" \
  --app-name "Milkweed" \
  --bundle-identifier "com.cwmoriarty.milkweed" \
  --no-open \
  --force

echo "✓ Safari Web Extension Xcode project generated at: ${OUT_DIR}/Milkweed"
