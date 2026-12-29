#!/usr/bin/env bash
# Usage: apps/ios/scripts/run.sh <simulator|phone> [staging|production] [simulator or phone name]
# Builds the app, installs it and opens it.
set -eu
cd "$(dirname -- "$0")/.."
PLACE=${1:-simulator} ENVIRONMENT=${2:-staging} NAME=${3:-}
fail() { echo "run: $1" >&2; exit 1; }
scripts/configure.sh "$ENVIRONMENT"
ID=$(sed -n 's/^PRODUCT_BUNDLE_IDENTIFIER_APP = //p' Config/Generated.xcconfig)
build() { xcodebuild -project Draft.xcodeproj -scheme Draft -derivedDataPath build -quiet "$@" build; }

if [ "$ENVIRONMENT" = staging ]; then
  curl -s -o /dev/null -m 3 "http://localhost:$(sed -n 's/^DRAFT_BACKEND_PORT=//p' ../../.env.staging | tr -d "\"'")/whoami" || echo "run: the local backend is not running, so the app will say \"No connection\". Start it with: make run-local"
fi

case "$PLACE" in
  simulator)
    list() { xcrun simctl list devices available "$@" | grep -E 'iPhone' | grep -F "$NAME" | grep -oE '[0-9A-F]{8}-[0-9A-F-]{27}'; }
    DEVICE=$(xcrun simctl list devices booted | grep iPhone | grep -F "$NAME" | grep -oE '[0-9A-F]{8}-[0-9A-F-]{27}' | head -1 || true)
    [ -n "$DEVICE" ] || DEVICE=$(list | tail -1 || true)
    [ -n "$DEVICE" ] || fail "no iPhone simulator found. Add one in Xcode, Settings, Components."
    xcrun simctl bootstatus "$DEVICE" -b >/dev/null
    build -destination "platform=iOS Simulator,id=$DEVICE"
    xcrun simctl install "$DEVICE" build/Build/Products/Debug-iphonesimulator/Draft.app
    open -a Simulator
    xcrun simctl launch "$DEVICE" "$ID" >/dev/null
    ;;
  phone)
    PHONES=$(mktemp)
    trap 'rm -f "$PHONES"' EXIT
    xcrun devicectl list devices --json-output "$PHONES" >/dev/null
    DEVICE=$(NAME="$NAME" /usr/bin/python3 - "$PHONES" <<'PY'
import json, os, sys
for d in json.load(open(sys.argv[1]))["result"]["devices"]:
    if d["hardwareProperties"].get("platform") == "iOS" and d["connectionProperties"].get("pairingState") == "paired" and os.environ["NAME"] in d["deviceProperties"]["name"]:
        print(d["hardwareProperties"]["udid"]); break
PY
)
    [ -n "$DEVICE" ] || fail "no iPhone found. Connect it with a cable, unlock it, tap Trust, and turn on Settings, Privacy & Security, Developer Mode."
    build -destination "platform=iOS,id=$DEVICE" -allowProvisioningUpdates ||
      fail "the build failed. If it says errSecInternalComponent, macOS did not let it use your signing key: run this in your own Terminal and pick Always Allow, or run 'security unlock-keychain' first."
    xcrun devicectl device install app --device "$DEVICE" build/Build/Products/Debug-iphoneos/Draft.app >/dev/null
    xcrun devicectl device process launch --device "$DEVICE" "$ID" >/dev/null || fail "installed, but the phone is locked. Open the app by hand."
    ;;
  *) fail "pick simulator or phone" ;;
esac
echo "run: the app is open on the $PLACE."
