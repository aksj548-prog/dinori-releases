// 다이노리 대격돌 — 한국 서버(릴레이). 로직은 ../src/clash_hall.js 를 그대로 쓰고, 여기는 접속만 받는 껍데기예요.
//  · 웹소켓: 아무 주소나 업그레이드 요청이면 받음 (/api/clash/ws · /api/clash/party)
//  · 대난투극 로비가 파티를 확인하는 주소: POST /internal/party/check (RELAY_KEY 를 정했다면 x-relay-key 헤더 필요)
//  · 상태 확인: GET /health
//  · 설정(환경 변수): PORT(기본 8787) · HOST(기본 127.0.0.1 — 앞에 Caddy 가 TLS 를 붙여요) · ACCOUNTS_URL(계정 서버 주소) · RELAY_KEY
import http from "node:http";
import { WebSocketServer } from "ws";
import { register } from "node:module";
import { ClashHall, TICK_MS } from "../src/clash_hall.js";

const PORT = +process.env.PORT || 8787;
const HOST = process.env.HOST || "127.0.0.1";
const ACCOUNTS_URL = (process.env.ACCOUNTS_URL || "https://dinori-releases.detaileddescription.workers.dev").replace(/\/$/, "");
const RELAY_KEY = process.env.RELAY_KEY || "";
const started = Date.now();

// 12/24 대난투극 전투방 — src/brawl.js 가 .json 을 import 속성 없이 불러서 Node 에서는 변환 훅이 필요해요
register("./json-hook.mjs", import.meta.url);
const { BrawlRooms } = await import("./brawl_room.js");
const brawl = new BrawlRooms({ cfBase: ACCOUNTS_URL, relayKey: RELAY_KEY });
setInterval(() => brawl.sweep(), 60_000);

const hall = new ClashHall();
setInterval(() => { try { hall.tick(); } catch (e) { console.error("tick 오류", e); } }, Math.min(TICK_MS, 10));

// 파티 로비(lobby 2)는 계정 서버에 «이 사람이 맞나 · 닉네임이 뭔가» 를 물어 확인 (Cloudflare 판 clash_do.js 와 같은 규칙)
async function accountNick(aid, token) {
  const res = await fetch(`${ACCOUNTS_URL}/api/acct/me`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ aid, token }), signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error("계정 확인 실패");
  const a = await res.json();
  if (!a || !a.nick || a.suspended) throw new Error("닉네임 없음");
  return a.nick;
}

const server = http.createServer(async (req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  if (path === "/health") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    return res.end(JSON.stringify({ ok: true, up: Math.round((Date.now() - started) / 1000), clients: hall.clients.size, ...hall.stats?.(), brawl: RELAY_KEY ? brawl.count : null }));
  }
  if (path === "/internal/party/check" && req.method === "POST") {
    if (RELAY_KEY && req.headers["x-relay-key"] !== RELAY_KEY) { res.writeHead(403); return res.end("{}"); }
    let body = "";
    for await (const ch of req) { body += ch; if (body.length > 4096) { res.writeHead(413); return res.end("{}"); } }
    let b = {}; try { b = JSON.parse(body); } catch { /* 빈 값 */ }
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify(hall.partyInfo(b.code, b.pass)));
  }
  if (path === "/internal/brawl/init" && req.method === "POST") {                       // Cloudflare 로비가 «이 방을 한국 서버에서 열어 줘» 라고 부름
    if (!RELAY_KEY || req.headers["x-relay-key"] !== RELAY_KEY) { res.writeHead(403); return res.end("{}"); }
    let body = "";
    for await (const ch of req) { body += ch; if (body.length > 262144) { res.writeHead(413); return res.end("{}"); } }
    try {
      brawl.init(JSON.parse(body));
      res.writeHead(200, { "content-type": "application/json" });
      return res.end('{"ok":true}');
    } catch (e) {
      console.error("대난투극 방 만들기 실패", e.message);
      res.writeHead(400, { "content-type": "application/json" });
      return res.end('{"ok":false}');
    }
  }
  res.writeHead(426, { "content-type": "text/plain; charset=utf-8" });
  res.end("websocket 으로 접속하세요");
});

const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 8192 });
const bwss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 4096 });
server.on("upgrade", (req, socket, head) => {
  socket.setNoDelay(true);                                  // 작은 입력을 모아 보내느라 늦어지지 않게
  const u = new URL(req.url, "http://x");
  const bm = u.pathname.match(/^\/api\/brawl\/room\/([0-9a-f]{24})$/);
  if (bm) {                                                 // 대난투극 전투방
    const room = brawl.rooms.get(bm[1]);
    if (!room) { socket.write("HTTP/1.1 404 Not Found\r\n\r\n"); return socket.destroy(); }
    return bwss.handleUpgrade(req, socket, head, (ws) => brawl.join(ws, room, u.searchParams.get("tok") || ""));
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});

wss.on("connection", (ws) => {
  const c = hall.connect(
    (obj) => { try { ws.send(JSON.stringify(obj)); } catch { /* 끊긴 소켓 */ } },
    () => { try { ws.close(); } catch { /* */ } },
  );
  let checking = false;
  ws.on("message", async (data, isBinary) => {
    if (isBinary) return;
    let m;
    try { m = JSON.parse(data.toString()); } catch { return; }
    if (!m || checking) return;
    if (m.lobby === 2 && ["plisten", "pcreate", "pjoin"].includes(m.t)) {
      if (c.isParty || c.state !== "new") return;
      checking = true;
      try {
        m.nick = await accountNick(m.aid, m.token);
        delete m.token; delete m.aid;
      } catch {
        c.send({ t: "error", msg: "계정 연동과 닉네임을 확인해 주세요." });
        return;
      } finally { checking = false; }
    }
    if (hall.clients.has(c)) hall.message(c, m);
  });
  const gone = () => hall.disconnect(c);
  ws.on("close", gone);
  ws.on("error", gone);
});

server.listen(PORT, HOST, () => console.log(`대격돌 한국 서버 시작 — ${HOST}:${PORT}`));
process.on("SIGTERM", () => { server.close(); process.exit(0); });
