#!/bin/sh
# Installs the workspace's apt packages as root, before the network policy and before any of its code runs.
# It prints to stdout only when something is wrong. It always exits 0: a sandbox starts without a package.
set -u

names=""
for name in $(printf '%s' "${DRAFT_SYSTEM_PACKAGES:-}" | tr ',' ' '); do
  case "$name" in
    [!a-z0-9]* | *[!a-z0-9+.-]* | *-) echo "Skipped an invalid package name." ;;
    *) names="$names $name" ;;
  esac
done
[ -n "$names" ] || exit 0

# A clean environment: package install scripts must not see the sandbox's tokens or secrets.
apt() { env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/root DEBIAN_FRONTEND=noninteractive "$@"; }

deadline=$(($(date +%s) + ${DRAFT_PACKAGES_TIMEOUT:-120}))
remaining() { left=$((deadline - $(date +%s))); [ "$left" -gt 0 ] && echo "$left" || echo 1; }

if ! apt timeout "$(remaining)" apt-get update >&2; then
  echo "Could not read the package lists, so no packages were installed."
  exit 0
fi

# Only exact names. apt-get reads an unknown name with a dot or plus in it as a pattern.
known="$(apt apt-cache pkgnames)"
found=""
for name in $names; do
  if printf '%s\n' "$known" | grep -Fxq -- "$name"; then found="$found $name"; else echo "No package named $name."; fi
done
[ -n "$found" ] || exit 0

# --no-remove: a package that conflicts with what the sandbox needs is refused, not installed over it.
# shellcheck disable=SC2086
if ! apt timeout "$(remaining)" apt-get install -y --no-install-recommends --no-remove -- $found >&2; then
  echo "Installing these packages failed or took too long:$found"
fi
exit 0
