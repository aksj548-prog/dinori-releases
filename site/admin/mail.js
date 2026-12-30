// 운영자 페이지 — 우편 탭 (재화 · 아이템 · 알 · 화석 · 공룡 지급). 화면은 textContent 로만 그려요.
"use strict";
(() => {
  const { h, api, toast, clear, when, num, COIN, extraTabs, extraUser, me } = window.OPS;
  let DATA = null;
  const GRADE_KO = { F: "F", E: "E", D: "D", C: "C", B: "B", A: "A", S: "S", SS: "SS" };
  const loadData = async () => { if (DATA) return DATA; const r = await api("GET", "/data"); if (r.ok) DATA = r; return DATA; };
  const isOwner = () => me() && me().role === "owner";
  const canSend = () => me() && (me().role === "owner" || me().role === "operator");

  const attachText = a => {
    const p = [];
    for (const [k, n] of Object.entries(a.coins || {})) p.push(`${COIN()[k] || k} ${num(n)}`);
    for (const [k, n] of Object.entries(a.items || {})) p.push(`${(DATA && DATA.items[k] && DATA.items[k].name) || k} ${num(n)}`);
    for (const d of a.dinos || []) p.push(`공룡 ${d.kind} ${d.grade}${d.shiny ? " ✦" : ""} Lv${d.level}`);
    for (const e of a.eggs || []) p.push(`알 ${e.kind}`);
    for (const f of a.fossils || []) p.push(`화석 ${f.kind} ${f.part === "all" ? "전부" : (f.part + 1) + "번"}`);
    return p.join(" · ") || "-";
  };

  // 종 고르기: 글자를 치면 목록(datalist)에서 id · 이름으로 찾아요
  function speciesPick(listId, placeholder) {
    const inp = h("input", { type: "text", list: listId, placeholder: placeholder || "종 (이름 또는 id)", style: "width:200px" });
    const resolve = () => {
      const v = inp.value.trim().toLowerCase(); if (!v) return null;
      return DATA.species.find(s => s.id.toLowerCase() === v) || DATA.species.find(s => s.name.toLowerCase() === v) || null;
    };
    return { inp, resolve };
  }
  const numInput = (ph, w, val) => h("input", { type: "number", placeholder: ph, min: 0, step: 1, style: `width:${w || 90}px`, value: val ?? "" });

  function dinoRow(listId, onRemove) {
    const sp = speciesPick(listId);
    const grade = h("select", {}, DATA.grades.map(g => h("option", { value: g, selected: g === "S" ? true : null }, g)));
    const iv = { hp: numInput("체력", 70, 50), atk: numInput("공격", 70, 50), df: numInput("방어", 70, 50), spd: numInput("속도", 70, 50) };
    const level = numInput("레벨", 70, 1), shiny = h("input", { type: "checkbox" }), nm = h("input", { type: "text", placeholder: "이름(선택)", maxlength: 12, style: "width:110px" });
    const slots = [0, 1].map(() => ({ sel: h("select", {}), q: numInput("수치", 70, 50) }));
    const fillPassives = () => {
      const s = sp.resolve(), pool = s ? DATA.pool[s.id] || [] : [];
      for (const sl of slots) {
        clear(sl.sel); sl.sel.append(h("option", { value: "" }, "(패시브 없음)"));
        for (const pid of pool) { const p = DATA.passives[pid]; sl.sel.append(h("option", { value: pid }, `${p.name} (${p.lo}~${p.hi}${p.unit})`)); }
      }
      hint.textContent = s ? `${s.name} · ${s.era} · 패시브 ${pool.length}종` : "목록에 없는 종이에요";
    };
    const hint = h("span", { class: "sub small" });
    sp.inp.addEventListener("change", fillPassives); sp.inp.addEventListener("input", () => { if (sp.resolve()) fillPassives(); });
    const row = h("div", { class: "card" },
      h("div", { class: "row" }, sp.inp, hint, "등급", grade, "레벨", level, h("label", {}, shiny, " 이로치"), nm,
        h("button", { class: "small danger", onclick: () => { onRemove(row); } }, "빼기")),
      h("div", { class: "row" }, "재능(0~100)", iv.hp, iv.atk, iv.df, iv.spd),
      h("div", { class: "row" }, "패시브", slots.map(sl => [sl.sel, sl.q]).flat()));
    fillPassives();
    row.collect = () => {
      const s = sp.resolve(); if (!s) throw new Error("공룡 종을 목록에서 골라 주세요");
      const ps = slots.filter(sl => sl.sel.value).map(sl => ({ id: sl.sel.value, q: +sl.q.value }));
      return { kind: s.id, grade: grade.value, level: +level.value || 1, shiny: shiny.checked, name: nm.value.trim(),
        iv: { hp: +iv.hp.value, atk: +iv.atk.value, df: +iv.df.value, spd: +iv.spd.value }, passives: ps };
    };
    return row;
  }

  async function tabMail(box) {
    if (!(await loadData())) return box.append(h("p", { class: "neg" }, "공룡 목록을 못 불러왔어요"));
    const datalist = h("datalist", { id: "ops-species" }, DATA.species.map(s => h("option", { value: s.id }, s.name)));
    const datalistN = h("datalist", { id: "ops-species-n" }, DATA.species.map(s => h("option", { value: s.name }, s.id)));
    const list = h("div", {});
    box.append(h("h2", {}, "우편"), datalist, datalistN);
    if (canSend()) {
      const to = h("input", { type: "text", placeholder: "받는 계정 번호 (유저 탭에서 복사)", style: "width:340px" });
      const all = h("input", { type: "checkbox" });
      const title = h("input", { type: "text", maxlength: 40, placeholder: "제목", style: "width:300px" });
      const body = h("textarea", { rows: 3, maxlength: 600, placeholder: "내용 (선택)", style: "width:100%" });
      const memo = h("input", { type: "text", maxlength: 60, placeholder: "사유 (감사 기록에 남아요)", style: "width:300px" });
      const days = numInput("보관일", 70, 30);
      const coins = {}; const coinRow = h("div", { class: "row" }, "재화", Object.entries(COIN()).map(([k, v]) => { coins[k] = numInput(v, 90); return [h("span", { class: "small" }, v), coins[k]]; }).flat());
      const items = {}; const itemRow = h("div", { class: "row" }, "아이템", Object.entries(DATA.items).map(([k, v]) => { items[k] = numInput(v.name.split(" ")[0], 90); return [h("span", { class: "small" }, v.name.split(" ")[0]), items[k]]; }).flat());
      const dinoBox = h("div", {}), eggBox = h("div", {}), fosBox = h("div", {});
      const rm = el => el.remove();
      const addDino = () => dinoBox.append(dinoRow("ops-species", rm));
      const addEgg = () => { const sp = speciesPick("ops-species"); const r = h("div", { class: "row" }, sp.inp, h("button", { class: "small danger", onclick: () => r.remove() }, "빼기")); r.resolve = sp.resolve; eggBox.append(r); };
      const addFos = () => {
        const sp = speciesPick("ops-species"), part = h("select", {}, h("option", { value: "all" }, "조각 전부"), [0, 1, 2, 3, 4, 5].map(i => h("option", { value: i }, `${i + 1}번 조각`)));
        const r = h("div", { class: "row" }, sp.inp, part, h("button", { class: "small danger", onclick: () => r.remove() }, "빼기")); r.resolve = sp.resolve; r.part = part; fosBox.append(r);
      };
      const status = h("p", { class: "sub small" }, "");
      const collect = () => {
        const a = { coins: {}, items: {}, dinos: [], eggs: [], fossils: [] };
        for (const [k, el] of Object.entries(coins)) if (+el.value > 0) a.coins[k] = +el.value;
        for (const [k, el] of Object.entries(items)) if (+el.value > 0) a.items[k] = +el.value;
        for (const r of dinoBox.children) a.dinos.push(r.collect());
        for (const r of eggBox.children) { const s = r.resolve(); if (!s) throw new Error("알의 종을 목록에서 골라 주세요"); a.eggs.push({ kind: s.id }); }
        for (const r of fosBox.children) { const s = r.resolve(); if (!s) throw new Error("화석의 종을 목록에서 골라 주세요"); a.fossils.push({ kind: s.id, part: r.part.value === "all" ? "all" : +r.part.value }); }
        for (const k of Object.keys(a)) if (Array.isArray(a[k]) ? !a[k].length : !Object.keys(a[k]).length) delete a[k];
        return a;
      };
      const send = async () => {
        let attach; try { attach = collect(); } catch (e) { return toast(e.message, true); }
        const payload = { to: all.checked ? "all" : to.value.trim(), title: title.value.trim(), body: body.value, memo: memo.value.trim(), days: +days.value || 30, attach };
        if (!payload.to) return toast("받는 사람을 적어 주세요", true);
        let r = await api("POST", "/mail/send", payload);
        if (r.status === 409 && r.need_confirm) {
          if (!confirm(`전체 우편이에요. 지금 계정 ${num(r.count)}개에 나가고, 한 번 보내면 취소할 수 없어요 (회수는 아직 안 받은 사람만).\n\n보낼 내용: ${attachText(attach)}\n\n정말 보낼까요?`)) return;
          r = await api("POST", "/mail/send", { ...payload, confirm_count: r.count });
        }
        if (!r.ok) return toast(r.error || "보내지 못했어요", true);
        toast(`보냈어요 (${num(r.count)}명)`); status.textContent = `마지막으로 보낸 우편 #${r.id}`; loadList();
      };
      box.append(h("div", { class: "card" }, h("h3", {}, "새 우편"),
        h("div", { class: "row" }, to, h("label", {}, all, " 전체 유저에게")),
        h("div", { class: "row" }, title, "보관", days, "일"), body, h("div", { class: "row" }, memo),
        coinRow, itemRow,
        h("h3", {}, "공룡"), dinoBox, h("button", { class: "small", onclick: addDino }, "+ 공룡 추가"),
        h("h3", {}, "알"), eggBox, h("button", { class: "small", onclick: addEgg }, "+ 알 추가"),
        h("h3", {}, "화석"), fosBox, h("button", { class: "small", onclick: addFos }, "+ 화석 추가"),
        h("p", { class: "sub small" }, `한 번에 붙일 수 있는 양: ${isOwner() ? "총관리자 — 공룡 10마리 · 알 10개 · 화석 20개 · 재화 100000" : "운영자 — 공룡 3마리 · 알 3개 · 화석 6개 · 재화 한도는 유저 탭과 같아요 (전체 우편에는 공룡 · 알 · 화석을 붙일 수 없어요)"}. 공룡 · 알 · 화석 · 먹이 · 암모나이트는 게임 1.0.63 이상에서만 받아져요.`),
        h("div", { class: "row" }, h("button", { class: "pri", onclick: send }, "보내기"), status)));
    }
    box.append(h("h3", {}, "보낸 우편"), list);
    let page = 0;
    async function loadList() {
      const r = await api("GET", `/mail?page=${page}`); clear(list); if (!r.ok) return list.append(h("p", { class: "neg" }, r.error));
      // 새 계정마다 자동으로 나가는 환영 우편은 아래 목록에 안 섞여요 (계정마다 한 통씩 쌓이니까) — 수만 보여 줘요
      if (r.welcome) list.append(h("p", { class: "sub small" }, `자동 환영 우편 (새 계정마다 1통 · ${r.welcome.on ? "켜짐" : "꺼짐"} · ${r.welcome.days}일 보관): 「${r.welcome.title}」 — 현재 계정 기준 ${num(r.welcome.sent)}통 발송 · ${num(r.welcome.claimed)}명 수령 · 구성: ${attachText(r.welcome.attach)}`));
      list.append(h("table", {},h("thead", {}, h("tr", {}, ["번호", "받는 사람", "제목", "내용", "보낸 때", "받은 수", "보낸 사람", ""].map(x => h("th", {}, x)))),
        h("tbody", {}, r.rows.map(m => h("tr", {}, h("td", {}, m.id), h("td", { class: "mono small" }, m.to === "all" ? h("span", { class: "tag amber" }, `전체 (${num(r.accounts)}개 계정)`) : m.to),
          h("td", {}, m.deleted ? h("span", { class: "tag red" }, "회수") : null, m.title), h("td", { class: "wrap small" }, attachText(m.attach)),
          h("td", { class: "small" }, when(m.created)), h("td", {}, num(m.claims)), h("td", {}, m.by, h("span", { class: "sub small" }, ` (${m.memo || ""})`)),
          h("td", {}, canSend() && !m.deleted ? h("button", { class: "small danger", onclick: async () => { if (!confirm("이 우편을 회수할까요? 아직 안 받은 사람은 못 받아요.")) return; const x = await api("POST", "/mail/delete", { id: m.id }); if (!x.ok) return toast(x.error, true); toast("회수했어요"); loadList(); } }, "회수") : null))))),
        h("div", { class: "row" }, h("button", { disabled: page === 0, onclick: () => { page--; loadList(); } }, "이전"), h("span", { class: "sub" }, `${page + 1} 쪽`), h("button", { disabled: !r.more, onclick: () => { page++; loadList(); } }, "다음")));
    }
    loadList();
  }
  extraTabs.push({ id: "mail", name: "우편", view: tabMail });

  // 유저 상세에 그 유저가 받은 우편
  extraUser.push((box, r) => {
    if (!r.mails || !r.mails.length) return;
    box.append(h("div", { class: "card" }, h("h3", {}, "받은 우편 (최근 20통)"), h("table", {}, h("tbody", {}, r.mails.map(m => h("tr", {}, h("td", {}, m.id), h("td", {}, m.deleted ? h("span", { class: "tag red" }, "회수") : null, m.title),
      h("td", { class: "small" }, when(m.created)), h("td", {}, m.claimed ? (m.acked ? h("span", { class: "tag green" }, "게임에 적용됨") : h("span", { class: "tag amber" }, "수령 · 적용 대기")) : h("span", { class: "tag" }, "안 받음"))))))));
  });
})();
