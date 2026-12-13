#!/usr/bin/env bash
# Gets (first run) or renews (within 30 days of expiry) the wildcard certificate for
# *.TENDER_HTTPS_DOMAIN with lego over Cloudflare DNS-01. The DNS token is read by
# TENDER_ACME_TOKEN_COMMAND at run time, so it is never copied anywhere. tender reloads the
# certificate on its own when the file changes.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a
. ./.env
set +a
: "${TENDER_HTTPS_DOMAIN:?set TENDER_HTTPS_DOMAIN}" "${TENDER_ACME_DIR:?set TENDER_ACME_DIR}" "${TENDER_ACME_EMAIL:?set TENDER_ACME_EMAIL}" "${TENDER_ACME_TOKEN_COMMAND:?set TENDER_ACME_TOKEN_COMMAND}"
CLOUDFLARE_DNS_API_TOKEN="$(eval "$TENDER_ACME_TOKEN_COMMAND")"
export CLOUDFLARE_DNS_API_TOKEN
action=renew
[ -s "$TENDER_ACME_DIR/certificates/_.$TENDER_HTTPS_DOMAIN.crt" ] || action=run
extra=()
[ "$action" = renew ] && extra=(--days 30 --no-random-sleep)
mkdir -p "$TENDER_ACME_DIR"
docker run --rm -e CLOUDFLARE_DNS_API_TOKEN -v "$TENDER_ACME_DIR:/data" -u "$(id -u):$(id -g)" goacme/lego:v4.29.0 \
  --path /data --accept-tos --email "$TENDER_ACME_EMAIL" --dns cloudflare --dns.resolvers 1.1.1.1:53 \
  --domains "*.$TENDER_HTTPS_DOMAIN" "$action" "${extra[@]}"
