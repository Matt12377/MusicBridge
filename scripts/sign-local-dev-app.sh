#!/usr/bin/env bash
# Signs packaged Mousa.app frameworks, helpers, and main executable with a persistent
# Apple Development identity so macOS Keychain ("Mousa Safe Storage") and TCC permissions
# stay stable across updates without prompting for a password on every build.
# Deliberately does NOT re-sign sealed helper binaries under Contents/Resources/ so their
# SHA-256 manifest pins remain 100% untouched.
set -euo pipefail

APP="${1:-}"
ENT="${2:-}"
SIGN_ID="${MOUSA_LOCAL_SIGN_IDENTITY:-09056590BB588D07A14D9CA547070E521438E06F}"

if [ -z "$APP" ] || [ ! -d "$APP" ]; then
  echo "Usage: $0 <path/to/Mousa.app> [path/to/entitlements.mac.plist]" >&2
  exit 1
fi
if [ -z "$ENT" ]; then
  SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
  ENT="$SCRIPT_DIR/../apps/desktop/build/entitlements.mac.plist"
fi
if [ ! -f "$ENT" ]; then
  echo "Missing entitlements plist: $ENT" >&2
  exit 1
fi

BEFORE_HASHES="$(find "$APP/Contents/Resources" -type f \( -name "musicbridge-*" -o -name "mousa-*" -o -name "ffmpeg" \) -print0 | xargs -0 shasum -a 256 | sort)"

for fw in "$APP/Contents/Frameworks/"*.framework; do
  [ -e "$fw" ] || continue
  find "$fw" -maxdepth 4 -type f \( -name "*.dylib" -o -name "chrome_crashpad_handler" -o -name "ShipIt" \) -print0 2>/dev/null | while IFS= read -r -d '' bin; do
    codesign --force --sign "$SIGN_ID" --options runtime --timestamp=none "$bin"
  done
  codesign --force --sign "$SIGN_ID" --options runtime --timestamp=none "$fw"
done

for helper in "$APP/Contents/Frameworks/"*.app; do
  [ -e "$helper" ] || continue
  codesign --force --sign "$SIGN_ID" --options runtime --entitlements "$ENT" --timestamp=none "$helper"
done

codesign --force --sign "$SIGN_ID" --options runtime --entitlements "$ENT" --timestamp=none "$APP"

AFTER_HASHES="$(find "$APP/Contents/Resources" -type f \( -name "musicbridge-*" -o -name "mousa-*" -o -name "ffmpeg" \) -print0 | xargs -0 shasum -a 256 | sort)"
if [ "$BEFORE_HASHES" != "$AFTER_HASHES" ]; then
  echo "ERROR: Contents/Resources binary hashes mutated during signing!" >&2
  exit 1
fi

codesign --verify --deep --strict "$APP"
codesign -dr - "$APP"
