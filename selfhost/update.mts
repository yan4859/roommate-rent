// Switches the app (or Node.js) to a new version on a self-hosted Linux machine, and goes back if it doesn't run.
// 自己架的 Linux 機器：換成新版程式（或新版 Node.js），跑不起來就自動換回去。
//
//   update.mts                    Every night and after each start (systemd timer). Does nothing unless AUTO_UPDATE=1.
//                                 每天凌晨和每次開機後自動執行；設定檔裡 AUTO_UPDATE=1 才會更新
//   update.mts --now              Update right away, whatever AUTO_UPDATE says／現在就更新，不管有沒有打開自動更新
//   update.mts --install <folder> Switch to the copy in this folder (install-linux.sh uses this)／換成這個資料夾裡的版本（安裝腳本用）
//             [--no-start]        Only put the files in place／只放好檔案，不啟動
//
// 規則：
//   1. 只換同一個大版本（1.x 不會自己變成 2.x）；發行滿兩天才換，有問題的版本來得及撤下。
//   2. 換之前先停下服務、存一份資料；新版跑不起來就連程式帶資料一起換回去，那一版以後不再試。
//   3. 換到一半斷電：下次開機後照 update.json 的記錄接著做完，或換回去。
//   4. 這支程式用 root 跑，所以只解壓縮和換檔，絕不執行下載來的東西；新版只會在沒有權限的 roommate-rent 帳號裡執行。
//      也因此它自己、systemd 設定、boot-config.sh 不會跟著自動更新：同一個大版本裡，新版不能依賴它們有改變。

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, cpSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statfsSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const E = process.env;
const PREFIX = E.PREFIX || "/opt/roommate-rent";
const ENV_FILE = E.ENV_FILE || "/etc/roommate-rent.env";
const PID_FILE = E.PID_FILE || "/run/roommate-rent-update.pid";
const RELEASES = E.RELEASES_URL || "https://api.github.com/repos/yan4859/roommate-rent/releases?per_page=100";
const NODE_DIST = E.NODE_DIST_URL || "https://nodejs.org/dist";
const STEADY_MS = Number(E.STEADY_MS || 5000);
const HEALTH_SECONDS = Number(E.HEALTH_SECONDS || 120);   // 舊機器加上大的資料檔，改資料表要一點時間
const SOAK_DAYS = 2;
const PARTS = ["src", "selfhost", "public", "migrations", "package.json", "LICENSE"];   // 跟 pack.sh 一樣

const ZH = /^zh/i.test(E.RR_LANG || E.LC_ALL || E.LC_MESSAGES || E.LANG || "");
const m = (en: string, zh: string) => (ZH ? zh : en);
const log = (en: string, zh: string) => console.log(m(en, zh));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Name = "app" | "node";
type State = { pending?: { name: Name; from: string; to: string; label: string; bad?: boolean }; failed: string[] };

// ---------------------------------------------------------------- 設定和記錄
const settings: Record<string, string> = {};
if (existsSync(ENV_FILE)) for (const line of readFileSync(ENV_FILE, "utf8").split("\n")) {
  const x = /^\s*([A-Z_]+)=(.*?)\s*$/.exec(line);
  if (x) settings[x[1]] = x[2].replace(/^(["'])(.*)\1$/, "$2");
}
const DATA = settings.DATA || "/var/lib/roommate-rent/roommate-rent.sqlite";
const COPY = DATA + ".before-update";
const HOST = !settings.HOST || settings.HOST === "0.0.0.0" ? "127.0.0.1" : settings.HOST;
const SITE = `http://${HOST}:${settings.PORT || 8787}`;

const STATE = join(PREFIX, "update.json");
function readState(): State {
  try { return { failed: [], ...JSON.parse(readFileSync(STATE, "utf8")) }; } catch { return { failed: [] }; }
}
const state = readState();
function saveState() {
  writeFileSync(STATE + ".tmp", JSON.stringify(state), { flush: true });
  renameSync(STATE + ".tmp", STATE);
  settle();
}
/** 確定改過的檔名真的寫進記憶卡（不然斷電後可能還是舊的） */
function settle() { const d = openSync(PREFIX, "r"); try { fsyncSync(d); } finally { closeSync(d); } }

// ---------------------------------------------------------------- 小工具
function run(cmd: string, args: string[], opts: { uid?: number; gid?: number } = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", cwd: "/", ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args[0] ?? ""}: ${(r.error?.message ?? r.stderr ?? "").trim().slice(-600)}`);
  return r.stdout.trim();
}
const sync = () => { run("sync", []); };
const stop = () => { run("systemctl", ["stop", "roommate-rent"]); };
const start = () => { run("systemctl", ["start", "roommate-rent"]); };
const mainPid = () => run("systemctl", ["show", "-p", "MainPID", "--value", "roommate-rent"]);

const link = (name: Name) => { try { return readlinkSync(join(PREFIX, name)); } catch { return ""; } };
/** 換連結：先做好新的再改名蓋過去，任何時候斷電，連結都指著其中一個完整的版本 */
function point(name: Name, to: string) {
  const tmp = join(PREFIX, `.${name}.link`);
  rmSync(tmp, { force: true });
  symlinkSync(to, tmp);
  renameSync(tmp, join(PREFIX, name));
  settle();
}
/** 刪掉沒在用的版本和下載到一半的東西 */
function tidy() {
  const keep = new Set([link("app"), link("node"), state.pending?.from, state.pending?.to]);
  for (const f of readdirSync(PREFIX)) if (/^(app|node)-|^\.download$/.test(f) && !keep.has(f)) rmSync(join(PREFIX, f), { recursive: true, force: true });
}
const appVersion = (dir: string) => String(JSON.parse(readFileSync(join(PREFIX, dir, "package.json"), "utf8")).version);
const parts = (v: string) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number);
function newer(a: string, b: string) {
  const x = parts(a), y = parts(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

// ---------------------------------------------------------------- 資料
const nodeBin = (dir: string) => { const f = join(PREFIX, dir, "bin", "node"); return dir && existsSync(f) ? f : process.execPath; };
// 資料夾是 roommate-rent 帳號的，所以存和還原都用那個帳號去做，root 不直接寫進去
const owner = () => { const s = statSync(DATA); return process.getuid?.() === 0 ? { uid: s.uid, gid: s.gid } : {}; };
const VACUUM = `const { DatabaseSync } = require("node:sqlite"); new DatabaseSync(process.argv[1]).prepare("VACUUM INTO ?").run(process.argv[2]);`;
function saveData() {
  if (!existsSync(DATA)) return;
  const who = owner();
  run("rm", ["-f", COPY, COPY + ".tmp"], who);
  run(nodeBin(link("node")), ["-e", VACUUM, DATA, COPY + ".tmp"], who);
  run("mv", ["-f", COPY + ".tmp", COPY], who);
}
function restoreData() {
  if (!existsSync(COPY) || !existsSync(DATA)) return;
  const who = owner();
  run("cp", [COPY, DATA + ".tmp"], who);
  run("rm", ["-f", DATA + "-wal", DATA + "-shm"], who);
  run("mv", ["-f", DATA + ".tmp", DATA], who);
  sync();
}
const dropCopy = () => { if (existsSync(COPY)) run("rm", ["-f", COPY], owner()); };   // 裡面有大家的紀錄，用完就刪

// ---------------------------------------------------------------- 換版本
/** 有回應、給的是這一版的網頁，而且過幾秒還是同一個程序，才算跑起來了 */
async function healthy() {
  const page = readFileSync(join(PREFIX, link("app"), "public", "app.js"), "utf8");
  const ok = async () => {
    try {
      const get = (p: string) => fetch(SITE + p, { signal: AbortSignal.timeout(10_000) });
      return (await get("/api/usage")).ok && await (await get("/app.js")).text() === page;
    } catch { return false; }
  };
  const pids = new Set<string>();
  for (const end = Date.now() + HEALTH_SECONDS * 1000; Date.now() < end; await sleep(500)) {
    const pid = mainPid();
    if (pid !== "0") pids.add(pid);
    if (pids.size > 3) return false;   // 一直當掉重開，不用等了
    if (!(await ok())) continue;
    await sleep(STEADY_MS);
    if (mainPid() === pid && await ok()) return true;
  }
  return false;
}

function commit() {
  const p = state.pending!;
  delete state.pending;
  saveState();
  dropCopy();
  tidy();
  log(`✓ Now running ${p.label}`, `✓ 已經換成 ${p.label}`);
}

async function rollback() {
  const p = state.pending!;
  log(`✗ ${p.label} doesn't run. Going back, with the data as it was before`, `✗ ${p.label} 跑不起來，換回原本的版本，資料也回到更新前`);
  p.bad = true;
  saveState();
  stop();
  restoreData();
  point(p.name, p.from);
  forget();
  start();
  if (await healthy()) log("✓ The previous version is running again", "✓ 原本的版本又跑起來了");
  else throw new Error(m("The previous version doesn't answer either. See: journalctl -u roommate-rent", "原本的版本也沒有回應，請看：journalctl -u roommate-rent"));
}
/** 換回來之後收尾：記住這一版不能用 */
function forget() {
  const p = state.pending!;
  if (p.bad && !state.failed.includes(p.label)) state.failed = [...state.failed, p.label].slice(-20);
  delete state.pending;
  saveState();
  dropCopy();
  tidy();
}

/** 上次換到一半斷電：看連結指著哪一版，接著確認或換回去 */
async function resume() {
  const p = state.pending;
  if (!p) return;
  log(`The last change (${p.label}) was cut off. Checking`, `上次換 ${p.label} 時中斷了，先檢查`);
  if (link(p.name) !== p.to) forget();
  else if (!p.bad && await healthy()) commit();
  else await rollback();
}

async function change(name: Name, to: string, label: string): Promise<boolean> {
  const from = link(name);
  sync();   // 新版的檔案全部寫進記憶卡，才開始換
  stop();
  try {
    saveData();
    sync();
    state.pending = { name, from, to, label };
    saveState();
  } catch (e) { delete state.pending; start(); throw e; }
  point(name, to);
  start();
  if (await healthy()) { commit(); return true; }
  await rollback();
  return false;
}

// ---------------------------------------------------------------- 下載
async function download(url: string) {
  const r = await fetch(url, { signal: AbortSignal.timeout(15 * 60_000) });
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}
function sumOf(sums: string, file: string) {
  return sums.split("\n").map((l) => /^([0-9a-f]{64}) [ *](.+)$/.exec(l.trim())).find((x) => x?.[2] === file)?.[1];
}
/** 核對 SHA-256 之後才解壓縮，放到還沒在用的資料夾 */
function unpack(file: Buffer, sum: string | undefined, to: string, strip: number) {
  if (!sum || createHash("sha256").update(file).digest("hex") !== sum) throw new Error(m("The download's SHA-256 doesn't match", "下載的檔案 SHA-256 對不上"));
  const tmp = join(PREFIX, ".download"), dir = join(tmp, "x");
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(tmp, "file"), file);
  run("tar", ["-xf", join(tmp, "file"), "-C", dir, `--strip-components=${strip}`, "--no-same-owner", "--no-same-permissions"]);
  run("chmod", ["-R", "u=rwX,go=rX", dir]);
  rmSync(join(PREFIX, to), { recursive: true, force: true });
  renameSync(dir, join(PREFIX, to));
  rmSync(tmp, { recursive: true, force: true });
}
function roomFor() {
  const free = (p: string) => { const s = statfsSync(p); return s.bavail * s.bsize; };
  const data = existsSync(DATA) ? statSync(DATA).size : 0;
  if (free(PREFIX) < 500e6 + 2 * data || (data && free(dirname(DATA)) < 2 * data + 50e6)) throw new Error(m("Not enough free space to update safely", "空間不夠，先不更新"));
}
const stamp = () => Date.now().toString(36);

async function updateApp(now: boolean) {
  const have = appVersion(link("app")), major = parts(have)?.[0];
  const list = JSON.parse((await download(RELEASES)).toString()) as { tag_name: string; draft: boolean; prerelease: boolean; published_at: string; assets: { name: string; browser_download_url: string }[] }[];
  const pick = list.filter((r) => !r.draft && !r.prerelease && parts(r.tag_name)?.[0] === major && newer(r.tag_name, have) && !state.failed.includes(r.tag_name)
    && (now || Date.now() - Date.parse(r.published_at) > SOAK_DAYS * 86400_000)).sort((a, b) => (newer(a.tag_name, b.tag_name) ? -1 : 1))[0];
  if (!pick) return log(`Roommate Rent ${have}: nothing newer to install`, `合租帳本 ${have}：沒有要換的新版`);
  const v = pick.tag_name.slice(1), file = `roommate-rent-${v}.tar.gz`;
  const url = (n: string) => { const a = pick.assets.find((x) => x.name === n); if (!a) throw new Error(`${pick.tag_name}: no ${n}`); return a.browser_download_url; };
  log(`Updating Roommate Rent: ${have} → ${v}`, `更新合租帳本：${have} → ${v}`);
  roomFor();
  const sum = sumOf((await download(url("SHA256SUMS"))).toString(), file), to = `app-${v}-${stamp()}`;
  unpack(await download(url(file)), sum, to, 0);
  if (appVersion(to) !== v) throw new Error(`${file}: ${appVersion(to)}`);
  await change("app", to, pick.tag_name);
}

/** Node.js 的安全更新：同一個大版本裡的最新版 */
async function updateNode() {
  const have = /^node-(v(\d+)\.\d+\.\d+)$/.exec(link("node"));
  if (!have) return;
  const base = `${NODE_DIST}/latest-v${have[2]}.x`, sums = (await download(`${base}/SHASUMS256.txt`)).toString();
  const file = new RegExp(`node-(v[0-9.]+)-linux-${process.arch}\\.tar\\.xz`).exec(sums);
  if (!file || !newer(file[1], have[1]) || state.failed.includes(`Node.js ${file[1]}`)) return;
  log(`Updating Node.js: ${have[1]} → ${file[1]}`, `更新 Node.js：${have[1]} → ${file[1]}`);
  roomFor();
  const to = `node-${file[1]}`;
  unpack(await download(`${base}/${file[0]}`), sumOf(sums, file[0]), to, 1);
  // 先用沒有權限的帳號試一下，確定這台機器跑得動
  if (run(nodeBin(to), ["-p", "process.version"], existsSync(DATA) ? owner() : {}) !== file[1]) throw new Error(`Node.js ${file[1]}`);
  await change("node", to, `Node.js ${file[1]}`);
}

/** 安裝腳本用：換成某個資料夾裡的版本 */
async function install(src: string, noStart: boolean) {
  const v = String(JSON.parse(readFileSync(join(src, "package.json"), "utf8")).version), to = `app-${v}-${stamp()}`, dir = join(PREFIX, to);
  mkdirSync(dir, { recursive: true });
  for (const p of PARTS) if (existsSync(join(src, p))) cpSync(join(src, p), join(dir, p), { recursive: true });
  if (process.getuid?.() === 0) run("chown", ["-R", "root:root", dir]);
  run("chmod", ["-R", "u=rwX,go=rX", dir]);
  // 1.0.0 以前的裝法：app 是資料夾，不是連結
  const app = join(PREFIX, "app");
  if (existsSync(app) && !lstatSync(app).isSymbolicLink()) { renameSync(app, join(PREFIX, "app-before")); point("app", "app-before"); }
  if (noStart || !link("app")) {
    point("app", to);
    tidy();
    if (noStart) return true;
    start();
    return healthy();
  }
  return change("app", to, `v${v}`);
}

// ---------------------------------------------------------------- 開始
const args = process.argv.slice(2);
const other = existsSync(PID_FILE) ? Number(readFileSync(PID_FILE, "utf8")) : 0;
if (other && other !== process.pid) try { process.kill(other, 0); console.error(m("Another update is running. Try again in a few minutes", "另一個更新正在進行，過幾分鐘再試")); process.exit(1); } catch { /* 那個程序已經不在了 */ }
writeFileSync(PID_FILE, String(process.pid));
try {
  await resume();
  if (args[0] === "--install") {
    if (!(await install(resolve(args[1]), args.includes("--no-start")))) process.exitCode = 1;
  } else if (args[0] === "--now" || settings.AUTO_UPDATE === "1") {
    tidy();
    // 兩件事分開做：一個失敗（例如 GitHub 連不上）不擋另一個
    for (const step of [() => updateApp(args[0] === "--now"), updateNode]) await step().catch((e) => { console.error(`✗ ${e.message}`); process.exitCode = 1; });
  }
} catch (e: any) {
  console.error(`✗ ${e.message}`);
  process.exitCode = 1;
} finally { rmSync(PID_FILE, { force: true }); }
