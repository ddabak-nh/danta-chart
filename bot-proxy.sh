#!/usr/bin/env bash
# Chart <-> server bot link: HTTPS address for the bot (Caddy + Let's Encrypt).
#   curl -fsSL ddabak-nh.github.io/danta-chart/bot-proxy.sh -o p.sh ; bash p.sh
set -e
DOM="${1:-bot.cravie-trading.com}"
URL="https://ddabak-nh.github.io/danta-chart"
if [ "$(id -u)" != 0 ]; then echo "Run as root (sudo)"; exit 1; fi
echo "===== Chart link setup: https://$DOM ====="
echo "[1/5] Updating the bot ..."
dantabot update || { echo "Bot update failed - is the bot installed? (bash i.sh)"; exit 1; }
echo "[2/5] Checking the address ..."
MY=$(curl -4 -fsS --max-time 10 https://api.ipify.org || curl -4 -fsS --max-time 10 https://ifconfig.me || true)
IP=$(getent ahostsv4 "$DOM" | awk 'NR==1{print $1}')
echo "  this server: $MY   $DOM -> ${IP:-none}"
if [ -z "$IP" ] || [ "$IP" != "$MY" ]; then echo "  The address does not point to this server yet. Fix DNS (A record, DNS only) and run again."; exit 1; fi
echo "[3/5] Installing Caddy (web server with free HTTPS) ..."
if ! command -v caddy >/dev/null; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq && apt-get install -y -qq caddy >/dev/null || {
    echo "  apt failed - downloading Caddy directly"
    case "$(uname -m)" in x86_64) A=amd64;; aarch64) A=arm64;; *) echo "Unsupported CPU"; exit 1;; esac
    curl -fsSL "https://caddyserver.com/api/download?os=linux&arch=$A" -o /usr/bin/caddy && chmod 755 /usr/bin/caddy
    id caddy >/dev/null 2>&1 || useradd -r -s /usr/sbin/nologin -d /var/lib/caddy -m caddy
    mkdir -p /etc/caddy
    cat > /etc/systemd/system/caddy.service <<EOS
[Unit]
Description=Caddy
After=network-online.target
Wants=network-online.target
[Service]
User=caddy
Group=caddy
ExecStart=/usr/bin/caddy run --environ --config /etc/caddy/Caddyfile
ExecReload=/usr/bin/caddy reload --config /etc/caddy/Caddyfile --force
AmbientCapabilities=CAP_NET_BIND_SERVICE
Restart=always
[Install]
WantedBy=multi-user.target
EOS
    systemctl daemon-reload; }
fi
echo "  $(caddy version | cut -d' ' -f1)"
echo "[4/5] Writing the Caddy config ..."
[ -f /etc/caddy/Caddyfile ] && ! grep -q "dantabot" /etc/caddy/Caddyfile && cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.orig
cat > /etc/caddy/Caddyfile <<EOS
# dantabot: chart -> bot link (only /api/* goes to the bot)
$DOM {
	encode gzip
	handle /api/* {
		reverse_proxy 127.0.0.1:8787
	}
	handle {
		respond "dantabot" 200
	}
	log {
		output discard
	}
}
EOS
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; echo "  firewall: 80, 443 open"; fi
systemctl enable caddy >/dev/null 2>&1; systemctl restart caddy
echo "[5/5] Getting the HTTPS certificate and testing (up to 1 min) ..."
OK=0; for i in $(seq 1 20); do sleep 3; if curl -fsS --max-time 5 "https://$DOM/api/ping" 2>/dev/null | grep -q '"ok":true'; then OK=1; break; fi; done
if [ "$OK" = 1 ]; then
  echo; echo "OK: https://$DOM is ready."; curl -fsS "https://$DOM/api/ping"; echo
  echo "Now in the chart: Order panel > Connection > Server (dantabot) > Connect, then approve in Telegram."
else
  echo; echo "Not ready yet. Check: journalctl -u caddy -n 30 --no-pager"; echo "(Cloudflare record must be 'DNS only' - gray cloud)"
fi
