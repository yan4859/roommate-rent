// 自動更新：真的跑 selfhost/update.mts，換真的伺服器和資料檔；只有 systemd 和下載的網站是假的。
//   node test/update.ts            五組同時跑，每組各自一個資料夾
//   node test/update.ts <組名>     只跑一組
// 情境：正常換版、新版壞掉、檔案不對、不該換的版本、換到一半斷電、換 Node.js。

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as tcp } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const GROUPS = ["choose", "broken", "power", "node", "backup"], group = process.argv[2];
if (!group) {
  const codes = await Promise.all(GROUPS.map((g) => new Promise<number>((done) => {
    const p = spawn(process.execPath, [process.argv[1], g]); let out = "";
    p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d)); p.on("close", (c) => { console.log(out.trimEnd()); done(c ?? 1); });
  })));
  process.exit(codes.some((c) => c) ? 1 : 0);
}

const ROOT = decodeURIComponent(new URL("..", import.meta.url).pathname);
const T = mkdtempSync(join(tmpdir(), "rr-update-")), at = (...p: string[]) => join(T, ...p);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let passed = 0, t0 = Date.now();
function check(name: string, ok: boolean, detail: unknown = "") {
  if (!ok) throw new Error(`✗ ${name} ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  passed++; console.log(`  ✓ ${name}${process.env.TIMES ? `（${((Date.now() - t0) / 1000).toFixed(1)} 秒）` : ""}`); t0 = Date.now();
}
const freePort = () => new Promise<number>((r) => { const s = tcp().listen(0, "127.0.0.1", () => { const p = (s.address() as any).port; s.close(() => r(p)); }); });

// ---------------------------------------------------------------- 假的 systemd：會把當掉的程式重開，跟真的一樣
const PORT = await freePort(), DATA = at("data", "rr.sqlite"), PREFIX = at("opt");
writeFileSync(at("calls"), "");
for (const d of ["bin", "data", "opt", "site", "src"]) mkdirSync(at(d));
writeFileSync(at("env"), `PORT=${PORT}\nHOST=127.0.0.1\nDATA=${DATA}\nBACKUP_DIR=off\nAUTO_UPDATE=1\n`);
writeFileSync(at("keep.mjs"), `import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
let c, over = false; const up = () => { c = spawn(${JSON.stringify(at("opt/node/bin/node"))}, [${JSON.stringify(at("opt/app/selfhost/server.ts"))}], { stdio: "ignore", env: { ...process.env, PORT: "${PORT}", HOST: "127.0.0.1", DATA: ${JSON.stringify(DATA)}, BACKUP_DIR: "off" } });
  c.on("error", () => {}); writeFileSync(${JSON.stringify(at("main.pid"))}, String(c.pid ?? 0)); c.on("close", () => { if (over) process.exit(0); writeFileSync(${JSON.stringify(at("main.pid"))}, "0"); setTimeout(up, 200); }); };
process.on("SIGTERM", () => { over = true; c.kill("SIGTERM"); setTimeout(() => { c.kill("SIGKILL"); process.exit(0); }, 3000); }); up();`);
writeFileSync(at("bin", "systemctl"), `#!${process.execPath}
const { spawn } = require("node:child_process"), fs = require("node:fs"), T = ${JSON.stringify(T)};
const read = (f) => { try { return Number(fs.readFileSync(T + "/" + f, "utf8")); } catch { return 0; } }, alive = (p) => { try { process.kill(p, 0); return p > 0; } catch { return false; } };
fs.appendFileSync(T + "/calls", process.argv[2] + "\\n");
(async () => {
  const k = read("keep.pid");
  if (process.argv[2] === "show") return console.log(read("main.pid"));
  if (process.argv[2] === "stop" && alive(k)) { process.kill(k, "SIGTERM"); while (alive(k)) await new Promise((r) => setTimeout(r, 30)); fs.writeFileSync(T + "/main.pid", "0"); }
  if (process.argv[2] === "start" && !alive(k)) { const p = spawn(process.execPath, [T + "/keep.mjs"], { detached: true, stdio: "ignore" }); p.unref(); fs.writeFileSync(T + "/keep.pid", String(p.pid)); }
})();`);
chmodSync(at("bin", "systemctl"), 0o755);
// macOS 的 sync 會等所有磁碟；這裡的「斷電」只是殺掉程序，寫到一半的內容還在，不需要它
writeFileSync(at("bin", "sync"), "#!/bin/sh\n"); chmodSync(at("bin", "sync"), 0o755);
const ctl = (c: string) => spawnSync(at("bin", "systemctl"), [c, "roommate-rent"]);
/** 斷電：更新程式和伺服器同時消失 */
const powerCut = () => { for (const f of ["keep.pid", "main.pid"]) try { const p = Number(readFileSync(at(f), "utf8")); if (p > 1) process.kill(p, "SIGKILL"); } catch { /* 已經不在 */ } };

// ---------------------------------------------------------------- 假的發行頁
type Rel = { tag_name: string; draft: boolean; prerelease: boolean; published_at: string; assets: { name: string; browser_download_url: string }[] };
let releases: Rel[] = [];
const site = createServer((q, r) => {
  if (q.url === "/releases") return void r.end(JSON.stringify(releases));
  const f = at("site", decodeURIComponent(q.url!.slice(1)));
  if (!existsSync(f)) return void r.writeHead(404).end();
  r.end(readFileSync(f));
});
const sitePort = await freePort(); await new Promise<void>((r) => site.listen(sitePort, "127.0.0.1", r));
const URL_ = `http://127.0.0.1:${sitePort}`, sha = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex");

const PARTS = ["src", "selfhost", "public", "migrations", "package.json", "LICENSE"];
/** 做一個版本：複製現在的程式，改版本號，再照需要改壞 */
function make(v: string, edit?: (dir: string) => void) {
  const dir = at("src", v);
  for (const p of PARTS) cpSync(join(ROOT, p), join(dir, p), { recursive: true });
  const put = (f: string, a: RegExp, b: string) => writeFileSync(join(dir, f), readFileSync(join(dir, f), "utf8").replace(a, b));
  put("package.json", /"version": "[^"]+"/, `"version": "${v}"`);
  put("public/app.js", /const VERSION = "[^"]+"/, `const VERSION = "${v}"`);
  edit?.(dir);
  return dir;
}
function publish(v: string, o: { days?: number; draft?: boolean; prerelease?: boolean; tamper?: boolean; edit?: (dir: string) => void } = {}) {
  const dir = make(v, o.edit), out = at("site", v), name = `roommate-rent-${v}.tar.gz`;
  spawnSync(join(dir, "selfhost", "pack.sh"), [out]);
  writeFileSync(join(out, "SHA256SUMS"), `${"0".repeat(64)}  roommate-rent-v${v}-pi-arm64.img.xz\n${sha(join(out, name))}  ${name}\n`);
  if (o.tamper) writeFileSync(join(out, name), Buffer.concat([readFileSync(join(out, name)), Buffer.from("x")]));
  releases.unshift({ tag_name: `v${v}`, draft: !!o.draft, prerelease: !!o.prerelease, published_at: new Date(Date.now() - (o.days ?? 3) * 86400_000).toISOString(),
    assets: [name, "SHA256SUMS"].map((n) => ({ name: n, browser_download_url: `${URL_}/${v}/${n}` })) });
}
const sql = (n: string, text: string) => (dir: string) => writeFileSync(join(dir, "migrations", n), text);
const crash = (dir: string) => { const f = join(dir, "selfhost", "server.ts"); writeFileSync(f, readFileSync(f, "utf8").replace("const server = createServer(", 'throw new Error("broken");\nconst server = createServer(')); };

// ---------------------------------------------------------------- 跑更新程式、看結果
const env = { ...process.env, PATH: `${at("bin")}:${process.env.PATH}`, PREFIX, ENV_FILE: at("env"), PID_FILE: at("update.pid"), RELEASES_URL: `${URL_}/releases`, NODE_DIST_URL: `${URL_}/dist`, RR_LANG: "en", HEALTH_SECONDS: "20", STEADY_MS: "1200" };
function update(...args: string[]) {
  return new Promise<{ code: number | null; out: string }>((done) => {
    const p = spawn(process.execPath, [join(ROOT, "selfhost", "update.mts"), ...args], { env }); let out = "";
    p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d)); p.on("close", (code) => done({ code, out }));
  });
}
const version = async () => /const VERSION = "([^"]+)"/.exec(await fetch(`http://127.0.0.1:${PORT}/app.js`).then((x) => x.text(), () => ""))?.[1];
const until = async (f: () => boolean | Promise<boolean>) => { for (let i = 0; i < 1500; i++) { if (await Promise.resolve().then(f).catch(() => false)) return true; await sleep(10); } return false; };
const st = () => JSON.parse(readFileSync(join(PREFIX, "update.json"), "utf8"));
const calls = () => (existsSync(at("calls")) ? readFileSync(at("calls"), "utf8").split("\n").filter((x) => x && x !== "show").length : 0);
const db = <R>(f: (d: DatabaseSync) => R) => { const d = new DatabaseSync(DATA, { readOnly: true }); try { return f(d); } finally { d.close(); } };
const tables = () => db((d) => d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'zz%' ORDER BY name").all().map((r: any) => r.name).join());
/** 帳有沒有變：除了每次請求都會動的紀錄以外，每張表的內容都算進來 */
const rows = () => db((d) => Object.fromEntries((d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'zz%' AND name NOT IN ('d1_migrations','sqlite_sequence','rate_limit','usage_day') ORDER BY name").all() as any[]).map(({ name }) => [name, JSON.stringify(d.prepare(`SELECT * FROM "${name}"`).all())])));
let last: Record<string, string> = {};
const books = () => { const x = rows(); if (process.env.KEEP) for (const k in x) if (last[k] && last[k] !== x[k]) console.log("變了", k, last[k].slice(0, 300), "\n  →", x[k].slice(0, 300)); last = x; return JSON.stringify(x); };
const dirs = () => readdirSync(PREFIX).filter((f) => /^(app|node)-|^\./.test(f)).length;
const leftovers = () => existsSync(DATA + ".before-update") || dirs() !== 2 || !!st().pending;

try {
  // Node.js：外面包一層，版本由資料夾名稱決定
  const fakeNode = (dir: string, v: string, ok = true) => { mkdirSync(join(dir, "bin"), { recursive: true }); writeFileSync(join(dir, "bin", "node"), `#!/bin/sh\n[ "$1" = -p ] && { echo ${v}; exit 0; }\n[ "$1" = -e ] && exec ${process.execPath} "$@"\n${ok ? `exec ${process.execPath} "$@"` : "exit 1"}\n`); chmodSync(join(dir, "bin", "node"), 0o755); };
  fakeNode(join(PREFIX, "node-v24.1.0"), "v24.1.0"); symlinkSync("node-v24.1.0", join(PREFIX, "node"));
  mkdirSync(at("site", "dist", "latest-v24.x"), { recursive: true });
  const dist = (v: string, ok = true) => {
    const top = `node-${v}-linux-${process.arch}`, f = `${top}.tar.xz`, dir = at("site", "dist", "latest-v24.x"); fakeNode(at("src", top), v, ok);
    spawnSync("tar", ["-cJf", join(dir, f), "-C", at("src"), top]); writeFileSync(join(dir, "SHASUMS256.txt"), `${sha(join(dir, f))}  ${f}\n`);
  };
  dist("v24.1.0");

  console.log(`\n${group}`);
  let r = await update("--install", make("1.0.0"));
  check("第一次安裝：跑起來了", r.code === 0 && await version() === "1.0.0", r.out);
  const token = ((await (await fetch(`http://127.0.0.1:${PORT}/api/demo`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"lang":"zh"}' })).json()) as any).token;
  check("建了一個有資料的家", typeof token === "string");
  // 試玩的家有一期剛好到期，伺服器啟動時的排程會結掉；先重開一次讓它結完，再記下帳
  ctl("stop"); ctl("start"); await until(async () => !!(await version())); await sleep(1000);
  const before = books();

  let n = calls();
  if (group === "choose") {
  publish("2.0.0"); publish("1.0.9", { draft: true }); publish("1.0.8", { prerelease: true }); publish("1.0.7", { days: 1 }); publish("0.9.0");
  r = await update();
  check("大版本、草稿、試用版、舊版、發行不到兩天的都不換，服務也沒有停過", r.code === 0 && await version() === "1.0.0" && calls() === n, r.out);
  publish("1.0.1", { tamper: true }); r = await update();
  check("檔案跟 SHA-256 對不上：不換，服務沒有停過", r.code === 1 && /SHA-256/.test(r.out) && await version() === "1.0.0" && calls() === n && dirs() === 2, r.out);
  writeFileSync(at("env"), readFileSync(at("env"), "utf8").replace("AUTO_UPDATE=1", "AUTO_UPDATE=0")); releases = []; publish("1.0.2", { edit: sql("9001_zz.sql", "CREATE TABLE zz1 (a INTEGER);") });
  r = await update(); check("關掉自動更新：不換", r.code === 0 && await version() === "1.0.0" && calls() === n, r.out);
  r = await update("--now"); check("關著也可以手動更新：換好、資料表也升級、帳沒變、沒有留下舊檔", r.code === 0 && await version() === "1.0.2" && tables() === "zz1" && books() === before && !leftovers(), r.out);
  writeFileSync(at("env"), readFileSync(at("env"), "utf8").replace("AUTO_UPDATE=0", "AUTO_UPDATE=1"));

  }

  if (group === "broken") {
  publish("1.0.2", { edit: sql("9001_zz.sql", "CREATE TABLE zz1 (a INTEGER);") });
  r = await update(); check("先正常更新一次", await version() === "1.0.2" && tables() === "zz1", r.out);
  publish("1.0.3", { edit: (d) => { sql("9002_zz.sql", "CREATE TABLE zz2 (a INTEGER); DELETE FROM chore_done;")(d); crash(d); } });
  r = await update();
  check("改了資料表才當掉：程式和資料一起換回來，帳沒變", await version() === "1.0.2" && tables() === "zz1" && books() === before && !leftovers(), r.out);
  n = calls(); r = await update(); check("記住這一版不能用，隔天不再試", st().failed.includes("v1.0.3") && calls() === n && r.code === 0, r.out);
  publish("1.0.4", { edit: sql("9002_zz.sql", "CREATE TABLE zz2 (a INTEGER); 這不是 SQL;") });
  r = await update(); check("資料表升級失敗：換回來", await version() === "1.0.2" && tables() === "zz1" && books() === before && !leftovers(), r.out);
  r = await update("--install", make("1.0.45", crash)); check("手動安裝壞掉的版本：一樣換回來，並回報失敗", r.code === 1 && await version() === "1.0.2" && books() === before && !leftovers(), r.out);
  publish("1.0.5", { edit: sql("9002_zz.sql", "CREATE TABLE zz2 (a INTEGER);") });
  r = await update(); check("修好的下一版：直接換過去", await version() === "1.0.5" && tables() === "zz1,zz2" && books() === before && !leftovers(), r.out);

  }

  if (group === "power") {
  const cutAt = async (when: () => boolean) => { const p = spawn(process.execPath, [join(ROOT, "selfhost", "update.mts")], { env, stdio: "ignore" }); const hit = await until(when); p.kill("SIGKILL"); powerCut(); await sleep(200); return hit; };
  const target = () => readlinkSync(join(PREFIX, "app"));
  publish("1.0.6", { edit: sql("9003_zz.sql", "CREATE TABLE zz3 (a INTEGER);") });
  let hit = await cutAt(() => target().startsWith("app-1.0.6-")); ctl("start"); r = await update();
  check("好的新版，剛換完就斷電：開機後接著完成", hit && await version() === "1.0.6" && tables() === "zz3" && books() === before && !leftovers(), r.out);
  publish("1.0.10", { edit: (d) => { sql("9004_zz.sql", "CREATE TABLE zz4 (a INTEGER);")(d); crash(d); } });
  hit = await cutAt(() => target().startsWith("app-1.0.10-") && existsSync(DATA + ".before-update")); ctl("start"); r = await update();
  check("壞的新版，剛換完就斷電：開機後換回來", hit && await version() === "1.0.6" && tables() === "zz3" && books() === before && !leftovers() && st().failed.includes("v1.0.10"), r.out);
  publish("1.0.11");
  hit = await cutAt(() => existsSync(DATA + ".before-update.tmp") || existsSync(DATA + ".before-update")); ctl("start"); await until(async () => !!(await version()));
  check("還沒換就斷電：開機後是原本的版本", hit && await version() === "1.0.6" && books() === before);
  r = await update(); check("下一次檢查再換一次就好", await version() === "1.0.11" && books() === before && !leftovers(), r.out);
  // 換回來的途中斷電：資料還原到哪一步都一樣，照著記錄再做一次
  const good = target(); publish("1.0.12", { edit: (d) => { sql("9004_zz.sql", "CREATE TABLE zz4 (a INTEGER);")(d); crash(d); } });
  hit = await cutAt(() => { try { return st().pending?.bad === true; } catch { return false; } }); ctl("start"); r = await update();
  check("換回來的途中斷電：開機後還是換得回來", hit && target() === good && await version() === "1.0.11" && tables() === "zz3" && books() === before && !leftovers(), r.out);

  }

  if (group === "node") {
  dist("v24.2.0"); r = await update();
  check("換成同一個大版本的新版 Node.js", readlinkSync(join(PREFIX, "node")) === "node-v24.2.0" && await version() === "1.0.0" && books() === before && !leftovers(), r.out);
  dist("v24.3.0", false); r = await update();
  check("新的 Node.js 跑不動伺服器：換回來，以後不再試", readlinkSync(join(PREFIX, "node")) === "node-v24.2.0" && await version() === "1.0.0" && st().failed.includes("Node.js v24.3.0") && !leftovers(), r.out);
  rmSync(at("site", "dist"), { recursive: true }); publish("1.0.13"); r = await update();
  check("Node.js 的網站連不上，不影響更新合租帳本", r.code === 1 && await version() === "1.0.13" && !leftovers(), r.out);

  writeFileSync(at("update.pid"), String(process.pid)); r = await update("--now");
  check("兩個更新不會同時跑", r.code === 1 && /Another update/.test(r.out), r.out);
  check("打包的檔案清單和更新程式裡的一樣", readFileSync(join(ROOT, "selfhost", "pack.sh"), "utf8").includes(PARTS.join(" ")) && readFileSync(join(ROOT, "selfhost", "update.mts"), "utf8").includes(JSON.stringify(PARTS).replaceAll(",", ", ")));
  }

  if (group === "backup") {   // 每日備份：伺服器一開就檢查一次
  const p2 = await freePort(), dir = at("bk"), boot = async (f: () => Promise<unknown>) => {
    const p = spawn(process.execPath, [join(ROOT, "selfhost", "server.ts")], { env: { ...process.env, PORT: String(p2), HOST: "127.0.0.1", DATA: at("data", "b.sqlite"), BACKUP_DIR: dir }, stdio: "ignore" });
    await until(async () => (await fetch(`http://127.0.0.1:${p2}/api/usage`)).ok); await f(); p.kill("SIGTERM"); await new Promise((r) => p.on("close", r)); };
  const files = () => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".sqlite")) : []);
  await boot(async () => { await sleep(300); check("還沒有家：不做空的備份", files().length === 0, files());
    await fetch(`http://127.0.0.1:${p2}/api/demo`, { method: "POST", body: "{}" }); });
  await boot(() => until(() => files().length > 0));
  const n = files().map((f) => { const d = new DatabaseSync(join(dir, f), { readOnly: true }); try { return (d.prepare("SELECT COUNT(*) AS n FROM house").get() as any).n; } finally { d.close(); } });
  check("有家以後：自動備份一份，裡面有那個家", n.join() === "1", n);
  }

  const home = (await (await fetch(`http://127.0.0.1:${PORT}/api/h/${token}/overview`)).json()) as any;
  check("最後那個家還打得開", !!home.house?.name, home);
  console.log(`✓ ${group}：${passed} 項通過`);
} finally {
  ctl("stop"); powerCut(); site.close();
  if (process.env.KEEP) console.log(T); else rmSync(T, { recursive: true, force: true });
}
