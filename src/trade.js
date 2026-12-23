// 다이노리 교역소 (경매) — 계정 서버(Accounts)와 같은 저장소 안에서 돌아요
//  · 교역소는 둘로 나뉘어요: «일반 교역소»(일반 공룡 · 암모나이트/호박) · «특수종 교역소»(특수종 · 교역 화패)
//    교역 화패(hwa)는 현금으로 못 사요 — 신생대 탐험에서 얻거나 암모나이트 · 호박으로만 사요 (설계안 §14-5). 결정 · 특수 호박은 교역소에 안 들어와요
//  · 입찰금 · 대금 · 공룡 소유권이 같은 SQLite 안에서 한꺼번에 바뀌어서, 중간에 멈춰도 한쪽만 바뀌지 않아요
//  · 공룡은 서버 장부(trade_dino)에 올라간 것만 팔 수 있고, 팔린 공룡은 소유자가 바뀌어서 옛 세이브로 되돌려도 다시 못 팔아요
//  · 마감 정산은 «지연 정산» — 누가 교역소를 부르는 순간 마감 지난 경매를 전부 정산해요 (알람 없이도 결과는 같아요)
import { KINDS, cleanSnap, recommend, isSpecial, isGear, tradePower, DEFAULT_RATE } from "./trade_value.js";

const DAY = 86400e3, HOUR = 3600e3, KST = 9 * HOUR;
export const TRADE_VER = 1;                       // 클라이언트와 맞춰야 하는 교역 프로토콜 번호
const LOCAL = ["ammo", "amber", "hwa"];            // 교역 지갑(trade_wallet)에 들어 있는 통화 전부
const COIN_KO = { ammo: "암모나이트", amber: "호박", hwa: "교역 화패" };
const ORD_COINS = ["ammo", "amber"], SP_COINS = ["hwa"];
const DEF_CFG = {
  on: 1, sp_on: 1, fee_pct: 5, hold_days: 0, elig_days: 0, elig_days_sp: 0, max_open: 50, max_day: 100,
  dep_ammo: 200000, dep_amber: 200, sp_floor: 0, resale_hours: 0, inc_pct: 5, ext_min: 5, ext_max: 6,
  buy_ammo: 1 / 30, buy_amber: 1 / 5, buy_cap: 20000,               // 화패 구입: 암모나이트 30개 → 화패 1 · 호박 5개 → 화패 1 · 하루 구입 상한(화패)
  exp_day: 10, exp_chance: 0.3, exp_min: 3000, exp_max: 10000, exp_gap: 20,   // 신생대 탐험: 하루 입장 10회 · 클리어당 화패 드랍 확률/수량 · 입장 뒤 최소 클리어 시간(초)
  ceno_k: 6, ceno_base: 30, ceno_rate: 1.2, ceno_lost: 180,         // 신생대 탐험 RPG(1.0.70): 점수×맵 계수×6 = 화패 · 처치 수 상한 = 30 + 초×1.2 · 보고가 이만큼(초) 끊기면 서버가 마지막 보고로 정산
  rate: DEFAULT_RATE,
};
const CENO_MAPK = [0, 1.0, 1.25, 1.55, 1.9, 2.3];                    // 맵 1~5 보상 계수 (클라이언트 ceno_data.MAPS 와 같아야 해요)
const CENO_KEYS = ["ks", "km", "kl", "es", "em", "el"];
const rid = (n = 10) => [...crypto.getRandomValues(new Uint8Array(n))].map(x => x.toString(16).padStart(2, "0")).join("");
const J = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const err = (m, s = 400, extra = {}) => J({ error: m, ...extra }, s);
const REF_RE = /^[a-f0-9]{16,64}$/;

export function tradeInit(A) {
  A.sql.exec(`
    CREATE TABLE IF NOT EXISTS trade_cfg(k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE IF NOT EXISTS trade_wallet(aid TEXT PRIMARY KEY, ammo INTEGER DEFAULT 0, amber INTEGER DEFAULT 0, hwa INTEGER DEFAULT 0, dep_day INTEGER DEFAULT 0, dep_ammo INTEGER DEFAULT 0, dep_amber INTEGER DEFAULT 0, buy_day INTEGER DEFAULT 0, buy_n INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS trade_explore(id INTEGER PRIMARY KEY AUTOINCREMENT, aid TEXT, day INTEGER, entered INTEGER, cleared INTEGER DEFAULT 0, hwa INTEGER DEFAULT 0);
    CREATE INDEX IF NOT EXISTS trade_x_aid ON trade_explore(aid, day);
    CREATE TABLE IF NOT EXISTS trade_ceno(id INTEGER PRIMARY KEY AUTOINCREMENT, aid TEXT, day INTEGER, map INTEGER, entered INTEGER, last_beat INTEGER, sec INTEGER DEFAULT 0,
      ks INTEGER DEFAULT 0, km INTEGER DEFAULT 0, kl INTEGER DEFAULT 0, es INTEGER DEFAULT 0, em INTEGER DEFAULT 0, el INTEGER DEFAULT 0,
      state TEXT DEFAULT 'open', hwa INTEGER DEFAULT 0, score INTEGER DEFAULT 0, auto INTEGER DEFAULT 0, closed INTEGER);
    CREATE INDEX IF NOT EXISTS trade_c_aid ON trade_ceno(aid, day);
    CREATE INDEX IF NOT EXISTS trade_c_open ON trade_ceno(state, last_beat);
    CREATE TABLE IF NOT EXISTS tlog(ref TEXT PRIMARY KEY, aid TEXT, coin TEXT, delta INTEGER, reason TEXT, created INTEGER);
    CREATE INDEX IF NOT EXISTS tlog_aid ON tlog(aid, created);
    CREATE TABLE IF NOT EXISTS trade_dino(uid TEXT PRIMARY KEY, aid TEXT, snap TEXT, state TEXT, trades INTEGER DEFAULT 0, tradable INTEGER DEFAULT 0, created INTEGER, updated INTEGER);
    CREATE INDEX IF NOT EXISTS trade_dino_aid ON trade_dino(aid, state);
    CREATE TABLE IF NOT EXISTS trade_lid(aid TEXT, lid INTEGER, uid TEXT, PRIMARY KEY(aid, lid));
    CREATE TABLE IF NOT EXISTS trade_auction(id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, seller TEXT, coin TEXT, special INTEGER, kind TEXT, start INTEGER, buyout INTEGER, cur INTEGER, bidder TEXT, bids INTEGER DEFAULT 0, created INTEGER, ends INTEGER, ext INTEGER DEFAULT 0, state TEXT, fee INTEGER DEFAULT 0, rec INTEGER, power INTEGER, flag INTEGER DEFAULT 0, closed INTEGER);
    CREATE INDEX IF NOT EXISTS trade_a_open ON trade_auction(state, ends);
    CREATE INDEX IF NOT EXISTS trade_a_seller ON trade_auction(seller, state);
    CREATE INDEX IF NOT EXISTS trade_a_bidder ON trade_auction(bidder, state);
    CREATE TABLE IF NOT EXISTS trade_pending(id INTEGER PRIMARY KEY AUTOINCREMENT, aid TEXT, coin TEXT, n INTEGER, release INTEGER, auction INTEGER, frozen INTEGER DEFAULT 0);
    CREATE INDEX IF NOT EXISTS trade_p_aid ON trade_pending(aid);
    CREATE TABLE IF NOT EXISTS trade_req(ref TEXT PRIMARY KEY, res TEXT, created INTEGER);
    CREATE TABLE IF NOT EXISTS trade_ban(aid TEXT PRIMARY KEY, reason TEXT, created INTEGER);
  `);
}

// ───────────── 설정 ─────────────
export function tradeCfg(A) {
  const c = { ...DEF_CFG, rate: { ...DEF_CFG.rate } };
  for (const r of A.sql.exec("SELECT k,v FROM trade_cfg").toArray()) {
    try { const v = JSON.parse(r.v); if (r.k === "rate") Object.assign(c.rate, v); else if (r.k in DEF_CFG) c[r.k] = v; } catch (e) { /* 깨진 값은 무시 */ }
  }
  return c;
}
const CFG_RANGE = { on: [0, 1], sp_on: [0, 1], fee_pct: [0, 30], hold_days: [0, 30], elig_days: [0, 60], elig_days_sp: [0, 60], max_open: [1, 50], max_day: [1, 100], dep_ammo: [0, 1e7], dep_amber: [0, 1e5], sp_floor: [0, 2], resale_hours: [0, 720], inc_pct: [1, 50], ext_min: [0, 30], ext_max: [0, 20],
  buy_ammo: [0.01, 1000], buy_amber: [0.01, 1e5], buy_cap: [0, 1e9], exp_day: [0, 100], exp_chance: [0, 1], exp_min: [1, 1e7], exp_max: [1, 1e7], exp_gap: [0, 600], ceno_k: [0, 1000], ceno_base: [0, 1e4], ceno_rate: [0, 100], ceno_lost: [30, 3600] };
/** 운영 도구가 설정을 바꿈 — 범위 밖이면 거절 */
export function tradeCfgSet(A, key, val) {
  if (key === "rate") {
    const o = {};
    for (const c of LOCAL) { const v = +(val && val[c]); if (val && c in val) { if (!(v > 0 && v < 1e6)) return "환산비가 올바르지 않아요"; o[c] = v; } }
    A.sql.exec("INSERT OR REPLACE INTO trade_cfg VALUES('rate',?)", JSON.stringify({ ...JSON.parse(A.sql.exec("SELECT v FROM trade_cfg WHERE k='rate'").toArray()[0]?.v || "{}"), ...o }));
    return null;
  }
  const rg = CFG_RANGE[key]; if (!rg) return "없는 설정이에요";
  const v = +val; if (!Number.isFinite(v) || v < rg[0] || v > rg[1]) return `${key} 는 ${rg[0]}~${rg[1]} 사이여야 해요`;
  A.sql.exec("INSERT OR REPLACE INTO trade_cfg VALUES(?,?)", key, JSON.stringify(v));
  return null;
}

// ───────────── 재화 ─────────────
// 암모나이트 · 호박 · 교역 화패 = 교역 지갑(trade_wallet, 로그는 tlog) — 계정 지갑(결정 · 특수 호박)은 건드리지 않아요
function tw(A, aid) { A.sql.exec("INSERT OR IGNORE INTO trade_wallet(aid) VALUES(?)", aid); return A.sql.exec("SELECT * FROM trade_wallet WHERE aid=?", aid).one(); }
function bal(A, aid, coin) { return tw(A, aid)[coin] | 0; }
/** 같은 ref 로 두 번 부르면 두 번째는 아무것도 안 해요 (true = 반영됨) */
function move(A, aid, coin, delta, ref, reason) {
  if (!delta) return true;
  if (!LOCAL.includes(coin)) throw new Error("없는 통화");
  if (A.sql.exec("SELECT 1 FROM tlog WHERE ref=?", ref).toArray().length) return false;
  tw(A, aid); A.sql.exec(`UPDATE trade_wallet SET ${coin}=${coin}+? WHERE aid=?`, delta, aid);
  A.sql.exec("INSERT INTO tlog(ref,aid,coin,delta,reason,created) VALUES(?,?,?,?,?,?)", ref, aid, coin, delta, reason, Date.now());
  return true;
}
const view = (A, aid) => {
  const t = tw(A, aid);
  return { ammo: t.ammo | 0, amber: t.amber | 0, hwa: t.hwa | 0 };
};

// ───────────── 자격 ─────────────
function eligible(A, aid, cfg, sp, ctx) {
  if (!cfg.on) return "교역소가 잠시 닫혀 있어요";
  if (sp && !cfg.sp_on) return "특수종 교역소가 잠시 닫혀 있어요";
  if (ctx.suspended(aid)) return "제재 중인 계정은 교역소를 쓸 수 없어요";
  if (A.sql.exec("SELECT 1 FROM trade_ban WHERE aid=?", aid).toArray().length) return "이 계정은 교역이 정지됐어요";
  const ac = A.sql.exec("SELECT created FROM acct WHERE aid=?", aid).toArray()[0];
  const days = sp ? cfg.elig_days_sp : cfg.elig_days;
  if (!ac || Date.now() - ac.created < days * DAY) return `계정을 연동한 지 ${days}일이 지나야 교역소를 쓸 수 있어요`;
  if (!A.sql.exec("SELECT 1 FROM nicks WHERE aid=?", aid).toArray().length) return "닉네임을 먼저 정해 주세요";
  return null;
}
const coinFor = (special, coin) => (special ? SP_COINS : ORD_COINS).includes(coin);
const kstDayStart = now => Math.floor((now + KST) / DAY) * DAY - KST;

// ───────────── 정산 ─────────────
/** 마감 지난 경매 정산 + 보류 대금 풀기 — 모든 교역 요청 앞에서 불러요 */
export function tradeSweep(A, now = Date.now()) {
  const due = A.sql.exec("SELECT id FROM trade_auction WHERE state='open' AND ends<=? ORDER BY ends LIMIT 200", now).toArray();
  for (const { id } of due) A.storage.transactionSync(() => settle(A, id, now));
  for (const p of A.sql.exec("SELECT id,aid,coin,n FROM trade_pending WHERE release<=? AND frozen=0 LIMIT 200", now).toArray())
    A.storage.transactionSync(() => {
      if (A.sql.exec("DELETE FROM trade_pending WHERE id=? AND frozen=0", p.id).rowsWritten) move(A, p.aid, p.coin, p.n, `tpay:${p.id}`, "trade_release");
    });
  A.sql.exec("DELETE FROM trade_req WHERE created<?", now - 2 * DAY);
  // 신생대 탐험 RPG: 보고가 끊긴 입장 기록은 마지막 보고 기준으로 서버가 정산 (게임을 껐거나 통신이 끊긴 경우)
  const lost = tradeCfg(A).ceno_lost * 1000;
  for (const r of A.sql.exec("SELECT * FROM trade_ceno WHERE state='open' AND last_beat<? LIMIT 100", now - lost).toArray())
    A.storage.transactionSync(() => cenoSettle(A, r, now, 1));
}

function settle(A, id, now, cfg = tradeCfg(A)) {
  const a = A.sql.exec("SELECT * FROM trade_auction WHERE id=? AND state='open'", id).toArray()[0];
  if (!a) return;
  if (a.bidder) {
    const fee = Math.floor(a.cur * cfg.fee_pct / 100), net = a.cur - fee;       // 낙찰가는 입찰 때 이미 구매자에게서 빠져 있어요
    if (a.coin === "hwa") {                                                      // 특수종 대금(화패)은 보류 (위조 대비) — 소환 기록보다 특수종이 많은 계정은 30일 (운영자가 그 안에 얼릴 수 있어요)
      if (net > 0) A.sql.exec("INSERT INTO trade_pending(aid,coin,n,release,auction,frozen) VALUES(?,?,?,?,?,0)", a.seller, a.coin, net, now + (a.flag ? Math.max(cfg.hold_days, 30) : cfg.hold_days) * DAY, id);
    } else move(A, a.seller, a.coin, net, `ts:${id}`, "trade_sale");
    A.sql.exec("UPDATE trade_dino SET aid=?, state='claim', trades=trades+1, tradable=?, updated=? WHERE uid=?", a.bidder, now + cfg.resale_hours * HOUR, now, a.uid);
    A.sql.exec("UPDATE trade_auction SET state='sold', fee=?, closed=? WHERE id=?", fee, now, id);
  } else {                                                                       // 유찰 — 공룡은 판매자에게 돌아가요 (수령 대기)
    A.sql.exec("UPDATE trade_dino SET state='claim', updated=? WHERE uid=?", now, a.uid);
    A.sql.exec("UPDATE trade_auction SET state='unsold', closed=? WHERE id=?", now, id);
  }
}

/** 열린 경매를 닫고 입찰금 돌려줌 (판매자 취소 · 운영자 강제 종료 · 계정 삭제) — 공룡은 판매자에게 */
export function cancelAuction(A, id, now, why) {
  const a = A.sql.exec("SELECT * FROM trade_auction WHERE id=? AND state='open'", id).toArray()[0];
  if (!a) return false;
  if (a.bidder) move(A, a.bidder, a.coin, a.cur, `tr:${id}:x`, "trade_refund");
  A.sql.exec("UPDATE trade_dino SET state='claim', updated=? WHERE uid=?", now, a.uid);
  A.sql.exec("UPDATE trade_auction SET state=?, closed=?, bidder=NULL WHERE id=?", why, now, id);
  return true;
}

// ───────────── 공룡 장부 ─────────────
const snapOf = r => JSON.parse(r.snap);
const stateRow = r => ({ uid: r.uid, state: r.state, trades: r.trades, snap: snapOf(r) });

// ───────────── 요청 처리 ─────────────
/** /acct/trade/* — ctx: { suspended(aid) } */
export function tradeAcct(A, aid, p, method, body, q, ctx) {
  const op = p.replace(/^\/acct\/trade\/?/, "");
  if (A.deleting && A.deleting.has(aid)) return err("계정 삭제 처리 중이에요", 409);
  const now = Date.now();
  tradeSweep(A, now);
  const cfg = tradeCfg(A);
  if (op === "info") return J({ ver: TRADE_VER, on: !!cfg.on, sp_on: !!cfg.sp_on, fee_pct: cfg.fee_pct, hold_days: cfg.hold_days, inc_pct: cfg.inc_pct, rate: cfg.rate, max_open: cfg.max_open, max_day: cfg.max_day, dep_ammo: cfg.dep_ammo, dep_amber: cfg.dep_amber,
    buy: { ammo: cfg.buy_ammo, amber: cfg.buy_amber, cap: cfg.buy_cap, used: buyUsed(A, aid, Date.now()) }, explore: { day: cfg.exp_day, left: Math.max(0, cfg.exp_day - exploreToday(A, aid, Date.now()) - cenoToday(A, aid, Date.now())) }, wallet: view(A, aid) });
  if (method === "GET") {
    if (op === "browse") return browse(A, q, now);
    if (op === "auction") return auctionView(A, q.get("id") | 0, aid, now);
    if (op === "mine") return mine(A, aid, now);
    if (op === "claims") return J({ claims: A.sql.exec("SELECT * FROM trade_dino WHERE aid=? AND state='claim' ORDER BY updated", aid).toArray().map(stateRow) });
    if (op === "ledger") return J({ owned: A.sql.exec("SELECT uid,state FROM trade_dino WHERE aid=?", aid).toArray(),
      // 이 계정이 올린 적 있는 «게임 안 공룡 번호» — 옛 세이브에 남은 복제본을 게임이 지우는 데 써요 (mine: 지금도 내 공룡인가)
      lids: A.sql.exec("SELECT l.lid, l.uid, d.state, d.aid=? AS mine, json_extract(d.snap,'$.kind') AS kind FROM trade_lid l JOIN trade_dino d ON d.uid=l.uid WHERE l.aid=?", aid, aid).toArray().map(r => ({ ...r, mine: !!r.mine })) });
    return err("없는 주소예요", 404);
  }
  if (method !== "POST") return err("없는 주소예요", 404);
  if (op === "ack") {            // 클라이언트가 공룡을 세이브에 넣고 알려줌 — 그때 서버가 «수령 완료»로 바꿈
    const uid = String(body.uid || "");
    A.sql.exec("UPDATE trade_dino SET state='own', updated=? WHERE uid=? AND aid=? AND state='claim'", now, uid, aid);
    return J({ ok: true });
  }
  if (op === "ceno_beat") return cenoBeat(A, aid, body, cfg, now);          // 진행 보고 — 가볍고 되풀이해도 안전해서 ref 없이 받아요
  // 아래는 전부 쓰기 — 같은 ref 로 다시 오면 처음 결과를 그대로 돌려줘요 (통신 끊김 뒤 재시도)
  const ref = String(body.ref || "");
  if (!REF_RE.test(ref)) return err("잘못된 요청이에요");
  const key = `${aid}:${op}:${ref}`;
  const done = A.sql.exec("SELECT res FROM trade_req WHERE ref=?", key).toArray()[0];
  if (done) return J({ ...JSON.parse(done.res), again: true });
  let out;
  try { A.storage.transactionSync(() => { out = write(A, aid, op, body, cfg, now, ctx); if (out && !out.error && out.status !== 409) A.sql.exec("INSERT OR IGNORE INTO trade_req VALUES(?,?,?)", key, JSON.stringify(out.res), now); }); }
  catch (e) { return err("교역 처리 중 오류가 났어요 — 다시 시도해 주세요", 500); }
  if (!out) return err("없는 주소예요", 404);
  if (out.error) return err(out.error, out.status || 400, out.extra || {});
  return J(out.res);
}
const E = (error, status = 400, extra) => ({ error, status, extra });
const OK = res => ({ res: { ok: true, ...res } });

function write(A, aid, op, body, cfg, now, ctx) {
  if (op === "deposit" || op === "withdraw") {
    const coin = String(body.coin || ""), n = Math.trunc(+body.n);
    if (!ORD_COINS.includes(coin) || !(n > 0) || n > 1e7) return E("잘못된 요청이에요");
    const bad = eligible(A, aid, cfg, false, ctx); if (bad && op === "deposit") return E(bad, 403);
    const w = tw(A, aid), ref = String(body.ref);
    if (op === "deposit") {                                                     // 로컬 → 서버: 하루 한도 (위조 재화 피해 제한)
      const day = kstDayStart(now), used = w.dep_day === day ? w["dep_" + coin] : 0, cap = cfg["dep_" + coin];
      if (used + n > cap) return E(`하루에 ${COIN_KO[coin]}를 ${cap.toLocaleString("en-US")}개까지만 맡길 수 있어요`, 409, { left: Math.max(0, cap - used) });
      if (w.dep_day !== day) A.sql.exec("UPDATE trade_wallet SET dep_day=?, dep_ammo=0, dep_amber=0 WHERE aid=?", day, aid);
      A.sql.exec(`UPDATE trade_wallet SET dep_${coin}=dep_${coin}+? WHERE aid=?`, n, aid);
      move(A, aid, coin, n, `td:${aid}:${ref}`, "trade_deposit");
    } else {
      if (bal(A, aid, coin) < n) return E(`${COIN_KO[coin]}이(가) 모자라요`, 409);
      move(A, aid, coin, -n, `tw:${aid}:${ref}`, "trade_withdraw");
    }
    return OK({ coin, n, wallet: view(A, aid) });
  }
  if (op === "buy") {                                                           // 교역 화패 구입: 암모나이트 · 호박으로만 (현금 구입 없음 · 되팔기/환전 없음)
    const coin = String(body.coin || ""), n = Math.trunc(+body.n);
    if (!ORD_COINS.includes(coin) || !(n > 0) || n > 1e9) return E("잘못된 요청이에요");
    const bad = eligible(A, aid, cfg, true, ctx); if (bad) return E(bad, 403);
    const hwa = Math.floor(n * cfg["buy_" + coin] + 1e-9), used = buyUsed(A, aid, now);
    if (hwa < 1) return E("너무 적어요");
    if (used + hwa > cfg.buy_cap) return E(`하루에 교역 화패를 ${cfg.buy_cap.toLocaleString("en-US")}까지만 살 수 있어요`, 409, { left: Math.max(0, cfg.buy_cap - used) });
    const w = tw(A, aid), day = kstDayStart(now);
    A.sql.exec("UPDATE trade_wallet SET buy_day=?, buy_n=? WHERE aid=?", day, (w.buy_day === day ? w.buy_n : 0) + hwa, aid);
    move(A, aid, "hwa", hwa, `tbuy:${aid}:${body.ref}`, "trade_buy");
    return OK({ coin, n, hwa, wallet: view(A, aid) });
  }
  if (op === "explore_enter" || op === "explore_clear") return explore(A, aid, op, body, cfg, now, ctx);
  if (op === "ceno_enter" || op === "ceno_clear") return ceno(A, aid, op, body, cfg, now, ctx);
  if (op === "list") return listDino(A, aid, body, cfg, now, ctx);
  if (op === "bid" || op === "buyout") return bid(A, aid, body, cfg, now, ctx, op === "buyout");
  if (op === "cancel") {
    const a = A.sql.exec("SELECT * FROM trade_auction WHERE id=? AND seller=? AND state='open'", body.id | 0, aid).toArray()[0];
    if (!a) return E("취소할 수 있는 경매가 아니에요", 404);
    if (a.bidder) return E("입찰이 있는 경매는 마감까지 거둘 수 없어요", 409);
    cancelAuction(A, a.id, now, "cancelled");
    return OK({ id: a.id });
  }
  if (op === "evaluate") {
    const c = cleanSnap(body.snap); if (c.error) return E(c.error);
    const sp = isSpecial(c.snap.kind), coins = sp ? SP_COINS : ORD_COINS;
    const prices = {}; let base = null;
    for (const coin of coins) { const r = recommend(c.snap, coin, cfg); prices[coin] = r.price; base = base || r; }
    return OK({ special: sp, power: base.p, v: base.v, parts: base.parts, coins, prices, open: !sp || !!cfg.sp_on });
  }
  return null;
}

const buyUsed = (A, aid, now) => { const w = tw(A, aid); return w.buy_day === kstDayStart(now) ? w.buy_n | 0 : 0; };
const cenoToday = (A, aid, now) => A.sql.exec("SELECT COUNT(*) n FROM trade_ceno WHERE aid=? AND day=?", aid, kstDayStart(now)).one().n;
const exploreToday = (A, aid, now) => A.sql.exec("SELECT COUNT(*) n FROM trade_explore WHERE aid=? AND day=?", aid, kstDayStart(now)).one().n;

/** 신생대 탐험 — 특수종만 입장 · 하루 입장 제한 · 입장 1번에 드랍 굴림 1번 (서버가 굴려서 세이브를 고쳐도 못 늘려요) */
function explore(A, aid, op, body, cfg, now, ctx) {
  if (op === "explore_enter") {
    const bad = eligible(A, aid, cfg, true, ctx); if (bad) return E(bad, 403);
    const kinds = Array.isArray(body.kinds) ? body.kinds.slice(0, 12) : [];
    if (!kinds.length || !kinds.every(k => typeof k === "string" && isSpecial(k))) return E("특수종만 입장할 수 있어요");
    const used = exploreToday(A, aid, now) + cenoToday(A, aid, now);
    if (used >= cfg.exp_day) return E(`신생대 탐험은 하루 ${cfg.exp_day}번만 들어갈 수 있어요`, 409, { left: 0 });
    const id = A.sql.exec("INSERT INTO trade_explore(aid,day,entered) VALUES(?,?,?) RETURNING id", aid, kstDayStart(now), now).one().id;
    return OK({ entry: id, left: cfg.exp_day - used - 1 });
  }
  const row = A.sql.exec("SELECT * FROM trade_explore WHERE id=? AND aid=?", body.entry | 0, aid).toArray()[0];
  if (!row) return E("입장 기록이 없어요", 404);
  if (row.cleared) return OK({ n: row.hwa, again: true, wallet: view(A, aid) });
  if (now - row.entered > 2 * HOUR) return E("입장한 지 너무 오래됐어요", 409);
  if (now - row.entered < cfg.exp_gap * 1000) return E("클리어가 너무 빨라요", 409);
  const n = Math.random() < cfg.exp_chance ? cfg.exp_min + Math.floor(Math.random() * (cfg.exp_max - cfg.exp_min + 1)) : 0;
  A.sql.exec("UPDATE trade_explore SET cleared=?, hwa=? WHERE id=?", now, n, row.id);
  if (n) move(A, aid, "hwa", n, `tx:${row.id}`, "trade_explore");
  return OK({ n, wallet: view(A, aid) });
}

function listDino(A, aid, body, cfg, now, ctx) {
  const c = cleanSnap(body.snap); if (c.error) return E(c.error);
  const snap = c.snap, sp = isSpecial(snap.kind), coin = String(body.coin || "");
  if (!coinFor(sp, coin)) return E(sp ? "특수종은 멸종 결정 · 특수 호박으로만 팔 수 있어요" : "일반 공룡은 암모나이트 · 호박으로만 팔 수 있어요");
  const bad = eligible(A, aid, cfg, sp, ctx); if (bad) return E(bad, 403);
  const hours = Math.trunc(+body.hours || 24); if (![12, 24, 48].includes(hours)) return E("기간은 12 · 24 · 48시간이에요");
  if (A.sql.exec("SELECT COUNT(*) n FROM trade_auction WHERE seller=? AND state='open'", aid).one().n >= cfg.max_open) return E(`동시에 ${cfg.max_open}건까지 올릴 수 있어요`, 409);
  if (A.sql.exec("SELECT COUNT(*) n FROM trade_auction WHERE seller=? AND created>=?", aid, kstDayStart(now)).one().n >= cfg.max_day) return E(`하루에 ${cfg.max_day}건까지 올릴 수 있어요`, 409);
  // 장부: 이미 올라 있는 공룡(tid)이면 내 것이어야 하고, 처음이면 서버가 번호를 달아 올려요
  //  tid 가 없으면 게임 안 공룡 번호(lid)로 «이 계정의 이 공룡»을 한 번만 올려요 — 통신이 끊겨 다시 올려도 복제되지 않아요
  let uid = String(body.tid || ""), lid = Math.trunc(+body.lid);
  if (!uid) {
    const g = isGear(snap.kind);                                              // 장신구는 번호가 10억 + 장신구 번호 (공룡 번호와 겹치지 않게)
    if (!(g ? lid > 1e9 && lid <= 2e9 : lid >= 1 && lid <= 1e9)) return E(g ? "장신구 번호가 필요해요" : "공룡 번호가 필요해요");
    uid = A.sql.exec("SELECT uid FROM trade_lid WHERE aid=? AND lid=?", aid, lid).toArray()[0]?.uid || "";
  }
  let row = uid ? A.sql.exec("SELECT * FROM trade_dino WHERE uid=?", uid).toArray()[0] : null;
  if (uid && !row) return E("장부에 없는 공룡이에요", 404, { stale: true });
  if (row) {
    if (row.aid !== aid) return E("내 공룡이 아니에요 (이미 팔렸거나 옛 세이브예요)", 409, { stale: true });
    if (row.state !== "own") return E(row.state === "listed" ? "이미 경매에 올라가 있어요" : "수령 대기 중인 공룡이에요", 409);
    if (row.tradable > now) return E("산 공룡은 잠시 뒤에 다시 팔 수 있어요", 409, { wait: Math.ceil((row.tradable - now) / 60000) });
    const old = snapOf(row);
    if (isGear(snap.kind) ? (old.kind !== snap.kind || old.src !== snap.src || old.bonus !== snap.bonus || old.mul !== snap.mul || snap.plus < old.plus)
        : (old.kind !== snap.kind || snap.level < old.level || snap.brk < old.brk)) return E("장부와 맞지 않는 공룡이에요", 409);
  }
  const rec = recommend(snap, coin, cfg), start = Math.trunc(+body.start), MAXP = 1e9;   // 가격 제한은 두지 않고 정수 범위만 지켜요 (위조 방지 외 제한 없음)
  if (!(start >= 1 && start <= MAXP)) return E(`시작가는 1 ~ ${MAXP.toLocaleString("en-US")} 사이여야 해요`, 409, { lo: 1, hi: MAXP, rec: rec.price });
  let buyout = null;
  if (body.buyout !== undefined && body.buyout !== null && body.buyout !== "") {
    buyout = Math.trunc(+body.buyout);
    if (!(buyout > start && buyout <= MAXP)) return E("즉시구매가는 시작가보다 높아야 해요", 409, { bmin: start + 1, bmax: MAXP });
  }
  let flag = 0;                                                                 // 소환 기록보다 특수종이 많으면 대금을 운영자가 확인할 때까지 보류
  if (sp) {
    const spent = A.sql.exec("SELECT COALESCE(-SUM(delta),0) n FROM wlog WHERE aid=? AND coin='crystal' AND reason LIKE 'summon%'", aid).one().n;
    const dna = A.sql.exec("SELECT COUNT(*) n FROM wlog WHERE aid=? AND reason='dna'", aid).one().n;
    const has = A.sql.exec("SELECT COUNT(*) n FROM trade_auction WHERE seller=? AND special=1 AND state IN('open','sold')", aid).one().n;   // 이 계정이 올린 특수종 (이번 건 제외)
    const bought = A.sql.exec("SELECT COUNT(*) n FROM trade_auction WHERE bidder=? AND special=1 AND state='sold'", aid).one().n;
    if (has - bought + 1 > Math.floor(spent / 3) + dna + 1) flag = 1;          // +1 은 첫 무료 소환 · 산 특수종은 되팔아도 괜찮아요
  }
  if (!row) { uid = (isGear(snap.kind) ? "g" : "d") + rid(9); A.sql.exec("INSERT INTO trade_dino(uid,aid,snap,state,created,updated) VALUES(?,?,?,?,?,?)", uid, aid, JSON.stringify(snap), "own", now, now); A.sql.exec("INSERT INTO trade_lid VALUES(?,?,?)", aid, lid, uid); }
  else A.sql.exec("UPDATE trade_dino SET snap=?, updated=? WHERE uid=?", JSON.stringify(snap), now, uid);
  A.sql.exec("UPDATE trade_dino SET state='listed', updated=? WHERE uid=?", now, uid);
  const id = A.sql.exec("INSERT INTO trade_auction(uid,seller,coin,special,kind,start,buyout,cur,created,ends,state,rec,power,flag) VALUES(?,?,?,?,?,?,?,?,?,?,'open',?,?,?) RETURNING id",
    uid, aid, coin, sp ? 1 : 0, snap.kind, start, buyout, start, now, now + hours * HOUR, rec.price, rec.p, flag).one().id;
  return OK({ id, tid: uid, ends: now + hours * HOUR, rec: rec.price, flagged: !!flag });
}

function bid(A, aid, body, cfg, now, ctx, isBuyout) {
  const a = A.sql.exec("SELECT * FROM trade_auction WHERE id=?", body.id | 0).toArray()[0];
  if (!a || a.state !== "open" || a.ends <= now) return E("이미 끝난 경매예요", 409, { closed: true });
  const bad = eligible(A, aid, cfg, !!a.special, ctx); if (bad) return E(bad, 403);
  if (a.seller === aid) return E("내 경매에는 입찰할 수 없어요", 403);
  if (a.bidder === aid) return E("이미 최고 입찰자예요", 409);
  let amount;
  if (isBuyout) { if (!a.buyout) return E("즉시구매가 없는 경매예요"); if (a.bidder && a.cur >= a.buyout) return E("즉시구매가보다 높은 입찰이 있어요", 409); amount = a.buyout; }
  else {
    amount = Math.trunc(+body.amount);
    const min = a.bidder ? a.cur + Math.max(1, Math.ceil(a.cur * cfg.inc_pct / 100)) : a.start;
    if (!(amount >= min)) return E(`${min.toLocaleString("en-US")} ${COIN_KO[a.coin]} 이상으로 입찰해 주세요`, 409, { min, cur: a.cur });
    if (a.buyout && amount >= a.buyout) { amount = a.buyout; isBuyout = true; }
  }
  if (bal(A, aid, a.coin) < amount) return E(`${COIN_KO[a.coin]}이(가) 모자라요`, 409, { short: true, need: amount, have: bal(A, aid, a.coin) });
  const n = a.bids + 1;
  move(A, aid, a.coin, -amount, `tb:${a.id}:${n}`, "trade_bid");                // 입찰금은 바로 묶어요 (지갑에서 빠짐)
  if (a.bidder) move(A, a.bidder, a.coin, a.cur, `tr:${a.id}:${a.bids}`, "trade_refund");   // 앞 입찰자는 바로 돌려받아요
  let ends = a.ends, ext = a.ext;
  if (!isBuyout && ends - now < cfg.ext_min * 60000 && ext < cfg.ext_max) { ends += cfg.ext_min * 60000; ext++; }   // 막판 연장
  A.sql.exec("UPDATE trade_auction SET cur=?, bidder=?, bids=?, ends=?, ext=? WHERE id=?", amount, aid, n, ends, ext, a.id);
  if (isBuyout) { A.sql.exec("UPDATE trade_auction SET ends=? WHERE id=?", now, a.id); settle(A, a.id, now, cfg); }
  return OK({ id: a.id, cur: amount, ends: isBuyout ? now : ends, extended: ext > a.ext, won: isBuyout, wallet: view(A, aid) });
}

// ───────────── 조회 ─────────────
const brief = (r, now) => ({ id: r.id, tid: r.uid, seller: r.nick || "", coin: r.coin, special: !!r.special, kind: r.kind, snap: JSON.parse(r.snap), start: r.start, buyout: r.buyout, cur: r.cur, bids: r.bids, ends: r.ends, rec: r.rec, power: r.power, state: r.state, left: Math.max(0, r.ends - now) });
const SEL = "SELECT a.*, d.snap, n.nick FROM trade_auction a JOIN trade_dino d ON d.uid=a.uid LEFT JOIN nicks n ON n.aid=a.seller";
function browse(A, q, now) {
  const where = ["a.state='open'", "a.ends>?"], args = [now];
  const coin = q.get("coin"); if (coin && LOCAL.includes(coin)) { where.push("a.coin=?"); args.push(coin); }
  if (q.get("gear") === "1") where.push("a.kind LIKE 'g:%'");               // 장신구 경매만
  else where.push("a.kind NOT LIKE 'g:%'");                                  // 공룡 경매에는 장신구가 섞이지 않게
  const sp = q.get("special"); if (sp === "0" || sp === "1") { where.push("a.special=?"); args.push(+sp); }
  const kind = q.get("kind"); if (kind && KINDS[kind]) { where.push("a.kind=?"); args.push(kind); }
  const order = { price: "a.cur ASC", power: "a.power DESC", ends: "a.ends ASC" }[q.get("sort")] || "a.ends ASC";
  const page = Math.max(0, +q.get("page") || 0), per = 20;
  const rows = A.sql.exec(`${SEL} WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ${per + 1} OFFSET ${page * per}`, ...args).toArray();
  return J({ rows: rows.slice(0, per).map(r => brief(r, now)), page, more: rows.length > per });
}
function auctionView(A, id, aid, now) {
  const r = A.sql.exec(`${SEL} WHERE a.id=?`, id).toArray()[0];
  if (!r) return err("없는 경매예요", 404);
  return J({ ...brief(r, now), mine: r.seller === aid, top: r.bidder === aid, fee: r.fee });
}
function mine(A, aid, now) {
  const sel = A.sql.exec(`${SEL} WHERE a.seller=? ORDER BY a.id DESC LIMIT 40`, aid).toArray().map(r => ({ ...brief(r, now), fee: r.fee }));
  const bids = A.sql.exec(`${SEL} WHERE a.bidder=? AND a.state='open' ORDER BY a.ends`, aid).toArray().map(r => brief(r, now));
  const won = A.sql.exec(`${SEL} WHERE a.bidder=? AND a.state='sold' ORDER BY a.closed DESC LIMIT 20`, aid).toArray().map(r => brief(r, now));
  const pending = A.sql.exec("SELECT id,coin,n,release,frozen,auction FROM trade_pending WHERE aid=? ORDER BY release", aid).toArray();
  return J({ selling: sel, bidding: bids, won, pending, wallet: view(A, aid) });
}

// ───────────── 계정 삭제 · 운영 ─────────────
/** eraseAccount 의 트랜잭션 안에서 불러요 — 이 계정의 경매 · 입찰금 · 장부를 정리 */
export function tradeErase(A, aid, now = Date.now()) {
  for (const a of A.sql.exec("SELECT id FROM trade_auction WHERE seller=? AND state='open'", aid).toArray()) cancelAuction(A, a.id, now, "cancelled");
  for (const a of A.sql.exec("SELECT * FROM trade_auction WHERE bidder=? AND state='open'", aid).toArray())   // 최고 입찰자가 사라지면 «입찰 없음»으로 되돌림 (앞 입찰자들은 이미 환불됨)
    A.sql.exec("UPDATE trade_auction SET cur=start, bidder=NULL WHERE id=?", a.id);
  A.sql.exec("UPDATE trade_auction SET seller='' WHERE seller=?", aid);
  A.sql.exec("UPDATE trade_auction SET bidder=NULL WHERE bidder=? AND state!='open'", aid);
  for (const t of ["trade_wallet", "tlog", "trade_pending", "trade_ban", "trade_lid", "trade_explore", "trade_ceno"]) A.sql.exec(`DELETE FROM ${t} WHERE aid=?`, aid);
  A.sql.exec("DELETE FROM trade_dino WHERE aid=?", aid);
  A.sql.exec("DELETE FROM trade_req WHERE ref LIKE ?", aid + ":%");
}

/** 운영 도구 — /ops/trade/* (ops.js 의 extra 로 연결) */
export function tradeOps(A, S, p, req, body, q, need, deny, ip, ctx) {
  if (!p.startsWith("/trade")) return null;
  const { json, audit } = ctx, now = Date.now();
  tradeSweep(A, now);
  if (p === "/trade/stats") {
    const c = k => A.sql.exec(`SELECT COUNT(*) n FROM trade_auction WHERE ${k}`).one().n;
    return need("viewer") ? json({ cfg: tradeCfg(A), open: c("state='open'"), sold_24h: c(`state='sold' AND closed>${now - DAY}`), flagged: c("state IN('open','sold') AND flag=1"), frozen: A.sql.exec("SELECT COUNT(*) n FROM trade_pending WHERE frozen=1").one().n }) : deny();
  }
  if (p === "/trade/list") {
    if (!need("viewer")) return deny();
    const rows = A.sql.exec(`${SEL} ORDER BY a.id DESC LIMIT 60`).toArray().map(r => ({ ...brief(r, now), seller_aid: r.seller, bidder_aid: r.bidder, flag: r.flag, fee: r.fee, closed: r.closed }));
    return json({ rows });
  }
  if (req.method !== "POST") return null;
  if (p === "/trade/cfg") {                                  // 총관리자만 — 스위치 · 수수료 · 환산비 · 한도
    if (!need("owner")) return deny();
    const key = String(body.key || ""), e = tradeCfgSet(A, key, key === "rate" ? body.value : body.value);
    if (e) return json({ error: e }, 400);
    audit(A, S, "trade_cfg", key, { value: body.value }, ip);
    return json({ ok: true, cfg: tradeCfg(A) });
  }
  if (!need("operator")) return deny();
  const id = body.id | 0;
  if (p === "/trade/close") {                               // 경매 강제 종료 — 입찰금 환불 · 공룡은 판매자에게
    let ok = false; A.storage.transactionSync(() => { ok = cancelAuction(A, id, now, "closed"); });
    if (!ok) return json({ error: "열려 있는 경매가 아니에요" }, 404);
    audit(A, S, "trade_close", String(id), { memo: String(body.memo || "").slice(0, 60) }, ip);
    return json({ ok: true });
  }
  if (p === "/trade/freeze" || p === "/trade/release") {    // 판매 대금 보류 · 해제
    const f = p === "/trade/freeze" ? 1 : 0;
    A.sql.exec("UPDATE trade_pending SET frozen=? WHERE auction=?", f, id);
    A.sql.exec("UPDATE trade_auction SET flag=? WHERE id=?", f, id);
    audit(A, S, p.slice(1).replace("/", "_"), String(id), { memo: String(body.memo || "").slice(0, 60) }, ip);
    return json({ ok: true });
  }
  if (p === "/trade/ban" || p === "/trade/unban") {
    const aid = String(body.aid || "").slice(0, 64);
    if (p === "/trade/ban") A.sql.exec("INSERT OR REPLACE INTO trade_ban VALUES(?,?,?)", aid, String(body.reason || "").slice(0, 60), now);
    else A.sql.exec("DELETE FROM trade_ban WHERE aid=?", aid);
    audit(A, S, p.slice(1).replace("/", "_"), aid, { reason: String(body.reason || "").slice(0, 60) }, ip);
    return json({ ok: true });
  }
  if (p === "/trade/recall") {                              // 위조 의심 공룡 회수 — 장부에서 지우면 구매자 쪽은 접속 때 장부 대조로 사라져요
    const uid = String(body.uid || "");
    A.storage.transactionSync(() => {
      for (const a of A.sql.exec("SELECT id FROM trade_auction WHERE uid=? AND state='open'", uid).toArray()) cancelAuction(A, a.id, now, "closed");
      A.sql.exec("DELETE FROM trade_dino WHERE uid=?", uid);
      A.sql.exec("UPDATE trade_pending SET frozen=1 WHERE auction IN (SELECT id FROM trade_auction WHERE uid=?)", uid);
    });
    audit(A, S, "trade_recall", uid, { memo: String(body.memo || "").slice(0, 60) }, ip);
    return json({ ok: true });
  }
  return null;
}
export { tradePower };

// ───────────── 신생대 탐험 RPG (1.0.70) ─────────────
//  · 입장 1번 = 하루 입장 1번 (옛 탐험 입장과 합쳐서 세요) · 같은 ref 로 다시 불러도 한 번만
//  · 클라이언트는 30초마다 진행(시간 · 처치)을 보고하고, 서버는 «걸린 시간 · 처치 속도 · 줄어들지 않음»을 검사해요
//  · 끝날 때(전멸 · 나가기) 클라이언트가 최종 값을 보내고, 통신이 끊기면 마지막 보고 기준으로 서버가 정산해요 (한 입장 = 정산 한 번)
//  · 화패 = round(점수 × 맵 계수 × ceno_k) · 상한 없음
function cenoClean(row, st, now, cfg) {
  if (!st || typeof st !== "object") return null;
  const o = { sec: Math.trunc(+st.sec) };
  for (const k of CENO_KEYS) o[k] = Math.trunc(+st[k]);
  for (const k of ["sec", ...CENO_KEYS]) if (!(o[k] >= 0 && o[k] <= 1e6)) return null;
  if (o.sec > (now - row.entered) / 1000 + 10) return null;                                   // 실제 흐른 시간보다 오래 버텼다고 못 해요
  if (o.sec < row.sec) return null;
  for (const k of CENO_KEYS) if (o[k] < row[k]) return null;                                    // 줄어드는 보고는 거절
  if (o.ks + o.km + o.kl > cfg.ceno_base + o.sec * cfg.ceno_rate) return null;                  // 처치 속도 상한
  if (o.es > o.ks || o.em > o.km || o.el > o.kl) return null;                                   // 엘리트는 처치 수 안에서
  return o;
}
const cenoScore = r => (r.ks + 2 * r.km + 4 * r.kl) + 2 * (r.es + 2 * r.em + 4 * r.el);        // 엘리트는 ×3 (= 기본 + 추가 2배)

function cenoSettle(A, row, now, auto, cfg = tradeCfg(A)) {
  const score = cenoScore(row), n = Math.round(score * (CENO_MAPK[row.map] || 1) * cfg.ceno_k);
  A.sql.exec("UPDATE trade_ceno SET state='done', hwa=?, score=?, auto=?, closed=? WHERE id=? AND state='open'", n, score, auto ? 1 : 0, now, row.id);
  if (n) move(A, row.aid, "hwa", n, `tc:${row.id}`, "trade_ceno");
  return { n, score, auto: !!auto };
}

function ceno(A, aid, op, body, cfg, now, ctx) {
  if (op === "ceno_enter") {
    const bad = eligible(A, aid, cfg, true, ctx); if (bad) return E(bad, 403);
    const kinds = Array.isArray(body.kinds) ? body.kinds.slice(0, 12) : [];
    if (!kinds.length || !kinds.every(k => typeof k === "string" && isSpecial(k))) return E("특수종만 입장할 수 있어요");
    const map = Math.trunc(+body.map);
    if (!(map >= 1 && map <= 5)) return E("없는 맵이에요");
    const live = A.sql.exec("SELECT 1 FROM trade_ceno WHERE aid=? AND state='open' AND last_beat>=?", aid, now - cfg.ceno_lost * 1000).toArray();
    if (live.length) return E("끝나지 않은 신생대 탐험이 있어요 — 잠시 뒤에 다시 들어가세요", 409);
    const used = exploreToday(A, aid, now) + cenoToday(A, aid, now);
    if (used >= cfg.exp_day) return E(`신생대 탐험은 하루 ${cfg.exp_day}번만 들어갈 수 있어요`, 409, { left: 0 });
    const id = A.sql.exec("INSERT INTO trade_ceno(aid,day,map,entered,last_beat) VALUES(?,?,?,?,?) RETURNING id", aid, kstDayStart(now), map, now, now).one().id;
    return OK({ entry: id, left: cfg.exp_day - used - 1 });
  }
  const row = A.sql.exec("SELECT * FROM trade_ceno WHERE id=? AND aid=?", body.entry | 0, aid).toArray()[0];
  if (!row) return E("입장 기록이 없어요", 404);
  if (row.state === "done") return OK({ n: row.hwa, score: row.score, late: !!row.auto, again: true, wallet: view(A, aid) });
  const fin = body.stats ? cenoClean(row, body.stats, now, cfg) : null;                         // 최종 값이 이상하면 마지막 보고 기준으로
  if (fin) A.sql.exec("UPDATE trade_ceno SET sec=?, ks=?, km=?, kl=?, es=?, em=?, el=?, last_beat=? WHERE id=?", fin.sec, fin.ks, fin.km, fin.kl, fin.es, fin.em, fin.el, now, row.id);
  const cur = A.sql.exec("SELECT * FROM trade_ceno WHERE id=?", row.id).one();
  const r = cenoSettle(A, cur, now, body.stats ? 0 : 1, cfg);
  return OK({ n: r.n, score: r.score, late: r.auto, wallet: view(A, aid) });
}

function cenoBeat(A, aid, body, cfg, now) {
  const row = A.sql.exec("SELECT * FROM trade_ceno WHERE id=? AND aid=?", body.entry | 0, aid).toArray()[0];
  if (!row) return err("입장 기록이 없어요", 404);
  if (row.state !== "open") return err("이미 정산된 탐험이에요", 409, { done: true });
  const o = cenoClean(row, body.stats, now, cfg);
  if (!o) return err("진행 보고가 맞지 않아요", 409);
  A.sql.exec("UPDATE trade_ceno SET sec=?, ks=?, km=?, kl=?, es=?, em=?, el=?, last_beat=? WHERE id=?", o.sec, o.ks, o.km, o.kl, o.es, o.em, o.el, now, row.id);
  return J({ ok: true });
}
