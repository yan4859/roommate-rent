// 合租帳本前端：一個檔案，不用框架。文字都在 i18n.js（中英雙語）。
//   /            首頁：建立一個家、輸入家的代碼、匯入資料、最近打開過的家
//   /h/<代碼>    一個家：家事、進出、確認、結算、相簿、設定。還不是室友的人看到的畫面在 door.js，手機通知在 notify.js
//
// 三種代碼：家的代碼在網址裡（只看得到家名和人數）；邀請連結 # 後面的 key 能看規則 7 天；
// 個人代碼存在這台手機（看全部資料、登記、確認、同意事情都會帶著）。
const VERSION = "1.0.0";   // 發行時跟 package.json 一起改
const REPO_URL = "https://github.com/yan4859/roommate-rent";

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (n) => { const r = Math.round(n); return (r < 0 ? "−" : "") + Math.abs(r).toLocaleString("en-US"); };
const cash = (n) => money(n) + t("unit");
const pts = (n, d = 2) => String(Math.round(Number(n) * 10 ** Math.max(d, 2)) / 10 ** Math.max(d, 2));   // 最多兩位小數、不補 0：同一筆分數各處寫法一樣
const ymd = (d) => String(d).slice(0, 10);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ym = (d) => {
  const s = ymd(d), y = s.slice(0, 4), m = Number(s.slice(5, 7));
  return LANG === "zh" ? `${y} 年 ${m} 月` : `${MONTHS[m - 1]} ${y}`;
};
const dayText = (d) => {
  const s = ymd(d), y = s.slice(0, 4), m = Number(s.slice(5, 7)), dd = Number(s.slice(8, 10));
  return LANG === "zh" ? `${y} 年 ${m} 月 ${dd} 日` : `${MONTHS[m - 1]} ${dd}, ${y}`;
};
const hm = (d) => String(d).slice(11, 16);
const addDay = (d, n) => { const x = new Date(ymd(d) + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const md = (d) => { const s = ymd(d); return `${Number(s.slice(5, 7))}/${Number(s.slice(8, 10))}`; };
const addMonths = (d, n) => {   // 只用年月數字算，不經過 Date（toISOString 會轉成 UTC，台灣時間會倒退一天）
  const [y, m] = ymd(d).split("-").map(Number), t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}-01`;
};
const payLine = (from, to, amount) => `<div class="pay-line">${t("payLine", esc(from), esc(to), `<b class="num">${money(amount)}</b>`)}</div>`;

// 代碼：不分大小寫、去掉空白和連字號、容易看錯的字換掉（跟伺服器一樣的規則）
const normCode = (s) => String(s ?? "").toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
const groupCode = (c) => (c && /^[0-9A-Z]+$/.test(c) ? c.match(/.{1,4}/g).join("-") : c ?? "");

let TOKEN = location.pathname.match(/^\/h\/([A-Za-z0-9_-]{16,40})\/?$/)?.[1] ?? null;
// 手打的家的代碼（小寫、0 打成 O）先換成正式的寫法，這台手機記的東西才不會分成好幾份
if (TOKEN && /^[0-9A-Za-z]{16}$/.test(TOKEN) && normCode(TOKEN) !== TOKEN) location.replace(`/h/${normCode(TOKEN)}${location.search}`);
const BASE = TOKEN ? `/api/h/${TOKEN}` : "";
// 直接登入的連結：/h/<家的代碼>#code=<個人代碼>。代碼放在 # 後面，不會送到伺服器、也不會進記錄；
// 讀到就馬上從網址拿掉，再照登入表單一樣送出（成功設 cookie、失敗照一般的登入錯誤顯示）
// 邀請連結也一樣：/h/<家的代碼>#key=<16 碼>
const hash = new URLSearchParams(TOKEN ? location.hash.slice(1) : ""), hashCode = hash.get("code"), hashKey = hash.get("key");
if (hashCode || hashKey) history.replaceState(null, "", location.pathname + location.search);

// 這台手機記住的：個人代碼、我是誰、還在等同意的申請、主人還沒送出的改動
const KEYS = ["code", "me", "pending", "draft", "key", "asked", "push", "invite", "demo", "skip", "inviteHide", "noticed"];
const K = Object.fromEntries(KEYS.map((k) => [k, `${k}:${TOKEN}`]));
let myCode = TOKEN ? localStorage.getItem(K.code) : null;
let me = TOKEN ? Number(localStorage.getItem(K.me)) || null : null;
const readJson = (k, d) => { try { return JSON.parse(localStorage.getItem(k) || "null") ?? d; } catch { return d; } };
let pending = TOKEN ? readJson(K.pending, null) : null;
let draft = TOKEN ? readJson(K.draft, []) : [];
let guestKey = TOKEN ? localStorage.getItem(K.key) : null;   // 室友給的邀請、或我請室友讓我看的那把鑰匙
function setGuestKey(k) { guestKey = k; if (k) localStorage.setItem(K.key, k); else localStorage.removeItem(K.key); }
if (hashKey) { setGuestKey(normCode(hashKey)); localStorage.removeItem(K.asked); }
// 這支手機的隨機編號：伺服器只存雜湊，用來認出「沒看過的裝置」（不是手機的 MAC，網站拿不到 MAC）
const DEVICE = localStorage.getItem("device") || [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, "0")).join("");
localStorage.setItem("device", DEVICE);
/** 連結換過了：把這支手機記的東西搬到新的連結底下 */
function moveTo(token) {
  for (const k of KEYS) { const v = localStorage.getItem(K[k]); if (v != null) { localStorage.setItem(`${k}:${token}`, v); localStorage.removeItem(K[k]); } }
  localStorage.setItem("houses", JSON.stringify(myHouses().map((h) => (h.token === TOKEN ? { ...h, token } : h))));
  location.replace(`/h/${token}`);
}
const saveDraft = () => localStorage.setItem(K.draft, JSON.stringify(draft));
function setLogin(code, id) {
  myCode = code; me = id;
  localStorage.setItem(K.code, code); localStorage.setItem(K.me, String(id));
}
function logout(server = false) {
  if (server && pushSub && localStorage.getItem(K.push)) post(`${BASE}/push/off`, { endpoint: pushSub.endpoint }).catch(() => {});
  if (server) localStorage.removeItem(K.push);
  if (server) fetch(`${BASE}/logout`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => {});
  myCode = null; me = null;
  localStorage.removeItem(K.code); localStorage.removeItem(K.me);
}
function setPending(p) { pending = p; if (p) localStorage.setItem(K.pending, JSON.stringify(p)); else localStorage.removeItem(K.pending); }

async function api(path, opts = {}, code = myCode) {
  const headers = { ...(opts.headers || {}), "X-Lang": LANG, "X-Device": DEVICE };
  if (code) headers["X-Member-Code"] = code;
  if (guestKey) headers["X-Guest-Key"] = guestKey;
  const r = await fetch(path, { ...opts, headers });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    // 沒有內容的 429：Cloudflare 免費方案一天 10 萬次請求用完了，回的是它自己的錯誤頁
    const e = new Error(j.error || (r.status === 429 ? t("quotaErr") : t("connErr", r.status))); e.status = r.status; e.code = j.code;
    // 存著的個人代碼不能用了（例如在別支手機換了新代碼）：登出，請他重新登入
    if (r.status === 401 && j.code === 51001 && code && code === myCode) { logout(); setTimeout(() => load(), 0); e.message = t("loginExpired"); }
    throw e;
  }
  return j;
}
const post = (path, body, code) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }, code);

/** 網頁裡的對話框。不用瀏覽器內建的 confirm／prompt：LINE 和部分 App 內的瀏覽器會擋掉，按了就像壞掉
 *  回傳：確認框 true／false；有輸入欄時回傳輸入的字，取消是 null */
function ask(msg, { ok = t("ok"), cancel = t("cancel"), danger = false, input = null } = {}) {
  const d = $("#ask-dialog");
  $("#ask-msg").textContent = msg;
  $("#ask-extra").innerHTML = input ? `<input type="text" id="ask-input" maxlength="${input.max ?? 200}" placeholder="${esc(input.ph ?? "")}"
    value="${esc(input.value ?? "")}" ${input.readonly ? "readonly" : ""} autocomplete="off">` : "";
  $("#ask-ok").textContent = ok;
  $("#ask-ok").className = danger ? "danger" : "primary";
  $("#ask-cancel").textContent = cancel ?? "";
  $("#ask-cancel").hidden = cancel === null;
  return new Promise((res) => {
    d.returnValue = "";
    d.addEventListener("close", () => res(d.returnValue === "ok" ? (input ? $("#ask-input").value : true) : (input ? null : false)), { once: true });
    d.showModal();
    if (input) setTimeout(() => { const i = $("#ask-input"); i.focus(); if (input.readonly) i.select(); }, 30);
  });
}

/** 有好幾個欄位的對話框：html 放欄位，按「好」回傳 FormData，取消是 null */
function sheet(title, html, ok = t("ok")) {
  const d = $("#ask-dialog");
  $("#ask-msg").textContent = title;
  $("#ask-extra").innerHTML = html;
  $("#ask-ok").textContent = ok; $("#ask-ok").className = "primary";
  $("#ask-cancel").textContent = t("cancel"); $("#ask-cancel").hidden = false;
  return new Promise((res) => {
    d.returnValue = "";
    d.addEventListener("close", () => res(d.returnValue === "ok" ? new FormData($("#ask-form")) : null), { once: true });
    d.showModal();
  });
}

// 預設家事、請客清單跟著介面語言顯示（只改顯示，存的名字不動）：英文室友才分得出哪個是倒垃圾
const NAME_EN = { 洗碗: "Dishes", 煮飯: "Cooking", 倒垃圾: "Trash", 拖地: "Mop the floor", 刷浴室: "Clean the bathroom", 清冰箱: "Clean the fridge",
  手搖飲: "Bubble tea", 便當: "Lunch box", 火鍋: "Hot pot", 杯: "cup", 個: "box", 頓: "meal" };
const NAME_ZH = { Dishes: "洗碗", Cooking: "煮飯", Trash: "倒垃圾", "Mop the floor": "拖地", "Clean the bathroom": "刷浴室", "Clean the fridge": "清冰箱",
  Coffee: "咖啡", Takeout: "外帶餐", Pizza: "披薩", cup: "杯", meal: "份", night: "晚" };
const dn = (n) => (LANG === "en" ? NAME_EN[n] : NAME_ZH[n]) ?? n;
const [SEP, COMMA, COLON] = LANG === "zh" ? ["、", "，", "："] : [", ", ", ", ": "];   // 標點跟著語言
// 每分價：大的不要小數、要千分位
const ppt = (n) => (n >= 100 ? money(n) : Number(n).toFixed(n >= 10 ? 1 : 2));

function toast(msg, err = false) {
  const el = $("#toast");
  // 開著對話框時，提示要放進對話框裡，不然會被對話框的暗色背景蓋住、看起來很淡
  const host = document.querySelector("dialog[open]") ?? document.body;
  if (el.parentNode !== host) host.appendChild(el);
  el.textContent = msg; el.className = "toast show" + (err ? " err" : "");
  clearTimeout(el._h); el._h = setTimeout(() => (el.className = "toast"), err ? 6000 : 4000);
}

// 最近打開過的家：存在這台手機的瀏覽器裡
const myHouses = () => readJson("houses", []);
function rememberHouse(token, name) {
  const list = myHouses().filter((h) => h.token !== token);
  list.unshift({ token, name, at: Date.now() });
  localStorage.setItem("houses", JSON.stringify(list.slice(0, 10)));
}
function forgetHouse(token) {
  localStorage.setItem("houses", JSON.stringify(myHouses().filter((h) => h.token !== token)));
  for (const k of KEYS) localStorage.removeItem(`${k}:${token}`);
}
const houseLink = (token) => `${location.origin}/h/${token}`;
// 分享出去的連結帶 openExternalBrowser=1：從 LINE 點開時用手機的瀏覽器開，不開在 LINE 裡（LINE 的瀏覽器容易清掉登入）
const shareLink = (token) => `${houseLink(token)}?openExternalBrowser=1`;
const inLineApp = / Line\//i.test(navigator.userAgent);
const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const isAndroid = /Android/i.test(navigator.userAgent);
const isIos = !isAndroid && (/iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));   // iPad 會假裝是 Mac
const isMobile = isIos || isAndroid;

async function copy(text, ok = t("copied")) {
  try { await navigator.clipboard.writeText(text); toast(ok); }
  catch { ask(t("copyPrompt"), { input: { value: text, readonly: true, max: 500 }, ok: t("close"), cancel: null }); }   // 區網的 http:// 沒有剪貼簿權限，讓他自己複製
}
// 中文介面給 LINE（台灣室友群組幾乎都在 LINE）；英文介面用手機內建的分享選單
const shareButtons = (link) => (LANG === "zh"
  ? `<a class="teal btn" href="https://line.me/R/share?text=${encodeURIComponent(t("shareText", S.house.name, link))}" target="_blank" rel="noopener">${t("shareLine")}</a>`
  : `<button type="button" class="teal" data-share="${esc(link)}">${t("share")}</button>`);
/** 邀請連結：本身就帶著我的同意，拿到的人 7 天內看得到規則、可以申請。5 天內重複按給同一條，不用每次開新的 */
// 自己架、用 localhost 打開的：這種網址傳給別人打不開
const localOnly = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(location.hostname);
async function invite() {
  let inv = readJson(K.invite, null);
  if (!inv || Date.now() - inv.at > 5 * 86400e3 || !(S.views || []).some((v) => v.by_id === me && !v.name)) {
    try { inv = { key: (await post(`${BASE}/invite`, {})).key, at: Date.now() }; } catch (e) { return toast(e.message, true); }
    localStorage.setItem(K.invite, JSON.stringify(inv));
    load();
  }
  const link = `${shareLink(TOKEN)}#key=${inv.key}`;
  $("#who-body").innerHTML = `<h3>${t("inviteH")}</h3><p class="small">${t("inviteP")}</p>${localOnly ? `<div class="notice warn small">${t("localLink")}</div>` : ""}<div class="link-box">${esc(link)}</div>
    <div class="actions"><button class="ghost" data-copy="${esc(link)}">${t("copyLink")}</button>${shareButtons(link)}</div>
    <div class="actions"><button class="ghost small-btn" data-close>${t("close")}</button></div>`;
  $("#who-dialog").showModal();
}
async function nativeShare(link) {
  if (navigator.share) { try { await navigator.share({ title: S.house.name, text: t("shareText", S.house.name, link) }); } catch { /* 使用者取消 */ } }
  else copy(link, t("linkCopied"));
}
const codeBox = (code, big = false) => `<div class="code-box${big ? " big" : ""}"><span class="code num">${esc(groupCode(code))}</span>
  <button class="ghost small-btn" data-copy="${esc(code)}">${t("copyCode")}</button></div>`;
const langButton = () => `<button class="lang-btn" data-lang aria-label="${t("switchLabel")}">${t("switchTo")}</button>`;
const deployLink = () => `<a href="${REPO_URL}${t("deployAnchor")}" target="_blank" rel="noopener">${t("deployLink")}</a>`;

document.addEventListener("click", (e) => {
  if (e.target.closest("[data-lang]")) switchLang();
  const c = e.target.closest("[data-copy]");
  if (c) copy(c.dataset.copy);
  const sh = e.target.closest("[data-share]");
  if (sh) nativeShare(sh.dataset.share);
});

// ================================================================ 首頁

async function renderLanding() {
  document.title = t("landingTitle");
  const el = $("#landing");
  el.hidden = false;
  const recent = myHouses();
  el.innerHTML = `
  <div class="landing">
    <header class="hero">
      <div class="brand"><div><div class="brand-mark">${t("mark")}</div><div class="brand-name">${t("appName")}</div></div>${langButton()}</div>
      <h1>${t("heroH1")}</h1>
      <div class="note demo" role="img" aria-label="${t("demoLabel")}">
        <p class="note-title">${t("demoTitle")}</p>
        <div class="kv">${t("demoLines").map(([n, x]) => `<div><span>${n}</span><b class="num">${x}</b></div>`).join("")}</div>
        <div class="muted small">${t("demoSub")}</div>
      </div>
      <ul class="how">${t("how").map(([k, v]) => `<li><b>${k}</b>${v}</li>`).join("")}</ul>
      <p class="muted small">${t("heroP")}</p>
    </header>
    <div id="trial-note"></div>

    <h2>${t("tryH")}</h2>
    <div class="card"><p class="muted small" style="margin-top:0">${t("tryP")}</p>
      <div class="actions" style="justify-content:flex-start"><button class="primary" id="try-go">${t("tryBtn")}</button></div></div>

    <h2>${t("enterH")}</h2>
    <form class="card" id="enter-form">
      <p class="muted small" style="margin-top:0">${t("enterP")}</p>
      <div class="form-row">
        <label class="grow">${t("houseCode")}<input type="text" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="${t("enterPh")}" required></label>
        <button class="primary">${t("enterGo")}</button>
      </div>
    </form>

    ${recent.length ? `<h2>${t("recent")}</h2><div class="card">${recent.map((h) =>
      `<div class="review-item"><a href="/h/${esc(h.token)}"><b>${esc(h.name)}</b></a>
        <button class="ghost small-btn" data-forget="${esc(h.token)}">${t("forget")}</button></div>`).join("")}</div>` : ""}

    <h2>${t("createH")}</h2>
    <form class="card create" id="create-form">
      <p class="muted small" style="margin-top:0">${t("createP")}</p>
      <div class="form-row">
        <label class="grow">${t("houseName")}<input type="text" name="name" maxlength="50" placeholder="${t("houseNamePh")}" required></label>
        <label>${t("totalRent")}<input type="number" name="total_rent" min="1" step="1" placeholder="${t("totalRentPh")}" required></label>
      </div>
      <div class="form-row" style="margin-top:10px">
        <label class="grow">${t("meName")}<input type="text" name="me" maxlength="30" placeholder="${t("meNamePh")}" required></label>
        <label>${t("setPeriodDay")}<input type="number" name="period_day" min="1" max="28" step="1" value="${new Date().getDate() <= 28 ? new Date().getDate() : 1}" required></label>
      </div>
      <p class="muted small">${t("periodDayP")}</p>
      <h3>${t("roomsH")}</h3>
      <p class="muted small">${t("roomsP")}</p>
      <div id="room-rows"></div>
      <button type="button" class="ghost" id="add-row">${t("addRoom")}</button>
      <p class="hint" id="rent-hint"></p>
      <p class="muted small">${t("commonRentP")} ${t("noUtilities")}</p>
      <p class="muted small">${t("createOutsideP")}</p>
      <div class="form-row" style="margin-top:14px">
        <label class="check"><input type="checkbox" name="defaults" checked> ${t("defaults")}</label>
      </div>
      <div class="actions"><button class="primary" id="create-go">${t("createGo")}</button></div>
    </form>

    <h2>${t("importH")}</h2>
    <div class="card">
      <p class="muted small" style="margin-top:0">${t("importP")}</p>
      <label class="ghost file-btn">${t("importBtn")}<input type="file" id="import-file" accept="application/json,.json"></label>
    </div>

    <footer class="foot muted small">
      ${t("foot", `<a href="${REPO_URL}" target="_blank" rel="noopener">${REPO_URL.replace("https://", "")}</a>`)} v${VERSION}
    </footer>
  </div>`;

  $("#try-go").onclick = async (e) => {
    const b = e.currentTarget;
    b.disabled = true; b.textContent = t("tryBusy");
    try {
      const r = await post("/api/demo", { lang: LANG });
      localStorage.setItem(`demo:${r.token}`, JSON.stringify(r.members));   // 四個人的代碼都在這台手機：可以換人看
      localStorage.setItem(`code:${r.token}`, r.members[0].code);
      localStorage.setItem(`me:${r.token}`, String(r.members[0].member_id));
      localStorage.setItem("tab", "chores");
      location.href = `/h/${r.token}`;
    } catch (err) { toast(err.message, true); b.disabled = false; b.textContent = t("tryBtn"); }
  };
  $("#enter-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const raw = e.target.code.value.trim();
    const fromLink = raw.match(/\/h\/([A-Za-z0-9_-]{16,40})/)?.[1];
    const code = fromLink ?? (/^[0-9A-Za-z\s-]+$/.test(raw) && normCode(raw).length === 16 ? normCode(raw) : null);
    if (!code) return toast(t("enterBad"), true);
    location.href = `/h/${code}`;
  });

  const rows = $("#room-rows");
  const addRow = () => {
    const i = rows.children.length;
    const d = document.createElement("div");
    d.className = "form-row member-row";
    d.innerHTML = `<label class="grow">${t("roomName")}<input type="text" name="r_name" maxlength="30" value="${esc(t("roomNameDefault", i))}" required></label>
      <label><span data-rl>${t("roomRent")}</span><input type="number" name="r_rent" min="0" step="1" placeholder="${t("roomRentPh")}" required></label>
      <label class="check mine"><input type="radio" name="mine" ${i === 0 ? "checked" : ""}> ${t("mine")}</label>
      <label class="check"><input type="checkbox" name="r_out"> ${t("outsideL")}</label>
      <button type="button" class="ghost small-btn" data-delrow aria-label="${t("removeRoom")}">${t("remove")}</button>`;
    rows.appendChild(d);
  };
  addRow(); addRow();
  const hint = () => {
    const f = $("#create-form"), total = Number(f.total_rent.value) || 0;
    const priv = [...f.querySelectorAll("[name=r_rent]")].reduce((a, i) => a + (Number(i.value) || 0), 0);
    // 自己住的那間不能標成不加入
    for (const r of rows.children) { const o = r.querySelector("[name=r_out]"); o.disabled = r.querySelector("[name=mine]").checked; if (o.disabled) o.checked = false; r.querySelector("[data-rl]").textContent = t(o.checked ? "outsidePay" : "roomRent"); }
    const n = [...rows.children].filter((r) => !r.querySelector("[name=r_out]").checked).length;
    $("#rent-hint").innerHTML = total ? (priv > total ? `<span class="bad">${t("hintBad", money(priv), money(total))}</span>`
      : t("hintRooms", money(total - priv), n, money((total - priv) / n))) : "";
  };
  $("#create-form").addEventListener("input", hint); hint();
  $("#add-row").onclick = () => { if (rows.children.length < 12) addRow(); hint(); };
  rows.addEventListener("click", (e) => {
    if (e.target.dataset.delrow === undefined || rows.children.length <= 1) return;
    const row = e.target.closest(".member-row"), wasMine = row.querySelector("[name=mine]").checked;
    row.remove();
    if (wasMine) rows.querySelector("[name=mine]").checked = true;
    hint();
  });

  $("#create-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target, btn = $("#create-go");
    const rooms = [...rows.children].map((r) => ({
      name: r.querySelector("[name=r_name]").value.trim(), rent: Number(r.querySelector("[name=r_rent]").value),
      mine: r.querySelector("[name=mine]").checked,
    })).map((r, i) => (rows.children[i].querySelector("[name=r_out]").checked ? { ...r, outside: r.rent } : r));   // 不加入的人：填的就是他每月付的錢
    btn.disabled = true;
    try {
      const r = await post("/api/houses", {
        name: f.name.value.trim(), total_rent: Number(f.total_rent.value), me: f.me.value.trim(), period_day: Number(f.period_day.value),
        rooms, commons: [], lang: LANG, tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
        default_chores: f.defaults.checked, default_treats: f.defaults.checked,
      });
      rememberHouse(r.token, f.name.value.trim());
      localStorage.setItem(`code:${r.token}`, r.code);
      localStorage.setItem(`me:${r.token}`, String(r.member_id));
      location.href = `/h/${r.token}?new=1`;
    } catch (err) { toast(err.message, true); btn.disabled = false; }
  });

  $("#import-file").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const r = await post("/api/import", data);
      rememberHouse(r.token, data?.house?.name || t("importedName"));
      location.href = `/h/${r.token}`;
    } catch (err) { toast(err instanceof SyntaxError ? t("importBad") : err.message, true); }
    e.target.value = "";
  });

  el.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-forget]");
    if (b && await ask(t("forgetConfirm"))) { forgetHouse(b.dataset.forget); renderLanding(); }
  });

  try {
    const u = await api("/api/usage");
    if (u.trial_days > 0) $("#trial-note").innerHTML = `<div class="notice">${t("trialLanding", u.trial_days, deployLink())}</div>`;
  } catch { /* 用量查不到不影響建立 */ }
}

// ================================================================ 一個家

let S = null;
let tab = localStorage.getItem("tab") || "chores";
const params = new URLSearchParams(location.search);
const isNew = params.get("new") === "1";
if (isNew) tab = "chores";   // 剛建好的家從「家事」開始，不要停在上次看的分頁
const loginResult = params.get("login");   // 登入表單送出後回來：ok 或錯誤碼
if (location.search) history.replaceState(null, "", location.pathname);
let showWelcome = isNew, welcomeCode = isNew, welcomeInvite = isNew;
// 一把尺（兩層共用）：時間 × 難度 × 不想做；家事設定的時間只到 90 分鐘
const T_MIN = [5, 10, 20, 30, 60, 90, 120, 180], LV3 = [1, 1.3, 1.6];
const MINUTES = T_MIN.filter((m) => m <= 90), DIRTY = LV3, EFFORT = LV3;
const suggestPoints = (m, d, e) => Math.max(0.5, Math.round(m / 10 * d * e * 2) / 2);
let ratedPending = new Set();          // 我評過、還沒公布的（伺服器只告訴本人）
const skipKey = () => `skip:${TOKEN}`;
const skipped = () => new Set(JSON.parse(localStorage.getItem(skipKey()) || "[]"));
// 等我評分的：別人登記、還在評分期、我還沒評也沒略過；0 分的不用評。
// 例外：前面被扣的分數之後可能算到這筆（他自己上次被扣的，或同一件家事前一筆還在評），現在是 0 分也要評得到
const nextInLine = (d) => S.done.some((x) => x.status === "pending" && x.chore_type_id === d.chore_type_id && x.done_id !== d.done_id && x.done_at <= d.done_at);
const toRate = () => (me ? S.done.filter((d) => d.status === "pending" && d.member_id !== me && (d.raw_points >= 0.01 || d.held >= 0.01 || nextInLine(d))
  && !(withMe(d) && withMe(d).state !== "no") && !ratedPending.has(d.done_id) && !skipped().has(d.done_id)) : []);
/** 一起做：這筆裡的我；等我回答的 */
const withMe = (d) => d.withs?.find((w) => w.id === me);
const withForMe = () => (canWrite() ? S.done.filter((d) => !d.settled && withMe(d)?.state === "asked") : []);
let myRatings = new Map();             // 我評過、還沒公布的：done_id → { level, comment }（公布前可以改、撤回）
const rateDraft = {};                  // 正在評的：done_id → { level, comment }
const rateEdit = new Set();            // 評過、按了「改」的
let ctEdit = null, ctTouched = false;  // 設定頁的家事表單：正在改哪一件、分數有沒有手動改過

function applyStatic() {
  $("#home-link").title = t("home");
  $("#brand-mark").textContent = t("mark");
  $("#house-name").textContent = t("appName");
  $("#lang-btn").textContent = t("switchTo");
  $("#lang-btn").setAttribute("aria-label", t("switchLabel"));
  const tabs = t("tabs");
  document.querySelectorAll(".tabs button").forEach((b) => {
    b.innerHTML = `${esc(tabs[b.dataset.tab])}<span class="dot" id="dot-${b.dataset.tab}"></span>`;
  });
  $("#out-label").textContent = t("outsourced");
  $("#note-input").placeholder = t("notePh");
  $("#done-cancel").textContent = t("cancel");
  $("#done-ok").textContent = t("logIt");
  $("#for-label").textContent = t("forL");
  $("#ph0-l").textContent = t("phBefore");
  $("#ph1-l").textContent = t("phAfter");
  document.querySelectorAll("[data-pick-label]").forEach((x) => (x.textContent = t("pickPhoto")));
  $("#ask-cancel").textContent = t("cancel");
}

let acting = false;   // 送出中：網路慢時再按一次不會再送一次（壞資料測試：連按 5 下會登記 5 筆）
async function act(fn, ok) {
  if (acting) return;
  acting = true; document.body.classList.add("busy");
  try { const r = await fn(); if (ok) toast(typeof ok === "function" ? ok(r) : ok); await load(); return r; }
  catch (e) { toast(e.message, true); }
  finally { acting = false; document.body.classList.remove("busy"); }
}

function treatText(amount) {
  const a = Math.abs(amount);
  const fits = (S.treats || []).map((x) => ({ ...x, n: a / x.price })).filter((x) => x.n >= 0.75 && x.n <= 12);
  if (!fits.length) {
    const cheapest = (S.treats || [])[0];
    return cheapest && a < cheapest.price ? t("treatLess", esc(dn(cheapest.unit)), esc(dn(cheapest.name))) : "";
  }
  return t("treatAbout", fits.slice(0, 2).map((x) => t("treatPart", Math.round(x.n), esc(dn(x.unit)), esc(dn(x.name)))));
}
/** 下一期帳單的調整：正的是多繳 */
const adj = (n) => (Math.round(n) > 0 ? t("adjMore", money(n)) : Math.round(n) < 0 ? t("adjLess", money(-n)) : t("even"));
const myBill = () => (S.books?.bills || []).find((b) => b.member_id === me);
const memberName = (id) => S.members.find((m) => m.member_id === id)?.name ?? "?";
const active = () => S.members.filter((m) => m.active);
const vacancies = () => S.spaces.filter((x) => x.kind === "private" && !x.owner_id && x.outside == null);
const isOwner = () => me != null && S.house.owner_id === me;
const canWrite = () => me != null && active().some((m) => m.member_id === me);
const openProposals = () => S.proposals.filter((p) => p.status === "open" || p.status === "waiting");
/** 要我處理的：等我投票的，和衝著我的身分來的（換我的代碼、說我失聯） */
const needsMe = () => openProposals().filter((p) => p.waiting.includes(me) || (p.rule === "identity" && p.target_id === me));

function ago(at) {
  if (!at) return t("neverDone");
  const sec = (new Date(String(S.now).replace(" ", "T")) - new Date(String(at).replace(" ", "T"))) / 1000;
  if (sec < 90) return t("justNow");
  if (sec < 3600) return t("minAgo", Math.max(1, Math.round(sec / 60)));
  if (sec < 86400) return t("hourAgo", Math.round(sec / 3600));
  return t("dayAgo", Math.round(sec / 86400));
}

/** 一期剛結束時，伺服器這次先結算、回「再問一次」（結算和算畫面分兩次做） */
async function overview() {
  for (let i = 0; i < 60; i++) { const o = await api(`${BASE}/overview`); if (!o.again) return o; }
  throw new Error(t("connErr", "again"));
}
const addHours = (s, h) => new Date(Date.parse(String(s).replace(" ", "T") + "Z") + h * 3600e3).toISOString().slice(0, 19).replace("T", " ");
/** 我現在打開 = 看到了，48 小時從現在起算。伺服器同時在記，這份資料可能還是記下以前的，先照同樣的規則補上 */
function markSeen() {
  if (!canWrite()) return;
  for (const p of openProposals()) if (p.data.scope === "lost" && p.target_id === me) { p.status = "rejected"; p.result = "blocked"; p.waiting = []; }   // 打開就取消
  const soon = addHours(S.now, 48), cut = (d) => (d < soon ? d : soon);
  for (const j of S.books?.jobs || []) for (const l of j.lines)
    if (l.wait_id === me && !l.seen_at && l.deadline && !j.withdrawn_at) { l.seen_at = S.now; l.deadline = cut(l.deadline); }
  for (const m of messes()) {
    const mine = m.causers.find((c) => c.id === me && !c.removed && !c.seen);
    if (!mine || !messVoting(m)) continue;
    mine.seen = true;
    if (!messUnseen(m).length) m.vote_deadline = cut(m.vote_deadline);
  }
}

async function load(soft = false) {
  // 我是誰：這台手機存的代碼不見了（Safari 清掉、換了瀏覽器）就從伺服器設的 cookie 找回來；順便延長 cookie。
  // 還在等同意的人用申請時拿到的代碼問：通過了就直接登入
  let [ov, who] = await Promise.all([overview(), api(`${BASE}/me`, {}, myCode || pending?.code || null).catch(() => null)]);
  if (who?.member && (who.code !== myCode || who.member.member_id !== me)) {
    setLogin(who.code, who.member.member_id);
    if (pending && normCode(pending.code) === normCode(who.code)) { setPending(null); toast(t("pendingDone")); }
    if (ov.view !== "member") ov = await overview();
  } else if (who && !who.member && myCode) { logout(); if (ov.view === "member") ov = await overview(); }
  pendingInfo = pending ? who?.pending ?? null : null;
  if (pendingInfo && !["open", "waiting"].includes(pendingInfo.status)) {   // 沒通過（通過的話上面就登入了）
    if (pendingInfo.status !== "applied") toast(t("pendingNo", pendingInfo.result === "blocked" ? t("blockedBy") : pendingInfo.result ?? ""), true);
    setPending(null); pendingInfo = null;
  }
  if (ov.house.token !== TOKEN) return moveTo(ov.house.token);
  S = ov;
  rememberHouse(TOKEN, S.house.name);
  document.title = t("pageTitle", S.house.name);
  $("#house-name").textContent = S.house.name;
  const inside = S.view === "member";
  $("#tabs").hidden = !inside; $("#door").hidden = inside; $("#app").classList.toggle("outside", !inside);
  if (!inside) {
    if (S.view === "former") {   // 只有自己的資料：湊成跟平常一樣的形狀，帳單的畫面共用
      me = S.me.member_id;
      S.members = [S.me, ...(S.collector && S.collector.member_id !== me ? [S.collector] : [])];
      S.books = { finals: S.finals, bills: S.bills, unpaid_bills: S.unpaid_bills, payments: { list: S.payments, money: [] }, collector_id: S.collector?.member_id };
    } else S.members = [];
    $("#house-sub").textContent = "";
    renderHeader(); $("#banner").innerHTML = inLineApp ? lineNotice() : "";
    document.querySelectorAll(".tab").forEach((x) => x.classList.remove("on"));
    return renderDoor(!soft);
  }
  // 我上次被扣掉的分數，這次要有人評過才算：卡片和登記畫面都只先寫一定拿得到的
  for (const c of S.chores) if (c.own?.[me]) { c.cut = c.accrued_points - c.own[me].pts; c.accrued_points = c.own[me].pts; c.accrued_money = Math.round(c.own[me].money); }
  ratedPending = new Set(who?.rated_pending || []);
  myRatings = new Map((who?.my_ratings || []).map((x) => [x.done_id, x]));
  myQuotes = new Map((who?.my_quotes || []).map((x) => [x.offer_id, x.quote]));
  myVotes = new Map((who?.my_votes || []).map((x) => [`${x.job_id}:${x.payer_id}`, x.side]));
  myMessVotes = new Map((who?.my_mess_votes || []).map((x) => [x.mess_id, x.k]));
  myMessClears = new Map((who?.my_mess_clears || []).map((x) => [`${x.mess_id}:${x.causer_id}`, x.agree]));
  if (pending && myCode) {   // 我又登入了，或申請已經有結果
    const p = S.proposals.find((x) => x.proposal_id === pending.proposal_id);
    if (p && !["open", "waiting"].includes(p.status)) setPending(null);
  }
  localStorage.removeItem(K.asked);
  markSeen();
  $("#house-sub").textContent = t("houseSub", S.spaces.filter((x) => x.kind === "private").length, active().length, money(S.house.total_rent));
  renderHeader();
  const pend = toRate().length, fin = myFinal();
  const mineToPay = payTodo().length > 0 || (fin ? fin.status === "final" : (myBill()?.rest ?? 0) > 0 && !claimsOf(me, S.books.period?.period_id).length);
  $("#dot-review").classList.toggle("show", !!me && (pend > 0 || withForMe().length > 0 || linesForMe().length > 0 || messesForMe().length > 0));
  $("#dot-settle").classList.toggle("show", mineToPay);
  // 不收照片的網站：沒有舊照片就不放相簿這一頁
  const noAlbum = !S.photos_on && !S.photos.length;
  document.querySelector('.tabs [data-tab="photos"]').hidden = noAlbum;
  if (noAlbum && tab === "photos") tab = "chores";
  $("#dot-settings").classList.toggle("show", needsMe().length > 0);
  renderBanner();
  if (!soft) render();
}

// 自動更新：回到這個網頁時、平常每 30 秒、等人同意時每 10 秒。正在打字、開著對話框、評分評到一半時不重畫；
// 設定和申請加入頁有表單，只更新上方的通知
function busy() {
  if (document.querySelector("dialog[open]")) return true;
  const a = document.activeElement;
  if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return true;
  return Object.keys(rateDraft).length > 0;
}
/** 這一頁有填了還沒送出的欄位：重畫會把它跳回原本的值（日期會悄悄變回今天） */
const filling = () => [...document.querySelectorAll(".tab.on :is(input, textarea, select)")].some((x) =>
  x.tagName === "SELECT" ? [...x.options].some((o) => o.selected !== o.defaultSelected) && !(x.selectedIndex === 0 && ![...x.options].some((o) => o.defaultSelected))
    : x.type === "checkbox" || x.type === "radio" ? x.checked !== x.defaultChecked : x.type === "file" ? x.files.length > 0 : x.value !== x.defaultValue);
async function refresh() {
  if (!S || document.hidden || busy()) return;
  try { await load(S.view !== "member" || tab === "settings" || filling()); } catch { /* 網路斷了，下次再試 */ }
}
function scheduleRefresh() {
  const waiting = pending || (S && S.view !== "member") || (S && openProposals().some((p) => p.waiting.includes(me) || p.proposer_id === me));
  setTimeout(async () => { await refresh(); scheduleRefresh(); }, waiting ? 10_000 : 30_000);
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });

function renderHeader() {
  const box = $("#me-box");
  if (!S) return;
  box.innerHTML = S.view === "member" || S.view === "former" ? `<button class="me-btn" data-account>${esc(t("meBtn", memberName(me)))}</button>`
    : S.view === "guest" ? `<button class="ghost small-btn" data-login>${t("login")}</button>` : "";
}

// ---------------------------------------------------------------- 登入、帳號

/** 登入表單：一般的 HTML 表單（送到伺服器、整頁跳回來），手機的密碼管理員才會問要不要存、下次才會自動填。
 *  帳號欄位放這個家的名字，同一個網站有好幾個家時才分得出來。 */
function codeForm(code, go, extra = "") {
  return `<form id="code-form" method="post" action="${BASE}/login-form" class="code-form">
    <label>${t("houseField")}<input type="text" name="username" autocomplete="username" value="${esc(S.house.name)}" readonly tabindex="-1"></label>
    <label>${t("myCode")}<input type="password" name="password" autocomplete="current-password" autocapitalize="characters" spellcheck="false"
      placeholder="${t("codePh")}" value="${esc(code)}" required></label>
    <label class="check small"><input type="checkbox" data-show-code ${code ? "checked" : ""}> ${t("showCode")}</label>
    <div class="actions">${extra}<button class="primary">${go}</button></div>
  </form>`;
}
function wireCodeForm() {
  const f = $("#code-form");
  if (!f) return;
  const pw = f.password, show = f.querySelector("[data-show-code]");
  const sync = () => { pw.type = show.checked ? "text" : "password"; };
  show.addEventListener("change", sync); sync();
  // 送出前換回密碼欄位（密碼管理員只認 type=password），代碼先整理成標準寫法
  f.addEventListener("submit", () => { pw.value = normCode(pw.value); pw.type = "password"; });
}

// 加到主畫面：Android 的 Chrome 會給一個安裝事件；iPhone 只能請他自己按分享
let installEvent = null;
addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvent = e; if (S) renderBanner(); });
addEventListener("appinstalled", () => { installEvent = null; localStorage.setItem("a2hs", "done"); toast(t("a2hsDone")); if (S) renderBanner(); });
const a2hsBody = () => installEvent ? `<div class="actions" style="justify-content:flex-start"><button class="primary" data-install>${t("a2hsBtn")}</button></div>`
  : `<p class="small">${isIos ? t("a2hsIos") : t("a2hsAndroid")}</p>`;

function askWho(mode = "login") {
  const d = $("#who-dialog"), body = $("#who-body");
  if (mode === "account" && me) {
    body.innerHTML = `<h3>${esc(t("meBtn", memberName(me)))}</h3>
      <p class="muted small">${t("myCodeP")}</p>${myCode ? codeBox(myCode, true) : ""}
      ${myCode ? `<div class="actions" style="justify-content:flex-start"><button class="teal" data-who="save">${t("saveBtn")}</button></div>` : ""}
      ${isMobile && !standalone && S.view === "member" ? `<h4>${t("a2hsH")}</h4>${a2hsBody()}` : ""}
      <div class="actions"><button class="ghost" data-logout>${t("logout")}</button><button class="primary" data-close>${t("close")}</button></div>`;
  } else if (mode === "save" && myCode) {
    body.innerHTML = `<h3>${t("saveH")}</h3><p class="muted small">${t("saveP")}</p>${codeForm(myCode, t("saveGo"), `<button type="button" class="ghost" data-close>${t("cancel")}</button>`)}`;
  } else {
    body.innerHTML = `<h3>${t("loginH")}</h3><p class="muted small">${t("loginP2")}</p>${codeForm("", t("loginGo"), `<button type="button" class="ghost" data-close>${t("cancel")}</button>`)}`;
  }
  wireCodeForm();
  if (!d.open) d.showModal();
}

$("#who-dialog").addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  const d = $("#who-dialog");
  if (e.target === d) return d.close();   // 點外面關掉
  if (!b) return;
  if (b.hasAttribute("data-close")) d.close();
  else if (b.dataset.who) askWho(b.dataset.who);
  else if (b.hasAttribute("data-install")) { const ev = installEvent; installEvent = null; d.close(); await ev?.prompt(); }
  else if (b.hasAttribute("data-logout")) { if (await ask(t("logoutConfirm"))) { logout(true); d.close(); load(); } }
});

// ---------------------------------------------------------------- 上方：剛建好的家、要我同意的事

function choreParts(o) {
  const parts = [o.kind === "per_use" ? t("dKindPerUse") : t("dKindPeriodic", Number(o.interval_days)), t("dPts", Number(o.full_points), o.suggested)];
  if (o.photo_rule && o.photo_rule !== "none") parts.push(t("dPhoto", t("photoRules")[o.photo_rule]));
  parts.push(o.sharers?.length ? t("dShare", esc(o.sharers.map(memberName).join(SEP))) : t("dShareAll"));
  return parts;
}
/** 房租這類可以選從哪一期開始：這一期的要講，下一期是平常 */
const whenText = (o) => (o.when === "this" ? t("fromThis") : "");
function describeOp(o) {
  const sp = (id) => S.spaces.find((s) => s.space_id === id);
  switch (o.op) {
    case "house": {
      const b = o.before ?? { name: S.house.name, total_rent: S.house.total_rent }, out = [];
      if (o.name != null && o.name !== b.name) out.push(t("dHouseName", esc(b.name), esc(o.name)));
      if (o.total_rent != null && o.total_rent !== b.total_rent) out.push(t("dTotal", cash(b.total_rent), cash(o.total_rent)) + whenText(o));
      return out;
    }
    case "space": {
      const cur = sp(o.space_id) ?? {}, b = o.before ?? cur, parts = [];
      if (o.private_rent != null && o.private_rent !== b.private_rent) parts.push(t("dRent", cash(b.private_rent ?? 0), cash(o.private_rent)) + whenText(o));
      if (o.ping != null && Number(o.ping) !== Number(b.ping)) parts.push(t("dPing", Number(b.ping), Number(o.ping)));
      if (o.name != null && o.name !== b.name) parts.push(t("dRename", esc(o.name)));
      if (o.outside !== undefined && (o.outside ?? null) !== (b.outside ?? null)) parts.push((o.outside == null ? t("dInside") : t("dOutside", cash(o.outside))) + whenText(o));
      return parts.length ? [t("dSpace", esc(b.name ?? cur.name), parts)] : [];
    }
    case "space_add": return [o.kind === "private" ? t("dSpaceAdd", esc(o.name), cash(o.private_rent ?? 0)) : t("dCommonAdd", esc(o.name))];
    case "setting": return [o.effective_month ? t("dSetting", ym(o.effective_month + (o.effective_month.length === 7 ? "-01" : "")), o.usage_enabled, Math.round(o.floor_ratio * 100)) : t("dSetting2", o)];
    case "chore_add": return [t("dChoreAdd", esc(dn(o.name)), choreParts(o))];
    case "chore_edit": {
      const b = o.before || {}, parts = [], rules = t("photoRules");
      const names = (ids) => (ids?.length ? ids.map(memberName).join(SEP) : t("everyone"));
      if (b.name != null && b.name !== o.name) parts.push(t("dArrow", t("dName"), esc(b.name), esc(o.name)));
      if (o.kind === "periodic" && b.interval_days != null && b.interval_days !== o.interval_days) parts.push(t("dArrow", t("dEvery"), b.interval_days, o.interval_days));
      if (b.full_points != null && b.full_points !== o.full_points) parts.push(t("dArrow", t("dPoints"), b.full_points, t("dPts", o.full_points, o.suggested)));
      if (b.photo_rule != null && b.photo_rule !== o.photo_rule) parts.push(t("dArrow", t("dPhotoL"), rules[b.photo_rule], rules[o.photo_rule]));
      if (b.sharers && names(b.sharers) !== names(o.sharers)) parts.push(t("dArrow", t("dShareL"), esc(names(b.sharers)), esc(names(o.sharers))));
      return [t("dChoreEdit", esc(dn(b.name ?? o.name)), parts.length ? parts : [t("dPts", o.full_points, o.suggested)])];
    }
    case "chore_retire": return [t("dChoreRetire", esc(dn(o.before?.name ?? S.chores.find((c) => c.chore_type_id === o.chore_type_id)?.name ?? "?")))];
    case "treat_add": return [t("dTreatAdd", esc(dn(o.name)), esc(dn(o.unit)), cash(o.price))];
    case "treat_remove": return [t("dTreatRemove", esc(dn(o.before?.name ?? S.treats.find((x) => x.treat_id === o.treat_id)?.name ?? "?")))];
    case "move_out": return [o.lost || !o.move_out || o.move_out <= S.today ? t("dMoveOutLost", esc(o.before?.name ?? memberName(o.member_id)), dayText(o.move_out ?? S.today)) : t("dMoveOut", esc(o.before?.name ?? memberName(o.member_id)), dayText(o.move_out)), ...(o.new_owner_name ? [t("dNewOwner", esc(o.new_owner_name))] : [])];
    case "swap": return [o.with ? t("dSwap", esc(memberName(o.member_id)), esc(o.before.room), esc(memberName(o.with)), esc(o.before.to)) : t("dSwapEmpty", esc(memberName(o.member_id)), esc(o.before.room), esc(o.before.to)), t("dSwapRent")];
    case "delete_house": return [o.settle ? t("dDissolve", esc(o.before?.name ?? S.house.name), dayText(o.day)) : t("dDelete", esc(o.before?.name ?? S.house.name))];
  }
  return [];
}

function describe(p) {
  if (p.kind === "settings") return [...p.data.ops.flatMap(describeOp), ...(p.data.ops.some((o) => o.when !== "this" && ((o.op === "house" && o.total_rent != null && o.total_rent !== o.before?.total_rent) || (o.op === "space" && o.private_rent != null && o.private_rent !== o.before?.private_rent))) ? [t("dNext")] : []), ...(p.data.note ? [t("dNote", esc(p.data.note))] : [])];
  if (p.kind === "join") {
    const s = S.spaces.find((x) => x.space_id === p.data.space_id);
    const lines = [t("dJoin", esc(p.data.name), esc(s?.name ?? "?"), cash(s?.private_rent ?? 0), dayText(p.data.move_in)), ...(p.data.move_in < S.today ? [t("dJoinBack")] : [])];
    // 他住進來後，我的月初房租會怎麼變（公共租金多一個人分）
    const mine = canWrite() ? S.spaces.filter((x) => x.owner_id === me).reduce((a, x) => a + (x.private_rent ?? 0), 0) : null;
    if (mine != null && s && p.status === "open") {
      const n = active().length, before = mine + S.house.public_rent / n, after = mine + (S.house.public_rent + (s.outside ?? 0) - (s.private_rent ?? 0)) / (n + 1);
      lines.push(t("dJoinMine", money(before), money(after)));
    }
    return lines;
  }
  if (p.kind === "owner" && p.data.vote) return [t("dOwnerVote", esc(memberName(p.target_id)), p.status === "open")];
  if (p.kind === "owner") return [t("dOwner", esc(memberName(p.proposer_id)), esc(memberName(p.target_id)))];
  return [t("dReset", esc(memberName(p.target_id)))];
}
const kindLabel = (k) => ({ settings: t("kindSettings"), join: t("kindJoin"), owner: t("kindOwner"), reset_code: t("kindReset") }[k]);
const proposerName = (p) => (p.proposer_id ? memberName(p.proposer_id) : p.kind === "join" ? p.data.name : t("someoneLink"));
const names = (ids) => ids.map(memberName).map(esc).join(SEP);

/** 怎樣才會通過，照這件事的規則講一句 */
function ruleText(p) {
  const n = p.approved.filter((x) => p.need.includes(x)).length;
  if (p.status === "waiting") return p.rule === "identity" ? t("pWaitIdentity", esc(memberName(p.target_id)), at(p.apply_at)) : t("pWaitLater", dayText(p.apply_at));
  if (p.rule === "people" || p.rule === "all") return t(p.rule === "all" ? "pNeedAll" : "pNeedPeople", n, p.need.length);
  if (p.rule === "identity") return t(p.kind === "reset_code" ? "pNeedReset" : "pNeedLost", n, p.goal);
  if (p.rule === "majority") return t("pNeedMajority", n, p.goal);
  return p.deadline ? t("pNeedSilent", n, p.goal, at(p.deadline)) : t("pNeedMajority", n, p.goal);
}
function proposalCard(p) {
  const live = p.status === "open" || p.status === "waiting";
  const canVote = live && canWrite() && p.need.includes(me) && (p.status === "open" || p.rule === "identity");
  const mineToVote = canVote && p.waiting.includes(me), voted = canVote && !mineToVote ? p.approved.includes(me) : null;
  const aboutMe = live && p.rule === "identity" && p.target_id === me;
  const mineToWithdraw = live && p.proposer_id != null && p.proposer_id === me;
  const lines = describe(p);
  return `<div class="ask ${mineToVote || aboutMe ? "mine" : ""} ${p.status}" id="p-${p.proposal_id}">
    <div class="ask-head"><span class="chip ${live ? "pending" : p.status === "applied" ? "confirmed" : "rejected"}">${p.data.ops?.[0]?.op === "delete_house" ? t("kindEnd") : p.data.scope === "lost" ? t("kindLost") : p.data.scope === "swap" ? t("kindSwap") : kindLabel(p.kind)}</span>
      <span class="muted small">${t("proposedBy", esc(proposerName(p)), at(p.created_at))}</span>
      ${live ? "" : `<span class="muted small">${t("pStatus")[p.status]}</span>`}</div>
    <ul class="changes">${lines.map((l) => `<li>${l}</li>`).join("")}</ul>
    ${p.result ? `<div class="small bad-text">${p.result === "blocked" ? t("blockedBy") : esc(p.result)}</div>` : ""}
    ${live ? `<div class="muted small">${ruleText(p)}</div>` : ""}
    ${p.status === "open" && p.waiting.length ? `<div class="muted small">${t("waitingFor", names(p.waiting))}${canWrite() && p.waiting.some((x) => x !== me) ? ` <button class="link-btn" data-remind="prop:${p.proposal_id}:${p.waiting.filter((x) => x !== me).join(",")}">${t("remindBtn")}</button>` : ""}</div>` : ""}
    ${live && p.rejected.length ? `<div class="muted small">${t("pAgainst", names(p.rejected))}</div>` : ""}
    ${live && p.rule === "silent" && p.rejected.includes(me) ? `<div class="muted small">${t("guardP")}</div>` : ""}
    ${aboutMe ? `<div class="actions"><button class="danger" data-block="${p.proposal_id}">${t(p.kind === "reset_code" ? "blockReset" : "blockLost")}</button></div>` : ""}
    ${mineToVote ? `<div class="actions"><button class="ghost" data-vote="${p.proposal_id}" data-approve="0">${t("decline")}</button>
      <button class="teal" data-vote="${p.proposal_id}" data-approve="1">${t("approve")}</button></div>` : ""}
    ${voted != null || mineToWithdraw ? `<div class="actions">${voted != null && !(mineToWithdraw && voted) ? `<button class="ghost small-btn" data-vote="${p.proposal_id}" data-approve="${voted ? 0 : 1}">${t(voted ? "changeToNo" : "changeToYes")}</button>` : ""}
      ${mineToWithdraw ? `<button class="ghost small-btn" data-withdraw="${p.proposal_id}">${t("withdraw")}</button>` : ""}</div>` : ""}
  </div>`;
}

function demoBanner() {
  const ps = readJson(`demo:${TOKEN}`, []);
  return `<div class="notice demo-bar"><div>${t("demoOn", esc(me ? memberName(me) : "?"))}</div>
    ${ps.length ? `<div class="demo-roles"><span class="small">${t("demoAs")}</span>${ps.filter((p) => p.member_id !== me).map((p) => `<button class="ghost small-btn" data-demo-as="${p.member_id}">${esc(p.name)}</button>`).join("")}</div>` : ""}
    <div class="small">${t("demoIdeas")}</div>
    <div class="small">${t("demoUntil", dayText(S.demo.until))} <a href="/">${t("demoMake")}</a></div></div>`;
}
const lineNotice = () => `<div class="notice">${t("inLine")}<div class="actions" style="justify-content:flex-start">
    <a class="primary btn" href="${location.pathname}?openExternalBrowser=1${guestKey ? `#key=${guestKey}` : ""}">${t("openBrowser")}</a></div></div>`;
/** 我的代碼在新裝置用過：本人要馬上看到；按「是我」就不再顯示 */
const newDevices = () => { const ok = readJson(K.noticed, []); return (S.notices || []).filter((n) => n.kind === "device" && n.mine && !ok.includes(n.notice_id)); };
/** 有人說我失聯，我打開網頁所以自動取消了：要讓我知道發生過 */
const lostStopped = () => { const ok = readJson(K.noticed, []); return S.proposals.filter((p) => p.data.scope === "lost" && p.target_id === me && p.result === "blocked" && !ok.includes(-p.proposal_id)); };
/** 有人請我們讓他看規則 */
const viewAsks = () => (canWrite() ? (S.views || []).filter((v) => v.by_id == null) : []);
function dissolveBanner() {
  const B = S.books, day = B?.dissolve_on;
  if (!day) return "";
  if (S.today < day) return `<div class="notice warn">${t(B.dissolve_auto ? "endAuto" : "endSoon", dayText(day))}</div>`;
  return `<div class="notice warn"><b>${t("endNow")}</b><p class="small">${t("endNowP")}</p>
    ${canWrite() ? `<div class="actions" style="justify-content:flex-start"><button class="danger" data-finish>${t("endFinish")}</button></div>` : ""}</div>`;
}
function renderBanner() {
  if (S.view !== "member") return;   // 「可以加到主畫面」的事件隨時會來，還沒加入的人沒有下面這些資料
  const out = [];
  if (S.demo) out.push(demoBanner());
  out.push(dissolveBanner());
  for (const n of newDevices()) out.push(`<div class="notice warn"><b>${t("deviceH")}</b><p class="small">${t("deviceP", deviceText(n.data), at(n.at))}</p>
    <div class="actions" style="justify-content:flex-start"><button class="ghost small-btn" data-device-ok="${n.notice_id}">${t("deviceOk")}</button></div></div>`);
  for (const p of lostStopped()) out.push(`<div class="notice warn"><b>${t("lostStopH", esc(proposerName(p)))}</b><p class="small">${t("lostStopP")}</p>
    <div class="actions" style="justify-content:flex-start"><button class="ghost small-btn" data-device-ok="${-p.proposal_id}">${t("gotNotice")}</button></div></div>`);
  if (inLineApp) out.push(lineNotice());
  else if (me && !S.demo && isMobile && !standalone && !showWelcome && tab === "chores" && !localStorage.getItem("a2hs"))
    out.push(`<div class="notice compact"><b>${t("a2hsH")}</b>${a2hsBody()}
      <div class="actions" style="justify-content:flex-start"><button class="ghost small-btn" data-a2hs-later>${t("later")}</button></div></div>`);
  // 剛建好的家：「邀請室友」和「你的個人代碼」分成兩張，各自收起來（以前同一顆「存好了」會連邀請一起收掉）
  if (showWelcome && myCode) {
    out.push(`<h2>${t("newBannerH")}</h2>`);
    if (welcomeCode) out.push(`<div class="notice welcome">
      <h3>${t("welcomeCodeH")}</h3><p class="small">${t("newBanner2")}</p>${codeBox(myCode, true)}
      <div class="actions"><button class="ghost" data-who-open="save">${t("saveBtn")}</button><button class="primary" data-hide-welcome="code">${t("savedIt")}</button></div></div>`);
    if (welcomeInvite) out.push(`<div class="notice welcome">
      <h3>${t("welcomeInviteH")}</h3><p class="small">${t("newBanner1")}</p>
      <div class="actions"><button class="ghost small-btn" data-hide-welcome="invite">${t("invitedIt")}</button><button class="teal" data-invite>${t("inviteBtn")}</button></div></div>`);
  }
  for (const v of viewAsks()) out.push(`<div class="ask mine"><div>${t("viewAsk", esc(v.name))}</div><div class="muted small">${t("viewAskP")}</div>
    <div class="actions"><button class="ghost" data-view-no="${v.grant_id}">${t("viewNo")}</button><button class="teal" data-view-yes="${v.grant_id}">${t("viewYes")}</button></div></div>`);
  const mine = needsMe();
  if (mine.length && canWrite()) out.push(`<h2>${t("needYou")}</h2>${mine.map(proposalCard).join("")}`);
  if (canWrite() && payTodo().length && tab !== "settle") out.push(`<div class="ask mine"><div>${t("payTodoP", payTodo().length)}</div><div class="actions"><button class="teal" data-goto-settle>${t("payTodoGo")}</button></div></div>`);
  // 要我回應的（沒回應時間到就照對方說的算）：分頁上的小點不夠明顯
  const wait = withForMe().length + linesForMe().length + messesForMe().length;
  if (wait && tab !== "review") out.push(`<div class="ask mine"><div>${t("reviewTodoP", wait)}</div><div class="actions"><button class="teal" data-goto-review>${t("reviewTodoGo")}</button></div></div>`);
  $("#banner").innerHTML = out.join("");
}
const deviceText = (d) => [d.city, t("deviceName")[d.device] ?? d.device ?? ""].filter(Boolean).join(LANG === "zh" ? "的 " : ", ") || t("deviceUnknown");

function render() {
  document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
  document.querySelectorAll(".tab").forEach((s) => s.classList.toggle("on", s.id === "tab-" + tab));
  ({ chores: renderChores, presence: renderPresence, review: renderReview, settle: renderSettle, photos: renderPhotos,
     settings: renderSettings })[tab]();
  ctUpdate(null);
}

// ---------------------------------------------------------------- 家事

/** 這個月才記了幾天（從 1 號或建家那天起算，取比較晚的） */
function daysThisMonth() {
  const t0 = Math.max(Date.parse(ymd(S.month) + "T00:00:00"), Date.parse(String(S.house.created_at).replace(" ", "T")));
  return (Date.parse(String(S.now).replace(" ", "T")) - t0) / 86400e3;
}
/** 月初資料少時，金額照樣顯示，但先講清楚為什麼會這麼大
 *  「資料少」：這個月才記不到 7 天，或全家產出平均每人不到 1 分 */
function earlyWarn(h, n) {
  const days = daysThisMonth();
  if (days >= 7 && h.produced_points >= n) return "";
  return `<div class="notice warn">${t("earlyWarn", Math.max(1, Math.floor(days + 1)), pts(h.produced_points), ppt(h.price_per_point))}</div>`;
}
function inviteCard() {
  // 我同意過、還在等別人的入住申請：不寫出來會以為沒按成功
  const joins = openProposals().filter((p) => p.kind === "join" && !p.waiting.includes(me));
  const wait = joins.map((p) => `<div class="card small">${p.waiting.length ? t("joinStill", esc(p.data.name), names(p.waiting)) : t("joinSoon", esc(p.data.name))}</div>`).join("");
  return wait + emptyRoomCard(vacancies().length - joins.length);
}
function emptyRoomCard(vacant) {
  if (vacant <= 0 || !canWrite() || (showWelcome && welcomeInvite) || localStorage.getItem(K.inviteHide)) return "";
  return `<div class="card invite"><b>${t("vacantN", vacant)}</b><p class="muted small">${t("inviteShort")}</p>
    <div class="actions" style="justify-content:flex-start"><button class="teal" data-invite>${t("inviteBtn")}</button><button class="link-btn" data-invite-hide>${t("inviteHide")}</button></div></div>`;
}
async function renderChores() {
  const el = $("#tab-chores");
  if (S.books?.dissolve_on && S.today >= S.books.dissolve_on) { el.innerHTML = `<div class="card empty">${t("endNoChores")}</div>`; return; }
  // 週期型的：現在做拿得到最多錢的排最前面，早點有人去做；幫人做的事放後面
  const per = S.chores.filter((c) => c.kind === "periodic");
  const order = (c) => (c.kind === "periodic" ? c.accrued_money + c.accrued_points / 1e6 : -1);
  const cards = [...S.chores].sort((a, b) => order(b) - order(a) || a.chore_type_id - b.chore_type_id).map((c) => {
    const share = c.sharers.length ? `<div class="muted small">${t("sharedBy", esc(c.sharers.map(memberName).join(SEP)))}</div>` : "";
    if (c.kind === "per_use") return `<div class="card chore per-use">
      <div class="name">${esc(dn(c.name))}</div>
      <div class="muted small">${t("perUseJob")}</div>${share}
      <div class="pts num">${pts(c.defaults?.points ?? c.full_points)}<small>${t("perUsual")}</small></div>
      <div class="muted small">${c.last_done_at ? t("lastBy", esc(c.last_done_by_name || ""), ago(c.last_done_at)) : t("nobodyYet")}</div>
      <button class="primary" data-done="${c.chore_type_id}" ${canWrite() ? "" : "disabled"}>${t("iDidIt")}</button>
    </div>`;
    const ratio = c.accrued_points / c.full_points;
    const ms = messes().filter((m) => m.chore_type_id === c.chore_type_id && messOpen(m));
    const messTag = ms.length ? `<div class="mess-tag small">${t("messOnChore", ms.length, p2(ms.reduce((n, m) => n + (m.k_final ?? m.k) * m.unit, 0), 2))}</div>` : "";
    return `<div class="card chore ${ratio > 1 ? "overdue" : ""}">
      <div class="name">${esc(dn(c.name))}</div>
      <div class="muted small">${t("every", Number(c.interval_days), Number(c.full_points))}</div>${share}
      <div class="pts num">${c.accrued_money > 0 ? `<span class="muted small">${t("aboutPre")}</span>${money(c.accrued_money)}<small>${t("nowWorth", pts(c.accrued_points))}</small>` : `${pts(c.accrued_points)}<small>${t("accruing")}</small>`}</div>
      <div class="bar"><i style="width:${Math.min(ratio, 1) * 100}%"></i></div>${messTag}
      ${c.cut >= 0.05 ? `<div class="cut-note muted">${t("cutMine", pts(c.cut))}</div>` : ""}
      <div class="muted small">${c.last_done_at ? t("lastBy", esc(c.last_done_by_name || ""), ago(c.last_done_at)) + (ratio > 1 ? t("overdue") : "") : t("nobodyYetPeriodic")}</div>
      <button class="primary" data-done="${c.chore_type_id}" ${canWrite() ? "" : "disabled"}>${t("iDidIt")}</button>
    </div>`;
  }).join("");
  const bill = myBill(), left = bill && bill.rest > 0 && !claimsOf(me, bill.period_id).length ? bill.rest : 0;
  const due = left ? `<div class="note"><h3>${t("myBillH", md(S.books.period.start), md(addDay(S.books.period.end, -1)))}</h3>
        <div class="pay-line"><b class="num">${t("billPay", cash(left))}</b></div>
        <div class="muted small">${S.books.collector_id === me ? t("billSelf") : t("billTo", esc(memberName(S.books.collector_id)))}</div>
        <div class="actions" style="justify-content:flex-start"><button class="ghost" data-goto-settle>${t("tabs").settle}</button></div></div>` : "";
  const P = S.books?.period;
  const openM = messes().filter((m) => messOpen(m));
  el.innerHTML = `${inviteCard()}${due}${leavingCard()}
    ${P ? `<h2>${t("liveH", md(P.start), md(addDay(P.end, -1)))}</h2><div class="card" id="estimate">${liveCard()}</div>` : ""}
    <h2>${t("choresH")}</h2><div class="grid">${cards || `<div class="empty">${t("noChores")}</div>`}</div>
    ${per.length && per.length <= 2 ? `<div class="notice compact">${t("fewChores", per.length)}</div>` : ""}
    <p class="muted small">${t("choresP")}</p>
    <h2>${t("messH")}</h2>
    ${openM.length ? openM.map((m) => messCard(m)).join("") : `<div class="card empty">${t("noMess")}</div>`}
    ${messes().filter((m) => m.cleaned_at && !m.voided).slice(0, 3).map((m) => `<div class="muted small">${t(causersOf(m).join() === String(m.cleaner_id) ? "messSelfDone" : "messDoneBy", messWhere(m), names(causersOf(m)), esc(memberName(m.cleaner_id)), md(m.cleaned_at))}</div>`).join("")}
    <div class="actions" style="justify-content:flex-start"><button class="ghost" data-mess-new ${canWrite() ? "" : "disabled"}>${t("messNewBtn")}</button></div>
    <p class="muted small">${t("messP")}</p>
    <div class="note"><h3>${t("layer2H")}</h3><p class="small" style="margin:4px 0">${t("layer2P")}</p>
      ${P2().adapting ? `<p class="small" style="margin:4px 0">${t("adaptP")}</p>` : `<p class="small" style="margin:4px 0">${priceText()}</p>`}
      <div class="actions" style="justify-content:flex-start"><button class="ghost" data-job-new ${canWrite() ? "" : "disabled"}>${t("offListBtn")}</button></div></div>`;
}

/** 這一期到今天的估算：每個人做了幾分、該做幾分、下一期帳單會差多少（評分中的先當滿分） */
function liveCard() {
  const B = S.books, live = (B?.live || []).filter((l) => l.owe_points > 0 || l.done_points > 0 || l.mess);
  if (!live.some((l) => l.done_points > 0 || l.mess)) return `<div class="muted">${t("noLive")}</div>`;
  const days = Math.round((Date.parse(S.today) - Date.parse(B.period.start)) / 86400e3) + 1;
  return `${days < 7 ? `<div class="notice warn">${t("liveEarly", days)}</div>` : ""}<div class="estimate">${live.map((l) => {
    const share = l.owe_points > 0 ? l.done_points / l.owe_points : 0;
    return `<div>
      <div class="who">${esc(memberName(l.member_id))}</div>
      <div class="amount num ${l.adjust + (l.mess || 0) < 0 ? "delta-down" : l.adjust + (l.mess || 0) > 0 ? "delta-up" : ""}">${adj(l.adjust + (l.mess || 0))}</div>
      <div class="meter"><i style="width:${Math.min(share, 2) / 2 * 100}%"></i><b style="left:50%"></b></div>
      <div class="muted small">${t("liveSub", pts(l.done_points, 1), pts(l.owe_points, 1))}</div>
      ${l.mess ? `<div class="muted small">${t("liveMess", adj(l.mess))}</div>` : ""}
    </div>`;
  }).join("")}</div>
  <div class="muted small" style="margin-top:10px">${t("liveL2Note")}${myLayer2() != null ? " " + t("liveL2", adj(myLayer2())) : ""}</div>
  <div class="muted small" style="margin-top:4px">${t("liveFoot", B.price_today != null ? ppt(B.price_today) : "—", money(B.fund))}</div>`;
}

let doneChore = null;
function openDone(id) {
  doneChore = S.chores.find((c) => c.chore_type_id === id);
  $("#done-form").reset();
  const per = doneChore.kind === "per_use";
  $("#done-title").textContent = t("doneTitle", dn(doneChore.name), memberName(me));
  for (const i of [0, 1]) $(`#ph${i}-name`).textContent = t("noFile");
  $("#when-l").textContent = t("backLog"); $("#when-date").min = S.books?.period?.start ?? S.today; $("#when-date").max = S.today;
  $("#when-date").value = S.today; $("#when-time").value = hm(S.now); $("#when-wrap").open = false;
  $("#when-p").textContent = t("backLogP");
  $("#sl-wrap").hidden = !per;
  $("#sl-wrap").innerHTML = per ? sliderBlock(doneChore.defaults) : "";
  $("#for-wrap").hidden = !per;
  // 這件家事上還沒收的髒亂：做整件家事時順便收（拍的照片就是「後」）
  const cm = per ? [] : cleanable(doneChore.chore_type_id);
  $("#mess-wrap").hidden = !cm.length || $("#when-wrap").open;
  $("#mess-wrap").innerHTML = cm.length ? `<div class="small">${t("doneMessL")}</div><div class="check-list">${cm.map((m) =>
    `<label class="check"><input type="checkbox" name="mess" value="${m.mess_id}" checked> ${t("doneMessItem", names(causersOf(m)), kText(m, m.k_final ?? m.k))}</label>`).join("")}</div>` : "";
  // 誰跟你一起做（週期型）：他們確認後平分；幫人做的事各記各的
  const mates = per ? [] : active().filter((m) => m.member_id !== me);
  $("#with-wrap").hidden = !mates.length;
  $("#with-wrap").innerHTML = mates.length ? `<div class="small">${t("withL")}</div><div class="check-list">${mates.map((m) => {
    const away = awayToday(m.member_id);
    return `<label class="check"><input type="checkbox" name="with" value="${m.member_id}" ${away ? "disabled" : ""}> ${esc(m.name)}${away ? ` <span class="muted small">${t("awayTag")}</span>` : ""}</label>`;
  }).join("")}</div><div class="muted small" id="with-hint" hidden>${t("withP")}</div>` : "";
  // 為誰做：今天登記不在家的人不能勾
  $("#for-list").innerHTML = per ? active().map((m) => {
    const away = m.member_id !== me && awayToday(m.member_id);
    return `<label class="check"><input type="checkbox" name="for" value="${m.member_id}" ${away ? "disabled" : ""}
    ${!away && (!doneChore.sharers.length || doneChore.sharers.includes(m.member_id)) ? "checked" : ""}> ${esc(m.name)}${away ? ` <span class="muted small">${t("awayTag")}</span>` : ""}</label>`;
  }).join("") : "";
  updateDone();
  $("#done-dialog").showModal();
}
/** 拉桿拉動、勾選改變時：更新分數和每人大約付多少；不用照片的按次型家事分數比設定高 1.5 倍以上才出現照片欄 */
function updateDone() {
  const per = doneChore.kind === "per_use", rule = doneChore.photo_rule;
  let p = 0;
  if (per) {
    const n = $("#done-form").querySelectorAll("[name=for]:checked").length;
    const payers = [...$("#done-form").querySelectorAll("[name=for]:checked")].filter((x) => Number(x.value) !== me).length;
    p = updSliders($("#sl-wrap [data-sl]"), n ? 1 / n : 0, payers).points;
    const q = $("#sl-wrap [data-quote]");   // 只為自己做：沒有人要付錢，不用報價
    if (q) q.hidden = !payers;
  }
  $("#done-sub").textContent = per ? t("doneSubJob", doneChore.defaults?.from ? pts(doneChore.defaults.points) : null) : t("doneSub", pts(doneChore.accrued_points, 2));
  const big = per && p >= doneChore.full_points * 1.5;
  const D = doneChore.defaults;   // 超過平常 1.5 倍：沉默不算同意（跟伺服器 jobs.ts 同一條規則）
  if (per && p > +((D?.from ? D.points : doneChore.full_points) * 1.5).toFixed(2)) $("#done-sub").innerHTML += ` <b>${t("overAsk")}</b>`;
  const withMess = !!$("#done-form").querySelector("[name=mess]:checked");
  $("#photo-wrap").hidden = !S.photos_on || (rule === "none" && !big && !withMess);
  if ($("#with-hint")) $("#with-hint").hidden = !$("#done-form").querySelector("[name=with]:checked");
  $("#photo-label").textContent = rule === "required" || withMess ? t("photoReq") : t("photoOpt");
  $("#photo-hint").textContent = big ? t("bigQtyHint") : "";
}
$("#done-form").addEventListener("input", () => { if (doneChore) updateDone(); });
// 補登以前做的：不能順便收髒亂（照片拍不到當時的樣子）
$("#when-wrap").addEventListener("toggle", () => {
  const back = $("#when-wrap").open;
  $("#mess-wrap").hidden = back || !$("#mess-wrap").innerHTML;
  if (back) for (const x of $("#mess-wrap").querySelectorAll("input")) x.checked = false;
  if (doneChore) updateDone();
});
for (const i of [0, 1]) $(`#ph${i}`).addEventListener("change", (e) => { $(`#ph${i}-name`).textContent = e.target.files[0]?.name ?? t("noFile"); });
// 照片必填：在網頁裡提醒（瀏覽器內建的提示是英文、而且很小）
$("#done-ok").addEventListener("click", (e) => {
  if (S.photos_on && doneChore?.photo_rule === "required" && !$("#ph0").files[0] && !$("#ph1").files[0]) { e.preventDefault(); toast(t("photoNeeded"), true); }
  else if (S.photos_on && $("#done-form").querySelector("[name=mess]:checked") && !$("#ph0").files[0] && !$("#ph1").files[0]) { e.preventDefault(); toast(t("messAfterNeeded"), true); }
  else if (doneChore?.kind === "per_use" && !$("#done-form").querySelector("[name=for]:checked")) { e.preventDefault(); toast(t("forNeeded"), true); }
  else if (doneChore?.kind === "per_use" && quoteMissing($("#sl-wrap [data-sl]"))) { e.preventDefault(); toast(t("quoteNeeded"), true); }
});
$("#done-dialog").addEventListener("close", async () => {
  if ($("#done-dialog").returnValue !== "ok" || !doneChore) return;
  const f = $("#done-form"), c = doneChore, per = c.kind === "per_use";
  const url = `${BASE}/chores/${c.chore_type_id}/done`;
  const body = { is_outsourced: f.is_outsourced.checked, note: f.note.value.trim() || null };
  if (per) {
    Object.assign(body, readSliders($("#sl-wrap [data-sl]")));
    body.for = [...f.querySelectorAll("[name=for]:checked")].map((x) => Number(x.value));
  }
  if ($("#when-wrap").open && $("#when-date").value) body.done_at = `${$("#when-date").value} ${$("#when-time").value || "12:00"}`;
  const ms = [...f.querySelectorAll("[name=mess]:checked")].map((x) => Number(x.value));
  if (ms.length) body.messes = ms;
  const withs = [...f.querySelectorAll("[name=with]:checked")].map((x) => Number(x.value));
  if (withs.length) body.with = withs;
  const files = $("#photo-wrap").hidden ? [] : [$("#ph0").files[0], $("#ph1").files[0]].filter(Boolean);
  const accrued = c.accrued_points;   // 週期型拿到的分數以每天的帳為準（卡片上那個數字）
  const okMsg = (r) => (per ? (r.job_id ? t("loggedJob", pts(r.points)) : t("loggedSelf", pts(r.points))) : (body.done_at ? r.points : accrued) < 0.05 ? t("loggedZero") : t("logged", pts(body.done_at ? r.points : accrued)));
  if (!files.length) return act(() => post(url, body), okMsg);
  await act(async () => {
    toast(t("uploading", 1, files.length));
    const form = new FormData();
    for (const [i, file] of files.entries()) {
      form.append(`full${i}`, await shrink(file, 1280, 720, 0.82, 440_000), "p.jpg");
      form.append(`thumb${i}`, await shrink(file, 400, 400, 0.72, 58_000), "t.jpg");
    }
    if (per) {
      form.append("for", JSON.stringify(body.for));
      for (const k of ["minutes", "difficulty", "reluctance", "quote"]) if (body[k] != null) form.append(k, String(body[k]));
    }
    if (body.done_at) form.append("done_at", body.done_at);
    if (body.note) form.append("note", body.note);
    if (body.messes) form.append("messes", JSON.stringify(body.messes));
    if (body.with) form.append("with", JSON.stringify(body.with));
    if (body.is_outsourced) form.append("is_outsourced", "1");
    return api(url, { method: "POST", body: form });
  }, okMsg);
});

// ---------------------------------------------------------------- 第二層：幫人做的事（按次型家事、清單外的事）

const awayToday = (id) => (S.books?.absences || []).some((a) => a.member_id === id && a.day === S.today);
const P2 = () => S.books?.price || { adapting: true };
/** 估算用的私人每分價：定了用定的，建議價公布中用建議價，適應期沒有（不顯示金額） */
const estPrice = () => (P2().adapting ? null : P2().today ?? P2().suggested ?? null);
const lineMoney = (p, share, price = estPrice()) => (price == null ? null : Math.round(p * price * share));
let myQuotes = new Map(), myVotes = new Map();   // 只有本人看得到：自己的報價、自己投了哪邊

/** 三個拉桿＋分數；適應期再加報價欄（別人看不到） */
function sliderBlock(init = {}, quote = null, plain = false) {
  const at = (arr, v, d) => Math.max(0, arr.indexOf(v ?? d));
  return `<div class="slider3" data-sl>
    <div class="field-block slider"><label>${t("slMin")} <b data-out="m"></b></label>
      <input type="range" data-k="m" min="0" max="${T_MIN.length - 1}" step="1" value="${at(T_MIN, init.minutes, 10)}" aria-label="${t("slMin")}"></div>
    <div class="field-block slider"><label>${t("slDirty")} <b data-out="d"></b></label>
      <input type="range" data-k="d" min="0" max="2" step="1" value="${at(LV3, init.difficulty, 1)}" aria-label="${t("slDirty")}"></div>
    <div class="field-block slider"><label>${t("slEffort")} <b data-out="r"></b></label>
      <input type="range" data-k="r" min="0" max="2" step="1" value="${at(LV3, init.reluctance, 1)}" aria-label="${t("slEffort")}"></div>
    <div class="suggest-box"><span>${t("slPts")}</span> <b class="num" data-out="p"></b> <span class="muted small" data-out="money"></span></div>
    ${P2().adapting && !plain ? `<div data-quote><label class="field-block">${t("quoteL")}<input type="number" data-k="q" min="0" max="100000" step="1" inputmode="numeric" value="${quote ?? ""}"></label>
      <p class="muted small" style="margin-top:0">${t("quoteP")}</p></div>` : ""}
  </div>`;
}
function readSliders(root) {
  const v = (k) => Number(root.querySelector(`[data-k=${k}]`).value);
  const o = { minutes: T_MIN[v("m")], difficulty: LV3[v("d")], reluctance: LV3[v("r")] };
  const q = root.querySelector("[data-k=q]");
  if (q && q.value !== "") o.quote = Math.round(Number(q.value));
  return o;
}
const quoteMissing = (root) => !root?.querySelector("[data-quote]")?.hidden && !!root?.querySelector("[data-k=q]") && root.querySelector("[data-k=q]").value === "";
/** 更新拉桿旁的文字；share：每個付錢的人付整件事的幾分之幾，payers：幾個人付 */
function updSliders(root, share = 1, payers = 1) {
  if (!root) return { points: 0 };
  const o = readSliders(root), p = suggestPoints(o.minutes, o.difficulty, o.reluctance);
  root.querySelector("[data-out=m]").textContent = t("minText", o.minutes);
  root.querySelector("[data-out=d]").textContent = t("dirtyText")[LV3.indexOf(o.difficulty)];
  root.querySelector("[data-out=r]").textContent = t("effortText")[LV3.indexOf(o.reluctance)];
  root.querySelector("[data-out=p]").textContent = t("ptsN", p);
  const m = lineMoney(p, share);
  root.querySelector("[data-out=money]").textContent = !payers ? t("noPayer") : m == null ? t("noMoneyYet") : t("eachPays", money(m), payers);
  return { ...o, points: p };
}

const jobWhat = (j) => (j.title ? esc(j.title) : esc(dn(S.chores.find((c) => c.chore_type_id === j.chore_type_id)?.name ?? "")));
const lineOffers = (j, l) => j.offers.filter((o) => o.payer_id == null || o.payer_id === l.payer_id).sort((a, b) => (a.at < b.at ? -1 : 1));
/** 要我回應的：我是付錢的人而最新的是做的人喊的、我是做的人而最新的是付錢的人喊的、我是旁人而在投票中 */
function linesForMe() {
  if (!canWrite()) return [];
  const out = [];
  for (const j of S.books?.jobs || []) {
    if (j.withdrawn_at) continue;
    for (const l of j.lines) {
      if (l.state === "open" || l.state === "talk") {
        const last = lineOffers(j, l).at(-1);
        if ((me === l.payer_id && last?.side === "doer") || (me === j.doer_id && last?.side === "payer")) out.push([j, l]);
      } else if (l.state === "vote" && me !== l.payer_id && me !== j.doer_id && !myVotes.has(`${j.job_id}:${l.payer_id}`)) out.push([j, l]);
    }
  }
  return out;
}
function lineState(j, l) {
  const m = l.final_points != null ? lineMoney(l.final_points, l.share) : null;
  if (j.withdrawn_at || l.state === "withdrawn") return `<span class="chip rejected">${t("jobWithdrawn")}</span>`;
  const os = lineOffers(j, l), trail = os.length > 1 ? `<span class="muted">${os.map((o) => `${esc(memberName(o.by_id))} ${t("ptsN", o.points)}`).join(" → ")}</span> ` : "";   // 還過價：看得到誰喊了多少
  if (l.state === "done") return `<span class="chip confirmed">${t("jobHow")[l.how] ?? ""}</span> ${trail}<span class="num">${t("ptsN", l.final_points)}${l.money != null ? `${COMMA}${money(l.money)}` : m != null ? `${COMMA}≈${money(m)}` : ""}</span>`;
  if (l.state === "vote") return `<span class="chip pending">${t("jobVoting", l.votes)}</span>`;
  if (l.state === "talk") return `<span class="chip pending">${t("jobTalking")}</span> ${trail}`;
  return `<span class="chip pending">${l.deadline ? t("jobOpen") : t("jobNeedAgree")}</span>`;
}
/** 一條要我回應的交易 */
function jobCard(j, l) {
  const os = lineOffers(j, l), last = os.at(-1), w = canWrite() ? "" : "disabled";
  const doer = esc(memberName(j.doer_id)), payer = esc(memberName(l.payer_id));
  const trail = os.map((o) => `${esc(memberName(o.by_id))} ${t("ptsN", o.points)}`).join(" → ");
  const share = l.share < 0.999 ? t("shareOf", Math.round(1 / l.share)) : "";
  const high = j.usual_points != null && j.points > j.usual_points ? `<div class="notice warn small">${t("aboveUsual", pts(j.usual_points), pts(j.points))}</div>` : "";
  const head = `<div><b>${doer}</b> ${t("jobDid", jobWhat(j))}${j.chore_type_id ? "" : ` <span class="muted small">${t("offList")}</span>`}</div>
    <div class="muted small">${md(j.done_at)} ${hm(j.done_at)}${COMMA}${t("jobFor", payer)}${share}${j.note ? t("noteTag", esc(j.note)) : ""}</div>
    <div class="muted small">${t("sliderText", j.minutes, t("dirtyText")[LV3.indexOf(j.difficulty)], t("effortText")[LV3.indexOf(j.reluctance)])}</div>`;
  if (l.state === "vote") {
    const pick = myVotes.get(`${j.job_id}:${l.payer_id}`);
    return `<div class="card job-item">${head}
      <p>${t("voteAsk", doer, pts(l.doer_min), payer, pts(l.payer_max))}</p>
      ${j.usual_points != null ? `<p class="muted small">${t("usualIs", pts(j.usual_points))}</p>` : ""}
      <div class="rate-btns" role="group">
        <button class="ghost ${pick === "doer" ? "sel" : ""}" data-jvote="${j.job_id}:${l.payer_id}:doer" ${w}>${t("voteFor", doer, pts(l.doer_min))}</button>
        <button class="ghost ${pick === "payer" ? "sel" : ""}" data-jvote="${j.job_id}:${l.payer_id}:payer" ${w}>${t("voteFor", payer, pts(l.payer_max))}</button>
      </div>
      <div class="muted small">${t("voteUntil", `${md(l.deadline)} ${hm(l.deadline)}`, l.votes)}</div></div>`;
  }
  const m = lineMoney(last.points, l.share);
  return `<div class="card job-item">${head}${high}
    <div class="pay-line"><b class="num">${t("theyAsk", esc(memberName(last.by_id)), pts(last.points))}</b>${m != null ? ` <span class="muted">${t("thatIs", money(m))}</span>` : ""}</div>
    ${os.length > 1 ? `<div class="muted small">${t("trail")}${trail}</div>` : ""}
    <div class="actions">
      ${l.can_vote ? `<button class="ghost" data-jact="${j.job_id}:${l.payer_id}:to_vote" ${w}>${t("toVote")}</button>` : ""}
      <button class="ghost" data-jcounter="${j.job_id}:${l.payer_id}" ${w}>${t("counterBtn")}</button>
      <button class="primary" data-jact="${j.job_id}:${l.payer_id}:agree" ${w}>${t("agreeBtn")}</button></div>
    <div class="muted small">${l.deadline ? t("silentBy", `${md(l.deadline)} ${hm(l.deadline)}`, pts(last.points)) : j.chore_type_id ? t("overAsk") : t("needAgreeP")}</div>
  </div>`;
}
/** 等對方回應的那條：看到了沒、什麼時候成立；提醒他的按鈕（複製一段話，貼到 LINE） */
function waitText(j, l) {
  if (j.withdrawn_at || !["open", "talk"].includes(l.state) || l.wait_id == null) return "";
  const n = esc(memberName(l.wait_id));
  const s = !l.deadline ? t("waitAgree", n) : l.seen_at ? t("waitSeen", n, at(l.deadline)) : t("waitUnseen", n, md(l.deadline));
  const mine = canWrite() && l.wait_id !== me && (me === j.doer_id || me === l.payer_id);
  return `<div class="muted small">${s}${mine ? ` <button class="link-btn" data-remind="job:${j.job_id}:${l.wait_id}">${t("remindBtn")}</button>` : ""}</div>`;
}
/** 幫人做的事的紀錄（最近 7 天＋還沒結算的） */
function jobsList() {
  const js = S.books?.jobs || [];
  if (!js.length) return `<div class="card empty">${t("noJobs")}</div>`;
  return `<div class="card">${js.map((j) => {
    const mine = canWrite() && j.doer_id === me && !j.withdrawn_at && j.lines.every((l) => l.settled_in == null);
    return `<div class="record">
      <div class="record-main"><b>${jobWhat(j)}</b> <span class="muted small">${esc(memberName(j.doer_id))}${COMMA}${t("ptsN", j.points)}</span>
        <div class="muted small num">${md(j.done_at)} ${hm(j.done_at)}</div></div>
      <div class="record-side">${mine ? `<button class="link-btn" data-jwithdraw="${j.job_id}">${t("withdraw")}</button>` : ""}</div>
      <div class="record-notes">${j.lines.map((l) => `<div class="small">${esc(memberName(l.payer_id))}${COLON}${lineState(j, l)}${waitText(j, l)}</div>`).join("")}</div>
    </div>`;
  }).join("")}</div>`;
}
/** 我這期在第二層預計多付（正）或少付（負）多少：成立的照成立的分數，還在談的照最新喊的；適應期回 null */
function myLayer2() {
  if (estPrice() == null || !me) return null;
  let sum = 0, any = false;
  for (const j of S.books?.jobs || []) {
    if (j.withdrawn_at) continue;
    for (const l of j.lines) {
      if (l.settled_in != null || l.state === "withdrawn" || (me !== l.payer_id && me !== j.doer_id)) continue;
      const p = l.final_points ?? lineOffers(j, l).at(-1)?.points ?? j.points;
      const m = lineMoney(p, l.share);
      sum += me === l.payer_id ? m : -m; any = true;
    }
  }
  return any ? sum : null;
}
function priceText() {
  const p = P2();
  if (p.adapting) return t("priceAdapting");
  if (p.today != null) return t("priceIs", ppt(p.today));
  return t("priceSuggested", ppt(p.suggested), p.fix_at ? `${md(p.fix_at)}` : "", isOwner());
}

/** 清單外的事、還價：同一個對話框 */
let jobMode = null;
function openJob(mode, j = null, l = null) {
  jobMode = { mode, j, l };
  const f = $("#job-form");
  if (mode === "new") {
    f.innerHTML = `<h3>${t("offListH")}</h3><p class="muted small">${t("offListP")}</p>
      <label class="field-block">${t("offListWhat")}<input type="text" id="job-title" maxlength="60" placeholder="${t("offListPh")}"></label>
      ${sliderBlock()}
      <div class="field-block"><div class="small">${t("offListFor")}</div><div class="check-list">${active().filter((m) => m.member_id !== me).map((m) => {
        const away = awayToday(m.member_id);
        return `<label class="check"><input type="checkbox" name="jfor" value="${m.member_id}" ${away ? "disabled" : ""}> ${esc(m.name)}${away ? ` <span class="muted small">${t("awayTag")}</span>` : ""}</label>`;
      }).join("")}</div></div>
      <details class="more" id="job-when"><summary>${t("backLog")}</summary><div class="form-row"><input type="date" id="job-date" class="grow" value="${S.today}" min="${S.books?.period?.start ?? S.today}" max="${S.today}"><input type="time" id="job-time" value="${hm(S.now)}"></div></details>
      <input type="text" id="job-note" maxlength="200" placeholder="${t("notePh")}">
      <div class="actions"><button value="cancel" class="ghost">${t("cancel")}</button><button value="ok" class="primary" id="job-ok">${t("offListSend")}</button></div>`;
  } else {
    const os = lineOffers(j, l), mineSide = me === l.payer_id ? "payer" : "doer";
    const start = [...os].reverse().find((o) => o.side !== mineSide) ?? os.at(-1);
    f.innerHTML = `<h3>${t("counterH", jobWhat(j))}</h3><p class="muted small">${t("counterP", esc(memberName(start.by_id)), pts(start.points))}</p>
      ${sliderBlock(start)}
      <div class="actions"><button value="cancel" class="ghost">${t("cancel")}</button><button value="ok" class="primary" id="job-ok">${t("counterSend")}</button></div>`;
  }
  updJob();
  $("#job-dialog").showModal();
}
function updJob() {
  const { mode, l } = jobMode, f = $("#job-form");
  if (mode === "new") {
    const n = f.querySelectorAll("[name=jfor]:checked").length;
    updSliders(f.querySelector("[data-sl]"), n ? 1 / n : 0, n);
  } else updSliders(f.querySelector("[data-sl]"), l.share, 1);
}
$("#job-form").addEventListener("input", () => { if (jobMode) updJob(); });
$("#job-form").addEventListener("click", (e) => {
  if (!e.target.closest("#job-ok")) return;
  const f = $("#job-form");
  if (jobMode.mode === "new" && !$("#job-title").value.trim()) { e.preventDefault(); toast(t("offListWhatNeeded"), true); }
  else if (jobMode.mode === "new" && !f.querySelector("[name=jfor]:checked")) { e.preventDefault(); toast(t("forNeeded"), true); }
  else if (quoteMissing(f.querySelector("[data-sl]"))) { e.preventDefault(); toast(t("quoteNeeded"), true); }
});
$("#job-dialog").addEventListener("close", () => {
  if ($("#job-dialog").returnValue !== "ok" || !jobMode) return;
  const f = $("#job-form"), sl = readSliders(f.querySelector("[data-sl]")), { mode, j, l } = jobMode;
  jobMode = null;
  if (mode === "new") {
    const body = { ...sl, title: $("#job-title").value.trim(), note: $("#job-note").value.trim() || null,
      for: [...f.querySelectorAll("[name=jfor]:checked")].map((x) => Number(x.value)),
      ...($("#job-when").open && $("#job-date").value ? { done_at: `${$("#job-date").value} ${$("#job-time").value || "12:00"}` } : {}) };
    return act(() => post(`${BASE}/jobs`, body), t("offListSent"));
  }
  act(() => post(`${BASE}/jobs/${j.job_id}/lines/${l.payer_id}/respond`, { action: "counter", ...sl }),
    (r) => (r.state === "done" ? t("metDone", pts(r.final_points)) : t("counterSent")));
});

// ---------------------------------------------------------------- 髒亂回報

let lastAway = null, nextGuestDay = null;   // 在家分頁：剛登記的日期（重畫時留著）
let myMessVotes = new Map(), myMessClears = new Map();   // 只有本人看得到：自己填的量、對「不是我」的意見
const messes = () => S.books?.messes || [];
const messOpen = (m) => !m.voided && !m.cleaned_at && m.k_final !== 0;
const causersOf = (m) => m.causers.filter((c) => !c.removed).map((c) => c.id);
const messVoting = (m) => m.vote_deadline != null && S.now < m.vote_deadline;
/** 被勾到、還沒打開看過的人：都看到了才開始算 48 小時 */
const messUnseen = (m) => m.causers.filter((c) => !c.removed && !c.seen).map((c) => c.id);
const canClean = (m) => canWrite() && messOpen(m) && (S.now >= m.reserve_until || causersOf(m).includes(me));
const messWhere = (m) => (m.chore_type_id != null ? esc(dn(S.chores.find((c) => c.chore_type_id === m.chore_type_id)?.name ?? "")) : esc(m.place));
const at = (s) => `${md(s)} ${hm(s)}`;
/** 量：有家事涵蓋的是「幾天的量（幾分）」，沒有的就是分數 */
const p2 = (n) => String(Math.round(n * 100) / 100);   // 最多兩位小數、不補 0
const kText = (m, k) => (m.chore_type_id != null ? t("messDays", Number(k), p2(k * m.unit)) : t("ptsN", Number(k)));
const messMoney = (pt) => (S.books?.price_today != null ? Math.round(pt * S.books.price_today) : null);
/** 要我填的：投票中、我回報那天住這裡，還沒填，或有人說「不是我」而我還沒表示意見 */
const messesForMe = () => (canWrite() ? messes().filter((m) => messVoting(m) && m.eligible.includes(me)
  && (!myMessVotes.has(m.mess_id) || m.causers.some((c) => c.disputed && !c.removed && c.id !== me && !myMessClears.has(`${m.mess_id}:${c.id}`)))) : []);
const messPhotos = (m, kind) => m.photos.filter((p) => p.kind === kind).map((p) =>
  `<a href="${BASE}/messes/${m.mess_id}/photos/${p.id}?v=${stampOf(m.reported_at)}" data-view-photo><img src="${BASE}/messes/${m.mess_id}/photos/${p.id}/thumb?v=${stampOf(m.reported_at)}" alt="${t(kind === "before" ? "messBefore" : "messAfter")}" loading="lazy"></a>`).join("");

function messStatus(m) {
  const mine = causersOf(m).includes(me) && causersOf(m).length === 1, who = mine ? t("you") : names(causersOf(m));
  if (m.voided) return `<span class="chip rejected">${t("messVoided")}</span>`;
  if (m.k_final === 0) return `<span class="chip">${t("messNone")}</span>`;
  if (m.cleaned_at) return `<span class="chip confirmed">${t("messCleaned", esc(memberName(m.cleaner_id)), at(m.cleaned_at))}</span>`;
  if (S.now < m.reserve_until) return `<span class="chip pending">${m.reserved ? t("messReserved", who, at(m.reserve_until)) : t("messOwnFirst", who, hm(m.reserve_until))}${causersOf(m).includes(me) ? t("messOwnFree") : ""}</span>`;
  return `<span class="chip">${t("messAnyone")}</span>`;
}

/** 一筆髒亂：誰回報、誰造成、在哪、多少；底下是能做的事 */
function messCard(m, voteForm = false) {
  const w = canWrite() ? "" : "disabled", mine = causersOf(m).includes(me);
  const pt = (m.k_final ?? m.k) * m.unit, cost = m.money ?? messMoney(pt);
  const disputes = m.causers.filter((c) => c.disputed || c.removed).map((c) =>
    `<div class="muted small">${c.removed ? t("messRemoved", esc(memberName(c.id))) : t("messDisputed", esc(memberName(c.id)))}</div>`).join("");
  const unseen = messVoting(m) ? messUnseen(m) : [], nag = unseen.filter((id) => id !== me);
  const vote = messVoting(m) ? (unseen.length ? t("messVotingUnseen", m.voted, m.eligible.length, names(unseen), md(m.vote_deadline)) : t("messVoting", m.voted, m.eligible.length, at(m.vote_deadline)))
      + (nag.length && canWrite() ? ` <button class="link-btn" data-remind="mess:${m.mess_id}:${nag.join(",")}">${t("remindBtn")}</button>` : "")
    : m.k_final != null ? t("messKFinal", kText(m, m.k_final)) : "";
  const acts = [
    mine && messOpen(m) && !m.reserved && S.now < m.open_until ? `<button class="primary small-btn" data-mreserve="${m.mess_id}" ${w}>${t("messReserveBtn")}</button>` : "",
    canClean(m) ? `<button class="${mine ? "ghost" : "primary"} small-btn" data-mclean="${m.mess_id}" ${w}>${t("messCleanBtn")}</button>` : "",
    messOpen(m) && !m.owe_settled && canWrite() ? `<button class="link-btn" data-mraise="${m.mess_id}">${t("messRaiseBtn")}</button>` : "",
    mine && messVoting(m) && !m.causers.find((c) => c.id === me)?.disputed ? `<button class="link-btn" data-mdispute="${m.mess_id}">${t("messNotMe")}</button>` : "",
  ].filter(Boolean).join(" ");
  return `<div class="card mess-item" id="mess-${m.mess_id}">
    <div>${t("messHead", esc(memberName(m.reporter_id)), names(m.causers.map((c) => c.id)), messWhere(m))}</div>
    <div class="muted small">${at(m.reported_at)}${COMMA}${kText(m, m.k_final ?? m.k)}${cost != null ? t("messAbout", money(cost)) : ""}${m.note ? t("noteTag", esc(m.note)) : ""}</div>
    ${m.photos.length ? `<div class="done-photos">${messPhotos(m, "before")}${messPhotos(m, "after")}</div>` : ""}
    <div style="margin:6px 0">${messStatus(m)}</div>
    ${vote ? `<div class="muted small">${vote}</div>` : ""}${disputes}
    ${voteForm ? messVoteForm(m) : ""}
    ${acts ? `<div class="actions" style="justify-content:flex-start">${acts}</div>` : ""}
  </div>`;
}

/** 填 k：全家匿名、取中間值；有人說「不是我」的話一起表示意見 */
function messVoteForm(m) {
  const mine = myMessVotes.get(m.mess_id), max = m.chore_type_id != null ? 60 : 100;
  const ds = m.causers.filter((c) => c.disputed && !c.removed && c.id !== me);
  return `<div class="field-block vote-box">
    <label class="small">${m.chore_type_id != null ? t("messVoteQ", messWhere(m)) : t("messVoteQPts")}
      <input type="number" id="mv-k-${m.mess_id}" min="0" max="${max}" step="0.5" inputmode="decimal" value="${mine ?? m.k}"></label>
    <div class="muted small">${t("messVoteP", kText(m, m.k))}</div>
    ${ds.map((c) => { const v = myMessClears.get(`${m.mess_id}:${c.id}`); return `<div class="small" style="margin-top:8px">${t("messClearQ", esc(memberName(c.id)))}</div>
      <div class="check-list"><label class="check"><input type="radio" name="mv-c-${m.mess_id}-${c.id}" value="1" ${v === true ? "checked" : ""}> ${t("messClearYes")}</label>
      <label class="check"><input type="radio" name="mv-c-${m.mess_id}-${c.id}" value="0" ${v === false ? "checked" : ""}> ${t("messClearNo")}</label></div>`; }).join("")}
    <div class="actions" style="justify-content:flex-start"><button class="primary small-btn" data-mvote="${m.mess_id}">${mine != null ? t("messVoteUpdate") : t("messVoteSend")}</button></div>
  </div>`;
}

/** 回報、補拍、收好的對話框 */
let messMode = null;
const photoPickers = () => [0, 1].map((i) => `<label class="file-row"><span class="ghost btn pick">${t("pickPhoto")}</span>
  <span class="muted small pick-name" id="mph${i}-name">${t("noFile")}</span><input type="file" id="mph${i}" class="vh" accept="image/*"></label>`).join("");
const photoBlock = (label) => (S.photos_on ? `<div class="field-block"><div class="small">${t(label)}</div>${photoPickers()}</div>` : "");
const pickedPhotos = () => [$("#mph0")?.files[0], $("#mph1")?.files[0]].filter(Boolean);
function openMess(mode, m = null) {
  messMode = { mode, m };
  const f = $("#mess-form");
  const periodic = S.chores.filter((c) => c.kind === "periodic").sort((a, b) => a.chore_type_id - b.chore_type_id);
  const amountBlock = (isChore, cur) => isChore
    ? `<label class="field-block">${t("messKL")}<input type="number" id="mess-k" min="0.5" max="60" step="0.5" inputmode="decimal" value="${cur ?? 1}"></label>
       <div class="suggest-box"><b class="num" id="mess-k-out"></b> <span class="muted small" id="mess-k-money"></span></div>`
    : `<div id="mess-sl">${sliderBlock({}, null, true)}</div>`;
  if (mode === "new") {
    f.innerHTML = `<h3>${t("messNewH")}</h3><p class="muted small">${S.photos_on ? t("messNewP") : t("messNewPNoPhoto")}</p>
      <label class="field-block">${t("messWhereL")}<select id="mess-where">${periodic.map((c) => `<option value="${c.chore_type_id}">${esc(dn(c.name))}</option>`).join("")}
        <option value="">${t("messOtherPlace")}</option></select></label>
      <label class="field-block" id="mess-place-wrap" hidden>${t("messPlaceL")}<input type="text" id="mess-place" maxlength="60" placeholder="${t("messPlacePh")}"></label>
      <div id="mess-amount">${amountBlock(true)}</div>
      <div class="field-block"><div class="small">${t("messWhoL")}</div><div class="check-list">${active().map((x) =>
        `<label class="check"><input type="checkbox" name="mwho" value="${x.member_id}"> ${esc(x.name)}</label>`).join("")}</div>
        <div class="muted small">${t("messWhoP")}</div></div>
      ${photoBlock("messPhotoL")}
      <input type="text" id="mess-note" maxlength="200" placeholder="${t("notePh")}">
      <div class="actions"><button value="cancel" class="ghost">${t("cancel")}</button><button value="ok" class="primary" id="mess-ok">${t("messSend")}</button></div>`;
  } else if (mode === "raise") {
    f.innerHTML = `<h3>${t("messRaiseH", messWhere(m))}</h3><p class="muted small">${t("messRaiseP", kText(m, Math.max(m.k, m.k_final ?? 0)))}</p>
      <div id="mess-amount">${amountBlock(m.chore_type_id != null, Math.max(m.k, m.k_final ?? 0) + 0.5)}</div>
      ${photoBlock("messPhotoL")}
      <div class="actions"><button value="cancel" class="ghost">${t("cancel")}</button><button value="ok" class="primary" id="mess-ok">${t("messRaiseSend")}</button></div>`;
  } else {
    f.innerHTML = `<h3>${t("messCleanH", messWhere(m))}</h3><p class="muted small">${t(S.photos_on ? "messCleanP" : "messCleanPNoPhoto", kText(m, m.k_final ?? m.k))}</p>
      ${photoBlock("messAfterL")}
      <div class="actions"><button value="cancel" class="ghost">${t("cancel")}</button><button value="ok" class="primary" id="mess-ok">${t("messCleanSend")}</button></div>`;
  }
  updMess();
  $("#mess-dialog").showModal();
}
function messChore() {
  const { mode, m } = messMode;
  if (mode !== "new") return m.chore_type_id != null ? S.chores.find((c) => c.chore_type_id === m.chore_type_id) : null;
  const v = $("#mess-where")?.value;
  return v ? S.chores.find((c) => c.chore_type_id === Number(v)) : null;
}
function updMess() {
  if (!messMode || messMode.mode === "clean") return;
  const c = messChore(), out = $("#mess-k-out");
  if (out && c) {   // 換地點時 input 事件比 change 先到：選了「其他地方」但天數欄還沒換掉
    const k = Number($("#mess-k").value) || 0, unit = c.full_points / c.interval_days, mm = messMoney(k * unit);
    out.textContent = t("messDays", k, p2(k * unit));
    $("#mess-k-money").textContent = mm != null ? t("messAbout", money(mm)).replace(/^[，,]\s*/, "") : "";
  }
  const sl = $("#mess-sl [data-sl]");
  if (sl) { const p = updSliders(sl).points, mm = messMoney(p); sl.querySelector("[data-out=money]").textContent = mm != null ? t("messAbout", money(mm)).replace(/^[，,]\s*/, "") : ""; }
}
$("#mess-form").addEventListener("input", (e) => { if (messMode) updMess(); });
$("#mess-form").addEventListener("change", (e) => {
  const id = e.target.id;
  if (/^mph\d$/.test(id)) $(`#${id}-name`).textContent = e.target.files[0]?.name ?? t("noFile");
  if (id === "mess-where") {
    const isChore = !!e.target.value;
    $("#mess-place-wrap").hidden = isChore;
    $("#mess-amount").innerHTML = isChore
      ? `<label class="field-block">${t("messKL")}<input type="number" id="mess-k" min="0.5" max="60" step="0.5" inputmode="decimal" value="1"></label>
         <div class="suggest-box"><b class="num" id="mess-k-out"></b> <span class="muted small" id="mess-k-money"></span></div>`
      : `<div id="mess-sl">${sliderBlock({}, null, true)}</div>`;
    updMess();
  }
});
$("#mess-form").addEventListener("click", (e) => {
  if (!e.target.closest("#mess-ok")) return;
  const { mode } = messMode, f = $("#mess-form");
  const pics = pickedPhotos();
  const k = $("#mess-k") ? Number($("#mess-k").value) : null;
  if (mode === "new" && !$("#mess-where").value && !$("#mess-place").value.trim()) { e.preventDefault(); toast(t("messPlaceNeeded"), true); }
  else if (mode === "new" && !f.querySelector("[name=mwho]:checked")) { e.preventDefault(); toast(t("messWhoNeeded"), true); }
  else if (k != null && !(k >= 0.5 && k <= 60 && Math.abs(k * 2 - Math.round(k * 2)) < 1e-9)) { e.preventDefault(); toast(t("messKBad"), true); }
  else if (S.photos_on && !pics.length) { e.preventDefault(); toast(mode === "clean" ? t("messAfterNeeded") : t("messPhotoNeeded"), true); }
});
async function photoForm(files, fields) {
  const form = new FormData();
  for (const [i, file] of files.entries()) {
    form.append(`full${i}`, await shrink(file, 1280, 720, 0.82, 440_000), "p.jpg");
    form.append(`thumb${i}`, await shrink(file, 400, 400, 0.72, 58_000), "t.jpg");
  }
  for (const [k, v] of Object.entries(fields)) if (v != null) form.append(k, typeof v === "string" ? v : JSON.stringify(v));
  return form;
}
$("#mess-dialog").addEventListener("close", () => {
  if ($("#mess-dialog").returnValue !== "ok" || !messMode) return;
  const { mode, m } = messMode, f = $("#mess-form");
  messMode = null;
  const files = pickedPhotos();
  const amount = () => ($("#mess-k") ? { k: String(Number($("#mess-k").value)) }
    : Object.fromEntries(Object.entries(readSliders($("#mess-sl [data-sl]"))).map(([k, v]) => [k, String(v)])));
  if (mode === "new") {
    const where = $("#mess-where").value;
    const fields = { ...amount(), chore_type_id: where || null, place: where ? null : $("#mess-place").value.trim(),
      causers: [...f.querySelectorAll("[name=mwho]:checked")].map((x) => Number(x.value)), note: $("#mess-note").value.trim() || null };
    return act(async () => { if (files.length) toast(t("uploading", 1, files.length)); return api(`${BASE}/messes`, { method: "POST", body: await photoForm(files, fields) }); },
      (r) => t("messSent", p2(r.points)));
  }
  if (mode === "raise") return act(async () => api(`${BASE}/messes/${m.mess_id}/raise`, { method: "POST", body: await photoForm(files, amount()) }), t("messRaised"));
  act(async () => api(`${BASE}/messes/${m.mess_id}/clean`, { method: "POST", body: await photoForm(files, {}) }), (r) => t("messCleanedToast", p2(r.points)));
});

/** 做整件家事時順便收的髒亂（登記對話框裡勾） */
const cleanable = (choreId) => messes().filter((m) => m.chore_type_id === choreId && canClean(m));

/** 要搬走的室友和「有話要說」 */
function leavingCard() {
  // 告知要搬走、還沒走的人；走了以後 30 天內，有留言的還看得到（但不能再留）
  const notes = S.books?.leave_notes || [];
  const out = S.members.filter((m) => m.move_out && (m.move_out > S.today || notes.some((n) => n.member_id === m.member_id)));
  if (!out.length) return "";
  return out.map((m) => {
    const ns = notes.filter((n) => n.member_id === m.member_id), going = m.move_out > S.today;
    return `<div class="note"><div class="small">${going ? t("leavingLine", esc(m.name), dayText(addDay(m.move_out, -1))) : t("leftLine", esc(m.name), dayText(addDay(m.move_out, -1)))}</div>
      ${ns.map((n) => `<div class="muted small">${t("leaveNoteBy", esc(memberName(n.by_id)), esc(n.body))}</div>`).join("")}
      ${going && canWrite() && m.member_id !== me ? `<div class="actions" style="justify-content:flex-start"><button class="link-btn" data-leave-note="${m.member_id}">${t("leaveNoteBtn")}</button></div>` : ""}</div>`;
  }).join("");
}

// ---------------------------------------------------------------- 進出

function statusPills(m) {
  if (!m.at_home) return `<span class="pill away">${t("away")}</span>`;
  return `<span class="pill home">${t("atHome")}</span>` + (m.in_room ? `<span class="pill room">${t("inRoom")}</span>` : `<span class="pill common">${t("inCommon")}</span>`);
}
/** 在家：不在家的日子、客人過夜、固定來的客人；開了使用量計價才有進出按鈕 */
function renderPresence() {
  const B = S.books || {};
  const meM = canWrite() ? S.members.find((x) => x.member_id === me) : null;
  const myAway = (B.absences || []).filter((a) => a.member_id === me && a.day >= S.today);
  const guests = (B.guests || []).filter((g) => g.day >= S.today);
  const myRule = (B.guest_rules || []).filter((r) => r.host_id === me);
  const wd = t("weekdays");
  const from = S.today < (B.period?.start ?? S.today) ? B.period.start : S.today;
  const awF = lastAway?.[0] ?? from, awT = lastAway?.[1] ?? from;
  const home = `
    <h2>${t("homeAwayH")}</h2>
    <div class="card">
      ${meM ? `<div class="form-row">
        <label>${t("awayFrom")}<input type="date" id="aw-from" value="${awF}" min="${B.period?.start ?? S.today}"></label>
        <label>${t("awayTo")}<input type="date" id="aw-to" value="${awT}" min="${B.period?.start ?? S.today}"></label>
        <button class="primary" id="aw-go">${t("awayGo")}</button>
        <button class="ghost" id="aw-undo">${t("awayUndo")}</button>
      </div>` : ""}
      <h3>${t("awayList")}</h3>
      ${myAway.length ? `<div class="chips">${myAway.map((a) => `<button class="chip" data-unaway="${a.day}" aria-label="${t("remove")}">${md(a.day)} ✕</button>`).join(" ")}</div>` : `<p class="muted small">${t("awayNone")}</p>`}
      <p class="muted small">${t("awayP")}</p>
    </div>

    <h2>${t("guestH")}</h2>
    <div class="card">
      ${meM ? `<div class="form-row">
        <label>${t("guestHost")}<select id="gu-host">${active().map((m) => `<option value="${m.member_id}" ${m.member_id === me ? "selected" : ""}>${esc(m.name)}</option>`).join("")}</select></label>
        <label>${t("guestDay")}<input type="date" id="gu-day" value="${nextGuestDay ?? S.today}" min="${B.period?.start ?? S.today}"></label>
        <label>${t("guestCount")}<input type="number" id="gu-count" value="1" min="1" max="10" style="width:70px"></label>
        <button class="primary" id="gu-go">${t("guestGo")}</button>
      </div>` : ""}
      ${guests.length ? guests.map((g) => `<div class="review-item"><div><b>${md(g.day)}</b> ${esc(memberName(g.host_id))} × ${g.count}
          <div class="muted small">${t("guestBy", esc(memberName(g.registered_by)))}${g.denied ? ` · ${t("guestDenied")}` : ""}</div></div>
        <div>${canWrite() && !g.denied && (g.registered_by === me || g.host_id === me)
          ? `<button class="ghost small-btn" data-unguest="${g.guest_id}">${g.registered_by === me ? t("guestRm") : t("guestDeny")}</button>` : ""}</div></div>`).join("") : ""}
      <p class="muted small">${t("guestP")}</p>
      ${meM ? `<h3>${t("ruleH")}</h3>
      <p class="muted small">${myRule.length ? t("ruleNow", myRule.map((r) => wd[r.weekday]).join(SEP), myRule[0].count) : t("ruleNone")}</p>
      <div class="form-row">
        <div class="weekday-pick">${wd.map((d, i) => `<label class="check"><input type="checkbox" class="gr-day" value="${i}" ${myRule.some((r) => r.weekday === i) ? "checked" : ""}> ${d}</label>`).join("")}</div>
        <label>${t("guestCount")}<input type="number" id="gr-count" value="${myRule[0]?.count ?? 1}" min="1" max="10" style="width:70px"></label>
        <button class="ghost" id="gr-go">${t("ruleGo")}</button>
      </div>
      <p class="muted small">${t("ruleP")}</p>` : ""}
    </div>`;
  $("#tab-presence").innerHTML = home + (S.presence_on ? `<h2>${t("presenceUsageH")}</h2><div id="presence-usage"></div>` : "");
  if (S.presence_on) renderPresenceUsage();
}
function renderPresenceUsage() {
  const m = canWrite() ? S.members.find((x) => x.member_id === me) : null;
  const hours = (id) => S.month_common_hours.find((x) => x.member_id === id)?.common_hours ?? 0;
  const usage = S.current_setting.usage_enabled;
  $("#presence-usage").innerHTML = `
    ${m ? `<div class="presence-me">
      <div class="card">
        <h2 style="margin-top:0">${t("rightNow", esc(m.name))}</h2>
        <div class="status-big">${statusPills(m)}</div>
        <p class="muted small">${m.home_changed_at ? t("lastMove", m.at_home ? t("cameIn") : t("wentOut"), md(m.home_changed_at) + " " + hm(m.home_changed_at)) : t("noRecord")}</p>
      </div>
      <div class="big-buttons">
        <button class="teal"   data-pres="home,in"  ${m.at_home ? "disabled" : ""}>${t("btnHomeIn")}</button>
        <button class="ghost"  data-pres="home,out" ${!m.at_home ? "disabled" : ""}>${t("btnHomeOut")}</button>
        <button class="primary" data-pres="room,in" ${!m.at_home || m.in_room ? "disabled" : ""}>${t("btnRoomIn")}</button>
        <button class="ghost"  data-pres="room,out" ${!m.at_home || !m.in_room ? "disabled" : ""}>${t("btnRoomOut")}</button>
      </div>
    </div>` : ""}
    <h2>${t("everyone")}</h2>
    <div class="card"><table>
      <tr><th>${t("roommate")}</th><th>${t("now")}</th><th class="r">${t("commonThisMonth")}</th></tr>
      ${active().map((x) => `<tr><td>${esc(x.name)}</td><td>${statusPills(x)}</td><td class="r num">${t("hours", pts(hours(x.member_id)))}</td></tr>`).join("")}
    </table></div>
    <p class="muted small">${t("presenceP", usage, Math.round(S.current_setting.floor_ratio * 100), active().length)}</p>`;
}

// ---------------------------------------------------------------- 確認

function statusText(d) {
  const st = t("st");
  if (d.kind === "per_use" && d.factor === 1) return `<span class="chip">${t("perUseChip")}</span>`;   // 按次型不評分，錢在「幫人做的事」
  if (d.status === "pending") return `<span class="chip pending">${st.pending}</span>`;
  if (d.undone) return `<span class="chip rejected">${t("jobWithdrawn")}</span>`;
  if (d.status === "rejected") return `<span class="chip rejected">${st.zero}</span>`;
  const f = d.factor;
  return `<span class="chip confirmed">${f == null ? st.legacy : f >= 1 ? st.full : `${Math.round(f * 100)}%`}</span>`;
}
function doneMeta(d, until) {
  const extra = (d.qty != null && Number(d.qty) !== 1 ? t("qtyTag", Number(d.qty)) : "")
    + (d.for.length ? t("forTag", esc(d.for.map(memberName).join(SEP))) : "")
    + (d.is_outsourced ? t("hiredTag") : "")
    + (until && d.rate_until ? t("untilTag", `${md(d.rate_until)} ${hm(d.rate_until)}`) : "")
    + (d.note ? t("noteTag", esc(d.note)) : "");
  return t("rateMeta", `${md(d.done_at)} ${hm(d.done_at)}`, pts(d.raw_points, 2), extra);
}
const stampOf = (x) => String(x ?? "").replace(/\D/g, "");
const donePhotos = (d) => d.photos.length ? `<div class="done-photos">${d.photos.map((pid) =>
  `<a href="${BASE}/done/${d.done_id}/photos/${pid}?v=${stampOf(d.done_at)}" data-view-photo><img src="${BASE}/done/${d.done_id}/photos/${pid}/thumb?v=${stampOf(d.done_at)}" alt="${t("chorePhoto")}" loading="lazy"></a>`).join("")}</div>` : "";

const levelText = (l) => ({ 1: t("lvFull"), 0.7: t("lv7"), 0.3: t("lv3"), 0: t("lv0") }[l]);
/** 評分卡片：先選等級，卡片裡出現留言欄和「送出」（不用跳出框；選錯可以再選） */
function rateCard(d) {
  const w = canWrite() ? "" : "disabled", dr = rateDraft[d.done_id], editing = rateEdit.has(d.done_id);
  return `<div class="card rate-item" id="rate-${d.done_id}">
    <div>${t("didChore", esc(d.member), esc(dn(d.chore)))}</div>
    <div class="muted small">${doneMeta(d, true)}</div>
    ${d.held >= 0.05 ? `<div class="small">${t("cutHeld", esc(d.member), pts(d.held))}</div>` : d.raw_points < 0.01 ? `<div class="small">${t("cutNext")}</div>` : ""}
    ${donePhotos(d)}
    <div class="rate-btns" role="group" aria-label="${t("rateGroup")}">
      ${[1, 0.7, 0.3, 0].map((l) => `<button class="ghost ${dr?.level === l ? "sel" : ""}" aria-pressed="${dr?.level === l}"
        data-rate-pick="${d.done_id}" data-level="${l}" ${w}>${levelText(l)}</button>`).join("")}
    </div>
    ${dr ? `<label class="field-block small">${dr.level < 1 ? t("rateWhy") : t("rateWhyFull")}
        <textarea id="rate-c-${d.done_id}" maxlength="200" rows="2">${esc(dr.comment ?? "")}</textarea></label>
      <div class="actions"><span class="muted small">${t("rateNotSent")}</span>${editing ? `<button class="ghost" data-rate-cancel="${d.done_id}">${t("cancel")}</button>` : ""}
        <button class="primary" data-rate-send="${d.done_id}" ${w}>${editing ? t("rateUpdate") : t("rateSend")}</button></div>`
      : editing ? "" : `<div class="actions"><button class="link-btn" data-skip="${d.done_id}">${t("skip")}</button></div>`}
  </div>`;
}
function renderReview() {
  const pend = S.done.filter((d) => d.status === "pending");
  const list = [...toRate(), ...pend.filter((d) => rateEdit.has(d.done_id))];
  const ratedWait = pend.filter((d) => myRatings.has(d.done_id) && !rateEdit.has(d.done_id));
  const mineWait = pend.filter((d) => d.member_id === me);
  const n = active().length;
  const jl = linesForMe();
  const wf = withForMe();
  $("#tab-review").innerHTML = `
    ${wf.length ? `<h2>${t("withForMeH")}</h2><p class="muted small">${t("withAskP")}</p>${wf.map((d) => `<div class="card">
      <div>${t("withAsk", esc(d.member), esc(dn(d.chore)))}</div><div class="muted small">${doneMeta(d, false)}</div>${donePhotos(d)}
      <div class="actions"><button class="ghost" data-with="${d.done_id}:0">${t("withNo")}</button><button class="primary" data-with="${d.done_id}:1">${t("withYes")}</button></div></div>`).join("")}` : ""}
    ${jl.length ? `<h2>${t("jobsForMeH")}</h2>${jl.map(([j, l]) => jobCard(j, l)).join("")}` : ""}
    ${messesForMe().length ? `<h2>${t("messForMeH")}</h2><p class="muted small">${t("messVoteHowP")}</p>${messesForMe().map((m) => messCard(m, true)).join("")}` : ""}
    ${me ? `<h2>${t("toRateH")}</h2>
    <p class="muted small">${n < 2 ? "" : n === 2 ? t("anonTwo") : n <= 4 ? t("anonSmall") : t("anonMany")}${LANG === "zh" ? "" : " "}${t("medianP")}</p>
    ${list.length ? list.map(rateCard).join("") : `<div class="card empty">${t("nothingToRate")}</div>`}
    ${ratedWait.length ? `<h2>${t("ratedWaitH", ratedWait.length)}</h2><div class="card">${ratedWait.map((d) => {
      const r = myRatings.get(d.done_id);
      return `<div class="review-item"><div>${t("didChore", esc(d.member), esc(dn(d.chore)))}
        <div class="muted small">${t("youRated", levelText(r.level))}${r.comment ? t("quote", esc(r.comment)) : ""}</div>
        <div class="muted small">${t("untilTag", `${md(d.rate_until)} ${hm(d.rate_until)}`).replace(/^[，,]\s*/, "")}</div></div>
        <div class="item-actions"><button class="ghost small-btn" data-rate-edit="${d.done_id}">${t("editBtn")}</button>
          <button class="ghost small-btn" data-rate-withdraw="${d.done_id}">${t("withdraw")}</button></div></div>`;
    }).join("")}</div>` : ""}` : ""}
    ${mineWait.length ? `<h2>${t("mineRatingH")}</h2><div class="card">${mineWait.map((d) => `<div class="review-item"><div>${esc(dn(d.chore))}
      <div class="muted small">${doneMeta(d, true)}</div>${donePhotos(d)}</div><div class="num">${t("pts", pts(d.raw_points, 2))}</div></div>`).join("")}</div>` : ""}
    <h2>${t("recentH")}</h2>
    ${S.done.length ? `<div class="card">${S.done.map((d) => `<div class="record">
        <div class="record-main"><b>${esc(dn(d.chore))}</b>${d.qty != null && Number(d.qty) !== 1 ? ` <span class="muted small">×${Number(d.qty)}</span>` : ""}
          <span class="muted small">${esc(d.member)}${(d.withs || []).filter((w) => w.state !== "no").map((w) => t("withTag", esc(memberName(w.id)), w.state)).join("")}${d.is_outsourced ? `${COMMA}${t("hired")}` : ""}</span>
          <div class="muted small num">${md(d.done_at)} ${hm(d.done_at)}</div>
          ${canWrite() && !d.settled && ["yes", "no"].includes(withMe(d)?.state) ? `<button class="link-btn" data-with="${d.done_id}:${withMe(d).state === "yes" ? 0 : 1}">${t(withMe(d).state === "yes" ? "withUndo" : "withRedo")}</button>` : ""}
          ${canWrite() && d.member_id === me && !d.settled && d.status !== "rejected" && (d.kind === "periodic" || (d.for.length && d.for.every((x) => x === me))) ? `<button class="link-btn" data-done-undo="${d.done_id}">${t("undoDone")}</button>` : ""}</div>
        <div class="record-side"><b class="num">${t("pts", pts(d.points, 2))}</b>
          <div>${statusText(d)}${d.rating_count ? ` <span class="muted small">${t("nRated", d.rating_count)}</span>` : ""}</div></div>
        ${d.comments.length ? `<div class="record-notes">${d.comments.map((x) => `<div class="muted small">${t("quote", esc(x))}</div>`).join("")}</div>` : ""}
      </div>`).join("")}</div>` : `<div class="card empty">${t("noneLogged")}</div>`}
    <p class="muted small">${t("reviewP")}</p>
    <h2>${t("jobsH")}</h2>${jobsList()}
    <p class="muted small">${t("jobsP")}</p>
    ${(() => { const top = messesForMe(), rest = messes().filter((m) => !top.includes(m));   // 上面「要你填的」已經列過的不重複
      return rest.length ? `<h2>${t("messListH")}</h2>${rest.map((m) => messCard(m, canWrite() && messVoting(m) && m.eligible.includes(me))).join("")}` : ""; })()}`;
}
/** 留言打到一半重畫畫面時，先把打的字收起來 */
function keepRateText() {
  for (const id of Object.keys(rateDraft)) { const el = $(`#rate-c-${id}`); if (el) rateDraft[id].comment = el.value; }
}

// ---------------------------------------------------------------- 結算

// 點開的帳單、算式：每 30 秒重畫時留著（重畫不會把他正在看的收起來）
const opened = new Set();
const keepOpen = (k) => `data-k="${k}" ${opened.has(k) ? "open" : ""}`;
document.addEventListener("toggle", (e) => { const k = e.target.dataset?.k; if (k) opened[e.target.open ? "add" : "delete"](k); }, true);
const myFinal = () => (S.books?.finals || []).find((f) => f.member_id === me);

/** 帳單的每一列：點開看算式。數字都是結算當時存下來的，以後的改動不會影響 */
function billRows(b) {
  const D = b.detail || {}, m1 = (n) => money(n), line = (l, v, sub = "") => `<div class="why-line"><span>${l}${sub ? ` <span class="muted">${sub}</span>` : ""}</span><span class="num">${m1(v)}</span></div>`;
  const sep = COMMA, self = b.member_id === me;
  const parts = (p) => p ? line(t("fRoom"), p.room) + (p.shared ? line(t("fShared"), p.shared) : "") + (p.hold ? line(t("fHold", p.hold_days), p.hold) : "")
    + (p.days && p.days < p.of ? `<div class="muted">${t("fDays", p.days, p.of)}</div>` : "") : "";
  const chores = () => {
    if (!D.owe_by) return D.owe != null ? `<div>${t("billWhy", money(D.owe), money(D.done))}</div>` : "";
    return `${D.price != null && D.all_points ? `<p>${t("fPrice", money(D.public_rent), pts(D.all_points, 1), ppt(D.price))}</p>` : ""}
      <div class="why-h"><b>${t("fOwe")}</b><b class="num">${m1(D.owe)}</b></div>${D.owe_by.map((x) => line(esc(dn(x.what)), x.money, t("fPts", pts(x.pts)))).join("")}
      ${D.lived && D.all_points ? `<p class="muted">${t("fWhyShare", pts(D.all_points, 1), pts(D.owe_points, 1), D.lived)}</p>` : ""}
      <div class="why-h"><b>${t("fDid")}</b><b class="num">${m1(D.done)}</b></div>${D.did.length ? D.did.map((x) => line(`${md(x.day)} ${esc(dn(x.what))}`, x.money,
        [t("fPts", pts(x.pts)), x.n > 1 ? t("fShare", x.n) : "", x.f < 1 ? t("fRated", Math.round(x.f * 100)) : ""].filter(Boolean).join(sep))).join("") : `<div class="muted">${t("fDidNone")}</div>`}
      <p>${t("fNet", m1(D.owe), m1(D.done), m1(Math.round(D.owe) - Math.round(D.done)))}</p>`;
  };
  const rows = [
    ["base", t("billBase"), b.base, () => parts(D.base) && parts(D.base) + (self ? `<p class="muted">${t("billBaseWhy")}</p>` : "")],
    ["l1", t("billLayer1"), b.layer1, () => chores()],
    ["l2", t("billLayer2"), b.layer2, () => (D.layer2 || []).map((x) => line(esc(dn(x.what)), x.money, t(`${x.money > 0 ? "l2Paid" : "l2Got"}${self ? "" : "Other"}`, esc(memberName(x.with))))).join("")],
    ["mess", t("billMess"), b.mess, () => (D.mess || []).filter((x) => x.role !== "refund").map((x) => line(esc(dn(x.what)), x.money, t(self ? "messRole" : "messRoleOther")[x.role])).join("")],
    ["true", t("billTrueup"), b.trueup, () => (D.base_actual != null ? line(t("fActual"), D.base_actual) + parts(D.actual) + line(t("fBilled"), -D.base_billed) : "")],
    ["ref", t("billRefund"), -b.refund, () => (D.refund_by || []).map((x) => line(t("fRefund"), -x.money, esc(dn(x.what)))).join("") + (D.mess || []).filter((x) => x.role === "refund").map((x) => line(esc(dn(x.what)), x.money, t("messRole").refund)).join("")],
  ].filter(([, , v]) => v);
  if (!rows.length) return "";
  return `<div class="rows" style="margin-top:12px"><div class="muted small">${t("tapWhy")}</div>${rows.map(([k, label, v, why]) => {
    const w = why();
    return `<details class="bill-row" ${keepOpen(`${b.period_id}:${b.member_id}:${k}`)}><summary><span>${label}</span><b class="num">${money(v)}</b></summary>
      <div class="why small">${w || t("oldBillNoWhy")}${w && k !== "l2" && k !== "mess" ? `<p class="muted">${t("fRound")}</p>` : ""}</div></details>`;
  }).join("")}</div>`;
}
const big = (n, mine = true) => (n > 0 ? t("billPay", cash(n)) : n < 0 ? t(mine ? "billBack" : "billBackOther", cash(-n)) : t("billZero"));
const payRows = (f) => (S.books?.payments?.list || []).filter((p) => p.voided_at == null && f(p));
/** 結算單一次付好幾張帳單：伺服器每張記一筆，但錢只轉一次，畫面只顯示淨額那一筆 */
function oncePaid(list) {
  const m = new Map();
  for (const p of list) {
    const k = p.kind === "bill" ? `${p.member_id}|${p.created_at}|${p.claimed_by}` : `#${p.payment_id}`, x = m.get(k);
    if (x) x.amount += p.amount; else m.set(k, { ...p });
  }
  return [...m.values()];
}
/** 說付了、對方還沒按收到的；period 不給 = 他所有的 */
const claimsOf = (id, period) => payRows((p) => p.kind === "bill" && p.member_id === id && p.confirmed_at == null && (period === undefined || p.period_id === period));
const receiverOf = (p) => (p.amount > 0 ? S.books.collector_id : p.member_id);
/** 等我按「收到了」的 */
const payTodo = () => oncePaid(payRows((p) => p.confirmed_at == null)).filter((p) => receiverOf(p) === me);
const methodName = (m) => t("payMethod")[m] ?? "";
const howOf = (p) => (p.kind === "bill" ? "" : t(p.kind === "advance" ? "tagAdvance" : "tagBack")) + methodName(p.method);

/** 一筆付款：等誰按收到了；收的人看到兩顆按鈕 */
function claimLine(p) {
  const get = receiverOf(p), give = p.amount > 0 ? p.member_id : S.books.collector_id, x = cash(Math.abs(p.amount)), how = howOf(p);
  if (get === me) return `<div class="claim"><div>${t("claimIn", esc(memberName(give)), x, how)}</div>
    <div class="actions" style="justify-content:flex-start"><button class="primary small-btn" data-pay-ok="${p.payment_id}">${t("gotIt")}</button><button class="ghost small-btn" data-pay-undo="${p.payment_id}">${t("notYet")}</button></div></div>`;
  return `<div class="claim muted small">${give === me ? t("claimOut", x, how, esc(memberName(get))) : t("claimOther", esc(memberName(give)), x, esc(memberName(get)), how)}
    ${give === me ? ` <button class="link-btn" data-pay-undo="${p.payment_id}">${t("undoPay")}</button>` : ""}</div>`;
}
/** 一張帳單（或整張結算單）付了沒、現在可以按什麼。付的人按「我付了」，收的人按「收到了」才算完成 */
function payBlock(key, member, rest, claims, last) {
  const coll = S.books.collector_id, left = rest - claims.reduce((a, p) => a + p.amount, 0), get = rest > 0 ? coll : member, give = rest > 0 ? member : coll;
  if (me !== member && me !== coll) return "";
  const undo = last ? ` <button class="link-btn" data-pay-undo="${last.payment_id}">${t("undoPay")}</button>` : "";
  if (!rest && key.startsWith("final")) return `<div class="actions" style="justify-content:flex-start"><button class="primary" data-pay="${key}">${t("payEven")}</button></div>`;   // 正負剛好抵掉
  if (!rest) return `<div class="actions" style="justify-content:flex-start;align-items:center"><span class="chip confirmed">${t("paidAll")}${last ? t("paidHow", methodName(last.method)) : ""}</span>${undo}</div>`;
  const btn = !left ? "" : get === me && give === me ? `<button class="primary" data-pay="${key}">${t("paySelf")}</button>`
    : give === me ? `<button class="primary" data-pay="${key}">${t("iPaid")}</button>`
    : get === me && !claims.length ? `<button class="ghost" data-pay="${key}">${t("gotIt")}</button>` : "";
  return `${oncePaid(claims).map(claimLine).join("")}${btn ? `<div class="actions" style="justify-content:flex-start">${btn}</div>` : ""}`;
}
const billPay = (b) => payBlock(`bill:${b.period_id}:${b.member_id}`, b.member_id, b.rest, claimsOf(b.member_id, b.period_id),
  b.total ? payRows((p) => p.kind === "bill" && p.period_id === b.period_id && p.member_id === b.member_id && p.confirmed_at != null).at(-1) : null);
/** 繳了一部分的：還差多少 */
const partly = (b) => (b.rest && b.rest !== b.total ? `<div class="muted small">${t("partly", cash(Math.abs(b.total)), cash(Math.abs(b.total - b.rest)))}</div>` : "");
/** 名單裡的一張帳單：點開看算式 */
function billOne(b) {
  const old = b.period_id !== S.books.period?.period_id;
  return `<div class="bill-one"><details ${keepOpen(`one${b.period_id}:${b.member_id}`)}><summary><span><b>${esc(memberName(b.member_id))}</b>${old ? ` <span class="muted small">${b.end_day > "9000" ? t("finalAfter") : `${md(b.start_day)}${LANG === "zh" ? "～" : "–"}${md(addDay(b.end_day, -1))}`}</span>` : ""}</span>
    <b class="num">${big(b.rest || b.total, b.member_id === me)}</b></summary>${billRows(b)}</details>${partly(b)}${b.total ? billPay(b) : ""}</div>`;
}
function finalCard(f) {
  const claims = claimsOf(f.member_id);
  return `<h2>${f.member_id === me ? t("finalHMine") : t("finalH", esc(memberName(f.member_id)))}</h2><div class="card bill">
    ${f.status === "settled" ? `<div class="bill-total">${t("finalSettled")}</div>` : `
    ${f.status === "estimate" ? `<div class="final-about num">${f.total < 0 ? t(f.member_id === me ? "finalAboutBack" : "finalAboutOther", cash(-f.total)) : t("finalAbout", cash(f.total))}</div>` : `<div class="bill-total num">${big(f.total, f.member_id === me)}</div>`}
    <div class="muted small">${f.status === "estimate" ? `<span class="chip pending">${t("finalEst")}</span> ${t("finalReady", dayText(f.ready_on))}` : t("finalFinalP")}</div>
    <div class="rows" style="margin-top:12px">${[...f.bills.map((b) => [b.end > "9000" ? t("finalAfter") : t("finalBill", md(b.start), md(addDay(b.end, -1))), b.total]), [t("finalTrueup"), f.trueup], [t("finalLayer1", f.owe_points, f.done_points), f.layer1],
      [t("finalLayer2"), f.layer2], [t("finalMess"), f.mess], [t("finalNotice", f.notice_days, f.notice_end ? md(addDay(f.notice_end, -1)) : ""), f.notice]]
      .filter(([, v]) => v).map(([l, v]) => `<div class="row"><span>${l}</span><b class="num">${money(v)}</b></div>`).join("")}</div>
    ${f.layer2_unknown ? `<p class="muted small">${t("finalL2Unknown")}</p>` : ""}
    ${f.status === "final" ? payBlock(`final:${f.member_id}`, f.member_id, f.total, claims, null) : ""}`}</div>`;
}
/** 付房東的錢收齊了沒；還差的話誰都可以先墊，代收人之後收到錢先還墊的人 */
function rentCard(m) {
  const coll = S.books.collector_id, bills = [...S.books.bills, ...S.books.unpaid_bills].filter((b) => b.period_id === m.period_id);
  const wait = payRows((p) => p.period_id === m.period_id && p.kind !== "bill" && p.confirmed_at == null), late = bills.filter((b) => b.rest > 0 && !claimsOf(b.member_id, b.period_id).length);   // 說付了、等確認的列在下面
  const one = bills[0], old = one && m.period_id !== S.books.period?.period_id;
  // 期中改過房租或換過房間：已經繳過的人差額下一期才補，所以帳單加起來跟要付房東的不一樣
  const diff = old || !one || S.books.period_due == null ? 0 : S.books.period_due - bills.reduce((a, b) => a + b.base, 0);
  const room = Math.min(m.room, Math.max(0, m.gap + diff));   // 帳單會多收的時候，不用墊到帳單的缺口
  return `<div class="card">${old ? `<b>${md(one.start_day)}${LANG === "zh" ? "～" : "–"}${md(addDay(one.end_day, -1))}</b>` : ""}
    <div class="kv"><div><span>${t("rentNeed")}</span><b class="num">${cash(m.rent + diff)}</b></div><div><span>${t("rentGot")}</span><b class="num">${cash(m.received)}</b></div>
      ${m.lent ? `<div><span>${t("rentLent")}</span><b class="num">${cash(m.lent)}</b></div>` : ""}<div><span>${t("rentMissing")}</span><b class="num">${cash(Math.max(0, m.gap + diff))}</b></div></div>
    ${diff ? `<p class="muted small">${t(diff > 0 ? "rentLater" : "rentExtra", cash(Math.abs(diff)), !!S.books.dissolve_on)}</p>` : ""}
    ${me === coll && !old ? `<p class="muted small">${t(m.gap + diff > 0 ? "rentCollect" : "rentReady")}</p>` : ""}
    ${late.length ? `<p class="muted small">${t("rentLate", late.map((b) => `${esc(memberName(b.member_id))} ${money(b.rest)}`).join(SEP))}${canWrite() && late.some((b) => b.member_id !== me) ? ` <button class="link-btn" data-remind="bill:${m.period_id}:${late.filter((b) => b.member_id !== me).map((b) => b.member_id).join(",")}">${t("remindBtn")}</button>` : ""}</p>` : ""}
    ${m.out.map((x) => `<div class="muted small">${t("lentBy", esc(memberName(x.member_id)), cash(x.amount))}</div>`).join("")}
    ${wait.map(claimLine).join("")}
    ${me === coll ? m.back.map((x) => `<div class="claim"><div>${t("backDue", x.member_id === me ? t("you") : esc(memberName(x.member_id)), cash(x.amount))}</div><div class="actions" style="justify-content:flex-start"><button class="teal small-btn" data-pay-back="${m.period_id}:${x.member_id}:${x.amount}">${t("backGo")}</button></div></div>`).join("") : ""}
    ${room > 0 && canWrite() && (m.received > 0 || !one || addDay(one.start_day, 3) <= S.today) ? `<div class="actions" style="justify-content:flex-start"><button class="ghost small-btn" data-advance="${m.period_id}:${room}">${t("advanceBtn")}</button></div><p class="muted small">${t("advanceP")}</p>` : ""}</div>`;
}
/** 這期每一筆付款，包含改回來的：大家都看得到 */
function payLog() {
  const list = oncePaid(S.books.payments?.list || []).reverse();
  if (!list.length) return "";
  return `<details class="more" ${keepOpen("paylog")}><summary>${t("payLogH", list.length)}</summary><div class="card">${list.map((p) => {
    const give = p.amount > 0 ? p.member_id : S.books.collector_id, get = receiverOf(p), mine = canWrite() && (me === p.member_id || me === S.books.collector_id);
    return `<div class="review-item"><div class="small">${md(p.created_at)} ${give === get ? t("payLogOwn", esc(memberName(give)), cash(Math.abs(p.amount))) : t("payLogLine", esc(memberName(give)), esc(memberName(get)), cash(Math.abs(p.amount)), howOf(p))}
      <span class="chip ${p.voided_at ? "rejected" : p.confirmed_at ? "confirmed" : "pending"}">${t(p.voided_at ? "stVoid" : p.confirmed_at ? "stGot" : "stWait")}</span></div>
      ${mine && !p.voided_at ? `<button class="link-btn" data-pay-undo="${p.payment_id}">${t("undoPay")}</button>` : ""}</div>`;
  }).join("")}</div></details>`;
}
const methodPick = (list = ["transfer", "cash", "treat"]) => `<div class="check-list">${list.map((m, i) => `<label class="check"><input type="radio" name="method" value="${m}" ${i ? "" : "checked"}> ${methodName(m)}</label>`).join("")}</div>`;
const amountField = (max) => `<label class="field-block">${t("payAmount")}<input type="number" name="amount" min="1" max="${max}" step="1" inputmode="numeric" value="${max}" required></label>`;

function renderSettle() {
  const el = $("#tab-settle");
  const B = S.books;
  if (!B?.period) { el.innerHTML = `<div class="card muted">${t("noPeriod")}</div>`; return; }
  const P = B.period, last = addDay(P.end, -1);
  const coll = B.collector_id, collName = esc(memberName(coll));
  const iCollect = canWrite() && me === coll;
  const bill = myBill();
  // 最後結算單：已經是正式金額的，不再一張一張列他的帳單（只留一個數字、一次結清）
  const finals = (B.finals || []).filter((f) => f.member_id === me || iCollect), done = new Set(finals.filter((f) => f.status !== "estimate").map((f) => f.member_id));
  const empty = vacancies().length;
  const mine = bill && !done.has(me) ? `<div class="card bill">
      <div class="bill-total num">${bill.total && !bill.rest ? t("billDone") : bill.rest > 0 && claimsOf(me, bill.period_id).reduce((a, p) => a + p.amount, 0) >= bill.rest ? t("billClaimed", cash(bill.rest)) : big(bill.rest)}</div>
      <div class="muted small">${coll === me ? t(bill.total >= 0 ? "billSelf" : "billSelfBack") : bill.total >= 0 ? t("billTo", collName) : t("billFrom", collName)}${coll !== me && bill.rest && treatText(bill.rest) ? `${COMMA}${treatText(bill.rest)}` : ""}</div>
      ${partly(bill)}
      ${billRows(bill)}
      <p class="muted small">${t("noUtilities")}${empty && !B.history.length ? ` ${t("billVacant", empty)}` : ""}</p>
      ${bill.cash && coll !== me ? `<p class="muted small">${t("billCash")}</p>` : ""}
      ${bill.total ? billPay(bill) : ""}
      ${bill.rest ? `<p class="muted small">${t("payHow")}</p>` : ""}
    </div>` : myFinal() ? "" : `<div class="card muted">${P.period_id ? t("noBill") : t("firstBillTomorrow")}</div>`;
  const old = (B.unpaid_bills || []).filter((b) => (b.member_id === me || iCollect) && !done.has(b.member_id));
  const list = B.bills.filter((b) => !done.has(b.member_id) && b.member_id !== me);
  const others = active().filter((m) => m.member_id !== coll && !m.move_out);
  const over = !!B.dissolve_on && S.today >= B.dissolve_on;   // 解散了：沒有新的房租、家事和代收人，只剩結清
  const moneyRows = (B.payments?.money || []).filter((m) => m.period_id === P.period_id || m.missing || m.lent).filter((m) => !over || m.rent || m.lent);
  const holder = B.fund_with ?? coll;
  const moneyBack = payTodo().filter((p) => p.kind === "back" && !moneyRows.some((m) => m.period_id === p.period_id));   // 還我的墊款（那期的卡片已經不顯示了）
  // 換代收人時要一起交的：基金，和這期已經收到的房租、室友先墊的（還沒付給房東的話）
  const got = moneyRows.reduce((x, m) => x + m.received + m.lent, 0);
  const handOver = t("collectorFund", money(B.fund)) + (got > 0 ? t("collectorRent", cash(got)) : "");
  const collector = `<h2>${t("collectorH")}</h2><div class="card">
      <p style="margin-top:0">${t("collectorIs", collName)}</p>
      ${canWrite() && B.collector_next === me ? `<p>${t("collectorAccept", collName)} ${handOver}</p><div class="actions" style="justify-content:flex-start"><button class="primary" id="col-accept">${t("collectorAcceptBtn")}</button></div>` : ""}
      ${iCollect && B.collector_next ? `<p class="muted small">${t("collectorWait", esc(memberName(B.collector_next)))} ${handOver}</p><button class="ghost small-btn" id="col-cancel">${t("collectorCancel")}</button>` : ""}
      ${iCollect && !B.collector_next && others.length ? `<div class="form-row"><label>${t("collectorTo")}<select id="col-to">${others.map((m) => `<option value="${m.member_id}">${esc(m.name)}</option>`).join("")}</select></label>
        <button class="ghost" id="col-go">${t("collectorGo")}</button></div>` : ""}
      <p class="muted small">${t("collectorP")}</p></div>`;
  const kvT = t("todayKv");
  el.innerHTML = `
    ${moneyBack.length ? `<h2>${t("payTodoH")}</h2><div class="card">${moneyBack.map(claimLine).join("")}</div>` : ""}
    ${finals.filter((f) => f.member_id === me).map(finalCard).join("")}
    ${mine ? `<h2>${t("myBillH", md(P.start), md(last))}</h2>${mine}` : ""}
    ${old.length ? `<h2>${t("unpaidOldH")}</h2><div class="card">${old.map(billOne).join("")}</div>` : ""}
    ${iCollect && list.length ? `<h2>${t("allBillsH")}</h2><p class="muted small">${t("allBillsP")}</p><div class="card">${list.map(billOne).join("")}</div>` : ""}
    ${finals.filter((f) => f.member_id !== me).map(finalCard).join("")}
    ${moneyRows.length ? `<h2>${t("rentH2")}</h2>${moneyRows.map(rentCard).join("")}` : ""}
    ${payLog()}
    <h2>${t("fundH")}</h2><div class="card"><p style="margin-top:0">${t("fundP", money(B.fund))}</p>
      <p>${B.fund_with ? t("fundMove", esc(memberName(holder)), collName) : t("fundWith", collName)}</p>
      ${B.fund_with && iCollect ? `<div class="actions" style="justify-content:flex-start"><button class="primary" id="fund-got">${t("fundGot")}</button></div>` : ""}</div>
    ${over ? "" : `<h2>${t("liveH", md(P.start), md(last))}</h2><div class="card">${liveCard()}</div>
    <h2>${t("todayH")}</h2><div class="card"><div class="kv">
      <div><span>${kvT[0][0]}</span><b class="num">${B.price_today != null ? ppt(B.price_today) : "—"}${kvT[0][1] ? " " + kvT[0][1] : ""}</b></div>
      <div><span>${kvT[1][0]}</span><b class="num">${money(B.period_public_rent ?? 0)}${kvT[1][1] ? " " + kvT[1][1] : ""}</b></div>
      <div><span>${kvT[2][0]}</span><b class="num">${pts(B.period_points ?? 0, 1)}${kvT[2][1] ? " " + kvT[2][1] : ""}</b></div>
      <div><span>${kvT[3][0]}</span><b class="num">${Object.keys(B.head_today || {}).length}${kvT[3][1] ? " " + kvT[3][1] : ""}</b></div>
    </div><p class="muted small">${t("priceWhy")}</p><p class="muted small" style="margin-bottom:0">${t("privatePriceL")}${COLON}${priceText()}</p></div>
    ${collector}`}
    ${B.history.length ? `<h2>${t("periodHistH")}</h2><div class="card"><p class="muted small" style="margin-top:0">${t("periodHistP")}</p>${B.history.map((h) => `<div class="muted small">${t("periodHist", ymd(h.start_day), ymd(addDay(h.end_day, -1)), money(h.fund_after ?? 0))}</div>`).join("")}</div>` : ""}`;
}

// ---------------------------------------------------------------- 相簿

function renderPhotos() {
  const q = S.photo_quota;
  $("#tab-photos").innerHTML = `
    <h2>${t("photosH")}</h2>
    <div class="card album-head">
      <div><b class="num">${t("photosQuota", q.used, q.limit, q.per_person, q.people)}</b>
        <div class="muted small">${S.photos_on ? t("photosP") : t("photosOff")}</div></div>
      ${!S.photos_on ? "" : canWrite() ? `<label class="primary file-btn upload-btn">${t("upload")}<input type="file" id="photo-input" accept="image/*" multiple></label>`
        : `<button class="primary small-btn" data-login>${t("login")}</button>`}
    </div>
    ${S.photos.length ? `<div class="album">${S.photos.map((p) =>
      `<button class="thumb" data-photo="${p.photo_id}" aria-label="${esc(t("photoBy", memberName(p.member_id), md(p.created_at)))}">
        <img src="${BASE}/photos/${p.photo_id}/thumb?v=${stampOf(p.created_at)}" loading="lazy" alt="" width="${p.width}" height="${p.height}"></button>`).join("")}</div>`
      : `<div class="card empty">${t("noPhotos")}</div>`}`;
}

/** 在手機上縮小照片：長邊、短邊都不超過上限，轉成 JPEG */
async function shrink(file, maxLong, maxShort, quality, maxBytes) {
  let src;
  try { src = await createImageBitmap(file, { imageOrientation: "from-image" }); }
  catch {
    src = await new Promise((ok, bad) => { const i = new Image(); i.onload = () => ok(i); i.onerror = bad; i.src = URL.createObjectURL(file); });
  }
  const w0 = src.width, h0 = src.height;
  const s = Math.min(1, maxLong / Math.max(w0, h0), maxShort / Math.min(w0, h0));
  const w = Math.max(1, Math.round(w0 * s)), h = Math.max(1, Math.round(h0 * s));
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, w, h);   // 透明的 PNG 轉 JPEG 時背景用白色
  ctx.drawImage(src, 0, 0, w, h);
  for (let q = quality; ; q -= 0.12) {
    const blob = await new Promise((ok) => c.toBlob(ok, "image/jpeg", q));
    if (blob.size <= maxBytes || q < 0.35) return blob;
  }
}

async function uploadPhotos(files) {
  let ok = 0;
  const errs = [];
  for (const [i, f] of [...files].entries()) {
    toast(t("uploading", i + 1, files.length));
    try {
      const full = await shrink(f, 1280, 720, 0.82, 440_000);
      const thumb = await shrink(f, 400, 400, 0.72, 58_000);
      const form = new FormData();
      form.append("full", full, "photo.jpg");
      form.append("thumb", thumb, "thumb.jpg");
      const r = await fetch(`${BASE}/photos`, { method: "POST", body: form, headers: { "X-Lang": LANG, "X-Member-Code": myCode, "X-Device": DEVICE } });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { errs.push(t("photoFail", f.name, j.error || r.status)); if (j.code === 51106) break; } else ok++;
    } catch { errs.push(t("photoFail", f.name, t("notImage"))); }
  }
  await load();
  if (errs.length) toast(errs.join("\n"), true); else toast(t("uploaded", ok));
}

function openPhoto(id) {
  const p = S.photos.find((x) => x.photo_id === id);
  if (!p) return;
  const owner = S.members.find((m) => m.member_id === p.member_id);
  const canDel = canWrite() && (p.member_id === me || !owner?.active);
  $("#photo-body").innerHTML = `<img src="${BASE}/photos/${id}?v=${stampOf(p.created_at)}" alt="" width="${p.width}" height="${p.height}">
    <div class="photo-meta"><span class="muted small">${esc(t("photoBy", memberName(p.member_id), `${dayText(p.created_at)} ${hm(p.created_at)}`))}</span>
      ${p.caption ? `<div>${esc(p.caption)}</div>` : ""}
      <div class="actions">${canDel ? `<button class="danger small-btn" data-del-photo="${id}">${t("deletePhoto")}</button>` : ""}
        <button class="ghost" data-close-photo>${t("close")}</button></div></div>`;
  $("#photo-dialog").showModal();
}
/** 家事、髒亂的照片：在 App 裡放大看，有「關閉」（原本會整頁換成圖片、回不來） */
document.addEventListener("click", (e) => {
  const a = e.target.closest("a[data-view-photo]");
  if (!a) return;
  e.preventDefault();
  $("#photo-body").innerHTML = `<img src="${a.getAttribute("href")}" alt="">
    <div class="photo-meta"><div class="actions"><button class="ghost" data-close-photo>${t("close")}</button></div></div>`;
  $("#photo-dialog").showModal();
});
$("#photo-dialog").addEventListener("click", async (e) => {
  const d = $("#photo-dialog");
  if (e.target === d || e.target.closest("[data-close-photo]")) return d.close();
  const b = e.target.closest("[data-del-photo]");
  if (b && await ask(t("deletePhotoConfirm"), { danger: true, ok: t("deletePhoto") })) { d.close(); act(() => api(`${BASE}/photos/${b.dataset.delPhoto}`, { method: "DELETE" }), t("photoDeleted")); }
});

// ---------------------------------------------------------------- 設定：主人提出改動，其他人看

/** 空著或超出範圍的欄位：當場指出是哪一格，不加進草稿（不然空的租金會變成 0 元、空的名稱會擋住整批） */
const filled = (...xs) => xs.every((x) => { x.required = true; if (x.type === "text") x.value = x.value.trim(); return x.reportValidity(); });

/** 加進準備送出的改動；同一個東西改第二次就取代前一次 */
function addOp(op, quiet = false) {
  const key = (o) => [o.op, o.space_id, o.chore_type_id, o.treat_id, o.member_id, o.op === "space_add" || o.op === "chore_add" || o.op === "treat_add" ? o.name : ""].join("|");
  if (op.op === "house") {
    const prev = draft.find((o) => o.op === "house");
    if (prev) Object.assign(prev, op); else draft.push(op);
  } else {
    const i = draft.findIndex((o) => key(o) === key(op));
    if (i >= 0) draft[i] = op.op === "space" ? { ...draft[i], ...op } : op; else draft.push(op);
  }
  if (quiet) return;
  saveDraft(); toast(t("draftAdded")); render();
  $("#draft-box")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

/** 週期型家事做一次大約值多少錢：照這一期的每分價（會隨這期的家事變動） */
const choreWorth = (p) => (S.books?.price_today != null ? money(S.books.price_today * p) : null);
/** 家事種類：誰都可以提新增、修改、停用（每一項直接送出） */
function choreSection() {
  const cw = canWrite();
  const rules = t("photoRules");
  const c = ctEdit ? S.chores.find((x) => x.chore_type_id === ctEdit) : null;
  if (ctEdit && !c) ctEdit = null;
  const idx = (arr, v, d) => Math.max(0, arr.indexOf(v ?? d));
  const shareNames = (ids) => (ids.length ? esc(ids.map(memberName).join(SEP)) : t("everyone"));
  return `<div class="card">
    ${[...S.chores].sort((a, b) => a.chore_type_id - b.chore_type_id).map((x) => `<div class="record">
      <div class="record-main"><b>${esc(dn(x.name))}</b>
        <div class="muted small">${x.kind === "per_use" ? t("perUseShort") : t("everyDays", Number(x.interval_days))}${COMMA}${t("ptsN", Number(x.full_points))}${x.suggested != null && x.suggested !== x.full_points ? (LANG === "zh" ? `（${t("suggested", x.suggested)}）` : ` (${t("suggested", x.suggested)})`) : ""}${x.kind === "periodic" && choreWorth(x.full_points) ? t("worthShort", choreWorth(x.full_points)) : ""}</div>
        <div class="muted small">${t("photoRuleL")}${COLON}${rules[x.photo_rule]}${COMMA}${t("sharedByL")}${COLON}${shareNames(x.sharers)}</div></div>
      ${cw ? `<div class="item-actions"><button class="ghost small-btn" data-ct-edit="${x.chore_type_id}">${t("editBtn")}</button>
        <button class="ghost small-btn" data-retire="${x.chore_type_id}">${t("retire")}</button></div>` : ""}
    </div>`).join("")}
    ${cw ? `<div id="ct-form" class="ct-form">
      <h3>${c ? t("ctEditH", esc(dn(c.name))) : t("ctAddH")}</h3>
      <p class="muted small">${t("ctSendP")}</p>
      <div class="form-row"><label class="grow">${t("ctName")}<input type="text" id="ct-name" maxlength="30" placeholder="${t("ctNamePh")}" value="${esc(c?.name ?? "")}"></label></div>
      <div class="field-block"><div class="small">${t("kindL")}</div>
        <div class="seg">
          <label class="check"><input type="radio" name="ct-kind" value="periodic" ${(c?.kind ?? "periodic") === "periodic" ? "checked" : ""} ${c ? "disabled" : ""}> ${t("kindPeriodic")}</label>
          <label class="check"><input type="radio" name="ct-kind" value="per_use" ${c?.kind === "per_use" ? "checked" : ""} ${c ? "disabled" : ""}> ${t("kindPerUse")}</label>
        </div>
        <p class="muted small" style="margin:4px 0 0">${t("kindHint")}</p></div>
      <label id="ct-days-wrap" class="field-block">${t("ctDays")}<input type="number" id="ct-days" min="0.5" max="365" step="0.5" value="${c?.interval_days ?? 7}"></label>
      <div class="field-block slider"><label for="sl-min">${t("slMin")} <b id="sl-min-out"></b></label>
        <input type="range" id="sl-min" min="0" max="${MINUTES.length - 1}" step="1" value="${idx(MINUTES, c?.minutes, 10)}"></div>
      <div class="field-block slider"><label for="sl-dirty">${t("slDirty")} <b id="sl-dirty-out"></b></label>
        <input type="range" id="sl-dirty" min="0" max="${DIRTY.length - 1}" step="1" value="${idx(DIRTY, c?.dirty, 1)}"></div>
      <div class="field-block slider"><label for="sl-eff">${t("slEffort")} <b id="sl-eff-out"></b></label>
        <input type="range" id="sl-eff" min="0" max="${EFFORT.length - 1}" step="1" value="${idx(EFFORT, c?.effort, 1)}"></div>
      <div class="suggest-box"><span>${t("suggestIs")}</span> <b class="num" id="ct-suggest"></b>
        <div class="muted small" id="ct-formula"></div></div>
      <div class="form-row">
        <label>${t("ctPoints")}<input type="number" id="ct-points" min="0.5" max="1000" step="0.5" value="${c?.full_points ?? ""}"></label>
        <label ${S.photos_on ? "" : "hidden"}>${t("photoRuleL")}<select id="ct-photo">${["none", "optional", "required"].map((r) => `<option value="${r}" ${(c?.photo_rule ?? "none") === r ? "selected" : ""}>${rules[r]}</option>`).join("")}</select></label>
      </div>
      <div class="muted small" id="ct-diff"></div>
      <p class="hint" id="ct-worth"></p>
      <div class="field-block"><div class="small">${t("sharersL")}</div><div class="check-list">${active().map((m) =>
        `<label class="check"><input type="checkbox" name="ct-share" value="${m.member_id}" ${!c || !c.sharers.length || c.sharers.includes(m.member_id) ? "checked" : ""}> ${esc(m.name)}</label>`).join("")}</div></div>
      <div class="actions">${c ? `<button class="ghost" id="ct-cancel">${t("cancel")}</button>` : ""}<button class="primary" id="ct-send">${t("propose")}</button></div>
    </div>` : ""}
    <p class="muted small">${t("ctP")}</p>
  </div>`;
}
/** 拉桿動了：更新文字、建議分；分數沒手動改過就跟著建議分走 */
function ctUpdate(target) {
  if (!$("#ct-form")) return;
  const m = MINUTES[Number($("#sl-min").value)], d = DIRTY[Number($("#sl-dirty").value)], e = EFFORT[Number($("#sl-eff").value)];
  $("#sl-min-out").textContent = t("minText", m);
  $("#sl-dirty-out").textContent = t("dirtyText")[DIRTY.indexOf(d)];
  $("#sl-eff-out").textContent = t("effortText")[EFFORT.indexOf(e)];
  const sug = suggestPoints(m, d, e);
  $("#ct-suggest").textContent = sug;
  $("#ct-formula").textContent = t("sugFormula", m, d, e);
  // 分數跟著拉桿走，除非他自己改過分數；改家事時一開始顯示原本的分數
  if (target?.id === "ct-points") ctTouched = true;
  else if (target?.id?.startsWith("sl-") && !ctTouched) $("#ct-points").value = sug;
  if (!$("#ct-points").value) $("#ct-points").value = sug;
  const p = Number($("#ct-points").value);
  $("#ct-diff").textContent = p && p !== sug ? t("diffNote", sug, p) : "";
  const kind = document.querySelector("[name=ct-kind]:checked")?.value;
  $("#ct-days-wrap").hidden = kind === "per_use";
  $("#ct-worth").textContent = kind !== "per_use" && p && choreWorth(p) ? t("worthP", choreWorth(p)) : "";
}
document.addEventListener("input", (e) => { if (e.target.closest?.("#ct-form")) ctUpdate(e.target); });
document.addEventListener("change", (e) => { if (e.target.closest?.("#ct-form")) ctUpdate(e.target); });
function ctOp() {
  const kind = document.querySelector("[name=ct-kind]:checked")?.value ?? "periodic";
  const ticked = [...document.querySelectorAll("[name=ct-share]:checked")].map((x) => Number(x.value));
  const fields = {
    name: $("#ct-name").value.trim(), minutes: MINUTES[Number($("#sl-min").value)], dirty: DIRTY[Number($("#sl-dirty").value)],
    effort: EFFORT[Number($("#sl-eff").value)], full_points: Number($("#ct-points").value), photo_rule: $("#ct-photo").value,
    sharers: ticked.length === active().length ? [] : ticked,
    ...(kind === "periodic" ? { interval_days: Number($("#ct-days").value) } : {}),
  };
  return ctEdit ? { op: "chore_edit", chore_type_id: ctEdit, ...fields } : { op: "chore_add", kind, ...fields };
}

/** 設定的內容；主人看到的有「加入改動」，其他人看到的是同樣的表、沒有按鈕 */
function settingsBody(edit) {
  const cur = S.current_setting;
  const [trTh, spTh] = [t("trTh"), t("spTh")];
  const ro = edit ? "" : ` <span class="muted small">${t("readonly")}</span>`;
  const P = S.books?.period;
  return `
    <h2>${t("rentH")}${ro}</h2>
    <div class="card">
      ${edit ? `<div class="form-row">
        <label class="grow">${t("houseName")}<input type="text" id="hs-name" maxlength="50" value="${esc(S.house.name)}"></label>
        <label>${t("monthlyTotal")}<input type="number" id="hs-total" min="1" step="1" value="${S.house.total_rent}"></label>
      </div>
      <label class="check"><input type="checkbox" id="hs-scale" checked> ${t("scaleRooms")}</label>
      <div class="form-row">
        ${P ? `<label class="grow">${t("whenL")}<select id="hs-when"><option value="next">${t("whenNext", md(P.end))}</option><option value="this">${t("whenThis", md(P.start))}</option></select></label>` : ""}
        <button class="ghost" id="hs-add">${t("addToDraft")}</button>
      </div>` : `<div class="kv"><div><span>${t("houseName")}</span><b>${esc(S.house.name)}</b></div><div><span>${t("monthlyTotal")}</span><b class="num">${cash(S.house.total_rent)}</b></div></div>`}
      <div class="table-wrap" style="margin-top:12px"><table><tr><th>${spTh[0]}</th><th>${spTh[1]}</th><th class="r">${spTh[2]}</th></tr>
        ${S.spaces.filter((s) => s.kind === "private").map((s) => `<tr><td>${esc(s.name)}</td>
          <td>${s.owner_name ? esc(s.owner_name) : `${s.outside != null ? t("roomOutside", cash(s.outside)) : t("vacant")}${edit ? `<br><button class="link-btn" data-outside="${s.space_id}">${t(s.outside != null ? "outsideUndo" : "outsideBtn")}</button>` : ""}`}</td>
          <td class="r">${edit ? `<div class="rent-edit"><input type="number" class="rent-input" data-space="${s.space_id}" value="${s.private_rent}" min="0" step="1" aria-label="${t("roomRent")}">
            <button class="ghost small-btn" data-save-rent="${s.space_id}">${t("addToDraft")}</button></div>` : money(s.private_rent)}</td></tr>`).join("")}
        <tr><td colspan="2">${t("publicRow")}</td><td class="r"><b>${money(S.house.public_rent)}</b></td></tr>
      </table></div>
      ${edit ? `<h3>${t("roomsSpaceH")}</h3><div class="form-row">
        <label class="grow">${t("roomName")}<input type="text" id="sp-name" maxlength="30"></label>
        <label>${t("roomRent")}<input type="number" id="sp-rent" min="0" step="1" placeholder="${t("roomRentPh")}"></label>
        <button class="ghost" id="sp-add">${t("addSpaceBtn")}</button></div>` : ""}
      <p class="muted small">${t("commonRentP")} ${t("noUtilities")} ${t("rentP")}</p>
    </div>

    <h2>${t("usageH2")}${ro}</h2>
    <div class="card">
      ${edit ? `<label class="switch"><input type="checkbox" id="set-usage" ${cur.usage_enabled ? "checked" : ""}> <b>${t("usageSwitch")}</b></label>
      <div class="form-row" style="margin-top:10px">
        <label>${t("floor")}<input type="number" id="set-floor" min="0" max="100" step="1" value="${Math.round(cur.floor_ratio * 100)}"></label>
        <label>${t("setNotice")}<input type="number" id="set-notice" min="0" max="365" step="1" value="${cur.notice_days}"></label>
        <label>${t("setPeriodDay")}<input type="number" id="set-pd" min="1" max="28" step="1" value="${cur.period_day}"></label>
        ${P2().adapting ? "" : `<label>${t("setPrice")}<input type="number" id="set-price" min="1" max="10000" step="0.5" value="${P2().today ?? P2().suggested ?? ""}"></label>`}
        <button class="ghost" id="set-add">${t("addToDraft")}</button>
      </div>` : `<p style="margin-top:0"><b>${t("usageSwitch")}</b><br>${t("usageNow", cur.usage_enabled, Math.round(cur.floor_ratio * 100))}</p>
        <div class="kv"><div><span>${t("setNotice")}</span><b class="num">${cur.notice_days}</b></div><div><span>${t("setPeriodDay")}</span><b class="num">${cur.period_day}</b></div>
          <div><span>${t("setPrice")}</span><b>${priceText()}</b></div></div>`}
      <p class="muted small">${t("usageP")} ${t("weightP")} ${t("setNoticeP")} ${t("setPriceP")}</p>
      ${S.settings.length > 1 ? `<div class="table-wrap"><table><tr>${t("setTh2").map((h, i) => `<th${i > 1 ? ' class="r"' : ""}>${h}</th>`).join("")}</tr>
        ${S.settings.map((s) => `<tr><td class="num">${md(s.from_day)}</td><td>${s.usage_enabled ? t("on") : t("off")}</td><td class="r">${Math.round(s.floor_ratio * 100)}%</td><td class="r num">${s.notice_days}</td><td class="r num">${s.period_day}</td></tr>`).join("")}
      </table></div>` : ""}
    </div>

    <h2>${t("choreTypesH")}</h2>
    ${choreSection()}

    <h2>${t("treatsH")}${ro}</h2>
    <div class="card">
      ${S.treats.length ? `<div class="table-wrap"><table><tr><th>${trTh[0]}</th><th class="r">${trTh[1]}</th><th class="r">${trTh[2]}</th>${edit ? "<th></th>" : ""}</tr>
        ${S.treats.map((x) => `<tr><td>${esc(dn(x.name))}</td><td class="r">${esc(dn(x.unit))}</td><td class="r">${money(x.price)}</td>
          ${edit ? `<td class="r"><button class="ghost small-btn" data-untreat="${x.treat_id}">${t("del")}</button></td>` : ""}</tr>`).join("")}
      </table></div>` : ""}
      ${edit ? `<div class="form-row" style="margin-top:12px">
        <label class="grow">${t("trName")}<input type="text" id="tr-name" maxlength="20" placeholder="${t("trNamePh")}"></label>
        <label>${t("trUnit")}<input type="text" id="tr-unit" value="${t("trUnitDefault")}" maxlength="5" style="width:70px"></label>
        <label>${t("trPrice")}<input type="number" id="tr-price" value="${t("trPriceDefault")}" min="1"></label>
        <button class="ghost" id="tr-add">${t("addToDraft")}</button>
      </div>` : ""}
      <p class="muted small">${t("trP")}</p>
    </div>`;
}

/** 最近 7 天發生的事 */
function noticeText(n) {
  const d = n.data || {}, who = n.by_id ? memberName(n.by_id) : t("someone"), p = S.proposals.find((x) => x.proposal_id === d.proposal_id);
  const n1 = p?.kind === "settings" ? p.data.ops.flatMap(describeOp).length : 1, swap = p?.data.scope === "swap" || p?.data.scope === "delete" || p?.data.scope === "lost";
  const what = p ? describe(p)[0] + (n1 > 1 && !swap ? t("andMore", n1) : "") : "";   // describe 回的是已經跳脫過的 HTML
  const f = t("nt")[n.kind];
  return f ? f({ who: esc(who), by: n.by_id, what, device: esc(deviceText(d)), name: esc(d.name ?? ""), to: d.to ? esc(memberName(d.to)) : "", of: d.member_id ? esc(memberName(d.member_id)) : "", start: d.start ? md(d.start) : "", n: Number(d.n), from: d.from ? md(d.from) : "", until: d.until ? md(d.until) : "", owner: d.owner, collector: d.collector }) : "";
}
function newsCard() {
  const list = (S.notices || []).map((n) => [n, noticeText(n)]).filter(([, x]) => x);
  if (!list.length) return "";
  return `<h2>${t("newsH")}</h2><div class="card">${list.slice(0, 6).map(newsLine).join("")}
    ${list.length > 6 ? `<details class="more" ${keepOpen("news")}><summary>${t("newsMore", list.length - 6)}</summary>${list.slice(6).map(newsLine).join("")}</details>` : ""}</div>`;
}
const newsLine = ([n, x]) => `<div class="news"><span class="muted small num">${at(n.at)}</span> ${x}</div>`;

function renderSettings() {
  const cw = canWrite(), owner = isOwner() && cw, one = active().length === 1, B = S.books || {};
  const openSettings = openProposals().find((p) => p.kind === "settings" && !p.data.scope && p.status === "open");   // 通過了、在等生效日的不擋新的
  const others = openProposals().filter((p) => !needsMe().includes(p) || !cw);
  const history = S.proposals.filter((p) => !["open", "waiting"].includes(p.status));
  const candidates = active().filter((m) => m.member_id !== me && !m.move_out);
  const draftLines = draft.flatMap((o, i) => describeOp(o).map((l) => ({ l, i })));
  const meM = S.members.find((m) => m.member_id === me), myRoom = S.spaces.find((x) => x.owner_id === me && x.kind === "private");
  const swapTo = S.spaces.filter((x) => x.kind === "private" && x !== myRoom && x.outside == null && !S.members.find((m) => m.member_id === x.owner_id)?.move_out);
  const lostable = active().filter((m) => m.member_id !== me);
  const voteTo = active().filter((m) => m.member_id !== S.house.owner_id && !m.move_out);
  const invites = (S.views || []).filter((v) => v.by_id != null);
  const opt = (m) => `<option value="${m.member_id}">${esc(m.name)}</option>`;
  $("#tab-settings").innerHTML = `
    <p class="owner-line">${t("ownerIs", esc(memberName(S.house.owner_id)))}</p>
    ${owner ? `<div class="note draft" id="draft-box">
      <h3>${t("draftH")}</h3>
      ${openSettings ? `<p class="small">${t("draftBlocked")}</p>` : ""}
      ${draftLines.length ? `<ul class="changes">${draftLines.map(({ l, i }) => `<li>${l} <button class="link-btn" data-undraft="${i}" aria-label="${t("remove")}">✕</button></li>`).join("")}</ul>
        <input type="text" id="draft-note" maxlength="200" placeholder="${t("draftNote")}">
        <div class="actions"><button class="ghost small-btn" id="draft-clear">${t("draftClear")}</button>
          <button class="primary" id="draft-send" ${openSettings ? "disabled" : ""}>${t(one ? "draftSendOne" : "draftSend")}</button></div>`
        : openSettings ? "" : `<p class="muted small" style="margin:0">${t("draftEmpty")}</p>`}
    </div>` : `<p class="muted small">${t("notOwnerP")}</p>`}
    <p class="muted small">${t("rulesHow")}</p>
    ${others.length ? `<h2>${t("waitOthers")}</h2>${others.map(proposalCard).join("")}` : ""}
    ${newsCard()}

    ${cw ? `<h2>${t("pushH")}</h2>${pushCard()}` : ""}

    <h2>${t("shareH")}</h2>
    <div class="card">
      <p style="margin-top:0">${t("inviteP")}</p>
      ${cw ? `<div class="actions" style="justify-content:flex-start"><button class="teal" data-invite>${t("inviteBtn")}</button></div>` : ""}
      ${invites.map((v) => `<div class="review-item"><div class="small">${v.name ? t("viewOne", esc(v.name), esc(memberName(v.by_id))) : t("viewInvite", esc(memberName(v.by_id)))} <span class="muted">${t("viewUntil", at(v.expires_at))}</span></div>
        ${cw ? `<button class="link-btn" data-view-no="${v.grant_id}">${t("viewEnd")}</button>` : ""}</div>`).join("")}
      <h3>${t("linkH")}</h3>
      <p class="muted small">${t("shareP")}</p>
      <div class="small muted">${t("houseCode")}</div>${codeBox(TOKEN)}
      <div class="actions" style="justify-content:flex-start">
        <button class="ghost" data-copy="${esc(shareLink(TOKEN))}">${t("copyLink")}</button>
        ${cw ? `<button class="ghost" id="link-new">${t("linkNew")}</button>` : ""}
      </div>
    </div>

    ${settingsBody(owner)}

    ${cw && myRoom && swapTo.length && !meM.move_out ? `<h2>${t("swapH")}</h2>
    <div class="card"><div class="form-row"><label class="grow">${t("swapTo")}<select id="swap-to">${swapTo.map((x) => `<option value="${x.space_id}">${esc(x.name)}${COLON}${x.owner_name ? esc(x.owner_name) : t("vacant")}${COMMA}${cash(x.private_rent)}</option>`).join("")}</select></label>
      <button class="ghost" id="swap-go">${t("propose")}</button></div><p class="muted small">${t("swapP")}</p></div>` : ""}

    ${cw ? `<h2>${t("outSelfH")}</h2>
    <div class="card">
      ${meM?.move_out ? `<p style="margin-top:0">${t("outSelfSet", dayText(addDay(meM.move_out, -1)), dayText(addDay(meM.notice_end && meM.notice_end > meM.move_out ? meM.notice_end : meM.move_out, -1)))}</p>` : ""}
      <div class="form-row">
        <label>${t("outLastDay")}<input type="date" id="mo-self-date" value="${meM?.move_out ? addDay(meM.move_out, -1) : S.today}" min="${S.today}"></label>
        <button class="${meM?.move_out ? "ghost" : "primary"}" id="mo-self">${meM?.move_out ? t("outChange") : t("outSelfBtn")}</button>
        ${meM?.move_out ? `<button class="ghost" id="mo-cancel">${t("outCancel")}</button>` : ""}
      </div>
      ${!one && (isOwner() || B.collector_id === me) ? `<p class="small">${t("outHandOver", isOwner(), B.collector_id === me)}</p>` : ""}
      ${one ? `<p class="small">${t("outLast")}</p>` : ""}
      <p class="muted small">${t("outSelfP", S.current_setting.notice_days)}</p>
    </div>` : ""}

    ${cw && lostable.length ? `<h2>${t("outH")}</h2>
    <div class="card">
      <div class="form-row"><label class="grow">${t("whoOut")}<select id="lost-who">${lostable.map(opt).join("")}</select></label><button class="ghost" id="lost-go">${t("propose")}</button></div>
      <p class="muted small">${t("outP")}</p>
    </div>` : ""}

    ${cw && !one ? `<h2>${t("ownerH")}</h2>
    <div class="card">
      ${(owner ? candidates : voteTo).length ? `<div class="form-row">
        <label class="grow">${t(owner ? "transferTo" : "ownerVoteTo")}<select id="own-to">${(owner ? candidates : voteTo).map(opt).join("")}</select></label>
        <button class="ghost" id="own-go">${t(owner ? "transferBtn" : "propose")}</button></div>` : ""}
      <p class="muted small">${t(owner ? "transferP" : "ownerVoteP")}</p>
    </div>` : ""}

    ${me && myCode ? `<h2>${t("myCodeH")}</h2>
    <div class="card"><p class="muted small" style="margin-top:0">${t("myCodeP")}</p>${codeBox(myCode)}
      <div class="actions" style="justify-content:flex-start"><button class="ghost small-btn" data-logout-now>${t("logout")}</button></div></div>` : ""}

    ${history.length ? `<h2>${t("historyH")}</h2><details class="more" ${keepOpen("phist")}><summary>${t("historyN", history.length)}</summary>${history.map(proposalCard).join("")}</details>` : ""}

    <h2>${t("dataH")}</h2>
    <div class="card">
      ${S.trial ? `<div class="notice" style="margin-top:0">${t("trialHouse", S.trial.days, deployLink())}</div>` : ""}
      <div class="actions" style="justify-content:flex-start"><a class="ghost btn" href="${BASE}/export" download>${t("exportBtn")}</a></div>
      <p class="muted small">${t("dataP")}</p>
      <h3>${t("privacyH")}</h3><p class="muted small">${t("privacyP")}</p>
    </div>

    ${cw ? `<h2>${t("endH")}</h2>
    <div class="card">
      ${B.dissolve_on && !B.dissolve_auto ? `<p style="margin-top:0">${t("endSoon", dayText(B.dissolve_on))}</p>` : `<p style="margin-top:0">${t("endP")}</p>
      <div class="form-row"><label>${t("endDay")}<input type="date" id="end-day" value="${addDay(S.today, 1)}" min="${addDay(S.today, 1)}" max="${addDay(S.today, 180)}"></label><button class="ghost" id="end-go">${t("endBtn")}</button></div>`}
      <details class="more" ${keepOpen("del")}><summary>${t("deleteNowH")}</summary><p class="muted small">${t("deleteNowP")}</p>
        <button class="danger" id="del-house">${t("deleteDraft")}</button></details>
    </div>` : ""}`;
}

// ---------------------------------------------------------------- 事件

document.addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b || !TOKEN || b.hasAttribute("data-lang") || b.closest("dialog")) return;
  if (b.dataset.tab) { tab = b.dataset.tab; localStorage.setItem("tab", tab); renderBanner(); render(); }
  else if (b.hasAttribute("data-login")) askWho("login");
  else if (b.hasAttribute("data-account")) askWho("account");
  else if (b.dataset.whoOpen) askWho(b.dataset.whoOpen);
  else if (b.hasAttribute("data-hide-welcome")) {
    if (b.dataset.hideWelcome === "code") welcomeCode = false; else welcomeInvite = false;
    showWelcome = welcomeCode || welcomeInvite; renderBanner(); render();
  }
  else if (b.hasAttribute("data-invite-hide")) { localStorage.setItem(K.inviteHide, "1"); render(); }
  else if (b.hasAttribute("data-invite")) invite();
  else if (b.dataset.deviceOk) { localStorage.setItem(K.noticed, JSON.stringify([...readJson(K.noticed, []), Number(b.dataset.deviceOk)].slice(-50))); renderBanner(); }
  else if (b.dataset.viewYes) act(() => post(`${BASE}/views/${b.dataset.viewYes}`, { allow: true }), t("viewYesDone"));
  else if (b.dataset.viewNo) act(() => post(`${BASE}/views/${b.dataset.viewNo}`, { allow: false }), t("viewNoDone"));
  else if (b.dataset.block) {
    if (!(await ask(t("blockAsk")))) return;
    act(() => post(`${BASE}/proposals/${b.dataset.block}/block`, {}), t("blockDone"));
  }
  else if (b.dataset.doneUndo) {
    if (!(await ask(t("undoDoneAsk"), { ok: t("undoDone") }))) return;
    act(() => post(`${BASE}/done/${b.dataset.doneUndo}/undo`, {}), t("undoDoneToast"));
  }
  else if (b.dataset.pay) {
    const [kind, x, y] = b.dataset.pay.split(":"), fin = kind === "final", member = Number(fin ? x : y);
    const f = fin ? S.books.finals.find((q) => q.member_id === member) : null, bl = fin ? null : [...S.books.bills, ...S.books.unpaid_bills].find((q) => q.period_id === Number(x) && q.member_id === member);
    const rest = fin ? f.total : bl.rest, coll = S.books.collector_id, give = rest > 0 ? member : coll, get = rest > 0 ? coll : member;
    const left = Math.abs(rest - claimsOf(member, fin ? undefined : bl.period_id).reduce((a, p) => a + p.amount, 0));
    if (!rest) return act(() => post(`${BASE}/final/${member}/pay`, { method: "transfer", total: 0 }), t("payDone"));
    // 代收人自己的那份：錢本來就在他那，沒有誰付給誰
    const data = await sheet(give === get ? t("paySelfAsk", cash(left)) : give === me ? t("iPaidAsk", memberName(get), cash(left)) : t("gotItAsk", memberName(give), cash(left)),
      `${give === get ? "" : methodPick()}${fin || give === get ? "" : `${amountField(left)}<p class="muted small">${t("partP")}${rest > 0 ? t("partTreat") : ""}</p>`}`, give === get ? t("paySelf") : t(give === me ? "iPaid" : "gotIt"));
    if (!data) return;
    const method = data.get("method") ?? "transfer", amount = Number(data.get("amount") ?? left);
    act(() => (fin ? post(`${BASE}/final/${member}/pay`, { method, total: f.total }) : post(`${BASE}/bills/${bl.period_id}/${member}/pay`, { method, ...(amount !== left ? { amount } : {}) })),
      (r) => (r.state === "confirmed" ? t("payDone") : t("payClaimed", memberName(get))));
  }
  else if (b.dataset.payOk) act(() => post(`${BASE}/payments/${b.dataset.payOk}/confirm`, {}), t("payDone"));
  else if (b.dataset.payUndo) {
    if (!(await ask(t("undoPayAsk"), { ok: t("undoPay") }))) return;
    act(() => post(`${BASE}/payments/${b.dataset.payUndo}/undo`, {}), t("undoPayToast"));
  }
  else if (b.dataset.advance) {
    const [pid, room] = b.dataset.advance.split(":").map(Number);
    const data = await sheet(t("advanceAsk", cash(room)), `${amountField(room)}${me === S.books.collector_id ? "" : methodPick(["transfer", "cash"])}`, t("iPaid"));
    if (data) act(() => post(`${BASE}/advance/${pid}`, { amount: Number(data.get("amount")), method: data.get("method") ?? "cash" }), t("advanceDone"));
  }
  else if (b.dataset.payBack) {
    const [pid, id, x] = b.dataset.payBack.split(":").map(Number);
    const data = await sheet(t("backAsk", id === me ? t("you") : memberName(id), cash(x)), methodPick(), t("backGo"));
    if (data) act(() => post(`${BASE}/advance/${pid}/back/${id}`, { method: data.get("method") }), t("backDone"));
  }
  else if (b.id === "fund-got") act(() => post(`${BASE}/collector`, { received: true }), t("fundGotDone"));
  else if (b.hasAttribute("data-finish")) {
    if (!(await ask(t("endFinishAsk"), { danger: true, ok: t("endFinish") }))) return;
    try { await post(`${BASE}/finish`, {}); forgetHouse(TOKEN); location.href = "/"; } catch (err) { toast(err.message, true); }
  }
  else if (b.id === "link-new") {
    if (!(await ask(t("linkNewAsk"), { ok: t("linkNew") }))) return;
    try { const r = await post(`${BASE}/link`, {}); moveTo(r.token); } catch (err) { toast(err.message, true); }
  }
  else if (b.dataset.done) openDone(Number(b.dataset.done));
  else if (b.hasAttribute("data-job-new")) openJob("new");
  else if (b.hasAttribute("data-mess-new")) openMess("new");
  else if (b.dataset.mraise) openMess("raise", messes().find((m) => m.mess_id === Number(b.dataset.mraise)));
  else if (b.dataset.mclean) openMess("clean", messes().find((m) => m.mess_id === Number(b.dataset.mclean)));
  else if (b.dataset.mreserve) {
    const m = messes().find((x) => x.mess_id === Number(b.dataset.mreserve));
    const v = await ask(t("messReserveAsk", hm(m.cap)), { ok: t("messReserveBtn"), input: { ph: "20:00", max: 5 } });
    if (v == null) return;
    act(() => post(`${BASE}/messes/${m.mess_id}/reserve`, { at: v.trim().replace("：", ":").padStart(5, "0") }), t("messReservedToast"));
  }
  else if (b.dataset.mdispute) {
    if (!(await ask(t("messNotMeAsk")))) return;
    act(() => post(`${BASE}/messes/${b.dataset.mdispute}/dispute`, {}), t("messNotMeSent"));
  }
  else if (b.dataset.mvote) {
    const id = Number(b.dataset.mvote), m = messes().find((x) => x.mess_id === id);
    const clear = {};
    for (const c of m.causers.filter((x) => x.disputed && !x.removed && x.id !== me)) {
      const r = document.querySelector(`[name="mv-c-${id}-${c.id}"]:checked`);
      if (!r) return toast(t("messClearNeeded", memberName(c.id)), true);
      clear[c.id] = r.value === "1";
    }
    act(() => post(`${BASE}/messes/${id}/vote`, { k: Number($(`#mv-k-${id}`).value), clear }),
      (r) => (r.closed ? (r.closed.voided ? t("messVoidedToast") : t("messKDone", kText(m, r.closed.k))) : t("voteSaved")));
  }
  else if (b.dataset.leaveNote) {
    const id = Number(b.dataset.leaveNote);
    const v = await ask(t("leaveNoteAsk", memberName(id)), { ok: t("leaveNoteSend"), input: { ph: t("leaveNotePh"), max: 200 } });
    if (!v?.trim()) return;
    act(() => post(`${BASE}/members/${id}/notes`, { body: v.trim() }), t("leaveNoteSent"));
  }
  else if (b.dataset.jcounter) {
    const [jid, pid] = b.dataset.jcounter.split(":").map(Number), j = S.books.jobs.find((x) => x.job_id === jid);
    openJob("counter", j, j.lines.find((x) => x.payer_id === pid));
  }
  else if (b.dataset.jact) {
    const [jid, pid, action] = b.dataset.jact.split(":");
    act(() => post(`${BASE}/jobs/${jid}/lines/${pid}/respond`, { action }),
      (r) => (r.state === "done" ? t("metDone", pts(r.final_points)) : r.state === "vote" ? t("toVoteSent") : t("counterSent")));
  }
  else if (b.dataset.jvote) {
    const [jid, pid, side] = b.dataset.jvote.split(":");
    act(() => post(`${BASE}/jobs/${jid}/lines/${pid}/vote`, { side }), (r) => (r.state === "done" ? t("voteDone", pts(r.final_points)) : t("voteSaved")));
  }
  else if (b.dataset.jwithdraw) {
    if (!(await ask(t("jobWithdrawAsk")))) return;
    act(() => post(`${BASE}/jobs/${b.dataset.jwithdraw}/withdraw`, {}), t("jobWithdrawn"));
  }
  else if (b.dataset.pres) {
    const [place, direction] = b.dataset.pres.split(",");
    act(() => post(`${BASE}/presence`, { place, direction }), t("recorded", b.textContent.trim()));
  }
  else if (b.dataset.ratePick) {
    keepRateText();
    const id = b.dataset.ratePick;
    rateDraft[id] = { level: Number(b.dataset.level), comment: rateDraft[id]?.comment ?? "" };
    renderReview();
    $(`#rate-c-${id}`)?.focus({ preventScroll: true });
  }
  else if (b.dataset.rateSend) {
    keepRateText();
    const id = b.dataset.rateSend, dr = rateDraft[id];
    const r = await act(() => post(`${BASE}/done/${id}/rate`, { level: dr.level, comment: dr.comment?.trim() || null }),
      (r) => (r.released ? t("rateReleased") : rateEdit.has(id) || rateEdit.has(Number(id)) ? t("rateUpdated") : t("rateSaved")));
    if (r) { delete rateDraft[id]; rateEdit.delete(Number(id)); renderReview(); }
  }
  else if (b.dataset.rateEdit) {
    keepRateText();
    const id = Number(b.dataset.rateEdit), mine = myRatings.get(id);
    rateEdit.add(id); rateDraft[id] = { level: mine?.level, comment: mine?.comment ?? "" };
    renderReview(); $(`#rate-${id}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
  }
  else if (b.dataset.rateCancel) { keepRateText(); const id = Number(b.dataset.rateCancel); rateEdit.delete(id); delete rateDraft[id]; renderReview(); }
  else if (b.dataset.rateWithdraw) act(() => api(`${BASE}/done/${b.dataset.rateWithdraw}/rate`, { method: "DELETE" }), t("rateWithdrawn"));
  else if (b.dataset.skip) {
    keepRateText();
    const set = skipped(); set.add(Number(b.dataset.skip));
    localStorage.setItem(skipKey(), JSON.stringify([...set].slice(-200)));
    load();
  }
  else if (b.dataset.with) {
    const [id, yes] = b.dataset.with.split(":");
    act(() => post(`${BASE}/done/${id}/with`, { yes: yes === "1" }), yes === "1" ? t("withYesDone") : t("withNoDone"));
  }
  else if (b.dataset.remind) {
    const [kind, id, who] = b.dataset.remind.split(":"), n = who.split(",").map((x) => memberName(Number(x))).join(SEP);
    if (kind === "prop" || kind === "bill") return copy(t(kind === "prop" ? "remindProposal" : "remindBill", S.house.name, n, shareLink(TOKEN)), t("remindCopied"));
    const j = kind === "job" ? S.books.jobs.find((x) => x.job_id === Number(id)) : null, m = j ? null : messes().find((x) => x.mess_id === Number(id));
    const plain = (h) => { const d = document.createElement("textarea"); d.innerHTML = h; return d.value; };   // 這幾個函式回的是 HTML，要貼成純文字
    copy(j ? t("remindJob", S.house.name, n, plain(jobWhat(j)), shareLink(TOKEN)) : t("remindMess", S.house.name, n, plain(messWhere(m)), shareLink(TOKEN)), t("remindCopied"));
  }
  else if (b.dataset.demoAs) {
    const p = readJson(`demo:${TOKEN}`, []).find((x) => x.member_id === Number(b.dataset.demoAs));
    if (!p) return;
    setLogin(p.code, p.member_id); ratedPending = new Set();
    for (const k of Object.keys(rateDraft)) delete rateDraft[k];
    rateEdit.clear(); await load(); toast(t("demoSwitched", p.name)); scrollTo(0, 0);
  }
  else if (b.dataset.vote) {
    const yes = b.dataset.approve === "1", prop = S.proposals.find((x) => x.proposal_id === Number(b.dataset.vote));
    act(() => post(`${BASE}/proposals/${b.dataset.vote}/vote`, { approve: yes }),
      (r) => (r.status === "applied" ? t(prop?.data.scope === "swap" ? "appliedSwap" : "applied") : r.status === "waiting" ? t("appliedWait") : r.status === "rejected" ? t("rejectedToast") : yes ? t("approvedToast") : t("declinedToast")));
  }
  else if (b.dataset.withdraw) act(() => post(`${BASE}/proposals/${b.dataset.withdraw}/withdraw`, {}), t("withdrawn"));
  else if (b.hasAttribute("data-goto-settle") || b.hasAttribute("data-goto-review")) { tab = b.hasAttribute("data-goto-settle") ? "settle" : "review"; localStorage.setItem("tab", tab); renderBanner(); render(); scrollTo(0, 0); }
  else if (b.id === "col-go") act(() => post(`${BASE}/collector`, { to: Number($("#col-to").value) }), t("collectorWait", memberName(Number($("#col-to").value))));
  else if (b.id === "col-cancel") act(() => post(`${BASE}/collector`, { to: null }), t("collectorCancel"));
  else if (b.id === "col-accept") act(() => post(`${BASE}/collector`, { accept: true }), t("collectorAcceptBtn"));
  else if (b.id === "aw-go" || b.id === "aw-undo") {
    const a = $("#aw-from").value, z = $("#aw-to").value || a;
    if (!a || z < a) return;
    const days = []; for (let d = a; d <= z && days.length < 62; d = addDay(d, 1)) days.push(d);
    lastAway = [a, z];
    act(() => post(`${BASE}/absence`, { days, away: b.id === "aw-go" }), b.id === "aw-go" ? t("awayGo") : t("awayUndo"));
  }
  else if (b.dataset.unaway) act(() => post(`${BASE}/absence`, { days: [b.dataset.unaway], away: false }), t("awayUndo"));
  else if (b.id === "gu-go" && (nextGuestDay = addDay($("#gu-day").value, 1))) act(() => post(`${BASE}/guests`, { host_id: Number($("#gu-host").value), day: $("#gu-day").value, count: Number($("#gu-count").value) }), t("guestGo"));
  else if (b.dataset.unguest) act(() => api(`${BASE}/guests/${b.dataset.unguest}`, { method: "DELETE" }), t("guestRm"));
  else if (b.id === "gr-go") act(() => post(`${BASE}/guest-rules`, { weekdays: [...document.querySelectorAll(".gr-day:checked")].map((x) => Number(x.value)), count: Number($("#gr-count").value) }), t("ruleGo"));
  else if (b.dataset.photo) openPhoto(Number(b.dataset.photo));
  else if (b.hasAttribute("data-logout-now")) { if (await ask(t("logoutConfirm"))) { logout(true); load(); } }
  else if (b.hasAttribute("data-install")) { const e = installEvent; installEvent = null; await e?.prompt(); renderBanner(); }
  else if (b.hasAttribute("data-a2hs-later")) { localStorage.setItem("a2hs", "later"); renderBanner(); }
  // 主人：加入改動
  else if (b.id === "hs-add") {
    if (!filled($("#hs-name"), $("#hs-total"))) return;
    const total = Number($("#hs-total").value), when = $("#hs-when")?.value === "this" ? "this" : undefined, old = S.house.total_rent;
    if (total !== old && total > 0 && $("#hs-scale").checked)   // 總租金變了：房間照比例先算好，草稿裡看得到、可以拿掉
      for (const r of S.spaces.filter((x) => x.kind === "private" && x.outside == null)) addOp({ op: "space", space_id: r.space_id, private_rent: Math.round(r.private_rent * total / old), when }, true);
    addOp({ op: "house", name: $("#hs-name").value.trim(), total_rent: total, when });
  }
  else if (b.dataset.saveRent) {
    const v = document.querySelector(`.rent-input[data-space="${b.dataset.saveRent}"]`);
    if (!filled(v)) return;
    addOp({ op: "space", space_id: Number(b.dataset.saveRent), private_rent: Number(v.value), when: $("#hs-when")?.value === "this" ? "this" : undefined });
  }
  else if (b.dataset.outside) {
    const r = S.spaces.find((x) => x.space_id === Number(b.dataset.outside)), when = $("#hs-when")?.value === "this" ? "this" : undefined;
    if (r.outside != null) return addOp({ op: "space", space_id: r.space_id, outside: null, when });
    const data = await sheet(t("outsideAsk", r.name), `<label class="field-block">${t("outsidePay")}<input type="number" name="x" min="0" step="1" inputmode="numeric" value="${r.private_rent}" required></label><p class="muted small">${t("outsideP")}</p>`, t("addToDraft"));
    if (data) addOp({ op: "space", space_id: r.space_id, outside: Number(data.get("x")), when });
  }
  else if (b.id === "sp-add") {
    if (!filled($("#sp-name"), $("#sp-rent"))) return;
    addOp({ op: "space_add", name: $("#sp-name").value.trim(), kind: "private", private_rent: Number($("#sp-rent").value) });
  }
  else if (b.id === "set-add") {
    if (!filled($("#set-floor"), $("#set-notice"), $("#set-pd"))) return;
    // 只送有改的欄位；草稿裡已經有一項「設定」就合併
    const cur = S.current_setting, o = { op: "setting" };
    const usage = $("#set-usage").checked, floor = Number($("#set-floor").value) / 100, nd = Number($("#set-notice").value), pd = Number($("#set-pd").value);
    if (usage !== !!cur.usage_enabled) o.usage_enabled = usage;
    if (Math.abs(floor - cur.floor_ratio) > 1e-9) o.floor_ratio = floor;
    if (nd !== cur.notice_days) o.notice_days = nd;
    if (pd !== cur.period_day) o.period_day = pd;
    const pr = $("#set-price") ? Number($("#set-price").value) : null;
    if (pr && pr !== (P2().today ?? P2().suggested)) o.private_price = pr;
    const old = draft.find((x) => x.op === "setting");
    if (old) { Object.assign(old, o); saveDraft(); render(); } else if (Object.keys(o).length > 1) addOp(o);
  }
  else if (b.id === "ct-send") {
    const r = await act(() => post(`${BASE}/proposals`, { ops: [ctOp()] }), (r) => (r.status === "applied" ? t("appliedNow") : t("sentForApproval")));
    if (r) {
      ctEdit = null; ctTouched = false; render();
      // 送出後捲到剛提出的提案，看得到還在等誰
      if (r.proposal_id) setTimeout(() => $(`#p-${r.proposal_id}`)?.scrollIntoView({ behavior: "smooth", block: "center" }), 50);
    }
  }
  else if (b.dataset.ctEdit) { ctEdit = Number(b.dataset.ctEdit); ctTouched = false; render(); $("#ct-form")?.scrollIntoView({ behavior: "smooth", block: "start" }); }
  else if (b.id === "ct-cancel") { ctEdit = null; ctTouched = false; render(); }
  else if (b.dataset.retire) {
    const c = S.chores.find((x) => x.chore_type_id === Number(b.dataset.retire));
    if (!(await ask(t("retireConfirm", dn(c?.name ?? ""))))) return;
    act(() => post(`${BASE}/proposals`, { ops: [{ op: "chore_retire", chore_type_id: Number(b.dataset.retire) }] }),
      (r) => (r.status === "applied" ? t("appliedNow") : t("sentForApproval")));
  }
  else if (b.id === "tr-add") filled($("#tr-name"), $("#tr-unit"), $("#tr-price")) && addOp({ op: "treat_add", name: $("#tr-name").value.trim(), unit: $("#tr-unit").value.trim(), price: Number($("#tr-price").value) });
  else if (b.dataset.untreat) addOp({ op: "treat_remove", treat_id: Number(b.dataset.untreat) });
  else if (b.id === "mo-self") {
    const last = $("#mo-self-date").value;
    if (!last) return;
    const meM = S.members.find((m) => m.member_id === me);
    // 通知期從今天起算；日期改晚不重新起算
    const restart = !meM.move_out || addDay(last, 1) < meM.move_out;
    const end = restart ? addDay(S.today, S.current_setting.notice_days) : addDay(meM.notice_end ?? addDay(last, 1), -1);
    if (!(await ask(t("outSelfConfirm", dayText(last), dayText(end > last ? end : last)), { ok: t("outSelfBtn") }))) return;
    act(() => post(`${BASE}/move-out`, { day: addDay(last, 1) }), t("outSelfBtn"));
  }
  else if (b.id === "mo-cancel") { if (await ask(t("outCancelConfirm"))) act(() => post(`${BASE}/move-out`, { cancel: true }), t("outCancel")); }
  else if (b.dataset.undraft) { draft.splice(Number(b.dataset.undraft), 1); saveDraft(); render(); }
  else if (b.id === "draft-clear") { draft = []; saveDraft(); render(); }
  else if (b.id === "draft-send") {
    const note = $("#draft-note")?.value.trim() || undefined;
    const r = await act(() => post(`${BASE}/proposals`, { ops: draft, note }), (r) => (r.status === "applied" ? t("appliedNow") : t("sentForApproval")));
    if (r) { draft = []; saveDraft(); render(); }
  }
  else if (b.id === "own-go") {
    const id = Number($("#own-to").value);
    act(() => post(`${BASE}/owner`, { member_id: id }), (r) => (r.status === "applied" ? t("applied") : t(isOwner() ? "transferSent" : "sentForApproval")));
  }
  else if (b.id === "swap-go") act(() => post(`${BASE}/proposals`, { ops: [{ op: "swap", member_id: me, space_id: Number($("#swap-to").value) }] }), (r) => (r.status === "applied" ? t("appliedNow") : t("sentForApproval")));
  else if (b.id === "lost-go") {
    const id = Number($("#lost-who").value);
    if (!(await ask(t("lostAsk", memberName(id)), { ok: t("propose") }))) return;
    act(() => post(`${BASE}/proposals`, { ops: [{ op: "move_out", member_id: id }] }), t("lostSent"));
  }
  else if (b.id === "end-go") {
    const day = $("#end-day").value;
    if (!day || !(await ask(t("endAsk", dayText(day)), { ok: t("endBtn") }))) return;
    act(() => post(`${BASE}/proposals`, { ops: [{ op: "delete_house", settle: true, day }] }), (r) => (r.status === "applied" ? t("appliedNow") : t("sentForAll")));
  }
  else if (b.id === "del-house") {
    const name = await ask(t("deletePrompt", S.house.name), { input: { max: 50 }, danger: true, ok: t("deleteDraft") });
    if (name === null) return;
    if (name.trim() !== S.house.name) return toast(t("deleteNameWrong"), true);
    try {
      const r = await post(`${BASE}/proposals`, { ops: [{ op: "delete_house" }] });
      if (r.status === "applied") { forgetHouse(TOKEN); location.href = "/"; } else { toast(t("sentForAll")); load(); }
    } catch (err) { toast(err.message, true); }
  }
});
document.addEventListener("change", (e) => {
  if (e.target.id === "photo-input" && e.target.files.length) { uploadPhotos(e.target.files); e.target.value = ""; }
});

// ================================================================ 開始

function hashLogin(code) {
  logout();   // 這台手機記的舊代碼會蓋過新設的 cookie，先清掉
  const f = document.createElement("form");
  f.method = "post"; f.action = `${BASE}/login-form`; f.hidden = true;
  const i = document.createElement("input");
  i.name = "password"; i.value = normCode(code);
  f.appendChild(i); document.body.appendChild(f); f.submit();
}
// 已經開著這個家、只換了 # 後面（同一頁不會重新載入）
if (TOKEN) addEventListener("hashchange", () => {
  const q = new URLSearchParams(location.hash.slice(1)), c = q.get("code"), k = q.get("key");
  if (!c && !k) return;
  history.replaceState(null, "", location.pathname + location.search);
  if (k) { setGuestKey(normCode(k)); localStorage.removeItem(K.asked); if (!c) return load(); }
  if (normCode(c) !== myCode) hashLogin(c);
});
if (TOKEN && hashCode && normCode(hashCode) !== localStorage.getItem(K.code)) hashLogin(hashCode);
else if (TOKEN) {
  applyStatic();
  $("#app").hidden = false;
  // 加到主畫面：每個家一份 manifest，從主畫面打開就直接是這個家
  const man = document.createElement("link");
  man.rel = "manifest"; man.href = `${BASE}/manifest.webmanifest`;
  document.head.appendChild(man);
  load().then(() => {
    scheduleRefresh();
    pushState().then(() => { if (tab === "settings" && S.view === "member") renderSettings(); });
    if (loginResult === "ok" && me) toast(t("loggedIn", memberName(me)));
    else if (loginResult && loginResult !== "ok") {
      // 錯誤寫在登入框裡（對話框會蓋住下方的提示）
      if (S.view !== "none") askWho("login");   // 只有連結的人：登入表單就在畫面上
      $("#code-form")?.insertAdjacentHTML("afterbegin", `<p class="small bad-text" role="alert" style="margin:0">${esc(t("loginFail")[loginResult] ?? t("connErr", loginResult))}</p>`);
    }
    document.querySelector('meta[name="apple-mobile-web-app-title"]')?.setAttribute("content", S.house.name);
  }).catch((e) => {
    $("#app").innerHTML = `<main><div class="card empty">${esc(e.message)}<br><br><a href="/">${t("home")}</a></div></main>`;
    if (e.status === 404) forgetHouse(TOKEN);
  });
} else {
  renderLanding();
}
