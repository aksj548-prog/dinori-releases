// 대난투극 온라인 — 로비(사람 모으기) + 방(전투 10Hz) Durable Object
// · /api/brawl/lobby  (WebSocket) : join → 대기(최대 90초 · 2명 이상이면 «AI 와 바로 시작») → match {room, tok}
// · /api/brawl/room/<id> (WebSocket ?tok=) : intro → 0.1초마다 상태 → 끝나면 result
// 규칙: 혼자(사람 1명)는 시작 안 함 — 90초가 지나도 한 명 더 올 때까지 기다림. 테스트 버전(test)은 혼자 바로 시작 · 보상 없음.
import { DurableObject } from "cloudflare:workers";
import { Brawl, cleanUnit, botUnits, BOT_NAMES, rng, TICK } from "./brawl.js";
import { packUnits } from "./clash_hall.js";

const PARTY_PENDING_MS = 20_000;  // 파티 시작 뒤 파티원이 모두 로비에 들어와야 하는 시간 (12/18 파티)
const WAIT_MS = 90_000;           // 최대 대기
const START_MS = 6_000;           // 방이 만들어진 뒤 모두 들어올 때까지 (다 들어오면 바로)
const KEEP_MS = 30_000;           // 끝난 뒤 방 유지
const DAILY = 5;                  // 하루 보상 판 수 (한국 날짜)
const REWARD = { win: { ammo: 400, amber: 2 }, lose: { ammo: 150, amber: 0 }, draw: { ammo: 250, amber: 1 }, mvp: { ammo: 100 }, capkill: { ammo: 100 } };
// 랭킹 — 점수로 등급 (아이언 → 실버 → 골드 → 다이아몬드 → 마스터) · 테스트 판 · 혼자 판은 안 셈
const RANK_PTS = { win: 30, draw: 5, lose: -20, left: -20, mvp: 10, capkill: 5 };
const TIERS = [["마스터", 1800], ["다이아몬드", 1200], ["골드", 700], ["실버", 300], ["아이언", 0]];
const tierOf = s => (TIERS.find(([, lo]) => s >= lo) || TIERS[TIERS.length - 1])[0];
const kstDay = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const send = (ws, o) => { try { ws.send(JSON.stringify(o)); } catch (e) { /* 끊김 */ } };
const rid = () => [...crypto.getRandomValues(new Uint8Array(12))].map(b => b.toString(16).padStart(2, "0")).join("");

// 12/18 파티: 같은 파티는 같은 팀. brawl.js 의 팀 나누기(splitTeams)는 파티를 모르므로,
// 생성 직후 유닛이 놓이기 전(spawn)에 «파티를 쪼개지 않는 가장 균형 잡힌 5:5» 로 팀만 다시 정한다.
let PARTY_NOW = null;
class PartyBrawl extends Brawl {
  spawn() {
    if (PARTY_NOW && PARTY_NOW.length) assignParties(this.players, PARTY_NOW);
    super.spawn();
  }
}

export function assignParties(players, groups) {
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
    const key = Math.abs(totalHum - 2 * hum) * 1e9 + Math.abs(totalPow - 2 * pow) + ((mask & 1) ? 0.5 : 0);    // 사람 수 균형 → 세기 균형
    if (key < bk) { bk = key; best = mask; }
  }
  if (best === null) return false;                              // 나눌 수 없으면(로비가 미리 걸러서 거의 없음) 기존 팀 그대로
  units.forEach((u, idx) => { for (const i of u) players[i].team = ((best >> idx) & 1) ? 0 : 1; });
  return true;
}

export class BrawlHall extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.storage = ctx.storage;
    this.sql = ctx.storage.sql;
    this.q = [];                  // 로비 대기열 [{ws, aid, nick, units, power, joined}]
    this.deadline = 0;
    this.timer = null;
    this.room = null;             // 방: {b, seats:[{tok, aid, nick, ws, human}], loop, test, started}
  }

  async fetch(req) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (url.hostname === "internal" && p === "/erase-account" && req.method === "POST") {
      const {aid, nick} = await req.json();
      if (!aid) return Response.json({ok:false}, {status:400});
      this.rankTable();
      this.dailyTables();
      this.storage.transactionSync(() => {
        const old = this.sql.exec("SELECT nick FROM brawl_rank WHERE aid=?", aid).toArray()[0]?.nick;
        this.sql.exec("DELETE FROM brawl_rank WHERE aid=?", aid);
        this.sql.exec("DELETE FROM brawl_daily WHERE aid=?", aid);
        // 구버전 전투 요약은 닉네임만 기록했다. 다른 참가자 이름과 경기 결과는 유지한다.
        for (const name of new Set([old, nick].filter(Boolean))) {
          const rows = this.sql.exec("SELECT id,data FROM brawl_log WHERE instr(data,?)>0", JSON.stringify(name)).toArray();
          for (const row of rows) {
            const data = JSON.parse(row.data);
            if (!Array.isArray(data.humans) || !data.humans.includes(name)) continue;
            data.humans = data.humans.filter(h => h !== name);
            this.sql.exec("UPDATE brawl_log SET data=? WHERE id=?", JSON.stringify(data), row.id);
          }
        }
      });
      for (const x of this.q.filter(x => x.aid === aid)) { try { x.ws.close(1000); } catch {} }
      this.q = this.q.filter(x => x.aid !== aid);
      return Response.json({ok:true});
    }
    if (p === "/api/brawl/lobby") return this.lobbyWs(req);
    if (p === "/internal/brawl/init") return this.roomInit(await req.json());
    if (p === "/internal/brawl/reward" || p === "/internal/brawl/rank") {
      const body = await req.json();
      // 계정 삭제 전에 시작한 경기의 결과로 랭킹이나 일일 제한이 되살아나지 않도록 한다.
      const aids = body.aids || (body.list || []).map(e => e.aid);
      const ns = this.env.ACCOUNTS;
      const r = await ns.get(ns.idFromName("main")).fetch(new Request("https://internal/internal/active", {
        method:"POST", body: JSON.stringify({aids})
      }));
      const live = new Set((await r.json()).aids);
      if (this.env.BRAWL_DEV === "1") for (const id of aids) if (id?.startsWith("dev:")) live.add(id);
      if (p === "/internal/brawl/rank") return this.rankApply({...body,list:body.list.filter(e => live.has(e.aid))});
      return this.rewardCheck({...body,aids:aids.filter(aid => live.has(aid))});
    }
    if (p.startsWith("/api/brawl/room/")) return this.roomWs(req, url);
    if (p === "/api/brawl/rank" && req.method === "POST") return this.rankList(await req.json().catch(() => ({})));
    if (p === "/api/brawl/status") return Response.json({ waiting: this.q.length, left: this.left() });
    return new Response("not found", { status: 404 });
  }

  // ───────────── 로비 ─────────────
  left() { return this.q.length && this.deadline ? Math.max(0, Math.ceil((this.deadline - Date.now()) / 1000)) : 0; }

  lobbyWs(req) {
    if (req.headers.get("Upgrade") !== "websocket") return new Response("websocket only", { status: 426 });
    const [client, ws] = Object.values(new WebSocketPair());
    ws.accept();
    let me = null;
    ws.addEventListener("message", async (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.t === "join" && !me) {
        const ac = await this.acct(m);
        if (!ac.ok || !ac.nick) { send(ws, { t: "error", msg: "계정 연동(온라인 닉네임)을 해야 참가할 수 있어요" }); ws.close(1000); return; }
        const units = (Array.isArray(m.team) ? m.team : []).slice(0, 5).map(cleanUnit).filter(Boolean);
        if (units.length < 1) { send(ws, { t: "error", msg: "출전할 공룡이 없어요" }); ws.close(1000); return; }
        const power = units.reduce((a, u) => a + u.rating, 0);
        let party = null, pn = 0;
        if (m.party && !m.test) {                                    // 12/18 파티: 파티장이 대난투극으로 시작한 파티여야 함 (파티 인원은 서버가 확인)
          const info = await this.partyInfo(m.party, m.pass);
          if (!info.ok || !info.busy || info.game !== "brawl") { send(ws, { t: "error", msg: "파티 정보가 맞지 않아요. 파티장이 다시 시작해 주세요." }); ws.close(1000); return; }
          party = info.code; pn = info.n;
        }
        for (const o of this.q.filter(x => x.aid === ac.aid)) { send(o.ws, { t: "error", msg: "다른 창에서 들어왔어요" }); try { o.ws.close(1000); } catch (e) { /* */ } }
        this.q = this.q.filter(x => x.aid !== ac.aid);
        me = { ws, aid: ac.aid, nick: ac.nick, units, power, joined: Date.now(), party, pn };
        if (m.test) { this.startMatch([me], true); return; }          // 테스트 버전: 혼자 바로 (보상 없음)
        this.q.push(me);
        if (this.q.length === 1) this.deadline = Date.now() + (+this.env.BRAWL_WAIT_MS || WAIT_MS);
        this.lobbyTick();
      } else if (m.t === "start_now" && me && this.q.includes(me)) {
        const pick = this.pickGroup();
        if (pick.length >= 2) this.startMatch(this.take(pick), false);
      }
    });
    const bye = () => {
      if (!me) return;
      this.q = this.q.filter(x => x !== me);
      if (me.party && !me.matched) this.partyDrop(me.party, "파티원이 대기실에서 나갔어요");      // 파티는 쪼개지지 않음 — 나머지도 함께 나가게
      if (!this.q.length) this.deadline = 0;
      this.lobbyCast();
    };
    ws.addEventListener("close", bye);
    ws.addEventListener("error", bye);
    if (!this.timer) this.timer = setInterval(() => this.lobbyTick(), 1000);
    return new Response(null, { status: 101, webSocket: client });
  }

  // 12/18 파티 — 파티원이 모두 로비에 들어온 파티만 한 덩어리로 짝지음 (한 팀 5명 · 전체 10명 안에서 두 팀으로 나눌 수 있게)
  units() {
    const seen = new Set(), out = [];
    for (const x of this.q) {
      if (!x.party) { out.push([x]); continue; }
      if (seen.has(x.party)) continue;
      seen.add(x.party);
      const mem = this.q.filter(y => y.party === x.party);
      if (mem.length >= x.pn) out.push(mem.slice(0, x.pn));
    }
    return out;
  }

  pickGroup() { return packUnits(this.units(), 5, 10).flat(); }

  take(pick) {
    const gone = new Set(pick);
    this.q = this.q.filter(x => !gone.has(x));
    if (!this.q.length) this.deadline = 0;
    return pick;
  }

  async partyInfo(code, pass) {
    try {
      const body = JSON.stringify({ code, pass: typeof pass === "string" ? pass.slice(0, 64) : "" });
      const relay = String(this.env.CLASH_RELAY || "").replace(/\/$/, "");                    // 한국 서버를 쓰는 중이면 파티 확인도 거기로
      if (/^https:\/\/[a-z0-9.-]+$/i.test(relay)) {
        const res = await fetch(relay + "/internal/party/check", { method: "POST", body, headers: this.env.RELAY_KEY ? { "x-relay-key": this.env.RELAY_KEY } : {}, signal: AbortSignal.timeout(4000) });
        return await res.json();
      }
      const res = await this.env.CLASH_HALL.get(this.env.CLASH_HALL.idFromName("kr"), { locationHint: "apac" }).fetch(new Request("https://internal/internal/party/check", { method: "POST", body }));
      return await res.json();
    } catch (e) { return { ok: false }; }
  }

  partyDrop(code, msg) {
    const gone = this.q.filter(x => x.party === code);
    if (!gone.length) return;
    this.q = this.q.filter(x => x.party !== code);
    for (const x of gone) { send(x.ws, { t: "error", msg }); try { x.ws.close(1000); } catch (e) { /* */ } }
  }

  lobbyTick() {
    const now = Date.now();
    const pend = new Map();                                       // 파티원이 다 안 모인 파티가 오래 기다리면 접음
    for (const x of this.q) if (x.party) { const e = pend.get(x.party) || { n: 0, first: x.joined, pn: x.pn }; e.n++; e.first = Math.min(e.first, x.joined); pend.set(x.party, e); }
    for (const [code, e] of pend) if (e.n < e.pn && now - e.first > PARTY_PENDING_MS) this.partyDrop(code, "파티원이 모두 대기실에 들어오지 못했어요");
    const pick = this.pickGroup();
    if (pick.length >= 10) { this.startMatch(this.take(pick), false); }
    else if (pick.length >= 2 && this.deadline && now >= this.deadline) { this.startMatch(this.take(pick), false); }
    if (!this.q.length) this.deadline = 0;
    this.lobbyCast();
    if (!this.q.length && this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  lobbyCast() {
    const left = this.left();
    const ready = this.pickGroup().length;
    const msg = { t: "lobby", n: this.q.length, names: this.q.map(x => x.nick), left, solo: this.q.length === 1 && left === 0, can_start: ready >= 2 };
    for (const x of this.q) send(x.ws, msg);
  }

  async startMatch(humans, test) {
    if (!this.q.length) this.deadline = 0;
    const id = rid(), seed = (Math.random() * 2 ** 32) >>> 0, R = rng(seed);
    const avg = humans.reduce((a, h) => a + h.power, 0) / humans.length;
    const names = BOT_NAMES.slice().sort(() => R() - 0.5);
    const players = humans.map(h => ({ name: h.nick, human: true, units: h.units, power: h.power, aid: h.aid, tok: rid() }));
    const byParty = new Map();                                    // 12/18 파티원 번호끼리 묶어 방에 알려 줌 (같은 팀으로)
    humans.forEach((h, i) => { if (h.party) byParty.set(h.party, [...(byParty.get(h.party) || []), i]); });
    const parties = [...byParty.values()].filter(g => g.length > 1);
    for (let i = 0; players.length < 10; i++) {
      const tmpl = humans[i % humans.length].units;
      const tp = avg * (0.93 + R() * 0.14), scale = tp / Math.max(1, humans[i % humans.length].power);   // 12/08 사람 평균 세기 ±7%
      const units = botUnits(R, tmpl, scale);
      players.push({ name: names[i % names.length], human: false, units, power: units.reduce((a, u) => a + u.rating, 0) });
    }
    // 12/24 한국 서버가 켜져 있고 비밀키(RELAY_KEY)가 맞춰져 있으면 전투방을 그쪽에서 연다 (실패하면 예전처럼 Cloudflare 방)
    let host = null;
    const relay = String(this.env.CLASH_RELAY || "").replace(/\/$/, "");
    if (relay && this.env.RELAY_KEY && /^https:\/\/[a-z0-9.-]+$/i.test(relay)) {
      try {
        const rr = await fetch(relay + "/internal/brawl/init", { method: "POST", headers: { "content-type": "application/json", "x-relay-key": this.env.RELAY_KEY },
          body: JSON.stringify({ id, seed, players, test, parties }), signal: AbortSignal.timeout(2500) });
        if (rr.ok) host = relay.replace("https://", "wss://") + "/api/brawl/";
      } catch (e) { host = null; }
    }
    if (!host) {
      const stub = this.env.BRAWL.get(this.env.BRAWL.idFromName("room:" + id));
      await stub.fetch(new Request("https://internal/internal/brawl/init", { method: "POST", body: JSON.stringify({ id, seed, players, test, parties }) }));
    }
    for (const h of humans) {
      h.matched = true;
      const pl = players.find(x => x.aid === h.aid);
      send(h.ws, { t: "match", room: id, tok: pl.tok, humans: humans.length, ...(host ? { host } : {}) });
      try { h.ws.close(1000); } catch (e) { /* */ }
    }
    this.lobbyCast();
  }

  async acct(m) {
    if (this.env.BRAWL_DEV === "1" && m.devnick) return { ok: true, aid: "dev:" + m.devnick, nick: String(m.devnick).slice(0, 12) };   // 로컬 시험(.dev.vars)만
    if (!m.aid || !m.token) return { ok: false };
    try {
      const res = await this.env.ACCOUNTS.get(this.env.ACCOUNTS.idFromName("main")).fetch(new Request("https://internal/internal/nick", {
        method: "POST", body: JSON.stringify({ aid: m.aid, token: m.token }) }));
      return await res.json();
    } catch (e) { return { ok: false }; }
  }

  // 하루 보상 판 수 — 로비 DO 하나에 기록 (방이 끝날 때 물어봄)
  dailyTables() {
    this.sql.exec("CREATE TABLE IF NOT EXISTS brawl_daily(day TEXT, aid TEXT, n INTEGER, PRIMARY KEY(day, aid))");
    this.sql.exec("CREATE TABLE IF NOT EXISTS brawl_log(id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT, created INTEGER, data TEXT)");
  }

  rewardCheck(body) {
    this.dailyTables();
    const day = kstDay(), ok = {};
    for (const aid of body.aids || []) {
      const r = this.sql.exec("SELECT n FROM brawl_daily WHERE day=? AND aid=?", day, aid).toArray()[0];
      const n = r ? r.n : 0;
      ok[aid] = n < DAILY;
      if (ok[aid]) this.sql.exec("INSERT OR REPLACE INTO brawl_daily(day, aid, n) VALUES(?,?,?)", day, aid, n + 1);
    }
    const {humans, ...summary} = body.summary || {};
    this.sql.exec("INSERT INTO brawl_log(room, created, data) VALUES(?,?,?)", body.room || "", Date.now(), JSON.stringify(summary));
    return Response.json({ ok, daily: DAILY });
  }

  // 랭킹 점수 — 로비 DO 하나에 기록 (방이 끝날 때 보냄)
  rankTable() {
    this.sql.exec("CREATE TABLE IF NOT EXISTS brawl_rank(aid TEXT PRIMARY KEY, nick TEXT, score INTEGER, wins INTEGER, games INTEGER, updated INTEGER)");
  }

  rankApply(body) {
    this.rankTable();
    const out = {};
    for (const e of body.list || []) {
      if (!e.aid || out[e.aid]) continue;
      const r = this.sql.exec("SELECT score, wins, games FROM brawl_rank WHERE aid=?", e.aid).toArray()[0] || { score: 0, wins: 0, games: 0 };
      let d = RANK_PTS[e.res] || 0;
      if (e.res !== "left") { if (e.mvp) d += RANK_PTS.mvp; if (e.cap) d += RANK_PTS.capkill; }
      const score = Math.max(0, r.score + d);
      this.sql.exec("INSERT OR REPLACE INTO brawl_rank(aid, nick, score, wins, games, updated) VALUES(?,?,?,?,?,?)",
        e.aid, String(e.nick || "").slice(0, 12), score, r.wins + (e.res === "win" ? 1 : 0), r.games + 1, Date.now());
      out[e.aid] = { score, delta: score - r.score, tier: tierOf(score), old_tier: tierOf(r.score) };
    }
    return Response.json({ ok: true, rank: out });
  }

  async rankList(body) {
    this.rankTable();
    const top = this.sql.exec("SELECT aid, nick, score, wins, games FROM brawl_rank WHERE games>0 ORDER BY score DESC, wins DESC, updated ASC LIMIT 100").toArray()
      .map((r, i) => ({ n: i + 1, nick: r.nick, score: r.score, tier: tierOf(r.score), wins: r.wins, games: r.games, aid: r.aid }));
    let me = null;
    const a = (body.aid && body.token) || (this.env.BRAWL_DEV === "1" && body.devnick) ? await this.acct(body) : { ok: false };
    if (a.ok) {
      const r = this.sql.exec("SELECT score, wins, games, updated FROM brawl_rank WHERE aid=?", a.aid).toArray()[0];
      if (r) {
        const above = this.sql.exec("SELECT COUNT(*) AS c FROM brawl_rank WHERE games>0 AND (score>? OR (score=? AND (wins>? OR (wins=? AND updated<?))))",
          r.score, r.score, r.wins, r.wins, r.updated).one().c;
        me = { n: above + 1, nick: a.nick, score: r.score, tier: tierOf(r.score), wins: r.wins, games: r.games };
      } else me = { n: 0, nick: a.nick, score: 0, tier: tierOf(0), wins: 0, games: 0 };
    }
    const total = this.sql.exec("SELECT COUNT(*) AS c FROM brawl_rank WHERE games>0").one().c;
    return Response.json({ top: top.map(({ aid, ...x }) => ({ ...x, me: a.ok && aid === a.aid })), me, total,
      tiers: TIERS.map(([nm, lo]) => [nm, lo]) });
  }

  // ───────────── 방 ─────────────
  roomInit(body) {
    PARTY_NOW = Array.isArray(body.parties) ? body.parties : null;
    let b;
    try { b = new PartyBrawl(body.players.map(p => ({ name: p.name, human: p.human, units: p.units, power: p.power })), body.seed); }
    finally { PARTY_NOW = null; }
    for (const p of b.players) p.ai = true;          // 들어오기 전까지는 AI 가 대신
    this.room = { id: body.id, b, test: !!body.test, started: false, created: Date.now(), done: false,
      seats: body.players.map((p, i) => ({ idx: i, tok: p.tok || null, aid: p.aid || null, nick: p.name, human: p.human, ws: null, left: false })) };
    this.room.loop = setInterval(() => this.roomTick(), TICK * 1000);
    return Response.json({ ok: true });
  }

  roomWs(req, url) {
    const r = this.room;
    if (req.headers.get("Upgrade") !== "websocket") return new Response("websocket only", { status: 426 });
    const seat = r && r.seats.find(s => s.tok && s.tok === url.searchParams.get("tok"));
    if (!seat || r.done) return new Response("no room", { status: 404 });
    const [client, ws] = Object.values(new WebSocketPair());
    ws.accept();
    if (seat.ws) { try { seat.ws.close(1000); } catch (e) { /* */ } }
    seat.ws = ws; seat.left = false;
    const pl = r.b.players[seat.idx];
    pl.ai = false;
    send(ws, { t: "intro", me: seat.idx, test: r.test, started: r.started, ...r.b.intro() });
    ws.addEventListener("message", (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      const now = Date.now();
      if (seat.last && now - seat.last < 150) return;          // 명령 도배 막기
      seat.last = now;
      const b = r.b;
      if (!r.started || b.over) return;
      let msg = null;
      if (m.t === "cmd") { if (!b.command(pl, m.c)) msg = "상대 대장은 이미 쓰러졌어요"; }
      else if (m.t === "focus") { if (!b.setFocus(pl, m.uid | 0, !!m.fossil)) msg = "집중할 수 없는 대상이에요"; }
      else if (m.t === "potion") msg = b.potion(pl);
      else if (m.t === "revive") msg = b.revive(pl, Number.isInteger(m.uid) ? m.uid : null) || "되살리는 중… (2초)";
      if (msg) send(ws, { t: "say", msg });
    });
    const bye = () => { if (seat.ws === ws) { seat.ws = null; seat.left = !r.done; if (!r.b.over) pl.ai = true; } };   // 끊기면 AI 가 대신 (다시 들어오면 돌려받음)
    ws.addEventListener("close", bye);
    ws.addEventListener("error", bye);
    return new Response(null, { status: 101, webSocket: client });
  }

  roomTick() {
    const r = this.room;
    if (!r) return;
    const now = Date.now();
    const humans = r.seats.filter(s => s.human);
    if (!r.started) {
      const all = humans.every(s => s.ws);
      if (all || now - r.created > START_MS) {
        r.started = true;
        for (const s of humans) if (!s.ws) s.left = true;
        this.cast({ t: "go" });
      } else return;
    }
    const b = r.b;
    if (!b.over) {
      for (let k = 0, n = Math.max(1, +this.env.BRAWL_FAST || 1); k < n && !b.over; k++) b.step(TICK);   // BRAWL_FAST: 로컬 시험 빨리 감기
      const ev = b.events.splice(0);
      for (const s of r.seats) if (s.ws) send(s.ws, { t: "s", ...b.snapshot(s.idx), ev });
      if (b.over) this.roomEnd();
    } else if (now - r.ended > KEEP_MS || humans.every(s => !s.ws)) {
      clearInterval(r.loop);
      for (const s of r.seats) if (s.ws) { try { s.ws.close(1000); } catch (e) { /* */ } }
      this.room = null;
    }
  }

  cast(o) { for (const s of this.room.seats) if (s.ws) send(s.ws, o); }

  async roomEnd() {
    const r = this.room, b = r.b, res = b.result;
    r.done = true; r.ended = Date.now();
    const mvpU = b.units.find(u => u.uid === res.mvp);
    const capKiller = [0, 1].map(t => b.units.find(u => u.capt && u.team === t && !u.alive));
    const humans = r.seats.filter(s => s.human && !s.left && s.aid);
    let ok = {}, rank = {};
    const ranked = r.seats.filter(s => s.human && s.aid);
    if (!r.test && ranked.length >= 2) {           // 사람 2명 이상 판만 랭킹 (중간에 나가면 패배 점수)
      try {
        const st = this.env.BRAWL.get(this.env.BRAWL.idFromName("lobby"));
        const rr = await st.fetch(new Request("https://internal/internal/brawl/rank", { method: "POST",
          body: JSON.stringify({ list: ranked.map(s => {
            const pl = b.players[s.idx];
            const resv = s.left ? "left" : res.winner === null ? "draw" : res.winner === pl.team ? "win" : "lose";
            return { aid: s.aid, nick: s.nick, res: resv, mvp: !!(mvpU && mvpU.pl === pl), cap: !!capKiller[1 - pl.team] };
          }) }) }));
        rank = (await rr.json()).rank || {};
      } catch (e) { rank = {}; }
    }
    if (!r.test && humans.length) {
      try {
        const st = this.env.BRAWL.get(this.env.BRAWL.idFromName("lobby"));
        const rr = await st.fetch(new Request("https://internal/internal/brawl/reward", { method: "POST",
          body: JSON.stringify({ room: r.id, aids: humans.map(s => s.aid), summary: { winner: res.winner, why: res.why, score: res.score, t: Math.round(res.time),
            humans: r.seats.filter(s => s.human).map(s => s.nick) } }) }));
        ok = (await rr.json()).ok || {};
      } catch (e) { ok = {}; }
    }
    for (const s of r.seats) {
      if (!s.ws) continue;
      const pl = b.players[s.idx];
      const draw = res.winner === null, win = !draw && res.winner === pl.team;
      let reward = null, rwhy = r.test ? "테스트 버전이라 보상은 없어요" : "";
      if (!r.test && s.aid && !s.left) {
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
}
