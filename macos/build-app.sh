#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="DevDesk AI.app"
APP_DIR="$ROOT/$APP_NAME"
CONTENTS="$APP_DIR/Contents"
MACOS_DIR="$CONTENTS/MacOS"
RES_DIR="$CONTENTS/Resources"

rm -rf "$APP_DIR"
mkdir -p "$MACOS_DIR" "$RES_DIR"

cat > "$CONTENTS/Info.plist" <<'EOF'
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
  <string>1.0.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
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

TMP_ICONSET="$(mktemp -d)/AppIcon.iconset"
trap 'rm -rf "$(dirname "$TMP_ICONSET")"' EXIT
echo "Generating macOS app icon..."
swift "$ROOT/macos/make-icon.swift" "$TMP_ICONSET"
iconutil -c icns "$TMP_ICONSET" -o "$RES_DIR/AppIcon.icns"

echo "Compiling native macOS wrapper..."
swiftc -O "$ROOT/macos/main.swift" -framework AppKit -framework WebKit -o "$MACOS_DIR/DevDeskAI"

touch "$APP_DIR"
echo "Built: $APP_DIR"
