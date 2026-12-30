// 다이노리 우편함 — 운영자가 보내는 이벤트 · 보상 우편 (서버 쪽)
//  · 서버 지갑 재화(결정 · 호박 …)는 수령할 때 서버가 지갑에 바로 넣어요 (같은 우편은 두 번 못 받음 — wlog 번호로 막음)
//  · 게임 안에만 있는 것(공룡 · 알 · 화석 · 암모나이트 · 먹이 …)은 수령 때 게임이 받아 자기 저장에 넣고, 끝나면 ack 로 알려요
//  · «전체» 우편은 한 줄이고, 누가 받았는지는 mail_claim 에 계정마다 한 줄
import DATA from "./dino_data.json";
import { audit, json, clean } from "./ops.js";

const SPECIES = new Map(DATA.species.map(s => [s.id, s]));
const POOL = DATA.pool, GRADES = DATA.grades;
const DAY = 86400e3;

// ───────────── 신규 계정 환영 우편 (자동) ─────────────
//  계정이 처음 만들어질 때(첫 스팀 · 구글 · 네이버 로그인) 한 통만 나가요. 값을 바꾸려면 여기만 고치고 다시 올리면 돼요.
//  · 이미 나간 우편은 그대로예요 (우편마다 그때의 내용이 들어 있음) · 이미 있는 계정에는 안 나가요
//  · 같은 로그인으로 탈퇴 뒤 다시 가입해도 안 나가요 (once_codes 의 "welcome" 코드 — accounts.js)
//  · 운영자 «보낸 우편» 목록에는 안 섞이고, 대신 보낸 수 · 받은 수만 따로 보여요 (by = WELCOME_BY)
//  · 첨부는 총관리자 한도 안이어야 해요 (checkAttach 로 시험해 둠)
export const WELCOME_BY = "시스템";     // 운영자 아이디는 영문 소문자 · 숫자 · _ 만 쓸 수 있어서 겹칠 수 없어요
export const WELCOME = {
  on: true,                              // false 로 바꾸고 다시 올리면 새 가입자에게 안 나가요
  days: 30,                              // 계정을 만든 날부터 보관
  title: "다이노리 연구 캠프에 오신 걸 환영해요!",
  body: "환영합니다, 새 연구원님! 첫 알과 먹이를 준비했어요. 바탕화면에서 알이 부화하는 모습을 느긋하게 구경해 보세요. 키보드와 마우스를 쓸수록 알이 따뜻해져요. 혼자 만드는 게임이라 부족한 점이 많아요. 불편한 점은 홈페이지 커뮤니티에 남겨 주세요. 즐거운 연구 되세요!",
  memo: "신규 계정 환영 우편 (자동)",
  attach: {
    coins: { crystal: 30, enh_stone: 10 },                                  // 서버 지갑으로 바로 들어가요
    items: { ammo: 50000, meat: 30, fern: 30, amber: 20 },                  // 암모나이트 · 고기 · 고사리 · 호박
    eggs: [{ kind: "sp_pentaceratops" }],                                    // 시트린 펜타케라톱스 알 1개
  },
};

// 운영자 · 총관리자가 한 번에 붙일 수 있는 개수
const LIMIT = { operator: { dinos: 3, eggs: 3, fossils: 6 }, owner: { dinos: 10, eggs: 10, fossils: 20 } };

export function mailInit(A) {
  A.sql.exec(`
    CREATE TABLE IF NOT EXISTS mail(id INTEGER PRIMARY KEY AUTOINCREMENT, aid TEXT, title TEXT, body TEXT, attach TEXT, created INTEGER, expires INTEGER, by TEXT, deleted INTEGER DEFAULT 0, memo TEXT);
    CREATE TABLE IF NOT EXISTS mail_claim(mid INTEGER, aid TEXT, claimed INTEGER, acked INTEGER DEFAULT 0, PRIMARY KEY(mid, aid));
    CREATE INDEX IF NOT EXISTS mail_aid ON mail(aid, id);
  `);
}

const int = (v, lo, hi) => { const n = Math.trunc(+v); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };

/** 첨부 검사 → {attach} 또는 {error} — 서버가 한 번 더 걸러서, 페이지가 잘못돼도 이상한 공룡이 나가지 않아요 */
export function checkAttach(raw, role, toAll, ctx, caps) {
  const a = raw && typeof raw === "object" ? raw : {}, out = {}, lim = LIMIT[role] || LIMIT.operator, owner = role === "owner";
  if (JSON.stringify(a).length > 6000) return { error: "첨부가 너무 많아요" };
  if (a.coins) {
    out.coins = {};
    for (const [c, n0] of Object.entries(a.coins)) {
      if (!ctx.COINS.includes(c)) return { error: "없는 재화예요: " + c };
      const n = int(n0, 1, 100000); if (n === null) continue;
      if (n > ((caps[role] || {})[c] || 0)) return { error: `${ctx.COIN_KO[c]}는 한 번에 ${(caps[role] || {})[c] || 0}개까지만 보낼 수 있어요` };
      out.coins[c] = n;
    }
    if (!Object.keys(out.coins).length) delete out.coins;
  }
  if (a.items) {
    out.items = {};
    for (const [k, n0] of Object.entries(a.items)) {
      const it = DATA.items[k]; if (!it) return { error: "없는 아이템이에요: " + k };
      const n = int(n0, 1, 10000000); if (n === null) continue;
      if (n > it.cap[owner ? 1 : 0]) return { error: `${it.name}은(는) 한 번에 ${it.cap[owner ? 1 : 0]}개까지만 보낼 수 있어요` };
      out.items[k] = n;
    }
    if (!Object.keys(out.items).length) delete out.items;
  }
  const many = (key, max) => { const l = Array.isArray(a[key]) ? a[key] : []; return l.length > max ? null : l; };
  if (toAll && !owner && (a.dinos?.length || a.eggs?.length || a.fossils?.length)) return { error: "공룡 · 알 · 화석은 전체 우편으로 보낼 수 없어요 (총관리자만 가능)" };
  if (a.eggs && a.eggs.length) {
    const l = many("eggs", lim.eggs); if (!l) return { error: `알은 한 번에 ${lim.eggs}개까지예요` };
    out.eggs = [];
    for (const e of l) { if (!SPECIES.has(e && e.kind)) return { error: "없는 공룡 종이에요 (알)" }; out.eggs.push({ kind: e.kind }); }
  }
  if (a.fossils && a.fossils.length) {
    const l = many("fossils", lim.fossils); if (!l) return { error: `화석은 한 번에 ${lim.fossils}개까지예요` };
    out.fossils = [];
    for (const f of l) {
      if (!SPECIES.has(f && f.kind)) return { error: "없는 공룡 종이에요 (화석)" };
      const part = f.part === "all" ? "all" : int(f.part, 0, 5); if (part === null) return { error: "화석 조각 번호가 올바르지 않아요" };
      out.fossils.push({ kind: f.kind, part });
    }
  }
  if (a.dinos && a.dinos.length) {
    const l = many("dinos", lim.dinos); if (!l) return { error: `공룡은 한 번에 ${lim.dinos}마리까지예요` };
    out.dinos = [];
    for (const d of l) {
      if (!d || !SPECIES.has(d.kind)) return { error: "없는 공룡 종이에요" };
      if (!GRADES.includes(d.grade)) return { error: "등급이 올바르지 않아요" };
      const iv = {};
      for (const k of ["hp", "atk", "df", "spd"]) { const v = int(d.iv && d.iv[k] !== undefined ? d.iv[k] : 50, 0, 100); if (v === null) return { error: "재능은 0~100 이에요" }; iv[k] = v; }
      const level = int(d.level ?? 1, 1, DATA.level_max); if (level === null) return { error: `레벨은 1~${DATA.level_max} 이에요` };
      const ps = [], seen = new Set();
      for (const p of Array.isArray(d.passives) ? d.passives : []) {
        const q = int(p && p.q, 0, 100);
        if (!p || q === null || !(POOL[d.kind] || []).includes(p.id) || seen.has(p.id)) return { error: "이 공룡에게 없는 패시브예요" };
        seen.add(p.id); ps.push({ id: p.id, q });
      }
      if (ps.length > DATA.passive_max) return { error: `패시브는 ${DATA.passive_max}개까지예요` };
      out.dinos.push({ kind: d.kind, grade: d.grade, iv, level, shiny: !!d.shiny, passives: ps, name: clean(d.name, 12) });
    }
  }
  if (!Object.keys(out).length) return { error: "보낼 것이 없어요 — 재화 · 아이템 · 공룡 · 알 · 화석 중 하나는 넣어 주세요" };
  return { attach: out };
}

const countAccts = A => A.sql.exec("SELECT COUNT(*) n FROM acct").one().n;

/** 새 계정에 환영 우편 한 통 — 넣었으면 true. 이 계정에 이미 있으면(by 로 알아봄) 또 안 넣어요.
 *  부르는 쪽(accounts.js)이 «받았음» 코드와 함께 한 transaction 으로 묶어요 */
export function mailWelcome(A, aid, now) {
  if (!WELCOME.on) return false;
  const r = A.sql.exec(
    "INSERT INTO mail(aid,title,body,attach,created,expires,by,memo) SELECT ?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM mail WHERE aid=? AND by=?)",
    aid, WELCOME.title, WELCOME.body, JSON.stringify(WELCOME.attach), now, now + WELCOME.days * DAY, WELCOME_BY, WELCOME.memo, aid, WELCOME_BY);
  return r.rowsWritten > 0;
}
/** 운영자 화면용 — 자동 환영 우편이 지금 계정 기준으로 몇 통 나갔고 몇 명이 받았는지 */
const welcomeStats = A => ({
  on: !!WELCOME.on, days: WELCOME.days, title: WELCOME.title, attach: WELCOME.attach,
  sent: A.sql.exec("SELECT COUNT(*) n FROM mail WHERE by=?", WELCOME_BY).one().n,
  claimed: A.sql.exec("SELECT COUNT(*) n FROM mail_claim c JOIN mail m ON m.id=c.mid WHERE m.by=?", WELCOME_BY).one().n,
});

// ───────────── 운영자 쪽 ─────────────
export async function mailOps(A, S, p, req, body, q, need, deny, ip, ctx, caps) {
  if (p === "/data") return need("viewer") ? new Response(JSON.stringify(DATA), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } }) : deny();
  if (p === "/mail" && req.method === "GET") {
    const page = Math.max(0, +q.get("page") || 0), per = 30;
    // 자동 환영 우편은 계정마다 한 통씩 쌓여서 목록을 덮어 버려요 — 목록(쪽 나누기 포함)에서는 SQL 로 빼고 수만 따로 알려요
    const rows = A.sql.exec(`SELECT m.id, m.aid, m.title, m.body, m.attach, m.created, m.expires, m.by, m.deleted, m.memo,
        (SELECT COUNT(*) FROM mail_claim c WHERE c.mid=m.id) claims FROM mail m WHERE COALESCE(m.by,'')!=? ORDER BY m.id DESC LIMIT ${per + 1} OFFSET ${page * per}`, WELCOME_BY).toArray();
    return json({ rows: rows.slice(0, per).map(r => ({ ...r, to: r.aid || "all", attach: JSON.parse(r.attach || "{}") })), page, more: rows.length > per, accounts: countAccts(A), welcome: welcomeStats(A) });
  }
  if (p === "/mail/preview" && req.method === "POST") {
    const to = clean(body.to, 64);
    return json({ count: to === "all" ? countAccts(A) : A.sql.exec("SELECT COUNT(*) n FROM acct WHERE aid=?", to).one().n });
  }
  if (p === "/mail/send" && req.method === "POST") {
    if (!need("operator")) return deny();
    const to = clean(body.to, 64), title = clean(body.title, 40), text = clean(body.body, 600), memo = clean(body.memo, 60);
    const days = int(body.days ?? 30, 1, 90);
    if (!title) return json({ error: "제목을 적어 주세요" }, 400);
    if (days === null) return json({ error: "보관 기간은 1~90일이에요" }, 400);
    if (!memo) return json({ error: "사유를 적어 주세요 (감사 기록에 남아요)" }, 400);
    const toAll = to === "all";
    if (!toAll && !A.sql.exec("SELECT 1 FROM acct WHERE aid=?", to).toArray().length) return json({ error: "없는 계정이에요" }, 404);
    const chk = checkAttach(body.attach, S.role, toAll, ctx, caps);
    if (chk.error) return json({ error: chk.error }, 400);
    const count = toAll ? countAccts(A) : 1;
    if (toAll && (body.confirm_count | 0) !== count) return json({ need_confirm: true, count, error: `전체 우편은 지금 계정 ${count}개에 나가요 — 확인해 주세요` }, 409);
    const now = Date.now();
    const id = A.sql.exec("INSERT INTO mail(aid,title,body,attach,created,expires,by,memo) VALUES(?,?,?,?,?,?,?,?) RETURNING id", toAll ? null : to, title, text, JSON.stringify(chk.attach), now, now + days * DAY, S.name, memo).one().id;
    audit(A, S, toAll ? "mail_all" : "mail_send", toAll ? "all" : to, { id, title, attach: chk.attach, days, memo, count }, ip);
    return json({ ok: true, id, count });
  }
  if (p === "/mail/delete" && req.method === "POST") {
    if (!need("operator")) return deny();
    const id = body.id | 0, m = A.sql.exec("SELECT id, title, aid FROM mail WHERE id=?", id).toArray()[0];
    if (!m) return json({ error: "없는 우편이에요" }, 404);
    A.sql.exec("UPDATE mail SET deleted=1 WHERE id=?", id);
    audit(A, S, "mail_delete", m.aid || "all", { id, title: m.title }, ip);
    return json({ ok: true });
  }
  return null;
}
export function mailUserExtra(A, aid, out) {
  out.mails = A.sql.exec(`SELECT m.id, m.title, m.attach, m.created, m.expires, m.by, m.deleted, c.claimed, c.acked FROM mail m LEFT JOIN mail_claim c ON c.mid=m.id AND c.aid=?
    WHERE m.aid=? OR m.aid IS NULL ORDER BY m.id DESC LIMIT 20`, aid, aid).toArray().map(r => ({ ...r, attach: JSON.parse(r.attach || "{}") }));
}

// ───────────── 게임 쪽 (/acct/mail …) ─────────────
export function mailAcct(A, aid, p, body, COINS) {
  const now = Date.now();
  if (p === "/acct/mail") {
    const rows = A.sql.exec(`SELECT m.id, m.title, m.body, m.attach, m.created, m.expires, c.claimed FROM mail m LEFT JOIN mail_claim c ON c.mid=m.id AND c.aid=?
      WHERE (m.aid=? OR m.aid IS NULL) AND COALESCE(c.acked,0)=0 AND ((m.deleted=0 AND m.expires>?) OR c.claimed IS NOT NULL) ORDER BY m.id DESC LIMIT 50`, aid, aid, now).toArray();
    return json({ mails: rows.map(r => ({ id: r.id, title: r.title, body: r.body, created: r.created, expires: r.expires, claimed: !!r.claimed, attach: JSON.parse(r.attach || "{}") })) });
  }
  const id = body.id | 0;
  const m = A.sql.exec("SELECT * FROM mail WHERE id=? AND (aid=? OR aid IS NULL)", id, aid).toArray()[0];
  if (!m) return json({ error: "없는 우편이에요" }, 404);
  const c = A.sql.exec("SELECT claimed, acked FROM mail_claim WHERE mid=? AND aid=?", id, aid).toArray()[0];
  if (p === "/acct/mail/claim") {
    if (c && c.acked) return json({ ok: true, done: true });
    const att = JSON.parse(m.attach || "{}");
    if (!c) {
      if (m.deleted || m.expires < now) return json({ error: "기간이 지났거나 회수된 우편이에요" }, 410);
      A.sql.exec("INSERT INTO mail_claim(mid,aid,claimed,acked) VALUES(?,?,?,0)", id, aid, now);
      A.sql.exec("INSERT OR IGNORE INTO wallet(aid) VALUES(?)", aid);
      for (const [coin, n] of Object.entries(att.coins || {})) {
        if (!COINS.includes(coin)) continue;
        const ref = `mail:${id}:${aid}:${coin}`;
        if (A.sql.exec("SELECT 1 FROM wlog WHERE ref=?", ref).toArray().length) continue;       // 이미 넣었으면 다시 안 넣음
        A.sql.exec(`UPDATE wallet SET ${coin}=${coin}+? WHERE aid=?`, n | 0, aid);
        A.sql.exec("INSERT INTO wlog(ref,aid,coin,delta,reason,created) VALUES(?,?,?,?,?,?)", ref, aid, coin, n | 0, ("mail:" + m.title).slice(0, 40), now);
      }
    }
    return json({ ok: true, again: !!c, mail: { id, title: m.title, attach: att }, wallet: A.wallet(aid) });
  }
  if (p === "/acct/mail/ack") {
    if (!c) return json({ error: "먼저 받아야 해요" }, 409);
    A.sql.exec("UPDATE mail_claim SET acked=? WHERE mid=? AND aid=?", now, id, aid);
    return json({ ok: true });
  }
  return json({ error: "없는 주소예요" }, 404);
}
