// 다이노리 운영자 도구 (서버 쪽) — 계정 Durable Object(Accounts) 안에서 돈다.
//  · 로그인: 총관리자(owner) = 기존 ADMIN_HASH 비밀번호 / 그 밖의 운영자 = 총관리자가 페이지에서 만든 계정 (비밀번호는 PBKDF2 해시로만 저장)
//  · 세션 토큰은 해시로만 저장 · 12시간 · 로그인 실패는 잠금 · 모든 변경은 감사 기록(ops_audit)에 남김
//  · 권한(역할): owner 전부 · operator 지급·회수(한도 있음)·제재·닉네임·커뮤니티 · viewer 조회만
//  · 권한 검사는 여기(DO 안)에서 매 요청마다 — 라우터만 믿지 않음
const ROLE_RANK = { viewer: 1, operator: 2, owner: 3 };
const ROLE_KO = { owner: "총관리자", operator: "운영자", viewer: "조회 전용" };
const SESSION_MS = 12 * 3600e3;
const PBKDF2_ITER = 100000;                       // Workers 가 허용하는 최대
// 재화 한 번에 지급·회수 한도 (역할별)
const COIN_CAP = {
  owner: { crystal: 100000, sp_amber: 100000, enh_stone: 100000, awaken_stone: 100000, phoenix_feather: 100000 },
  operator: { crystal: 1000, sp_amber: 100, enh_stone: 200, awaken_stone: 5, phoenix_feather: 20 },
};
const FAIL_MAX = 5, FAIL_LOCK_MS = 15 * 60e3;     // 같은 곳에서 5번 틀리면 15분 잠금
const NAME_RE = /^[a-z0-9_]{3,20}$/;

const json = (d, s = 200) => new Response(JSON.stringify(d), {
  status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
});
const hex = u8 => [...u8].map(x => x.toString(16).padStart(2, "0")).join("");
const unhex = s => new Uint8Array((s.match(/../g) || []).map(h => parseInt(h, 16)));
async function sha256(s) { return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))); }
const rnd = n => hex(crypto.getRandomValues(new Uint8Array(n)));
function same(a, b) {                              // 시간이 일정한 문자열 비교
  a = String(a); b = String(b);
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
async function pbkdf2(pw, salt) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pw), "PBKDF2", false, ["deriveBits"]);
  return hex(new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITER }, key, 256)));
}
async function hashPw(pw) { const salt = crypto.getRandomValues(new Uint8Array(16)); return `pbkdf2$${PBKDF2_ITER}$${hex(salt)}$${await pbkdf2(pw, salt)}`; }
async function checkPw(pw, stored) {
  const [kind, iter, salt, h] = String(stored).split("$");
  if (kind !== "pbkdf2" || +iter !== PBKDF2_ITER) return false;
  return same(await pbkdf2(pw, unhex(salt)), h);
}
const clean = (s, n) => String(s ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b-\u200f\u202a-\u202e]/g, "").trim().slice(0, n);
const maskIp = ip => { const p = String(ip || "").split("."); return p.length === 4 ? `${p[0]}.${p[1]}.*.*` : String(ip || "").slice(0, 9) + "…"; };

// ───────────── 표 만들기 ─────────────
export function opsInit(A) {
  A.sql.exec(`
    CREATE TABLE IF NOT EXISTS ops_user(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, pw TEXT, role TEXT, disabled INTEGER DEFAULT 0, created INTEGER, last_login INTEGER, by TEXT);
    CREATE TABLE IF NOT EXISTS ops_sess(h TEXT PRIMARY KEY, uid TEXT, name TEXT, role TEXT, exp INTEGER, created INTEGER, ip TEXT);
    CREATE TABLE IF NOT EXISTS ops_audit(id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, who TEXT, role TEXT, action TEXT, target TEXT, detail TEXT, ip TEXT);
    CREATE INDEX IF NOT EXISTS ops_audit_ts ON ops_audit(ts);
    CREATE INDEX IF NOT EXISTS ops_audit_target ON ops_audit(target, ts);
    CREATE TABLE IF NOT EXISTS ops_fail(k TEXT PRIMARY KEY, n INTEGER, until INTEGER, last INTEGER);
    CREATE TABLE IF NOT EXISTS suspend(aid TEXT PRIMARY KEY, until INTEGER, reason TEXT, by TEXT, created INTEGER);
    CREATE TABLE IF NOT EXISTS ops_block(id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT, pid TEXT, reason TEXT, by TEXT, created INTEGER, aid TEXT, UNIQUE(provider, pid));
  `);
}

/** 삭제 때 «재가입 차단» 한 로그인인가 (accounts.js 의 finish 가 부름) */
export function isBlocked(A, provider, pid) {
  return A.sql.exec("SELECT 1 FROM ops_block WHERE provider=? AND pid=?", provider, pid).toArray().length > 0;
}

/** 제재 중인 계정인가 (온라인 기능 막기용 — accounts.js 의 /internal/nick 이 부름) → null 또는 {until, reason} */
export function suspendedInfo(A, aid) {
  const r = A.sql.exec("SELECT until, reason FROM suspend WHERE aid=?", aid).toArray()[0];
  if (!r) return null;
  if (r.until && r.until < Date.now()) { A.sql.exec("DELETE FROM suspend WHERE aid=?", aid); return null; }
  return r;
}

function audit(A, S, action, target, detail, ip) {
  A.sql.exec("INSERT INTO ops_audit(ts,who,role,action,target,detail,ip) VALUES(?,?,?,?,?,?,?)",
    Date.now(), S.name, S.role, action, String(target || "").slice(0, 80), JSON.stringify(detail || {}).slice(0, 1500), ip || "");
}

// ───────────── 로그인 · 세션 ─────────────
function lockLeft(A, k) {
  const r = A.sql.exec("SELECT n, until FROM ops_fail WHERE k=?", k).toArray()[0];
  return r && r.until > Date.now() ? Math.ceil((r.until - Date.now()) / 1000) : 0;
}
function failed(A, k, limit) {
  const now = Date.now(), r = A.sql.exec("SELECT n, last FROM ops_fail WHERE k=?", k).toArray()[0];
  const n = (r && now - r.last < FAIL_LOCK_MS ? r.n : 0) + 1;
  A.sql.exec("INSERT OR REPLACE INTO ops_fail(k,n,until,last) VALUES(?,?,?,?)", k, n, n >= limit ? now + FAIL_LOCK_MS : 0, now);
}

async function login(A, req, ip) {
  const b = await req.json().catch(() => ({}));
  const name = clean(b.name, 24).toLowerCase(), pw = String(b.password ?? "").slice(0, 200);
  if (!name || !pw) return json({ error: "아이디와 비밀번호를 입력해 주세요" }, 400);
  const kIp = "ip:" + ip, kName = "name:" + name;
  const wait = Math.max(lockLeft(A, kIp), lockLeft(A, kName));
  if (wait) return json({ error: `로그인 실패가 많아 ${Math.ceil(wait / 60)}분 동안 잠겼어요`, wait }, 429);
  let who = null;
  if (name === "owner") {
    if (A.env.ADMIN_HASH && same(await sha256(pw), A.env.ADMIN_HASH)) who = { uid: "owner", name: "owner", role: "owner" };
  } else {
    const u = A.sql.exec("SELECT * FROM ops_user WHERE name=?", name).toArray()[0];
    const ok = u ? await checkPw(pw, u.pw) : (await pbkdf2(pw, new Uint8Array(16)), false);     // 없는 아이디도 같은 시간이 걸리게
    if (u && ok && !u.disabled) {
      who = { uid: "u" + u.id, name: u.name, role: u.role };
      A.sql.exec("UPDATE ops_user SET last_login=? WHERE id=?", Date.now(), u.id);
    }
  }
  if (!who) { failed(A, kIp, FAIL_MAX * 2); failed(A, kName, FAIL_MAX); audit(A, { name: name.slice(0, 24), role: "-" }, "login_fail", "", {}, ip); return json({ error: "아이디 또는 비밀번호가 맞지 않아요" }, 403); }
  A.sql.exec("DELETE FROM ops_fail WHERE k IN (?,?)", kIp, kName);
  A.sql.exec("DELETE FROM ops_sess WHERE exp<?", Date.now());
  const tok = rnd(32), exp = Date.now() + SESSION_MS;
  A.sql.exec("INSERT INTO ops_sess(h,uid,name,role,exp,created,ip) VALUES(?,?,?,?,?,?,?)", await sha256(tok), who.uid, who.name, who.role, exp, Date.now(), ip);
  audit(A, who, "login", "", {}, ip);
  return json({ ok: true, token: tok, name: who.name, role: who.role, role_ko: ROLE_KO[who.role], exp });
}

async function session(A, req) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.get("authorization") || "");
  if (!m) return null;
  const h = await sha256(m[1]);
  const s = A.sql.exec("SELECT * FROM ops_sess WHERE h=?", h).toArray()[0];
  if (!s || s.exp < Date.now()) return null;
  if (s.uid !== "owner") {                               // 운영자는 매번 지금 역할 · 정지 여부를 다시 확인
    const u = A.sql.exec("SELECT role, disabled FROM ops_user WHERE id=?", +s.uid.slice(1)).toArray()[0];
    if (!u || u.disabled) { A.sql.exec("DELETE FROM ops_sess WHERE h=?", h); return null; }
    s.role = u.role;
  }
  return { h, uid: s.uid, name: s.name, role: s.role, exp: s.exp };
}

// ───────────── 진입점 ─────────────
/** /ops/… 요청 처리 — ctx: accounts.js 의 도우미 {COINS, COIN_KO, nickBad, community} */
export async function opsFetch(A, req, url, ctx) {
  const p = url.pathname.replace(/^\/api\/ops/, "");
  const ip = req.headers.get("x-ip") || "0.0.0.0";
  try {
    if (p === "/login" && req.method === "POST") return await login(A, req, ip);
    const S = await session(A, req);
    if (!S) return json({ error: "로그인이 필요해요", relogin: true }, 401);
    const need = role => ROLE_RANK[S.role] >= ROLE_RANK[role];
    const deny = () => json({ error: `이 작업은 «${ROLE_KO[S.role]}» 권한으로는 할 수 없어요` }, 403);
    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
    const q = url.searchParams;

    if (p === "/me") return json({ name: S.name, role: S.role, role_ko: ROLE_KO[S.role], exp: S.exp, caps: COIN_CAP[S.role] || null, coins: ctx.COIN_KO });
    if (p === "/logout" && req.method === "POST") { A.sql.exec("DELETE FROM ops_sess WHERE h=?", S.h); audit(A, S, "logout", "", {}, ip); return json({ ok: true }); }

    // ── 조회 (조회 전용 이상) ──
    if (p === "/stats") return stats(A);
    if (p === "/users") return users(A, q);
    if (p === "/user") return userDetail(A, q.get("aid"), ctx, S, need);

    // ── 재화 지급 · 회수 (운영자 이상) ──
    if (p === "/coin" && req.method === "POST") return need("operator") ? coin(A, S, body, ctx, ip) : deny();
    if (p === "/suspend" && req.method === "POST") return need("operator") ? suspend(A, S, body, ip) : deny();
    if (p === "/unsuspend" && req.method === "POST") return need("operator") ? unsuspend(A, S, body, ip) : deny();
    if (p === "/nick" && req.method === "POST") return need("operator") ? nick(A, S, body, ctx, ip) : deny();
    // ── 계정 삭제 · 재가입 차단 (총관리자만 — 되돌릴 수 없어서) ──
    if (p === "/delete_account" && req.method === "POST") return need("owner") ? deleteAccount(A, S, body, ip) : deny();
    if (p === "/blocks" && req.method === "GET") return need("owner") ? json({ rows: A.sql.exec("SELECT id, provider, pid, reason, by, created, aid FROM ops_block ORDER BY id DESC LIMIT 200").toArray().map(r => ({ ...r, pid: "…" + String(r.pid).slice(-4) })) }) : deny();
    if (p === "/unblock" && req.method === "POST") return need("owner") ? unblock(A, S, body, ip) : deny();

    // ── 커뮤니티 (글 · 댓글 · 채팅 · 차단) — 커뮤니티 서버에 전달 ──
    if (p === "/community" && req.method === "GET") return need("viewer") ? ctx.community("GET", "/_ops/list?" + q.toString()) : deny();
    if (p === "/community" && req.method === "POST") {
      if (!need("operator")) return deny();
      const act = clean(body.action, 20);
      const r = await ctx.community("POST", "/_ops/act", { action: act, kind: clean(body.kind, 10), id: body.id | 0 });
      audit(A, S, "community:" + act, `${clean(body.kind, 10)}#${body.id | 0}`, {}, ip);
      return r;
    }

    // ── 감사 기록 (운영자 이상) ──
    if (p === "/audit") return need("operator") ? auditList(A, q, need("owner")) : deny();

    // ── 운영자 계정 관리 (총관리자만) ──
    if (p === "/operators" && req.method === "GET") return need("owner") ? operators(A) : deny();
    if (p === "/operators" && req.method === "POST") return need("owner") ? operatorSave(A, S, body, ip) : deny();

    if (ctx.extra) { const r = await ctx.extra(A, S, p, req, body, q, need, deny, ip); if (r) return r; }   // 우편 · 공지 (accounts.js 에서 연결)
    return json({ error: "없는 주소예요" }, 404);
  } catch (e) {
    return json({ error: "서버 오류: " + String(e.message || e).slice(0, 120) }, 500);
  }
}
export { audit, json, clean, ROLE_RANK, sha256, maskIp, COIN_CAP };

// ───────────── 조회 ─────────────
function stats(A) {
  const now = Date.now(), day = 86400e3, one = (sql, ...a) => A.sql.exec(sql, ...a).one().n;
  const w = A.sql.exec("SELECT COALESCE(SUM(crystal),0) c, COALESCE(SUM(sp_amber),0) s, COALESCE(SUM(enh_stone),0) e, COALESCE(SUM(awaken_stone),0) a, COALESCE(SUM(phoenix_feather),0) p FROM wallet").one();
  return json({
    accounts: one("SELECT COUNT(*) n FROM acct"), new_24h: one("SELECT COUNT(*) n FROM acct WHERE created>?", now - day),
    active_24h: one("SELECT COUNT(*) n FROM acct WHERE seen>?", now - day), active_7d: one("SELECT COUNT(*) n FROM acct WHERE seen>?", now - 7 * day),
    nicks: one("SELECT COUNT(*) n FROM nicks"), suspended: one("SELECT COUNT(*) n FROM suspend WHERE until=0 OR until>?", now),
    saves: one("SELECT COUNT(*) n FROM saves WHERE slot=0"), wallet_total: { crystal: w.c, sp_amber: w.s, enh_stone: w.e, awaken_stone: w.a, phoenix_feather: w.p },
    operators: one("SELECT COUNT(*) n FROM ops_user WHERE disabled=0"), now,
  });
}

function users(A, q) {
  const text = clean(q.get("q"), 30).toLowerCase(), page = Math.max(0, +q.get("page") || 0), per = 30;
  const where = text ? "WHERE instr(lower(COALESCE(n.nick,'')),?)>0 OR instr(a.aid,?)>0 OR instr(lower(COALESCE(a.name,'')),?)>0" : "";
  const args = text ? [text, text, text] : [];
  const sort = { seen: "a.seen DESC", created: "a.created DESC", crystal: "COALESCE(w.crystal,0) DESC" }[q.get("sort")] || "a.seen DESC";
  const rows = A.sql.exec(`SELECT a.aid, a.name, a.created, a.seen, n.nick, COALESCE(w.crystal,0) crystal, COALESCE(w.sp_amber,0) sp_amber,
      (SELECT meta FROM saves s WHERE s.aid=a.aid AND s.slot=0) meta, (SELECT GROUP_CONCAT(provider) FROM ident i WHERE i.aid=a.aid) providers,
      (SELECT 1 FROM suspend z WHERE z.aid=a.aid AND (z.until=0 OR z.until>${Date.now()})) susp
    FROM acct a LEFT JOIN nicks n ON n.aid=a.aid LEFT JOIN wallet w ON w.aid=a.aid ${where} ORDER BY ${sort} LIMIT ${per + 1} OFFSET ${page * per}`, ...args).toArray();
  const more = rows.length > per;
  return json({ users: rows.slice(0, per).map(r => {
    let m = {}; try { m = JSON.parse(r.meta || "{}"); } catch (e) { /* 깨진 meta */ }
    return { aid: r.aid, name: r.name, nick: r.nick, created: r.created, seen: r.seen, crystal: r.crystal, sp_amber: r.sp_amber,
      providers: r.providers ? r.providers.split(",") : [], suspended: !!r.susp, ver: m.ver || "", dinos: m.dinos | 0, power: m.power | 0 };
  }), page, more });
}

function userDetail(A, aid, ctx, S, need) {
  aid = clean(aid, 64);
  const a = A.sql.exec("SELECT aid, name, created, seen FROM acct WHERE aid=?", aid).toArray()[0];
  if (!a) return json({ error: "없는 계정이에요" }, 404);
  const nk = A.sql.exec("SELECT nick, created FROM nicks WHERE aid=?", aid).toArray()[0];
  const w = A.sql.exec("SELECT crystal, sp_amber, enh_stone, awaken_stone, phoenix_feather, migrated FROM wallet WHERE aid=?", aid).toArray()[0] || { crystal: 0, sp_amber: 0, enh_stone: 0, awaken_stone: 0, phoenix_feather: 0, migrated: 0 };
  const saves = A.sql.exec("SELECT slot, meta, created, LENGTH(data) size FROM saves WHERE aid=? ORDER BY slot", aid).toArray().map(s => {
    let m = {}; try { m = JSON.parse(s.meta || "{}"); } catch (e) { /* */ }
    return { slot: s.slot, created: s.created, size: s.size, ver: m.ver || "", player: m.player || "", dinos: m.dinos | 0, power: m.power | 0, pc: m.pc || "" };
  });
  const wlog = A.sql.exec("SELECT coin, delta, reason, created FROM wlog WHERE aid=? ORDER BY created DESC LIMIT 60", aid).toArray();
  const providers = A.sql.exec("SELECT provider, created FROM ident WHERE aid=?", aid).toArray();
  const sp = suspendedInfo(A, aid);
  const log = A.sql.exec("SELECT ts, who, action, detail FROM ops_audit WHERE target=? ORDER BY ts DESC LIMIT 30", aid).toArray();
  const out = { aid, name: a.name, created: a.created, seen: a.seen, nick: nk ? nk.nick : null, providers, wallet: w, saves, wlog, suspended: sp, audit: log };
  if (ctx.userExtra) ctx.userExtra(A, aid, out);
  return json(out);
}

// ───────────── 지급 · 회수 ─────────────
function coin(A, S, b, ctx, ip) {
  const aid = clean(b.aid, 64), c = clean(b.coin, 20), n = Math.trunc(+b.n), memo = clean(b.memo, 40);
  if (!ctx.COINS.includes(c)) return json({ error: "없는 재화예요" }, 400);
  if (!Number.isFinite(n) || n === 0) return json({ error: "수량을 확인해 주세요 (지급은 +, 회수는 −)" }, 400);
  if (!memo) return json({ error: "사유를 적어 주세요 (감사 기록에 남아요)" }, 400);
  const cap = (COIN_CAP[S.role] || {})[c] || 0;
  if (Math.abs(n) > cap) return json({ error: `«${ROLE_KO[S.role]}»는 한 번에 ${ctx.COIN_KO[c]} ${cap.toLocaleString()}개까지만 다룰 수 있어요` }, 403);
  if (!A.sql.exec("SELECT 1 FROM acct WHERE aid=?", aid).toArray().length) return json({ error: "없는 계정이에요" }, 404);
  A.sql.exec("INSERT OR IGNORE INTO wallet(aid) VALUES(?)", aid);
  const cur = A.sql.exec(`SELECT ${c} v FROM wallet WHERE aid=?`, aid).one().v | 0;
  const applied = n > 0 ? n : -Math.min(-n, cur);               // 회수는 0 밑으로 안 내려감 — 실제로 바뀐 만큼만 기록
  if (applied !== 0) {
    A.sql.exec(`UPDATE wallet SET ${c}=${c}+? WHERE aid=?`, applied, aid);
    A.sql.exec("INSERT INTO wlog(ref,aid,coin,delta,reason,created) VALUES(?,?,?,?,?,?)", "adm:" + rnd(10), aid, c, applied, (n > 0 ? "admin:지급:" : "admin:회수:") + memo.slice(0, 24), Date.now());
  }
  audit(A, S, n > 0 ? "coin_grant" : "coin_revoke", aid, { coin: c, asked: n, applied, before: cur, memo }, ip);
  return json({ ok: true, applied, asked: n, before: cur, after: cur + applied });
}

// ───────────── 제재 · 닉네임 ─────────────
async function suspend(A, S, b, ip) {
  const aid = clean(b.aid, 64), reason = clean(b.reason, 80), days = Math.max(0, Math.min(3650, Math.trunc(+b.days) || 0));
  if (!reason) return json({ error: "사유를 적어 주세요" }, 400);
  if (!A.sql.exec("SELECT 1 FROM acct WHERE aid=?", aid).toArray().length) return json({ error: "없는 계정이에요" }, 404);
  const until = days ? Date.now() + days * 86400e3 : 0;           // 0 = 기한 없음
  A.sql.exec("INSERT OR REPLACE INTO suspend(aid,until,reason,by,created) VALUES(?,?,?,?,?)", aid, until, reason, S.name, Date.now());
  audit(A, S, "suspend", aid, { days, reason }, ip);
  return json({ ok: true, until });
}
// 계정 삭제: 지갑 · 저장 · 닉네임 · 연동 · 제재 · 받은 우편을 지움. 입출금 기록(wlog)은 환불 · 분쟁 확인용으로 남겨 둠
//  · 제재 중인 계정이거나 «재가입 차단»을 켜면, 같은 스팀 · 구글 · 네이버 로그인으로 새 계정을 못 만들어요 (삭제로 제재를 피하는 길 막기)
function deleteAccount(A, S, b, ip) {
  const aid = clean(b.aid, 64), reason = clean(b.reason, 80);
  if (!reason) return json({ error: "사유를 적어 주세요" }, 400);
  const a = A.sql.exec("SELECT aid, name, created, seen FROM acct WHERE aid=?", aid).toArray()[0];
  if (!a) return json({ error: "없는 계정이에요" }, 404);
  if (clean(b.confirm, 64) !== aid) return json({ error: "확인을 위해 계정 번호를 그대로 입력해 주세요" }, 400);
  const nk = A.sql.exec("SELECT nick FROM nicks WHERE aid=?", aid).toArray()[0];
  const idents = A.sql.exec("SELECT provider, pid FROM ident WHERE aid=?", aid).toArray();
  const w = A.sql.exec("SELECT crystal, sp_amber, enh_stone, awaken_stone, phoenix_feather FROM wallet WHERE aid=?", aid).toArray()[0] || {};
  const nsave = A.sql.exec("SELECT COUNT(*) n FROM saves WHERE aid=?", aid).one().n;
  const sp = suspendedInfo(A, aid);
  const block = !!b.block || !!sp;
  const now = Date.now();
  if (block) for (const i of idents) A.sql.exec("INSERT OR IGNORE INTO ops_block(provider,pid,reason,by,created,aid) VALUES(?,?,?,?,?,?)", i.provider, i.pid, reason, S.name, now, aid);
  for (const t of ["ident", "saves", "wallet", "nicks", "suspend", "mail_claim"]) A.sql.exec(`DELETE FROM ${t} WHERE aid=?`, aid);
  A.sql.exec("DELETE FROM mail WHERE aid=?", aid);                       // 이 계정에게만 간 우편 (전체 우편은 그대로)
  A.sql.exec("DELETE FROM acct WHERE aid=?", aid);                       // 토큰이 같이 사라져서 게임은 바로 로그아웃돼요
  audit(A, S, "delete_account", aid, { name: a.name, nick: nk ? nk.nick : null, providers: idents.map(i => i.provider), created: a.created, seen: a.seen, wallet: w, saves: nsave, suspended: !!sp, blocked: block, reason }, ip);
  return json({ ok: true, blocked: block });
}
function unblock(A, S, b, ip) {
  const id = b.id | 0, r = A.sql.exec("SELECT provider, aid FROM ops_block WHERE id=?", id).toArray()[0];
  if (!r) return json({ error: "없는 차단이에요" }, 404);
  A.sql.exec("DELETE FROM ops_block WHERE id=?", id);
  audit(A, S, "unblock", r.aid || String(id), { provider: r.provider, memo: clean(b.reason, 80) }, ip);
  return json({ ok: true });
}
function unsuspend(A, S, b, ip) {
  const aid = clean(b.aid, 64);
  A.sql.exec("DELETE FROM suspend WHERE aid=?", aid);
  audit(A, S, "unsuspend", aid, { memo: clean(b.reason, 80) }, ip);
  return json({ ok: true });
}
function nick(A, S, b, ctx, ip) {
  const aid = clean(b.aid, 64), reason = clean(b.reason, 80);
  if (!reason) return json({ error: "사유를 적어 주세요" }, 400);
  const old = A.sql.exec("SELECT nick FROM nicks WHERE aid=?", aid).toArray()[0];
  if (b.nick === null || b.nick === "") {                           // 초기화 — 본인이 다시 정하게
    A.sql.exec("DELETE FROM nicks WHERE aid=?", aid);
    audit(A, S, "nick_reset", aid, { old: old ? old.nick : null, reason }, ip);
    return json({ ok: true, nick: null });
  }
  const nn = clean(b.nick, 12), bad = ctx.nickBad(nn);
  if (bad) return json({ error: bad }, 400);
  if (A.sql.exec("SELECT 1 FROM nicks WHERE low=? AND aid<>?", nn.toLowerCase(), aid).toArray().length) return json({ error: "이미 쓰는 닉네임이에요" }, 409);
  A.sql.exec("DELETE FROM nicks WHERE aid=?", aid);
  A.sql.exec("INSERT INTO nicks(low,aid,nick,created) VALUES(?,?,?,?)", nn.toLowerCase(), aid, nn, Date.now());
  audit(A, S, "nick_set", aid, { old: old ? old.nick : null, new: nn, reason }, ip);
  return json({ ok: true, nick: nn });
}

// ───────────── 감사 기록 · 운영자 계정 ─────────────
function auditList(A, q, seeIp) {
  const page = Math.max(0, +q.get("page") || 0), per = 50, who = clean(q.get("who"), 24), action = clean(q.get("action"), 30), target = clean(q.get("target"), 80);
  const cond = [], args = [];
  if (who) { cond.push("who=?"); args.push(who); }
  if (action) { cond.push("action LIKE ? ESCAPE '\\'"); args.push(action.replace(/[\\%_]/g, c => "\\" + c) + "%"); }   // 밑줄(_)이 들어간 작업 이름(coin_grant)도 그대로 찾기
  if (target) { cond.push("target=?"); args.push(target); }
  const rows = A.sql.exec(`SELECT id, ts, who, role, action, target, detail, ip FROM ops_audit ${cond.length ? "WHERE " + cond.join(" AND ") : ""} ORDER BY id DESC LIMIT ${per + 1} OFFSET ${page * per}`, ...args).toArray();
  return json({ rows: rows.slice(0, per).map(r => ({ ...r, ip: seeIp ? r.ip : maskIp(r.ip) })), page, more: rows.length > per });
}
function operators(A) {
  return json({ operators: A.sql.exec("SELECT id, name, role, disabled, created, last_login, by FROM ops_user ORDER BY id").toArray() });
}
async function operatorSave(A, S, b, ip) {
  const act = clean(b.action, 12);
  if (act === "create") {
    const name = clean(b.name, 24).toLowerCase(), role = clean(b.role, 10), pw = String(b.password ?? "");
    if (!NAME_RE.test(name) || name === "owner") return json({ error: "아이디는 영문 소문자 · 숫자 · _ 3~20글자 (owner 는 쓸 수 없어요)" }, 400);
    if (!["operator", "viewer"].includes(role)) return json({ error: "역할은 운영자 또는 조회 전용만 만들 수 있어요" }, 400);
    if (pw.length < 10 || pw.length > 100 || pw.toLowerCase().includes(name)) return json({ error: "비밀번호는 10글자 이상, 아이디가 들어가면 안 돼요" }, 400);
    if (A.sql.exec("SELECT 1 FROM ops_user WHERE name=?", name).toArray().length) return json({ error: "이미 있는 아이디예요" }, 409);
    A.sql.exec("INSERT INTO ops_user(name,pw,role,created,by) VALUES(?,?,?,?,?)", name, await hashPw(pw), role, Date.now(), S.name);
    audit(A, S, "operator_create", name, { role }, ip);
    return json({ ok: true });
  }
  const u = A.sql.exec("SELECT * FROM ops_user WHERE id=?", b.id | 0).toArray()[0];
  if (!u) return json({ error: "없는 운영자예요" }, 404);
  if (act === "role") {
    const role = clean(b.role, 10);
    if (!["operator", "viewer"].includes(role)) return json({ error: "역할이 올바르지 않아요" }, 400);
    A.sql.exec("UPDATE ops_user SET role=? WHERE id=?", role, u.id);
    audit(A, S, "operator_role", u.name, { from: u.role, to: role }, ip);
  } else if (act === "disable" || act === "enable") {
    A.sql.exec("UPDATE ops_user SET disabled=? WHERE id=?", act === "disable" ? 1 : 0, u.id);
    if (act === "disable") A.sql.exec("DELETE FROM ops_sess WHERE uid=?", "u" + u.id);
    audit(A, S, "operator_" + act, u.name, {}, ip);
  } else if (act === "password") {
    const pw = String(b.password ?? "");
    if (pw.length < 10 || pw.length > 100 || pw.toLowerCase().includes(u.name)) return json({ error: "비밀번호는 10글자 이상, 아이디가 들어가면 안 돼요" }, 400);
    A.sql.exec("UPDATE ops_user SET pw=? WHERE id=?", await hashPw(pw), u.id);
    A.sql.exec("DELETE FROM ops_sess WHERE uid=?", "u" + u.id);
    audit(A, S, "operator_password", u.name, {}, ip);
  } else if (act === "delete") {
    A.sql.exec("DELETE FROM ops_user WHERE id=?", u.id);
    A.sql.exec("DELETE FROM ops_sess WHERE uid=?", "u" + u.id);
    audit(A, S, "operator_delete", u.name, {}, ip);
  } else return json({ error: "알 수 없는 작업이에요" }, 400);
  return json({ ok: true });
}
