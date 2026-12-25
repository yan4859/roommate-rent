// 手機網頁通知：收到就顯示，點了就打開那個家。不快取任何東西，網頁永遠是最新的。
addEventListener("install", () => skipWaiting());
addEventListener("activate", (e) => e.waitUntil(clients.claim()));
addEventListener("push", (e) => {
  let d = {};
  try { d = e.data.json(); } catch { /* 內容壞掉還是要顯示一則，不然瀏覽器會自己跳一則奇怪的 */ }
  e.waitUntil(registration.showNotification(d.title || "合租帳本", { body: d.body || "", tag: d.tag, icon: "/icon-192.png", badge: "/icon-192.png", data: { url: d.url || "/" } }));
});
addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || "/", location.origin).href;
  e.waitUntil(clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
    const hit = list.find((c) => c.url.split(/[?#]/)[0] === url);
    return hit ? hit.focus() : clients.openWindow(url);
  }));
});
