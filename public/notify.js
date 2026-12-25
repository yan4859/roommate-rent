// 手機通知的開關（設定頁）。要 https；iPhone 還要先加到主畫面。不能用的時候直接說原因，改用「複製提醒」。

const pushAble = () => isSecureContext && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
let pushSub = null;                                                     // 這支手機現在的訂閱
const pushPrefs = () => readJson(K.push, { on_id: true, on_act: true, on_info: false });

async function pushState() {
  if (!pushAble()) return;
  try { pushSub = await (await navigator.serviceWorker.getRegistration("/"))?.pushManager.getSubscription() ?? null; } catch { pushSub = null; }
}
function pushCard() {
  if (S.demo) return `<div class="card muted small">${t("pushDemo")}</div>`;
  if (!pushAble()) return `<div class="card muted small">${!isSecureContext ? t("pushNoHttps") : isIos && !standalone ? `${t("pushIos")}<br>${t("a2hsIos")}` : t("pushNo")}</div>`;
  if (Notification.permission === "denied") return `<div class="card muted small">${t("pushDenied")}</div>`;
  const p = pushPrefs(), on = !!pushSub && !!localStorage.getItem(K.push);
  return `<div class="card">${[["on_id", "pushId"], ["on_act", "pushAct"], ["on_info", "pushInfo"]].map(([k, l]) =>
    `<label class="check"><input type="checkbox" name="${k}" data-push ${p[k] ? "checked" : ""}> <span>${t(l)}</span></label>`).join("")}
    <div class="actions" style="justify-content:flex-start">${on ? `<span class="chip confirmed" style="align-self:center">${t("pushIsOn")}</span><button class="ghost small-btn" data-push-off>${t("pushOff")}</button>` : `<button class="primary" data-push-on>${t("pushOn")}</button>`}</div>
    <p class="muted small">${t("pushP")}</p></div>`;
}
async function pushSave() {
  const p = Object.fromEntries([...document.querySelectorAll("[data-push]")].map((x) => [x.name, x.checked]));
  await post(`${BASE}/push`, { ...pushSub.toJSON(), ...p });
  localStorage.setItem(K.push, JSON.stringify(p));
}
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-push-on],[data-push-off]");
  if (!b) return;
  b.disabled = true;
  try {
    if (b.hasAttribute("data-push-on")) {
      if (await Notification.requestPermission() !== "granted") { renderSettings(); return toast(t("pushDenied"), true); }
      await navigator.serviceWorker.register("/sw.js");
      const reg = await navigator.serviceWorker.ready;
      const key = Uint8Array.from(atob(S.push_key.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
      try { pushSub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }); }
      catch (err) {   // 以前用別的金鑰訂閱過（例如網站搬過家）：先取消再訂閱
        const old = await reg.pushManager.getSubscription();
        if (!old) throw err;
        await old.unsubscribe();
        pushSub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      }
      await pushSave(); toast(t("pushOnDone"));
    } else {
      // 同一支手機可能開了好幾個家：只關這個家的，訂閱本身留著
      await post(`${BASE}/push/off`, { endpoint: pushSub.endpoint });
      localStorage.removeItem(K.push); toast(t("pushOffDone"));
    }
  } catch (err) { toast(t("pushFail", err.message), true); }
  renderSettings();
});
document.addEventListener("change", (e) => {
  if (e.target.matches("[data-push]") && pushSub && localStorage.getItem(K.push)) pushSave().then(() => toast(t("pushSaved")), (err) => toast(err.message, true));
});
