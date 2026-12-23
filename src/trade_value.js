// 교역소 가치 계산 — 게임 tradeval.py 와 같은 식 (golden 표본으로 서로 맞는지 검사)
import DATA from "./trade_data.json";

export const KINDS = DATA.kinds;
export const GRADES = Object.keys(DATA.grade_mult);
const PASSIVE_IDS = new Set(DATA.passive_ids);
const stageOf = lv => (lv < 10 ? 0 : lv < 30 ? 1 : 2);
const ivMult = v => 0.85 + v * 0.003;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** P — 교역 기준 전투력 (정수). d 는 cleanSnap 을 거친 값이어야 해요 */
export function tradePower(d) {
  const r = KINDS[d.kind];
  const lv = clamp(d.level | 0, 1, DATA.level_max);
  const grow = 1 + (lv - 1) * 0.07 * r[3];
  const g = DATA.grade_mult[d.grade] ?? 1.0;
  const st = DATA.stage[stageOf(lv)];
  const iv = d.iv || { hp: 50, atk: 50, df: 50 };
  let tm = r[4];
  if (r[5]) tm *= 1 + DATA.brk_step * Math.min(DATA.brk_max, d.brk | 0);
  const o = {};
  ["hp", "atk", "df"].forEach((k, i) => { o[k] = Math.max(1, Math.trunc(r[i] * grow * st * g * tm * ivMult(iv[k] ?? 50))); });
  let p = o.hp * 0.5 + o.atk * 3 + o.df * 2;
  if (lv >= DATA.passive_adult) {
    const ps = (d.passives || []).filter(x => x && PASSIVE_IDS.has(x.id)).slice(0, DATA.passive_max);
    let s = 0; for (const x of ps) s += clamp(x.q ?? 50, 0, 100) / 100 * 0.6 + 0.7;
    p *= 1 + DATA.passive_w * s;
  }
  if (r[5]) {
    p *= 1 + DATA.skill_power * (clamp(d.slv | 0 || 1, 1, DATA.skill_max) - 1);
    p *= 1 + r[8];
  }
  return Math.trunc(p);
}

export const isSpecial = kind => !!(KINDS[kind] && KINDS[kind][5]);
export const rankOf = kind => (KINDS[kind] ? KINDS[kind][6] : "");

/** 서버가 믿는 스냅샷 — 알려진 칸만, 범위 안으로 (없는 종 · 말이 안 되는 값은 error) */
export function cleanSnap(raw) {
  const s = raw && typeof raw === "object" ? raw : {};
  const kind = String(s.kind || "");
  if (!KINDS[kind]) return { error: "알 수 없는 공룡이에요" };
  const int = (v, lo, hi) => { const n = Math.trunc(+v); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
  const level = int(s.level, 1, DATA.level_max); if (level === null) return { error: "레벨이 올바르지 않아요" };
  const grade = String(s.grade || ""); if (!GRADES.includes(grade)) return { error: "등급이 올바르지 않아요" };
  const iv = {};
  for (const k of ["hp", "atk", "df", "spd"]) {
    const v = int(s.iv && s.iv[k], 0, 100);
    if (v === null) { if (k === "spd") continue; return { error: "재능 값이 올바르지 않아요" }; }
    iv[k] = v;
  }
  const special = !!KINDS[kind][5];
  const brk = special ? int(s.brk ?? 0, 0, DATA.brk_max) : 0; if (brk === null) return { error: "돌파 값이 올바르지 않아요" };
  const slv = special ? int(s.slv ?? 1, 1, DATA.skill_max) : 1; if (slv === null) return { error: "스킬 레벨이 올바르지 않아요" };
  const passives = [];
  for (const x of (Array.isArray(s.passives) ? s.passives : []).slice(0, DATA.passive_max)) {
    if (!x || !PASSIVE_IDS.has(x.id)) continue;
    const q = int(x.q, 0, 100); if (q === null) continue;
    passives.push({ id: x.id, q });
  }
  const exp = int(s.exp ?? 0, 0, 1e9);
  return { snap: { kind, level, exp: exp ?? 0, grade, iv, brk, slv, passives, shiny: s.shiny ? 1 : 0, name: String(s.name || "").slice(0, 12).replace(/[<>&"]/g, "") } };
}

// ── 추천가 ──
/** 소환으로 특수종 1종을 뽑을 기대 비용(결정) — 랭크별 (설계안 §14-3) */
export const SUMMON_COST_EXPECT = { S: 1370, A: 690, B: 570, C: 470 };
// 점수 1점당 가격 — 만점 특수종(sp_trex Lv100 SS 재능100 패시브2 ★5 스킬5)이 약 340만 화패.
// 암모나이트 = 화패 ÷ 30 (특수종 교역소는 화패 1 = 암모나이트 1 단위, 특수종 값이 30배) · 호박 1개 = 암모나이트 1,500
const HWA_RATE = 0.002361;
export const DEFAULT_RATE = { ammo: HWA_RATE / 30, amber: HWA_RATE / 30 / 1500, hwa: HWA_RATE };

/** 추천가 점수 (정수) — 게임 tradeval.trade_score 와 같은 순서로 곱해요 (golden 의 s 로 맞는지 검사) */
export function tradeScore(d) {
  const r = KINDS[d.kind], sc = DATA.score;
  const lv = clamp(d.level | 0, 1, DATA.level_max);
  const iv = d.iv || {};
  let s = DATA.grade_mult[d.grade] ?? 1.0;
  for (const k of ["hp", "atk", "df"]) s *= (iv[k] ?? 50) * sc.talent;
  let n = 0;
  if (lv >= DATA.passive_adult) n = (d.passives || []).filter(x => x && PASSIVE_IDS.has(x.id)).slice(0, DATA.passive_max).length;
  s *= Math.max(1, n);
  s *= lv * sc.lv;
  if (r[5]) {
    s *= (sc.rank[r[6]] ?? 1.0) * (1 + r[8]);
    s *= 1 + sc.brk * clamp(d.brk | 0, 0, DATA.brk_max);
    s *= 1 + sc.slv * (clamp(d.slv | 0 || 1, 1, DATA.skill_max) - 1);
  } else if (r[7] === 0) s *= sc.tier1;
  if (d.shiny) s *= sc.shiny;
  return Math.floor(s + 0.5);
}

export function niceRound(n) {
  if (n < 10) return Math.max(1, Math.round(n));
  const e = Math.pow(10, Math.floor(Math.log10(n)) - 1);   // 앞 두 자리만 남김
  return Math.round(n / e) * e;
}

/** → { p, v, price, parts } — coin 은 ammo | amber | hwa. v 는 추천가 점수 */
export function recommend(snap, coin, cfg = {}) {
  const p = tradePower(snap), sp = isSpecial(snap.kind), r = KINDS[snap.kind];
  const v = tradeScore(snap);
  const rate = (cfg.rate || DEFAULT_RATE)[coin];
  let price = v * rate;
  const parts = { p, v };
  if (sp) {
    const floor = (SUMMON_COST_EXPECT[r[6]] || 470) * (cfg.sp_floor ?? 0) * 300 * rate;   // 기본은 꺼짐 (최저가 없음)
    if (floor) parts.sp_floor = Math.round(floor);
    price = Math.max(price, floor);
  }
  return { p, v, price: niceRound(price), parts };
}
export const GOLDEN = DATA.golden;
