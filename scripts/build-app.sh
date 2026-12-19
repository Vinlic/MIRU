#!/usr/bin/env bash
# Build the native macOS launcher app 「MIRU.app」 at the repo root.
# Usage:
#   scripts/build-app.sh            # lightweight dev launcher (uses repo files)
#   scripts/build-app.sh --bundle   # self-contained release app (bundles backend,
#                                   # scripts, licenses and prebuilt frontend/dist)
# Env: MIRU_VERSION (CFBundleShortVersionString, default 1.0.0),
#      MIRU_BUILD   (CFBundleVersion, default 1),
#      MIRU_ARCH    (target architecture, default uname -m; releases use arm64)
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
APP="$ROOT/MIRU.app"
SRC="$ROOT/scripts/launcher/MiruLauncher.swift"
ICON="$ROOT/scripts/launcher/AppIcon.icns"
BUNDLE=0
for arg in "$@"; do
  case "$arg" in
    --bundle) BUNDLE=1 ;;
    -h|--help)
      sed -n '2,12p' "$0"
      exit 0
      ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done
VERSION="${MIRU_VERSION:-1.0.0}"
BUILD_NUMBER="${MIRU_BUILD:-1}"
if [ "$BUNDLE" = "1" ] && [ ! -f "$ROOT/frontend/dist/index.html" ]; then
  echo "error: --bundle requires frontend/dist (run: cd frontend && npm ci && npm run build)" >&2
  exit 1
fi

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

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>MIRU</string>
  <key>CFBundleDisplayName</key><string>MIRU · 镜语 控制台</string>
  <key>CFBundleIdentifier</key><string>local.miru.launcher</string>
  <key>CFBundleVersion</key><string>${BUILD_NUMBER}</string>
  <key>CFBundleShortVersionString</key><string>${VERSION}</string>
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
  -target "${MIRU_ARCH:-$(uname -m)}-apple-macos14.0" \
  "$SRC" -o "$APP/Contents/MacOS/MIRU"

if [ -f "$ICON" ]; then
  cp "$ICON" "$APP/Contents/Resources/AppIcon.icns"
fi

if [ "$BUNDLE" = "1" ]; then
  echo "Bundling runtime payload (backend, scripts, licenses, frontend/dist)..."
  PAYLOAD="$APP/Contents/Resources/app"
  rm -rf "$PAYLOAD"
  mkdir -p "$PAYLOAD/frontend"
  # Runtime payload only; user data/models/logs/.venv are never bundled.
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --exclude '__pycache__' --exclude '*.pyc' --exclude 'tests' "$ROOT/backend/" "$PAYLOAD/backend/"
    rsync -a "$ROOT/scripts/" "$PAYLOAD/scripts/"
    if [ -d "$ROOT/licenses" ]; then
      rsync -a "$ROOT/licenses/" "$PAYLOAD/licenses/"
    fi
    rsync -a "$ROOT/frontend/dist/" "$PAYLOAD/frontend/dist/"
  else
    mkdir -p "$PAYLOAD/backend" "$PAYLOAD/scripts" "$PAYLOAD/frontend/dist"
    cp -R "$ROOT/backend/app" "$ROOT/backend/requirements.txt" "$ROOT/backend/requirements.lock" "$PAYLOAD/backend/"
    find "$PAYLOAD/backend" -name '__pycache__' -type d -prune -exec rm -rf {} +
    cp -R "$ROOT/scripts/." "$PAYLOAD/scripts/"
    [ -d "$ROOT/licenses" ] && cp -R "$ROOT/licenses" "$PAYLOAD/licenses"
    cp -R "$ROOT/frontend/dist/." "$PAYLOAD/frontend/dist/"
  fi
  # Never ship the non-bundled CC BY-NC-SA model even if present locally.
  rm -f "$PAYLOAD/frontend/dist/models/deepseek-chan.vrm" \
        "$PAYLOAD/frontend/dist/characters/dafeiyu.jpg" \
        "$PAYLOAD/frontend/dist/models/profiles/dafeiyu.json"
  cp "$ROOT/LICENSE" "$ROOT/THIRD_PARTY_NOTICES.md" "$PAYLOAD/"
  find "$PAYLOAD/scripts" -type f \( -name '*.sh' -o -name '*.py' \) -exec chmod 755 {} +
  echo "$VERSION" > "$PAYLOAD/VERSION"
  echo "Bundle payload: $(du -sh "$PAYLOAD" | awk '{print $1}')"
fi

# Ad-hoc sign so Finder launches it cleanly on the local machine.
codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || true
echo "Built: $APP"
