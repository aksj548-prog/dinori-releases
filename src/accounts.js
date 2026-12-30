// 다이노리 계정 연동 + 클라우드 저장
// · 스팀(OpenID — 키 없이 됨) · 구글 · 네이버(OAuth — Cloudflare 비밀값 GOOGLE_ID/GOOGLE_SECRET, NAVER_ID/NAVER_SECRET 필요)
// · 게임: 세션 번호를 만들어 브라우저로 /api/auth/start 를 열고 → /api/auth/poll 로 결과(계정 번호·토큰)를 받아감
// · 저장: /api/acct/save (게임이 zlib+base64 로 압축한 세이브) — 계정마다 최신 1개 + 직전 1개
import { DurableObject } from "cloudflare:workers";
import { opsInit, opsFetch, suspendedInfo, isBlocked, COIN_CAP, audit } from "./ops.js";
import { mailInit, mailOps, mailUserExtra, mailAcct, mailWelcome } from "./mail.js";   // 운영자 도구 (로그인 · 권한 · 감사 · 유저 조회 · 지급 · 제재)
import { tradeInit, tradeAcct, tradeOps, tradeErase } from "./trade.js";   // 교역소 (경매)

const json = (d, s = 200) => new Response(JSON.stringify(d), {
  status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
});
const hx = (v, n) => String(v || "").slice(0, n).replace(/[<>&"]/g, "");
const page = (title, msg, ok = true) => new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>다이노리 · ${title}</title><body style="font-family:sans-serif;background:#f4eedc;color:#333;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
<div style="background:#fffbee;border:2px solid ${ok ? "#3a6e4e" : "#b55"};border-radius:12px;padding:32px 40px;text-align:center;max-width:420px">
<h2 style="color:${ok ? "#3a6e4e" : "#b55"};margin-top:0">${title}</h2><p>${msg}</p><p style="color:#888;font-size:13px">이 창은 닫아도 돼요.</p></div></body>`,
  { status: ok ? 200 : 400, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
async function sha256(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
}
const rid = (n = 32) => [...crypto.getRandomValues(new Uint8Array(n))].map(x => x.toString(16).padStart(2, "0")).join("");
const PROV = { steam: "스팀", google: "구글", naver: "네이버" };
const SAVE_MAX = 1_900_000;          // 압축한 세이브 최대 약 1.9MB
const SAVE_GAP = 20;                  // 초 — 너무 자주 올리지 않게
// 유료 재화 지갑 — 결정(crystal) · 특수 호박(sp_amber)은 PC 세이브가 아니라 계정에 보관 (세이브를 고쳐도 늘지 않음)
// 상품 → 지급량 (게임 iap.PACKS 와 같게 유지)
const PACKS = {
  crystal_3: { crystal: 6 }, crystal_11: { crystal: 22 }, crystal_35: { crystal: 70 }, crystal_120: { crystal: 240 }, crystal_390: { crystal: 780 },   // 12/02 결정 값 5배 (지급량 1/5 · 가격 그대로)
  starter_pack: { crystal: 40, once: true },
  sp_amber_3: { sp_amber: 30 }, sp_amber_11: { sp_amber: 110 }, sp_amber_36: { sp_amber: 360 },   // 11/25 지급량 10배 (가격 그대로)
  enh_stone_5: { enh_stone: 50 }, enh_stone_16: { enh_stone: 160 }, enh_stone_55: { enh_stone: 550 },   // 지급량 10배 (가격 그대로)
  awaken_1: { awaken_stone: 1 }, phoenix_5: { phoenix_feather: 5 },      // 12/08 패시브 — 각성의 돌 1개 5,500원 · 봉황의 깃 5개 1,100원 (결제로만)
};
// 12/09 결제 검증 — 추가 기능 제품 ID → Microsoft Store ID (게임 제품 9NTSJZJK9D37 «다이노리 공룡 키우기»)
const MS_GAME = "9NTSJZJK9D37";
const STORE_IDS = {
  crystal_3: "9PJ6BVC7K6CV", crystal_11: "9N287S1V48T6", crystal_35: "9PG4TB8Z0X17", crystal_120: "9PJMXNPZQ4KM", crystal_390: "9PD7T83BJ86T",
  starter_pack: "9NQWG6FZ255G", sp_amber_3: "9P1M81C7KZ41", sp_amber_11: "9MVTWMDGBHF6", sp_amber_36: "9MTJXZ946GW2",
  enh_stone_5: "9NG3HP71HFVW", enh_stone_16: "9P6CHJTFGGXX", enh_stone_55: "9NKCG3J8LVZP", awaken_1: "9NTP4F5BDSV6", phoenix_5: "9PP6NV2KPPP5",
};
const MS_AUD = "https://onestore.microsoft.com", MS_AUD_KEY = "https://onestore.microsoft.com/b2b/keys/create/collections";
const COINS = ["crystal", "sp_amber", "enh_stone", "awaken_stone", "phoenix_feather"];
const COIN_KO = { crystal: "멸종 결정", sp_amber: "특수 호박", enh_stone: "강화석", awaken_stone: "각성의 돌", phoenix_feather: "봉황의 깃" };
// 대륙 원정 최종 난이도(멸종) 승리 → 멸종 결정 드랍 — 확률 · 하루 횟수 · 간격을 서버가 정해요 (게임 challenges.CONT_TOKEN_* 와 같게)
const DROP = { cont: { n: 3, chance: [0.2, 0.5], day: 10, gap: 40 } };
// v1.0.50 현장 근무 일지 유료 칸 (게임 economy.ATTEND_REWARDS 의 «paid» 칸과 같게) — 하루 1번 · 같은 칸은 27일 안에 다시 못 받음
//  28일마다 결정 9 · 특수 호박 30 · 강화석 40 를 넘게 받을 수 없어요 (날짜를 조작해도 최대치는 같음)
const ATTEND_PAID = {
  3: ["crystal", 3], 10: ["crystal", 3], 17: ["crystal", 3],
  5: ["sp_amber", 7], 12: ["sp_amber", 7], 19: ["sp_amber", 8], 26: ["sp_amber", 8],
  9: ["enh_stone", 10], 16: ["enh_stone", 10], 23: ["enh_stone", 10], 27: ["enh_stone", 10],
};
// 온라인 닉네임 — 계정마다 하나, 서로 겹치지 않게 (대소문자 구분 없이)
const NICK_RE = /^[가-힣A-Za-z0-9_]{2,10}$/;
const NICK_BAN = ["익명", "운영자", "관리자", "운영진", "다이노리", "admin", "gm", "dinori", "system", "시스템", "공식"];
function nickBad(n) {
  if (!NICK_RE.test(n)) return "닉네임은 한글 · 영문 · 숫자 · _ 로 2~10글자예요";
  if (/[ㄱ-ㅎㅏ-ㅣ]/.test(n)) return "자음 · 모음만 따로 쓸 수 없어요";
  const low = n.toLowerCase();
  if (NICK_BAN.some(w => low.includes(w))) return "쓸 수 없는 단어가 들어 있어요";
  return null;
}
const MIGRATE_CAP = { crystal: 3000, sp_amber: 300, enh_stone: 0, awaken_stone: 0, phoenix_feather: 0 };   // 강화석은 옮기지 않음 (게임에서 얻은 건 세이브에 그대로)     // 예전 세이브에서 옮겨 오는 양 상한 (고친 세이브 대비)

export class Accounts extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS acct(aid TEXT PRIMARY KEY, tokhash TEXT, name TEXT, created INTEGER, seen INTEGER);
      CREATE TABLE IF NOT EXISTS ident(provider TEXT, pid TEXT, aid TEXT, name TEXT, created INTEGER, PRIMARY KEY(provider, pid));
      CREATE TABLE IF NOT EXISTS sess(s TEXT PRIMARY KEY, created INTEGER, link_aid TEXT, result TEXT);
      CREATE TABLE IF NOT EXISTS saves(aid TEXT, slot INTEGER, data TEXT, meta TEXT, created INTEGER, PRIMARY KEY(aid, slot));
      CREATE INDEX IF NOT EXISTS ident_aid ON ident(aid);
      CREATE TABLE IF NOT EXISTS wallet(aid TEXT PRIMARY KEY, crystal INTEGER DEFAULT 0, sp_amber INTEGER DEFAULT 0, migrated INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS wlog(ref TEXT PRIMARY KEY, aid TEXT, coin TEXT, delta INTEGER, reason TEXT, created INTEGER);
      CREATE INDEX IF NOT EXISTS wlog_aid ON wlog(aid, created);
      CREATE TABLE IF NOT EXISTS nicks(low TEXT PRIMARY KEY, aid TEXT UNIQUE, nick TEXT, created INTEGER);
    `);
    try { this.sql.exec("ALTER TABLE wallet ADD COLUMN enh_stone INTEGER DEFAULT 0"); } catch (e) { /* 이미 있음 */ }
    for (const c of ["awaken_stone", "phoenix_feather"]) { try { this.sql.exec(`ALTER TABLE wallet ADD COLUMN ${c} INTEGER DEFAULT 0`); } catch (e) { /* 이미 있음 */ } }
    this.storage = ctx.storage;
    this.deleting = new Set();
    this.sql.exec("CREATE TABLE IF NOT EXISTS once_codes(code TEXT PRIMARY KEY)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS once_key(id INTEGER PRIMARY KEY, secret TEXT NOT NULL)");
    this.sql.exec("INSERT OR IGNORE INTO once_key VALUES(1, ?)", rid());
    this.last = new Map();
    opsInit(this);
    mailInit(this);
    tradeInit(this);
  }

  async fetch(req) {
    const url = new URL(req.url);
    const p = url.pathname.replace(/^\/api/, "");
    try {
      if (p.startsWith("/ops/")) return await opsFetch(this, req, url, this.opsCtx());
      if (p === "/auth/start") return this.start(url);
      let r;
      if ((r = p.match(/^\/auth\/cb\/(steam|google|naver)$/))) return this.callback(r[1], url, req);
      if (p === "/auth/poll") return this.poll(url);
      if (p === "/auth/test" && this.env.TEST_AUTH) {    // 로컬 시험 전용 (실서버엔 TEST_AUTH 없음)
        const s = url.searchParams.get("s"), ss = this.sql.exec("SELECT * FROM sess WHERE s=?", s).toArray()[0];
        return this.finish("steam", url.searchParams.get("pid"), "스팀", ss, s);
      }
      // Private lookup for online duel listings. Never infer identity from a saved nickname.
      if (url.hostname === "internal" && url.pathname === "/internal/pvp-profiles" && req.method === "POST") {
        const { aids } = await req.json();
        if (!Array.isArray(aids) || aids.length > 96) return json({error:"목록 크기 오류"}, 400);
        const profiles = [];
        if (aids.length) {
          const marks = aids.map(() => "?").join(",");
          const rows = this.sql.exec("SELECT n.aid,n.nick FROM nicks n JOIN acct a ON a.aid=n.aid WHERE n.aid IN (" + marks + ")", ...aids).toArray();
          for (const {aid, nick} of rows) {
            if (nick && !this.deleting.has(aid) && !suspendedInfo(this, aid)) profiles.push([aid, nick]);
          }
        }
        return json({profiles});
      }
      if (url.hostname === "internal" && url.pathname === "/internal/active" && req.method === "POST") {
        const {aids} = await req.json();
        return json({aids:aids.filter(id => id && !this.deleting.has(id) && this.sql.exec("SELECT 1 FROM acct WHERE aid=?", id).toArray().length)});
      }
      if (p === "/internal/credit" && req.method === "POST") {   // 다른 서버 코드(천하통일 리그 보상)만 부름 — 밖에서는 이 주소로 못 들어옴
        const b = await req.json().catch(() => ({}));
        const a = await this.auth(b);
        if (!a) return json({ error: "계정 정보가 맞지 않아요", relogin: true }, 401);
        return this.credit(a.aid, b.coin, b.n | 0, String(b.reason || "reward"), String(b.ref || ""));
      }
      if (p === "/internal/nick" && req.method === "POST") {     // 온라인 대결 서버가 닉네임을 물을 때
        const b = await req.json().catch(() => ({}));
        const a = await this.auth(b);
        if (!a) return json({ ok: false, nick: null });
        if (suspendedInfo(this, a.aid)) return json({ ok: false, nick: null, suspended: true });   // 운영자가 제재한 계정은 온라인 기능(대결 · 랭킹)을 못 써요
        const r = this.sql.exec("SELECT nick FROM nicks WHERE aid=?", a.aid).toArray()[0];
        return json({ ok: true, aid: a.aid, nick: r ? r.nick : null });
      }
      if (p === "/acct/ms_check") {   // 12/09 결제 검증 설정 확인 (비밀값·토큰은 내보내지 않고 성공 여부만)
        if (!this.msReady()) return json({ ready: false });
        const out = { ready: true };
        try { await this.msToken(MS_AUD); out.token = true; } catch (e) { out.token = false; out.err = String(e.message || e).slice(0, 80); }
        try { await this.msToken(MS_AUD_KEY); out.key_token = true; } catch (e) { out.key_token = false; }
        if (out.token) {
          try { const q = await this.msCall("query", { beneficiaries: [{ identityType: "b2b", identityValue: "x".repeat(60), localTicketReference: "check" }], productTypes: ["UnmanagedConsumable"] }); out.collections = q.status; }
          catch (e) { out.collections = "err"; }
        }
        return json(out);
      }
      if (p === "/auth/providers") return json({ steam: true, google: !!(this.env.GOOGLE_ID && this.env.GOOGLE_SECRET), naver: !!(this.env.NAVER_ID && this.env.NAVER_SECRET) });
      const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
      const a = await this.auth(req.method === "POST" ? body : Object.fromEntries(url.searchParams));
      if (!a) return json({ error: "계정 정보가 맞지 않아요 — 다시 연동해 주세요", relogin: true }, 401);
      this.sql.exec("UPDATE acct SET seen=? WHERE aid=?", Date.now(), a.aid);
      if (p === "/acct/me") return this.me(a);
      if (p === "/acct/save" && req.method === "POST") return this.putSave(a, body);
      if (p === "/acct/save" && req.method === "GET") return this.getSave(a, url);
      if (p === "/acct/unlink" && req.method === "POST") {
        const n = this.sql.exec("SELECT COUNT(*) n FROM ident WHERE aid=?", a.aid).one().n;
        if (n <= 1) return json({ error: "연동된 계정이 하나뿐이라 끊을 수 없어요 (계정 삭제를 쓰세요)" }, 400);
        const provider = String(body.provider || "");
        const id = this.sql.exec("SELECT pid FROM ident WHERE aid=? AND provider=?", a.aid, provider).toArray()[0];
        if (id) {
          const [code, wcode] = await Promise.all([this.onceCode("free", provider, id.pid), this.onceCode("welcome", provider, id.pid)]);
          this.assertActive(a.aid);
          if (this.sql.exec("SELECT COUNT(*) n FROM ident WHERE aid=?", a.aid).one().n <= 1)
            return json({error:"마지막 연동은 해제할 수 없어요"}, 400);
          if (this.sql.exec("SELECT 1 FROM wlog WHERE ref=?", "free_summon:" + a.aid).toArray().length)
            this.sql.exec("INSERT OR IGNORE INTO once_codes VALUES(?)", code);
          this.sql.exec("INSERT OR IGNORE INTO once_codes VALUES(?)", wcode);      // 끊은 로그인으로 새 계정을 만들어도 환영 우편은 안 나가요
          this.sql.exec("DELETE FROM ident WHERE aid=? AND provider=?", a.aid, provider);
        }
        return this.me(a);
      }
      if (p === "/acct/nick/check" && req.method === "GET") {
        const n = String(url.searchParams.get("nick") || "").trim(), bad = nickBad(n);
        if (bad) return json({ ok: false, error: bad });
        const r = this.sql.exec("SELECT aid FROM nicks WHERE low=?", n.toLowerCase()).toArray()[0];
        return json({ ok: !r || r.aid === a.aid, error: r && r.aid !== a.aid ? "이미 다른 연구원이 쓰는 닉네임이에요" : null });
      }
      if (p === "/acct/nick" && req.method === "POST") {
        const n = String(body.nick || "").trim(), bad = nickBad(n);
        if (bad) return json({ error: bad }, 400);
        const r = this.sql.exec("SELECT aid FROM nicks WHERE low=?", n.toLowerCase()).toArray()[0];
        if (r && r.aid !== a.aid) return json({ error: "이미 다른 연구원이 쓰는 닉네임이에요 — 다른 닉네임을 골라 주세요", taken: true }, 409);
        this.sql.exec("DELETE FROM nicks WHERE aid=?", a.aid);
        this.sql.exec("INSERT INTO nicks(low,aid,nick,created) VALUES(?,?,?,?)", n.toLowerCase(), a.aid, n, Date.now());
        return this.me(a);
      }
      if (p === "/acct/mail" || p === "/acct/mail/claim" || p === "/acct/mail/ack") return mailAcct(this, a.aid, p, body, COINS);   // 운영자가 보낸 우편함
      if (p.startsWith("/acct/trade/")) return tradeAcct(this, a.aid, p, req.method, body, url.searchParams, { suspended: id => !!suspendedInfo(this, id) });   // 교역소 (src/trade.js)
      if (p === "/acct/wallet" && req.method === "GET") return json(this.wallet(a.aid));
      if (p === "/acct/wallet/migrate" && req.method === "POST") return this.migrate(a.aid, body);
      if (p === "/acct/wallet/spend" && req.method === "POST") return this.spend(a.aid, body);
      if (p === "/acct/wallet/purchase" && req.method === "POST") return await this.purchase(a.aid, body);
      if (p === "/acct/wallet/ms_ticket" && req.method === "POST") return await this.msTicket(a.aid);
      if (p === "/acct/wallet/drop" && req.method === "POST") return this.drop(a.aid, body);
      if (p === "/acct/wallet/free" && req.method === "POST") return this.freeSummon(a.aid);
      if (p === "/acct/wallet/attend" && req.method === "POST") return this.attendPaid(a.aid, body);   // v1.0.50 현장 근무 일지 유료 칸   // v1.0.46 특수종 첫 소환 무료 (계정당 한 번)
      if (p === "/acct/delete" && req.method === "POST") {      // 계정 · 클라우드 저장 전부 삭제
        await this.eraseAccount(a.aid);
        return json({ ok: true });
      }
      return json({ error: "없는 주소예요" }, 404);
    } catch (e) {
      return json({ error: "서버 오류: " + String(e.message || e).slice(0, 120) }, 500);
    }
  }

  // 로그인 및 결제 중복 판별용. 탈퇴 후에는 원본 식별자, 시각, 계정 번호 없이 코드만 보관.
  async onceCode(...parts) {
    const enc = new TextEncoder();
    const secret = this.sql.exec("SELECT secret FROM once_key WHERE id=1").one().secret;
    const key = await crypto.subtle.importKey("raw", enc.encode(secret), {name:"HMAC", hash:"SHA-256"}, false, ["sign"]);
    const bytes = await crypto.subtle.sign("HMAC", key, enc.encode(JSON.stringify(parts)));
    return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
  }

  used(code) {
    return !!this.sql.exec("SELECT 1 FROM once_codes WHERE code=?", code).toArray().length;
  }

  // 새 계정 환영 우편 — 우편과 «이 로그인은 받았음» 코드가 함께 들어가거나 함께 빠져요.
  // 같은 로그인으로 탈퇴 뒤 다시 가입했거나 그 사이에 로그인을 끊은 적이 있으면(eraseAccount · unlink 가 코드를 남김) 안 보내요.
  // 어디서 막혀도 가입은 그대로 계속돼요.
  welcome(aid, wcode, now) {
    try {
      this.storage.transactionSync(() => {
        if (this.used(wcode)) return;
        if (mailWelcome(this, aid, now)) this.sql.exec("INSERT OR IGNORE INTO once_codes VALUES(?)", wcode);
      });
    } catch (e) { /* 환영 우편이 안 나가도 로그인은 계속 */ }
  }

  async eraseAccount(aid) {
    if (this.deleting.has(aid)) throw new Error("계정 삭제 처리 중이에요");
    this.deleting.add(aid);
    const sql = this.sql;
    try {
      const codes = [];
      const idents = sql.exec("SELECT provider,pid FROM ident WHERE aid=?", aid).toArray();
      for (const id of idents)                                                 // 환영 우편은 로그인마다 한 번 — 이 계정이 환영 우편을 받았든 아니든(전부터 있던 계정 포함) 지운 뒤 다시 가입해도 안 나가요
        codes.push(await this.onceCode("welcome", id.provider, id.pid));
      if (sql.exec("SELECT 1 FROM wlog WHERE ref=?", "free_summon:" + aid).toArray().length) {
        for (const id of idents)
          codes.push(await this.onceCode("free", id.provider, id.pid));
      }
      // 스토어 consume 재시도 시 같은 구매 건의 재지급도 방지.
      for (const row of sql.exec("SELECT ref FROM wlog WHERE aid=? AND reason LIKE 'buy:%'", aid).toArray())
        codes.push(await this.onceCode("purchase", row.ref));

      // 각 저장소의 삭제는 재시도 가능. 외부 저장소를 정리한 뒤 마지막에 로그인과 세이브를 함께 제거.
      const nick = sql.exec("SELECT nick FROM nicks WHERE aid=?", aid).toArray()[0]?.nick;
      for (const [ns, name] of [[this.env.COMMUNITY, "main"], [this.env.BRAWL, "lobby"]]) {
        const response = await ns.get(ns.idFromName(name)).fetch(new Request("https://internal/erase-account", {
          method: "POST", body: JSON.stringify({aid,nick})
        }));
        if (!response.ok || !(await response.json()).ok) throw new Error("일부 기록 삭제에 실패했어요. 다시 시도해 주세요");
      }
      this.storage.transactionSync(() => {
        for (const code of codes) sql.exec("INSERT OR IGNORE INTO once_codes VALUES(?)", code);
        sql.exec("DELETE FROM sess WHERE link_aid=? OR json_extract(result,'$.aid')=?", aid, aid);
        sql.exec("DELETE FROM mail_claim WHERE mid IN (SELECT id FROM mail WHERE aid=?)", aid);
        tradeErase(this, aid);          // 진행 중 경매 닫기 · 입찰금 환불 · 장부 정리 (지갑을 지우기 전에)
        for (const t of ["mail_claim", "mail", "suspend", "saves", "wallet", "wlog", "nicks", "ident", "acct"])
          sql.exec(`DELETE FROM ${t} WHERE aid=?`, aid);
        sql.exec("UPDATE ops_audit SET target='', detail='{}' WHERE target=? OR instr(detail,?)>0", aid, aid);
      });
      this.last.delete(aid);
    } finally {
      this.deleting.delete(aid);
    }
  }

  async auth(q) {
    const aid = String(q.aid || ""), tok = String(q.token || "");
    if (!aid || !tok) return null;
    const hash = await sha256(tok);
    const r = this.sql.exec("SELECT * FROM acct WHERE aid=?", aid).toArray()[0];
    if (this.deleting.has(aid)) throw new Error("계정 삭제를 처리하고 있어요");
    return r && r.tokhash === hash ? r : null;
  }

  // 게임이 연 브라우저 → 각 회사 로그인 화면으로
  async start(url) {
    const prov = url.searchParams.get("p"), s = url.searchParams.get("s") || "";
    if (!PROV[prov] || !/^[a-f0-9]{32,64}$/.test(s)) return page("잘못된 요청", "게임에서 다시 «계정 연동»을 눌러 주세요.", false);
    this.sql.exec("DELETE FROM sess WHERE created<?", Date.now() - 15 * 60e3);
    let link = null;
    const la = url.searchParams.get("aid"), lt = url.searchParams.get("token");
    // v1.0.46: 한 계정에는 로그인 방법 하나만 — 스팀 · 구글 · 네이버를 서로 묶지 않아요 (예전에 묶인 계정은 그대로 둠)
    if (la || lt) return page("연결할 수 없어요", "한 계정에는 로그인 방법 하나만 쓸 수 있어요. 다른 방법으로 로그인하면 따로 된 계정이 만들어져요.", false);
    this.sql.exec("INSERT OR REPLACE INTO sess(s,created,link_aid,result) VALUES(?,?,?,NULL)", s, Date.now(), link);
    const cb = `${url.origin}/api/auth/cb/${prov}`;
    if (prov === "steam") {
      const q = new URLSearchParams({
        "openid.ns": "http://specs.openid.net/auth/2.0", "openid.mode": "checkid_setup",
        "openid.return_to": `${cb}?s=${s}`, "openid.realm": url.origin,
        "openid.identity": "http://specs.openid.net/auth/2.0/identifier_select",
        "openid.claimed_id": "http://specs.openid.net/auth/2.0/identifier_select",
      });
      return Response.redirect("https://steamcommunity.com/openid/login?" + q, 302);
    }
    if (prov === "google") {
      if (!this.env.GOOGLE_ID) return page("준비 중", "구글 연동은 아직 준비 중이에요. 스팀으로 연동해 주세요.", false);
      const q = new URLSearchParams({ client_id: this.env.GOOGLE_ID, redirect_uri: cb, response_type: "code", scope: "openid", state: s, prompt: "select_account" });
      return Response.redirect("https://accounts.google.com/o/oauth2/v2/auth?" + q, 302);
    }
    if (!this.env.NAVER_ID) return page("준비 중", "네이버 연동은 아직 준비 중이에요. 스팀으로 연동해 주세요.", false);
    const q = new URLSearchParams({ response_type: "code", client_id: this.env.NAVER_ID, redirect_uri: cb, state: s });
    return Response.redirect("https://nid.naver.com/oauth2.0/authorize?" + q, 302);
  }

  // 각 회사에서 돌아옴 → 진짜인지 확인 → 계정 찾기/만들기 → 세션에 결과 남김
  async callback(prov, url) {
    const s = prov === "steam" ? url.searchParams.get("s") : url.searchParams.get("state");
    const ss = this.sql.exec("SELECT * FROM sess WHERE s=?", String(s || "")).toArray()[0];
    if (!ss || Date.now() - ss.created > 15 * 60e3) return page("시간이 지났어요", "게임에서 다시 «계정 연동»을 눌러 주세요.", false);
    let pid = null, pname = PROV[prov];
    if (prov === "steam") {
      const params = new URLSearchParams(url.search);
      params.delete("s");
      params.set("openid.mode", "check_authentication");
      const v = await fetch("https://steamcommunity.com/openid/login", { method: "POST", body: params, headers: { "content-type": "application/x-www-form-urlencoded" } });
      const txt = await v.text();
      const cid = url.searchParams.get("openid.claimed_id") || "";
      const m = cid.match(/^https:\/\/steamcommunity\.com\/openid\/id\/(\d{10,20})$/);
      if (!/is_valid\s*:\s*true/.test(txt) || !m) return page("확인 실패", "스팀 로그인을 확인하지 못했어요. 다시 해 주세요.", false);
      pid = m[1];
    } else if (prov === "google") {
      const code = url.searchParams.get("code");
      if (!code) return page("취소됨", "구글 로그인을 취소했어요.", false);
      const t = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code, client_id: this.env.GOOGLE_ID, client_secret: this.env.GOOGLE_SECRET, redirect_uri: `${url.origin}/api/auth/cb/google`, grant_type: "authorization_code" }),
      }).then(r => r.json());
      if (!t.id_token) return page("확인 실패", "구글 로그인을 확인하지 못했어요.", false);
      const claims = JSON.parse(atob(t.id_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));   // 구글에서 직접 받은 토큰
      if (claims.aud !== this.env.GOOGLE_ID || !claims.sub) return page("확인 실패", "구글 로그인을 확인하지 못했어요.", false);
      pid = claims.sub;
    } else {
      const code = url.searchParams.get("code");
      if (!code) return page("취소됨", "네이버 로그인을 취소했어요.", false);
      const t = await fetch("https://nid.naver.com/oauth2.0/token?" + new URLSearchParams({ grant_type: "authorization_code", client_id: this.env.NAVER_ID, client_secret: this.env.NAVER_SECRET, code, state: s })).then(r => r.json());
      if (!t.access_token) return page("확인 실패", `네이버 로그인을 확인하지 못했어요. (토큰: ${hx(t.error || "?", 40)} ${hx(t.error_description, 80)})`, false);
      const me = await fetch("https://openapi.naver.com/v1/nid/me", { headers: { authorization: "Bearer " + t.access_token } }).then(r => r.json());
      if (!me.response || !me.response.id) return page("확인 실패", `네이버 로그인을 확인하지 못했어요. (프로필: ${hx(me.resultcode || "?", 20)} ${hx(me.message, 80)})`, false);
      pid = me.response.id;
    }
    return this.finish(prov, pid, pname, ss, s);
  }

  async finish(prov, pid, pname, ss, s) {
    const token = rid(32);
    const [hash, code, wcode] = await Promise.all([sha256(token), this.onceCode("free", prov, String(pid)), this.onceCode("welcome", prov, String(pid))]);
    if (!ss || !this.sql.exec("SELECT 1 FROM sess WHERE s=? AND result IS NULL", s).toArray().length)
      return page("로그인 만료", "게임에서 다시 로그인해 주세요.", false);
    if (isBlocked(this, prov, pid)) return page("이용할 수 없어요", "이 로그인으로는 다이노리 계정을 만들거나 연결할 수 없어요. 문의가 필요하면 홈페이지 커뮤니티에 남겨 주세요.", false);
    const now = Date.now();
    const had = this.sql.exec("SELECT aid FROM ident WHERE provider=? AND pid=?", prov, pid).toArray()[0];
    let aid;
    if (this.deleting.has(had?.aid) || this.deleting.has(ss.link_aid))
      return page("계정 삭제 중", "잠시 후 다시 시도해 주세요.", false);
    if (ss.link_aid) {                                   // 다른 로그인 추가
      if (had && had.aid !== ss.link_aid) return page("이미 다른 계정", `이 ${PROV[prov]} 계정은 이미 다른 다이노리 계정에 연동돼 있어요.`, false);
      aid = ss.link_aid;
      if (!had) this.sql.exec("INSERT INTO ident(provider,pid,aid,name,created) VALUES(?,?,?,?,?)", prov, pid, aid, pname, now);
    } else if (had) {
      aid = had.aid;
    } else {
      aid = rid(8);
      this.sql.exec("INSERT INTO acct(aid,tokhash,name,created,seen) VALUES(?,?,?,?,?)", aid, "", pname, now, now);
      this.sql.exec("INSERT INTO ident(provider,pid,aid,name,created) VALUES(?,?,?,?,?)", prov, pid, aid, pname, now);
      this.welcome(aid, wcode, now);                   // 새 계정 환영 우편 (여기서만 · 실패해도 가입은 계속)
    }
    if (this.used(code))
      this.sql.exec("INSERT OR IGNORE INTO wlog(ref,aid,coin,delta,reason,created) VALUES(?,?,?,?,?,?)",
                    "free_summon:" + aid, aid, "crystal", 0, "free_summon", now);
    this.sql.exec("UPDATE acct SET tokhash=?, seen=? WHERE aid=?", hash, now, aid);
    this.sql.exec("UPDATE sess SET result=? WHERE s=?", JSON.stringify({ aid, token, provider: prov, created: !had && !ss.link_aid }), s);
    return page("연동 완료!", `${PROV[prov]} 계정으로 다이노리에 연결했어요. 게임으로 돌아가 주세요.`);
  }

  poll(url) {
    const s = String(url.searchParams.get("s") || "");
    const ss = this.sql.exec("SELECT * FROM sess WHERE s=?", s).toArray()[0];
    if (!ss) return json({ error: "없는 세션이에요", gone: true }, 404);
    if (!ss.result) return json({ wait: true });
    this.sql.exec("DELETE FROM sess WHERE s=?", s);       // 한 번만 받아감
    return json({ ok: true, ...JSON.parse(ss.result) });
  }

  me(a) {
    const ids = this.sql.exec("SELECT provider, created FROM ident WHERE aid=?", a.aid).toArray();
    const sv = this.sql.exec("SELECT slot, meta, created, LENGTH(data) n FROM saves WHERE aid=? ORDER BY slot", a.aid).toArray()
      .map(x => ({ slot: x.slot, meta: JSON.parse(x.meta || "{}"), created: x.created, size: x.n }));
    const nk = this.sql.exec("SELECT nick FROM nicks WHERE aid=?", a.aid).toArray()[0];
    const sp = suspendedInfo(this, a.aid);
    return json({ accountStorage: 1, aid: a.aid, providers: ids.map(x => x.provider), saves: sv, nick: nk ? nk.nick : null, suspended: sp ? { until: sp.until, reason: sp.reason } : null });
  }

  // 운영자 도구가 쓰는 도우미 (순환 import 를 피해 여기서 넘겨 줌)
  opsCtx() {
    return {
      COINS, COIN_KO, nickBad,
      userExtra: mailUserExtra,
      extra: async (A, S, p, req, body, q, need, deny, ip) => tradeOps(A, S, p, req, body, q, need, deny, ip, { json, audit }) || mailOps(A, S, p, req, body, q, need, deny, ip, { COINS, COIN_KO }, COIN_CAP),      community: async (method, path, body) => {                      // 커뮤니티 서버(글 · 댓글 · 채팅 · 차단) — 이 호출만 x-ops-internal 을 달 수 있음 (밖에서 오는 요청은 worker.js 가 이 머리글을 지움)
        const stub = this.env.COMMUNITY.get(this.env.COMMUNITY.idFromName("main"));
        return await stub.fetch(new Request("https://internal/api" + path, { method, headers: { "x-ops-internal": "1", "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }));
      },
    };
  }

  putSave(a, body) {
    const now = Date.now() / 1000, last = this.last.get(a.aid) || 0;
    const cur = this.sql.exec("SELECT * FROM saves WHERE aid=? AND slot=0", a.aid).toArray()[0];
    if (cur && cur.data === body.data) return json({ok:true, created:cur.created, size:cur.data.length});
    if (body.initial === true && cur) return json({error:"이미 계정 저장이 있어요. 다시 로그인해 주세요"}, 409);
    const gap = body.final === true ? 1 : SAVE_GAP;
    const retry = Math.ceil(gap - (now - last));
    if (retry > 0) return json({error: retry + "초 뒤에 다시 저장해 주세요", retryAfter:retry}, 429);
    const data = String(body.data || "");
    if (!data || data.length > SAVE_MAX || !/^[A-Za-z0-9+/=]+$/.test(data)) return json({ error: "세이브가 비었거나 너무 커요" }, 400);
    const meta = { ver: String(body.ver || "").slice(0, 16), player: String(body.player || "").slice(0, 24), dinos: body.dinos | 0, power: body.power | 0, pc: String(body.pc || "").slice(0, 24) };
    this.last.set(a.aid, now);
    if (cur) this.sql.exec("INSERT OR REPLACE INTO saves(aid,slot,data,meta,created) VALUES(?,1,?,?,?)", a.aid, cur.data, cur.meta, cur.created);   // 직전 판 보관
    this.sql.exec("INSERT OR REPLACE INTO saves(aid,slot,data,meta,created) VALUES(?,0,?,?,?)", a.aid, data, JSON.stringify(meta), Date.now());
    return json({ ok: true, created: Date.now(), size: data.length });
  }

  // ── 지갑 ──
  wallet(aid) {
    this.sql.exec("INSERT OR IGNORE INTO wallet(aid) VALUES(?)", aid);
    const w = this.sql.exec("SELECT crystal, sp_amber, enh_stone, awaken_stone, phoenix_feather, migrated FROM wallet WHERE aid=?", aid).one();
    const once = this.sql.exec("SELECT ref FROM wlog WHERE aid=? AND reason LIKE 'buy:%'", aid).toArray()
      .map(x => x.ref.split(":")[1]).filter(pid => PACKS[pid] && PACKS[pid].once);
    const freeUsed = this.sql.exec("SELECT 1 FROM wlog WHERE ref=?", "free_summon:" + aid).toArray().length > 0;
    return { crystal: w.crystal, sp_amber: w.sp_amber, enh_stone: w.enh_stone | 0, awaken_stone: w.awaken_stone | 0, phoenix_feather: w.phoenix_feather | 0,
      migrated: !!w.migrated, bought_once: [...new Set(once)], free_used: freeUsed };
  }

  attendPaid(aid, body) {
    const day = body.day | 0, ref = String(body.ref || ""), pz = ATTEND_PAID[day];
    if (!pz || !/^[a-f0-9]{16,64}$/.test(ref)) return json({ error: "잘못된 요청" }, 400);
    if (this.sql.exec("SELECT 1 FROM wlog WHERE ref=?", `attend:${aid}:${day}:${ref}`).toArray().length) return json({ ok: true, again: true, n: 0, ...this.wallet(aid) });
    const now = Date.now(), kst = 9 * 3600000;
    const dayStart = Math.floor((now + kst) / 86400000) * 86400000 - kst;          // 한국 시간 오늘 0시
    if (this.sql.exec("SELECT 1 FROM wlog WHERE aid=? AND reason='attend' AND created>=?", aid, dayStart).toArray().length)
      return json({ ok: true, n: 0, why: "today", ...this.wallet(aid) });
    if (this.sql.exec("SELECT 1 FROM wlog WHERE aid=? AND reason='attend' AND ref LIKE ? AND created>?", aid, `attend:${aid}:${day}:%`, now - 27 * 86400000).toArray().length)
      return json({ ok: true, n: 0, why: "again", ...this.wallet(aid) });
    const [coin, n] = pz;
    this.wallet(aid);
    this.sql.exec(`UPDATE wallet SET ${coin}=${coin}+? WHERE aid=?`, n, aid);
    this.sql.exec("INSERT INTO wlog(ref,aid,coin,delta,reason,created) VALUES(?,?,?,?,?,?)", `attend:${aid}:${day}:${ref}`, aid, coin, n, "attend", now);
    return json({ ok: true, coin, n, ...this.wallet(aid) });
  }

  freeSummon(aid) {             // v1.0.46 특수종 첫 소환 1회 무료 — 계정마다 한 번 (기록이 있으면 거절)
    const ref = "free_summon:" + aid;
    if (this.sql.exec("SELECT 1 FROM wlog WHERE ref=?", ref).toArray().length)
      return json({ error: "특수종 첫 무료 소환은 계정당 한 번만 받을 수 있어요", used: true, ...this.wallet(aid) }, 409);
    this.wallet(aid);
    this.sql.exec("INSERT INTO wlog(ref,aid,coin,delta,reason,created) VALUES(?,?,?,?,?,?)", ref, aid, "crystal", 0, "free_summon", Date.now());
    return json({ ok: true, ...this.wallet(aid) });
  }

  credit(aid, coin, n, reason, ref) {
    if (!COINS.includes(coin) || n <= 0 || n > 100000) return json({ error: "잘못된 지급" }, 400);
    if (ref && this.sql.exec("SELECT 1 FROM wlog WHERE ref=?", ref).toArray().length) return json({ ok: true, again: true, ...this.wallet(aid) });
    this.wallet(aid);
    this.sql.exec(`UPDATE wallet SET ${coin}=${coin}+? WHERE aid=?`, n, aid);
    this.sql.exec("INSERT INTO wlog(ref,aid,coin,delta,reason,created) VALUES(?,?,?,?,?,?)", ref || rid(12), aid, coin, n, reason.slice(0, 40), Date.now());
    return json({ ok: true, ...this.wallet(aid) });
  }

  migrate(aid, body) {          // 예전(PC 세이브)에 있던 결정 · 특수 호박을 계정으로 한 번만 옮김
    const w = this.wallet(aid);
    if (w.migrated) return json({ ok: true, again: true, moved: { crystal: 0, sp_amber: 0 }, ...w });
    const moved = {};
    for (const c of COINS) {
      const n = Math.max(0, Math.min(MIGRATE_CAP[c], body[c] | 0));
      moved[c] = n;
      if (n) {
        this.sql.exec(`UPDATE wallet SET ${c}=${c}+? WHERE aid=?`, n, aid);
        this.sql.exec("INSERT INTO wlog(ref,aid,coin,delta,reason,created) VALUES(?,?,?,?,?,?)", rid(12), aid, c, n, "migrate", Date.now());
      }
    }
    this.sql.exec("UPDATE wallet SET migrated=1 WHERE aid=?", aid);
    return json({ ok: true, moved, ...this.wallet(aid) });
  }

  spend(aid, body) {            // 소환 · 특수종 DNA 조합 — 서버에서 먼저 빼고, 성공하면 게임이 결과를 만듦
    const coin = String(body.coin || ""), n = body.n | 0, ref = String(body.ref || "");
    if (!COINS.includes(coin) || n <= 0 || n > 10000 || !/^[a-f0-9]{16,64}$/.test(ref)) return json({ error: "잘못된 요청" }, 400);
    if (this.sql.exec("SELECT 1 FROM wlog WHERE ref=?", ref).toArray().length) return json({ ok: true, again: true, ...this.wallet(aid) });   // 같은 요청 다시 (통신 끊김 뒤)
    const w = this.wallet(aid);
    if (w[coin] < n) return json({ error: `${COIN_KO[coin]}이(가) 모자라요`, short: true, ...w }, 409);
    this.sql.exec(`UPDATE wallet SET ${coin}=${coin}-? WHERE aid=? AND ${coin}>=?`, n, aid, n);
    this.sql.exec("INSERT INTO wlog(ref,aid,coin,delta,reason,created) VALUES(?,?,?,?,?,?)", ref, aid, coin, -n, String(body.reason || "spend").slice(0, 40), Date.now());
    return json({ ok: true, ...this.wallet(aid) });
  }

  drop(aid, body) {             // 대륙 원정 «멸종» 난이도 승리 — 서버가 확률을 굴려 결정을 줌 (하루 횟수 · 간격 제한)
    const src = String(body.src || ""), cfg = DROP[src], ref = String(body.ref || "");
    if (!cfg || !/^[a-f0-9]{16,64}$/.test(ref)) return json({ error: "잘못된 요청" }, 400);
    if (this.sql.exec("SELECT 1 FROM wlog WHERE ref=?", "drop:" + ref).toArray().length) return json({ ok: true, again: true, n: 0, ...this.wallet(aid) });
    const now = Date.now();
    const rows = this.sql.exec("SELECT created, delta FROM wlog WHERE aid=? AND reason=? AND created>? ORDER BY created DESC", aid, "drop:" + src, now - 86400000).toArray();
    const last = rows.length ? rows[0].created : 0;
    const won = rows.filter(r => r.delta > 0).length;
    let n = 0, why = null;
    if (won >= cfg.day) why = "day";
    else if (now - last < cfg.gap * 1000) why = "gap";
    else if (Math.random() < cfg.chance[body.boss ? 1 : 0]) n = cfg.n;
    this.wallet(aid);
    if (n) this.sql.exec("UPDATE wallet SET crystal=crystal+? WHERE aid=?", n, aid);
    if (!why) this.sql.exec("INSERT INTO wlog(ref,aid,coin,delta,reason,created) VALUES(?,?,?,?,?,?)", "drop:" + ref, aid, "crystal", n, "drop:" + src, now);
    return json({ ok: true, n, why, left: Math.max(0, cfg.day - won - (n ? 1 : 0)), ...this.wallet(aid) });
  }

  // ── 12/09 Microsoft Store 결제 검증 ──
  // 비밀 값(wrangler secret): MS_TENANT_ID · MS_CLIENT_ID · MS_CLIENT_SECRET — Entra ID 앱 (파트너 센터 › 제품 컬렉션 및 구입에 연결)
  msReady() { return !!(this.env.MS_TENANT_ID && this.env.MS_CLIENT_ID && this.env.MS_CLIENT_SECRET); }

  async msToken(resource) {
    this.msTok = this.msTok || {};
    const c = this.msTok[resource];
    if (c && c.exp > Date.now() + 120000) return c.tok;
    const r = await fetch(`https://login.microsoftonline.com/${this.env.MS_TENANT_ID}/oauth2/token`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: this.env.MS_CLIENT_ID, client_secret: this.env.MS_CLIENT_SECRET, resource }),
    }).then(x => x.json());
    if (!r.access_token) throw new Error("ms token: " + (r.error || "?"));
    this.msTok[resource] = { tok: r.access_token, exp: Date.now() + (Number(r.expires_in) || 3000) * 1000 };
    return r.access_token;
  }

  async msTicket(aid) {          // 게임이 StoreContext.GetCustomerCollectionsIdAsync 에 넘길 표 (사용자 키 만들기용 · 서버용 토큰은 절대 안 내보냄)
    if (!this.msReady()) return json({ error: "결제 확인 준비 중이에요" }, 503);
    try { return json({ ticket: await this.msToken(MS_AUD_KEY), uid: aid }); }
    catch (e) { return json({ error: "결제 서버와 연결하지 못했어요" }, 502); }
  }

  async msCall(path, body) {
    const tok = await this.msToken(MS_AUD);
    const r = await fetch("https://collections.mp.microsoft.com/v6.0/collections/" + path, {
      method: "POST", headers: { authorization: "Bearer " + tok, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const txt = await r.text();
    let j = {}; try { j = txt ? JSON.parse(txt) : {}; } catch (e) { j = {}; }
    return { status: r.status, body: j };
  }

  grantPack(aid, pid, ref) {
    const pk = PACKS[pid];
    if (this.sql.exec("SELECT 1 FROM wlog WHERE ref=?", ref).toArray().length) return false;   // 12/10 LIKE 는 스토어 거래 번호가 길어 «pattern too complex» → 첫 줄 ref 는 늘 그대로라 같음 비교
    if (pk.once && this.wallet(aid).bought_once.includes(pid)) return false;
    this.wallet(aid);
    let i = 0;
    for (const c of COINS) {
      if (!pk[c]) continue;
      this.sql.exec(`UPDATE wallet SET ${c}=${c}+? WHERE aid=?`, pk[c], aid);
      this.sql.exec("INSERT INTO wlog(ref,aid,coin,delta,reason,created) VALUES(?,?,?,?,?,?)", i++ ? `${ref}:${c}` : ref, aid, c, pk[c], `buy:${pid}`, Date.now());
    }
    return true;
  }

  assertActive(aid) {
    if (this.deleting.has(aid) || !this.sql.exec("SELECT 1 FROM acct WHERE aid=?", aid).toArray().length)
      throw new Error("삭제된 계정이에요");
  }

  async purchase(aid, body) {    // 스토어 결제 지급 — 서버가 Microsoft Store 에 실제 구매를 확인하고, 지급 뒤 «사용 완료»(consume) 보고
    const pid = String(body.pid || ""), key = String(body.key || "");
    const pk = PACKS[pid], sid = STORE_IDS[pid];
    if (!pk || !sid) return json({ error: "잘못된 구매 정보" }, 400);
    if (!this.msReady()) {
      if (this.env.IAP_TRUST !== "1") return json({ error: "결제 확인 준비 중이에요 — 결제는 아직 열리지 않았어요" }, 503);
      return this.purchaseTrust(aid, body);      // 로컬 시험용 (실서버엔 IAP_TRUST 없음)
    }
    if (key.length < 40) return json({ error: "스토어 사용자 확인 정보가 없어요", need_key: true }, 400);
    const ben = { identityType: "b2b", identityValue: key, localTicketReference: aid };
    let q;
    try { q = await this.msCall("query", { beneficiaries: [ben], productTypes: ["UnmanagedConsumable"], parentProductId: MS_GAME, validityType: "Valid", maxPageSize: 100 }); }
    catch (e) { return json({ error: "결제 서버와 연결하지 못했어요 — 잠시 뒤 다시 지급돼요" }, 502); }
    if (q.status === 401 || q.status === 403) return json({ error: "스토어 사용자 확인이 만료됐어요", need_key: true }, 400);
    if (q.status !== 200) return json({ error: "결제 확인에 실패했어요 — 잠시 뒤 다시 지급돼요" }, 502);
    this.assertActive(aid);
    const items = (q.body.items || []).filter(it => it.productId === sid && it.status === "Active");
    if (!items.length) {
      const done = this.sql.exec("SELECT 1 FROM wlog WHERE aid=? AND reason=? LIMIT 1", aid, `buy:${pid}`).toArray().length;
      return done ? json({ ok: true, again: true, ...this.wallet(aid) }) : json({ error: "스토어에서 이 구매를 찾지 못했어요" }, 404);
    }
    let n = 0, again = 0;
    for (const it of items) {                     // 지급 먼저 기록(ref = 스토어 거래 번호) → 그다음 consume (실패해도 ref 가 있어 두 번 지급 안 됨)
      const ref = `buy:${pid}:${it.transactionId}`;
      const paid = this.used(await this.onceCode("purchase", ref));
      this.assertActive(aid);
      if (!paid && this.grantPack(aid, pid, ref)) n++; else again++;
      try {
        const c = await this.msCall("consume", { beneficiary: ben, itemId: it.itemId, trackingId: it.transactionId });
        if (c.status !== 200) console.log("consume", pid, c.status, JSON.stringify(c.body).slice(0, 200));
      } catch (e) { console.log("consume err", String(e)); }
    }
    this.assertActive(aid);
    return json({ ok: true, n, again: n === 0, consumed: true, ...this.wallet(aid) });
  }

  async purchaseTrust(aid, body) {     // 예전 방식(검증 없음) — IAP_TRUST=1 로컬 시험에서만
    const pid = String(body.pid || ""), tx = String(body.tx || "");
    const pk = PACKS[pid];
    if (!pk || !/^[a-f0-9]{16,64}$/.test(tx)) return json({ error: "잘못된 구매 정보" }, 400);
    const ref = `buy:${pid}:${tx}`;
    const paid = this.used(await this.onceCode("purchase", ref));
    this.assertActive(aid);
    if (paid) return json({ok:true, again:true, ...this.wallet(aid)});
    if (this.sql.exec("SELECT 1 FROM wlog WHERE ref=?", ref).toArray().length) return json({ ok: true, again: true, ...this.wallet(aid) });
    if (pk.once && this.wallet(aid).bought_once.includes(pid)) return json({ ok: true, again: true, once_used: true, ...this.wallet(aid) });
    this.wallet(aid);
    let i = 0;
    for (const c of COINS) {
      if (!pk[c]) continue;
      this.sql.exec(`UPDATE wallet SET ${c}=${c}+? WHERE aid=?`, pk[c], aid);
      this.sql.exec("INSERT INTO wlog(ref,aid,coin,delta,reason,created) VALUES(?,?,?,?,?,?)", i++ ? `${ref}:${c}` : ref, aid, c, pk[c], `buy:${pid}`, Date.now());
    }
    return json({ ok: true, ...this.wallet(aid) });
  }

  getSave(a, url) {
    const slot = url.searchParams.get("slot") === "1" ? 1 : 0;
    const r = this.sql.exec("SELECT data, meta, created FROM saves WHERE aid=? AND slot=?", a.aid, slot).toArray()[0];
    if (!r) return json({ error: "클라우드에 저장된 게 없어요" }, 404);
    return json({ data: r.data, meta: JSON.parse(r.meta || "{}"), created: r.created });
  }
}
