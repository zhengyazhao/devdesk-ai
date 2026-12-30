#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="DevDesk AI.app"
APP_DIR="$ROOT/$APP_NAME"
CONTENTS="$APP_DIR/Contents"
MACOS_DIR="$CONTENTS/MacOS"
RES_DIR="$CONTENTS/Resources"
DMG_OUT="${DMG_OUT:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dmg)
      DMG_OUT="${2:-}"
      shift 2
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

rm -rf "$APP_DIR"
mkdir -p "$MACOS_DIR" "$RES_DIR"

APP_VERSION="$(node -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(String(p.version||"1.0.0").trim());' "$ROOT/package.json")"
if [[ ! "$APP_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
  echo "Invalid version in package.json: $APP_VERSION" >&2
  exit 1
fi

cat > "$CONTENTS/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>DevDeskAI</string>
  <key>CFBundleIdentifier</key>
  <string>dev.devdesk.ai</string>
  <key>CFBundleName</key>
  <string>DevDesk AI</string>
  <key>CFBundleDisplayName</key>
  <string>DevDesk AI</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${APP_VERSION}</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
EOF

TMP_WORK="$(mktemp -d)"
trap 'rm -rf "$TMP_WORK"' EXIT
TMP_ICONSET="$TMP_WORK/AppIcon.iconset"

echo "Generating macOS app icon..."
swift "$ROOT/macos/make-icon.swift" "$TMP_ICONSET"
iconutil -c icns "$TMP_ICONSET" -o "$RES_DIR/AppIcon.icns"

echo "Bundling clean server and UI resources..."
cp -R "$ROOT/server" "$RES_DIR/server"
cp -R "$ROOT/ui" "$RES_DIR/ui"
cp "$ROOT/package.json" "$RES_DIR/package.json"
if [[ -f "$ROOT/LICENSE" ]]; then
  cp "$ROOT/LICENSE" "$RES_DIR/LICENSE"
fi
find "$RES_DIR" -name '.DS_Store' -delete

echo "Compiling native macOS wrapper..."
ARM_BIN="$TMP_WORK/DevDeskAI-arm64"
X64_BIN="$TMP_WORK/DevDeskAI-x86_64"
if swiftc -O -target arm64-apple-macos13.0 "$ROOT/macos/main.swift" -framework AppKit -framework WebKit -o "$ARM_BIN" 2>/dev/null \
  && swiftc -O -target x86_64-apple-macos13.0 "$ROOT/macos/main.swift" -framework AppKit -framework WebKit -o "$X64_BIN" 2>/dev/null; then
  lipo -create "$ARM_BIN" "$X64_BIN" -output "$MACOS_DIR/DevDeskAI"
  echo "Built Universal Binary (arm64 + x86_64)."
else
  swiftc -O "$ROOT/macos/main.swift" -framework AppKit -framework WebKit -o "$MACOS_DIR/DevDeskAI"
  echo "Built native architecture binary ($(uname -m))."
fi

echo "Applying ad-hoc code signature..."
codesign --force --deep --sign - "$APP_DIR"
touch "$APP_DIR"
echo "Built: $APP_DIR"

if [[ -n "$DMG_OUT" ]]; then
  echo "Creating DMG installer: $DMG_OUT"
  DMG_STAGE="$TMP_WORK/dmg-stage"
  mkdir -p "$DMG_STAGE"
  cp -R "$APP_DIR" "$DMG_STAGE/$APP_NAME"
  ln -s /Applications "$DMG_STAGE/Applications"
  mkdir -p "$(dirname "$DMG_OUT")"
  rm -f "$DMG_OUT"
  hdiutil create -volname "DevDesk AI" -srcfolder "$DMG_STAGE" -ov -format UDZO "$DMG_OUT"
  echo "Built DMG: $DMG_OUT"
fi
