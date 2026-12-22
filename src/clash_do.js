// Cloudflare Durable Object 껍데기 — 로직은 clash_hall.js 에 있다 (시험은 local_server.js 로)
import { DurableObject } from "cloudflare:workers";
import { ClashHall, TICK_MS } from "./clash_hall.js";

export class ClashHallDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.hall = new ClashHall();
    this.timer = null;
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/internal/party/check" && request.method === "POST") {       // 대난투극 로비가 파티 정보를 물어봄 (밖에서는 닿지 않는 경로)
      const body = await request.json().catch(() => ({}));
      return Response.json(this.hall.partyInfo(body.code, body.pass));
    }
    if (request.headers.get("Upgrade") !== "websocket") return new Response("websocket 으로 접속하세요", { status: 426 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    const c = this.hall.connect(
      (obj) => { try { server.send(JSON.stringify(obj)); } catch (e) { /* 끊긴 소켓 */ } },
      () => { try { server.close(); } catch (e) { /* */ } },
    );
    let checking = false;
    server.addEventListener("message", async (ev) => {
      if (typeof ev.data !== "string" || ev.data.length > 8192) return;       // 입력은 아주 작다 — 큰 것은 버림
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (!m || checking) return;
      if (m.lobby === 2 && ["plisten", "pcreate", "pjoin"].includes(m.t)) {
        if (c.isParty || c.state !== "new") return;
        checking = true;
        try {
          const ac = this.env.ACCOUNTS;
          const res = await ac.get(ac.idFromName("main")).fetch(new Request("https://internal/internal/nick", {
            method: "POST", body: JSON.stringify({ aid: m.aid, token: m.token }) }));
          const account = await res.json();
          if (!account.ok || !account.nick) throw new Error();
          m.nick = account.nick;
          delete m.token;
          delete m.aid;
        } catch {
          c.send({ t: "error", msg: "계정 연동과 닉네임을 확인해 주세요." });
          return;
        } finally { checking = false; }
      }
      if (this.hall.clients.has(c)) this.hall.message(c, m);
    });
    const gone = () => this.hall.disconnect(c);
    server.addEventListener("close", gone);
    server.addEventListener("error", gone);
    this.ensureTimer();
    return new Response(null, { status: 101, webSocket: client });
  }

  ensureTimer() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.hall.tick();
      if (!this.hall.clients.size) { clearInterval(this.timer); this.timer = null; }     // 아무도 없으면 시계 멈춤
    }, TICK_MS);
  }
}
