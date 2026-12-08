#!/bin/sh
# Privileged network-policy setup for the Claude Code sandbox.
set -eu

[ "$(id -u)" -eq 0 ] || {
  echo "[egress] fatal: configuration requires root" >&2
  exit 1
}

: "${DRAFT_EGRESS_HOSTS:?DRAFT_EGRESS_HOSTS is required}"
: "${DRAFT_CALLBACK_HOST:?DRAFT_CALLBACK_HOST is required}"

command -v iptables >/dev/null 2>&1 || {
  echo "[egress] fatal: iptables is unavailable" >&2
  exit 1
}
command -v ip6tables >/dev/null 2>&1 || {
  echo "[egress] fatal: ip6tables is unavailable; refusing to leave IPv6 open" >&2
  exit 1
}

hosts=""
for host in $(printf '%s' "$DRAFT_EGRESS_HOSTS" | tr ',' ' '); do
  case "$host" in
    ''|*[!A-Za-z0-9._-]*)
      echo "[egress] fatal: invalid host in DRAFT_EGRESS_HOSTS" >&2
      exit 1
      ;;
  esac
  hosts="$hosts $host"
done

required_host="${DRAFT_EGRESS_REQUIRED_HOST:-api.anthropic.com}"
case " $hosts " in
  *" $required_host "*) ;;
  *) echo "[egress] fatal: $required_host must be allowlisted" >&2; exit 1 ;;
esac
case " $hosts " in
  *" $DRAFT_CALLBACK_HOST "*) ;;
  *) echo "[egress] fatal: callback host must be allowlisted" >&2; exit 1 ;;
esac

v4_file="$(mktemp)"
v6_file="$(mktemp)"
resolved_hosts_file="$(mktemp)"
destinations_file="$(mktemp)"
trap 'rm -f "$v4_file" "$v6_file" "$resolved_hosts_file" "$destinations_file"' EXIT HUP INT TERM

for host in $hosts; do
  resolved=0
  if printf '%s' "$host" | grep -Eq '^[0-9]+(\.[0-9]+){3}$'; then
    printf '%s\n' "$host" >>"$v4_file"
    resolved=1
  else
    for ip in $(getent ahostsv4 "$host" 2>/dev/null | awk '{print $1}' | sort -u); do
      printf '%s\n' "$ip" >>"$v4_file"
      printf '%s %s\n' "$ip" "$host" >>"$resolved_hosts_file"
      resolved=1
    done
    # Fly resolved api.anthropic.com only over IPv6 in the proven spike, so
    # IPv6 resolution and policy installation are mandatory, not fallback.
    for ip in $(getent ahostsv6 "$host" 2>/dev/null | awk '{print $1}' | sort -u); do
      printf '%s\n' "$ip" >>"$v6_file"
      printf '%s %s\n' "$ip" "$host" >>"$resolved_hosts_file"
      resolved=1
    done
  fi
  [ "$resolved" -eq 1 ] || {
    echo "[egress] fatal: an allowlisted host did not resolve" >&2
    exit 1
  }
done

# A Workspace Cloud Environment's destinations: host:port pairs, each allowed on its own port only. An address in a
# private, loopback, link-local or metadata range is refused, so a destination cannot reach Fly's private network.
# A bad or unresolvable destination is skipped with a warning; the session still starts without it.
is_private_v4() {
  case "$1" in
    10.*|127.*|0.*|192.168.*|169.254.*) return 0 ;;
    172.1[6-9].*|172.2[0-9].*|172.3[01].*) return 0 ;;
    100.6[4-9].*|100.[7-9][0-9].*|100.1[01][0-9].*|100.12[0-7].*) return 0 ;;
  esac
  return 1
}
is_private_v6() {
  case "$1" in
    ::1|::|::ffff:*|[Ff][CcDd]*|[Ff][Ee][89AaBb]*) return 0 ;;
  esac
  return 1
}
for entry in $(printf '%s' "${DRAFT_EGRESS_DESTINATIONS:-}" | tr ',' ' '); do
  dest_host="${entry%:*}"
  dest_port="${entry##*:}"
  case "$dest_host" in
    ''|*[!A-Za-z0-9.-]*) echo "[egress] warning: skipped an invalid destination" >&2; continue ;;
  esac
  case "$dest_port" in
    ''|*[!0-9]*) echo "[egress] warning: skipped a destination with an invalid port" >&2; continue ;;
  esac
  if [ "$dest_port" -lt 1 ] || [ "$dest_port" -gt 65535 ]; then
    echo "[egress] warning: skipped a destination with an invalid port" >&2
    continue
  fi
  allowed=0
  for ip in $(getent ahostsv4 "$dest_host" 2>/dev/null | awk '{print $1}' | sort -u); do
    if is_private_v4 "$ip"; then echo "[egress] warning: refused a private address for $dest_host" >&2; continue; fi
    printf '4 %s %s\n' "$ip" "$dest_port" >>"$destinations_file"
    printf '%s %s\n' "$ip" "$dest_host" >>"$resolved_hosts_file"
    allowed=1
  done
  for ip in $(getent ahostsv6 "$dest_host" 2>/dev/null | awk '{print $1}' | sort -u); do
    if is_private_v6 "$ip"; then echo "[egress] warning: refused a private address for $dest_host" >&2; continue; fi
    printf '6 %s %s\n' "$ip" "$dest_port" >>"$destinations_file"
    printf '%s %s\n' "$ip" "$dest_host" >>"$resolved_hosts_file"
    allowed=1
  done
  [ "$allowed" -eq 1 ] || echo "[egress] warning: $dest_host did not resolve to a public address; skipped" >&2
done

sort -u -o "$v4_file" "$v4_file"
sort -u -o "$v6_file" "$v6_file"
sort -u -o "$resolved_hosts_file" "$resolved_hosts_file"

# The agent holds the customer's Claude token, so unrestricted DNS would be an
# exfiltration channel even with HTTPS restricted. Resolve trusted hosts while
# still online, pin them for this short-lived Machine, then block network DNS.
# A fresh Machine gets a fresh resolution on every invocation.
cat "$resolved_hosts_file" >>/etc/hosts

# Install complete chains before switching their policies to DROP. Hostnames
# resolve through /etc/hosts; network DNS remains blocked for the agent.
# Do not add iptables LOG rules: Fly's Firecracker kernel was proven not to
# support the LOG target, and packet logging caused the spike to crash-loop.
iptables -F OUTPUT
iptables -A OUTPUT -o lo -j ACCEPT
iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
while IFS= read -r ip; do
  [ -n "$ip" ] && iptables -A OUTPUT -p tcp -d "$ip" --dport 443 -j ACCEPT
done <"$v4_file"
while read -r family ip port; do
  if [ "$family" = 4 ]; then iptables -A OUTPUT -p tcp -d "$ip" --dport "$port" -j ACCEPT; fi
done <"$destinations_file"
iptables -P OUTPUT DROP

ip6tables -F OUTPUT
ip6tables -A OUTPUT -o lo -j ACCEPT
ip6tables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
while IFS= read -r ip; do
  [ -n "$ip" ] && ip6tables -A OUTPUT -p tcp -d "$ip" --dport 443 -j ACCEPT
done <"$v6_file"
while read -r family ip port; do
  if [ "$family" = 6 ]; then ip6tables -A OUTPUT -p tcp -d "$ip" --dport "$port" -j ACCEPT; fi
done <"$destinations_file"
ip6tables -P OUTPUT DROP

echo "[egress] IPv4 and IPv6 default-deny policies installed" >&2
