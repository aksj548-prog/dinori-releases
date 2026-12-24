// 다이노리 커뮤니티 — 실시간 채팅 · 공략글 · 스크린샷
// Cloudflare Worker + Durable Object(SQLite) 하나에 모두 저장. 추가 설정(D1·R2) 없이 동작.
import { DurableObject } from "cloudflare:workers";
export { BrawlHall } from "./brawl_hall.js";
export { ClashHallDO } from "./clash_do.js";
export { Accounts } from "./accounts.js";

const LIMITS = {
  nick: 12, title: 60, body: 6000, comment: 500, chat: 300,
  image: 1_800_000,                 // 스크린샷 최대 1.8MB (브라우저에서 줄여서 올림)
  chatGap: 1.2, postGap: 45, commentGap: 8, likeGap: 1, reportGap: 10,   // 초 단위 도배 방지
  chatKeep: 500,
};
const TYPES = ["guide", "shot", "free"];
// Display power matches stats.power. It never affects battle stats, score or rewards.
// Nonzero species bonuses from stats.SP_VALUE (1.0.67).
const pvpSpecial = {
  sp_acrocanthosaurus: 0.31,
  sp_allo: 0.57,
  sp_amphicoelias: 0.01,
  sp_anchiceratops: 0.06,
  sp_argentinosaurus: 0.2,
  sp_arrhinoceratops: 0.16,
  sp_australodocus: 0.09,
  sp_brachio: 0.13,
  sp_carcharodontosaurus: 0.49,
  sp_carnotaurus: 0.17,
  sp_centrosaurus: 0.07,
  sp_concavenator: 0.1,
  sp_cryolophosaurus: 0.17,
  sp_diplo: 0.2,
  sp_ferganocephale: 0.21,
  sp_galvesaurus: 0.2,
  sp_giganotosaurus: 0.34,
  sp_gorgosaurus: 0.05,
  sp_kentrosaurus: 0.3,
  sp_limaysaurus: 0.01,
  sp_mapusaurus: 0.55,
  sp_pachy: 0.01,
  sp_para: 0.52,
  sp_pentaceratops: 0.05,
  sp_rebbachisaurus: 0.09,
  sp_saichania: 0.07,
  sp_spino: 0.48,
  sp_styracosaurus: 0.26,
  sp_supersaurus: 0.36,
  sp_tendaguria: 0.26,
  sp_tetrapodium: 0.01,
  sp_torosaurus: 0.12,
  sp_torvosaurus: 0.02,
  sp_trex: 0.55,
  sp_trike: 0.43,
};
function pvpSpeed(d) {
  if (!d.ai || !d.hk) return 1;
  const reference = 1.3 * Math.pow(d.hk, 1 / .96);
  const estimated = Math.max(.8, Math.min(1.45, reference / d.ai));
  // Retain exact speed when consistent with the rounded combat snapshot.
  return Number.isFinite(d.speed) && Math.abs(estimated - d.speed) < .003 ? d.speed : estimated;
}
function pvpPower(team) {
  return team.reduce((sum, d) => {
    let n = d.hp * .5 + d.atk * 3 * pvpSpeed(d) + d.df * 2;
    n *= 1 + .05 * (d.passives || []).reduce((acc, p) => acc + (p.q / 100 * .6 + .7), 0);
    if (d.kind.startsWith("sp_")) {
      n *= 1 + .03 * ((d.slv || 1) - 1);
      n *= 1 + (pvpSpecial[d.kind] || 0);
    }
    return sum + Math.floor(n + 1e-8);
  }, 0);
}

// 온라인 대결 — 하루 도전 20번 · 팀 5마리 · 30일 넘게 안 올린 팀은 상대 목록에서 빠짐
const PVP = { daily: 20, teamMax: 5, statMax: 50_000_000, staleDays: 30, sameOpp: 3, joinGap: 20, teamGap: 5, resultGap: 3 };

// ── 발굴 기지(시·도) · 판게아 컵 (예전 이름: 천하통일 리그) ──
const REGIONS = ["서울", "부산", "대구", "인천", "광주", "대전", "울산", "세종", "경기", "강원", "충북", "충남", "전북", "전남", "경북", "경남", "제주"];
const SEL_DAYS = 3;                  // 매월 말일 포함 마지막 3일 = 지역 대표 선발전
function kst(now = Date.now()) {
  const d = new Date(now + 9 * 3600e3);
  const y = d.getUTCFullYear(), mo = d.getUTCMonth(), day = d.getUTCDate();
  const days = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
  const pad = (n) => String(n).padStart(2, "0");
  const pm = mo === 0 ? `${y - 1}-12` : `${y}-${pad(mo)}`;
  return { month: `${y}-${pad(mo + 1)}`, prev: pm, day, days, selFrom: days - SEL_DAYS + 1, sel: day >= days - SEL_DAYS + 1 };
}
// 보상: 대표 · 천하통일 지역 소속
const LEAGUE_REWARD = {
  champ_rep: { ammo: 8000, amber: 100, token: 4, title: "판게아 컵 우승 대표" },
  rep: { ammo: 3000, amber: 50, token: 1, title: "기지 대표 연구팀" },
  member: { ammo: 2500, amber: 30, token: 1 },
};
const anonNick = (uid) => `익명연구원${String(uid).slice(0, 4).toUpperCase()}`;   // 계정 연동 · 닉네임이 없을 때
function leagueReward(d, uid, region) {
  const champRep = d.reps.find(x => x.region === d.champion);
  if (champRep && champRep.uid === uid) return { kind: "champ_rep", ...LEAGUE_REWARD.champ_rep };
  if (d.reps.some(x => x.uid === uid)) {
    const out = { kind: "rep", ...LEAGUE_REWARD.rep };
    if (region && region === d.champion) { out.ammo += LEAGUE_REWARD.member.ammo; out.amber += LEAGUE_REWARD.member.amber; out.token += LEAGUE_REWARD.member.token; }
    return out;
  }
  if (region && region === d.champion) return { kind: "member", ...LEAGUE_REWARD.member };
  return null;
}
// 결정적(같은 씨앗 → 같은 결과) 자동 전투 — 게임의 전투 규칙을 줄인 것 (평타 · 치명타 · 탱커 어그로 · 90초 판정)
function rng(seed) {
  let a = seed >>> 0;
  return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
const AGG = { tank: 6, bal: 2.5, dps: 1 };
// v1.0.54 상성 (대난투 · 온라인 대결은 약하게 ×1.15 / ×0.87) — 앞이 뒤에 강함, 각룡류 → 수각류
const CLADES = ["수각류", "조각류", "용각류", "장순류", "후두류", "각룡류"];
function matchup(a, b) {
  const i = CLADES.indexOf(a), j = CLADES.indexOf(b);
  if (i < 0 || j < 0) return 1;
  return (i + 1) % 6 === j ? 1.15 : (j + 1) % 6 === i ? 0.87 : 1;
}
function simBattle(A, B, seed) {
  const R = rng(seed);
  // ai: 공격 간격(초, 예전 팀은 1.3) · hk: 종 기준 한 방 보정 = (종 기준 간격 ÷ 1.3)^0.96 (게임이 계산해 올림) · clade: 분류군
  const mk = (t, side) => t.map((d, i) => ({ side, i, mx: d.hp, hp: d.hp, atk: d.atk, df: d.df, role: d.role || "bal", cd: 0.4 + R() * 0.6,
    ai: d.ai || 1.3, hk: d.hk || 1, clade: d.clade || "" }));
  const S = [mk(A, 0), mk(B, 1)];
  let t = 0;
  const live = (s) => S[s].filter(u => u.hp > 0);
  while (t < 90 && live(0).length && live(1).length) {
    t += 0.1;
    for (const u of [...S[0], ...S[1]]) {
      if (u.hp <= 0) continue;
      u.cd -= 0.1;
      if (u.cd > 0) continue;
      const foes = live(1 - u.side);
      if (!foes.length) break;
      let tg;
      const soft = foes.filter(f => f.role !== "tank"), weak = soft.filter(f => f.hp < f.mx * 0.7);
      if (R() >= 0.75 && (weak.length || (soft.length && R() < 0.4))) tg = (weak.length ? weak : soft).reduce((a, b) => (a.hp / a.mx <= b.hp / b.mx ? a : b));
      else { const w = foes.map(f => AGG[f.role] || 1), sum = w.reduce((a, b) => a + b, 0); let x = R() * sum; tg = foes[foes.length - 1]; for (let k = 0; k < foes.length; k++) { x -= w[k]; if (x <= 0) { tg = foes[k]; break; } } }
      let dmg = u.atk * u.atk / (u.atk + tg.df) * (0.98 + R() * 0.04) * u.hk * matchup(u.clade, tg.clade);
      if (R() < 0.08) dmg *= 1.6;
      tg.hp -= Math.max(1, Math.floor(dmg));
      u.cd += u.ai * (0.85 + R() * 0.3);     // 남은 시간 이어서 (0.1초 칸 반올림으로 빠른 공룡이 손해 보지 않게)
    }
  }
  const rate = (s) => S[s].reduce((a, u) => a + Math.max(0, u.hp), 0) / Math.max(1, S[s].reduce((a, u) => a + u.mx, 0));
  const ra = rate(0), rb = rate(1);
  return { win: ra > rb || (ra === rb && R() < 0.5) ? 0 : 1, hpA: Math.round(ra * 100), hpB: Math.round(rb * 100), time: Math.round(t) };
}
// 점수 변화 (Elo, K=32) — win: 이겼을 때 얻는 점수 / 졌을 때 잃는 점수
function elo(me, opp, win) {
  const ex = 1 / (1 + Math.pow(10, (opp - me) / 400));
  return Math.max(1, Math.round(32 * (win ? 1 - ex : ex)));
}

const json = (d, s = 200) => new Response(JSON.stringify(d), {
  status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
});
const clean = (s, n) => String(s ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f​-‏‪-‮]/g, "").trim().slice(0, n);
async function sha256(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
    if (url.pathname.startsWith("/api/ops/")) {                          // 운영자 도구 — 로그인 · 권한은 계정 서버 안에서 매번 검사
      const h = new Headers(req.headers);
      h.set("x-ip", req.headers.get("CF-Connecting-IP") || "0.0.0.0");
      h.delete("x-ops-internal");
      return env.ACCOUNTS.get(env.ACCOUNTS.idFromName("main")).fetch(new Request(req, { headers: h }));
    }
    if (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/api/acct/"))     // 계정 연동 · 클라우드 저장
      return env.ACCOUNTS.get(env.ACCOUNTS.idFromName("main")).fetch(req);
    if (url.pathname === "/api/clash/endpoint" && req.method === "GET") {   // 한국 서버 주소 안내 — 비어 있으면 클라이언트가 이 서버(Cloudflare)를 그대로 써요
      const r = String(env.CLASH_RELAY || "").replace(/\/$/, "");
      return Response.json({ url: /^https:\/\/[a-z0-9.-]+$/i.test(r) ? r.replace("https://", "wss://") + "/api/clash/" : null }, { headers: { "cache-control": "no-store" } });
    }
    if (url.pathname.startsWith("/api/clash/"))                          // 대격돌 실유저 매칭 (로비·방 하나로 — 락스텝 중계)
      return env.CLASH_HALL.get(env.CLASH_HALL.idFromName("kr"), { locationHint: "apac" }).fetch(req);   // 한국 가까이 — 옛 "main" 방은 미국 쪽이라 입력이 0.2초씩 늦었음
    const rb = url.pathname.match(/^\/api\/brawl\/relay\/(rank|reward)$/);        // 12/24 한국 서버의 전투방이 판 결과를 알려 옴 (비밀키 필요)
    if (rb && req.method === "POST") {
      if (!env.RELAY_KEY || req.headers.get("x-relay-key") !== env.RELAY_KEY) return new Response("forbidden", { status: 403 });
      return env.BRAWL.get(env.BRAWL.idFromName("lobby")).fetch(new Request("https://internal/internal/brawl/" + rb[1], { method: "POST", body: await req.text() }));
    }
    if (url.pathname.startsWith("/api/brawl/")) {                        // 대난투극 온라인 (로비 하나 · 판마다 방 하나)
      const m = url.pathname.match(/^\/api\/brawl\/room\/([0-9a-f]{24})$/);
      const name = m ? "room:" + m[1] : "lobby";
      return env.BRAWL.get(env.BRAWL.idFromName(name)).fetch(req);
    }
    const stub = env.COMMUNITY.get(env.COMMUNITY.idFromName("main"));
    const h = new Headers(req.headers);
    h.set("x-ip", req.headers.get("CF-Connecting-IP") || "0.0.0.0");
    h.delete("x-ops-internal");                                          // 운영자 도구만 달 수 있는 머리글 — 밖에서 온 건 지움
    return stub.fetch(new Request(req, { headers: h }));
  },
};

export class Community extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.storage = ctx.storage;
    this.sql = ctx.storage.sql;
    this.hits = new Map();
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS posts(id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, title TEXT, body TEXT,
        nick TEXT, ip TEXT, created INTEGER, likes INTEGER DEFAULT 0, comments INTEGER DEFAULT 0,
        has_img INTEGER DEFAULT 0, hidden INTEGER DEFAULT 0, reports INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS images(post_id INTEGER PRIMARY KEY, mime TEXT, data BLOB);
      CREATE TABLE IF NOT EXISTS comments(id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER, nick TEXT,
        body TEXT, ip TEXT, created INTEGER, hidden INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS chat(id INTEGER PRIMARY KEY AUTOINCREMENT, nick TEXT, body TEXT, ip TEXT,
        created INTEGER, hidden INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS likes(post_id INTEGER, ip TEXT, PRIMARY KEY(post_id, ip));
      CREATE TABLE IF NOT EXISTS bans(ip TEXT PRIMARY KEY, created INTEGER);
      CREATE INDEX IF NOT EXISTS posts_type ON posts(type, id);
      CREATE INDEX IF NOT EXISTS comments_post ON comments(post_id, id);
      CREATE TABLE IF NOT EXISTS pvp_players(uid TEXT PRIMARY KEY, keyhash TEXT, nick TEXT, ip TEXT,
        rating INTEGER DEFAULT 1000, wins INTEGER DEFAULT 0, losses INTEGER DEFAULT 0,
        dwins INTEGER DEFAULT 0, dlosses INTEGER DEFAULT 0, team TEXT, power INTEGER DEFAULT 0,
        created INTEGER, updated INTEGER, day TEXT, attacks INTEGER DEFAULT 0, hidden INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS pvp_log(id INTEGER PRIMARY KEY AUTOINCREMENT, atk TEXT, def TEXT, win INTEGER,
        datk INTEGER, ddef INTEGER, created INTEGER);
      CREATE INDEX IF NOT EXISTS pvp_rating ON pvp_players(rating);
      CREATE TABLE IF NOT EXISTS pvp_sel(month TEXT, uid TEXT, region TEXT, pts INTEGER DEFAULT 0, wins INTEGER DEFAULT 0,
        losses INTEGER DEFAULT 0, team TEXT, nick TEXT, PRIMARY KEY(month, uid));
      CREATE TABLE IF NOT EXISTS pvp_region(month TEXT, region TEXT, wins INTEGER DEFAULT 0, PRIMARY KEY(month, region));
      CREATE TABLE IF NOT EXISTS pvp_league(month TEXT PRIMARY KEY, data TEXT, champion TEXT, created INTEGER);
      CREATE TABLE IF NOT EXISTS pvp_claim(month TEXT, uid TEXT, PRIMARY KEY(month, uid));
      CREATE TABLE IF NOT EXISTS pvp_member(month TEXT, uid TEXT, region TEXT, PRIMARY KEY(month, uid));
      CREATE INDEX IF NOT EXISTS pvp_log_def ON pvp_log(def, id);
      CREATE INDEX IF NOT EXISTS pvp_log_atk ON pvp_log(atk, id);
    `);
  }

  plazaMigrate() {               // v1.0.53 게임 속 광장: 글·댓글·채팅에 계정(aid) 기록
    if (this._plm) return;
    this._plm = true;
    for (const t of ["posts", "comments", "chat"]) {
      try { this.sql.exec(`ALTER TABLE ${t} ADD COLUMN aid TEXT`); } catch (e) { /* 이미 있음 */ }
    }
    try { this.sql.exec("CREATE INDEX IF NOT EXISTS posts_aid ON posts(aid, id)"); } catch (e) { /* */ }
  }

  // ── 게임 속 다이노리 광장 (/api/g/…) — 읽기는 누구나, 쓰기는 계정 연동 + 계정 닉네임 (익명 없음) ──
  async game(req, ip, p, m, url) {
    this.plazaMigrate();
    if (p === "chat" && m === "GET") {
      const after = parseInt(url.searchParams.get("after") || "0") || 0;
      const rows = after > 0
        ? this.sql.exec("SELECT id,nick,body,created FROM chat WHERE hidden=0 AND id>? ORDER BY id LIMIT 80", after).toArray()
        : this.sql.exec("SELECT id,nick,body,created FROM chat WHERE hidden=0 ORDER BY id DESC LIMIT 60").toArray().reverse();
      const hid = after > 0 ? this.sql.exec("SELECT id FROM chat WHERE hidden=1 AND id>? ORDER BY id DESC LIMIT 50", Math.max(0, after - 300)).toArray().map(r => r.id) : [];
      return json({ msgs: rows, hidden: hid, online: this.ctx.getWebSockets().length });
    }
    if (m !== "POST") return json({ error: "없는 주소예요" }, 404);
    const d = await req.json().catch(() => ({}));
    if (p === "badge") {                     // 알림 점: 최신 글 · 채팅 번호 + 내 글 댓글 수
      const one = (q) => (this.sql.exec(q).toArray()[0] || {}).n || 0;
      const out = { post_last: one("SELECT MAX(id) n FROM posts WHERE hidden=0"), chat_last: one("SELECT MAX(id) n FROM chat WHERE hidden=0"), my: [] };
      const a = await this.acctInfo(d);
      if (a.ok) out.my = this.sql.exec("SELECT id,title,comments FROM posts WHERE aid=? AND hidden=0 ORDER BY id DESC LIMIT 30", a.aid).toArray();
      return json(out);
    }
    if (this.banned(ip)) return json({ error: "이용이 제한됐어요" }, 403);
    const a = await this.acctInfo(d);
    if (!a.ok) return json({ error: "계정을 연동해야 글을 쓸 수 있어요", need: "link" }, 401);
    if (!a.nick) return json({ error: "연구원 수첩에서 온라인 닉네임을 먼저 정해 주세요", need: "nick" }, 400);
    const nick = a.nick, aid = a.aid, key = "a:" + aid;
    if (p === "chat") {
      const body = clean(d.body, LIMITS.chat);
      if (!body) return json({ error: "할 말을 써 주세요" }, 400);
      if (this.tooFast(key, "chat", LIMITS.chatGap)) return json({ error: "조금 천천히 말해 주세요" }, 429);
      const created = Date.now();
      const id = this.sql.exec("INSERT INTO chat(nick,body,ip,created,aid) VALUES(?,?,?,?,?) RETURNING id", nick, body, ip, created, aid).one().id;
      if (id % 50 === 0) this.sql.exec("DELETE FROM chat WHERE id <= ?", id - LIMITS.chatKeep);
      const msg = { id, nick, body, created };
      this.broadcast({ t: "msg", msg });
      return json({ msg });
    }
    if (p === "posts") {
      const type = TYPES.includes(d.type) ? d.type : "free";
      const title = clean(d.title, LIMITS.title), body = clean(d.body, LIMITS.body);
      let img = null, mime = null;
      if (d.image) {
        const mm = String(d.image).match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
        if (!mm) return json({ error: "그림 형식이 올바르지 않아요" }, 400);
        mime = mm[1];
        img = Uint8Array.from(atob(mm[2]), c => c.charCodeAt(0));
        if (img.byteLength > LIMITS.image) return json({ error: "그림이 너무 커요 (1.8MB 이하)" }, 400);
      }
      if (!title) return json({ error: "제목을 써 주세요" }, 400);
      if (type === "shot" && !img) return json({ error: "올릴 화면이 없어요" }, 400);
      if (type !== "shot" && body.length < 5) return json({ error: "내용을 조금 더 써 주세요 (5글자 이상)" }, 400);
      const wait = this.tooFast(key, "post", LIMITS.postGap);
      if (wait) return json({ error: `${wait}초 뒤에 다시 올릴 수 있어요` }, 429);
      const id = this.sql.exec("INSERT INTO posts(type,title,body,nick,ip,created,has_img,aid) VALUES(?,?,?,?,?,?,?,?) RETURNING id",
        type, title, body, nick, ip, Date.now(), img ? 1 : 0, aid).one().id;
      if (img) this.sql.exec("INSERT INTO images(post_id,mime,data) VALUES(?,?,?)", id, mime, img);
      this.broadcast({ t: "post", post: { id, type, title, nick } });
      return json({ id });
    }
    let r;
    if ((r = p.match(/^posts\/(\d+)\/comments$/))) {
      const id = +r[1], body = clean(d.body, LIMITS.comment);
      if (!body) return json({ error: "댓글을 써 주세요" }, 400);
      if (!this.sql.exec("SELECT 1 FROM posts WHERE id=? AND hidden=0", id).toArray().length) return json({ error: "없는 글이에요" }, 404);
      const wait = this.tooFast(key, "comment", LIMITS.commentGap);
      if (wait) return json({ error: `${wait}초 뒤에 다시 쓸 수 있어요` }, 429);
      const created = Date.now();
      const cid = this.sql.exec("INSERT INTO comments(post_id,nick,body,ip,created,aid) VALUES(?,?,?,?,?,?) RETURNING id", id, nick, body, ip, created, aid).one().id;
      this.sql.exec("UPDATE posts SET comments=comments+1 WHERE id=?", id);
      return json({ comment: { id: cid, nick, body, created } });
    }
    if ((r = p.match(/^posts\/(\d+)\/like$/))) return this.like(key, +r[1]);
    return json({ error: "없는 주소예요" }, 404);
  }

  pvpMigrate() {
    if (this._pvpm) return;
    this._pvpm = true;
    for (const c of ["region TEXT", "region_month TEXT", "aid TEXT"]) {
      try { this.sql.exec(`ALTER TABLE pvp_players ADD COLUMN ${c}`); } catch (e) { /* 이미 있음 */ }
    }
    try { this.sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS pvp_aid ON pvp_players(aid) WHERE aid IS NOT NULL"); } catch (e) { /* */ }
    // 한 번만: 예전엔 처음 고른 지역도 «이번 달 바꾸기»로 셌음 → 그때 고른 사람들도 이번 달에 한 번 옮길 수 있게
    this.sql.exec("CREATE TABLE IF NOT EXISTS pvp_mig(k TEXT PRIMARY KEY)");
    if (!this.sql.exec("SELECT 1 FROM pvp_mig WHERE k='free_first_pick'").toArray().length) {
      this.sql.exec("UPDATE pvp_players SET region_month=NULL");
      this.sql.exec("INSERT INTO pvp_mig(k) VALUES('free_first_pick')");
    }
  }

  // ── 도배 방지 ──
  tooFast(ip, kind, gap) {
    const k = ip + ":" + kind, now = Date.now() / 1000, last = this.hits.get(k) || 0;
    if (now - last < gap) return Math.ceil(gap - (now - last));
    this.hits.set(k, now);
    if (this.hits.size > 5000) this.hits.clear();
    return 0;
  }
  banned(ip) { return this.sql.exec("SELECT 1 FROM bans WHERE ip=?", ip).toArray().length > 0; }
  async isAdmin(req) {
    const key = req.headers.get("x-admin") || "";
    return !!key && !!this.env.ADMIN_HASH && (await sha256(key)) === this.env.ADMIN_HASH;
  }

  eraseAccount(aid) {
    this.plazaMigrate();
    this.pvpMigrate();
    const sql = this.sql;
    this.storage.transactionSync(() => {
      sql.exec("DELETE FROM images WHERE post_id IN (SELECT id FROM posts WHERE aid=?)", aid);
      sql.exec("DELETE FROM likes WHERE post_id IN (SELECT id FROM posts WHERE aid=?)", aid);
      sql.exec("UPDATE posts SET likes=MAX(0,likes-1) WHERE id IN (SELECT post_id FROM likes WHERE ip=?)", "a:"+aid);
      sql.exec("DELETE FROM likes WHERE ip=?", "a:"+aid);
      sql.exec("UPDATE posts SET comments=MAX(0,comments-(SELECT count(*) FROM comments WHERE post_id=posts.id AND aid=? AND hidden=0)) WHERE id IN (SELECT post_id FROM comments WHERE aid=?)", aid, aid);
      sql.exec("DELETE FROM comments WHERE aid=?", aid);
      sql.exec("DELETE FROM chat WHERE aid=?", aid);
      sql.exec("DELETE FROM posts WHERE aid=?", aid);
      for (const {uid} of sql.exec("SELECT uid FROM pvp_players WHERE aid=?", aid).toArray()) {
        sql.exec("DELETE FROM pvp_log WHERE atk=? OR def=?", uid, uid);
        for (const t of ["pvp_sel","pvp_member","pvp_claim","pvp_players"])
          sql.exec(`DELETE FROM ${t} WHERE uid=?`, uid);
        for (const r of sql.exec("SELECT month,data FROM pvp_league WHERE instr(data,?)>0", uid).toArray()) {
          const d = JSON.parse(r.data);
          d.reps = d.reps.filter(x => x.uid !== uid);
          sql.exec("UPDATE pvp_league SET data=? WHERE month=?", JSON.stringify(d), r.month);
        }
      }
    });
    return json({ok:true});
  }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.hostname === "internal" && url.pathname === "/erase-account" && req.method === "POST") {
      const {aid} = await req.json();
      if (!aid) return json({ok:false}, 400);
      return this.eraseAccount(aid);
    }
    const ip = req.headers.get("x-ip") || "0.0.0.0";
    const p = url.pathname.replace(/^\/api/, "");
    const m = req.method;
    try {
      if (p === "/chat/ws") return this.openSocket(req, ip);
      if (p === "/stats" && m === "GET") return this.stats();
      if (p === "/posts" && m === "GET") return this.listPosts(url);
      if (p === "/posts" && m === "POST") return this.createPost(req, ip);
      let r;
      if ((r = p.match(/^\/posts\/(\d+)$/))) {
        if (m === "GET") return this.getPost(+r[1]);
        if (m === "DELETE") return this.hidePost(req, +r[1]);
      }
      if ((r = p.match(/^\/posts\/(\d+)\/comments$/)) && m === "POST") return this.addComment(req, ip, +r[1]);
      if ((r = p.match(/^\/posts\/(\d+)\/like$/)) && m === "POST") return this.like(ip, +r[1]);
      if ((r = p.match(/^\/img\/(\d+)$/)) && m === "GET") return this.image(+r[1]);
      if (p === "/report" && m === "POST") return this.report(req, ip);
      if (p === "/admin" && m === "POST") return this.admin(req);
      if (p.startsWith("/_ops/")) return req.headers.get("x-ops-internal") === "1" ? this.opsMod(req, url, p.slice(6)) : json({ error: "없는 주소예요" }, 404);
      if (p.startsWith("/pvp/")) return this.pvp(req, ip, p.slice(5), m, url);
      if (p.startsWith("/g/")) return this.game(req, ip, p.slice(3), m, url);
      return json({ error: "없는 주소예요" }, 404);
    } catch (e) {
      return json({ error: "서버 오류: " + String(e.message || e).slice(0, 120) }, 500);
    }
  }

  stats() {
    const one = (q) => this.sql.exec(q).one().n;
    return json({
      online: this.ctx.getWebSockets().length,
      guides: one("SELECT COUNT(*) n FROM posts WHERE type='guide' AND hidden=0"),
      shots: one("SELECT COUNT(*) n FROM posts WHERE type='shot' AND hidden=0"),
      free: one("SELECT COUNT(*) n FROM posts WHERE type='free' AND hidden=0"),
    });
  }

  listPosts(url) {
    const type = TYPES.includes(url.searchParams.get("type")) ? url.searchParams.get("type") : "guide";
    const before = parseInt(url.searchParams.get("before") || "0") || 2 ** 52;
    const sort = url.searchParams.get("sort") === "likes" ? "likes DESC, id DESC" : "id DESC";
    const where = sort.startsWith("likes") ? "type=? AND hidden=0" : "type=? AND hidden=0 AND id<?";
    const args = sort.startsWith("likes") ? [type] : [type, before];
    const rows = this.sql.exec(
      `SELECT id,type,title,substr(body,1,140) AS excerpt,nick,created,likes,comments,has_img FROM posts WHERE ${where} ORDER BY ${sort} LIMIT 24`,
      ...args).toArray();
    return json({ posts: rows });
  }

  getPost(id) {
    const post = this.sql.exec("SELECT id,type,title,body,nick,created,likes,comments,has_img FROM posts WHERE id=? AND hidden=0", id).toArray()[0];
    if (!post) return json({ error: "지워졌거나 없는 글이에요" }, 404);
    const comments = this.sql.exec("SELECT id,nick,body,created FROM comments WHERE post_id=? AND hidden=0 ORDER BY id LIMIT 300", id).toArray();
    return json({ post, comments });
  }

  async createPost(req, ip) {
    if (this.banned(ip)) return json({ error: "글을 쓸 수 없어요" }, 403);
    const d = await req.json();
    const type = TYPES.includes(d.type) ? d.type : "free";
    const nick = clean(d.nick, LIMITS.nick) || "익명 박사";
    const title = clean(d.title, LIMITS.title);
    const body = clean(d.body, LIMITS.body);
    let img = null, mime = null;
    if (d.image) {
      const mm = String(d.image).match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
      if (!mm) return json({ error: "그림 형식이 올바르지 않아요 (jpg·png·webp)" }, 400);
      mime = mm[1];
      img = Uint8Array.from(atob(mm[2]), c => c.charCodeAt(0));
      if (img.byteLength > LIMITS.image) return json({ error: "그림이 너무 커요 (1.8MB 이하)" }, 400);
    }
    if (!title) return json({ error: "제목을 써 주세요" }, 400);
    if (type === "shot" && !img) return json({ error: "스크린샷을 골라 주세요" }, 400);
    if (type !== "shot" && body.length < 5) return json({ error: "내용을 조금 더 써 주세요" }, 400);
    const wait = this.tooFast(ip, "post", LIMITS.postGap);
    if (wait) return json({ error: `${wait}초 뒤에 다시 올릴 수 있어요` }, 429);
    const id = this.sql.exec("INSERT INTO posts(type,title,body,nick,ip,created,has_img) VALUES(?,?,?,?,?,?,?) RETURNING id",
      type, title, body, nick, ip, Date.now(), img ? 1 : 0).one().id;
    if (img) this.sql.exec("INSERT INTO images(post_id,mime,data) VALUES(?,?,?)", id, mime, img);
    this.broadcast({ t: "post", post: { id, type, title, nick } });
    return json({ id });
  }

  async addComment(req, ip, id) {
    if (this.banned(ip)) return json({ error: "댓글을 쓸 수 없어요" }, 403);
    const d = await req.json();
    const body = clean(d.body, LIMITS.comment);
    const nick = clean(d.nick, LIMITS.nick) || "익명 박사";
    if (!body) return json({ error: "댓글을 써 주세요" }, 400);
    if (!this.sql.exec("SELECT 1 FROM posts WHERE id=? AND hidden=0", id).toArray().length) return json({ error: "없는 글이에요" }, 404);
    const wait = this.tooFast(ip, "comment", LIMITS.commentGap);
    if (wait) return json({ error: `${wait}초 뒤에 다시 쓸 수 있어요` }, 429);
    const created = Date.now();
    const cid = this.sql.exec("INSERT INTO comments(post_id,nick,body,ip,created) VALUES(?,?,?,?,?) RETURNING id", id, nick, body, ip, created).one().id;
    this.sql.exec("UPDATE posts SET comments=comments+1 WHERE id=?", id);
    return json({ comment: { id: cid, nick, body, created } });
  }

  like(ip, id) {
    if (this.tooFast(ip, "like", LIMITS.likeGap)) return json({ error: "천천히요!" }, 429);
    const had = this.sql.exec("SELECT 1 FROM likes WHERE post_id=? AND ip=?", id, ip).toArray().length;
    if (had) {
      this.sql.exec("DELETE FROM likes WHERE post_id=? AND ip=?", id, ip);
      this.sql.exec("UPDATE posts SET likes=MAX(0,likes-1) WHERE id=?", id);
    } else {
      this.sql.exec("INSERT INTO likes(post_id,ip) VALUES(?,?)", id, ip);
      this.sql.exec("UPDATE posts SET likes=likes+1 WHERE id=?", id);
    }
    const r = this.sql.exec("SELECT likes FROM posts WHERE id=?", id).toArray()[0];
    return json({ likes: r ? r.likes : 0, liked: !had });
  }

  image(id) {
    const r = this.sql.exec("SELECT i.mime, i.data FROM images i JOIN posts p ON p.id=i.post_id WHERE i.post_id=? AND p.hidden=0", id).toArray()[0];
    if (!r) return new Response("없음", { status: 404 });
    return new Response(r.data, { headers: { "content-type": r.mime, "cache-control": "public, max-age=86400" } });
  }

  async report(req, ip) {
    const d = await req.json();
    if (this.tooFast(ip, "report", LIMITS.reportGap)) return json({ ok: true });
    if (d.kind === "post") {
      this.sql.exec("UPDATE posts SET reports=reports+1 WHERE id=?", +d.id);
      this.sql.exec("UPDATE posts SET hidden=1 WHERE id=? AND reports>=5", +d.id);   // 신고 5번이면 자동으로 숨김
    }
    return json({ ok: true });
  }

  async hidePost(req, id) {
    if (!(await this.isAdmin(req))) return json({ error: "관리자만 지울 수 있어요" }, 403);
    this.sql.exec("UPDATE posts SET hidden=1 WHERE id=?", id);
    return json({ ok: true });
  }

  // 관리자: {action: "hide_comment"|"hide_chat"|"ban"|"unhide_post", id}
  async admin(req) {
    if (!(await this.isAdmin(req))) return json({ error: "관리자 비밀번호가 틀렸어요" }, 403);
    const d = await req.json();
    if (d.action === "check") return json({ ok: true });
    if (d.action === "hide_comment") {
      const r = this.sql.exec("SELECT post_id FROM comments WHERE id=?", +d.id).toArray()[0];
      this.sql.exec("UPDATE comments SET hidden=1 WHERE id=?", +d.id);
      if (r) this.sql.exec("UPDATE posts SET comments=MAX(0,comments-1) WHERE id=?", r.post_id);
    } else if (d.action === "hide_chat") {
      this.sql.exec("UPDATE chat SET hidden=1 WHERE id=?", +d.id);
      this.broadcast({ t: "hide", id: +d.id });
    } else if (d.action === "unhide_post") {
      this.sql.exec("UPDATE posts SET hidden=0, reports=0 WHERE id=?", +d.id);
    } else if (d.action === "ban") {
      // 글·댓글·채팅 번호로 작성자 IP 를 찾아 차단
      const t = { post: "posts", comment: "comments", chat: "chat" }[d.kind] || "posts";
      const r = this.sql.exec(`SELECT ip FROM ${t} WHERE id=?`, +d.id).toArray()[0];
      if (r) this.sql.exec("INSERT OR IGNORE INTO bans(ip,created) VALUES(?,?)", r.ip, Date.now());
    }
    return json({ ok: true });
  }

  // 운영자 도구(계정 서버 → 여기) — 글 · 댓글 · 채팅 목록과 숨기기 · 차단. 작성자 IP 는 가려서만 내보냄
  async opsMod(req, url, what) {
    const mask = ip => { const q = String(ip || "").split("."); return q.length === 4 ? `${q[0]}.${q[1]}.*.*` : String(ip || "").slice(0, 9) + "…"; };
    if (what === "list") {
      const kind = url.searchParams.get("kind") || "post", page = Math.max(0, +url.searchParams.get("page") || 0), per = 30;
      const text = clean(url.searchParams.get("q"), 30).toLowerCase(), only = url.searchParams.get("hidden") === "1";
      const t = { post: "posts", comment: "comments", chat: "chat" }[kind];
      if (kind === "ban") {
        const rows = this.sql.exec("SELECT rowid id, ip, created FROM bans ORDER BY created DESC LIMIT 100").toArray();
        return json({ kind, rows: rows.map(r => ({ id: r.id, ip: mask(r.ip), created: r.created })), page: 0, more: false });
      }
      if (!t) return json({ error: "종류가 올바르지 않아요" }, 400);
      const col = kind === "post" ? "id, nick, title, substr(body,1,160) body, created, hidden, reports, ip" : kind === "comment" ? "id, post_id, nick, substr(body,1,160) body, created, hidden, ip" : "id, nick, substr(body,1,160) body, created, hidden, ip";
      const cond = [], args = [];
      if (text) { cond.push("(instr(lower(nick),?)>0 OR instr(lower(body),?)>0)"); args.push(text, text); }
      if (only) cond.push("hidden=1");
      const rows = this.sql.exec(`SELECT ${col} FROM ${t} ${cond.length ? "WHERE " + cond.join(" AND ") : ""} ORDER BY id DESC LIMIT ${per + 1} OFFSET ${page * per}`, ...args).toArray();
      return json({ kind, rows: rows.slice(0, per).map(r => ({ ...r, ip: mask(r.ip) })), page, more: rows.length > per });
    }
    if (what === "act" && req.method === "POST") {
      const d = await req.json().catch(() => ({})), id = d.id | 0, a = String(d.action || "");
      const T = { post: "posts", comment: "comments", chat: "chat" };
      if (a === "hide" || a === "unhide") {
        const t = T[d.kind];
        if (!t) return json({ error: "종류가 올바르지 않아요" }, 400);
        const v = a === "hide" ? 1 : 0;
        if (t === "comments") {
          const r = this.sql.exec("SELECT post_id, hidden FROM comments WHERE id=?", id).toArray()[0];
          this.sql.exec("UPDATE comments SET hidden=? WHERE id=?", v, id);
          if (r && r.hidden !== v) this.sql.exec("UPDATE posts SET comments=MAX(0,comments+?) WHERE id=?", v ? -1 : 1, r.post_id);
        } else if (t === "posts") this.sql.exec(v ? "UPDATE posts SET hidden=1 WHERE id=?" : "UPDATE posts SET hidden=0, reports=0 WHERE id=?", id);
        else { this.sql.exec("UPDATE chat SET hidden=? WHERE id=?", v, id); if (v) this.broadcast({ t: "hide", id }); }
        return json({ ok: true });
      }
      if (a === "ban") {                                                  // 작성자 IP 차단 (글 · 댓글 · 채팅 번호로)
        const t = T[d.kind];
        const r = t && this.sql.exec(`SELECT ip FROM ${t} WHERE id=?`, id).toArray()[0];
        if (!r) return json({ error: "없는 글이에요" }, 404);
        this.sql.exec("INSERT OR IGNORE INTO bans(ip,created) VALUES(?,?)", r.ip, Date.now());
        return json({ ok: true });
      }
      if (a === "unban") { this.sql.exec("DELETE FROM bans WHERE rowid=?", id); return json({ ok: true }); }
    }
    return json({ error: "없는 주소예요" }, 404);
  }

  // ── 실시간 채팅 (WebSocket · 쉬는 동안 비용 없는 hibernation) ──
  openSocket(req, ip) {
    if (req.headers.get("Upgrade") !== "websocket") return json({ error: "websocket 필요" }, 426);
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({ ip });
    const hist = this.sql.exec("SELECT id,nick,body,created FROM chat WHERE hidden=0 ORDER BY id DESC LIMIT 60").toArray().reverse();
    pair[1].send(JSON.stringify({ t: "hist", msgs: hist, online: this.ctx.getWebSockets().length }));
    this.broadcast({ t: "online", n: this.ctx.getWebSockets().length });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws, raw) {
    let d;
    try { d = JSON.parse(raw); } catch { return; }
    if (d.t === "ping") return ws.send(JSON.stringify({ t: "pong" }));
    if (d.t !== "say") return;
    const { ip } = ws.deserializeAttachment() || { ip: "0.0.0.0" };
    if (this.banned(ip)) return ws.send(JSON.stringify({ t: "err", msg: "채팅을 할 수 없어요" }));
    const body = clean(d.body, LIMITS.chat);
    const nick = clean(d.nick, LIMITS.nick) || "익명 박사";
    if (!body) return;
    const wait = this.tooFast(ip, "chat", LIMITS.chatGap);
    if (wait) return ws.send(JSON.stringify({ t: "err", msg: "조금 천천히 말해 주세요" }));
    const created = Date.now();
    const id = this.sql.exec("INSERT INTO chat(nick,body,ip,created) VALUES(?,?,?,?) RETURNING id", nick, body, ip, created).one().id;
    if (id % 50 === 0) this.sql.exec("DELETE FROM chat WHERE id <= ?", id - LIMITS.chatKeep);
    this.broadcast({ t: "msg", msg: { id, nick, body, created } });
  }

  webSocketClose() { this.broadcast({ t: "online", n: Math.max(0, this.ctx.getWebSockets().length - 1) }); }
  webSocketError() {}

  broadcast(obj) {
    const s = JSON.stringify(obj);
    for (const w of this.ctx.getWebSockets()) { try { w.send(s); } catch {} }
  }
  // ── 온라인 대결 (비동기 랭킹전) ──
  // 게임이 방어 팀(최종 능력치)을 올려 두고, 다른 사람 팀을 받아 자기 컴퓨터에서 자동 전투 → 결과만 보냄
  async pvpProfiles(ids) {
    const aids = [...new Set(ids.filter(Boolean))], profiles = new Map();
    for (let i = 0; i < aids.length; i += 96) {
      const service = this.env.ACCOUNTS;
      const res = await service.get(service.idFromName("main")).fetch(new Request("https://internal/internal/pvp-profiles", {
        method: "POST", body: JSON.stringify({aids: aids.slice(i, i + 96)})
      }));
      if (!res.ok) throw new Error("대결 참가 정보를 확인하지 못했어요");
      for (const [id, nick] of (await res.json()).profiles) profiles.set(id, nick);
    }
    return profiles;
  }

  async pvp(req, ip, p, m, url) {
    if (this.banned(ip)) return json({ error: "이용이 제한됐어요" }, 403);
    this.pvpMigrate();
    const P = PVP;
    const K = kst(this.env.TEST_NOW ? +this.env.TEST_NOW : Date.now());   // TEST_NOW: 로컬 시험용 (실서버엔 없음)
    this.leagueRun(K);
    const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);   // 한국 날짜
    const body = m === "POST" ? await req.json().catch(() => ({})) : {};
    const q = (k) => (m === "POST" ? body[k] : url.searchParams.get(k));
    const me = async () => {
      const uid = String(q("uid") || ""), key = String(q("key") || "");
      if (!uid || !key) return null;
      const hash = await sha256(key);
      const r = this.sql.exec("SELECT * FROM pvp_players WHERE uid=?", uid).toArray()[0];
      return r && r.keyhash === hash ? r : null;
    };
    const pub = (r) => ({ uid: r.uid, nick: r.nick, rating: r.rating, wins: (r.wins | 0) + (r.dwins | 0), losses: (r.losses | 0) + (r.dlosses | 0),   // 전적 = 공격 + 방어
      awins: r.wins | 0, alosses: r.losses | 0, power: r.team ? pvpPower(JSON.parse(r.team)) : 0, region: r.region || null });
    if (p === "join" && m === "POST") {               // 온라인 대결 참가 — 연동된 계정마다 기록 하나 (끄고 다시 켜도 같은 기록)
      const key = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
      const hash = await sha256(key);
      const ac = await this.acctInfo(body);
      if (!ac.ok) return json({ error: "온라인 대결은 계정 연동 후 참가할 수 있어요 (연구원 수첩 › 저장 · 복구)", need_acct: true }, 403);
      if (!ac.nick) return json({ error: "먼저 온라인 닉네임을 정해 주세요 (연구원 수첩 › 저장 · 복구)", need_nick: true }, 403);
      const now = Date.now();
      const old = this.sql.exec("SELECT * FROM pvp_players WHERE aid=?", ac.aid).toArray()[0];
      if (old) {                                       // 예전 기록 되살리기 (점수 · 전적 · 지역 그대로, 새 열쇠)
        this.sql.exec("UPDATE pvp_players SET keyhash=?, hidden=0, nick=?, updated=? WHERE uid=?", hash, ac.nick, now, old.uid);
        return json({ uid: old.uid, key, rating: old.rating, region: old.region, restored: true });
      }
      let w; if ((w = this.tooFast(ip, "pvpjoin", P.joinGap))) return json({ error: `${w}초 뒤에 다시 해 주세요` }, 429);
      const region = REGIONS.includes(body.region) ? body.region : null;
      const uid = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
      this.sql.exec("INSERT INTO pvp_players(uid,keyhash,nick,ip,created,updated,day,region,region_month,aid) VALUES(?,?,?,?,?,?,?,?,?,?)",
        uid, hash, ac.nick, ip, now, now, today, region, null, ac.aid);     // 처음 고른 지역은 «바꾸기 1회»에 안 셈
      return json({ uid, key, rating: 1000, region });
    }
    if (p === "leave" && m === "POST") {               // 온라인 대결 끄기 — 랭킹 · 상대 목록에서 빠짐 (기록은 계정에 남아 다시 켜면 이어짐)
      const r = await me();
      if (!r) return json({ error: "로그인 정보가 맞지 않아요", relogin: true }, 401);
      this.sql.exec("UPDATE pvp_players SET hidden=1 WHERE uid=?", r.uid);
      return json({ ok: true });
    }
    if (p === "rank" && m === "GET") {
      const reg = REGIONS.includes(url.searchParams.get("region")) ? url.searchParams.get("region") : null;
      const W = reg ? " AND region=?" : "", A = reg ? [reg] : [];
      const r = await me();
      const query = "SELECT uid,aid FROM pvp_players WHERE hidden=0 AND aid IS NOT NULL AND team IS NOT NULL" + W;
      const names = await this.pvpProfiles(this.sql.exec(query, ...A).toArray().map(o => o.aid));
      // Re-read after the account lookup so a concurrent opt-out or deletion is respected.
      const rows = this.sql.exec(query + " ORDER BY rating DESC, wins DESC, uid", ...A).toArray().filter(o => names.has(o.aid));
      const total = rows.length;
      const summary = o => pub({...this.sql.exec("SELECT * FROM pvp_players WHERE uid=?", o.uid).one(), nick:names.get(o.aid)});
      const top = rows.slice(0, 50).map(summary);
      const index = r ? rows.findIndex(o => o.uid === r.uid) : -1;
      const mine = index < 0 ? null : {...(top[index] || summary(rows[index])), rank:index+1};
      return json({ top, total, me: mine, region: reg });
    }
    if (p === "sel" && m === "GET") {                  // 이번 달 지역 선발전 순위
      const reg = REGIONS.includes(url.searchParams.get("region")) ? url.searchParams.get("region") : null;
      if (!reg) return json({ error: "소속 발굴 기지를 골라 주세요" }, 400);
      const candidates = () => this.sql.exec("SELECT s.uid,p.aid,s.pts,s.wins,s.losses FROM pvp_sel s JOIN pvp_players p ON s.uid=p.uid WHERE s.month=? AND s.region=? AND p.hidden=0 AND p.team IS NOT NULL ORDER BY s.pts DESC,s.wins DESC,s.losses ASC,s.uid", K.month, reg).toArray();
      const names = await this.pvpProfiles(candidates().map(o => o.aid));
      const list = candidates().filter(o => names.has(o.aid)).slice(0,30).map(({aid,...o}) => ({...o,nick:names.get(aid)}));
      return json({ month: K.month, region: reg, list, sel: K.sel, sel_from: K.selFrom, last_day: K.days });
    }
    if (p === "regions" && m === "GET") {            // 이번 달 지역 대항 (승수 합계 · 인원)
      const wins = Object.fromEntries(this.sql.exec("SELECT region, wins FROM pvp_region WHERE month=?", K.month).toArray().map(x => [x.region, x.wins]));
      const entrants = () => this.sql.exec("SELECT aid,region FROM pvp_players WHERE hidden=0 AND aid IS NOT NULL AND team IS NOT NULL AND region IS NOT NULL").toArray();
      const names = await this.pvpProfiles(entrants().map(o => o.aid));
      const cnt = {};
      for (const o of entrants()) if (names.has(o.aid)) cnt[o.region] = (cnt[o.region] || 0) + 1;
      const list = REGIONS.map(g => ({ region: g, wins: wins[g] || 0, players: cnt[g] || 0 })).sort((a, b) => b.wins - a.wins);
      const lg = this.sql.exec("SELECT champion FROM pvp_league WHERE month=?", K.prev).toArray()[0];
      return json({ month: K.month, list, champion: lg ? lg.champion : null, sel: K.sel, sel_from: K.selFrom, last_day: K.days });
    }
    let r = await me();
    if (r && r.hidden) r = null;
    if (!r) return json({ error: "온라인 대결 등록 정보가 맞지 않아요 — 다시 등록해 주세요", relogin: true }, 401);
    const left = () => P.daily - (r.day === today ? r.attacks : 0);
    if (!r.aid && ["opponents", "result", "region", "claim"].includes(p))        // 연동 전 기록: 방어 팀을 다시 올리면(계정 정보와 함께) 계정에 묶여요
      return json({ error: "온라인 대결 기록은 연동된 계정에 묶여요 — 계정 연동 · 닉네임을 정한 뒤 «지금 출전 팀으로 다시 올리기»를 눌러 주세요", need_acct: true }, 403);
    if (p === "me" && m === "GET") {
      const log = this.sql.exec(`SELECT l.win, l.ddef, l.created, p.aid, p.rating FROM pvp_log l JOIN pvp_players p ON p.uid=l.atk
        WHERE l.def=? ORDER BY l.id DESC LIMIT 10`, r.uid).toArray();
      const names = await this.pvpProfiles([r.aid, ...log.map(o => o.aid)]);
      r = this.sql.exec("SELECT * FROM pvp_players WHERE uid=? AND hidden=0", r.uid).toArray()[0];
      if (!r || (r.aid && !names.has(r.aid))) return json({error:"온라인 대결에 다시 등록해 주세요", relogin:true}, 401);
      r.nick = names.get(r.aid) || r.nick;
      const defense = log.filter(o => names.has(o.aid)).map(({aid,...o}) => ({...o,nick:names.get(aid)}));
      const sel = this.sql.exec("SELECT pts, wins, losses FROM pvp_sel WHERE month=? AND uid=?", K.month, r.uid).toArray()[0] || null;
      let srank = null;
      if (sel && r.region) srank = this.sql.exec("SELECT COUNT(*) n FROM pvp_sel WHERE month=? AND region=? AND pts>?", K.month, r.region, sel.pts).one().n + 1;
      return json({ ...pub(r), dwins: r.dwins, dlosses: r.dlosses, left: left(), has_team: !!r.team, defense,
        region_month: r.region_month, can_move: r.region_month !== K.month, sel_wait: r.region_month === K.month, month: K.month, sel_on: K.sel, sel_from: K.selFrom, last_day: K.days,
        sel, sel_rank: srank });
    }
    if (p === "region" && m === "POST") {              // 지역 고르기 · 바꾸기 (한 달에 한 번)
      const g = String(body.region || "");
      if (!REGIONS.includes(g)) return json({ error: "없는 발굴 기지예요" }, 400);
      if (r.region && r.region_month === K.month && r.region !== g) return json({ error: "발굴 기지는 한 달에 한 번만 옮길 수 있어요 (다음 달 1일부터)" }, 429);
      if (K.sel && r.region && r.region !== g) return json({ error: "선발전 기간에는 기지를 옮길 수 없어요" }, 429);
      const moved = r.region && r.region !== g;        // 처음 고르기는 무료, 다른 지역으로 옮길 때만 이번 달 1회 사용
      this.sql.exec("UPDATE pvp_players SET region=?, region_month=? WHERE uid=?", g, moved ? K.month : r.region_month, r.uid);
      return json({ ok: true, region: g });
    }
    if (p === "league" && m === "GET") {               // 지난달 천하통일 리그 결과 + 내 보상
      const mon = /^\d{4}-\d{2}$/.test(url.searchParams.get("month") || "") ? url.searchParams.get("month") : K.prev;
      const lg = this.sql.exec("SELECT * FROM pvp_league WHERE month=?", mon).toArray()[0];
      const d = lg ? JSON.parse(lg.data) : null;
      if (!d || !d.reps.length) return json({ month: mon, none: true });
      const mem = this.sql.exec("SELECT region FROM pvp_member WHERE month=? AND uid=?", mon, r.uid).toArray()[0];
      const reward = leagueReward(d, r.uid, mem ? mem.region : null);
      const claimed = this.sql.exec("SELECT 1 FROM pvp_claim WHERE month=? AND uid=?", mon, r.uid).toArray().length > 0;
      return json({ month: mon, ...d, champion: lg.champion, my_region: mem ? mem.region : null, reward, claimed });
    }
    if (p === "claim" && m === "POST") {
      const mon = String(body.month || "");
      const lg = this.sql.exec("SELECT * FROM pvp_league WHERE month=?", mon).toArray()[0];
      if (!lg) return json({ error: "결과가 없어요" }, 404);
      if (this.sql.exec("SELECT 1 FROM pvp_claim WHERE month=? AND uid=?", mon, r.uid).toArray().length) return json({ error: "이미 받았어요" }, 409);
      const mem = this.sql.exec("SELECT region FROM pvp_member WHERE month=? AND uid=?", mon, r.uid).toArray()[0];
      const reward = leagueReward(JSON.parse(lg.data), r.uid, mem ? mem.region : null);
      if (!reward) return json({ error: "받을 보상이 없어요" }, 404);
      let wallet = null;
      if (reward.token > 0) {                        // 멸종 결정은 연동된 계정 지갑으로 (PC 세이브엔 안 넣음)
        if (!body.aid || !body.token) return json({ error: "멸종 결정 보상은 계정 연동을 해야 받을 수 있어요 (연구원 수첩 › 저장 · 복구)", need_acct: true }, 403);
        const res = await this.env.ACCOUNTS.get(this.env.ACCOUNTS.idFromName("main")).fetch(new Request("https://internal/internal/credit", {
          method: "POST", body: JSON.stringify({ aid: body.aid, token: body.token, coin: "crystal", n: reward.token, reason: `league:${mon}`, ref: `league:${mon}:${r.uid}` }) }));
        wallet = await res.json();
        if (!res.ok) return json({ error: wallet.error || "계정 지갑에 넣지 못했어요", relogin_acct: !!wallet.relogin }, res.status);
      }
      if (!this.sql.exec("SELECT 1 FROM pvp_players WHERE uid=?", r.uid).toArray().length)
        return json({error:"대결 기록을 찾을 수 없어요", relogin:true}, 401);
      this.sql.exec("INSERT INTO pvp_claim(month,uid) VALUES(?,?)", mon, r.uid);
      return json({ ok: true, reward, wallet });
    }
    if (p === "team" && m === "POST") {
      let w; if ((w = this.tooFast(ip, "pvpteam", P.teamGap))) return json({ error: `${w}초 뒤에 다시 올려 주세요` }, 429);
      const team = (Array.isArray(body.team) ? body.team : []).slice(0, P.teamMax).map(d => ({
        kind: clean(d.kind, 40), name: clean(d.name, LIMITS.nick), level: Math.max(1, Math.min(999, d.level | 0)),
        grade: ["C", "B", "A", "S", "SS"].includes(d.grade) ? d.grade : "C", shiny: !!d.shiny,
        hp: Math.max(1, Math.min(P.statMax, d.hp | 0)), atk: Math.max(1, Math.min(P.statMax, d.atk | 0)),
        df: Math.max(1, Math.min(P.statMax, d.df | 0)), role: ["tank", "bal", "dps"].includes(d.role) ? d.role : "bal",
        slv: Math.max(1, Math.min(5, d.slv | 0 || 1)),
        // v1.0.54 공격 속도 · 상성 (예전 게임이 올린 팀엔 없음 → 1.3초 · 보정 1 · 상성 없음)
        ...(Number.isFinite(+d.ai) && +d.ai > 0 ? { ai: Math.max(0.6, Math.min(2.5, +d.ai)) } : {}),
        ...(Number.isFinite(+d.hk) && +d.hk > 0 ? { hk: Math.max(0.5, Math.min(1.6, +d.hk)) } : {}),
        ...(Number.isFinite(d.speed) ? {speed:d.speed} : {}),
        ...(CLADES.includes(d.clade) ? { clade: d.clade } : {}),
        ...(Array.isArray(d.passives) ? { passives: d.passives.slice(0, 2).filter(p => p && /^[a-z_]{2,20}$/.test(p.id)).map(p => ({ id: p.id, q: Math.max(0, Math.min(100, p.q | 0)) })) } : {}),
      })).filter(d => /^[a-z0-9_]+$/.test(d.kind));
      for (const d of team) {                               // 공속으로 얻는 1초당 피해는 최대 +45% (게임: 재능 ×1.15 · 장비 +20% = 1.38 에 여유)
        const ai = d.ai || 1.3, hk = d.hk || 1;
        if (hk * 1.3 / ai > 1.45) d.hk = 1.45 * ai / 1.3;
      }
      if (!team.length) return json({ error: "올릴 공룡이 없어요" }, 400);
      const power = pvpPower(team);
      const ac = await this.acctInfo(body);
      if (!ac.ok || !ac.nick) return json({error:"계정과 닉네임을 확인한 뒤 다시 올려 주세요", need_acct:true}, 403);
      const current = this.sql.exec("SELECT * FROM pvp_players WHERE uid=? AND hidden=0",r.uid).toArray()[0];
      if (!current || current.keyhash !== r.keyhash || (current.aid && current.aid !== ac.aid))
        return json({error:"온라인 대결에 다시 등록해 주세요", relogin:true}, 401);
      r = current;
      if (!r.aid) {
        if (this.sql.exec("SELECT 1 FROM pvp_players WHERE aid=?",ac.aid).toArray().length)
          return json({error:"기존 온라인 대결 기록으로 다시 등록해 주세요",relogin:true},409);
        this.sql.exec("UPDATE pvp_players SET aid=? WHERE uid=?", ac.aid, r.uid);
      }
      const nick = ac.nick;
      this.sql.exec("UPDATE pvp_players SET team=?, power=?, nick=?, ip=?, updated=? WHERE uid=?",
        JSON.stringify(team), power, nick, ip, Date.now(), r.uid);
      if (r.region) {
        this.sql.exec("INSERT OR REPLACE INTO pvp_member(month,uid,region) VALUES(?,?,?)", K.month, r.uid, r.region);
        this.sql.exec("UPDATE pvp_sel SET team=?, nick=? WHERE month=? AND uid=?", JSON.stringify(team), nick, K.month, r.uid);
      }
      return json({ ok: true, power });
    }
    if (p === "opponents" && m === "GET") {
      const live = Date.now() - P.staleDays * 86400e3;
      const selMode = K.sel && !!r.region;                // 선발전 기간: 같은 지역 사람끼리만
      const RW = selMode ? " AND region=?" : "", RA = selMode ? [r.region] : [];
      const candidates = this.sql.exec("SELECT uid,aid FROM pvp_players WHERE hidden=0 AND aid IS NOT NULL AND team IS NOT NULL AND uid<>? AND updated>?" + RW +
        " ORDER BY CASE WHEN ABS(rating-?)<=150 THEN 0 WHEN ABS(rating-?)<=500 THEN 1 ELSE 2 END, RANDOM()", r.uid, live, ...RA, r.rating, r.rating).toArray();
      const rows = [];
      for (let i=0; i<candidates.length && rows.length<3; i+=24) {
        const batch = candidates.slice(i,i+24);
        const names = await this.pvpProfiles(batch.map(o => o.aid));
        for (const item of batch) {
          if (!names.has(item.aid)) continue;
          const o = this.sql.exec("SELECT * FROM pvp_players WHERE uid=? AND hidden=0 AND team IS NOT NULL" + RW,item.uid,...RA).toArray()[0];
          if (o) rows.push({...o,nick:names.get(o.aid)});
          if (rows.length === 3) break;
        }
      }
      rows.sort((a, b) => a.rating - b.rating);
      return json({ left: left(), sel: selMode, list: rows.map(o => ({ ...pub(o), team: JSON.parse(o.team), gain: elo(r.rating, o.rating, true), loss: elo(r.rating, o.rating, false) })) });
    }
    if (p === "result" && m === "POST") {
      if (left() <= 0) return json({ error: "오늘 도전 횟수를 다 썼어요 (내일 다시)" }, 429);
      let w; if ((w = this.tooFast(r.uid, "pvpres", P.resultGap))) return json({ error: `${w}초 뒤에 다시 해 주세요` }, 429);
      const target = String(body.opp || "");
      const opponent = () => this.sql.exec("SELECT * FROM pvp_players WHERE uid=? AND hidden=0 AND aid IS NOT NULL AND team IS NOT NULL",target).toArray()[0];
      const names = await this.pvpProfiles([r.aid, opponent()?.aid]);
      const current = this.sql.exec("SELECT * FROM pvp_players WHERE uid=? AND hidden=0",r.uid).toArray()[0];
      if (!current || current.keyhash !== r.keyhash || !names.has(current.aid)) return json({error:"다시 등록해 주세요",relogin:true},401);
      r = current;
      if (left() <= 0) return json({error:"오늘 도전 횟수를 다 썼어요"},429);
      const o = opponent();
      if (!o || !names.has(o.aid) || o.uid === r.uid) return json({ error: "없는 상대예요" }, 404);
      const same = this.sql.exec("SELECT COUNT(*) n FROM pvp_log WHERE atk=? AND def=? AND created>?", r.uid, o.uid, Date.now() - 86400e3).one().n;
      if (same >= P.sameOpp) return json({ error: "같은 상대에게는 하루 3번까지 도전해요" }, 429);
      const win = !!body.win;
      const da = win ? elo(r.rating, o.rating, true) : -elo(r.rating, o.rating, false);
      const dd = Math.round(-da / 2);
      const att = r.day === today ? r.attacks + 1 : 1;
      this.sql.exec(`UPDATE pvp_players SET rating=MAX(0,rating+?), wins=wins+?, losses=losses+?, day=?, attacks=? WHERE uid=?`,
        da, win ? 1 : 0, win ? 0 : 1, today, att, r.uid);
      this.sql.exec(`UPDATE pvp_players SET rating=MAX(0,rating+?), dwins=dwins+?, dlosses=dlosses+? WHERE uid=?`,
        dd, win ? 0 : 1, win ? 1 : 0, o.uid);
      this.sql.exec("INSERT INTO pvp_log(atk,def,win,datk,ddef,created) VALUES(?,?,?,?,?,?)", r.uid, o.uid, win ? 1 : 0, da, dd, Date.now());
      let selDelta = null;
      if (win && r.region) this.sql.exec("INSERT INTO pvp_region(month,region,wins) VALUES(?,?,1) ON CONFLICT(month,region) DO UPDATE SET wins=wins+1", K.month, r.region);
      if (K.sel && r.region && o.region === r.region && r.region_month !== K.month) {   // 선발전 점수 (같은 지역 상대에게 이긴/진 만큼 · 이번 달에 옮겨 온 사람은 다음 달부터)
        selDelta = da;
        this.sql.exec(`INSERT INTO pvp_sel(month,uid,region,pts,wins,losses,team,nick) VALUES(?,?,?,?,?,?,?,?)
          ON CONFLICT(month,uid) DO UPDATE SET pts=pts+excluded.pts, wins=wins+excluded.wins, losses=losses+excluded.losses, region=excluded.region, team=excluded.team, nick=excluded.nick`,
          K.month, r.uid, r.region, da, win ? 1 : 0, win ? 0 : 1, r.team, r.nick);
      }
      const nr = this.sql.exec("SELECT rating FROM pvp_players WHERE uid=?", r.uid).one().rating;
      return json({ ok: true, delta: da, rating: nr, left: P.daily - att, sel_delta: selDelta });
    }
    return json({ error: "없는 주소예요" }, 404);
  }

  async acctInfo(body) {          // 연동된 계정 확인 → {ok, aid, nick}
    if (!body.aid || !body.token) return { ok: false };
    try {
      const res = await this.env.ACCOUNTS.get(this.env.ACCOUNTS.idFromName("main")).fetch(new Request("https://internal/internal/nick", {
        method: "POST", body: JSON.stringify({ aid: body.aid, token: body.token }) }));
      return await res.json();
    } catch (e) { return { ok: false }; }
  }

  // 달이 바뀐 뒤 첫 요청 때: 지난달 선발전 1위 = 지역 대표 → 천하통일 토너먼트를 서버에서 자동으로 치름 (한 번만)
  leagueRun(K) {
    const mon = K.prev;
    if (this._leagueDone === mon) return;
    if (this.sql.exec("SELECT 1 FROM pvp_league WHERE month=?", mon).toArray().length) { this._leagueDone = mon; return; }
    const reps = [];
    for (const g of REGIONS) {
      const r = this.sql.exec("SELECT * FROM pvp_sel WHERE month=? AND region=? AND team IS NOT NULL ORDER BY pts DESC, wins DESC, losses ASC LIMIT 1", mon, g).toArray()[0];
      if (r && r.wins + r.losses > 0) reps.push({ region: g, uid: r.uid, nick: r.nick, pts: r.pts, team: JSON.parse(r.team) });
    }
    const data = { reps: reps.map(({ team, ...x }) => ({ ...x, team: team.map(d => ({ kind: d.kind, name: d.name, level: d.level, grade: d.grade, shiny: d.shiny })) })), rounds: [], champion: null };
    let seed = 0;
    for (const ch of mon) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
    let field = [...reps].sort((a, b) => b.pts - a.pts);
    if (field.length === 1) data.champion = field[0].region;
    while (field.length > 1) {                       // 짝이 없는 지역은 부전승
      const next = [], round = [];
      const half = Math.ceil(field.length / 2);
      for (let i = 0; i < half; i++) {
        const a = field[i], b = field[field.length - 1 - i];
        if (!b || a === b) { next.push(a); round.push({ a: a.region, b: null, w: a.region }); continue; }
        const res = simBattle(a.team, b.team, seed + data.rounds.length * 97 + i);
        const w = res.win === 0 ? a : b;
        next.push(w);
        round.push({ a: a.region, b: b.region, w: w.region, hpA: res.hpA, hpB: res.hpB, time: res.time });
      }
      data.rounds.push(round);
      field = next;
    }
    if (field.length === 1) data.champion = field[0].region;
    this.sql.exec("INSERT OR IGNORE INTO pvp_league(month,data,champion,created) VALUES(?,?,?,?)", mon, JSON.stringify(data), data.champion, Date.now());
    this._leagueDone = mon;
  }

}
