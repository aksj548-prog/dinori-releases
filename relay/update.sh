#!/bin/bash
# 서버 코드를 최신으로 — «sudo bash /opt/dinori-releases/relay/update.sh»
set -e
git -C /opt/dinori-releases pull --ff-only
chown -R dinori:dinori /opt/dinori-releases
(cd /opt/dinori-releases/relay && sudo -u dinori npm install --omit=dev --no-audit --no-fund)
systemctl restart dinori-clash
sleep 1; curl -fsS http://127.0.0.1:8787/health; echo
