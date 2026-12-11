#!/usr/bin/env bash
# 단타차트 자동 주문 서버 설치 (Ubuntu·Debian). 실행: curl -fsSL https://ddabak-nh.github.io/danta-chart/bot-install.sh | bash
set -e
URL="https://ddabak-nh.github.io/danta-chart"
D=/opt/dantabot
if [ "$(id -u)" != 0 ]; then echo "root 계정으로 실행해 주세요 (앞에 sudo)"; exit 1; fi
echo "===== 단타차트 자동 주문 서버 설치 ====="
NODE=$(command -v node || true)
if [ -z "$NODE" ] || [ "$($NODE -p 'process.versions.node.split(".")[0]')" -lt 18 ]; then
  echo "[1/4] Node.js 설치 중..."
  case "$(uname -m)" in x86_64) A=x64;; aarch64) A=arm64;; *) echo "지원하지 않는 CPU: $(uname -m)"; exit 1;; esac
  F=$(curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt | grep -o "node-v[0-9.]*-linux-$A.tar.xz" | head -1)
  curl -fsSL "https://nodejs.org/dist/latest-v22.x/$F" -o /tmp/node.tar.xz
  mkdir -p /opt/node && tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1 && rm -f /tmp/node.tar.xz
  ln -sf /opt/node/bin/node /usr/local/bin/node; NODE=/usr/local/bin/node
else echo "[1/4] Node.js 있음 ($($NODE -v))"; fi
echo "[2/4] 봇 내려받는 중..."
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
  update) curl -fsSL "$URL/dantabot.js?t=\$(date +%s)" -o "\$D/dantabot.js.new" && runuser -u dantabot -- "\$N" "\$D/dantabot.js.new" version && mv "\$D/dantabot.js.new" "\$D/dantabot.js" && chown dantabot:dantabot "\$D/dantabot.js" && systemctl restart dantabot && echo "업데이트 완료" ;;
  setup|tg) systemctl stop dantabot 2>/dev/null || true; cd "\$D" && runuser -u dantabot -- "\$N" "\$D/dantabot.js" "\$1" </dev/tty; systemctl start dantabot; echo "봇 다시 시작했어요" ;;
  *) cd "\$D" && runuser -u dantabot -- "\$N" "\$D/dantabot.js" "\$@" ;;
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
echo "[3/4] 설정 (API 키·배율·텔레그램)"
cd "$D" && runuser -u dantabot -- "$NODE" "$D/dantabot.js" setup </dev/tty
echo "[4/4] 봇 시작"
systemctl enable --now dantabot >/dev/null 2>&1
sleep 3; systemctl --no-pager status dantabot | sed -n 1,3p
echo
echo "끝! 이 서버가 24시간 돌기 때문에 노트북·휴대폰은 꺼도 돼요."
echo "명령: dantabot status (상태) · dantabot log (기록) · dantabot mode off (끄기) · dantabot setup (다시 설정) · dantabot update (새 버전)"
