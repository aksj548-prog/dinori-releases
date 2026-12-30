// 다이노리 대격돌 온라인 — 매칭 · 방 · 입력 중계 (판 안은 계산하지 않는다)
//
// 구조: 모든 컴퓨터가 같은 씨앗으로 같은 판을 돌리고(lockstep), 서버는 입력만 모아 0.05초마다 «묶음»으로 나눠 준다.
//  · 대기열: 같은 (프로토콜 · 게임 버전 · 인원 · 방식) 끼리 묶음. 꽉 차면 바로, 아니면 MAX_WAIT 초 뒤 있는 사람끼리 시작
//    → 모자란 칸은 게임(클라이언트)이 AI 로 채움
//  · 방: 챔피언 선택(draft) → 시작(start) → 모두 준비(ready) → 묶음 전달(T) · 1초마다 상태 해시 비교
//  · 한 컴퓨터가 나가면 그 자리는 모든 컴퓨터에서 같은 순간 AI 가 이어받음 ([team, slot, ["left"]])
//  · 파티(12/18): 코드로 모은 친구끼리 «한 덩어리» 로 같은 팀에 들어간다 — 파티 채널(pcreate · pjoin · pgo …)과 대기열(join 의 party 코드)이 따로 있다.
//    파티원이 모두 대기열에 들어와야 매칭 대상이 되고, 한 명이라도 나가면 파티 전체가 대기열에서 빠진다.
//  · 묶음 주기(12/18): 클라이언트가 join 의 tt(묶음 하나의 스텝 수: 4 → 0.033초 · 6 → 0.05초)로 알려 주면 그 방은 그 주기로 보낸다 (옛 버전은 tt 가 없어 0.05초 그대로).
// 이 파일은 Cloudflare 와 상관없는 순수 로직 — cf_do.js(운영) · local_server.js(시험)가 감싼다.

export const PROTO = 1;
export const TURN_MS = 50;                 // 옛 클라이언트(tt 없음) 묶음 주기
export const TICK_MS = 10;                 // 서버 시계 간격 (0.033초 묶음을 제때 보내려면 촘촘해야 함)
const STEP_MS = 1000 / 120;                // 클라이언트 판 계산 한 스텝
const TT_OK = new Set([4, 6]);
export const DRAFT_MS = 30000;
export const HOLD_MS = 80000;             // 12/24 판 도중 연결이 끊긴 사람의 자리를 이만큼 비워 둠 — 그 안에 돌아오면 같은 판으로 이어짐 (넘으면 AI 가 이어받음)
const REPLAY_CHUNK = 1200;                 // 돌아온 사람에게 놓친 묶음을 나눠 보내는 크기
export const READY_MS = 15000;
const MAX_WAIT = { 1: 20000, 3: 25000, 5: 30000 };
const RANKED_MAX_WAIT = 300000;                                // 랭크는 AI 로 채우지 않으니 상대가 없으면 5분 뒤 접고 알려 줌
const MODES = ["deathmatch", "killrace", "aos", "captain"];
const RANKED_BAN = new Set(["captain"]);                       // 12/30 대장 지키기는 온라인 일반전(3:3 · 5:5)만 — 랭크 · 1:1 은 서버가 거절
const SIZES = [1, 3, 5];
const OPS = new Set(["kd", "ku", "aim", "click", "cancel", "clr", "buy", "sell", "up", "chat"]);
const MAX_CMDS_PER_SEC = 240;
const MAX_ROOMS = 400;
const PARTY_MAX = 5, MAX_PARTIES = 3000;
const PARTY_PENDING_MS = 20000;            // 파티장이 시작한 뒤 파티원이 모두 대기열에 들어와야 하는 시간
const PARTY_BUSY_MS = 150000;              // 매칭 중 표시가 이 시간 뒤엔 저절로 풀림 (알림이 새어도 파티가 영영 잠기지 않게)
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const str = (v, n) => String(v ?? "").slice(0, n);

// 일반전은 카드 표시용, 랭크전은 대기열의 티어 범위 판정에도 사용한다.
function cardRank(rank) {
  const tier = rank?.tier, division = rank?.division;
  if (!Number.isInteger(tier) || !Number.isInteger(division)) return null;
  if (tier === -1 && division === 0) return { tier, division };
  if (tier < 0 || tier > 7 || division < 1 || division > 4) return null;
  return { tier, division: tier === 7 ? 1 : division };
}

// ───── 팀 나누기 도우미 (대난투극 로비도 가져다 씀) — 파티는 쪼개지 않고 한 팀에
// sizes 를 두 팀(각각 cap 명 이하)으로 나눌 수 있나
export function canSplit(sizes, cap) {
  let reach = new Set([0]);
  for (const s of sizes) { const nx = new Set(reach); for (const r of reach) nx.add(r + s); reach = nx; }
  const total = sizes.reduce((a, b) => a + b, 0);
  for (const a of reach) if (a <= cap && total - a <= cap) return true;
  return false;
}

// units: [[client…], …] 먼저 온 순서. 한 팀 cap 명 · 총 total 명을 넘지 않고, 두 팀으로 나눌 수 있는 만큼 앞에서부터 고름
export function packUnits(units, cap, total) {
  const chosen = []; let n = 0;
  for (const u of units) {
    if (n + u.length > total || u.length > cap) continue;
    if (!canSplit([...chosen.map((x) => x.length), u.length], cap)) continue;
    chosen.push(u); n += u.length;
  }
  return chosen;
}

// 고른 덩어리를 두 팀으로: 팀 인원 차이가 가장 적게 (파티는 같은 팀). 반환: 덩어리 번호 → 0 | 1
export function splitUnits(units, cap) {
  const k = units.length;
  let best = null, bc = Infinity;
  for (let mask = 0; mask < (1 << k); mask++) {
    let a = 0, b = 0;
    for (let i = 0; i < k; i++) (mask >> i) & 1 ? (b += units[i].length) : (a += units[i].length);
    if (a > cap || b > cap) continue;
    const cost = Math.abs(a - b) * 4 + ((mask & 1) ? 1 : 0);          // 같으면 첫 덩어리가 0팀
    if (cost < bc) { bc = cost; best = mask; }
  }
  if (best === null) return units.map((_, i) => i % 2);
  return units.map((_, i) => (best >> i) & 1);
}

// 배치 중에는 초기 점수와 가까운 새끼 티어로 취급한다.
const tierOf = c => c.rank.tier === -1 ? 1 : c.rank.tier;

// 인접한 두 티어 안에서 파티를 쪼개지 않고 양 팀을 채울 수 있는 조합을 찾는다.
export function rankedUnits(units, size) {
  let best = null;
  for (let lo = 0; lo < 7; lo++) {
    const states = new Map([[0, []]]);
    const stride = size + 1, full = size * stride + size;
    for (const unit of units) {
      if (!unit.every(c => tierOf(c) >= lo && tierOf(c) <= lo + 1)) continue;
      for (const [pos, chosen] of [...states]) {
        const a = Math.floor(pos / stride), b = pos % stride;
        for (const next of [a + unit.length <= size ? pos + unit.length * stride : -1,
                            b + unit.length <= size ? pos + unit.length : -1]) {
          if (next >= 0 && !states.has(next)) states.set(next, [...chosen, unit]);
        }
      }
      if (states.has(full)) {
        const picked = states.get(full);
        if (!best || picked[0][0].joinedAt < best[0][0].joinedAt) best = picked;
        break;
      }
    }
  }
  return best;
}

export class ClashHall {
  constructor({ now = () => Date.now(), random = Math.random } = {}) {
    this.now = now;
    this.random = random;
    this.queues = new Map();   // 그룹 키 → [client]
    this.rooms = new Map();
    this.clients = new Set();
    this.lastQueueMsg = 0;
    this.lastMatchCheck = 0;
    this.parties = new Map();  // 파티 코드 → {code, members:[client], leader, v, busy, go, goAt, queued:Set}
    this.partySeq = 0;
    this.listeners = new Map();
  }

  // ───── 접속
  connect(send, close) {
    const c = { send, close, state: "new", room: null, team: 0, slot: 0, joinedAt: 0, cmdWindow: 0, cmdCount: 0, hashes: null, party: null, group: null, isParty: false };
    this.clients.add(c);
    return c;
  }

  disconnect(c) {
    this.clients.delete(c);
    this.unlisten(c);
    this.leaveQueue(c);
    if (c.group && !c.room) this.partyAbort(c.group, "파티원이 매칭에서 나갔어요", c);
    if (c.party) this.partyRemove(c);
    const room = c.room;
    if (!room) return;
    if (room.phase === "game" && c.tok && !c.done && !c.bye && !c.gone && !room.desynced) {
      c.held = true; c.heldEnd = this.now() + HOLD_MS;     // 12/24 끊겨도 판은 계속 — 자리는 잠시 비워 둠 (돌아오면 resume)
      c.send = () => {};
      room.cmds.push([c.team, c.slot, ["away"]]);          // 12/25 돌아올 때까지 그 공룡은 AI 가 대신 조종 (모든 클라이언트가 같은 순서로 받음)
      return;
    }
    c.room = null;
    c.gone = true;
    if (room.ranked && room.phase !== "game") return this.abortRanked(room);
    if (room.phase === "game" || room.phase === "loading") {
      room.cmds.push([c.team, c.slot, ["left"]]);
    }
    if (room.players.every((p) => p.gone)) this.rooms.delete(room.id);
  }

  message(c, m) {
    if (!m || typeof m !== "object") return;
    switch (m.t) {
      case "join": return this.join(c, m);
      case "leave": return this.leave(c);
      case "plisten": return this.listen(c, m);
      case "pinvite": return this.invite(c, m);
      case "panswer": return this.answer(c, m);
      case "pchat": return this.chat(c, m);
      case "pconfig": case "pleader": case "pready": return this.updateParty(c, m);
      case "pcreate": return this.pcreate(c, m);
      case "pjoin": return this.pjoin(c, m);
      case "pleave": return this.partyRemove(c);
      case "pkick": return this.pkick(c, m);
      case "pgo": return this.pgo(c, m);
      case "pidle": return this.pidle(c);
      case "pick": return this.pick(c, m);
      case "ready": return this.ready(c);
      case "resume": return this.resume(c, m);
      case "bye": c.bye = true; return;
      case "c": return this.commands(c, m);
      case "h": return this.hash(c, m);
      case "done": c.done = true; return;
    }
  }

  // ───── 대기열
  join(c, m) {
    if (c.state !== "new" || c.isParty) return;
    const size = Number(m.size), mode = str(m.mode, 16);
    if (m.proto !== PROTO) return this.fail(c, "게임 버전이 서버와 맞지 않아요. 업데이트해 주세요.");
    if (!SIZES.includes(size) || !MODES.includes(mode)) return this.fail(c, "지원하지 않는 방식이에요.");
    if (this.rooms.size >= MAX_ROOMS) return this.fail(c, "서버가 가득 찼어요. 잠시 뒤 다시 해 주세요.");
    const ranked = m.ranked === true;
    if (ranked && RANKED_BAN.has(mode)) return this.fail(c, "이 방식은 랭크에서 열리지 않아요.");
    if (mode === "captain" && size === 1) return this.fail(c, "대장 지키기는 3:3 · 5:5 에서만 열려요.");
    const rank = cardRank(m.rank);
    if (ranked && !rank) return this.fail(c, "랭크 정보를 확인해 주세요.");
    let party = null;
    if (m.party) {                                              // 파티로 들어옴 — 파티장이 시작한 파티여야 하고 방식이 같아야 함
      party = this.parties.get(str(m.party, 8).toUpperCase());
      if (!party || !party.busy || !party.go || party.go.game !== "clash") return this.fail(c, "파티 정보가 맞지 않아요. 파티장이 다시 시작해 주세요.");
      if (size < 2 || size !== party.go.size || mode !== party.go.mode || !!party.go.ranked !== ranked) return this.fail(c, "파티가 정한 방식과 달라요.");
      if (party.modern) {
        const member = party.members.find(x => x.pass && x.pass === m.pass);
        if (!member || party.v !== m.v || party.go.map !== m.map) return this.fail(c, "파티 참가 정보를 다시 확인해 주세요.");
        member.pass = null;
        m.nick = member.nick;
      }
      if (party.queued.size >= party.members.length) return this.fail(c, "이미 파티원이 모두 들어왔어요.");
    }
    c.nick = str(m.nick, 16) || "공룡";
    c.aid = m.aid ?? null;
    c.size = size; c.mode = mode;
    c.rank = rank; c.ranked = ranked;
    c.map = str(m.map, 24);
    c.version = str(m.v, 24);
    c.kind = str(m.kind, 32);
    c.instincts = Array.isArray(m.instincts) ? m.instincts.slice(0, 2).map((x) => str(x, 24)) : [];
    c.runes = Array.isArray(m.runes) ? m.runes.slice(0, 2).map((x) => str(x, 24)) : [];
    c.tt = TT_OK.has(Number(m.tt)) ? Number(m.tt) : 6;           // 묶음 하나의 스텝 수 (4 → 0.033초) — 같은 값끼리만 한 방
    c.state = "queue";
    c.joinedAt = this.now();
    if (party) { c.group = party; party.queued.add(c); }
    if (party && ranked) {
      const tiers = [...party.queued].map(tierOf);
      if (Math.max(...tiers) - Math.min(...tiers) > 1)
        return this.partyAbort(party, "랭크 파티는 티어 차이가 1단계 이내여야 해요.", null);
    }
    const key = `${PROTO}|${c.version}|${size}|${mode}|${c.tt}|${ranked ? "ranked" : "normal"}`;
    c.groupKey = key;
    if (!this.queues.has(key)) this.queues.set(key, []);
    this.queues.get(key).push(c);
    this.sendQueue(c, this.queues.get(key));
  }

  leave(c) {
    if (c.state === "queue") {
      const grp = c.group;
      this.leaveQueue(c); c.state = "new"; c.group = null;
      if (grp) { grp.queued.delete(c); this.partyAbort(grp, "파티원이 매칭을 취소했어요", c); }
    }
  }

  leaveQueue(c) {
    if (c.state !== "queue") return;
    const list = this.queues.get(c.groupKey);
    if (!list) return;
    const i = list.indexOf(c);
    if (i >= 0) list.splice(i, 1);
    if (!list.length) this.queues.delete(c.groupKey);
  }

  sendQueue(c, list) {
    const n = c.ranked ? list.filter(p => Math.abs(tierOf(p) - tierOf(c)) <= 1).length : list.length;
    c.send({ t: "queue", ranked: c.ranked, n, need: c.size * 2, wait: Math.floor((this.now() - c.joinedAt) / 1000), max: c.ranked ? 0 : Math.floor(MAX_WAIT[c.size] / 1000) });
  }

  fail(c, msg) { c.send({ t: "error", msg }); }

  // 대기열 → «덩어리» 목록: 혼자 온 사람은 1명짜리, 파티는 모두 들어온 경우만 한 덩어리 (먼저 온 순서)
  unitsOf(list) {
    const seen = new Set(), out = [];
    for (const c of list) {
      const p = c.group;
      if (!p) { out.push([c]); continue; }
      if (seen.has(p)) continue;
      seen.add(p);
      const mem = list.filter((x) => x.group === p);
      if (mem.length === p.members.length) out.push(mem);
    }
    return out;
  }

  takeOut(list, chosen) {
    const gone = new Set(chosen.flat());
    for (let i = list.length - 1; i >= 0; i--) if (gone.has(list[i])) list.splice(i, 1);
  }

  matchmake() {
    const now = this.now();
    this.partyExpire(now);
    for (const [key, list] of [...this.queues]) {
      if (!list.length) { this.queues.delete(key); continue; }
      const size = list[0].size, need = size * 2;
      if (list[0].ranked) {
        while (list.length >= need) {
          const chosen = rankedUnits(this.unitsOf(list), size);
          if (!chosen) break;
          this.takeOut(list, chosen);
          this.makeRoom(chosen.flat(), chosen);
        }
        for (const c of [...list]) {                           // 비슷한 티어 상대가 5분 넘게 없으면 접음 (파티는 통째로)
          if (!list.includes(c) || now - c.joinedAt < RANKED_MAX_WAIT) continue;
          const msg = "비슷한 티어의 상대를 찾지 못했어요. 잠시 뒤 다시 시도해 주세요.";
          if (c.group) this.partyAbort(c.group, msg, null);
          else { this.leaveQueue(c); c.state = "new"; this.fail(c, msg); }
        }
        if (!list.length) this.queues.delete(key);
        continue;
      }
      for (;;) {                                               // 꽉 차면 바로
        const chosen = packUnits(this.unitsOf(list), size, need);
        if (chosen.reduce((a, u) => a + u.length, 0) !== need) break;
        this.takeOut(list, chosen);
        this.makeRoom(chosen.flat(), chosen);
      }
      for (;;) {                                               // 오래 기다렸으면 있는 사람끼리 (모자란 칸은 AI)
        const units = this.unitsOf(list);
        if (!units.length || now - units[0][0].joinedAt < MAX_WAIT[size]) break;
        const chosen = packUnits(units, size, need);
        this.takeOut(list, chosen);
        this.makeRoom(chosen.flat(), chosen);
      }
      if (!list.length) this.queues.delete(key);
    }
  }

  makeRoom(humans, units = humans.map((c) => [c])) {
    const first = humans[0];
    const id = Math.floor(this.random() * 2 ** 40).toString(36);
    const room = {
      id, ranked: first.ranked, size: first.size, mode: first.mode, map: first.map, phase: "draft", players: [], cmds: [], turn: 0,
      seed: Math.floor(this.random() * 2 ** 31), draftEnd: this.now() + DRAFT_MS, readyEnd: 0, nextTurn: 0, hashes: new Map(),
      desynced: false, log: [], tt: first.tt || 6, turnMs: (first.tt || 6) * STEP_MS,
    };
    const next = [0, 0];
    const hasParty = units.some((u) => u.length > 1);
    const teamOf = new Map();
    if (hasParty) splitUnits(units, first.size).forEach((tm, i) => units[i].forEach((c) => teamOf.set(c, tm)));
    humans.forEach((c, i) => {                // 혼자 온 사람끼리는 들어온 순서대로 0팀 · 1팀 번갈아, 파티는 한 팀에
      const team = hasParty ? teamOf.get(c) : i % 2;
      c.state = "room"; c.room = room; c.team = team; c.slot = next[team]++; c.done = false; c.ready = false; c.gone = false;
      c.pickKind = c.kind; c.lock = false;
      c.tok = Math.floor(this.random() * 2 ** 52).toString(36) + Math.floor(this.random() * 2 ** 52).toString(36);
      c.held = false; c.bye = false;
      room.players.push(c);
    });
    for (const c of humans) if (c.group) { const g = c.group; g.queued.delete(c); c.group = null; if (!g.queued.size) this.partyIdle(g); }
    this.rooms.set(id, room);
    const players = room.players.map((p) => ({ team: p.team, slot: p.slot, nick: p.nick }));
    for (const p of room.players) {
      p.send({ t: "matched", ranked: room.ranked, room: id, size: room.size, mode: room.mode, map: room.map, you: { team: p.team, slot: p.slot }, players, pick_secs: DRAFT_MS / 1000, tt: room.tt, tok: p.tok });
    }
    this.sendPicks(room);
  }

  // ───── 챔피언 선택
  sendPicks(room, deniedTo = null) {
    const p = room.players.filter((x) => !x.gone).map((x) => ({ team: x.team, slot: x.slot, kind: x.pickKind, lock: x.lock }));
    for (const x of room.players) if (!x.gone) x.send({ t: "picks", p, denied: x === deniedTo });
  }

  pick(c, m) {
    const room = c.room;
    if (!room || room.phase !== "draft" || c.lock) return;
    const kind = str(m.kind, 32);
    if (m.lock) {
      const clash = room.players.some((x) => x !== c && !x.gone && x.team === c.team && x.lock && x.pickKind === kind);
      if (clash) return this.sendPicks(room, c);
      c.lock = true;
    }
    if (Array.isArray(m.instincts) && m.instincts.length === 2) c.instincts = m.instincts.map((x) => str(x, 24));   // 고르는 동안 바꾼 본능 · 각인도 반영
    if (Array.isArray(m.runes) && m.runes.length === 2) c.runes = m.runes.map((x) => str(x, 24));
    c.pickKind = kind;
    this.sendPicks(room);
    if (room.players.every((x) => x.gone || x.lock)) this.startRoom(room);
  }

  abortRanked(room) {
    this.rooms.delete(room.id);
    room.phase = "cancelled";
    for (const p of room.players) {
      p.room = null;
      p.state = "new";
      if (!p.gone) this.fail(p, "참가자가 준비를 마치지 못해 랭크 매칭이 취소됐어요.");
    }
  }

  startRoom(room) {
    if (room.phase !== "draft") return;
    room.phase = "loading";
    room.readyEnd = this.now() + READY_MS;
    const players = room.players.filter((p) => !p.gone).map((p) => ({ team: p.team, slot: p.slot, nick: p.nick, rank: p.rank, kind: p.pickKind, instincts: p.instincts, runes: p.runes }));
    for (const p of room.players) if (!p.gone) p.send({ t: "start", ranked: room.ranked, size: room.size, mode: room.mode, map: room.map, seed: room.seed, players, tt: room.tt });
  }

  ready(c) {
    const room = c.room;
    if (!room || room.phase !== "loading") return;
    c.ready = true;
    if (room.players.every((x) => x.gone || x.ready)) this.go(room);
  }

  go(room) {
    if (room.phase !== "loading") return;
    room.phase = "game";
    room.nextTurn = this.now() + 300;      // 느린 컴퓨터도 첫 묶음을 받을 시간
    for (const p of room.players) if (!p.gone) p.send({ t: "go", tt: room.tt });
  }

  // ───── 판 진행
  commands(c, m) {
    const room = c.room;
    if (!room || room.phase !== "game" || !Array.isArray(m.c)) return;
    const t = this.now();
    if (t - c.cmdWindow > 1000) { c.cmdWindow = t; c.cmdCount = 0; }
    for (const cmd of m.c.slice(0, 40)) {
      if (!Array.isArray(cmd) || cmd.length > 4 || typeof cmd[0] !== "string" || !OPS.has(cmd[0])) continue;
      if (++c.cmdCount > MAX_CMDS_PER_SEC) return;
      if (cmd[0] === "chat") {            // 12/25 판 안 채팅 — 글자만 · 80자 · 0.5초에 한 번 (모두에게 그대로 전달되는 명령이라 서버가 한 번 걸러 줌)
        if (typeof cmd[1] !== "string" || t < (c.nextRoomChat || 0)) continue;
        c.nextRoomChat = t + 500;
        room.cmds.push([c.team, c.slot, ["chat", cmd[1].slice(0, 80), cmd[2] ? 1 : 0]]);
        continue;
      }
      room.cmds.push([c.team, c.slot, cmd]);
    }
  }

  // ───── 재접속 (12/24) — 끊긴 사람이 같은 방·같은 칸으로 돌아옴. 놓친 묶음은 기록에서 다시 보내 줌
  resume(c, m) {
    if (c.state !== "new" || c.isParty) return;
    const room = this.rooms.get(str(m.room, 16));
    const idx = room ? room.players.findIndex((p) => p.team === m.team && p.slot === m.slot) : -1;
    const old = idx >= 0 ? room.players[idx] : null;
    if (!room || room.phase !== "game" || room.desynced || !old || old.gone || !old.tok || old.tok !== str(m.tok, 40)) {
      c.send({ t: "rfail" });
      return;
    }
    if (!old.held) { old.send = () => {}; old.room = null; old.gone = true; try { old.close(); } catch { /* 이미 닫힘 */ } }   // 아직 끊김을 모르는 옛 연결은 정리
    for (const k of ["nick", "aid", "size", "mode", "rank", "ranked", "map", "version", "kind", "instincts", "runes", "tt", "pickKind", "team", "slot", "tok"]) c[k] = old[k];
    c.state = "room"; c.room = room; c.done = false; c.ready = true; c.gone = false; c.held = false; c.bye = false; c.lock = true;
    c.cmdWindow = 0; c.cmdCount = 0;
    old.held = false; old.gone = true; old.room = null;
    room.players[idx] = c;
    const from = Math.max(0, Math.floor(Number(m.n)) || 0), to = room.turn;
    const byN = new Map();
    for (let i = room.log.length - 1; i >= 0 && room.log[i][0] >= from; i--) byN.set(room.log[i][0], room.log[i][1]);
    room.cmds.push([c.team, c.slot, ["back"]]);            // 12/25 AI 가 조종하던 공룡을 되돌려 받음 (놓친 묶음 뒤 다음 묶음에 실림)
    c.send({ t: "resumed", turn: to });
    for (let a = from; a < to; a += REPLAY_CHUNK) {
      const b = Math.min(to, a + REPLAY_CHUNK), list = [];
      for (let n = a; n < b; n++) if (byN.has(n)) list.push([n, byN.get(n)]);
      c.send({ t: "R", a, b, c: list });
    }
    if (from >= to) c.send({ t: "R", a: to, b: to, c: [] });
  }

  hash(c, m) {
    const room = c.room;
    if (!room || room.phase !== "game" || room.desynced) return;
    const n = Number(m.n);
    if (!Number.isInteger(n)) return;
    let rec = room.hashes.get(n);
    if (!rec) { rec = new Map(); room.hashes.set(n, rec); }
    rec.set(c, str(m.h, 16));
    const live = room.players.filter((p) => !p.gone && !p.held);
    if (rec.size >= live.length) {
      const vals = new Set(rec.values());
      if (vals.size > 1) {
        room.desynced = true;
        for (const p of live) p.send({ t: "desync", n });
      }
      room.hashes.delete(n);
    }
    if (room.hashes.size > 60) room.hashes.delete(room.hashes.keys().next().value);
  }

  // ───── 파티 (코드로 모은 친구 — 같은 팀으로 매칭)
  // 파티 창에서 대기 중인 접속만 초대를 받는다. 운영에서는 계정 서버가 확인한 닉네임을 사용한다.
  listen(c, m) {
    if (c.party || c.state !== "new" || c.isParty || m.lobby !== 2) return;
    c.isParty = true;
    c.nick = str(m.nick, 16).trim();
    c.version = str(m.v, 24);
    c.kind = str(m.kind, 32);
    if (!c.nick) return this.fail(c, "온라인 닉네임을 확인해 주세요.");
    const key = c.nick.toLowerCase();
    if (this.listeners.has(key)) return this.fail(c, "다른 창에서 초대를 받고 있어요.");
    this.listeners.set(key, c);
    c.send({ t: "plistening" });
  }

  unlisten(c) {
    const key = c.nick?.toLowerCase();
    if (this.listeners.get(key) === c) this.listeners.delete(key);
    this.clearInvite(c);
  }

  clearInvite(c, reason) {
    if (!c.invite) return;
    const { party, id } = c.invite;
    party.invites.delete(c);
    c.invite = null;
    if (reason) c.send({ t: "pexpired", id, msg: reason });
  }

  resetParty(p, keepInvites = false) {
    p.rev++;
    for (const x of p.members) x.prepared = false;
    if (keepInvites && p.members.length < p.config.size) return;
    for (const x of p.invites) this.clearInvite(x, "파티 구성이 바뀌었어요. 초대를 다시 받아 주세요.");
  }

  invite(c, m) {
    const p = c.party;
    if (!p?.modern || p.leader !== c || p.busy) return;
    const now = this.now();
    if (p.members.length >= p.config.size) return this.fail(c, "빈자리가 없어요.");
    if (now < (c.nextInvite || 0)) return this.fail(c, "잠시 후 다시 초대해 주세요.");
    c.nextInvite = now + 2000;
    const to = this.listeners.get(str(m.nick, 16).trim().toLowerCase());
    if (!to || to.version !== p.v || to.party || to.invite || (to.blockUntil || 0) > now ||
        p.members.some(x => x.nick === to.nick)) return this.fail(c, "지금 초대할 수 없어요. 닉네임과 초대 대기 상태를 확인해 주세요.");
    if (p.invites.size >= p.config.size - p.members.length) return this.fail(c, "보낸 초대의 응답을 기다리고 있어요.");
    const id = ++this.partySeq;
    to.invite = { id, party: p, until: now + 30000 };
    p.invites.add(to);
    to.send({ t: "pinvite", id, nick: c.nick, config: p.config, seconds: 30 });
    c.send({ t: "pnotice", msg: to.nick + " 님에게 초대를 보냈어요." });
  }

  answer(c, m) {
    const inv = c.invite;
    if (!inv || inv.id !== m.id) return;
    const p = inv.party;
    if (inv.until <= this.now() || this.parties.get(p.code) !== p || p.busy)
      return this.clearInvite(c, "초대가 만료됐어요.");
    this.clearInvite(c);
    if (m.accept !== true) {
      c.blockUntil = this.now() + 10000;
      p.leader.send({ t: "pnotice", msg: c.nick + " 님이 초대를 거절했어요." });
      return;
    }
    this.pjoin(c, { code: p.code, v: c.version, nick: c.nick, kind: c.kind, lobby: 2 });
  }

  config(m, n) {
    if (m.game === "brawl") return { game: "brawl", size: 5, mode: "brawl", map: "" };
    const size = Number(m.size), mode = str(m.mode, 16);
    if (m.game !== "clash" || ![3, 5].includes(size) || size < n || !MODES.includes(mode)) return null;
    if (m.ranked === true && RANKED_BAN.has(mode)) return null;
    const map = mode === "captain" ? "hill" : mode === "aos" ? (size === 3 ? "canyon" : "rift") : (size === 3 ? "volcano" : "plain");
    return { game: "clash", size, mode, map, ...(m.ranked === true ? {ranked: true} : {}) };
  }

  updateParty(c, m) {
    const p = c.party;
    if (!p?.modern || p.busy) return;
    if (m.t === "pready") {
      if (p.leader === c || m.rev !== p.rev || c.prepared === (m.ready === true)) return;
      c.prepared = m.ready === true;
    } else {
      if (p.leader !== c || m.rev !== p.rev) return;
      if (m.t === "pleader") {
        const next = p.members[m.i];
        if (!next || next === c) return;
        p.leader = next;
      } else {
        const cfg = this.config(m, p.members.length);
        if (!cfg) return this.fail(c, "파티 인원과 경기 방식을 확인해 주세요.");
        if (cfg.size === p.config.size && cfg.mode === p.config.mode && !!cfg.ranked === !!p.config.ranked) return;
        p.config = cfg;
      }
      this.resetParty(p);
    }
    this.partyCast(p);
  }

  chat(c, m) {
    const p = c.party, now = this.now();
    if (!p?.modern || (c.nextChat || 0) > now) return;
    const text = str(m.text, 64).replace(/[\x00-\x1f\x7f]/g, " ").trim();
    if (!text) return;
    c.nextChat = now + 700;
    for (const x of p.members) x.send({ t: "pchat", nick: c.nick, text });
  }

  partyView(p, c) {
    return { t: "party", code: p.code, v: p.v, lobby: p.modern ? 2 : 1, config: p.config, rev: p.rev,
      members: p.members.map(x => ({ nick: x.nick, kind: x.kind, ready: x === p.leader || x.prepared })), leader: p.members.indexOf(p.leader),
      you: p.members.indexOf(c), busy: p.busy, game: p.go ? p.go.game : null };
  }

  partyCast(p) {
    for (const c of p.members) c.send(this.partyView(p, c));
  }

  pcreate(c, m) {
    if (c.party || c.state !== "new") return this.fail(c, "이미 파티에 있어요");
    if (this.parties.size >= MAX_PARTIES) return this.fail(c, "지금은 파티를 만들 수 없어요. 잠시 뒤 다시 해 주세요.");
    let code = "";
    do { code = Array.from({ length: 5 }, () => CODE_CHARS[Math.floor(this.random() * CODE_CHARS.length)]).join(""); } while (this.parties.has(code));
    c.isParty = true;
    c.nick = str(m.nick, 16) || "공룡";
    c.version = str(m.v, 24);
    const p = { code, members: [c], leader: c, v: c.version, busy: false, go: null, goAt: 0, queued: new Set(), goId: 0 };
    this.unlisten(c);
    c.party = p;
    c.kind = str(m.kind, 32);
    p.modern = m.lobby === 2;
    p.config = this.config(m, 1) || this.config({ game: "clash", mode: "killrace", size: 5 }, 1);
    p.rev = 1;
    p.invites = new Set();
    this.parties.set(code, p);
    this.partyCast(p);
  }

  pjoin(c, m) {
    if (c.party || c.state !== "new") return this.fail(c, "이미 파티에 있어요");
    const p = this.parties.get(str(m.code, 8).toUpperCase().trim());
    if (!p) return this.fail(c, "없는 파티 코드예요. 코드를 다시 확인해 주세요.");
    if (p.busy) return this.fail(c, "지금 매칭 중인 파티예요. 잠시 뒤 다시 들어와 주세요.");
    if (p.modern && m.lobby !== 2) return this.fail(c, "파티에 참여하려면 게임을 업데이트해 주세요.");
    if (p.modern && p.members.length >= p.config.size) return this.fail(c, "선택한 경기의 팀 정원이 찼어요.");
    if (p.modern && p.members.some(x => x.nick === str(m.nick, 16))) return this.fail(c, "이미 파티에 참여했어요.");
    if (p.members.length >= PARTY_MAX) return this.fail(c, "파티가 가득 찼어요 (최대 5명).");
    if (str(m.v, 24) !== p.v) return this.fail(c, `게임 버전이 파티장과 달라요 (파티장 ${p.v || "?"}). 업데이트해 주세요.`);
    c.isParty = true;
    c.nick = str(m.nick, 16) || "공룡";
    c.version = p.v;
    this.unlisten(c);
    c.kind = str(m.kind, 32);
    c.party = p;
    p.members.push(c);
    this.resetParty(p, true);
    this.partyCast(p);
  }

  partyRemove(c) {
    const p = c.party;
    if (!p) return;
    c.party = null;
    const i = p.members.indexOf(c);
    if (i >= 0) p.members.splice(i, 1);
    this.resetParty(p);
    if (p.leader === c) p.leader = p.members[0];
    if (p.busy) this.partyAbort(p, "파티원이 파티를 나갔어요", null);
    if (!p.members.length) { this.parties.delete(p.code); return; }
    this.partyCast(p);
  }

  pkick(c, m) {
    const p = c.party;
    if (!p || p.leader !== c || p.busy) return;
    if (p.modern && m.rev !== p.rev) return;
    const t = p.members[Number(m.i)];
    if (!t || t === c) return;
    t.send({ t: "pclosed", msg: "파티에서 내보내졌어요" });
    t.party = null;
    p.members.splice(p.members.indexOf(t), 1);
    this.resetParty(p);
    this.partyCast(p);
  }

  // 파티장이 «시작» — 모든 파티원에게 알려 각자 대기열(대격돌) · 로비(대난투극)에 들어가게 함
  pgo(c, m) {
    const p = c.party;
    if (!p || p.leader !== c) return;
    if (p.busy) return this.fail(c, "이미 매칭을 시작했어요");
    const game = str(m.game, 8), n = p.members.length;
    let go = null;
    if (game === "clash") {
      const size = Number(m.size), mode = str(m.mode, 16);
      if (![3, 5].includes(size) || !MODES.includes(mode)) return this.fail(c, "파티는 3:3 · 5:5 에서만 쓸 수 있어요.");
      if (m.ranked === true && RANKED_BAN.has(mode)) return this.fail(c, "이 방식은 랭크에서 열리지 않아요.");
      if (n > size) return this.fail(c, `파티 인원(${n}명)이 ${size}:${size} 보다 많아요.`);
      go = { game, size, mode, map: str(m.map, 24), ...(m.ranked === true ? {ranked:true} : {}) };
    } else if (game === "brawl") {
      go = { game, size: 5, mode: "brawl", map: "" };
    } else return this.fail(c, "지원하지 않는 방식이에요.");
    if (p.modern) {
      if (p.rev !== m.rev || p.config.size !== go.size || p.config.mode !== go.mode || p.config.map !== go.map || !!p.config.ranked !== !!go.ranked)
        return this.fail(c, "경기 방식이 바뀌었어요. 파티에서 다시 확인해 주세요.");
      if (p.members.some(x => x !== c && !x.prepared)) return this.fail(c, "모든 파티원이 준비해야 시작할 수 있어요.");
      for (const x of p.invites) this.clearInvite(x, "매칭을 시작한 파티예요.");
    }
    p.busy = true; p.go = go; p.goAt = this.now(); p.goId++; p.queued = new Set();
    for (const x of p.members) {
      x.pass = p.modern ? crypto.randomUUID() : null;
      x.send({ t: "pgo", id: p.goId, n, ...go, pass: x.pass });
    }
    this.partyCast(p);
  }

  pidle(c) {
    const p = c.party;
    if (!p || !p.busy) return;
    this.partyAbort(p, "파티 매칭이 취소됐어요.", null);
  }

  partyIdle(p) {
    p.busy = false; p.go = null; p.queued.clear();
    this.resetParty(p);
    this.partyCast(p);
  }

  // 파티 매칭을 접음 — 대기열에 들어와 있던 파티원을 모두 빼고(알림), 파티는 다시 쉬는 상태로
  partyAbort(p, msg, except) {
    for (const c of [...p.queued]) {
      p.queued.delete(c);
      if (c === except) continue;
      if (c.state === "queue") {
        this.leaveQueue(c); c.state = "new"; c.group = null;
        if (msg) c.send({ t: "error", msg });
      }
    }
    if (except) { except.group = null; }
    if (p.busy && msg) for (const x of p.members) x.send({ t: "pabort", msg });
    if (p.busy) this.partyIdle(p);
  }

  partyExpire(now) {
    for (const p of this.parties.values()) {
      for (const x of p.invites) if (x.invite.until <= now) this.clearInvite(x, "초대가 만료됐어요.");
      if (!p.busy) continue;
      if (p.queued.size < p.members.length && now - p.goAt > PARTY_PENDING_MS && p.go && p.go.game === "clash") this.partyAbort(p, "파티원이 모두 매칭에 들어오지 못했어요", null);
      else if (now - p.goAt > PARTY_BUSY_MS) this.partyAbort(p, "파티 매칭 시간이 지났어요.", null);
    }
  }

  // 대난투극 로비가 «이 코드 파티가 지금 시작했나 · 몇 명인가» 를 물어봄
  partyInfo(code, pass) {
    const p = this.parties.get(str(code, 8).toUpperCase());
    if (!p) return { ok: false };
    if (p.modern && p.go && p.go.game === "brawl") {             // 대난투극 로비도 대격돌처럼 파티원에게만 준 일회용 통행권이 있어야 들어옴
      const member = pass ? p.members.find((x) => x.pass && x.pass === pass) : null;
      if (!member) return { ok: false };
      member.pass = null;
    }
    return { ok: true, code: p.code, n: p.members.length, busy: p.busy, game: p.go ? p.go.game : null, id: p.goId };
  }

  // ───── 시계: TICK_MS 마다 호출
  tick() {
    const now = this.now();
    if (now - this.lastMatchCheck >= 500) { this.lastMatchCheck = now; this.matchmake(); }
    if (now - this.lastQueueMsg >= 1000) {
      this.lastQueueMsg = now;
      for (const list of this.queues.values()) for (const c of list) this.sendQueue(c, list);
    }
    for (const room of [...this.rooms.values()]) {
      if (room.phase === "draft" && now >= room.draftEnd) this.startRoom(room);
      else if (room.phase === "loading" && now >= room.readyEnd) room.ranked ? this.abortRanked(room) : this.go(room);
      else if (room.phase === "game") {
        let sent = 0;
        if (now - room.nextTurn > 1000) room.nextTurn = now;       // 서버가 오래 멈췄다 돌아오면 한꺼번에 몰아 보내지 않음
        while (now >= room.nextTurn && sent < 4) {
          const cmds = room.cmds; room.cmds = [];
          const msg = cmds.length ? { t: "T", n: room.turn, c: cmds } : { t: "T", n: room.turn };
          if (cmds.length) room.log.push([room.turn, cmds]);
          room.turn++; room.nextTurn += room.turnMs; sent++;
          for (const p of room.players) if (!p.gone && !p.held) p.send(msg);
        }
      }
      if (room.phase === "game") {                                   // 자리를 비워 둔 시간이 지나면 AI 가 이어받음
        for (const p of room.players) {
          if (p.held && now >= p.heldEnd) { p.held = false; p.gone = true; p.room = null; room.cmds.push([p.team, p.slot, ["left"]]); }
        }
      }
      if (room.players.every((p) => p.gone)) this.rooms.delete(room.id);
    }
  }

  stats() {
    let waiting = 0;
    for (const l of this.queues.values()) waiting += l.length;
    return { waiting, rooms: this.rooms.size };
  }
}
