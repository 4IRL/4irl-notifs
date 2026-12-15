#!/usr/bin/env bash
# Polls the app's destination list until the hub returns the `manifest_form` field (null counts), i.e. until
# the hub that understands the manifest form is the one serving (a deploy may still be rolling). A hub that
# returns only `manifest_declared` predates manifest_form and keeps the gate closed.
# An empty destination list has no row to carry the field, so it counts as current (nothing to mis-mark).
# Known gap: an app with no destinations yet (first onboarding) has no row to carry `manifest_form`, so the
# gate passes against an old hub too; the following apply then fails with the onboard client's "deploy the
# hub first" hint (HUB_PREDATES_FORM_HINT).
# usage: wait-hub-current.sh <destinations-url> <timeout-secs> [interval-secs]   (interval defaults to 10)
# Env: NOTIFS_OPS_ACCESS_CLIENT_ID, NOTIFS_OPS_ACCESS_CLIENT_SECRET (Cloudflare Access service token),
#      NOTIFS_OPS_KEY (the app delivery key, sent as a Bearer header through a curl config, never argv).
# Exit: 0 current, 1 timeout, 2 usage error or access/auth error (3xx/401/403). Redirects are never followed.
set -euo pipefail
umask 077

if [ "$#" -lt 2 ] || [ "$#" -gt 3 ]; then
  echo "usage: wait-hub-current.sh <destinations-url> <timeout-secs> [interval-secs]" >&2
  exit 2
fi
url="$1"
timeout_secs="$2"
interval="${3:-10}"

if [ -z "${NOTIFS_OPS_ACCESS_CLIENT_ID:-}" ] || [ -z "${NOTIFS_OPS_ACCESS_CLIENT_SECRET:-}" ] || [ -z "${NOTIFS_OPS_KEY:-}" ]; then
  echo "wait-hub-current: NOTIFS_OPS_ACCESS_CLIENT_ID, NOTIFS_OPS_ACCESS_CLIENT_SECRET and NOTIFS_OPS_KEY are required" >&2
  exit 2
fi
if [[ ! "$timeout_secs" =~ ^[0-9]+$ ]] || [[ ! "$interval" =~ ^[0-9]+([.][0-9]+)?$ ]]; then
  echo "wait-hub-current: timeout and interval must be numbers" >&2
  exit 2
fi

workdir="$(mktemp -d)"
trap 'rm -rf -- "$workdir"' EXIT
config="$workdir/curl.conf"
body="$workdir/body"
printf 'header = "CF-Access-Client-Id: %s"\nheader = "CF-Access-Client-Secret: %s"\nheader = "Authorization: Bearer %s"\n' \
  "$NOTIFS_OPS_ACCESS_CLIENT_ID" "$NOTIFS_OPS_ACCESS_CLIENT_SECRET" "$NOTIFS_OPS_KEY" >"$config"

start="$(date +%s)"
attempt=0
while true; do
  attempt=$((attempt + 1))
  code="000"
  if code="$(curl -sS -K "$config" --max-time 15 -o "$body" -w '%{http_code}' "$url" 2>/dev/null)"; then
    case "$code" in
      200)
        if grep -q '"manifest_form"' "$body"; then
          echo "wait-hub-current: hub returns manifest_form after ${attempt} attempt(s)"
          exit 0
        fi
        if grep -Eq '"destinations"[[:space:]]*:[[:space:]]*(\[[[:space:]]*\]|null)' "$body"; then
          echo "wait-hub-current: no destinations yet, nothing to check after ${attempt} attempt(s)"
          exit 0
        fi
        echo "wait-hub-current: attempt ${attempt}: HTTP 200 but no manifest_form field (hub not yet the new version)"
        ;;
      3??|401|403)
        echo "wait-hub-current: attempt ${attempt}: HTTP ${code} (access or key refused); not retrying" >&2
        exit 2
        ;;
      *)
        echo "wait-hub-current: attempt ${attempt}: HTTP ${code}"
        ;;
    esac
  else
    echo "wait-hub-current: attempt ${attempt}: curl failed"
  fi
  now="$(date +%s)"
  if [ $((now - start)) -ge "$timeout_secs" ]; then
    echo "wait-hub-current: hub still does not return manifest_form after ${timeout_secs}s; deploy the hub that adds it first, then re-run" >&2
    exit 1
  fi
  sleep "$interval"
done
