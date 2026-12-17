// 다이노리 운영자 페이지 — 화면은 전부 textContent 로만 그려요 (닉네임 · 글 · 채팅은 유저가 쓴 글이라 innerHTML 을 쓰지 않음)
"use strict";
(() => {
  const API = "/api/ops";
  let token = null, me = null, tabs = [], cur = null;
  try { token = sessionStorage.getItem("ops_token"); } catch (e) { /* 저장소를 못 쓰면 로그인 유지 안 됨 */ }

  // ── 작은 도구 ──
  const h = (tag, attrs, ...kids) => {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === "class") el.className = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (v === true) el.setAttribute(k, "");
      else if (v !== false && v != null) el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return el;
  };
  const $app = document.getElementById("app");
  const clear = el => { while (el.firstChild) el.removeChild(el.firstChild); return el; };
  const KST = { timeZone: "Asia/Seoul", year: "2-digit", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false };
  const when = ts => ts ? new Date(ts).toLocaleString("ko-KR", KST) : "-";
  const num = n => (n | 0).toLocaleString("ko-KR");
  const COIN = () => (me && me.coins) || { crystal: "멸종 결정", sp_amber: "특수 호박", enh_stone: "강화석", awaken_stone: "각성의 돌", phoenix_feather: "봉황의 깃" };
  const ROLE_KO = { owner: "총관리자", operator: "운영자", viewer: "조회 전용" };

  let toastTimer = null;
  function toast(msg, err) {
    document.querySelectorAll(".toast").forEach(t => t.remove());
    const t = h("div", { class: "toast" + (err ? " err" : "") }, msg);
    document.body.append(t);
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.remove(), err ? 6000 : 3500);
  }

  async function api(method, path, body) {
    const opt = { method, headers: { "content-type": "application/json" } };
    if (token) opt.headers.authorization = "Bearer " + token;
    if (body !== undefined) opt.body = JSON.stringify(body);
    let r, d = {};
    try { r = await fetch(API + path, opt); d = await r.json().catch(() => ({})); }
    catch (e) { return { ok: false, status: 0, error: "서버에 연결하지 못했어요" }; }
    if (r.status === 401 && token) { logout(true); return { ok: false, status: 401, error: "로그인이 풀렸어요" }; }
    return { ok: r.ok, status: r.status, ...d };
  }

  // ── 로그인 ──
  function loginView() {
    clear($app);
    const name = h("input", { type: "text", autocomplete: "username", value: "owner" });
    const pw = h("input", { type: "password", autocomplete: "current-password" });
    const msg = h("p", { class: "neg small" });
    const go = async () => {
      msg.textContent = "";
      const r = await api("POST", "/login", { name: name.value, password: pw.value });
      if (!r.ok) { msg.textContent = r.error || "로그인에 실패했어요"; pw.value = ""; return; }
      token = r.token;
      try { sessionStorage.setItem("ops_token", token); } catch (e) { /* */ }
      start();
    };
    pw.addEventListener("keydown", e => { if (e.key === "Enter") go(); });
    $app.append(h("div", { class: "login" }, h("h1", {}, "다이노리 운영자"), h("p", {}, "운영자 계정으로 로그인해 주세요."),
      h("label", {}, "아이디"), name, h("label", {}, "비밀번호"), pw, msg, h("button", { class: "pri", onclick: go }, "로그인"),
      h("p", { class: "sub small" }, "총관리자 아이디는 owner 예요. 모든 작업은 기록에 남아요.")));
    pw.focus();
  }
  async function logout(silent) {
    if (!silent && token) await api("POST", "/logout", {});
    token = null; me = null;
    try { sessionStorage.removeItem("ops_token"); } catch (e) { /* */ }
    loginView();
  }

  // ── 틀 ──
  async function start() {
    const r = await api("GET", "/me");
    if (!r.ok) { loginView(); return; }
    me = r;
    tabs = [["dash", "대시보드", tabDash], ["users", "유저", tabUsers], ["community", "커뮤니티", tabCommunity]];
    for (const ex of extraTabs) if (!ex.role || rank(me.role) >= rank(ex.role)) tabs.push([ex.id, ex.name, ex.view]);
    if (rank(me.role) >= rank("operator")) tabs.push(["audit", "감사 기록", tabAudit]);
    if (me.role === "owner") tabs.push(["ops", "운영자 계정", tabOperators]);
    if (me.role === "owner") tabs.push(["blocks", "재가입 차단", tabBlocks]);
    cur = cur && tabs.some(t => t[0] === cur) ? cur : "dash";
    shell();
  }
  const rank = r => ({ viewer: 1, operator: 2, owner: 3 })[r] || 0;
  const extraTabs = [];                                      // 우편 · 공지 같은 탭은 여기에 붙음
  let mainEl = null;
  function shell() {
    clear($app);
    const nav = h("nav", {}, tabs.map(([id, name]) => h("button", { class: id === cur ? "on" : "", onclick: () => { cur = id; shell(); } }, name)));
    mainEl = h("main", {});
    $app.append(h("div", { class: "top" }, h("b", {}, "다이노리 운영자"), h("span", { class: "role" }, ROLE_KO[me.role] || me.role), h("span", { class: "sp" }),
      h("span", { class: "small" }, me.name), h("button", { onclick: () => logout() }, "로그아웃")), nav, mainEl);
    tabs.find(t => t[0] === cur)[2](mainEl);
  }
  const needRole = (role) => rank(me.role) >= rank(role);

  // ── 대시보드 ──
  async function tabDash(box) {
    const r = await api("GET", "/stats"); if (!r.ok) return toast(r.error, true);
    const stat = (k, v) => h("div", { class: "stat" }, h("small", {}, k), h("b", {}, v));
    box.append(h("h2", {}, "대시보드"), h("div", { class: "grid" },
      stat("가입 계정", num(r.accounts)), stat("오늘 새 계정 (24시간)", num(r.new_24h)), stat("24시간 접속", num(r.active_24h)), stat("7일 접속", num(r.active_7d)),
      stat("닉네임 보유", num(r.nicks)), stat("클라우드 저장", num(r.saves)), stat("제재 중", num(r.suspended)), stat("운영자 계정", num(r.operators))),
      h("h3", {}, "서버 지갑 합계 (모든 유저가 가진 양)"), h("div", { class: "grid" }, Object.entries(COIN()).map(([k, v]) => stat(v, num(r.wallet_total[k])))),
      h("p", { class: "sub small" }, "기준 시각 " + when(r.now) + " · 게임 안에서만 있는 재화(암모나이트 · 먹이 등)는 서버에 없어서 우편으로만 줄 수 있어요."));
  }

  // ── 유저 ──
  async function tabUsers(box) {
    const q = h("input", { type: "text", placeholder: "닉네임 · 계정 번호 · 이름 검색", style: "width:260px" });
    const sort = h("select", {}, h("option", { value: "seen" }, "최근 접속순"), h("option", { value: "created" }, "가입순"), h("option", { value: "crystal" }, "결정 많은 순"));
    const list = h("div", {}), detail = h("div", {});
    let page = 0;
    const load = async () => {
      const r = await api("GET", `/users?q=${encodeURIComponent(q.value.trim())}&sort=${sort.value}&page=${page}`);
      clear(list);
      if (!r.ok) return list.append(h("p", { class: "neg" }, r.error));
      const tb = h("table", {}, h("thead", {}, h("tr", {}, ["닉네임", "계정", "연동", "공룡", "결정 · 호박", "버전", "최근 접속", ""].map(x => h("th", {}, x)))));
      const body = h("tbody", {});
      for (const u of r.users) {
        body.append(h("tr", { class: "click", onclick: () => openUser(u.aid, detail) },
          h("td", {}, u.nick || h("span", { class: "sub" }, "(없음)"), u.suspended ? h("span", { class: "tag red" }, "제재") : null),
          h("td", { class: "mono" }, u.aid.slice(0, 8) + "…"), h("td", {}, u.providers.join(", ")), h("td", { class: "num" }, num(u.dinos)),
          h("td", { class: "num" }, `${num(u.crystal)} · ${num(u.sp_amber)}`), h("td", {}, u.ver), h("td", { class: "small" }, when(u.seen)), h("td", {}, "›")));
      }
      tb.append(body); list.append(tb);
      list.append(h("div", { class: "row" }, h("button", { disabled: page === 0, onclick: () => { page--; load(); } }, "이전"), h("span", { class: "sub" }, `${page + 1} 쪽`),
        h("button", { disabled: !r.more, onclick: () => { page++; load(); } }, "다음")));
    };
    q.addEventListener("keydown", e => { if (e.key === "Enter") { page = 0; load(); } });
    sort.addEventListener("change", () => { page = 0; load(); });
    box.append(h("h2", {}, "유저"), h("div", { class: "bar" }, q, sort, h("button", { class: "pri", onclick: () => { page = 0; load(); } }, "검색")),
      h("div", { class: "split" }, list, detail));
    load();
  }

  async function openUser(aid, box) {
    clear(box).append(h("p", { class: "sub" }, "불러오는 중…"));
    const r = await api("GET", "/user?aid=" + encodeURIComponent(aid));
    clear(box);
    if (!r.ok) return box.append(h("p", { class: "neg" }, r.error));
    const refresh = () => openUser(aid, box);
    const w = r.wallet, sp = r.suspended;
    box.append(h("div", { class: "card" },
      h("h2", {}, r.nick || "(닉네임 없음)", sp ? h("span", { class: "tag red" }, "제재 중") : null),
      h("div", { class: "kv" }, h("span", {}, "계정 번호"), h("span", { class: "mono" }, r.aid), h("span", {}, "이름"), h("span", {}, r.name || "-"),
        h("span", {}, "연동"), h("span", {}, r.providers.map(p => p.provider).join(", ") || "-"), h("span", {}, "가입"), h("span", {}, when(r.created)), h("span", {}, "최근 접속"), h("span", {}, when(r.seen)),
        sp ? [h("span", {}, "제재"), h("span", {}, `${sp.until ? when(sp.until) + "까지" : "기한 없음"} · ${sp.reason}`)] : null)));

    box.append(h("div", { class: "card" }, h("h3", {}, "지갑 (서버)"),
      h("div", { class: "grid" }, Object.entries(COIN()).map(([k, v]) => h("div", { class: "stat" }, h("small", {}, v), h("b", {}, num(w[k]))))),
      needRole("operator") ? coinForm(aid, refresh) : h("p", { class: "sub small" }, "조회 전용 계정은 지급 · 회수를 할 수 없어요.")));

    if (needRole("operator")) box.append(h("div", { class: "card" }, h("h3", {}, "제재 · 닉네임"), sanctionForm(aid, sp, r.nick, refresh)));

    box.append(h("div", { class: "card" }, h("h3", {}, "클라우드 저장"),
      r.saves.length ? h("table", {}, h("thead", {}, h("tr", {}, ["칸", "이름", "공룡", "전투력", "버전", "올린 때", "PC"].map(x => h("th", {}, x)))),
        h("tbody", {}, r.saves.map(s => h("tr", {}, h("td", {}, s.slot === 0 ? "최신" : "직전"), h("td", {}, s.player), h("td", { class: "num" }, num(s.dinos)), h("td", { class: "num" }, num(s.power)),
          h("td", {}, s.ver), h("td", { class: "small" }, when(s.created)), h("td", {}, s.pc))))) : h("p", { class: "sub" }, "올린 저장이 없어요.")));

    box.append(h("div", { class: "card" }, h("h3", {}, "입출금 기록 (최근 60건)"),
      r.wlog.length ? h("table", {}, h("thead", {}, h("tr", {}, ["때", "재화", "변화", "사유"].map(x => h("th", {}, x)))),
        h("tbody", {}, r.wlog.map(l => h("tr", {}, h("td", { class: "small" }, when(l.created)), h("td", {}, COIN()[l.coin] || l.coin),
          h("td", { class: "num " + (l.delta >= 0 ? "pos" : "neg") }, (l.delta > 0 ? "+" : "") + num(l.delta)), h("td", { class: "wrap" }, l.reason))))) : h("p", { class: "sub" }, "기록이 없어요.")));

    if (r.audit.length) box.append(h("div", { class: "card" }, h("h3", {}, "이 유저에 대한 운영 기록"),
      h("table", {}, h("tbody", {}, r.audit.map(a => h("tr", {}, h("td", { class: "small" }, when(a.ts)), h("td", {}, a.who), h("td", {}, a.action), h("td", { class: "wrap mono" }, a.detail)))))));
    if (extraUser.length) for (const f of extraUser) f(box, r, refresh);
    if (me.role === "owner") box.append(deleteCard(r, box));
  }

  // 계정 삭제 (총관리자만) — 계정 번호를 직접 입력해야 눌러져요
  function deleteCard(r, box) {
    const reason = h("input", { type: "text", maxlength: 80, placeholder: "삭제 사유 (감사 기록에 남아요)", style: "width:320px" });
    const confirmIn = h("input", { type: "text", placeholder: "계정 번호를 그대로 입력", style: "width:220px", autocomplete: "off" });
    const block = h("input", { type: "checkbox", checked: r.suspended ? true : null, disabled: r.suspended ? true : null });
    const btn = h("button", { class: "danger", disabled: true }, "계정 삭제");
    confirmIn.addEventListener("input", () => { btn.disabled = confirmIn.value.trim() !== r.aid; });
    btn.addEventListener("click", async () => {
      if (confirmIn.value.trim() !== r.aid) return;
      if (!reason.value.trim()) return toast("사유를 적어 주세요", true);
      if (!confirm(`정말 지울까요?\n\n${r.nick || "(닉네임 없음)"} · ${r.aid}\n클라우드 저장 · 지갑 · 닉네임 · 연동이 모두 사라지고 되돌릴 수 없어요.`)) return;
      const x = await api("POST", "/delete_account", { aid: r.aid, confirm: confirmIn.value.trim(), reason: reason.value.trim(), block: block.checked });
      if (!x.ok) return toast(x.error || "지우지 못했어요", true);
      toast(x.blocked ? "계정을 지웠어요 (같은 로그인으로 재가입 차단)" : "계정을 지웠어요");
      clear(box).append(h("p", { class: "sub" }, "삭제된 계정이에요. 목록에서 다시 골라 주세요."));
    });
    return h("div", { class: "card danger-zone" }, h("h3", {}, "계정 삭제 (되돌릴 수 없음)"),
      h("p", { class: "sub small" }, "클라우드 저장 · 지갑 · 닉네임 · 로그인 연동 · 이 계정에게만 간 우편이 지워지고, 게임은 다음 접속 때 로그아웃돼요. 입출금 기록과 운영 기록은 남아요. 커뮤니티 글과 랭킹의 이름은 그대로일 수 있어요."),
      h("div", { class: "row" }, reason), h("div", { class: "row" }, confirmIn),
      h("div", { class: "row" }, h("label", {}, block, " 같은 스팀 · 구글 · 네이버 로그인으로 다시 가입 못 하게 막기", r.suspended ? " (제재 중이라 자동으로 막아요)" : "")),
      h("div", { class: "row" }, btn));
  }
  const extraUser = [];

  function coinForm(aid, refresh) {
    const kind = h("select", {}, Object.entries(COIN()).map(([k, v]) => h("option", { value: k }, v)));
    const n = h("input", { type: "number", min: "1", step: "1", placeholder: "수량" });
    const memo = h("input", { type: "text", placeholder: "사유 (필수 · 기록에 남음)", style: "width:240px", maxlength: "40" });
    const cap = () => me.caps ? me.caps[kind.value] : 0;
    const hint = h("span", { class: "sub small" });
    const upd = () => { hint.textContent = `한 번에 최대 ${num(cap())}개`; };
    kind.addEventListener("change", upd); upd();
    const run = async sign => {
      const v = Math.trunc(+n.value);
      if (!v || v < 1) return toast("수량을 1 이상으로 넣어 주세요", true);
      if (!memo.value.trim()) return toast("사유를 적어 주세요", true);
      const word = sign > 0 ? "지급" : "회수";
      if (!confirm(`${COIN()[kind.value]} ${num(v)}개를 ${word}할까요?\n사유: ${memo.value.trim()}`)) return;
      const r = await api("POST", "/coin", { aid, coin: kind.value, n: sign * v, memo: memo.value.trim() });
      if (!r.ok) return toast(r.error, true);
      toast(`${word} 완료 — ${num(r.before)} → ${num(r.after)}${r.applied !== sign * v ? " (가진 양까지만 회수)" : ""}`);
      refresh();
    };
    return h("div", {}, h("div", { class: "row" }, kind, n, hint), h("div", { class: "row" }, memo,
      h("button", { class: "pri", onclick: () => run(1) }, "지급"), h("button", { class: "danger", onclick: () => run(-1) }, "회수")));
  }

  function sanctionForm(aid, sp, nick, refresh) {
    const reason = h("input", { type: "text", placeholder: "사유 (필수)", style: "width:240px", maxlength: "80" });
    const days = h("select", {}, [["1", "1일"], ["3", "3일"], ["7", "7일"], ["30", "30일"], ["0", "기한 없음"]].map(([v, t]) => h("option", { value: v }, t)));
    const nn = h("input", { type: "text", placeholder: "새 닉네임", style: "width:150px", maxlength: "10" });
    const ask = () => reason.value.trim() || (toast("사유를 적어 주세요", true), "");
    const post = async (path, body, okMsg) => { const r = await api("POST", path, body); if (!r.ok) return toast(r.error, true); toast(okMsg); refresh(); };
    return h("div", {},
      h("div", { class: "row" }, reason),
      h("div", { class: "row" }, sp ? h("button", { onclick: () => { const x = ask(); if (x) post("/unsuspend", { aid, reason: x }, "제재를 풀었어요"); } }, "제재 해제")
        : [days, h("button", { class: "danger", onclick: () => { const x = ask(); if (x && confirm("이 계정의 온라인 기능(대결 · 랭킹)을 막을까요?")) post("/suspend", { aid, days: +days.value, reason: x }, "제재했어요"); } }, "온라인 제재")]),
      h("div", { class: "row" }, nn, h("button", { onclick: () => { const x = ask(); if (x) post("/nick", { aid, nick: nn.value.trim(), reason: x }, "닉네임을 바꿨어요"); } }, "닉네임 바꾸기"),
        h("button", { onclick: () => { const x = ask(); if (x && confirm("닉네임을 지울까요? 본인이 다시 정해야 해요.")) post("/nick", { aid, nick: null, reason: x }, "닉네임을 지웠어요"); } }, "닉네임 지우기")),
      h("p", { class: "sub small" }, "제재는 대격돌 · 대난투 · 랭킹 같은 온라인 기능을 막아요. 저장과 지갑은 그대로예요."));
  }

  // ── 커뮤니티 ──
  async function tabCommunity(box) {
    const kind = h("select", {}, [["post", "글"], ["comment", "댓글"], ["chat", "채팅"], ["ban", "차단 목록"]].map(([v, t]) => h("option", { value: v }, t)));
    const q = h("input", { type: "text", placeholder: "닉네임 · 내용 검색", style: "width:220px" });
    const only = h("input", { type: "checkbox" });
    const out = h("div", {});
    let page = 0;
    const act = async (action, k, id) => {
      if (action === "ban" && !confirm("이 글을 쓴 사람의 접속 주소(IP)를 차단할까요?")) return;
      const r = await api("POST", "/community", { action, kind: k, id }); if (!r.ok) return toast(r.error, true);
      toast("처리했어요"); load();
    };
    const load = async () => {
      const r = await api("GET", `/community?kind=${kind.value}&q=${encodeURIComponent(q.value.trim())}&hidden=${only.checked ? 1 : 0}&page=${page}`);
      clear(out); if (!r.ok) return out.append(h("p", { class: "neg" }, r.error));
      const op = needRole("operator");
      if (r.kind === "ban") {
        out.append(h("table", {}, h("thead", {}, h("tr", {}, ["번호", "주소(일부)", "차단한 때", ""].map(x => h("th", {}, x)))),
          h("tbody", {}, r.rows.map(b => h("tr", {}, h("td", {}, b.id), h("td", { class: "mono" }, b.ip), h("td", { class: "small" }, when(b.created)),
            h("td", {}, op ? h("button", { class: "small", onclick: () => act("unban", "ban", b.id) }, "해제") : null))))));
        return;
      }
      out.append(h("table", {}, h("thead", {}, h("tr", {}, ["번호", "닉네임", "내용", "때", "주소", ""].map(x => h("th", {}, x)))),
        h("tbody", {}, r.rows.map(m => h("tr", {}, h("td", {}, m.id), h("td", {}, m.nick), h("td", { class: "wrap" }, m.hidden ? h("span", { class: "tag amber" }, "숨김") : null, m.title ? h("b", {}, m.title + " ") : null, m.body),
          h("td", { class: "small" }, when(m.created)), h("td", { class: "mono" }, m.ip),
          h("td", {}, op ? [h("button", { class: "small", onclick: () => act(m.hidden ? "unhide" : "hide", r.kind, m.id) }, m.hidden ? "보이기" : "숨기기"), " ",
            h("button", { class: "small danger", onclick: () => act("ban", r.kind, m.id) }, "IP 차단")] : null))))));
      out.append(h("div", { class: "row" }, h("button", { disabled: page === 0, onclick: () => { page--; load(); } }, "이전"), h("span", { class: "sub" }, `${page + 1} 쪽`),
        h("button", { disabled: !r.more, onclick: () => { page++; load(); } }, "다음")));
    };
    kind.addEventListener("change", () => { page = 0; load(); });
    q.addEventListener("keydown", e => { if (e.key === "Enter") { page = 0; load(); } });
    box.append(h("h2", {}, "커뮤니티"), h("div", { class: "bar" }, kind, q, h("label", {}, only, " 숨긴 것만"), h("button", { class: "pri", onclick: () => { page = 0; load(); } }, "찾기")), out);
    load();
  }

  // ── 감사 기록 ──
  async function tabAudit(box) {
    const who = h("input", { type: "text", placeholder: "운영자 아이디", style: "width:140px" }), action = h("input", { type: "text", placeholder: "작업 (예: coin)", style: "width:140px" });
    const target = h("input", { type: "text", placeholder: "대상 (계정 번호 전체)", style: "width:200px" });
    const out = h("div", {});
    let page = 0;
    const load = async () => {
      const r = await api("GET", `/audit?who=${encodeURIComponent(who.value.trim())}&action=${encodeURIComponent(action.value.trim())}&target=${encodeURIComponent(target.value.trim())}&page=${page}`);
      clear(out); if (!r.ok) return out.append(h("p", { class: "neg" }, r.error));
      out.append(h("table", {}, h("thead", {}, h("tr", {}, ["때", "운영자", "작업", "대상", "내용", "주소"].map(x => h("th", {}, x)))),
        h("tbody", {}, r.rows.map(a => h("tr", {}, h("td", { class: "small" }, when(a.ts)), h("td", {}, a.who, h("span", { class: "tag" }, ROLE_KO[a.role] || a.role)), h("td", {}, a.action),
          h("td", { class: "mono" }, a.target), h("td", { class: "wrap mono" }, a.detail), h("td", { class: "mono small" }, a.ip))))),
        h("div", { class: "row" }, h("button", { disabled: page === 0, onclick: () => { page--; load(); } }, "이전"), h("span", { class: "sub" }, `${page + 1} 쪽`), h("button", { disabled: !r.more, onclick: () => { page++; load(); } }, "다음")));
    };
    box.append(h("h2", {}, "감사 기록"), h("div", { class: "bar" }, who, action, target, h("button", { class: "pri", onclick: () => { page = 0; load(); } }, "찾기")), out);
    load();
  }

  // ── 운영자 계정 (총관리자만) ──
  async function tabOperators(box) {
    const out = h("div", {});
    const load = async () => {
      const r = await api("GET", "/operators"); clear(out); if (!r.ok) return out.append(h("p", { class: "neg" }, r.error));
      const call = async (body, okMsg) => { const x = await api("POST", "/operators", body); if (!x.ok) return toast(x.error, true); toast(okMsg); load(); };
      out.append(h("table", {}, h("thead", {}, h("tr", {}, ["아이디", "역할", "상태", "마지막 로그인", "만든 사람", ""].map(x => h("th", {}, x)))),
        h("tbody", {}, r.operators.map(o => h("tr", {}, h("td", {}, o.name), h("td", {}, ROLE_KO[o.role] || o.role), h("td", {}, o.disabled ? h("span", { class: "tag red" }, "정지") : h("span", { class: "tag green" }, "사용 중")),
          h("td", { class: "small" }, when(o.last_login)), h("td", {}, o.by),
          h("td", {}, h("button", { class: "small", onclick: () => call({ action: "role", id: o.id, role: o.role === "operator" ? "viewer" : "operator" }, "역할을 바꿨어요") }, o.role === "operator" ? "조회 전용으로" : "운영자로"), " ",
            h("button", { class: "small", onclick: () => call({ action: o.disabled ? "enable" : "disable", id: o.id }, o.disabled ? "다시 켰어요" : "정지했어요") }, o.disabled ? "켜기" : "정지"), " ",
            h("button", { class: "small", onclick: () => { const pw = prompt("새 비밀번호 (10글자 이상)"); if (pw) call({ action: "password", id: o.id, password: pw }, "비밀번호를 바꿨어요"); } }, "비밀번호"), " ",
            h("button", { class: "small danger", onclick: () => { if (confirm(o.name + " 계정을 지울까요?")) call({ action: "delete", id: o.id }, "지웠어요"); } }, "삭제")))))));
      if (!r.operators.length) out.append(h("p", { class: "sub" }, "아직 운영자 계정이 없어요."));
    };
    const name = h("input", { type: "text", placeholder: "아이디 (영문 소문자 · 숫자 · _)", style: "width:220px" });
    const role = h("select", {}, h("option", { value: "operator" }, "운영자 (지급 · 제재 가능)"), h("option", { value: "viewer" }, "조회 전용"));
    const pw = h("input", { type: "password", placeholder: "비밀번호 (10글자 이상)", style: "width:220px", autocomplete: "new-password" });
    box.append(h("h2", {}, "운영자 계정"),
      h("div", { class: "card" }, h("h3", {}, "새 운영자 만들기"), h("div", { class: "row" }, name, role, pw,
        h("button", { class: "pri", onclick: async () => {
          const r = await api("POST", "/operators", { action: "create", name: name.value.trim(), role: role.value, password: pw.value });
          if (!r.ok) return toast(r.error, true); toast("운영자를 만들었어요"); name.value = pw.value = ""; load();
        } }, "만들기")),
        h("p", { class: "sub small" }, "비밀번호는 직접 정해서 그 사람에게 따로 알려 주세요. 서버에는 해시로만 저장돼요. 운영자는 한 번에 지급할 수 있는 양에 한도가 있어요.")), out);
    load();
  }

  // ── 재가입 차단 목록 (총관리자만) ──
  async function tabBlocks(box) {
    const out = h("div", {});
    const load = async () => {
      const r = await api("GET", "/blocks"); clear(out); if (!r.ok) return out.append(h("p", { class: "neg" }, r.error));
      if (!r.rows.length) return out.append(h("p", { class: "sub" }, "차단된 로그인이 없어요."));
      out.append(h("table", {}, h("thead", {}, h("tr", {}, ["번호", "로그인", "계정 번호", "사유", "처리한 사람", "때", ""].map(x => h("th", {}, x)))),
        h("tbody", {}, r.rows.map(b => h("tr", {}, h("td", {}, b.id), h("td", {}, b.provider + " " + b.pid), h("td", { class: "mono small" }, b.aid || "-"), h("td", { class: "wrap" }, b.reason), h("td", {}, b.by),
          h("td", { class: "small" }, when(b.created)),
          h("td", {}, h("button", { class: "small", onclick: async () => { if (!confirm("차단을 풀까요? 같은 로그인으로 다시 가입할 수 있게 돼요.")) return; const x = await api("POST", "/unblock", { id: b.id, reason: "해제" }); if (!x.ok) return toast(x.error, true); toast("풀었어요"); load(); } }, "차단 풀기")))))));
    };
    box.append(h("h2", {}, "재가입 차단"), h("p", { class: "sub small" }, "계정을 지울 때 «다시 가입 못 하게 막기»를 켠(또는 제재 중이던) 로그인 목록이에요. 로그인 번호는 끝 4자리만 보여요."), out);
    load();
  }

  // 다른 파일(우편 · 공지)이 탭을 붙일 수 있게
  window.OPS = { h, api, toast, clear, when, num, COIN, extraTabs, extraUser, needRole, me: () => me };
  window.addEventListener("load", () => { if (token) start(); else loginView(); });   // 우편 · 공지 같은 다른 파일이 탭을 붙인 뒤에 시작
})();
