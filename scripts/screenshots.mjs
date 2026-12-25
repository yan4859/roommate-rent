// 重拍 README 用的截圖和分享預覽圖：npm run screenshots
// 自己開一個暫時的伺服器和試玩的家，用無畫面的 Chrome 拍，拍完全部關掉、刪掉。
// 需要 Chrome 或 Chromium；不在平常的位置就設 CHROME=<執行檔路徑>。
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname, OUT = join(ROOT, "docs/images");
const CHROME = [process.env.CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]
  .find((x) => x && existsSync(x));
if (!CHROME) throw new Error("找不到 Chrome；用 CHROME=<路徑> 指定");
const PORT = 8790 + Math.floor(Math.random() * 100), BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, what) => { for (let i = 0; i < 100; i++) { try { const v = await f(); if (v) return v; } catch { /* 還沒好 */ } await sleep(100); } throw new Error(`等不到：${what}`); };

const tmp = await mkdtemp(join(tmpdir(), "rr-shots-"));
const server = spawn(process.execPath, [join(ROOT, "selfhost/server.ts")], { env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1", DATA: join(tmp, "d.sqlite"), BACKUP_DIR: "off" }, stdio: "ignore" });
const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${join(tmp, "chrome")}`, "--no-first-run", "--hide-scrollbars", "--mute-audio", "about:blank"], { stdio: "ignore" });

try {
  await until(async () => (await fetch(`${BASE}/api/usage`)).ok, "伺服器");
  const port = (await until(() => readFile(join(tmp, "chrome/DevToolsActivePort"), "utf8"), "Chrome")).split("\n")[0];
  const page = (await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((x) => x.type === "page"), "分頁"));
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; });
  let id = 0; const wait = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); const w = wait.get(m.id); if (w) { wait.delete(m.id); m.error ? w[1](new Error(m.error.message)) : w[0](m.result); } };
  const cdp = (method, params = {}) => new Promise((ok, bad) => { wait.set(++id, [ok, bad]); ws.send(JSON.stringify({ id, method, params })); });
  const js = async (expression) => { const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "網頁裡出錯"); return r.result.value; };
  const size = (width, height, mobile) => cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile });
  const go = async (url, ready) => { await cdp("Page.navigate", { url }); await until(() => js(`document.readyState === "complete" && !!(${ready})`), url); await js("document.fonts.ready.then(() => 1)"); await sleep(400); };
  const shot = async (name, format = "webp") => { const r = await cdp("Page.captureScreenshot", { format, ...(format === "webp" ? { quality: 88 } : {}) }); await writeFile(join(OUT, name), Buffer.from(r.data, "base64")); console.log(`✓ docs/images/${name}`); };
  await cdp("Page.enable");
  await size(390, 760, true);

  for (const lang of ["en", "zh"]) {
    const d = await (await fetch(`${BASE}/api/demo`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ lang }) })).json();
    await go(BASE, `document.querySelector("#try-go")`);
    const me = d.members[1];   // 第二位室友：有要付的帳單，也有等他回應的事
    await js(`localStorage.clear(); localStorage.setItem("lang", "${lang}"); localStorage.setItem("code:${d.token}", "${me.code}"); localStorage.setItem("me:${d.token}", "${me.member_id}"); localStorage.setItem("a2hs", "done"); 1`);
    await go(`${BASE}/h/${d.token}`, `typeof S !== "undefined" && S?.books?.bills?.length && document.querySelector(".tabs button.on")`);
    // 試玩的說明不進截圖
    await js(`document.head.insertAdjacentHTML("beforeend", "<style>.demo-bar, #toast { display: none !important }</style>"); 1`);
    await js(`document.querySelector(".tabs [data-tab=chores]").click(); scrollTo(0, 0); 1`); await sleep(300); await shot(`chores-${lang}.webp`);
    await js(`document.querySelector(".tabs [data-tab=settle]").click(); document.querySelectorAll("#tab-settle .bill details").forEach((x, i) => x.open = i === 1); scrollTo(0, 0); 1`); await sleep(300); await shot(`bill-${lang}.webp`);
    await js(`document.querySelector(".tabs [data-tab=review]").click(); scrollTo(0, 0); 1`); await sleep(300); await shot(`review-${lang}.webp`);
  }

  // GitHub 的分享預覽圖（1280×640，到 repo 的 Settings → Social preview 上傳）
  const img = async (n) => `data:image/webp;base64,${(await readFile(join(OUT, n))).toString("base64")}`;
  const icon = `data:image/png;base64,${(await readFile(join(ROOT, "public/icon-512.png"))).toString("base64")}`;
  const html = `<!doctype html><meta charset=utf-8><style>*{margin:0;box-sizing:border-box}body{width:1280px;height:640px;overflow:hidden;background:#fafbfc;color:#1f2937;font-family:-apple-system,"PingFang TC","Noto Sans TC",sans-serif;position:relative}
    .t{position:absolute;left:80px;top:118px;width:600px}.t img{width:92px;border-radius:22px}h1{font-size:68px;line-height:1.1;margin:30px 0 20px;letter-spacing:-1px}p{font-size:32px;line-height:1.4;color:#4b5563}
    .s{position:absolute;top:40px;width:270px;height:526px;border-radius:26px;overflow:hidden;border:1px solid #d6dbe1;box-shadow:0 18px 50px #1f293726}.s img{width:100%}</style>
    <div class=t><img src="${icon}"><h1>Roommate Rent</h1><p>Do more chores,<br>pay less rent next time.</p><p style="margin-top:14px">多做家事，下一期少繳房租。</p></div>
    <div class=s style="left:660px"><img src="${await img("chores-en.webp")}"></div><div class=s style="left:958px;top:74px"><img src="${await img("bill-zh.webp")}"></div>`;
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1280, height: 640, deviceScaleFactor: 1, mobile: false });
  await cdp("Page.setDocumentContent", { frameId: (await cdp("Page.getFrameTree")).frameTree.frame.id, html });
  await sleep(500);
  await shot("social-preview.png", "png");
  ws.close();
} finally {
  server.kill(); chrome.kill();
  await sleep(500);
  await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
