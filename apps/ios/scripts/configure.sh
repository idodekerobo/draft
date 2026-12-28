#!/usr/bin/env bash
# Usage: apps/ios/scripts/configure.sh <staging|production> [api url]
# Writes the build settings of one environment. Only public values: never the secret key.
set -eu

ENVIRONMENT=${1:-staging}
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
ENV_FILE="$ROOT_DIR/.env.$ENVIRONMENT"
OUT="$ROOT_DIR/apps/ios/Config/Generated.xcconfig"

fail() { echo "configure: $1" >&2; exit 1; }
value() { grep "^$1=" "$ENV_FILE" | head -1 | cut -d= -f2- | tr -d "\"'"; }
# An xcconfig reads // as a comment.
escaped() { printf '%s' "$1" | sed 's#//#/$()/#'; }

POSTHOG_KEY="" POSTHOG_HOST=""
case "$ENVIRONMENT" in
  staging)
    ID=us.draftai.draft.staging NAME="Draft Staging" SCHEME=draftapp-staging
    # The Mac's own name works from the simulator and from a phone on the same Wi-Fi.
    [ -f "$ENV_FILE" ] || fail "$ENV_FILE is missing"
    WEB=$(value DRAFT_APP_URL) SUPABASE=$(value SUPABASE_URL) KEY=$(value SUPABASE_PUBLISHABLE_KEY) SOURCE=$ENV_FILE
    HOST="$(scutil --get LocalHostName).local"
    API=${2:-http://$HOST:$(value DRAFT_BACKEND_PORT)}
    ;;
  production)
    ID=us.draftai.draft NAME=Draft SCHEME=draftapp
    # .env.production describes a backend on this Mac. The desktop app's build has the public addresses and keys.
    DESKTOP="$ROOT_DIR/apps/desktop/src/build-config.json"
    [ -f "$DESKTOP" ] || fail "$DESKTOP is missing. A production build takes its addresses from it."
    built() { /usr/bin/plutil -extract "$1" raw -o - "$DESKTOP" 2>/dev/null || true; }
    API=${2:-$(built draft_api_base_url)} WEB=$(built draft_app_url) SUPABASE=$(built supabase_url) KEY=$(built supabase_publishable_key)
    # Only production sends usage data.
    POSTHOG_KEY=$(built posthog_key) POSTHOG_HOST=$(built api_host)
    SOURCE=$DESKTOP
    case "$POSTHOG_KEY" in
      phc_*) ;;
      "") echo "configure: no PostHog key, so this build sends no usage data" >&2 ;;
      *) fail "the PostHog key must be the public project key, which starts with phc_" ;;
    esac
    ;;
  *) fail "pick staging or production" ;;
esac
[ -n "$API" ] && [ -n "$WEB" ] && [ -n "$SUPABASE" ] && [ -n "$KEY" ] || fail "$SOURCE needs the addresses of Draft and Supabase, and the Supabase publishable key"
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
DRAFT_POSTHOG_KEY = $POSTHOG_KEY
DRAFT_POSTHOG_HOST = $(escaped "$POSTHOG_HOST")
SETTINGS
echo "configure: $NAME ($ID) talks to $API"
