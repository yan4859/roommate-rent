// 還不是室友的人看到的畫面。誰看得到什麼由伺服器決定，這裡只負責畫：
//   none    只有連結：家的名字、有幾個人；可以登入、請室友讓他看、申請新代碼
//   guest   室友邀請或同意過：看得到規則，可以申請住進來
//   former  搬走的人：只剩自己的結算單
// 函式都在 app.js 載入後才會被呼叫，共用它的變數（S、me、pending、BASE…）。

let pendingInfo = null;   // 我的申請進行到哪（伺服器回的）
let doorSig = "";         // 上次畫的是什麼：沒變就不重畫，打到一半的字才不會不見

function renderDoor(force = false) {
  const el = $("#door");
  const sig = JSON.stringify([S.view, pending?.proposal_id, pendingInfo, S.unclaimed, S.rooms, S.house.settings_rev, S.house.people, S.finals, S.bills, S.unpaid_bills, S.payments, readJson(K.asked, null), LANG]);
  if (!force && sig === doorSig) return;
  doorSig = sig;
  el.innerHTML = ({ none: doorNone, guest: doorGuest, former: doorFormer })[S.view]();
  wireCodeForm();
  if (S.view === "guest") wireJoin();
}

/** 住進這一間、這一天起：每期繳多少、第一期怎麼算、完全不做家事最多多繳多少 */
function joinCost(r, from) {
  const h = S.house, n = h.people + 1;
  // 他住進來以後的公共租金 = 總租金 − 住著的人的房間 − 不加入的人付的 − 這一間
  const pub = h.total_rent - S.rooms.reduce((a, x) => a + (x === r || x.taken ? x.private_rent : x.outside ?? 0), 0);
  const pd = String(h.period_day).padStart(2, "0");
  let end = `${from.slice(0, 8)}${pd}`;
  if (end <= from) { const d = new Date(`${from.slice(0, 8)}01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1); end = `${d.toISOString().slice(0, 8)}${pd}`; }
  const spare = S.rooms.some((x) => x !== r && !x.taken && x.outside == null);
  return t("joinRent", cash(r.private_rent), cash(pub), n, money(r.private_rent + pub / n), cash(pub + r.private_rent))
    + [t("joinFirst", dayText(addDay(end, -1))), t("joinMost", cash(Math.max(0, pub) / n)), ...(spare ? [t("joinSpare")] : []), t("joinPayTo")].map((x) => `<br><span class="small">${x}</span>`).join("");
}

/** 我送出的申請：代碼、幾個人同意了、什麼時候能用 */
function pendingCard() {
  if (!pending) return "";
  const p = pendingInfo, join = pending.kind === "join";
  const mine = join && S.view === "guest" && pending.move_in ? S.rooms.find((r) => r.space_id === pending.space_id && !r.taken) : null;
  return `<div class="notice" id="my-pending"><b>${t(join ? "pendingJoinH" : "pendingResetH")}</b>
    ${p ? `<div class="small">${p.status === "waiting" ? t("pendingWait", at(p.apply_at)) : t("pendingVotes", p.yes, p.goal)}</div>` : ""}
    ${mine ? `<div class="small" style="margin-top:8px"><b>${esc(mine.name)}${COMMA}${t("joinFromDay", dayText(pending.move_in))}</b><br>${joinCost(mine, pending.move_in)}</div>` : ""}
    <p class="small">${t("pendingP")}</p>${codeBox(pending.code, true)}
    <div class="actions"><button class="ghost small-btn" data-withdraw-mine>${t("withdrawMine")}</button></div></div>`;
}

const claimList = () => `<div class="who-list">${S.unclaimed.map((m) => `<button class="ghost" data-claim="${m.member_id}">${esc(m.name)}</button>`).join("")}</div>`;

function doorNone() {
  const asked = readJson(K.asked, null), badKey = guestKey && !asked;
  return `<div class="intro"><b>${t("introH", esc(S.house.name))}</b><p class="small">${t("doorP", S.house.people)}</p></div>
    ${pendingCard()}
    ${S.unclaimed.length ? `<h2>${t("unclaimedH")}</h2><div class="card"><p class="muted small" style="margin-top:0">${t("unclaimedP")}</p>${claimList()}</div>` : ""}
    <h2>${t("doorLoginH")}</h2>
    <div class="card"><p class="muted small" style="margin-top:0">${t("loginP2")}</p>${codeForm("", t("loginGo"))}
      <details class="more"><summary>${t("lostBtn")}</summary><p class="muted small">${t("lostP")}</p>
        <form id="lost-form" class="form-row"><label class="grow">${t("lostName")}<input type="text" name="name" maxlength="30" required></label><button class="ghost">${t("lostGo")}</button></form></details></div>
    <h2>${t("newHere")}</h2>
    <div class="card">${badKey ? `<p class="bad-text" style="margin-top:0">${t("keyBad")}</p>` : ""}
      ${asked ? `<p style="margin-top:0">${t("askedP", esc(asked.name))}</p><div class="actions" style="justify-content:flex-start"><button class="ghost small-btn" data-ask-again>${t("askAgain")}</button></div>`
        : `<p style="margin-top:0">${t("askP")}</p>
      <form id="ask-form-view" class="form-row"><label class="grow">${t("meName")}<input type="text" name="name" maxlength="30" placeholder="${t("meNamePh")}" required></label><button class="primary">${t("askGo")}</button></form>`}</div>`;
}

function doorGuest() {
  const h = S.house, taken = S.rooms.filter((r) => r.taken), out = S.rooms.reduce((a, r) => a + (r.outside ?? 0), 0);
  const pub = h.total_rent - taken.reduce((a, r) => a + r.private_rent, 0) - out;
  const state = (r) => (r.taken ? t("roomTaken") : r.outside != null ? t("roomOutside", cash(r.outside)) : r.free_from && r.free_from > S.today ? t("roomFrom", md(r.free_from)) : t("roomFree"));
  const open = S.rooms.filter((r) => !r.taken);
  return `<h2 class="join-h">${esc(h.name)}</h2><p>${t("guestP2", h.people)}</p>
    ${pendingCard()}
    ${S.unclaimed.length ? `<h2>${t("unclaimedH")}</h2><div class="card"><p class="muted small" style="margin-top:0">${t("unclaimedP")}</p>${claimList()}</div>` : ""}
    <h2>${t("howH")}</h2><div class="card"><ul class="how" style="margin:0">${t("how").map(([k, v]) => `<li><b>${k}</b>${v}</li>`).join("")}</ul></div>
    <h2>${t("rentH")}</h2><div class="card"><div class="kv"><div><span>${t("monthlyTotal")}</span><b class="num">${cash(h.total_rent)}</b></div><div><span>${t("publicNow")}</span><b class="num">${cash(pub)}</b></div></div>
      <div class="table-wrap" style="margin-top:12px"><table><tr><th>${t("spTh")[0]}</th><th></th><th class="r">${t("spTh")[2]}</th></tr>
      ${S.rooms.map((r) => `<tr><td>${esc(r.name)}</td><td class="muted small">${state(r)}</td><td class="r num">${money(r.private_rent)}</td></tr>`).join("")}</table></div>
      <p class="muted small">${t("commonRentP")} ${t("noUtilities")}</p></div>
    <h2>${t("choresH")}</h2><div class="card">${S.chores.length ? S.chores.map((c) => `<div class="record"><div class="record-main"><b>${esc(dn(c.name))}</b></div>
      <div class="record-side muted small">${c.kind === "per_use" ? t("perUseShort") : t("everyDays", Number(c.interval_days))}${COMMA}${t("ptsN", Number(c.full_points))}${c.kind === "periodic" && h.price ? t("aboutMoney", money(h.price * c.full_points)) : ""}</div></div>`).join("") : t("noChoresGuest")}</div>
    <h2>${t("usageH2")}</h2><div class="card"><div class="kv"><div><span>${t("setPeriodDay")}</span><b class="num">${h.period_day}</b></div><div><span>${t("setNotice")}</span><b class="num">${h.notice_days}</b></div>
      <div><span>${t("usageShort")}</span><b>${h.usage_enabled ? t("on") : t("off")}</b></div><div><span>${t("setPrice")}</span><b>${h.private_price != null ? t("priceIs", ppt(h.private_price)) : t("priceAdapting")}</b></div></div>
      <p class="muted small">${t("rulesP")}</p></div>
    ${pending ? "" : `<h2>${t("joinFormH")}</h2>${open.length ? `<form class="card" id="join-form">
      <div class="form-row"><label class="grow">${t("name")}<input type="text" name="name" maxlength="30" placeholder="${t("newNamePh")}" required></label>
        <label>${t("pickRoom")}<select name="space">${open.map((r) => `<option value="${r.space_id}">${t("roomOpt", esc(r.name), cash(r.private_rent))}</option>`).join("")}</select></label>
        <label>${t("moveIn")}<input type="date" name="move_in" value="${S.today}" required></label></div>
      <p class="muted small">${t("joinDateP", dayText(h.join_from))}</p>
      <p class="hint" id="join-rent"></p>
      <label class="check"><input type="checkbox" name="agree" required> ${t("agree")}</label>
      <div class="actions"><button class="primary">${t("joinGo")}</button></div></form>` : `<div class="card empty">${t("noVacant")}</div>`}`}`;
}
function wireJoin() {
  const f = $("#join-form");
  if (!f) return;
  const h = S.house;
  const sync = () => {
    const r = S.rooms.find((x) => x.space_id === Number(f.space.value));
    f.move_in.min = r.free_from && r.free_from > h.join_from ? r.free_from : h.join_from;
    if (f.move_in.value < f.move_in.min) f.move_in.value = f.move_in.min;
    if (f.move_in.value) $("#join-rent").innerHTML = joinCost(r, f.move_in.value);
  };
  sync();
  f.space.addEventListener("change", sync);
  f.move_in.addEventListener("change", sync);
  // 必勾的同意：提示用網頁自己的文字（瀏覽器內建的提示跟著瀏覽器語言，常常是英文）
  f.agree.addEventListener("invalid", () => f.agree.setCustomValidity(t("agreeNeeded")));
  f.agree.addEventListener("change", () => f.agree.setCustomValidity(""));
}

/** 搬走的人：只剩自己的結算單和還沒結清的帳單，用同一套付款按鈕 */
function doorFormer() {
  const f = S.finals[0], old = [...S.unpaid_bills, ...S.bills.filter((b) => !b.paid_at && b.total)];
  return `<h2 class="join-h">${esc(S.house.name)}</h2><p>${t("formerP", dayText(addDay(S.me.move_out, -1)))}</p>
    ${f ? finalCard(f) : old.length ? "" : `<div class="card">${t("finalSettled")}</div>`}
    ${(!f || f.status === "estimate") && old.length ? `<h2>${t("unpaidH")}</h2><div class="card">${old.map(billOne).join("")}</div>` : ""}
    <div class="actions" style="justify-content:flex-start"><button class="ghost small-btn" data-logout-now>${t("logout")}</button></div>`;
}

document.addEventListener("submit", async (e) => {
  const f = e.target;
  if (!["ask-form-view", "lost-form", "join-form"].includes(f.id)) return;
  e.preventDefault();
  const name = f.name.value.trim();   // f.name 是輸入欄（表單裡叫 name 的欄位）
  try {
    if (f.id === "ask-form-view") {
      const r = await post(`${BASE}/ask-view`, { name }, null);
      setGuestKey(r.key); localStorage.setItem(K.asked, JSON.stringify({ name }));
      renderDoor(true); toast(t("askedToast"));
    } else if (f.id === "lost-form") {
      const r = await post(`${BASE}/reset-code`, { name }, null);
      setPending({ proposal_id: r.proposal_id, code: r.code, kind: "reset" });
      await load(); scrollTo(0, 0);
    } else {
      const r = await post(`${BASE}/join`, { name, space_id: Number(f.space.value), move_in: f.move_in.value, agree: f.agree.checked, settings_rev: S.house.settings_rev }, null);
      setPending({ proposal_id: r.proposal_id, code: r.code, kind: "join", space_id: Number(f.space.value), move_in: f.move_in.value });
      await load(); toast(t("joinSent")); scrollTo(0, 0);
    }
  } catch (err) { toast(err.message, true); if (err.code === 50832) load(); }
});
document.addEventListener("click", async (e) => {
  const b = e.target.closest("#door button");
  if (!b) return;
  if (b.dataset.claim) {
    const id = Number(b.dataset.claim);
    if (!(await ask(t("claimConfirm", b.textContent)))) return;
    try { const r = await post(`${BASE}/claim`, { member_id: id }, null); setLogin(r.code, r.member_id); await load(); askWho("account"); }
    catch (err) { toast(err.message, true); }
  } else if (b.hasAttribute("data-ask-again")) { localStorage.removeItem(K.asked); setGuestKey(null); renderDoor(true); }
  else if (b.hasAttribute("data-withdraw-mine")) {
    try { await post(`${BASE}/proposals/${pending.proposal_id}/withdraw`, {}, pending.code); setPending(null); toast(t("withdrawn")); await load(); }
    catch (err) { toast(err.message, true); }
  }
});
