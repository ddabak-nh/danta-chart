#!/usr/bin/env bash
# Danta chart auto-trader server install (Ubuntu/Debian).
#   curl -fsSL ddabak-nh.github.io/danta-chart/bot-install.sh -o i.sh ; bash i.sh
set -e
URL="https://ddabak-nh.github.io/danta-chart"
D=/opt/dantabot
if [ "$(id -u)" != 0 ]; then echo "Run as root (sudo)"; exit 1; fi
echo "===== Danta chart auto-trader install ====="
NODE=$(command -v node || true)
if [ -z "$NODE" ] || [ "$($NODE -p 'process.versions.node.split(".")[0]')" -lt 18 ]; then
  echo "[1/4] Installing Node.js ..."
  case "$(uname -m)" in x86_64) A=x64;; aarch64) A=arm64;; *) echo "Unsupported CPU: $(uname -m)"; exit 1;; esac
  F=$(curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt | grep -o "node-v[0-9.]*-linux-$A.tar.xz" | head -1)
  curl -fsSL "https://nodejs.org/dist/latest-v22.x/$F" -o /tmp/node.tar.xz
  mkdir -p /opt/node && tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1 && rm -f /tmp/node.tar.xz
  ln -sf /opt/node/bin/node /usr/local/bin/node; NODE=/usr/local/bin/node
else echo "[1/4] Node.js found ($($NODE -v))"; fi
echo "[2/4] Downloading the bot ..."
id dantabot >/dev/null 2>&1 || useradd -r -s /usr/sbin/nologin -d "$D" dantabot
mkdir -p "$D"
curl -fsSL "$URL/dantabot.js?t=$(date +%s)" -o "$D/dantabot.js"
chown -R dantabot:dantabot "$D"; chmod 700 "$D"
cat > /usr/local/bin/dantabot <<EOS
#!/usr/bin/env bash
D=$D; N=$NODE
case "\$1" in
  log) journalctl -u dantabot -n "\${2:-40}" --no-pager -o cat ;;
  watch) journalctl -u dantabot -f -o cat ;;
  start|stop|restart) systemctl "\$1" dantabot; systemctl --no-pager status dantabot | sed -n 1,3p ;;
  update) curl -fsSL "$URL/dantabot.js?t=\$(date +%s)" -o "\$D/dantabot.js.new" && runuser -u dantabot -- "\$N" "\$D/dantabot.js.new" version && mv "\$D/dantabot.js.new" "\$D/dantabot.js" && chown dantabot:dantabot "\$D/dantabot.js" && systemctl restart dantabot && echo "Updated" ;;
  web) systemctl stop dantabot 2>/dev/null || true; P=0; if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then ufw allow 8443/tcp >/dev/null; P=1; fi; cd "\$D" && runuser -u dantabot -- env TERM="\$TERM" "\$N" "\$D/dantabot.js" websetup; [ "\$P" = 1 ] && ufw delete allow 8443/tcp >/dev/null; systemctl start dantabot; echo "Bot started" ;;
  setup|tg) systemctl stop dantabot 2>/dev/null || true; cd "\$D" && runuser -u dantabot -- env TERM="\$TERM" "\$N" "\$D/dantabot.js" "\$1" </dev/tty; systemctl start dantabot; echo "Bot restarted" ;;
  *) cd "\$D" && runuser -u dantabot -- env TERM="\$TERM" "\$N" "\$D/dantabot.js" "\$@" ;;
esac
EOS
chmod 755 /usr/local/bin/dantabot
cat > /etc/systemd/system/dantabot.service <<EOS
[Unit]
Description=Danta chart auto trader
After=network-online.target
Wants=network-online.target
[Service]
User=dantabot
WorkingDirectory=$D
ExecStart=$NODE $D/dantabot.js run
Restart=always
RestartSec=15
[Install]
WantedBy=multi-user.target
EOS
systemctl daemon-reload
echo "[3/4] Setup in your browser (API key, leverage, Telegram)"
systemctl stop dantabot 2>/dev/null || true
P=0; if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then ufw allow 8443/tcp >/dev/null; P=1; fi
cd "$D" && runuser -u dantabot -- env TERM="$TERM" "$NODE" "$D/dantabot.js" websetup
[ "$P" = 1 ] && ufw delete allow 8443/tcp >/dev/null || true
echo "[4/4] Starting the bot"
systemctl enable --now dantabot >/dev/null 2>&1
sleep 3; systemctl --no-pager status dantabot | sed -n 1,3p
echo
echo "Done. The bot runs 24/7 on this server - your laptop and phone can be off."
echo "Commands: dantabot status | dantabot log | dantabot mode off | dantabot web (browser setup) | dantabot update"
