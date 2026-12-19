#!/usr/bin/env bash
# Build the native macOS launcher app 「MIRU.app」 at the repo root.
# Usage: scripts/build-app.sh
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
APP="$ROOT/MIRU.app"
SRC="$ROOT/scripts/launcher/MiruLauncher.swift"
ICON="$ROOT/scripts/launcher/AppIcon.icns"

if ! command -v swiftc >/dev/null 2>&1; then
  echo "error: swiftc not found. Install Xcode Command Line Tools: xcode-select --install" >&2
  exit 1
fi
if [ ! -f "$SRC" ]; then
  echo "error: missing $SRC" >&2
  exit 1
fi

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>MIRU</string>
  <key>CFBundleDisplayName</key><string>MIRU · 镜语 控制台</string>
  <key>CFBundleIdentifier</key><string>local.miru.launcher</string>
  <key>CFBundleVersion</key><string>1.0.0</string>
  <key>CFBundleShortVersionString</key><string>1.0.0</string>
  <key>CFBundleExecutable</key><string>MIRU</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.utilities</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key><true/>
    <key>NSAllowsLocalNetworking</key><true/>
  </dict>
  <key>NSLocalNetworkUsageDescription</key>
  <string>MIRU 控制台连接本机的模型服务与对话后端。</string>
</dict>
</plist>
PLIST

echo "Compiling MIRU launcher..."
swiftc -O -swift-version 5 -parse-as-library \
  -framework SwiftUI -framework AppKit -framework Foundation \
  -target "$(uname -m)-apple-macos14.0" \
  "$SRC" -o "$APP/Contents/MacOS/MIRU"

if [ -f "$ICON" ]; then
  cp "$ICON" "$APP/Contents/Resources/AppIcon.icns"
fi

# Ad-hoc sign so Finder launches it cleanly on the local machine.
codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || true
echo "Built: $APP"
