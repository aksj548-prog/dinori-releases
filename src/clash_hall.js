// 다이노리 대격돌 온라인 — 매칭 · 방 · 입력 중계 (판 안은 계산하지 않는다)
//
// 구조: 모든 컴퓨터가 같은 씨앗으로 같은 판을 돌리고(lockstep), 서버는 입력만 모아 0.05초마다 «묶음»으로 나눠 준다.
//  · 대기열: 같은 (프로토콜 · 게임 버전 · 인원 · 방식) 끼리 묶음. 꽉 차면 바로, 아니면 MAX_WAIT 초 뒤 있는 사람끼리 시작
//    → 모자란 칸은 게임(클라이언트)이 AI 로 채움
//  · 방: 챔피언 선택(draft) → 시작(start) → 모두 준비(ready) → 묶음 전달(T) · 1초마다 상태 해시 비교
//  · 한 컴퓨터가 나가면 그 자리는 모든 컴퓨터에서 같은 순간 AI 가 이어받음 ([team, slot, ["left"]])
// 이 파일은 Cloudflare 와 상관없는 순수 로직 — cf_do.js(운영) · local_server.js(시험)가 감싼다.

export const PROTO = 1;
export const TURN_MS = 50;
export const DRAFT_MS = 30000;
export const READY_MS = 15000;
const MAX_WAIT = { 1: 20000, 3: 25000, 5: 30000 };
const MODES = ["deathmatch", "killrace", "aos"];
const SIZES = [1, 3, 5];
const OPS = new Set(["kd", "ku", "aim", "click", "cancel", "clr", "buy", "sell", "up"]);
const MAX_CMDS_PER_SEC = 240;
const MAX_ROOMS = 400;

const str = (v, n) => String(v ?? "").slice(0, n);

export class ClashHall {
  constructor({ now = () => Date.now(), random = Math.random } = {}) {
    this.now = now;
    this.random = random;
    this.queues = new Map();   // 그룹 키 → [client]
    this.rooms = new Map();
    this.clients = new Set();
    this.lastQueueMsg = 0;
    this.lastMatchCheck = 0;
  }

  // ───── 접속
  connect(send, close) {
    const c = { send, close, state: "new", room: null, team: 0, slot: 0, joinedAt: 0, cmdWindow: 0, cmdCount: 0, hashes: null };
    this.clients.add(c);
    return c;
  }

  disconnect(c) {
    this.clients.delete(c);
    this.leaveQueue(c);
    const room = c.room;
    if (!room) return;
    c.room = null;
    c.gone = true;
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
      case "pick": return this.pick(c, m);
      case "ready": return this.ready(c);
      case "c": return this.commands(c, m);
      case "h": return this.hash(c, m);
      case "done": c.done = true; return;
    }
  }

  // ───── 대기열
  join(c, m) {
    if (c.state !== "new") return;
    const size = Number(m.size), mode = str(m.mode, 16);
    if (m.proto !== PROTO) return this.fail(c, "게임 버전이 서버와 맞지 않아요. 업데이트해 주세요.");
    if (!SIZES.includes(size) || !MODES.includes(mode)) return this.fail(c, "지원하지 않는 방식이에요.");
    if (this.rooms.size >= MAX_ROOMS) return this.fail(c, "서버가 가득 찼어요. 잠시 뒤 다시 해 주세요.");
    c.nick = str(m.nick, 16) || "공룡";
    c.aid = m.aid ?? null;
    c.size = size; c.mode = mode;
    c.map = str(m.map, 24);
    c.version = str(m.v, 24);
    c.kind = str(m.kind, 32);
    c.instincts = Array.isArray(m.instincts) ? m.instincts.slice(0, 2).map((x) => str(x, 24)) : [];
    c.runes = Array.isArray(m.runes) ? m.runes.slice(0, 2).map((x) => str(x, 24)) : [];
    c.state = "queue";
    c.joinedAt = this.now();
    const key = `${PROTO}|${c.version}|${size}|${mode}`;
    c.groupKey = key;
    if (!this.queues.has(key)) this.queues.set(key, []);
    this.queues.get(key).push(c);
    this.sendQueue(c, this.queues.get(key));
  }

  leave(c) {
    if (c.state === "queue") { this.leaveQueue(c); c.state = "new"; }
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
    c.send({ t: "queue", n: list.length, need: c.size * 2, wait: Math.floor((this.now() - c.joinedAt) / 1000), max: Math.floor(MAX_WAIT[c.size] / 1000) });
  }

  fail(c, msg) { c.send({ t: "error", msg }); }

  matchmake() {
    const now = this.now();
    for (const [key, list] of [...this.queues]) {
      if (!list.length) continue;
      const size = list[0].size, need = size * 2;
      while (list.length >= need) this.makeRoom(list.splice(0, need));
      if (list.length && now - list[0].joinedAt >= MAX_WAIT[size]) this.makeRoom(list.splice(0, list.length));
      if (!list.length) this.queues.delete(key);
    }
  }

  makeRoom(humans) {
    const first = humans[0];
    const id = Math.floor(this.random() * 2 ** 40).toString(36);
    const room = {
      id, size: first.size, mode: first.mode, map: first.map, phase: "draft", players: [], cmds: [], turn: 0,
      seed: Math.floor(this.random() * 2 ** 31), draftEnd: this.now() + DRAFT_MS, readyEnd: 0, nextTurn: 0, hashes: new Map(),
      desynced: false,
    };
    const next = [0, 0];
    humans.forEach((c, i) => {                // 들어온 순서대로 0팀 · 1팀 번갈아
      const team = i % 2;
      c.state = "room"; c.room = room; c.team = team; c.slot = next[team]++; c.done = false; c.ready = false; c.gone = false;
      c.pickKind = c.kind; c.lock = false;
      room.players.push(c);
    });
    this.rooms.set(id, room);
    const players = room.players.map((p) => ({ team: p.team, slot: p.slot, nick: p.nick }));
    for (const p of room.players) {
      p.send({ t: "matched", room: id, size: room.size, mode: room.mode, map: room.map, you: { team: p.team, slot: p.slot }, players, pick_secs: DRAFT_MS / 1000 });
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

  startRoom(room) {
    if (room.phase !== "draft") return;
    room.phase = "loading";
    room.readyEnd = this.now() + READY_MS;
    const players = room.players.filter((p) => !p.gone).map((p) => ({ team: p.team, slot: p.slot, nick: p.nick, kind: p.pickKind, instincts: p.instincts, runes: p.runes }));
    for (const p of room.players) if (!p.gone) p.send({ t: "start", size: room.size, mode: room.mode, map: room.map, seed: room.seed, players });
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
    for (const p of room.players) if (!p.gone) p.send({ t: "go" });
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
      room.cmds.push([c.team, c.slot, cmd]);
    }
  }

  hash(c, m) {
    const room = c.room;
    if (!room || room.phase !== "game" || room.desynced) return;
    const n = Number(m.n);
    if (!Number.isInteger(n)) return;
    let rec = room.hashes.get(n);
    if (!rec) { rec = new Map(); room.hashes.set(n, rec); }
    rec.set(c, str(m.h, 16));
    const live = room.players.filter((p) => !p.gone);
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

  // ───── 시계: 50ms 마다 호출
  tick() {
    const now = this.now();
    if (now - this.lastMatchCheck >= 500) { this.lastMatchCheck = now; this.matchmake(); }
    if (now - this.lastQueueMsg >= 1000) {
      this.lastQueueMsg = now;
      for (const list of this.queues.values()) for (const c of list) this.sendQueue(c, list);
    }
    for (const room of [...this.rooms.values()]) {
      if (room.phase === "draft" && now >= room.draftEnd) this.startRoom(room);
      else if (room.phase === "loading" && now >= room.readyEnd) this.go(room);
      else if (room.phase === "game") {
        let sent = 0;
        if (now - room.nextTurn > 1000) room.nextTurn = now;       // 서버가 오래 멈췄다 돌아오면 한꺼번에 몰아 보내지 않음
        while (now >= room.nextTurn && sent < 4) {
          const cmds = room.cmds; room.cmds = [];
          const msg = cmds.length ? { t: "T", n: room.turn, c: cmds } : { t: "T", n: room.turn };
          room.turn++; room.nextTurn += TURN_MS; sent++;
          for (const p of room.players) if (!p.gone) p.send(msg);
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
