#!/usr/bin/env bash
# Usage: apps/ios/scripts/testflight.sh [--no-upload]
# Builds the production app and uploads it to TestFlight with the Apple account that Xcode is signed in to.
# The build number is YYYYMMDDNN. A git tag ios-build-<number> on origin records each upload.
set -eu
cd "$(dirname -- "$0")/../../.."
fail() { echo "testflight: $1" >&2; exit 1; }

UPLOAD=true
case "${1:-}" in
  "") ;;
  --no-upload) UPLOAD=false ;;
  *) fail "usage: $0 [--no-upload]" ;;
esac

# Untracked files count too: Xcode builds every file in the app's folders.
if $UPLOAD && [ -n "$(git status --porcelain -- apps/ios)" ]; then fail "commit your changes in apps/ios first"; fi
COMMIT=$(git rev-parse HEAD)

# Two digits for the count, so that a later build is always a larger number.
git fetch -q --tags origin
today=$(date +%Y%m%d)
last=$(git tag -l "ios-build-$today??" | sort | tail -1)
n=${last#ios-build-$today}
n=$((10#${n:-0} + 1))
[ "$n" -le 99 ] || fail "there are 99 builds today already"
BUILD=$(printf '%s%02d' "$today" "$n")

OUT="$PWD/apps/ios/build/testflight"
rm -rf "$OUT"
mkdir -p "$OUT"
trap 'bash apps/ios/scripts/configure.sh staging >/dev/null || echo "testflight: run configure.sh staging" >&2' EXIT
bash apps/ios/scripts/configure.sh production

echo "testflight: archiving build $BUILD"
xcodebuild -project apps/ios/Draft.xcodeproj -scheme Draft -configuration Release -destination 'generic/platform=iOS' \
  -derivedDataPath "$OUT/derived" -archivePath "$OUT/Draft.xcarchive" -allowProvisioningUpdates \
  CURRENT_PROJECT_VERSION="$BUILD" archive >"$OUT/archive.log" 2>&1 || {
  grep -E "error:|errSec" "$OUT/archive.log" | sort -u | head -20 >&2
  fail "the archive failed. See $OUT/archive.log"
}
built=$(/usr/bin/plutil -extract CFBundleVersion raw -o - "$OUT/Draft.xcarchive/Products/Applications/Draft.app/Info.plist")
[ "$built" = "$BUILD" ] || fail "the archive has build number $built, not $BUILD"

$UPLOAD || { echo "testflight: built $BUILD. Nothing was uploaded."; exit 0; }

TEAM=$(sed -n 's/^DEVELOPMENT_TEAM = //p' apps/ios/Config/App.xcconfig)
# Xcode must not pick its own build number.
cat >"$OUT/ExportOptions.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>method</key><string>app-store-connect</string>
<key>destination</key><string>upload</string>
<key>teamID</key><string>$TEAM</string>
<key>signingStyle</key><string>automatic</string>
<key>manageAppVersionAndBuildNumber</key><false/>
<key>uploadSymbols</key><true/>
</dict></plist>
PLIST

echo "testflight: uploading build $BUILD"
xcodebuild -exportArchive -archivePath "$OUT/Draft.xcarchive" -exportOptionsPlist "$OUT/ExportOptions.plist" \
  -exportPath "$OUT/export" -allowProvisioningUpdates >"$OUT/export.log" 2>&1 || {
  grep -iE "error" "$OUT/export.log" | head -20 >&2
  fail "the upload failed. See $OUT/export.log"
}
grep -E "warning: exportArchive" "$OUT/export.log" || true

TAG="ios-build-$BUILD"
git tag "$TAG" "$COMMIT"
git push -q origin "refs/tags/$TAG" || fail "uploaded, but the tag is only on this Mac. Run: git push origin $TAG"
echo "testflight: uploaded build $BUILD. Apple now processes it."
