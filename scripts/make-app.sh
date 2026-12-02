#!/bin/zsh
# Builds ~/Applications/My News.app: the native window with the feed on the left and a
# built-in browser on the right. Re-run after changing mac/Feed.swift or mac/blocklist.json.
# The news itself comes from the background service (scripts/install-mac.sh).
set -euo pipefail

DIR="${0:A:h:h}"
APP="$HOME/Applications/My News.app"
OLD_APP="$HOME/Applications/Feed.app"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

swiftc -swift-version 5 -O -target "$(uname -m)-apple-macos14.0" "$DIR/mac/Feed.swift" -o "$TMP/MyNews"

# Icon: public/icons/icon-512.png -> AppIcon.icns
ICONSET="$TMP/AppIcon.iconset"
mkdir -p "$ICONSET"
for s in 16 32 128 256; do
  sips -z $s $s "$DIR/public/icons/icon-512.png" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  sips -z $((s*2)) $((s*2)) "$DIR/public/icons/icon-512.png" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
done
cp "$DIR/public/icons/icon-512.png" "$ICONSET/icon_512x512.png"
iconutil -c icns "$ICONSET" -o "$TMP/AppIcon.icns"

# Only ever replace a My News.app this script built (e.g. not a Safari "Add to Dock" web app).
if [[ -e "$APP" ]]; then
  existing="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Contents/Info.plist" 2>/dev/null || true)"
  if [[ "$existing" != "local.newsapp.feed" ]]; then
    echo "$APP exists and isn't ours (bundle id: ${existing:-unknown}). Move it away first."
    exit 1
  fi
fi
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
mv "$TMP/MyNews" "$APP/Contents/MacOS/MyNews"
mv "$TMP/AppIcon.icns" "$APP/Contents/Resources/AppIcon.icns"
cp "$DIR/mac/blocklist.json" "$APP/Contents/Resources/blocklist.json"

cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>My News</string>
  <key>CFBundleDisplayName</key><string>My News</string>
  <key>CFBundleIdentifier</key><string>local.newsapp.feed</string>
  <key>CFBundleExecutable</key><string>MyNews</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSAppTransportSecurity</key>
  <dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict>
</plist>
PLIST

codesign --force --sign - "$APP" >/dev/null 2>&1
touch "$APP"
echo "Built: $APP"

# Remove the old Feed.app, but only if it is ours.
if [[ -e "$OLD_APP" ]]; then
  old_id="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$OLD_APP/Contents/Info.plist" 2>/dev/null || true)"
  if [[ "$old_id" == "local.newsapp.feed" ]]; then
    rm -rf "$OLD_APP"
    echo "Replaced old $OLD_APP"
  fi
fi
