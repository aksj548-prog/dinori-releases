// 대난투극 전투방 — 한국 서버판 (Cloudflare 의 BrawlHall 방 부분과 같은 규칙: src/brawl.js 를 그대로 씀)
//  · Cloudflare 로비가 사람을 모아 방을 정하면 POST /internal/brawl/init (x-relay-key) 으로 이 서버에 방을 만들어 달라고 해요.
//  · 플레이어는 wss://…/api/brawl/room/<id>?tok=… 로 들어와 0.1초마다 상태를 받아요.
//  · 판이 끝나면 랭킹 · 보상은 Cloudflare 가 기록해요 (POST /api/brawl/relay/rank · reward, x-relay-key) — 이 서버는 점수를 저장하지 않아요.
import { Brawl, TICK } from "../src/brawl.js";

const START_MS = 6_000, KEEP_MS = 30_000, IDLE_MS = 120_000;
const DAILY = 5;
const REWARD = { win: { ammo: 400, amber: 2 }, lose: { ammo: 150, amber: 0 }, draw: { ammo: 250, amber: 1 }, mvp: { ammo: 100 }, capkill: { ammo: 100 } };
const send = (ws, o) => { try { if (ws.readyState === 1) ws.send(JSON.stringify(o)); } catch { /* 끊김 */ } };

// 12/18 파티: 같은 파티는 같은 팀 (brawl_hall.js 의 PartyBrawl · assignParties 와 같은 규칙 — 그쪽은 cloudflare:workers 를 불러서 여기서는 못 씀)
let PARTY_NOW = null;
class PartyBrawl extends Brawl {
  spawn() {
    if (PARTY_NOW && PARTY_NOW.length) assignParties(this.players, PARTY_NOW);
    super.spawn();
  }
}
function assignParties(players, groups) {
  const n = players.length, half = n / 2;
  const inParty = new Set(groups.flat());
  const units = [...groups.map((g) => g.slice()), ...players.map((_, i) => i).filter((i) => !inParty.has(i)).map((i) => [i])];
  const k = units.length;
  const totalHum = players.filter((p) => p.human).length;
  const totalPow = players.reduce((a, p) => a + p.power, 0);
  let best = null, bk = Infinity;
  for (let mask = 0; mask < (1 << k); mask++) {
    let cnt = 0, hum = 0, pow = 0;
    for (let u = 0; u < k; u++) if ((mask >> u) & 1) for (const i of units[u]) { cnt++; if (players[i].human) hum++; pow += players[i].power; }
    if (cnt !== half) continue;
    const key = Math.abs(totalHum - 2 * hum) * 1e9 + Math.abs(totalPow - 2 * pow) + ((mask & 1) ? 0.5 : 0);
    if (key < bk) { bk = key; best = mask; }
  }
  if (best === null) return false;
  units.forEach((u, idx) => { for (const i of u) players[i].team = ((best >> idx) & 1) ? 0 : 1; });
  return true;
}

export class BrawlRooms {
  constructor({ cfBase, relayKey }) {
    this.cf = cfBase.replace(/\/$/, "");
    this.key = relayKey;
    this.rooms = new Map();
  }

  get count() { return this.rooms.size; }

  init(body) {
    if (!body || typeof body.id !== "string" || !/^[0-9a-f]{24}$/.test(body.id) || !Array.isArray(body.players) || body.players.length !== 10) throw new Error("bad init");
    if (this.rooms.size >= 200) throw new Error("full");
    PARTY_NOW = Array.isArray(body.parties) ? body.parties : null;
    let b;
    try { b = new PartyBrawl(body.players.map(p => ({ name: p.name, human: p.human, units: p.units, power: p.power })), body.seed); }
    finally { PARTY_NOW = null; }
    for (const p of b.players) p.ai = true;
    const room = { id: body.id, b, test: !!body.test, started: false, created: Date.now(), done: false, ended: 0,
      seats: body.players.map((p, i) => ({ idx: i, tok: p.tok || null, aid: p.aid || null, nick: p.name, human: p.human, ws: null, left: false })) };
    room.loop = setInterval(() => { try { this.tick(room); } catch (e) { console.error("brawl tick 오류", e); this.close(room); } }, TICK * 1000);
    this.rooms.set(room.id, room);
    return room;
  }

  close(room) {
    clearInterval(room.loop);
    for (const s of room.seats) if (s.ws) { try { s.ws.close(1000); } catch { /* */ } }
    this.rooms.delete(room.id);
  }

  // WebSocket 이 올라온 뒤 (id · tok 확인은 부르는 쪽 server.js 가 이미 방을 찾았음)
  join(ws, room, tok) {
    const seat = room.seats.find(s => s.tok && s.tok === tok);
    if (!seat || room.done) { try { ws.close(1008, "no room"); } catch { /* */ } return; }
    if (seat.ws) { try { seat.ws.close(1000); } catch { /* */ } }
    seat.ws = ws; seat.left = false;
    const pl = room.b.players[seat.idx];
    pl.ai = false;
    send(ws, { t: "intro", me: seat.idx, test: room.test, started: room.started, ...room.b.intro() });
    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      let m; try { m = JSON.parse(data.toString()); } catch { return; }
      if (!m || typeof m !== "object") return;
      const now = Date.now();
      if (seat.last && now - seat.last < 150) return;
      seat.last = now;
      const b = room.b;
      if (!room.started || b.over) return;
      let msg = null;
      if (m.t === "cmd") { if (!b.command(pl, m.c)) msg = "상대 대장은 이미 쓰러졌어요"; }
      else if (m.t === "focus") { if (!b.setFocus(pl, m.uid | 0, !!m.fossil)) msg = "집중할 수 없는 대상이에요"; }
      else if (m.t === "potion") msg = b.potion(pl);
      else if (m.t === "revive") msg = b.revive(pl, Number.isInteger(m.uid) ? m.uid : null) || "되살리는 중… (2초)";
      if (msg) send(ws, { t: "say", msg });
    });
    const bye = () => { if (seat.ws === ws) { seat.ws = null; seat.left = !room.done; if (!room.b.over) pl.ai = true; } };
    ws.on("close", bye);
    ws.on("error", bye);
  }

  tick(room) {
    const now = Date.now();
    const humans = room.seats.filter(s => s.human);
    if (!room.started) {
      const all = humans.every(s => s.ws);
      if (all || now - room.created > START_MS) {
        room.started = true;
        for (const s of humans) if (!s.ws) s.left = true;
        for (const s of room.seats) if (s.ws) send(s.ws, { t: "go" });
      } else return;
    }
    const b = room.b;
    if (!b.over) {
      for (let k = 0, n = Math.max(1, +process.env.BRAWL_FAST || 1); k < n && !b.over; k++) b.step(TICK);      // BRAWL_FAST: 로컬 시험 빨리 감기
      const ev = b.events.splice(0);
      for (const s of room.seats) if (s.ws) send(s.ws, { t: "s", ...b.snapshot(s.idx), ev });
      if (b.over) this.end(room);
    } else if (now - room.ended > KEEP_MS || humans.every(s => !s.ws)) {
      this.close(room);
    }
  }

  async cf_post(path, body) {
    const res = await fetch(this.cf + path, { method: "POST", headers: { "content-type": "application/json", "x-relay-key": this.key }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error("cf " + res.status);
    return res.json();
  }

  async end(room) {
    const b = room.b, res = b.result;
    room.done = true; room.ended = Date.now();
    const mvpU = b.units.find(u => u.uid === res.mvp);
    const capKiller = [0, 1].map(t => b.units.find(u => u.capt && u.team === t && !u.alive));
    const humans = room.seats.filter(s => s.human && !s.left && s.aid);
    let ok = {}, rank = {};
    const ranked = room.seats.filter(s => s.human && s.aid);
    if (!room.test && ranked.length >= 2) {
      try {
        const rr = await this.cf_post("/api/brawl/relay/rank", { list: ranked.map(s => {
          const pl = b.players[s.idx];
          const resv = s.left ? "left" : res.winner === null ? "draw" : res.winner === pl.team ? "win" : "lose";
          return { aid: s.aid, nick: s.nick, res: resv, mvp: !!(mvpU && mvpU.pl === pl), cap: !!capKiller[1 - pl.team] };
        }) });
        rank = rr.rank || {};
      } catch (e) { console.error("랭킹 기록 실패", e.message); rank = {}; }
    }
    if (!room.test && humans.length) {
      try {
        const rr = await this.cf_post("/api/brawl/relay/reward", { room: room.id, aids: humans.map(s => s.aid), summary: { winner: res.winner, why: res.why, score: res.score, t: Math.round(res.time),
          humans: room.seats.filter(s => s.human).map(s => s.nick) } });
        ok = rr.ok || {};
      } catch (e) { console.error("보상 기록 실패", e.message); ok = {}; }
    }
    for (const s of room.seats) {
      if (!s.ws) continue;
      const pl = b.players[s.idx];
      const draw = res.winner === null, win = !draw && res.winner === pl.team;
      let reward = null, rwhy = room.test ? "테스트 버전이라 보상은 없어요" : "";
      if (!room.test && s.aid && !s.left) {
        if (ok[s.aid]) {
          const base = draw ? REWARD.draw : (win ? REWARD.win : REWARD.lose);
          reward = { ammo: base.ammo, amber: base.amber || 0 };
          if (mvpU && mvpU.pl === pl) reward.ammo += REWARD.mvp.ammo;
          if (capKiller[1 - pl.team]) reward.ammo += REWARD.capkill.ammo;
        } else rwhy = `오늘 보상은 ${DAILY}판까지 받았어요`;
      } else if (s.left) rwhy = "중간에 나가서 보상이 없어요";
      send(s.ws, { t: "result", ...res, me: s.idx, team: pl.team, win, draw, mvp_name: mvpU ? [mvpU.pl.name, mvpU.name, Math.floor(mvpU.dmg)] : null, reward, rwhy,
        rank: (s.aid && rank[s.aid]) || null });
    }
  }

  // 아무도 안 들어온 방 · 오래된 방 정리 (1분마다)
  sweep() {
    const now = Date.now();
    for (const room of [...this.rooms.values()]) {
      if (!room.started && now - room.created > IDLE_MS) this.close(room);
    }
  }
}
