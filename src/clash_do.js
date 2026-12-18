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
      return Response.json(this.hall.partyInfo(body.code));
    }
    if (request.headers.get("Upgrade") !== "websocket") return new Response("websocket 으로 접속하세요", { status: 426 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    const c = this.hall.connect(
      (obj) => { try { server.send(JSON.stringify(obj)); } catch (e) { /* 끊긴 소켓 */ } },
      () => { try { server.close(); } catch (e) { /* */ } },
    );
    server.addEventListener("message", (ev) => {
      if (typeof ev.data !== "string" || ev.data.length > 8192) return;       // 입력은 아주 작다 — 큰 것은 버림
      try { this.hall.message(c, JSON.parse(ev.data)); } catch (e) { /* 잘못된 입력 무시 */ }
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
