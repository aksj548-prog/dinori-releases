# 대격돌 한국 서버 (relay)

Cloudflare 에는 «서울에 두기» 설정이 없어서, 한국에 있는 작은 서버에 같은 프로그램을 올려요.
(실유저 대결은 입력이 서버를 갔다 와야 실행돼서 서버가 가까울수록 반응이 빨라요 — Cloudflare 약 65~87ms → 한국 서버 약 10~25ms 예상)

## 준비 (사용자가 직접)
1. 한국(서울) 리전 서버를 하나 빌려요. 우분투 22.04/24.04 · 1 vCPU · 1GB 메모리면 충분해요.
   - 예: AWS Lightsail 서울 (월 $5 안팎) · Vultr 서울 · Oracle Cloud 춘천(무료 등급이 있지만 가입이 까다로워요)
   - 결제 정보 입력은 제가 대신할 수 없어요 — 가입·결제는 직접 해 주세요.
2. 서버의 방화벽(보안 그룹)에서 **22(SSH) · 80 · 443** 을 열어요. (Lightsail 은 «네트워킹» 탭)
3. SSH 로 접속해요 (서비스 화면의 «브라우저 SSH» 버튼이 가장 쉬워요).

## 설치 (명령 2줄)
```
sudo apt-get update && sudo apt-get install -y git curl
curl -fsSL https://raw.githubusercontent.com/aksj548-prog/dinori-releases/main/relay/setup.sh -o setup.sh && sudo bash setup.sh
```
- 끝에 `완료. 이 주소를 알려 주세요 → wss://…` 가 나오면 성공이에요. 그 **주소를 저에게 알려 주세요**.
- 주소는 `서버IP.nip.io` 형태(예: `13-125-1-2.nip.io`)로 자동 만들어져요. 이미 도메인이 있으면
  `sudo HOST_NAME=clash.내도메인.com bash setup.sh` 로 실행하고 도메인의 A 레코드를 서버 IP 로 해 두세요.
- 서버 IP 가 바뀌면(고정 IP 를 안 쓰면) 주소도 바뀌어요 — Lightsail 은 «고정 IP» 를 꼭 붙이세요.

## 켜기 (제가 해요)
주소를 받으면 `wrangler.jsonc` 의 `CLASH_RELAY` 에 `https://주소` 를 넣고 서버를 올려요(승인 필요).
그 뒤부터 새로 켜는 게임이 «서버 안내» 를 받아 한국 서버로 접속하고, 한국 서버가 안 열리면 자동으로 예전 서버(Cloudflare)로 가요.
- 끄려면 `CLASH_RELAY` 를 비우고 다시 올리면 돼요(게임 업데이트 필요 없음).

## 운영
| 하고 싶은 일 | 명령 |
|---|---|
| 상태 보기 | `curl -s http://127.0.0.1:8787/health` (밖에서는 `https://주소/health`) |
| 로그 보기 | `sudo journalctl -u dinori-clash -f` |
| 다시 켜기 | `sudo systemctl restart dinori-clash` |
| 코드 업데이트 | `sudo bash /opt/dinori-releases/relay/update.sh` |
| 인증서(https) 문제 | `sudo journalctl -u caddy -n 50` · 80/443 이 열려 있는지 확인 |

## 알아둘 점
- 서버가 꺼지면 진행 중인 대결·열린 파티가 끊겨요(게임은 AI 와 이어서 진행). 자동으로 다시 켜지도록(Restart=always) 해 뒀어요.
- 업데이트(`update.sh`)도 같은 이유로 대결 중에는 피하세요.
- 같은 버전의 두 클라이언트가 **같은 서버**에 붙어야 매칭돼요. 이 때문에 한국 서버를 켜는 순간 이미 켜진 게임(안내를 이미 받은 게임)은 최대 10분간 예전 서버에 남아 있을 수 있어요.
- 계정 토큰은 파티를 만들 때만 한국 서버로 가고, 서버는 그 즉시 계정 서버에 확인한 뒤 버려요(저장 안 함).
- RELAY_KEY(선택): `/etc/dinori-clash.env` 에 정하면 대난투극 파티 확인 요청이 그 값을 가진 곳에서만 통과해요. Cloudflare 쪽에도 같은 이름의 비밀값을 넣어야 해서, 필요할 때만 쓰세요.

## 대난투극 전투방도 한국 서버에서 (12/24)
- 로비(사람 모으기) · 랭킹 · 보상 기록은 계속 Cloudflare 가 맡고, **전투방(0.1초마다 계산)만** 이 서버에서 열어요.
- 켜는 법: ① `/etc/dinori-clash.env` 에 `RELAY_KEY=아무-긴-문자열` 을 넣고 `sudo systemctl restart dinori-clash`
  ② Cloudflare Worker 의 비밀값 `RELAY_KEY` 에 **같은 값**을 넣고 다시 올리기. (둘 중 하나라도 비어 있으면 예전처럼 Cloudflare 방을 써요)
- 한국 서버가 방을 못 열면(꺼짐 · 2.5초 안에 답이 없음) 그 판만 자동으로 Cloudflare 방으로 열려요.
- 상태: `curl -s http://127.0.0.1:8787/health` 의 `brawl` 이 지금 열린 전투방 수(RELAY_KEY 없으면 null).
