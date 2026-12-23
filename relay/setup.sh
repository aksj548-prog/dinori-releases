#!/bin/bash
# 우분투 22.04 / 24.04 새 서버에서 «sudo bash setup.sh» 한 번이면 끝나요. (여러 번 돌려도 안전)
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "sudo bash setup.sh 로 실행해 주세요"; exit 1; }
REPO=https://github.com/aksj548-prog/dinori-releases.git
DIR=/opt/dinori-releases

IP=$(curl -4 -fsS https://api.ipify.org || true)
[ -n "$IP" ] || { echo "공인 IP 를 알 수 없어요 (인터넷 연결 확인)"; exit 1; }
HOST="${HOST_NAME:-${IP//./-}.nip.io}"          # 도메인이 있으면 «sudo HOST_NAME=clash.내도메인.com bash setup.sh»
echo "서버 주소: $HOST"

export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y curl git ca-certificates gnupg debian-keyring debian-archive-keyring apt-transport-https ufw
# Node 22
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
# Caddy (https 인증서 자동)
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  apt-get update -y && apt-get install -y caddy
fi

id dinori >/dev/null 2>&1 || useradd --system --home "$DIR" --shell /usr/sbin/nologin dinori
if [ ! -d "$DIR/.git" ]; then
  git clone --depth 1 --filter=blob:none --sparse "$REPO" "$DIR"
  git -C "$DIR" sparse-checkout set relay src
else
  git -C "$DIR" pull --ff-only
fi
chown -R dinori:dinori "$DIR"
(cd "$DIR/relay" && sudo -u dinori npm install --omit=dev --no-audit --no-fund)

[ -f /etc/dinori-clash.env ] || printf 'ACCOUNTS_URL=https://dinori-releases.detaileddescription.workers.dev\n# RELAY_KEY=여기에-아무-긴-문자열 (정하면 Cloudflare 쪽에도 같은 값을 넣어야 해요)\n' > /etc/dinori-clash.env
cp "$DIR/relay/dinori-clash.service" /etc/systemd/system/dinori-clash.service
sed "s/__HOST__/$HOST/" "$DIR/relay/Caddyfile.template" > /etc/caddy/Caddyfile
systemctl daemon-reload
systemctl enable --now dinori-clash
systemctl restart dinori-clash
systemctl restart caddy

# 방화벽: SSH · 80 · 443 만 열기
ufw allow OpenSSH >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null
ufw --force enable >/dev/null

sleep 3
echo "── 확인 ──"
curl -fsS "http://127.0.0.1:8787/health" && echo
echo "https 확인(인증서 발급에 10~60초 걸릴 수 있어요): https://$HOST/health"
echo "완료. 이 주소를 알려 주세요 → wss://$HOST/api/clash/"
