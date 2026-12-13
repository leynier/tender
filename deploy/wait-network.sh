#!/usr/bin/env bash
# Waits up to 60 s for the address tender binds to (a NetBird or other VPN address) to exist.
set -euo pipefail
ip_address="${1:?usage: wait-network.sh <ip>}"
for _ in {1..60}; do
  if /usr/sbin/ip -4 -o address show 2>/dev/null | /usr/bin/grep -q " inet ${ip_address//./\\.}/"; then
    exit 0
  fi
  /usr/bin/sleep 1
done
printf 'Address %s is not ready.\n' "$ip_address" >&2
exit 1
