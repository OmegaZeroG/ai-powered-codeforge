#!/usr/bin/env bash
# One-time setup on the Azure VM: switch the judge worker from "poll the
# database all day" to "sleep until pinged".
#
# Why: a serverless Postgres (Neon) only sleeps, and only stops using up its
# free compute hours, while nothing queries it. A worker that checks the queue
# every half second keeps it awake 24/7. In wake mode the worker stays silent
# when idle, and the web app pings it the moment a submission is enqueued.
#
# What this does (safe to re-run):
#   1. adds a /judge-wake route to the existing nginx site (same X-API-Key rule
#      as Piston, forwarding to the worker's loopback-only wake endpoint)
#   2. sets JUDGE_WAKE_PORT in the worker's .env
#   3. restarts the worker service
#   4. checks the endpoint locally, through nginx with the key, and without it
#
# Run it as root on the VM, after `git pull`:
#   sudo bash deploy/enable-judge-wake.sh
#
# Afterwards, set JUDGE_WAKE_URL=https://<your-host>/judge-wake in Vercel.
set -euo pipefail

APP_DIR="${APP_DIR:-/home/azureuser/ai-powered-codeforge}"
SERVICE="${SERVICE:-codeforge-judge}"
PORT="${JUDGE_WAKE_PORT:-3100}"
ENV_FILE="$APP_DIR/.env"

[ "$(id -u)" -eq 0 ] || { echo "Run as root (sudo)."; exit 1; }
[ -f "$ENV_FILE" ] || { echo "No $ENV_FILE"; exit 1; }

# --- 1. nginx -----------------------------------------------------------------
SITE="$(grep -l 'proxy_pass http://127.0.0.1:2000' /etc/nginx/sites-enabled/* /etc/nginx/conf.d/*.conf 2>/dev/null | head -1 || true)"
[ -n "$SITE" ] || { echo "Could not find the nginx file that proxies to Piston."; exit 1; }
SITE="$(readlink -f "$SITE")"

if grep -q 'location = /judge-wake' "$SITE"; then
  echo "nginx: /judge-wake already present in $SITE"
else
  cp "$SITE" "$SITE.bak-judge-wake-$(date +%s)"
  python3 - "$SITE" "$PORT" <<'PY'
import re, sys, textwrap
path, port = sys.argv[1], sys.argv[2]
text = open(path).read()

# Reuse the exact key check already guarding Piston, so the key is never retyped.
m = re.search(r'^[ \t]*if \(\$http_x_api_key != "[^"]*"\) \{[^{}]*\}', text, re.M)
if not m:
    sys.exit("Could not find the X-API-Key check in the nginx config.")
key_check = textwrap.indent(textwrap.dedent(m.group(0)), " " * 8)

block = (
    "    # Wake-up ping for the judge worker. It sleeps when idle so the database\n"
    "    # can sleep too; the web app calls this right after a submission is queued.\n"
    "    location = /judge-wake {\n"
    + key_check + "\n"
    + f"        proxy_pass http://127.0.0.1:{port}/wake;\n"
    + "        proxy_read_timeout 5s;\n"
    + "    }\n\n"
)

loc = re.search(r'^[ \t]*location / \{', text, re.M)
if not loc:
    sys.exit("Could not find 'location / {' in the nginx config.")
open(path, "w").write(text[:loc.start()] + block + text[loc.start():])
PY
  if nginx -t 2>/dev/null; then
    systemctl reload nginx
    echo "nginx: added /judge-wake and reloaded"
  else
    LAST="$(ls -t "$SITE".bak-judge-wake-* | head -1)"
    cp "$LAST" "$SITE"
    nginx -t || true
    echo "nginx config test FAILED; restored $LAST. Nothing changed."
    exit 1
  fi
fi

# --- 2. worker env ------------------------------------------------------------
if grep -q '^JUDGE_WAKE_PORT=' "$ENV_FILE"; then
  echo "env: JUDGE_WAKE_PORT already set"
else
  [ -z "$(tail -c1 "$ENV_FILE")" ] || echo >> "$ENV_FILE"
  echo "JUDGE_WAKE_PORT=$PORT" >> "$ENV_FILE"
  echo "env: set JUDGE_WAKE_PORT=$PORT"
fi

# --- 3. restart the worker ----------------------------------------------------
systemctl restart "$SERVICE"
sleep 8
echo -n "service: "; systemctl is-active "$SERVICE"
journalctl -u "$SERVICE" -n 6 --no-pager | sed 's/^/  /'

# --- 4. checks ----------------------------------------------------------------
echo -n "worker endpoint (loopback):  "
curl -s -o /dev/null -w '%{http_code}\n' -X POST "http://127.0.0.1:$PORT/wake"

HOST="$(grep -m1 -oP 'server_name \K[^; ]+' "$SITE" || true)"
KEY="$(grep -m1 -oP 'http_x_api_key != "\K[^"]*' "$SITE" || true)"
if [ -n "$HOST" ] && [ -n "$KEY" ]; then
  echo -n "through nginx WITH the key:  "
  curl -sk -o /dev/null -w '%{http_code}\n' --resolve "$HOST:443:127.0.0.1" -X POST -H "X-API-Key: $KEY" "https://$HOST/judge-wake"
  echo -n "through nginx WITHOUT a key: "
  curl -sk -o /dev/null -w '%{http_code}\n' --resolve "$HOST:443:127.0.0.1" -X POST "https://$HOST/judge-wake"
fi
echo "Expected: 202, 202, 401. Now set JUDGE_WAKE_URL=https://${HOST:-<host>}/judge-wake in Vercel."
