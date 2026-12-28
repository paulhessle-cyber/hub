#!/usr/bin/env bash
# Hub helper installer for the droplet (diesel prices, Two-Do shopping list, ring readings).
#
#   sudo bash install.sh                 first install, and every update after
#   sudo bash install.sh --fuel-keys     add or change the Fuel Finder keys
#   sudo bash install.sh --domain hub.example.co.uk --port 8751
#
# Safe to run again: it keeps your keys, ring readings and https certificate.
set -euo pipefail

DOMAIN="hub.screaminge.co.uk"
PORT="8750"
APP_DIR="/opt/hub"
KEY_DIR="/etc/hub"
KEY_FILE="$KEY_DIR/fuel.env"
RING_FILE="$KEY_DIR/ring.env"
TWODO_DATA="/var/lib/twodo/data.json"
SERVICE="hub"
ASK_KEYS=0

while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="${2:-}"; shift 2 ;;
    --port) PORT="${2:-}"; shift 2 ;;
    --fuel-keys) ASK_KEYS=1; shift ;;
    -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1 (try --help)"; exit 1 ;;
  esac
done

bold() { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
note() { printf '  \033[33m!\033[0m %s\n' "$*"; }
die()  { printf '\n\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "Run this with sudo:  sudo bash install.sh"
[[ "$DOMAIN" =~ ^[a-z0-9.-]+\.[a-z]{2,}$ ]] || die "That web address doesn't look right: $DOMAIN"
[[ "$PORT" =~ ^[0-9]+$ ]] || die "The port must be a number."
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ -f "$SRC/server.js" ] || die "Can't find server.js next to install.sh ($SRC)."

# ---------------------------------------------------------------------------
bold "1/6  Node.js"
NODE_BIN="$(command -v node 2>/dev/null || true)"
if [ -z "$NODE_BIN" ]; then
  for c in /usr/local/bin/node /usr/bin/node $(ls -1d /root/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1); do
    if [ -x "$c" ]; then NODE_BIN="$c"; break; fi
  done
fi
if [ -z "$NODE_BIN" ]; then
  echo "  Installing Node.js…"
  apt-get update -qq >/dev/null
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs >/dev/null
  NODE_BIN="$(command -v node 2>/dev/null || true)"
fi
[ -n "$NODE_BIN" ] || die "Couldn't find or install Node.js."
NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 12 ] || die "Node.js $("$NODE_BIN" -v) is too old. The helper needs version 12 or newer."
ok "Node.js $("$NODE_BIN" -v)"

# The helper reads Two-Do's lists, so it runs as the same user as Two-Do.
if [ -d "$(dirname "$TWODO_DATA")" ]; then
  RUN_AS="$(stat -c %U "$(dirname "$TWODO_DATA")")"
  ok "Two-Do found. The helper runs as '$RUN_AS' so it can read the lists"
else
  RUN_AS="root"
  note "Two-Do isn't installed here, so the shopping list will show as unavailable."
fi
case "$NODE_BIN" in /root/*) RUN_AS="root" ;; esac

# ---------------------------------------------------------------------------
bold "2/6  App files"
mkdir -p "$APP_DIR"
install -m 644 "$SRC/server.js" "$APP_DIR/server.js"
ok "Copied to $APP_DIR"

# ---------------------------------------------------------------------------
bold "3/6  Keys"
mkdir -p "$KEY_DIR"
chmod 700 "$KEY_DIR"
if [ ! -s "$KEY_FILE" ] || [ "$ASK_KEYS" -eq 1 ]; then
  echo "  Paste the client ID and client secret from the GOV.UK Fuel Finder developer portal."
  echo "  Don't have them yet? Just press Enter twice. Everything else still works,"
  echo "  and you can add them later with:  sudo bash install.sh --fuel-keys"
  read -r -p "  Client ID: " FID </dev/tty
  read -r -s -p "  Client secret: " FSEC </dev/tty; echo
  if [ -n "$FID" ] && [ -n "$FSEC" ]; then
    umask 077
    printf 'FUEL_CLIENT_ID=%s\nFUEL_CLIENT_SECRET=%s\n' "$FID" "$FSEC" > "$KEY_FILE"
    chmod 600 "$KEY_FILE"
    ok "Keys saved in $KEY_FILE (only root can read this file)"
  else
    [ -f "$KEY_FILE" ] || : > "$KEY_FILE"
    chmod 600 "$KEY_FILE"
    note "No keys yet. Diesel prices stay off until you add them."
  fi
  unset FID FSEC
else
  ok "Keeping your saved Fuel Finder keys (to change them: sudo bash install.sh --fuel-keys)"
fi

# The iPhone Shortcut that sends in the ring readings signs in with this key. It's made once and kept.
if grep -Eq '^RING_KEY=[0-9a-f]{40}$' "$RING_FILE" 2>/dev/null; then
  ok "Keeping your ring key"
else
  RKEY="$(od -An -N20 -tx1 /dev/urandom | tr -d ' \n')"
  [ "${#RKEY}" -eq 40 ] || die "Couldn't make a key for the ring."
  ( umask 077; printf 'RING_KEY=%s\n' "$RKEY" > "$RING_FILE" )
  unset RKEY
  ok "Made a key for the ring (Hub shows it in the Ring tile's setup steps)"
fi
chmod 600 "$RING_FILE"

# ---------------------------------------------------------------------------
bold "4/6  Background service"
if ss -ltn 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]$PORT\$"; then
  if ! systemctl is-active --quiet "$SERVICE"; then
    die "Port $PORT is already used by something else on this droplet. Run again with another port, e.g. --port 8751"
  fi
fi
cat > "/etc/systemd/system/$SERVICE.service" <<EOF
[Unit]
Description=Hub helper (diesel prices, shopping list and ring readings)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$RUN_AS
Environment=PORT=$PORT
Environment=HOST=127.0.0.1
Environment=FIREBASE_PROJECT=shared-rota
Environment=ALLOWED_ORIGINS=https://paulhessle-cyber.github.io
Environment=TWODO_DATA=$TWODO_DATA
Environment=RING_DATA=/var/lib/hub/ring.json
EnvironmentFile=-$KEY_FILE
EnvironmentFile=-$RING_FILE
StateDirectory=hub
StateDirectoryMode=0700
ExecStart=$NODE_BIN $APP_DIR/server.js
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null 2>&1
systemctl restart "$SERVICE"
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then break; fi
  sleep 0.5
done
if ! curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then
  journalctl -u "$SERVICE" -n 20 --no-pager || true
  die "The service didn't start. The log above shows why."
fi
ok "Running on port $PORT and restarts by itself if the droplet reboots"

# ---------------------------------------------------------------------------
bold "5/6  Web address (nginx)"
if ! command -v nginx >/dev/null 2>&1; then
  echo "  Installing nginx…"
  apt-get update -qq >/dev/null
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nginx >/dev/null
fi
CONF="/etc/nginx/sites-available/$SERVICE"
SNIP="/etc/nginx/snippets/$SERVICE-refused.conf"
BEFORE="$(mktemp)"
[ ! -f "$CONF" ] || cp -p "$CONF" "$BEFORE"
# A request nginx refuses never reaches the helper, so nginx has to explain it.
mkdir -p /etc/nginx/snippets
cat > "$SNIP" <<'EOF'
# Hub: what to say when nginx refuses a request (written by install.sh)
error_page 400 /hub-refused;
location = /hub-refused {
    internal;
    default_type application/json;
    return 400 '{"ok":false,"message":"The web server refused this before Hub saw it. In Get Contents of URL, open Headers and delete every row in there, even a blank one."}';
}
EOF
if [ ! -f "$CONF" ]; then
  cat > "$CONF" <<EOF
# Hub helper: $DOMAIN -> 127.0.0.1:$PORT (written by install.sh)
server {
    listen 80;
    listen [::]:80;
    server_name $DOMAIN;
    client_max_body_size 128k;
    include $SNIP;

    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
}
EOF
else
  sed -i -E "s#proxy_pass http://127\.0\.0\.1:[0-9]+;#proxy_pass http://127.0.0.1:$PORT;#g" "$CONF"
  sed -i -E "s#client_max_body_size 16k;#client_max_body_size 128k;#g" "$CONF"   # room for a day of ring readings
  grep -qF "include $SNIP;" "$CONF" || sed -i -E "s#^([[:space:]]*)client_max_body_size 128k;#&\n\1include $SNIP;#" "$CONF"
  grep -q "server_name $DOMAIN;" "$CONF" || note "$CONF was set up for a different address. Delete it and run this again to switch to $DOMAIN."
fi
ln -sf "$CONF" "/etc/nginx/sites-enabled/$SERVICE"
if ! nginx -t >/dev/null 2>&1; then
  nginx -t || true
  if [ -s "$BEFORE" ]; then cp -p "$BEFORE" "$CONF"; fi   # leave the web server as it was
  die "nginx didn't accept the settings, so they've been put back. The message above says why."
fi
systemctl reload nginx 2>/dev/null || systemctl restart nginx
ok "nginx passes $DOMAIN to the helper"

# ---------------------------------------------------------------------------
bold "6/6  Secure address (https)"
MY_IP="$(curl -4 -fsS --max-time 6 https://api.ipify.org 2>/dev/null || curl -4 -fsS --max-time 6 https://ifconfig.me 2>/dev/null || true)"
DNS_IP="$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk 'NR==1 {print $1}' || true)"
if [ -z "$DNS_IP" ]; then
  note "$DOMAIN doesn't lead anywhere yet."
  echo
  echo "  The helper is installed and running. To finish, add this record where the"
  echo "  DNS for ${DOMAIN#*.} is managed (Fasthosts), and leave the others alone:"
  echo
  echo "      Type: A     Name: ${DOMAIN%%.*}     Value: ${MY_IP:-the droplet IP address}"
  echo
  echo "  Wait 15-30 minutes, then run  sudo bash install.sh  again to switch on https."
  exit 0
fi
if [ -n "$MY_IP" ] && [ "$DNS_IP" != "$MY_IP" ]; then
  note "$DOMAIN leads to $DNS_IP, but this droplet is $MY_IP."
  echo "  Change the A record to $MY_IP, wait a few minutes, then run this again."
  exit 0
fi
ok "$DOMAIN leads to this droplet"
if ! command -v certbot >/dev/null 2>&1 || ! certbot plugins 2>/dev/null | grep -q nginx; then
  echo "  Installing certbot…"
  apt-get update -qq >/dev/null
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq certbot python3-certbot-nginx >/dev/null
fi
if [ -d "/etc/letsencrypt/live/$DOMAIN" ]; then
  if ! grep -q "ssl_certificate" "$CONF"; then
    certbot install --nginx --cert-name "$DOMAIN" --redirect --non-interactive >/dev/null
  fi
  ok "https certificate already in place"
else
  EXTRA=""
  [ -d /etc/letsencrypt/accounts ] || EXTRA="--register-unsafely-without-email"
  certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos --redirect ${EXTRA:+$EXTRA} \
    || die "certbot couldn't get a certificate. The message above says why."
  ok "https switched on (it renews automatically)"
fi
systemctl reload nginx

if curl -fsS --max-time 8 "https://$DOMAIN/healthz" >/dev/null 2>&1; then
  ok "https://$DOMAIN is answering"
else
  note "Couldn't reach https://$DOMAIN from here yet. Give it a minute and try again."
fi

bold "All done"
echo "  Check it:       curl https://$DOMAIN/api/status"
echo "  Update later:   cd $SRC && git pull && sudo bash install.sh"
echo "  Fuel keys:      cd $SRC && sudo bash install.sh --fuel-keys"
echo "  Logs:           journalctl -u $SERVICE -n 50"
