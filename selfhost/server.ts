// Self-hosting: run Roommate Rent on an old PC, a Raspberry Pi or a NAS. Same code as the Cloudflare version (src/),
// with the data in one file on this machine.
// 自己架：在舊電腦、樹莓派、NAS 上跑合租帳本。跟 Cloudflare 版是同一份程式（src/），只是資料存在這台機器的一個檔案裡。
//
//   node selfhost/server.ts          Node.js 24+
//
// Then open http://<this machine's IP>:8787 on a phone on the same Wi-Fi. For access from outside, see selfhost/README.md.
// 然後同一個 Wi-Fi 的手機打開 http://<這台機器的 IP>:8787 就能用。要在外面也連得到，見 selfhost/README.md。
//
// Environment variables／環境變數：
//   PORT=8787              Port／連接埠
//   HOST=0.0.0.0           0.0.0.0 = phones on the network can connect; 127.0.0.1 = this machine only
//                          0.0.0.0 = 區網裡的手機都連得到；127.0.0.1 = 只有這台機器自己
//   DATA=./data/roommate-rent.sqlite   Data file／資料檔
//   BACKUP_DIR=<backups/ next to DATA> Daily backups go here (a USB drive works); "off" = no backups
//                          每天自動備份到這裡（可以指到隨身碟）；設成 off 就不備份
//   BACKUP_KEEP=7          How many daily backups to keep／備份留幾天
//   PHOTOS=off             No photo uploads／不收照片
//   PHOTOS_PER_PERSON=50   Album photos per person／相簿每人幾張
//   TRUST_PROXY=1          Behind Caddy, nginx or Cloudflare Tunnel: read the client address from X-Forwarded-For
//                          前面有 Caddy／nginx／Cloudflare Tunnel 時，從 X-Forwarded-For 取得連線來源
//   RR_LANG=en             Language of the messages printed here (en or zh); follows the system otherwise
//                          這裡印出來的訊息用哪種語言（en 或 zh）；沒設就跟著系統

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { cron, handle } from "../src/index.ts";
import { type Env } from "../src/house.ts";
import { langOf } from "../src/i18n.ts";
import { LocalD1, asD1 } from "./d1.ts";

const ZH = /^zh/i.test(process.env.RR_LANG || process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale);
const m = (en: string, zh: string) => (ZH ? zh : en);

const ROOT = fileURLToPath(new URL("..", import.meta.url).href);
const PUBLIC = join(ROOT, "public");
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "0.0.0.0";
const DATA = process.env.DATA || join(ROOT, "data", "roommate-rent.sqlite");

const BACKUP_DIR = process.env.BACKUP_DIR || join(dirname(DATA), "backups");
const BACKUP_KEEP = Math.max(1, Number(process.env.BACKUP_KEEP || 7));

const local = new LocalD1(DATA);
const health = local.check();
if (health !== "ok") console.error(m(`⚠ The data file has a problem (${health}). Recent backups are in ${BACKUP_DIR}`, `⚠ 資料檔檢查有問題（${health}）。最近的備份在 ${BACKUP_DIR}`));
const applied = local.migrate(join(ROOT, "migrations"));
const env: Env = {
  DB: asD1(local),
  TRIAL_DAYS: process.env.TRIAL_DAYS ?? "0",
  MAX_NEW_HOUSES_PER_DAY: process.env.MAX_NEW_HOUSES_PER_DAY ?? "0",
  MAX_HOUSES: process.env.MAX_HOUSES ?? "0",
  RATE_SALT: process.env.RATE_SALT ?? "",
  PHOTOS_PER_PERSON: process.env.PHOTOS_PER_PERSON ?? "50",
  MAX_PHOTO_MB: process.env.MAX_PHOTO_MB ?? "0",
  PHOTOS: process.env.PHOTOS ?? "on",
  MAX_DEMOS_PER_DAY: process.env.MAX_DEMOS_PER_DAY ?? "0",
};

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json",
};

/** 安全標頭：跟 Cloudflare 用同一份 public/_headers（只有「每一頁」那一段） */
const PAGE_HEADERS = Object.fromEntries(readFileSync(join(PUBLIC, "_headers"), "utf8").split("\n")
  .map((l) => l.match(/^\s+([\w-]+):\s*(.+)$/)).filter((x) => x !== null).map((x) => [x[1].toLowerCase(), x[2].trim()]));

async function readBody(req: IncomingMessage, max = 4_000_000): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > max) throw Object.assign(new Error("too large"), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

// 測試用的時鐘：設了 CLOCK_FILE 才有作用，檔案裡寫要往後快轉幾秒（測試時讓一期很快過完）；平常不設，用真的時間
const CLOCK_FILE = process.env.CLOCK_FILE;
async function nowSec() {
  let skew = 0;
  if (CLOCK_FILE) try { skew = Number((await readFile(CLOCK_FILE, "utf8")).trim()) || 0; } catch { /* 沒有檔案 = 不快轉 */ }
  return Math.floor(Date.now() / 1000) + skew;
}

function clientIp(req: IncomingMessage) {
  const fwd = process.env.TRUST_PROXY === "1" ? String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() : "";
  return fwd || req.socket.remoteAddress || "local";
}

async function api(req: IncomingMessage, res: ServerResponse) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (v != null && !k.startsWith(":")) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  headers.set("cf-connecting-ip", clientIp(req));
  if (process.env.TRUST_PROXY !== "1") headers.delete("x-forwarded-proto");
  const method = req.method || "GET";
  const body = method === "GET" || method === "HEAD" ? undefined : await readBody(req);
  const r = await handle(new Request(`http://${/^[\w.:[\]-]+$/.test(req.headers.host ?? "") ? req.headers.host : "localhost"}${req.url}`, { method, headers, body }), env, await nowSec());
  const out: Record<string, string | string[]> = {};
  r.headers.forEach((v, k) => { if (k !== "set-cookie") out[k] = v; });
  const cookies = r.headers.getSetCookie();
  if (cookies.length) out["set-cookie"] = cookies;
  res.writeHead(r.status, out);
  res.end(Buffer.from(await r.arrayBuffer()));
}

async function file(path: string, res: ServerResponse) {
  // 跟 Cloudflare 的設定一樣：找不到的網址（例如 /h/<代碼>）都回首頁，由網頁自己決定要顯示什麼
  let name = "/";
  try { name = decodeURIComponent(path); } catch { /* 網址裡有壞掉的 %：當成找不到，回首頁 */ }
  let p = normalize(join(PUBLIC, name.replaceAll("\0", "")));
  if (!p.startsWith(PUBLIC + sep) && p !== PUBLIC) p = join(PUBLIC, "index.html");
  const s = await stat(p).catch(() => null);
  if (!s || s.isDirectory()) p = join(PUBLIC, "index.html");
  const type = TYPES[extname(p)] ?? "application/octet-stream";
  res.writeHead(200, { "content-type": type, "cache-control": "no-cache", ...PAGE_HEADERS });
  res.end(await readFile(p));
}

const server = createServer(async (req, res) => {
  try {
    if (!["GET", "HEAD", "POST", "DELETE", "OPTIONS"].includes(req.method ?? "")) { res.writeHead(405); res.end(); return; }
    req.url = (req.url || "/").replace(/^https?:\/\/[^/]*/i, "").replace(/^(?!\/)/, "/");   // 有些代理會送整串網址
    const path = req.url.split(/[?#]/)[0];
    if (path.startsWith("/api/")) await api(req, res);
    else await file(path, res);
  } catch (e: any) {
    if (!res.headersSent) res.writeHead(e?.status ?? 500, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: langOf(new Request("http://x", { headers: { "x-lang": String(req.headers["x-lang"] ?? ""), "accept-language": String(req.headers["accept-language"] ?? "") } })) === "en"
      ? (e?.status === 413 ? "That's too much data" : "Something went wrong on the server. Try again later")
      : (e?.status === 413 ? "資料太大了" : "伺服器出了點問題，請稍後再試") }));
    if (e?.status !== 413) console.error(e);
  }
});

// 每天備份一次：先寫成暫存檔再改名，備份到一半斷電也不會留下壞掉的備份；只留最近 BACKUP_KEEP 份
async function backup() {
  if (BACKUP_DIR === "off" || DATA === ":memory:") return;
  const day = new Date().toLocaleDateString("sv-SE");
  const file = join(BACKUP_DIR, `roommate-rent-${day}.sqlite`);
  if (await stat(file).catch(() => null)) return;
  if (!local.hasHomes()) return;   // 還沒有家：空的備份只會讓人以為有得還原
  await mkdir(BACKUP_DIR, { recursive: true });
  const tmp = file + ".tmp";
  await rm(tmp, { force: true });
  local.backup(tmp);
  await rename(tmp, file);
  const old = (await readdir(BACKUP_DIR)).filter((f) => /^roommate-rent-\d{4}-\d{2}-\d{2}\.sqlite$/.test(f)).sort().reverse().slice(BACKUP_KEEP);
  for (const f of old) await rm(join(BACKUP_DIR, f), { force: true });
  console.log(m(`Backed up: ${file}`, `備份好了：${file}`));
}

// 排程：跟 Cloudflare 一樣每 15 分鐘整理一次（刪 7 天前的原始進出紀錄、到期的結算等）
const runCron = () => {
  nowSec().then((t) => cron(env, t)).catch((e) => console.error(m("Scheduled job failed", "排程失敗"), e));
  backup().catch((e) => console.error(m("Backup failed", "備份失敗"), e));
};
runCron();
const timer = setInterval(runCron, 15 * 60 * 1000);

server.listen(PORT, HOST, () => {
  if (applied.length) console.log(m(`Database updated: ${applied.join(", ")}`, `資料表更新：${applied.join("、")}`));
  const at = `http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}`;
  console.log(m(`Roommate Rent is running: ${at}`, `合租帳本開好了：${at}`));
  console.log(m(`Data file: ${DATA}`, `資料檔：${DATA}`));
  if (BACKUP_DIR !== "off") console.log(m(`Daily backups: ${BACKUP_DIR} (${BACKUP_KEEP} kept)`, `每天備份到：${BACKUP_DIR}（留 ${BACKUP_KEEP} 份）`));
  if (HOST === "0.0.0.0") {
    const ip = Object.values(networkInterfaces()).flat().find((x) => x && x.family === "IPv4" && !x.internal && !x.address.startsWith("169.254."))?.address;
    console.log(m("Phones on the same Wi-Fi: ", "同一個 Wi-Fi 的手機打開：") + `http://${ip ?? "192.168.1.20"}:${PORT}`);
  }
});

const stop = () => { clearInterval(timer); server.close(() => { local.close(); process.exit(0); }); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
