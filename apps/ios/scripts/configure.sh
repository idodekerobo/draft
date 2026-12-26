#!/usr/bin/env bash
# Usage: apps/ios/scripts/configure.sh <staging|production> [api url]
# Writes the build settings of one environment. Only public values: never the secret key.
set -eu

ENVIRONMENT=${1:-staging}
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
ENV_FILE="$ROOT_DIR/.env.$ENVIRONMENT"
OUT="$ROOT_DIR/apps/ios/Config/Generated.xcconfig"

fail() { echo "configure: $1" >&2; exit 1; }
[ -f "$ENV_FILE" ] || fail "$ENV_FILE is missing"
value() { grep "^$1=" "$ENV_FILE" | head -1 | cut -d= -f2- | tr -d "\"'"; }
# An xcconfig reads // as a comment.
escaped() { printf '%s' "$1" | sed 's#//#/$()/#'; }

case "$ENVIRONMENT" in
  staging)
    ID=us.draftai.draft.staging NAME="Draft Staging" SCHEME=draftapp-staging
    # The Mac's own name works from the simulator and from a phone on the same Wi-Fi.
    HOST="$(scutil --get LocalHostName).local"
    API=${2:-http://$HOST:$(value DRAFT_BACKEND_PORT)}
    ;;
  production)
    ID=us.draftai.draft NAME=Draft SCHEME=draftapp
    API=${2:-$(value DRAFT_API_BASE_URL)}
    ;;
  *) fail "pick staging or production" ;;
esac
WEB=$(value DRAFT_APP_URL)
SUPABASE=$(value SUPABASE_URL)
KEY=$(value SUPABASE_PUBLISHABLE_KEY)
[ -n "$API" ] && [ -n "$WEB" ] && [ -n "$SUPABASE" ] && [ -n "$KEY" ] || fail "$ENV_FILE needs DRAFT_APP_URL, SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY"
case "$KEY" in sb_secret_*) fail "SUPABASE_PUBLISHABLE_KEY holds a secret key" ;; esac

cat > "$OUT" <<SETTINGS
DRAFT_ENVIRONMENT = $ENVIRONMENT
DRAFT_API_URL = $(escaped "$API")
DRAFT_WEB_URL = $(escaped "$WEB")
DRAFT_SUPABASE_URL = $(escaped "$SUPABASE")
DRAFT_SUPABASE_KEY = $KEY
DRAFT_CALLBACK_SCHEME = $SCHEME
PRODUCT_BUNDLE_IDENTIFIER_APP = $ID
DRAFT_DISPLAY_NAME = $NAME
SETTINGS
echo "configure: $NAME ($ID) talks to $API"
