// 대난투극 전투 규칙 — 게임의 brawl.py 를 그대로 옮긴 것 (서버가 계산 · 10Hz)
// 바꿀 때는 brawl.py 와 같이 바꿀 것. 무작위는 this.R 하나 · 고정 간격 TICK.
import DATA from "./brawl_data.json";

export const W = 9600, H = 3000, ROW_H = 600, TICK = 0.1, TIME = 300, OT_TIME = 60;
const HP_X = 2.5, CAPT_HP = 5.0, CAPT_DF = 2.0, CAPT_ATK = 0.75, CAPT_PENALTY = 0.75;   // 12/08 대장 공격 0.2 → 0.75 (사용자)
const CAPT_GUARD_X = 1700, CAPT_CHARGE_R = 1400;   // 12/08 대장도 맡은 사람 명령을 따름 (보호 = 자기 진영 · 돌격 = 먼저 달려듦)
const AURA_R = 600, AURA_DF = 1.10, CAPT_SAFE_X = 1250, MOVE = 130 * 1.2, BODY_R = 46, MELEE = 130;
const HILL = [W / 2, H / 2, 450], HILL_TICK = 10.0;
const FOSSIL_LIFE = 15.0, REVIVE_T = 2.0, REVIVE_HP = 0.40, REVIVE_INV = 2.0, BREAK_R = 130, BREAK_T = 3.0;
const POTIONS = 3, POTION_HEAL = 0.5, FOCUS_T = 10.0, SKILL_R = 450;
export const CMDS = ["charge", "hill", "guard", "retreat", "captain"];
const CLADE_SPD = { 수각류: 1.15, 용각류: 0.85, 장순류: 0.9, 조각류: 1.05, 각룡류: 1.0, 후두류: 1.05 };
const CLADE_INT = { 수각류: 1.0, 용각류: 1.5, 장순류: 1.4, 조각류: 1.2, 각룡류: 1.3, 후두류: 1.15 };
const CLADE_CD = { 용각류: 6.0, 각룡류: 8.0, 조각류: 6.0, 후두류: 7.0 };
const FRONT = ["용각류", "장순류", "각룡류"];
const ROCKS = [[2600, 700, 150], [2600, 2300, 150], [3400, 1500, 170], [7000, 700, 150], [7000, 2300, 150], [6200, 1500, 170],
  [4100, 450, 120], [5500, 450, 120], [4100, 2550, 120], [5500, 2550, 120], [1900, 1500, 110], [7700, 1500, 110]];
const CLADES = ["수각류", "조각류", "용각류", "장순류", "후두류", "각룡류"];
const EFFECT_DUR = { hit: 0.38, crit: 0.52, aoe: 0.62, buff: 0.62, guard: 0.62, heal: 0.70, ko: 0.85 };

export function rng(seed) {
  let a = seed >>> 0;
  return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
function matchup(a, b) {           // 대난투 상성 (약하게)
  const i = CLADES.indexOf(a), j = CLADES.indexOf(b);
  if (i < 0 || j < 0) return 1;
  return (i + 1) % 6 === j ? 1.15 : (j + 1) % 6 === i ? 0.87 : 1;
}
const hyp = Math.hypot;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const SUB_OF = Object.fromEntries(DATA.species.map(r => [r[0], r[4]]));
const TOP = new Set(DATA.top);
const POOL = {};
for (const [pid, [sub]] of Object.entries(DATA.passives)) (POOL[sub] = POOL[sub] || []).push(pid);
// 패시브 [{id, q}] → {id: 수치} — 서버 표로만 계산 (게임이 보낸 수치는 안 믿음)
function passiveValues(kind, list) {
  const sub = SUB_OF[kind] || DATA.sp_sub[kind] || "";
  const out = {};
  for (const p of (Array.isArray(list) ? list : []).slice(0, 2)) {
    const row = p && DATA.passives[p.id];
    if (!row || row[0] !== sub || out[p.id] !== undefined) continue;
    const q = clamp(Number.isFinite(+p.q) ? +p.q : 50, 0, 100);
    const k = TOP.has(kind) ? DATA.top_k : 1;
    out[p.id] = (row[1] + (row[2] - row[1]) * q / 100) * k;
  }
  return out;
}

// 게임이 보낸 공룡 한 마리 → 서버가 믿는 값으로 자름
export function cleanUnit(d) {
  const kind = String(d.kind || "").slice(0, 40);
  if (!/^[a-z0-9_]+$/.test(kind)) return null;
  const clade = CLADES.includes(d.clade) ? d.clade : "수각류";
  const num = (v, lo, hi, def) => (Number.isFinite(+v) ? clamp(+v, lo, hi) : def);
  const slv = Math.round(num(d.slv, 1, 5, 1));
  const sk = DATA.skills[kind];
  return {
    kind, clade, name: String(d.name || kind).slice(0, 16),
    hp: num(d.hp, 1, 5e7, 1), atk: num(d.atk, 1, 5e7, 1), df: num(d.df, 1, 5e7, 1),
    crit: num(d.crit, 0, 0.6, 0.08), aint: num(d.aint, 0.4, 3.0, CLADE_INT[clade]), hk: num(d.hk, 0.5, 1.6, 1),
    power: num(d.power, 0, 5e9, 0), rating: num(d.rating, 0, 5e9, 0), skill: sk ? sk[slv - 1] : null,
    pv: passiveValues(kind, d.passives),
  };
}

// AI 연구원 공룡 — 사람 팀의 세기 모양을 따라 종만 무작위 (서버엔 게임의 능력치 계산이 없어서 비례로)
export function botUnits(R, template, scale) {
  const out = [];
  for (const t of template) {
    const sp = R() < 0.3 && DATA.botsp.length;
    const pool = sp ? DATA.botsp : DATA.species;
    const [kind, name, clade, ratio, sub] = pool[Math.floor(R() * pool.length)];
    const ps = POOL[sub] || [];
    const pv = ps.length ? passiveValues(kind, [{ id: ps[Math.floor(R() * ps.length)], q: 20 + Math.floor(R() * 61) }]) : {};
    const k = scale * (0.92 + R() * 0.16);
    out.push({
      kind, name, clade, hp: t.hp * k, atk: t.atk * k, df: t.df * k, crit: 0.08,
      aint: (CLADE_INT[clade] || 1.25) * ratio, hk: ratio, power: t.power * k, rating: t.rating * k,
      skill: sp && DATA.skills[kind] ? DATA.skills[kind][0] : null, bot: true, pv,
    });
  }
  return out;
}
export const BOT_NAMES = DATA.bot_names;

// 10명을 5 대 5로 — 세기 합 차이가 가장 작게, 1 · 2위는 다른 팀 (사람은 양쪽에 고르게)
export function splitTeams(players) {
  const n = players.length, idx = [...Array(n).keys()];
  const order = idx.slice().sort((a, b) => players[b].power - players[a].power);
  const [top1, top2] = order;
  const total = players.reduce((a, p) => a + p.power, 0);
  const humans = players.filter(p => p.human).length;
  let best = null, bk = Infinity;
  const combo = [];
  const rec = (start) => {
    if (combo.length === n / 2) {
      if (!combo.includes(0)) return;
      if ((combo.includes(top1)) === (combo.includes(top2))) return;
      const hA = combo.filter(i => players[i].human).length;
      if (Math.abs(humans - 2 * hA) > 1) return;
      const a = combo.reduce((s, i) => s + players[i].power, 0);
      const key = Math.abs(total - 2 * a);
      if (key < bk) { bk = key; best = combo.slice(); }
      return;
    }
    for (let i = start; i < n; i++) { combo.push(i); rec(i + 1); combo.pop(); }
  };
  rec(0);
  if (!best) { best = idx.slice(0, n / 2); }
  players.forEach((p, i) => { p.team = best.includes(i) ? 0 : 1; });
  return bk / Math.max(1, total);
}

export class Brawl {
  // players: [{name, human, units:[cleanUnit 결과 5개], power}] 10명
  constructor(players, seed) {
    this.R = rng(seed);
    this.players = players.map((p, i) => ({ idx: i, name: p.name, human: !!p.human, team: 0, dinos: p.units, units: [],
      cmd: "charge", focus: null, focus_t: 0, potions: p.human ? POTIONS : 2, revive_left: 1, power: p.power, bot_t: 0, ai: !p.human }));
    splitTeams(this.players);
    if (this.R() < 0.5) for (const p of this.players) p.team = 1 - p.team;
    this.units = [];
    this.t = 0; this.ot = false; this.over = false; this.result = null;
    this.score = [0, 0]; this.hill_t = 0; this.hill_owner = null; this.capt_dead = [false, false];
    this.fossils = []; this.effects = []; this.events = [];
    this.spawn();
  }
  spawn() {
    let uid = 0;
    for (const team of [0, 1]) {
      const pls = this.players.filter(p => p.team === team).sort((a, b) => b.power - a.power);
      pls.forEach((p, row) => {
        const cy = ROW_H * row + ROW_H / 2;
        const fr = p.dinos.filter(d => FRONT.includes(d.clade)), bk = p.dinos.filter(d => !fr.includes(d));
        for (const [line, group] of [[1000, fr], [700, bk]]) {
          group.forEach((d, j) => {
            const u = { uid: uid++, pl: p, team, kind: d.kind, name: d.name, clade: d.clade, mx: d.hp * HP_X, hp: d.hp * HP_X,
              atk: d.atk, df: d.df, crit: d.crit, spd: MOVE * (CLADE_SPD[d.clade] || 1), aint: d.aint, hk: d.hk,
              cd: 0.5, ccd: (CLADE_CD[d.clade] || 99) * 0.5, skill: d.skill, scd: d.skill ? d.skill.cd * 0.5 : 0,
              tgt: null, alive: true, capt: false, stun: 0, inv: 0, fx: {}, revived: false, kills: 0, dmg: 0, taken: 0,
              face: team === 0 ? 1 : -1, anim: 0, flee: 0, power: d.power, special: !!d.skill,
              pv: d.pv || {}, ph: 0, pused: new Set(), pt: 0, pdodge: 0,
              x: team === 0 ? line : W - line, y: cy + (j - (group.length - 1) / 2) * 110 };
            p.units.push(u); this.units.push(u);
          });
        }
      });
      const mine = this.units.filter(u => u.team === team);
      const cap = mine.reduce((a, b) => (b.power > a.power ? b : a));
      cap.capt = true;
      cap.mx = cap.hp = cap.mx / HP_X * CAPT_HP;
      cap.df *= CAPT_DF; cap.atk *= CAPT_ATK;
      cap.x = team === 0 ? 250 : W - 250; cap.y = H / 2;
    }
  }
  captain(team) { return this.units.find(u => u.team === team && u.capt) || null; }
  enemyCaptain(team) { const c = this.captain(1 - team); return c && c.alive ? c : null; }
  effect(kind, u) { this.effects.push([this.t, kind, u.x, u.y]); }
  ev(e) { this.events.push(e); }
  damage(atk, df, crit) {
    const c = this.R() < crit;
    let d = atk * atk / (atk + df) * (0.98 + this.R() * 0.04);
    if (c) d *= 1.6;
    return [Math.max(1, Math.floor(d)), c];
  }
  f(u, k) { const v = u.fx[k]; return v && v[0] > 0 ? v[1] : 0; }
  dist(a, b) { return hyp(a.x - b.x, a.y - b.y); }

  step(dt = TICK) {
    if (this.over) return;
    if (this.t === 0) this.pStart();
    this.t += dt;
    this.effects = this.effects.filter(fx => this.t - fx[0] < EFFECT_DUR[fx[1]]);
    for (const p of this.players) {
      p.focus_t = Math.max(0, p.focus_t - dt);
      if (p.focus_t <= 0) p.focus = null;
      if (p.ai) this.botThink(p, dt);
    }
    const alive = this.units.filter(u => u.alive);
    for (const u of alive) {
      for (const k of Object.keys(u.fx)) {
        u.fx[k][0] -= dt * (1 + (["weaken", "vuln", "dot"].includes(k) ? (u.pv.adaptive || 0) : 0));
        if (k === "dot" && u.fx[k][0] > 0) this.hit(u, u.fx[k][1] * dt, null, false, false, true);
        if (u.fx[k][0] <= 0) delete u.fx[k];
      }
      u.stun = Math.max(0, u.stun - dt); u.inv = Math.max(0, u.inv - dt);
      u.anim = Math.max(0, u.anim - dt); u.flee = Math.max(0, u.flee - dt);
      if (!u.alive) continue;
      u.cd -= dt * (this.capt_dead[u.team] ? CAPT_PENALTY : 1) * (1 + this.f(u, "haste") + (u.hp >= u.mx * 0.7 ? (u.pv.young_herd || 0) : 0));
      u.ccd -= dt; u.scd -= dt;
      this.pTick(u, dt);
      if (u.stun > 0) continue;
      this.think(u, alive, dt);
    }
    this.separate(this.units.filter(u => u.alive));
    this.tickFossils(dt);
    this.tickHill(dt);
    this.checkEnd();
  }

  think(u, alive, dt) {
    const p = u.pl;
    let foes = alive.filter(o => o.team !== u.team && o.alive);
    if (!foes.length) return;
    if (u.capt) { this.captainThink(u, foes, alive, dt); return; }
    if (u.hp < u.mx * 0.3 && u.flee <= 0 && this.R() < 0.02) u.flee = 2.0;
    if (u.flee > 0) {
      const near = foes.reduce((a, b) => (this.dist(u, b) < this.dist(u, a) ? b : a));
      this.move(u, u.x + (u.x - near.x), u.y + (u.y - near.y), dt);
      return;
    }
    const focusF = p.focus && p.focus.fossil ? p.focus : null;
    if (this.fossils.length && (p.cmd === "charge" || p.cmd === "hill" || focusF)) {
      let fs = this.fossils.filter(f => f.u.team !== u.team);
      if (focusF && fs.includes(focusF)) fs = [focusF];
      if (fs.length) {
        const f = fs.reduce((a, b) => (((b.u.x - u.x) ** 2 + (b.u.y - u.y) ** 2) < ((a.u.x - u.x) ** 2 + (a.u.y - u.y) ** 2) ? b : a));
        const fd = hyp(f.u.x - u.x, f.u.y - u.y);
        const close = Math.min(...foes.map(o => this.dist(u, o)));
        if ((fd < 700 && close > 320) || p.focus === f) {
          if (fd > BREAK_R * 0.6) this.move(u, f.u.x, f.u.y, dt);
          return;
        }
      }
    }
    let tgt = null;
    if (p.focus && !p.focus.fossil && p.focus.alive) tgt = p.focus;
    const cmd = p.cmd;
    if (!tgt) {
      if (cmd === "hill") {
        const near = foes.filter(o => this.dist(u, o) < 500);
        if (!near.length) {
          const [hx, hy, hr] = HILL;
          if (hyp(u.x - hx, u.y - hy) > hr * 0.6) this.move(u, hx + (u.uid % 7 - 3) * 60, hy + (u.uid % 5 - 2) * 60, dt);
          return;
        }
        foes = near;
      } else if (cmd === "guard") {
        const cap = this.captain(u.team);
        if (cap && cap.alive) {
          const near = foes.filter(o => this.dist(cap, o) < 520);
          if (!near.length) {
            if (this.dist(u, cap) > 280) this.move(u, cap.x + (u.uid % 5 - 2) * 70, cap.y + (u.uid % 3 - 1) * 90, dt);
            return;
          }
          foes = near;
        }
      } else if (cmd === "retreat") {
        const near = foes.filter(o => this.dist(u, o) < 180);
        if (!near.length) { this.move(u, u.team === 0 ? 700 : W - 700, u.y, dt); return; }
        foes = near;
      } else if (cmd === "captain") {
        tgt = this.enemyCaptain(u.team);
      }
      if (!tgt) {
        if (u.tgt && u.tgt.alive && foes.includes(u.tgt) && this.R() > 0.05) tgt = u.tgt;
        else tgt = this.pick(u, foes, alive);
      }
    }
    u.tgt = tgt;
    this.fight(u, tgt, dt);
  }

  captainThink(u, foes, alive, dt) {
    const p = u.pl;
    const nearest = foes.reduce((a, b) => (this.dist(u, b) < this.dist(u, a) ? b : a));
    const distance = this.dist(u, nearest);
    const nearby = foes.filter(f => this.dist(u, f) < 660).length;
    const support = alive.filter(a => a !== u && a.team === u.team && a.alive && this.dist(u, a) < AURA_R).length;
    const hp = u.hp / u.mx;
    if (hp < 0.28 || (hp < 0.58 && nearby > support + 1)) u.flee = Math.max(u.flee, 1.4);
    if (u.flee > 0 || p.cmd === "retreat") {
      const sx = u.team === 0 ? CAPT_SAFE_X : W - CAPT_SAFE_X;
      if (hyp(u.x - sx, u.y - H / 2) > 175) { u.tgt = null; this.move(u, sx, H / 2, dt); }
      else if (distance < MELEE + 45) { u.tgt = nearest; this.fight(u, nearest, dt); }
      return;
    }
    let target = p.focus && !p.focus.fossil && p.focus.alive ? p.focus : null;
    if (!target && p.cmd === "captain") target = this.enemyCaptain(u.team);
    if (!p.ai && !target) {
      if (p.cmd === "guard") {
        const gx = u.team === 0 ? CAPT_GUARD_X : W - CAPT_GUARD_X;
        if (distance < 450) { u.tgt = nearest; this.fight(u, nearest, dt); }
        else if (hyp(u.x - gx, u.y - H / 2) > 160) { u.tgt = null; this.move(u, gx, H / 2, dt); }
        return;
      }
      if (p.cmd === "charge" && distance < CAPT_CHARGE_R) target = nearest;
    }
    if (!target && distance < (nearby <= support + 2 ? 720 : 395)) target = nearest;
    u.tgt = target;
    if (target) { this.fight(u, target, dt); return; }
    const [hx, hy, r] = HILL;
    if (hyp(u.x - hx, u.y - hy) > r * 0.55) this.move(u, hx, hy, dt);
  }

  pick(u, foes, alive) {
    const cnt = {};
    for (const o of alive) if (o.tgt && o.team === u.team) cnt[o.tgt.uid] = (cnt[o.tgt.uid] || 0) + 1;
    const score = (o) => {
      const d = this.dist(u, o);
      let s = d + ((cnt[o.uid] || 0) >= 4 && !o.capt ? 300 : 0) + 400 * (o.pv.small_body || 0);
      if (u.clade === "수각류" && d < 450) s -= (1 - o.hp / o.mx) * 300;
      return s;
    };
    return foes.reduce((a, b) => (score(b) < score(a) ? b : a));
  }

  fight(u, o, dt) {
    const d = this.dist(u, o);
    if (u.skill && u.scd <= 0 && d < SKILL_R + 100) this.cast(u, o);
    if (u.ccd <= 0 && this.cladeMove(u, o, d)) return;
    const reach = MELEE + (o.capt ? 150 : 0);
    if (d > reach) { this.move(u, o.x, o.y, dt); return; }
    u.face = o.x >= u.x ? 1 : -1;
    if (u.cd <= 0) {
      u.cd = u.aint * (0.93 + this.R() * 0.14);
      u.anim = 0.35;
      const [dmg0, crit] = this.damage(u.atk * (1 + this.f(u, "buff")) * (1 - this.f(u, "weaken")), this.effDf(o) * this.pDf(u, o), u.crit);
      const dmg = dmg0 * u.hk * this.pMult(u, o, crit);
      this.basic = true;
      this.hit(o, dmg, u, crit, true);
      this.basic = false;
      this.pOnHit(u, o, dmg);
    }
  }

  move(u, tx, ty, dt) {
    const dx = tx - u.x, dy = ty - u.y, dd = hyp(dx, dy);
    if (dd < 4) return;
    const step = Math.min(dd, u.spd * dt);
    const [ux, uy] = this.steer(u, dx / dd, dy / dd, dd);
    u.x += ux * step; u.y += uy * step;
    if (Math.abs(dx) > 8) u.face = dx > 0 ? 1 : -1;
    u.x = clamp(u.x, 60, W - 60); u.y = clamp(u.y, 60, H - 60);
  }

  steer(u, ux, uy, dd) {
    let best = null;
    const px = -uy, py = ux;
    for (const [rx, ry, rr] of ROCKS) {
      const vx = rx - u.x, vy = ry - u.y, along = vx * ux + vy * uy;
      if (along <= 0 || along > rr + 420 || dd < along - rr) continue;
      const lat = vx * px + vy * py, clear = rr + BODY_R + 14;
      if (Math.abs(lat) >= clear) continue;
      if (!best || along < best[0]) best = [along, rx, ry, lat, clear];
    }
    if (!best) return [ux, uy];
    const [, rx, ry, lat, clear] = best;
    let side = lat > 0 ? -1 : 1;
    if (Math.abs(lat) < 6) side = u.uid % 2 ? 1 : -1;
    const ax = rx + px * side * (clear + 40) - u.x, ay = ry + py * side * (clear + 40) - u.y;
    const al = hyp(ax, ay) || 1;
    return [ax / al, ay / al];
  }

  separate(alive) {
    const n = alive.length;
    for (let i = 0; i < n; i++) {
      const a = alive[i];
      for (let j = i + 1; j < n; j++) {
        const b = alive[j], dx = b.x - a.x, dy = b.y - a.y;
        if (Math.abs(dx) > BODY_R * 2 || Math.abs(dy) > BODY_R * 2) continue;
        const dd = hyp(dx, dy) || 0.01;
        if (dd < BODY_R * 2) {
          const push = (BODY_R * 2 - dd) * 0.25;
          a.x -= dx / dd * push; a.y -= dy / dd * push; b.x += dx / dd * push; b.y += dy / dd * push;
        }
      }
      for (const [rx, ry, rr] of ROCKS) {
        const dx = a.x - rx, dy = a.y - ry, dd = hyp(dx, dy) || 0.01;
        if (dd < rr + BODY_R) { a.x = rx + dx / dd * (rr + BODY_R); a.y = ry + dy / dd * (rr + BODY_R); }
      }
      a.x = clamp(a.x, 60, W - 60); a.y = clamp(a.y, 60, H - 60);
    }
  }

  effDf(o) {
    let df = o.df;
    const cap = this.captain(o.team);
    if (cap && cap.alive && cap !== o && hyp(cap.x - o.x, cap.y - o.y) < AURA_R) df *= AURA_DF;
    return df;
  }

  hit(o, dmg, src, crit = false, melee = false, pure = false) {
    if (!o.alive || o.inv > 0) return;
    if (!pure) {
      if (this.f(o, "dodge") > 0 && this.R() < 0.85) return;
      if (src) {
        dmg *= matchup(src.clade, o.clade);
        dmg = this.pTaken(o, src, dmg, crit);
        if (dmg === null) return;
      }
      dmg *= 1 + this.f(o, "vuln");
      dmg *= 1 - Math.min(0.6, this.f(o, "guard"));
    }
    o.hp -= dmg; o.taken += dmg;
    if (!pure && dmg > 0) this.effect(crit ? "crit" : "hit", o);
    if (src) {
      src.dmg += dmg;
      const rf = this.f(o, "reflect") + (o.clade === "장순류" && melee ? 0.2 : 0) + (melee ? (o.pv.plate_counter || 0) : 0);
      if (rf > 0 && melee && src.alive) {
        src.hp -= dmg * rf; o.dmg += dmg * rf;
        if (src.hp <= 0) this.die(src, o);
      }
    }
    if (o.hp <= 0 && this.pNurture(o)) return;
    if (o.hp <= 0) this.die(o, src);
  }

  heal(o, amt) {
    if (!o.alive) return;
    amt *= 1 + (o.pv.omnivore || 0) + this.pNearMax(o, "herd_warmth", 600);
    if (o.hp < o.mx && amt > 0) this.effect("heal", o);
    o.hp = Math.min(o.mx, o.hp + amt);
  }

  die(o, src) {
    if (!o.alive) return;
    o.alive = false; o.hp = 0; o.tgt = null;
    this.effect("ko", o);
    const al = this.pNearMax(o, "alarm_call", 900);
    if (al) for (const a of this.near(o, 900, false)) if (this.f(a, "haste") < al) a.fx.haste = [5.0, al];
    const foe = 1 - o.team;
    if (o.capt) { this.score[foe] += 10; this.capt_dead[o.team] = true; }
    else { this.score[foe] += o.revived ? 0.5 : 1.0; this.fossils.push({ u: o, t: 0, brk: 0, ch: null, fossil: true }); }
    if (src && src.alive) src.kills += 1;
    this.ev({ k: "ko", u: o.uid, by: src ? src.uid : -1, capt: o.capt ? 1 : 0 });
    if (this.ot) this.finish(foe, "연장전 첫 처치");
  }

  cladeMove(u, o, d) {
    const c = u.clade;
    if (c === "용각류" && d < 180) {
      u.ccd = CLADE_CD[c]; u.anim = 0.5; this.effect("aoe", u);
      for (const f of this.near(u, 170, true)) {
        this.hit(f, this.damage(u.atk * 0.6, this.effDf(f), 0)[0], u);
        const dx = f.x - u.x, dy = f.y - u.y, dd = hyp(dx, dy) || 1;
        f.x += dx / dd * 80; f.y += dy / dd * 80;
      }
      return false;
    }
    if (c === "각룡류" && d > 220 && d < 520) {
      u.ccd = CLADE_CD[c];
      const dd = d || 1;
      u.x += (o.x - u.x) / dd * (d - 90); u.y += (o.y - u.y) / dd * (d - 90);
      u.anim = 0.5;
      this.hit(o, this.damage(u.atk * 1.2, this.effDf(o), 0)[0], u, false, true);
      this.doStun(u, o, 0.5);
      return true;
    }
    if (c === "조각류") {
      const hurt = this.near(u, 300, false).filter(a => a.hp < a.mx * 0.9);
      if (hurt.length) { u.ccd = CLADE_CD[c]; for (const a of hurt) this.heal(a, a.mx * 0.03); }
      return false;
    }
    if (c === "후두류" && d <= MELEE + 20) {
      u.ccd = CLADE_CD[c]; u.anim = 0.45;
      this.hit(o, this.damage(u.atk, this.effDf(o), 0)[0], u, false, true);
      this.doStun(u, o, 0.8);
      return true;
    }
    return false;
  }

  near(u, r, foe = true, at = null) {
    const x = at ? at.x : u.x, y = at ? at.y : u.y;
    return this.units.filter(o => o.alive && ((o.team !== u.team) === foe) && hyp(o.x - x, o.y - y) < r);
  }

  cast(u, o) {
    this.skilling = true;
    try { this._cast(u, o); } finally { this.skilling = false; }
  }
  _cast(u, o) {
    const sk = u.skill;
    u.scd = sk.cd; u.anim = 0.6;
    for (const e of sk.fx) {
      const t = e[0];
      if (t === "nuke") this.hit(o, this.damage(u.atk * e[1], this.effDf(o), 0)[0], u);
      else if (t === "aoe") { this.effect("aoe", o); for (const f of this.near(u, 350, true, o)) this.hit(f, this.damage(u.atk * e[1], this.effDf(f), 0)[0], u); }
      else if (t === "multi") { for (let i = 0; i < Math.floor(e[1]); i++) this.hit(o, this.damage(u.atk * e[2], this.effDf(o), 1.0)[0], u); }
      else if (t === "dot" || t === "dot_all") { for (const f of (t === "dot" ? [o] : this.near(u, 400, true, o))) if (f.alive) f.fx.dot = [e[1], u.atk * e[2] / Math.max(1, e[1]) * 2]; }
      else if (t === "weaken") { for (const f of this.near(u, SKILL_R)) f.fx.weaken = [e[1], e[2]]; }
      else if (t === "vuln" || t === "vuln_all") { for (const f of (t === "vuln" ? [o] : this.near(u, SKILL_R, true, o))) f.fx.vuln = [e[1], e[2]]; }
      else if (t === "stun") this.doStun(u, o, e[1]);
      else if (t === "guard" || t === "reflect" || t === "buff") { for (const a of this.near(u, SKILL_R, false)) { a.fx[t] = [e[1], e[2]]; this.effect(t === "guard" ? "guard" : "buff", a); } }
      else if (t === "heal") { for (const a of this.near(u, SKILL_R, false)) this.heal(a, a.mx * e[1]); }
      else if (t === "dodge") { for (const a of this.near(u, SKILL_R, false)) a.fx.dodge = [e[1], 1.0]; }
    }
    this.ev({ k: "skill", u: u.uid, name: sk.name });
  }

  tickFossils(dt) {
    const keep = [];
    for (const f of this.fossils) {
      const u = f.u;
      f.t += dt;
      const foes = this.units.some(o => o.alive && o.team !== u.team && hyp(o.x - u.x, o.y - u.y) < BREAK_R);
      f.brk = foes ? f.brk + dt : Math.max(0, f.brk - dt);
      if (f.ch !== null) {
        f.ch += dt;
        if (f.brk >= BREAK_T) { u.pl.revive_left += 1; this.ev({ k: "rv_fail", p: u.pl.idx }); continue; }
        if (f.ch >= REVIVE_T) {
          u.alive = true; u.hp = u.mx * (REVIVE_HP + (u.pv.long_legs || 0)); u.inv = REVIVE_INV; u.revived = true; u.ph = 0;
          this.effect("heal", u); u.cd = 0.5; u.stun = 0; u.fx = {};
          if (u.skill) u.scd = u.skill.cd;
          this.ev({ k: "revive", u: u.uid });
          continue;
        }
      } else if (f.t >= FOSSIL_LIFE || f.brk >= BREAK_T) continue;
      keep.push(f);
    }
    this.fossils = keep;
  }
  // ── 패시브 (brawl.py 와 같은 이름 · 같은 규칙) ──
  pNearMax(u, pid, r) {
    let m = 0;
    for (const a of this.units) if (a.alive && a.team === u.team && hyp(a.x - u.x, a.y - u.y) < r) m = Math.max(m, a.pv[pid] || 0);
    return m;
  }
  pStart() {
    for (const team of [0, 1]) {
      const v = Math.max(0, ...this.units.filter(u => u.team === team).map(u => u.pv.roar || 0));
      if (v) for (const o of this.units) if (o.team !== team && this.f(o, "weaken") < v) o.fx.weaken = [5.0, v];
    }
  }
  pDf(u, o) {
    let k = 1;
    if (o.clade === "용각류" || o.clade === "장순류") k += this.pNearMax(o, "vigilance", 600);
    let hs = 0;
    for (const a of this.units) if (a.alive && a.team === o.team && hyp(a.x - o.x, a.y - o.y) < 600) hs += a.pv.herd_shield || 0;
    k += Math.min(0.15, hs);
    if (o.pv.phalanx) {
      const n = this.units.filter(a => a.alive && a !== o && a.team === o.team && a.clade === "각룡류" && hyp(a.x - o.x, a.y - o.y) < 600).length;
      k += o.pv.phalanx * Math.min(4, n);
    }
    return k * (1 - (u.pv.hard_beak || 0));
  }
  pMult(u, o, crit) {
    const pv = u.pv;
    let add = 0;
    if (o.hp < o.mx * 0.5) add += pv.blood_scent || 0;
    if (pv.pack_hunt) add += pv.pack_hunt * Math.min(3, this.units.filter(a => a.alive && a !== u && a.team === u.team && a.tgt === o).length);
    if (pv.duel && this.units.filter(a => a.alive && a.team !== u.team && hyp(a.x - u.x, a.y - u.y) < 400).length === 1) add += pv.duel;
    if (pv.thumb_spike && u.ph === 0) add += pv.thumb_spike;
    let k = 1 + add;
    if (crit && pv.bite_force) k *= (1.6 + pv.bite_force) / 1.6;
    return k;
  }
  pOnHit(u, o, dmg) {
    const first = u.ph === 0;
    u.ph += 1;
    const pv = u.pv;
    if (pv.tail_spike && o.alive && this.f(o, "dot") < u.atk * pv.tail_spike) o.fx.dot = [3.0, u.atk * pv.tail_spike];
    if (pv.club_tail && o.alive && this.R() < pv.club_tail) this.doStun(u, o, 0.6, true);
    if (pv.horn_charge && first && o.alive) this.doStun(u, o, pv.horn_charge, true);
    if (pv.strong_teeth) this.heal(u, dmg * pv.strong_teeth);
    if (pv.tail_whip && u.ph % 3 === 0) for (const f of this.near(u, 170, true)) if (f !== o) this.hit(f, this.damage(u.atk * pv.tail_whip, this.effDf(f), 0)[0], u);
  }
  pTaken(o, src, dmg, crit) {
    const pv = o.pv;
    const dodge = (pv.quick_feet || 0) + (o.pdodge > 0 ? 0.5 : 0);
    if (dodge && this.R() < dodge) return null;
    let k = 1 - (pv.frill_threat || 0);
    if (o.hp < o.mx * 0.3) k -= pv.easygoing || 0;
    if (crit) k -= Math.max(pv.curl_up || 0, pv.thick_skull || 0);
    if (this.skilling) {
      if (pv.wary && !o.pused.has("wary")) { o.pused.add("wary"); k -= pv.wary; }
      k -= (pv.insulation || 0) / 3;
    }
    return dmg * Math.max(0.2, k);
  }
  pNurture(o) {
    for (const a of this.units) {
      if (a.alive && a !== o && a.team === o.team && a.pv.nurture && !a.pused.has("nurture") && hyp(a.x - o.x, a.y - o.y) < 600) {
        a.pused.add("nurture"); o.hp = o.mx * a.pv.nurture; return true;
      }
    }
    return false;
  }
  doStun(src, o, t, passive = false) {
    if (src) t *= 1 + (src.pv.head_practice || 0);
    t *= 1 - Math.min(0.8, (o.pv.sturdy_legs || 0) + (o.pv.burrow || 0));
    if (passive && o.capt) t *= DATA.boss_stun;
    o.stun = Math.max(o.stun, t);
  }
  pTick(u, dt) {
    u.pdodge = Math.max(0, u.pdodge - dt);
    if (u.pv.ruminate) { u.pt += dt; if (u.pt >= 5.0) { u.pt = 0; this.heal(u, u.mx * u.pv.ruminate); } }
    if (u.pv.quick_escape && !u.pused.has("escape") && u.hp < u.mx * 0.25) { u.pused.add("escape"); u.pdodge = u.pv.quick_escape; }
  }

  canRevive(pl, f) {
    return pl.revive_left > 0 && !this.ot && f.ch === null && f.u.pl === pl && !f.u.revived && f.t < FOSSIL_LIFE && !this.over;
  }
  revive(pl, uid = null) {
    let f = uid === null ? null : this.fossils.find(x => x.u.uid === uid);
    if (!f) {
      const fs = this.fossils.filter(x => x.u.pl === pl && this.canRevive(pl, x));
      if (!fs.length) return pl.revive_left > 0 ? "되살릴 수 있는 화석이 없어요" : "이번 판 되살리기를 이미 썼어요";
      f = fs.reduce((a, b) => (b.u.power > a.u.power ? b : a));
    }
    if (!this.canRevive(pl, f)) return "이 화석은 되살릴 수 없어요";
    pl.revive_left -= 1; f.ch = 0;
    return null;
  }
  potion(pl) {
    if (pl.potions <= 0) return "약초가 없어요";
    const mine = pl.units.filter(u => u.alive && u.hp < u.mx);
    if (!mine.length) return "다친 공룡이 없어요";
    const u = mine.reduce((a, b) => (b.hp / b.mx < a.hp / a.mx ? b : a));
    pl.potions -= 1; this.heal(u, u.mx * POTION_HEAL);
    return `«${u.name}» 체력 회복`;
  }
  command(pl, cmd) {
    if (!CMDS.includes(cmd)) return false;
    if (cmd === "captain") { if (!this.enemyCaptain(pl.team)) return false; pl.focus = null; pl.focus_t = 0; }
    pl.cmd = cmd;
    return true;
  }
  setFocus(pl, uid, fossil = false) {
    const t = fossil ? this.fossils.find(f => f.u.uid === uid && f.u.team !== pl.team)
      : this.units.find(u => u.uid === uid && u.alive && u.team !== pl.team);
    if (!t) return false;
    pl.focus = t; pl.focus_t = FOCUS_T;
    return true;
  }

  botThink(p, dt) {
    p.bot_t -= dt;
    if (p.bot_t <= 0) {
      p.bot_t = 15 + this.R() * 15;
      const cap = this.captain(p.team), r = this.R();
      if (cap && cap.alive && cap.hp < cap.mx * 0.5 && r < 0.5) p.cmd = "guard";
      else p.cmd = r < 0.6 ? "charge" : (r < 0.85 ? "hill" : "guard");
      const ecap = this.captain(1 - p.team), mine = p.units.filter(u => u.alive && !u.capt);
      if (ecap && ecap.alive && mine.length && this.R() < 0.45) {
        const mx = mine.reduce((a, u) => a + u.x, 0) / mine.length, my = mine.reduce((a, u) => a + u.y, 0) / mine.length;
        if (hyp(ecap.x - mx, ecap.y - my) < 2200) { p.focus = ecap; p.focus_t = FOCUS_T; }
      }
    }
    if (p.revive_left > 0) {
      for (const f of this.fossils) {
        if (f.u.pl === p && f.t > 4 && f.t < 12 && f.brk === 0 && this.canRevive(p, f)) { this.revive(p, f.u.uid); break; }
      }
    }
    if (p.potions > 0 && this.R() < 0.01 && p.units.some(u => u.alive && u.hp < u.mx * 0.35)) this.potion(p);
  }

  tickHill(dt) {
    const [hx, hy, hr] = HILL, cnt = [0, 0];
    for (const u of this.units) if (u.alive && hyp(u.x - hx, u.y - hy) < hr) cnt[u.team]++;
    const owner = cnt[0] && !cnt[1] ? 0 : (cnt[1] && !cnt[0] ? 1 : null);
    if (owner !== null) {
      if (owner !== this.hill_owner) this.hill_t = 0;
      this.hill_owner = owner; this.hill_t += dt;
      if (this.hill_t >= HILL_TICK) { this.hill_t -= HILL_TICK; this.score[owner] += 1; }
    } else if (!(cnt[0] && cnt[1])) { this.hill_owner = null; this.hill_t = 0; }
  }
  finalScore(team) { const c = this.captain(team); return this.score[team] + (c && c.alive ? 10 : 0); }
  checkEnd() {
    for (const team of [0, 1]) {
      const alive = this.units.some(u => u.alive && u.team === team);
      const pending = this.fossils.some(f => f.ch !== null && f.u.team === team);
      if (!alive && !pending) { this.finish(1 - team, "상대 전멸"); return; }
    }
    if (!this.ot && this.t >= TIME) {
      const a = this.finalScore(0), b = this.finalScore(1);
      if (a !== b) this.finish(a > b ? 0 : 1, "시간 종료 · 전장 점수");
      else { this.ot = true; this.ev({ k: "ot" }); }
    } else if (this.ot && this.t >= TIME + OT_TIME) {
      const hp = [0, 1].map(t => this.units.filter(u => u.alive && u.team === t).reduce((a, u) => a + u.hp / u.mx, 0));
      this.finish(hp[0] > hp[1] ? 0 : (hp[1] > hp[0] ? 1 : null), "연장 종료 · 남은 체력");
    }
  }
  finish(winner, why) {
    if (this.over) return;
    this.over = true;
    const win = this.units.filter(u => winner === null || u.team === winner);
    const mvp = (win.length ? win : this.units).reduce((a, b) => (b.dmg > a.dmg ? b : a));
    this.result = { winner, why, score: [this.finalScore(0), this.finalScore(1)], mvp: mvp.uid, time: this.t,
      players: this.players.map(p => ({ kills: p.units.reduce((a, u) => a + u.kills, 0), dmg: Math.floor(p.units.reduce((a, u) => a + u.dmg, 0)),
        taken: Math.floor(p.units.reduce((a, u) => a + u.taken, 0)), captain: p.units.some(u => u.capt),
        capkill: 0 })) };
    this.ev({ k: "end" });
  }

  // ── 화면으로 보내는 상태 ──
  intro() {      // 처음 한 번: 이름 · 종 · 팀
    return { W, H, TIME, OT_TIME, players: this.players.map(p => ({ i: p.idx, name: p.name, team: p.team, human: p.human })),
      units: this.units.map(u => ({ uid: u.uid, p: u.pl.idx, kind: u.kind, name: u.name, clade: u.clade, capt: u.capt, special: u.special, mx: Math.round(u.mx) })) };
  }
  snapshot(forIdx) {   // 0.1초마다
    const me = this.players[forIdx];
    const out = {
      tm: Math.round(this.t * 10) / 10, ot: this.ot, sc: this.score.map(s => Math.round(s * 10) / 10), ho: this.hill_owner, cd: this.capt_dead,
      u: this.units.map(u => [u.uid, Math.round(u.x), Math.round(u.y), Math.round(u.hp), u.alive ? 1 : 0, u.face,
        (u.anim > 0 ? 1 : 0) | (u.stun > 0 ? 2 : 0) | (u.inv > 0 ? 4 : 0), u.kills, Math.round(u.taken)]),
      f: this.fossils.map(f => [f.u.uid, Math.round(f.t * 10) / 10, Math.round(f.brk * 10) / 10, f.ch === null ? -1 : Math.round(f.ch * 10) / 10]),
      fx: this.effects.map(e => [Math.round(e[0] * 100) / 100, e[1], Math.round(e[2]), Math.round(e[3])]),
    };
    if (me) out.me = { cmd: me.cmd, pot: me.potions, rv: me.revive_left, fo: me.focus ? (me.focus.fossil ? -1 - me.focus.u.uid : me.focus.uid) : null, fot: Math.round(me.focus_t) };
    return out;
  }
}
