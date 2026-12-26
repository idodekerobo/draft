#!/usr/bin/env bash
# Usage: apps/ios/scripts/test.sh [simulator name] [Class/test]
# Runs the app's tests in a simulator as the team that scripts/seed.ts made. The local backend must run.
set -eu
cd "$(dirname -- "$0")/.."
TEAM=${DRAFT_TEST_TEAM:-build/test-team.json}
[ -f "$TEAM" ] || { echo "test: make a team first: bun --env-file=.env.staging run apps/ios/scripts/seed.ts" >&2; exit 1; }
field() { /usr/bin/plutil -extract "$1" raw -o - "$TEAM"; }
export TEST_RUNNER_DRAFT_TEST_EMAIL=$(field people.0.email) TEST_RUNNER_DRAFT_TEST_TEAMMATE=$(field people.1.email) TEST_RUNNER_DRAFT_TEST_PASSWORD=$(field password)
export TEST_RUNNER_DRAFT_SHOTS=${DRAFT_SHOTS:-} TEST_RUNNER_DRAFT_LONG=${DRAFT_LONG:-}
# A sign-in of the teammate, so a test can write as somebody else.
setting() { sed -n "s/^$1 = //p" Config/Generated.xcconfig | sed 's#/$()/#//#'; }
export TEST_RUNNER_DRAFT_API=$(setting DRAFT_API_URL) TEST_RUNNER_DRAFT_WORKSPACE=$(field workspaceId) TEST_RUNNER_DRAFT_GENERAL=$(field rooms.general)
[ "$(setting DRAFT_ENVIRONMENT)" = staging ] || { echo "test: run scripts/configure.sh staging first" >&2; exit 1; }
TEST_RUNNER_DRAFT_TEAMMATE_TOKEN=$(curl -sf "$(setting DRAFT_SUPABASE_URL)/auth/v1/token?grant_type=password" -H "apikey: $(setting DRAFT_SUPABASE_KEY)" -H 'content-type: application/json' \
  -d "{\"email\":\"$TEST_RUNNER_DRAFT_TEST_TEAMMATE\",\"password\":\"$TEST_RUNNER_DRAFT_TEST_PASSWORD\"}" | /usr/bin/plutil -extract access_token raw -o - -)
export TEST_RUNNER_DRAFT_TEAMMATE_TOKEN
RESULT=build/Results-$$.xcresult
exec caffeinate -i xcodebuild -project Draft.xcodeproj -scheme Draft -destination "platform=iOS Simulator,${1:-name=iPhone 17 Pro}" -derivedDataPath build -resultBundlePath "$RESULT" -skipPackageUpdates ${2:+-only-testing:DraftUITests/$2} ${DRAFT_TEST_ACTION:-test}
