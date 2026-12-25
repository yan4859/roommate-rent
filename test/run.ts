// 用算得出答案的範例驗證整套規則和 API。
//
//   npm test
//
// 範例：總租金 12,000；A 房間 4,000、B 房間 6,000、公共 2,000；
// 兩件家事各「15 天一次、23 分」，9 月 30 天 → G = 92，每分價 = 2000 ÷ 92 = 21.74 元。
// 月初每人照固定的錢繳（A 5,000、B 7,000）；月底少做的人付給多做的人。

import { readFileSync, readdirSync } from "node:fs";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { AppError, Db } from "../src/db.ts";
import * as H from "../src/house.ts";
import { cron, handle } from "../src/index.ts";
import * as R from "../src/rules.ts";
import { epoch, stamp } from "../src/time.ts";
import * as B from "../src/books.ts";
import * as M from "../src/mess.ts";
import * as U from "../src/people.ts";
import { toEnglish } from "../src/i18n.ts";
const BOOKS = B;   // 測試裡 B 常常是室友阿博的編號

const TZ = "Asia/Taipei";
const NOW = epoch(TZ, 2026, 12, 22, 22, 0, 0);    // 測試裡的「現在」

let passed = 0;
function check(name: string, cond: boolean, detail = "") {
  if (!cond) throw new Error(`✗ ${name} ${detail}`);
  passed++;
  console.log(`  ✓ ${name}`);
}

// 兩種跑法：預設用 Miniflare（跟 Cloudflare 一樣的 D1）；BACKEND=node 用自己架時的 node:sqlite，證明兩邊跑的是同一套規則
const NODE = process.env.BACKEND === "node";
const MIG = decodeURIComponent(new URL("../migrations/", import.meta.url).pathname);
let mf: Miniflare | null = null;
let d1: D1Database;
if (NODE) {
  const { LocalD1, asD1 } = await import("../selfhost/d1.ts");
  const local = new LocalD1(":memory:");
  local.migrate(MIG);
  d1 = asD1(local);
} else {
  mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: "export default {}", d1Databases: ["DB"] }));
  d1 = await mf.getD1Database("DB") as unknown as D1Database;
  // 照 wrangler 的方式套用 migration：一句一句執行（觸發程序的 BEGIN…END 裡也有分號）
  for (const file of readdirSync(MIG).filter((f) => f.endsWith(".sql")).sort()) {
    const lines = readFileSync(MIG + file, "utf8").split("\n");
    let buf = "", inTrigger = false;
    for (const raw of lines) {
      const line = raw.replace(/--.*$/, "");
      if (!line.trim()) continue;
      buf += line + "\n";
      if (/^\s*CREATE TRIGGER/i.test(line)) inTrigger = true;
      if ((inTrigger && /^\s*END;\s*$/i.test(line)) || (!inTrigger && /;\s*$/.test(line))) {
        await d1.prepare(buf).run();
        buf = ""; inTrigger = false;
      }
    }
  }
}
console.log(`資料庫：${NODE ? "node:sqlite（自己架）" : "Miniflare D1（Cloudflare）"}`);
const env: H.Env = { DB: d1 };
const db = new Db(d1);

let seq = 0;
const day = (d: string, hh = 12) => { const [y, m, dd] = d.split("-").map(Number); return epoch(TZ, y, m, dd, hh); };

/** 直接寫資料表建一個家：n 個人各一間房（各 1,000）、總租金 6,000 ＋ n × 1,000；兩件家事各每天 1 分 */
async function makeHouse(label: string, from = "2026-09-01", n = 4, pd = 1) {
  const token = `test${String(++seq).padStart(4, "0")}xxxxxxxxxxxx`;
  const t0 = day(from, 0);
  const hid = (await db.first<{ house_id: number }>(
    `INSERT INTO house (token, name, total_rent, start_month, tz, created_at, last_active_at, ledger_from)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING house_id`, token, label, 6000 + n * 1000, from.slice(0, 7), TZ, t0, NOW, from))!.house_id;
  await db.run(`INSERT INTO house_rev (house_id, from_day, total_rent, period_day, changed_at) VALUES (?, ?, ?, ?, ?)`, hid, from, 6000 + n * 1000, pd, t0);
  const ids: number[] = [];
  for (let i = 0; i < n; i++) {
    const nm = "ABCDEFGH"[i];
    const m = (await db.first<{ member_id: number }>(`INSERT INTO member (house_id, name, move_in) VALUES (?, ?, ?) RETURNING member_id`, hid, nm, from))!.member_id;
    const sp = (await db.first<{ space_id: number }>(`INSERT INTO space (house_id, name, kind, ping, owner_id, private_rent)
      VALUES (?, ?, 'private', 4, ?, 1000) RETURNING space_id`, hid, nm + "房", m))!.space_id;
    await db.run(`INSERT INTO space_rev (space_id, from_day, private_rent) VALUES (?, ?, 1000)`, sp, from);
    await db.run(`INSERT INTO tenancy (member_id, space_id, from_day) VALUES (?, ?, ?)`, m, sp, from);
    ids.push(m);
  }
  await db.run(`UPDATE house SET owner_id = ?, collector_id = ? WHERE house_id = ?`, ids[0], ids[0], hid);
  const ch: number[] = [];
  for (const nm of ["拖地", "倒垃圾"]) {
    const c = (await db.first<{ chore_type_id: number }>(`INSERT INTO chore_type (house_id, name, interval_days, full_points, active_from)
      VALUES (?, ?, 1, 1, ?) RETURNING chore_type_id`, hid, nm, t0))!.chore_type_id;
    await db.run(`INSERT INTO chore_rev (chore_type_id, from_day, full_points, interval_days) VALUES (?, ?, 1, 1)`, c, from);
    ch.push(c);
  }
  const h = (await db.first<B.HouseRow>(`SELECT * FROM house WHERE house_id = ?`, hid))!;
  return { h, ids, ch };
}
const reload = async (h: B.HouseRow) => (await db.first<B.HouseRow>(`SELECT * FROM house WHERE house_id = ?`, h.house_id))!;
const done = (h: R.House, chore: number, member: number, d: string, now = day(d, 23)) =>
  R.completeChore(db, h, chore, member, now, { doneAt: day(d, 20) });
async function bill(h: B.HouseRow, start: string) {
  const rows = await db.all<Record<string, any>>(`SELECT b.*, m.name FROM bill_line b JOIN period p ON p.period_id = b.period_id
    JOIN member m ON m.member_id = b.member_id WHERE p.house_id = ? AND p.start_day = ? ORDER BY b.member_id`, h.house_id, start);
  return Object.fromEntries(rows.map((r) => [r.name, r]));
}
const me = (id: number, name = "") => ({ member_id: id, name, move_in: "2000-01-01", move_out: null });

async function expectError(fn: () => Promise<unknown>, code: number, name: string) {
  try { await fn(); } catch (e) {
    if (e instanceof AppError) { check(name, e.code === code, `（錯誤碼 ${e.code}：${e.message}）`); return; }
    throw e;
  }
  throw new Error(`✗ ${name}：應該要失敗卻成功了`);
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------- 一～六：每天的帳

async function testPeriodSettle() {
  console.log("一、一期結束自動結算、開出下一期的帳單（基本例子）");
  const { h, ids: [a, b, c, d], ch } = await makeHouse("基本例子");
  await B.ensure(db, h, day("2026-09-01"));
  check("建家當天還不開帳單（當天加入的室友都要算進第一張）", Object.keys(await bill(h, "2026-09-01")).length === 0);
  await B.ensure(db, h, day("2026-09-02"));
  let bl = await bill(h, "2026-09-01");
  check(`第一期 9 月的帳單：每人預繳 ${bl.A?.base}（房間 1,000 ＋ 公共 6,000 ÷ 4）`, ["A", "B", "C", "D"].every((n) => bl[n]?.base === 2500 && bl[n].total === 2500));
  await done(h, ch[1], a, "2026-09-30");   // A 30 分
  await done(h, ch[0], b, "2026-09-15");   // B 15 分
  await done(h, ch[0], c, "2026-09-20");   // C 5 分；拖地 9/21～9/30 沒人做
  // 評分期 48 小時過了才定分；10/3 打開網頁 → 9 月自動結算
  const t = day("2026-10-03");
  await R.finalizeDue(db, h, t);
  await B.ensure(db, h, t);
  bl = await bill(h, "2026-10-01");
  check(`10 月帳單的第一層：A ${bl.A.layer1}、B ${bl.B.layer1}、C ${bl.C.layer1}、D ${bl.D.layer1}`,
    bl.A.layer1 === -1500 && bl.B.layer1 === 0 && bl.C.layer1 === 1000 && bl.D.layer1 === 1500);
  check(`10 月要繳：A ${bl.A.total}、D ${bl.D.total}（基本房租 2,500 ＋ 調整）`, bl.A.total === 1000 && bl.D.total === 4000 && bl.A.base === 2500);
  const dA = JSON.parse((await db.first<{ detail: string }>(`SELECT detail FROM bill_line WHERE member_id = ? AND period_id = (SELECT MAX(period_id) FROM bill_line WHERE member_id = ?)`, a, a))!.detail);
  check(`帳單明細：每分 ${dA.price} 元、A 該做 ${dA.owe_points} 分、做了 ${dA.done_points} 分`, dA.price === 100 && dA.owe_points === 15 && dA.done_points === 30);
  const p9 = await db.first<{ fund_after: number; settled_at: number }>(`SELECT fund_after, settled_at FROM period WHERE house_id = ? AND start_day = '2026-09-01'`, h.house_id);
  check(`9 月結算後基金 ${p9!.fund_after} 元（那 10 分的價值）`, p9!.fund_after === 1000);
  await expectError(() => db.run(`UPDATE bill_line SET total = 0 WHERE member_id = ?`, a), 50907, "帳單金額不能改");
  await expectError(() => db.run(`UPDATE period SET fund_after = 0 WHERE house_id = ? AND start_day = '2026-09-01'`, h.house_id), 50903, "結算過的期不能改");
  await expectError(() => done(h, ch[0], d, "2026-09-25", t), 50905, "結算過的期不能補登家事");

  // 10 月 D 去拖地：拿走 9 月累積的 10 分（用 9 月的價）＋ 10/1～10/5
  await done(h, ch[0], d, "2026-10-05");
  const t2 = day("2026-11-02");
  await R.finalizeDue(db, h, t2);
  await B.ensure(db, h, t2);
  bl = await bill(h, "2026-11-01");
  const oct = 6000 / 62;   // 10 月：公共租金 6,000 ÷ 這期產出 62 分
  check(`11 月帳單：D 拿到 9 月那 10 分的錢 1,000 ＋ 10 月 5 分，第一層 ${bl.D.layer1}`, Math.abs(bl.D.layer1 - Math.round(31 * 2 * oct / 4 - 1000 - 5 * oct)) <= 1);
  const ov = await B.snapshot(db, await reload(h), t2);
  check(`帳單分頁的這期價格：公共租金 ${Math.round(ov.today.period_rent)} ÷ 產出 ${ov.today.period_points} 分 = ${ov.today.price}`,
    Math.round(ov.today.period_rent) === 6000 && ov.today.period_points === 60 && Math.abs((ov.today.price ?? 0) - 100) < 1e-6);
  check(`基金現在 ${ov.fund} 元（10/6 以後的拖地沒人做）`, ov.fund > 0 && ov.period?.start === "2026-11-01");
}

async function testPendingCarry() {
  console.log("二、期末還在評分的紀錄，定分後併進下一次結算（用原本那幾天的價）");
  const { h, ids: [a, b], ch } = await makeHouse("評分跨期", "2026-09-01", 2);
  await B.ensure(db, h, day("2026-09-01"));
  await done(h, ch[0], a, "2026-09-30", day("2026-09-30", 21));
  await B.ensure(db, h, day("2026-10-01", 9));   // 10/1 早上：A 那筆還在評分
  let bl = await bill(h, "2026-10-01");
  check(`9 月結算時 A 那筆還在評分，不算：A 第一層 ${bl.A.layer1}（只有該做的份 30 分 × 100 元）`, bl.A.layer1 === 3000);
  await R.rateChore(db, h, (await db.first<{ done_id: number }>(`SELECT done_id FROM chore_done WHERE member_id = ?`, a))!.done_id, b, 0.7, null, day("2026-10-01", 10));
  await B.ensure(db, h, day("2026-11-01"));
  bl = await bill(h, "2026-11-01");
  // 9 月：2 人、公共 6,000、每天 2 分 → 每分 100 元；A 拖地 30 天評 7 成 = 21 分 = 2,100 元
  check(`10 月結算時併進來：A 第一層 ${bl.A.layer1}（10 月該做的 ${Math.round(31 * 2 / 2 * 6000 / 31 / 2)} − 9 月那筆 2,100）`,
    bl.A.layer1 === Math.round(31 * 6000 / 31 / 2) - 2100);
  const left = await B.snapshot(db, await reload(h), day("2026-11-01"));
  check("打折留下的 9 分還在拖地上，下一個做的人會拿到", (left.accrued.get(ch[0]) ?? 0) > 9);
}

async function testPeople() {
  console.log("三、不在家、客人、通知期、代收人、標記付款");
  const { h, ids: [a, b, c, d], ch } = await makeHouse("住戶", "2026-12-01");
  const t = day("2026-12-05");
  await B.ensure(db, h, t);
  await U.setAbsence(db, h, me(b), { days: ["2026-12-06", "2026-12-07"] }, t);
  await expectError(() => done(h, ch[0], b, "2026-12-06", day("2026-12-06", 22)), 50114, "登記不在家的那天不能登記自己做家事");
  await done(h, ch[0], c, "2026-12-08", day("2026-12-08", 22));
  await expectError(() => U.setAbsence(db, h, me(c), { day: "2026-12-08" }, day("2026-12-09")), 51205, "做了家事的那天不能登記不在家");
  await U.addGuest(db, h, me(b), { host_id: a, day: "2026-12-10" }, t);
  let s = await B.snapshot(db, h, day("2026-12-11"));
  const d6 = s.led.days.get("2026-12-06")!.share.get(ch[0])!, d10 = s.led.days.get("2026-12-10")!.share.get(ch[0])!;
  check(`B 不在家那天負責 ${(d6.get(b)! * 100).toFixed(1)}%；A 的客人過夜那天 A 負責 ${(d10.get(a)! * 100).toFixed(0)}%`,
    Math.abs(d6.get(b)! - 0.1 / 3.1) < 1e-9 && Math.abs(d10.get(a)! - 0.4) < 1e-9);
  const g = await db.first<{ guest_id: number }>(`SELECT guest_id FROM guest WHERE host_id = ?`, a);
  await U.removeGuest(db, h, me(a), g!.guest_id, t);
  s = await B.snapshot(db, h, day("2026-12-11"));
  check("A 否認別人替他登記的客人 → 那天照 4 人分，紀錄還在", Math.abs(s.led.days.get("2026-12-10")!.share.get(ch[0])!.get(a)! - 0.25) < 1e-9
    && !!(await db.first(`SELECT 1 AS x FROM guest WHERE guest_id = ? AND denied_at IS NOT NULL`, g!.guest_id)));

  // D 12/27 才講 12/31 住完（1/1 搬走）：通知期 30 天 → 1/1～1/26 的房間租金
  const r = await U.announceMoveOut(db, h, me(d), { day: "2027-01-01" }, day("2026-12-27"));
  check(`D 告知搬走：通知期到 ${r.notice_end}（不含）`, r.notice_end === "2027-01-27");
  await expectError(() => U.announceMoveOut(db, h, me(a), { day: "2027-01-01" }, t), 50804, "主人搬走前要先轉給別人");
  await B.ensure(db, h, day("2027-01-02"));
  const bl = await bill(h, "2027-01-01");
  check(`1 月帳單 D 不住了：通知期房租 ${bl.D.base}（1,000 × 26 ÷ 31）＋ 12 月調整，用現金或請客`, Math.abs(bl.D.base - 1000 * 26 / 31) < 1 && bl.D.cash === 1);
  check(`其他三人 1 月照住的人算：A 預繳 ${bl.A.base}`, Math.abs(bl.A.base - (1000 + (6000 + 1000 - 1000 * 26 / 31) / 3)) < 1);

  // 代收人交接：B 按「已收到」才算
  await expectError(() => U.handOverCollector(db, h, me(b), { to: c }, t), 51232, "只有現在的代收人能交接");
  await U.handOverCollector(db, h, me(a), { to: b }, t);
  check("A 交接給 B：B 還沒按「已收到」，代收人還是 A", (await reload(h)).collector_id === a);
  await U.handOverCollector(db, h, me(b), { accept: true }, t);
  check("B 按「已收到」→ 代收人是 B", (await reload(h)).collector_id === b);
  const pid = (await db.first<{ period_id: number }>(`SELECT period_id FROM period WHERE house_id = ? AND start_day = '2027-01-01'`, h.house_id))!.period_id;
  await expectError(() => U.markBill(db, h, me(c), pid, a, "transfer", t), 50603, "別人的帳單只有代收人能標");
  await U.markBill(db, h, me(b), pid, a, "transfer", t);
  await expectError(() => U.markBill(db, h, me(a), pid, a, "cash", t), 50602, "標過的不能再標");
}

/** 直接從 day 起改使用量計價和保底（真的要改是大家同意後寫入） */
async function setSetting(db: Db, h: { house_id: number }, day: string, usage: boolean, floor: number, now: number) {
  await db.batch([
    db.prep(`INSERT INTO house_rev (house_id, from_day, total_rent, period_day, notice_days, usage_enabled, floor_ratio, private_price, changed_at)
      SELECT * FROM (SELECT house_id, ?, total_rent, period_day, notice_days, usage_enabled, floor_ratio, private_price, ? FROM house_rev
        WHERE house_id = ? AND from_day <= ? ORDER BY from_day DESC LIMIT 1) WHERE 1 ON CONFLICT (house_id, from_day) DO NOTHING`, day, now, h.house_id, day),
    db.prep(`UPDATE house_rev SET usage_enabled = ?, floor_ratio = ?, changed_at = ? WHERE house_id = ? AND from_day >= ?`, usage ? 1 : 0, floor, now, h.house_id, day),
  ]);
}

async function testRetireRefund() {
  console.log("四、停用家事：基金裡它的錢照當初每個人付的退");
  const { h, ids: [a], ch } = await makeHouse("停用", "2026-09-01", 2);
  for (let i = 1; i <= 30; i++) await db.run(`INSERT INTO absence (member_id, day, created_at) VALUES (?, ?, 0)`, a, `2026-09-${String(i).padStart(2, "0")}`);
  await B.ensure(db, h, day("2026-09-01"));
  await B.ensure(db, h, day("2026-10-01"));
  // 9 月：拖地、倒垃圾都沒人做。A 整月不在家（人頭 0.1），B 付了大部分
  const p = await bill(h, "2026-10-01");
  await db.run(`UPDATE chore_type SET active_to = ? WHERE chore_type_id = ?`, day("2026-10-02", 0), ch[0]);
  await B.ensure(db, h, day("2026-11-01"));
  const q = await bill(h, "2026-11-01");
  const half = (x: number) => Math.round(x / 2);
  const oct1 = 6000 / 32 * 0.5;   // 10/1 拖地 1 分 × 10 月的每分價（6,000 ÷ 這期 32 分：10/1 兩件、之後只剩倒垃圾）× 各一半
  check(`9 月 A 付 ${p.A.layer1}、B 付 ${p.B.layer1}；停用拖地後退 A ${q.A.refund}、B ${q.B.refund}（約各自付的一半＋10/1 那天）`,
    Math.abs(q.A.refund - half(p.A.layer1) - oct1) <= 2 && Math.abs(q.B.refund - half(p.B.layer1) - oct1) <= 2 && q.B.refund > q.A.refund * 5);
}

async function testConcurrency() {
  console.log("五、兩人同時登記同一件家事");
  const { h, ids: [a, b], ch } = await makeHouse("並行", "2026-12-18", 2);
  const t = day("2026-12-22");
  const rs = await Promise.all([a, b].map((m) => R.completeChore(db, h, ch[0], m, t)));
  const s = await B.snapshot(db, h, t);
  const pts = rs.map((r) => s.recPoints.get(r.done_id) ?? 0).sort((x, y) => x - y);
  check(`兩筆都寫進去，分數 ${pts[1].toFixed(2)} 和 ${pts[0].toFixed(2)}（第二筆 0）`, pts[0] === 0 && pts[1] === 5);
}

// ---------------------------------------------------------------- 七～十：公開版

const api = async (method: string, path: string, body?: unknown, now = NOW, ip = "1.2.3.4", code?: string, e: H.Env = env) => {
  const headers: Record<string, string> = { "content-type": "application/json", "cf-connecting-ip": ip };
  if (code) headers["x-member-code"] = code;
  const r = await handle(new Request(`https://test.local${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  }), e, now);
  const text = await r.text();
  let data: any = {};
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data };
};

const NEW_HOUSE = {
  name: "測試公寓", total_rent: 12000, start_month: "2026-11", me: "阿安",
  rooms: [{ name: "阿安的房間", rent: 4000, mine: true }, { name: "阿博的房間", rent: 6000, ping: 6 }],
  commons: [{ name: "客廳", ping: 8 }],
};

/** 室友用家的代碼進來、看過設定、選空房申請加入；回傳他的個人代碼（還要大家同意才生效） */
async function join(tok: string, name: string, room: string, moveIn: string, now = NOW, ip = "1.2.3.4") {
  const o = (await api("GET", `/api/h/${tok}/overview`, undefined, now)).data;
  const sp = o.spaces.find((s: any) => s.name === room);
  return api("POST", `/api/h/${tok}/join`, { name, space_id: sp?.space_id, move_in: moveIn, agree: true, settings_rev: o.house.settings_rev }, now, ip);
}
/** 打開網頁：一期剛結束時伺服器先結算、回「再問一次」，網頁會自動接著問 */
const overview = async (tok: string, now = NOW, e: H.Env = env) => {
  for (let i = 0; i < 100; i++) {
    const r = await handle(new Request(`https://test.local/api/h/${tok}/overview`), e, now), d = await r.json() as any;
    if (!d.again) return d;
  }
  throw new Error("一直叫網頁再問一次");
};
const openOf = (o: any, kind: string) => o.proposals.find((p: any) => p.kind === kind && p.status === "open");

let AN = "", BO = "";   // 測試公寓兩個人的個人代碼

async function testHouseLinks() {
  console.log("七、建立家、兩組代碼、新室友申請加入、家與家之間互相看不到");
  const r = await api("POST", "/api/houses", NEW_HOUSE);
  check(`建立一個家：家的代碼 ${String(r.data.token).slice(0, 4)}…（${String(r.data.token).length} 碼）、阿安的個人代碼（${String(r.data.code).length} 碼）`,
    r.status === 201 && /^[0-9A-Z]{16}$/.test(r.data.token) && /^[0-9A-Z]{12}$/.test(r.data.code));
  const tok = r.data.token;
  AN = r.data.code;
  let o = await overview(tok);
  check(`建的人就是主人；2 間房、阿博的房間是空房、預設 ${o.chores.length} 件家事`,
    o.members.length === 1 && o.house.owner_id === r.data.member_id && o.spaces.filter((s: any) => s.kind === "private" && !s.owner_id).length === 1);
  check("打錯連結 → 404", (await api("GET", `/api/h/notarealtoken1234567/overview`)).status === 404);
  const typed = tok.toLowerCase().replace(/(.{4})/g, "$1-").replace(/-$/, "").replace(/0/g, "o");
  check(`手打家的代碼：小寫、加連字號、0 打成 o 都認得（${typed}）`, (await api("GET", `/api/h/${typed}/overview`)).status === 200);

  // 阿博申請加入
  const stale = await api("POST", `/api/h/${tok}/join`, { name: "阿博", space_id: o.spaces[1].space_id, move_in: "2026-12-22", agree: true, settings_rev: 99 });
  check("申請加入時看的設定不是最新的 → 要重新看", stale.data.code === 50832);
  const noAgree = await api("POST", `/api/h/${tok}/join`, { name: "阿博", space_id: o.spaces[1].space_id, move_in: "2026-12-22", settings_rev: 0 });
  check("沒勾「看過所有設定、同意」不能申請", noAgree.data.code === 50831);
  const past = await join(tok, "阿博", "阿博的房間", "2026-12-01");
  check("入住日不能選過去（過去的帳不能補）", past.data.code === 50031);
  const j = await join(tok, "阿博", "阿博的房間", "2026-12-22");
  BO = j.data.code;
  check("阿博申請加入，馬上拿到個人代碼", j.status === 201 && /^[0-9A-Z]{12}$/.test(BO));
  const early = await api("POST", `/api/h/${tok}/login`, { code: BO });
  check("大家還沒同意前，阿博的代碼不能用", early.status === 401 && early.data.code === 51004);
  o = await overview(tok);
  const jp = openOf(o, "join");
  check("阿安在網頁上看到阿博的申請，在等阿安同意", jp && jp.data.name === "阿博" && same(jp.waiting, [o.members[0].member_id]));
  const v = await api("POST", `/api/h/${tok}/proposals/${jp.proposal_id}/vote`, { approve: true }, NOW, "1.2.3.4", AN);
  o = await overview(tok);
  check(`阿安同意 → 阿博住進阿博的房間，公共租金 ${o.house.public_rent}`, v.data.status === "applied" && o.members.length === 2 && o.house.public_rent === 2000);
  const lg = await api("POST", `/api/h/${tok}/login`, { code: BO.toLowerCase().replace(/(.{4})/g, "$1 ") });
  check("阿博用代碼登入（小寫、有空格也可以）", lg.status === 200 && lg.data.name === "阿博");

  const an = o.members[0].member_id, bo = o.members[1].member_id, dish = o.chores.find((c: any) => c.name === "拖地").chore_type_id;
  const noCode = await api("POST", `/api/h/${tok}/chores/${dish}/done`, {});
  check("沒帶個人代碼不能登記家事", noCode.status === 401 && noCode.data.code === 51001);
  const d0 = await api("POST", `/api/h/${tok}/chores/${dish}/done`, {}, NOW, "1.2.3.4", AN);
  check(`剛建立的家，家事從建家那天開始累積：當天拖地拿 ${d0.data.points} 分（一天份，不會拿走月初到現在的）`, d0.status === 200 && d0.data.points === 0.625);
  const d = await api("POST", `/api/h/${tok}/chores/${dish}/done`, { member_id: bo }, NOW + 2 * 86400, "1.2.3.4", AN);
  check(`兩天後阿安再拖一次地，拿到 ${Number(d.data.points).toFixed(2)} 分（4 天一次、滿分 2.5；送 member_id 冒充阿博也沒用）`,
    d.status === 200 && Math.abs(d.data.points - 1.25) < 1e-6
    && (await db.first<{ member_id: number }>(`SELECT member_id FROM chore_done WHERE done_id = ?`, d.data.done_id))!.member_id === an);
  const self = await api("POST", `/api/h/${tok}/done/${d.data.done_id}/rate`, { level: 1 }, NOW + 2 * 86400, "1.2.3.4", AN);
  check("不能評自己做的家事", self.data.code === 50203);

  // 另一個家拿不到這個家的東西
  const oth = (await api("POST", "/api/houses", { ...NEW_HOUSE, name: "隔壁", me: "鄰居" })).data;
  const x0 = await api("POST", `/api/h/${oth.token}/chores/${dish}/done`, {}, NOW, "1.2.3.4", AN);
  check("阿安的代碼在隔壁家不能用", x0.status === 401);
  const x1 = await api("POST", `/api/h/${oth.token}/done/${d.data.done_id}/rate`, { level: 0 }, NOW + 2 * 86400, "1.2.3.4", oth.code);
  check("隔壁家的人不能評這個家的家事", x1.status === 400 && x1.data.code === 50201);
  const x2 = await api("POST", `/api/h/${oth.token}/chores/${dish}/done`, {}, NOW, "1.2.3.4", oth.code);
  check("隔壁家的人不能登記這個家的家事", x2.status === 400 && x2.data.code === 50101);

  const rv = await api("POST", `/api/h/${tok}/done/${d.data.done_id}/rate`, { level: 1 }, NOW + 2 * 86400, "1.2.3.4", BO);
  const ob = (await overview(tok, NOW + 2 * 86400)).books;
  check(`阿博評滿分後，第一張帳單兩人都有（建家隔天才開）；這一期（${ob.period.start}～${ob.period.end}）的估算：${ob.live.map((l: any) => `${l.member_id === an ? "阿安" : "阿博"} ${l.adjust}`).join("、")}`,
    rv.status === 200 && ob.live.length === 2 && ob.bills.length === 2);   // 阿博建家當天加入：第一張帳單就有他

  const bad = await api("POST", "/api/houses", { ...NEW_HOUSE, rooms: [{ name: "甲", rent: 13000, mine: true }] });
  check(`房租超過總租金會被擋：「${bad.data.error}」`, bad.status === 400 && bad.data.code === 50008);
  const dup = await api("POST", "/api/houses", { ...NEW_HOUSE, rooms: [{ name: "甲", rent: 1, mine: true }, { name: "甲", rent: 1 }] });
  check("房間名稱不能重複", dup.status === 400 && dup.data.code === 50027);
  const none = await api("POST", "/api/houses", { ...NEW_HOUSE, rooms: [{ name: "甲", rent: 1 }] });
  check("建家的人要選自己住哪間", none.data.code === 50045);
  return tok;
}

/** 主人送出改動，其他人都同意 */
async function change(tok: string, ops: unknown[], owner: string, others: string[], now = NOW) {
  const p = await api("POST", `/api/h/${tok}/proposals`, { ops }, now, "1.2.3.4", owner);
  if (p.status !== 201) return p;
  let last = p;
  for (const c of others) last = await api("POST", `/api/h/${tok}/proposals/${p.data.proposal_id}/vote`, { approve: true }, now, "1.2.3.4", c);
  return { status: last.status, data: { ...last.data, proposal_id: p.data.proposal_id } };
}

async function testAddMemberAndSettle(tok: string) {
  console.log("八、主人加一間房、新室友加入、一期結束自動結算");
  let o = await overview(tok);
  const add = await change(tok, [{ op: "space_add", name: "小房間", kind: "private", ping: 3, private_rent: 3000 }], AN, [BO]);
  check("主人加一間空房（租金 3,000），阿博同意後生效", add.data.status === "applied" && (await overview(tok)).spaces.some((s: any) => s.name === "小房間"));
  const j1 = await join(tok, "阿丙", "小房間", "2026-12-23");
  check(`阿丙申請住小房間被擋（房租加起來 13,000 > 12,000）：「${j1.data.error}」`, j1.status === 400 && j1.data.code === 50008);
  o = await overview(tok);
  const small = o.spaces.find((s: any) => s.name === "小房間").space_id;
  await change(tok, [{ op: "space", space_id: small, private_rent: 1500 }], AN, [BO]);
  const j2 = await join(tok, "阿丙", "小房間", "2026-12-23");
  o = await overview(tok);
  const jp = openOf(o, "join");
  check("房租改成 1,500 後阿丙可以申請；要阿安、阿博兩個人同意", j2.status === 201 && jp.waiting.length === 2);
  await api("POST", `/api/h/${tok}/proposals/${jp.proposal_id}/vote`, { approve: true }, NOW, "1.2.3.4", AN);
  check("只有一個人同意時還不會生效", (await overview(tok)).members.length === 2);
  await api("POST", `/api/h/${tok}/proposals/${jp.proposal_id}/vote`, { approve: true }, NOW, "1.2.3.4", BO);
  const o2 = await overview(tok);
  check(`兩個人都同意 → 阿丙 12/23 入住，公共租金 ${o2.house.public_rent}`, o2.members.length === 3 && o2.house.public_rent === 500);

  // 這個家 12/22 建、每期從 22 號起：1/22 打開網頁 → 第一期自動結算、開出第二期帳單
  const jan = epoch(TZ, 2027, 1, 22, 9);
  const o3 = await overview(tok, jan);
  const hist = o3.books.history;
  check(`一期結束自動結算：${hist.length} 期結算過、這一期 ${o3.books.period.start} 起、帳單 ${o3.books.bills.length} 張（阿丙也有）`,
    hist.length === 1 && o3.books.period.start === "2027-01-22" && o3.books.bills.length === 3);
  const mo = await api("POST", `/api/h/${tok}/proposals`, { ops: [{ op: "move_out", member_id: o.members[1].member_id, move_out: "2026-12-01" }] }, NOW, "1.2.3.4", AN);
  check("搬走日要在入住日之後（主人送出時就擋下來）", mo.data.code === 50304);
  const late = await api("POST", `/api/h/${tok}/proposals`, { ops: [{ op: "setting", period_day: 31 }] }, NOW, "1.2.3.4", AN);
  check("每期起始日只能選 1～28 號", late.status === 400);
}

async function testExportImportDelete(tok: string) {
  console.log("九、匯出、匯入到新的家、匯入後各自領代碼、大家同意才刪除");
  const ex = await handle(new Request(`https://test.local/api/h/${tok}/export`), env, NOW);
  const data = await ex.json() as any;
  check(`匯出：${data.member.length} 位室友、${data.chore_done.length} 筆家事、${data.settlement.length} 次結算，不含連結和任何人的代碼`,
    ex.status === 200 && data.member.length === 3 && !JSON.stringify(data).includes(tok) && !JSON.stringify(data).includes("code_hash"));
  const im = await api("POST", "/api/import", data, NOW, "9.9.9.9");
  check("匯入成功，拿到新的家的代碼", im.status === 201 && im.data.token !== tok, JSON.stringify(im.data));
  const a = await overview(tok), b = await overview(im.data.token);
  const pick = (o: any) => ({ m: o.members.map((x: any) => [x.name, x.room, x.private_rent]), s: o.settlements.length,
    d: o.done.map((x: any) => [x.chore, x.member, x.points, x.status]), rent: o.house.public_rent,
    owner: o.members.find((m: any) => m.member_id === o.house.owner_id)?.name });
  check("匯入後的室友、房間、家事、結算、主人都跟原本一樣", same(pick(a), pick(b)));
  const ba = (await overview(tok, NOW + 3)).books, bb = (await overview(im.data.token, NOW + 3)).books;
  const sum = (bk: any) => bk.bills.map((x: any) => x.total);
  check(`匯入後帳單、這一期、基金都一樣（${sum(bb).join("、")}）`, same(sum(ba), sum(bb)) && ba.period.start === bb.period.start && ba.period.end === bb.period.end && ba.fund === bb.fund, JSON.stringify([sum(ba), ba.period, ba.fund, bb.period, bb.fund]));

  // 匯入的家沒有人有代碼：每個人第一次打開時自己領
  check("匯入的家，大家都還沒有代碼", b.members.every((m: any) => !m.claimed));
  const codes: string[] = [];
  for (const m of b.members) codes.push((await api("POST", `/api/h/${im.data.token}/claim`, { member_id: m.member_id })).data.code);
  const twice = await api("POST", `/api/h/${im.data.token}/claim`, { member_id: b.members[0].member_id });
  check("每個人領一次；領過的不能再領（別人不能搶）", codes.every((c) => /^[0-9A-Z]{12}$/.test(c)) && twice.data.code === 51006);

  const del0 = await api("POST", `/api/h/${im.data.token}/proposals`, { ops: [{ op: "delete_house" }, { op: "house", name: "x" }] }, NOW, "1.2.3.4", codes[0]);
  check("刪除整個家要單獨送出", del0.data.code === 50812);
  const notOwner = await api("POST", `/api/h/${im.data.token}/proposals`, { ops: [{ op: "delete_house" }] }, NOW, "1.2.3.4", codes[1]);
  check("不是主人不能提出刪除", notOwner.status === 403 && notOwner.data.code === 50822);
  const p = await api("POST", `/api/h/${im.data.token}/proposals`, { ops: [{ op: "delete_house" }] }, NOW, "1.2.3.4", codes[0]);
  await api("POST", `/api/h/${im.data.token}/proposals/${p.data.proposal_id}/vote`, { approve: true }, NOW, "1.2.3.4", codes[1]);
  check("只有一個人同意時還在", (await api("GET", `/api/h/${im.data.token}/overview`)).status === 200);
  await api("POST", `/api/h/${im.data.token}/proposals/${p.data.proposal_id}/vote`, { approve: true }, NOW, "1.2.3.4", codes[2]);
  const gone = await api("GET", `/api/h/${im.data.token}/overview`);
  check("三個人都同意後刪除整個家（包含已結算的月份），連結就失效", gone.status === 404);
}

async function testTrialAndLimits() {
  console.log("十、試用站：太久沒用自動刪、建立次數限制、用量、排程刪原始進出紀錄");
  const trialEnv: H.Env = { DB: d1, TRIAL_DAYS: "60" };
  const tok = (await api("POST", "/api/houses", { ...NEW_HOUSE, name: "很久沒用" }, NOW - 70 * 86400, "5.5.5.5")).data.token;
  const keep = (await api("POST", "/api/houses", { ...NEW_HOUSE, name: "常常用" }, NOW - 70 * 86400, "5.5.5.5")).data.token;
  await api("GET", `/api/h/${keep}/overview`, undefined, NOW - 5 * 86400);
  {   // 國外的家照自己的時區換日：台灣 12/22 早上 = 紐約 12/21 晚上
    const t = epoch(TZ, 2026, 12, 22, 9);
    const us = (await api("POST", "/api/houses", { ...NEW_HOUSE, name: "NY", tz: "America/New_York" }, t, "5.5.5.6")).data.token;
    const o = (await api("GET", `/api/h/${us}/overview`, undefined, t)).data;
    check(`時區照建立的人的手機：紐約的家今天是 ${o.today}`, o.today === "2026-12-21");
  }
  await cron(trialEnv, NOW);
  check("70 天沒人打開的家被刪掉，5 天前用過的留著",
    (await api("GET", `/api/h/${tok}/overview`)).status === 404 && (await api("GET", `/api/h/${keep}/overview`)).status === 200);

  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await api("POST", "/api/houses", NEW_HOUSE, NOW, "7.7.7.7")).status);
  check(`同一個連線一小時內建第 6 個家被擋（${codes.join(" ")}）`, same(codes, [201, 201, 201, 201, 201, 429]));
  check("換一個小時就可以再建", (await api("POST", "/api/houses", NEW_HOUSE, NOW + 3600, "7.7.7.7")).status === 201);
  const logins = [];
  for (let i = 0; i < 31; i++) logins.push((await api("POST", `/api/h/${keep}/login`, { code: "AAAAAAAAAAAA" }, NOW, "6.6.6.6")).status);
  check("同一個連線一小時內試第 31 次登入被擋", logins[29] === 401 && logins[30] === 429);

  const u = (await api("GET", "/api/usage")).data;
  check(`用量網址：今天寫入 ${u.rows_written} 列、讀取 ${u.rows_read} 列、共 ${u.houses} 個家（不含任何家的資料）`,
    u.rows_written > 0 && u.houses > 0 && !("members" in u));

  // 排程：原始進出紀錄超過 7 天的算成每日時數
  const made = (await api("POST", "/api/houses", { ...NEW_HOUSE, name: "進出", start_month: "2026-12" }, NOW, "1.1.1.1")).data;
  const r = made.token;
  const an = made.member_id;
  const ph = (await db.first<any>(`SELECT * FROM house WHERE token = ?`, r))!;
  const off = await api("POST", `/api/h/${r}/presence`, { place: "home", direction: "in" }, NOW, "1.2.3.4", made.code);
  const offN = await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM presence_event WHERE member_id = ?`, an);
  check(`沒開使用量計價時不收進出紀錄（${off.status}）`, off.status === 400 && offN!.n === 0);
  await setSetting(db, ph, "2026-12-01", true, 0.1, NOW);
  const t0 = epoch(TZ, 2026, 12, 2, 9);
  for (const [dir, t] of [["in", t0], ["out", t0 + 5 * 3600], ["in", t0 + 86400], ["out", t0 + 86400 + 3600]] as [string, number][])
    await api("POST", `/api/h/${r}/presence`, { place: "home", direction: dir }, t, "1.2.3.4", made.code);
  const before = (await overview(r)).month_common_hours.find((x: any) => x.member_id === an).common_hours;
  for (let i = 0; i < 4; i++) await cron(env, NOW);
  const left = await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM presence_event WHERE member_id = ?`, an);
  const after = (await overview(r)).month_common_hours.find((x: any) => x.member_id === an).common_hours;
  check(`排程刪掉 7 天前的原始紀錄（剩 ${left!.n} 筆），本月公共空間時數不變：${before} → ${after} 小時`,
    left!.n === 1 && before === 6 && after === 6);
}

// ---------------------------------------------------------------- 十二～十四：主人、大家同意、代碼、相簿

let threeN = 0;
/** 他打開 App（網頁一打開就會問「我是誰」）：等他回應的事從這時候開始算 48 小時 */
const opens = (tok: string, code: string, t: number) => api("GET", `/api/h/${tok}/me`, undefined, t, "1.2.3.4", code);

async function threeHouse(name: string) {
  const ip = `10.0.${++threeN}.1`;   // 每個測試的家用不同的來源，才不會撞到「申請加入一小時 10 次」的限制
  const h = (await api("POST", "/api/houses", {
    ...NEW_HOUSE, name, rooms: [{ name: "A", rent: 3000, mine: true }, { name: "B", rent: 3000 }, { name: "C", rent: 3000 }],
  }, NOW, `20.0.${threeN}.2`)).data;   // 建立家也有每個來源的次數限制
  const codes = [h.code];
  for (const [n, room] of [["阿博", "B"], ["阿丙", "C"]]) {
    const j = await join(h.token, n, room, "2026-12-22", NOW, ip);
    const o = await overview(h.token);
    const p = openOf(o, "join");
    for (const c of codes) await api("POST", `/api/h/${h.token}/proposals/${p.proposal_id}/vote`, { approve: true }, NOW, "1.2.3.4", c);
    codes.push(j.data.code);
  }
  return { tok: h.token as string, codes };
}

async function testGovernance() {
  console.log("十二、改設定：只有主人能提、大家都同意才生效、一人不同意就取消、主人轉移");
  const { tok, codes: [a, b, c] } = await threeHouse("三人家");
  let o = await overview(tok);
  check("三個人都住進來了（第三個人要前兩個人都同意）", o.members.length === 3);
  const ids = o.members.map((m: any) => m.member_id);

  const nb = await api("POST", `/api/h/${tok}/proposals`, { ops: [{ op: "house", total_rent: 9900 }] }, NOW, "1.2.3.4", b);
  check("不是主人不能改設定", nb.status === 403 && nb.data.code === 50822);
  const p = await api("POST", `/api/h/${tok}/proposals`, { ops: [{ op: "house", total_rent: 9900 }, { op: "chore_add", name: "澆花", interval_days: 3, full_points: 1 }] }, NOW, "1.2.3.4", a);
  check("主人送出兩項改動 → 等阿博、阿丙同意", p.status === 201 && p.data.status === "open");
  o = await overview(tok);
  const op = openOf(o, "settings");
  check(`網頁看得到改了什麼：總租金 ${op.data.ops[0].before.total_rent} → ${op.data.ops[0].total_rent}、新增家事「${op.data.ops[1].name}」`,
    op.data.ops[0].before.total_rent === 12000 && op.data.ops[0].total_rent === 9900 && same(op.waiting, [ids[1], ids[2]]) && o.house.total_rent === 12000);
  const p2 = await api("POST", `/api/h/${tok}/proposals`, { ops: [{ op: "house", name: "x" }] }, NOW, "1.2.3.4", a);
  check("同時只能有一個設定改動在等同意", p2.data.code === 50805);
  const notYou = await api("POST", `/api/h/${tok}/proposals/${op.proposal_id}/vote`, { approve: true }, NOW, "1.2.3.4", a);
  check("主人送出時就算同意了，不用再投", notYou.data.code === 50823);
  // 兩個人同時按下最後的同意：只會套用一次
  const [v1, v2] = await Promise.all([
    api("POST", `/api/h/${tok}/proposals/${op.proposal_id}/vote`, { approve: true }, NOW, "1.2.3.4", b),
    api("POST", `/api/h/${tok}/proposals/${op.proposal_id}/vote`, { approve: true }, NOW, "1.2.3.4", c),
  ]);
  o = await overview(tok);
  check(`阿博、阿丙同時按同意 → 生效一次（總租金 ${o.house.total_rent}、設定版本 ${o.house.settings_rev}、澆花 ${o.chores.filter((x: any) => x.name === "澆花").length} 件）`,
    v1.status === 200 && v2.status === 200 && o.house.total_rent === 9900 && o.house.settings_rev === 1 && o.chores.filter((x: any) => x.name === "澆花").length === 1);
  const again = await api("POST", `/api/h/${tok}/proposals/${op.proposal_id}/vote`, { approve: true }, NOW, "1.2.3.4", b);
  check("結束的事不能再投", again.data.code === 50801);

  const revs0 = (await overview(tok)).settings.length;
  const r1 = await api("POST", `/api/h/${tok}/proposals`, { ops: [{ op: "setting", usage_enabled: true, floor_ratio: 0.2 }] }, NOW, "1.2.3.4", a);
  await api("POST", `/api/h/${tok}/proposals/${r1.data.proposal_id}/vote`, { approve: true }, NOW, "1.2.3.4", b);
  const rj = await api("POST", `/api/h/${tok}/proposals/${r1.data.proposal_id}/vote`, { approve: false }, NOW, "1.2.3.4", c);
  o = await overview(tok);
  check("阿丙不同意 → 改動取消，設定沒變", rj.data.status === "rejected" && o.settings.length === revs0);

  const w = await api("POST", `/api/h/${tok}/proposals`, { ops: [{ op: "house", name: "新名字" }] }, NOW, "1.2.3.4", a);
  const wb = await api("POST", `/api/h/${tok}/proposals/${w.data.proposal_id}/withdraw`, {}, NOW, "1.2.3.4", b);
  const wa = await api("POST", `/api/h/${tok}/proposals/${w.data.proposal_id}/withdraw`, {}, NOW, "1.2.3.4", a);
  check("只有提出的人可以撤回", wb.status === 403 && wa.status === 200 && openOf(await overview(tok), "settings") === undefined);

  // 改動送出後資料變了：套用時再檢查一次，不合規則就整個不生效
  const big = await api("POST", `/api/h/${tok}/proposals`, { ops: [{ op: "house", total_rent: 9000 }] }, NOW, "1.2.3.4", a);
  await db.run(`UPDATE space SET private_rent = 3500 WHERE house_id = ? AND name = 'B'`, o.house.house_id);   // 模擬送出後別的改動
  await api("POST", `/api/h/${tok}/proposals/${big.data.proposal_id}/vote`, { approve: true }, NOW, "1.2.3.4", b);
  const fv = await api("POST", `/api/h/${tok}/proposals/${big.data.proposal_id}/vote`, { approve: true }, NOW, "1.2.3.4", c);
  o = await overview(tok);
  const failed = o.proposals.find((x: any) => x.proposal_id === big.data.proposal_id);
  check(`大家同意了但套用時不合規則 → 整個不生效，網頁上看得到原因：「${failed.result}」`,
    fv.data.status === "failed" && o.house.total_rent === 9900 && /超過總租金/.test(failed.result));
  await db.run(`UPDATE space SET private_rent = 3000 WHERE house_id = ? AND name = 'B'`, o.house.house_id);

  // 主人轉移：對方同意才生效
  const t0 = await api("POST", `/api/h/${tok}/owner`, { member_id: ids[1] }, NOW, "1.2.3.4", b);
  check("不是主人不能轉移主人", t0.status === 403);
  const t1 = await api("POST", `/api/h/${tok}/owner`, { member_id: ids[1] }, NOW, "1.2.3.4", a);
  const tc = await api("POST", `/api/h/${tok}/proposals/${t1.data.proposal_id}/vote`, { approve: true }, NOW, "1.2.3.4", c);
  check("轉移主人只要接手的人同意（阿丙不用投）", tc.data.code === 50823);
  await api("POST", `/api/h/${tok}/proposals/${t1.data.proposal_id}/vote`, { approve: true }, NOW, "1.2.3.4", b);
  o = await overview(tok);
  const after = await api("POST", `/api/h/${tok}/proposals`, { ops: [{ op: "house", name: "x" }] }, NOW, "1.2.3.4", a);
  check("阿博接受 → 阿博是主人，阿安不能再改設定", o.house.owner_id === ids[1] && after.status === 403);

  // 主人搬走要先轉給別人；資料庫也擋住「主人直接退租」
  try { await db.run(`UPDATE member SET move_out = '2027-01-01' WHERE member_id = ?`, ids[1]); check("主人直接退租應該被擋", false); }
  catch (e) { check(`資料庫擋住主人直接退租：「${(e as Error).message}」`, e instanceof AppError && e.code === 50804); }
  const ob = await api("POST", `/api/h/${tok}/move-out`, { day: "2027-01-23" }, NOW, "1.2.3.4", b);
  check("阿博（主人）要搬走 → 先把主人轉給別人", ob.data.code === 50804);
  const self = await api("POST", `/api/h/${tok}/proposals`, { ops: [{ op: "move_out", member_id: ids[1] }] }, NOW, "1.2.3.4", b);
  check("自己搬走不走提案（直接告知）", self.data.code === 50838);
  const col = await api("POST", `/api/h/${tok}/move-out`, { day: "2027-01-23" }, NOW, "1.2.3.4", a);
  check("阿安還是代收人：搬走前要先交接", col.data.code === 51223);
  await api("POST", `/api/h/${tok}/collector`, { to: ids[1] }, NOW, "1.2.3.4", a);
  await api("POST", `/api/h/${tok}/collector`, { accept: true }, NOW, "1.2.3.4", b);
  const mv = await api("POST", `/api/h/${tok}/move-out`, { day: "2027-01-23" }, NOW, "1.2.3.4", a);
  o = await overview(tok);
  check(`阿安告知 1/22 住完：不用大家同意，通知期到 ${mv.data.notice_end}`, mv.status === 200 && o.members.find((m: any) => m.member_id === ids[0]).notice_end === "2027-01-22");

  // 失聯：主人替他提搬走、其他人都同意；那一期第一天起不用負責家事，也不套通知期
  const lh = await threeHouse("失聯家");
  const lo = await overview(lh.tok, NOW + 86400);
  const C = lo.members[2].member_id;
  const future = await api("POST", `/api/h/${lh.tok}/proposals`, { ops: [{ op: "move_out", member_id: C, move_out: "2027-01-01" }] }, NOW + 86400, "1.2.3.4", lh.codes[0]);
  check("失聯的搬走日不能選未來", future.data.code === 50303);
  const lost = await change(lh.tok, [{ op: "move_out", member_id: C }], lh.codes[0], [lh.codes[1]], NOW + 86400);
  const la = await overview(lh.tok, NOW + 86400);
  const lm = la.members.find((m: any) => m.member_id === C);
  const abs = await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM absence WHERE member_id = ? AND kind = 'lost'`, C);
  check(`阿丙失聯 → 主人提、阿博同意就生效：搬走日 ${lm.move_out}、從這一期第一天標成失聯（${abs!.n} 天）、沒有通知期`,
    lost.data.status === "applied" && lm.move_out === "2026-12-23" && lm.lost === 1 && abs!.n === 1 && !lm.notice_end, JSON.stringify(lost.data));
  return tok;
}

async function testCodes(tok: string) {
  console.log("十三、忘記代碼：其他人都同意才換新代碼");
  const o = await overview(tok);
  const [an, bo, bing] = o.members.map((m: any) => m.member_id);
  const lost = await api("POST", `/api/h/${tok}/reset-code`, { member_id: bing });
  check("阿丙換手機忘了代碼 → 申請，馬上拿到新代碼", lost.status === 201 && /^[0-9A-Z]{12}$/.test(lost.data.code));
  check("新代碼要等其他人同意才能用", (await api("POST", `/api/h/${tok}/login`, { code: lost.data.code })).status === 401);
  const p = openOf(await overview(tok), "reset_code");
  check("要阿安、阿博同意（阿安下個月才搬走，還算住著）", same(p.waiting.sort(), [an, bo].sort()));
  const solo = (await api("POST", "/api/houses", { ...NEW_HOUSE, name: "一個人" }, NOW, "4.4.4.4")).data;
  const s1 = await api("POST", `/api/h/${solo.token}/reset-code`, { member_id: solo.member_id });
  check("只住一個人時不能用這個方法重設（沒有人能確認，不然拿到連結的人就能冒充）", s1.data.code === 50835);
}

async function testRemember() {
  console.log("十五、記住登入：cookie 找回、表單登入給密碼管理員、登出");
  const { tok, codes: [a] } = await threeHouse("記住家");
  const raw = async (method: string, path: string, init: { headers?: Record<string, string>; body?: string } = {}) => {
    const r = await handle(new Request(`https://test.local${path}`, { method, headers: { "cf-connecting-ip": "9.9.9.9", ...init.headers }, body: init.body, redirect: "manual" }), env, NOW);
    return { status: r.status, loc: r.headers.get("location"), cookie: r.headers.get("set-cookie"), text: await r.text() };
  };
  const me1 = await raw("GET", `/api/h/${tok}/me`, { headers: { "x-member-code": a } });
  check("帶著代碼問「我是誰」→ 伺服器設一個 400 天的 cookie（HttpOnly、SameSite=Lax、https 加 Secure）",
    JSON.parse(me1.text).member?.name === "阿安" && /Max-Age=34560000/.test(me1.cookie!) && /HttpOnly/.test(me1.cookie!) && /SameSite=Lax/.test(me1.cookie!) && /Secure/.test(me1.cookie!));
  const jar = me1.cookie!.split(";")[0];
  const me2 = JSON.parse((await raw("GET", `/api/h/${tok}/me`, { headers: { cookie: `other=1; ${jar}` } })).text);
  check("手機自己存的不見了（Safari 清掉）→ 靠 cookie 找回同一組代碼", me2.member?.name === "阿安" && me2.code === a);
  const w = await raw("POST", `/api/h/${tok}/presence`, { headers: { cookie: jar, "content-type": "application/json" }, body: JSON.stringify({ place: "home", direction: "in" }) });
  check("只有 cookie 不能寫入資料（別的網站沒辦法冒用）", w.status === 401);
  const other = { tok: (await api("POST", "/api/houses", { ...NEW_HOUSE, name: "別的家" }, NOW, "5.5.5.5")).data.token };
  const me3 = JSON.parse((await raw("GET", `/api/h/${other.tok}/me`, { headers: { cookie: jar } })).text);
  check("A 家的 cookie 在 B 家沒有用", me3.member === null);

  const ok = await raw("POST", `/api/h/${tok}/login-form`, { headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username: "記住家", password: a.toLowerCase().replace(/(.{4})/g, "$1-") }).toString() });
  check("表單登入（給密碼管理員存）：成功 → 設 cookie、跳回這個家", ok.status === 303 && ok.loc === `/h/${tok}?login=ok` && !!ok.cookie?.startsWith(`rr_${tok}=${a};`));
  const bad = await raw("POST", `/api/h/${tok}/login-form`, { headers: { "content-type": "application/x-www-form-urlencoded" }, body: "password=0000-0000-0000" });
  check("代碼不對 → 跳回這個家、網址帶錯誤碼、不設 cookie", bad.status === 303 && bad.loc === `/h/${tok}?login=51004` && bad.cookie === null);

  const out = await raw("POST", `/api/h/${tok}/logout`, { headers: { cookie: jar, "content-type": "application/json" }, body: "{}" });
  check("登出 → cookie 清掉", /Max-Age=0/.test(out.cookie!));
  await db.run(`UPDATE member SET code_hash = 'x' WHERE house_id = (SELECT house_id FROM house WHERE token = ?) AND name = '阿安'`, tok);
  const stale = await raw("GET", `/api/h/${tok}/me`, { headers: { cookie: jar } });
  check("代碼已經換掉（忘記代碼重設過）→ 舊 cookie 被清掉", JSON.parse(stale.text).member === null && /Max-Age=0/.test(stale.cookie!));

  const man = await raw("GET", `/api/h/${tok}/manifest.webmanifest`);
  const mj = JSON.parse(man.text);
  check("加到主畫面：每個家一份 manifest，從主畫面打開就是這個家", mj.start_url === `/h/${tok}` && mj.name === "記住家" && mj.display === "standalone");
}

function jpeg(w: number, h: number, pad = 0): Uint8Array {
  // 最小的 JPEG 檔頭：SOI + SOF0（寫寬高）+ EOI；後面補 pad 個位元組當作影像資料
  const sof = [0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  return new Uint8Array([0xff, 0xd8, ...sof, ...new Array(pad).fill(0), 0xff, 0xd9]);
}

async function testPhotos() {
  console.log("十四、共用相簿：720p、每人容量、只能刪自己的");
  const { tok, codes: [a, b] } = await threeHouse("相簿家");
  const pEnv: H.Env = { DB: d1, PHOTOS_PER_PERSON: "1" };
  const up = async (code: string | undefined, full: Uint8Array, thumb = jpeg(320, 180), e = pEnv) => {
    const f = new FormData();
    f.append("full", new Blob([full as unknown as ArrayBuffer], { type: "image/jpeg" }), "p.jpg");
    f.append("thumb", new Blob([thumb as unknown as ArrayBuffer], { type: "image/jpeg" }), "t.jpg");
    f.append("caption", "陽台");
    const headers: Record<string, string> = code ? { "x-member-code": code } : {};
    const r = await handle(new Request(`https://test.local/api/h/${tok}/photos`, { method: "POST", body: f, headers }), e, NOW);
    return { status: r.status, data: await r.json() as any };
  };
  check("沒帶代碼不能上傳", (await up(undefined, jpeg(1280, 720))).status === 401);
  const big = await up(a, jpeg(1920, 1080));
  check(`1080p 的照片被擋：「${big.data.error}」`, big.data.code === 51104);
  const png = await up(a, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]));
  check("不是 JPEG 被擋", png.data.code === 51103);
  const p1 = await up(a, jpeg(1280, 720, 5000));
  const p2 = await up(b, jpeg(720, 1280));
  const p3 = await up(a, jpeg(1280, 720));
  check("每人 1 張 × 3 人 = 3 張：前三張可以", p1.status === 201 && p2.status === 201 && p3.status === 201);
  const p4 = await up(b, jpeg(640, 480));
  check(`第四張：「${p4.data.error}」`, p4.status === 400 && p4.data.code === 51106);
  const o = (await api("GET", `/api/h/${tok}/overview`, undefined, NOW, "1.2.3.4", undefined, pEnv)).data;
  check(`相簿列表 ${o.photos.length} 張、容量 ${o.photo_quota.used}/${o.photo_quota.limit}`, o.photos.length === 3 && o.photo_quota.limit === 3);
  const img = await handle(new Request(`https://test.local/api/h/${tok}/photos/${p1.data.photo_id}`), env, NOW);
  const bytes = new Uint8Array(await img.arrayBuffer());
  check(`拿到原圖（${bytes.length} bytes、image/jpeg），跟上傳的一樣`, img.status === 200 && img.headers.get("content-type") === "image/jpeg"
    && bytes.length === jpeg(1280, 720, 5000).length && bytes[0] === 0xff && bytes[1] === 0xd8);
  const other = (await api("POST", "/api/houses", { ...NEW_HOUSE, name: "隔壁二" }, NOW, "3.3.3.3")).data.token;
  check("別的家的連結拿不到這張照片", (await handle(new Request(`https://test.local/api/h/${other}/photos/${p1.data.photo_id}`), env, NOW)).status === 404);
  const delB = await api("DELETE", `/api/h/${tok}/photos/${p1.data.photo_id}`, undefined, NOW, "1.2.3.4", b);
  const delA = await api("DELETE", `/api/h/${tok}/photos/${p1.data.photo_id}`, undefined, NOW, "1.2.3.4", a);
  check("阿博不能刪阿安的照片，阿安自己可以", delB.status === 403 && delA.status === 200 && (await overview(tok)).photos.length === 2);
}

// ---------------------------------------------------------------- 十一：中英雙語

async function testEnglish() {
  console.log("十一、英文介面：錯誤訊息和預設家事");
  // 掃過所有程式和觸發程序裡寫死的中文訊息，每一句都要有英文
  const cjk = /[\u3400-\u9fff]/;
  const srcs = ["db.ts", "house.ts", "index.ts", "rules.ts", "auth.ts", "govern.ts", "photos.ts", "people.ts", "books.ts", "jobs.ts", "mess.ts"]
    .map((f) => readFileSync(decodeURIComponent(new URL(`../src/${f}`, import.meta.url).pathname), "utf8")).join("\n")
    + readdirSync(MIG).filter((f) => f.endsWith(".sql")).map((f) => readFileSync(MIG + f, "utf8")).join("\n");
  const code = srcs.replace(/^\s*(\/\/|--).*$/gm, "");   // 註解裡的例子不算
  const msgs = new Set<string>();
  for (const m of code.matchAll(/(?:fail|AppError)\(\d+,\s*"([^"]+)"/g)) msgs.add(m[1]);
  for (const m of code.matchAll(/error: (?:localize\()?"([^"]+)"/g)) msgs.add(m[1]);
  for (const m of code.matchAll(/'E\d+:([^']+)'/g)) msgs.add(m[1]);
  // 用 ${} 組出來的訊息：放幾個實際會出現的例子
  for (const x of ["家的名字不能空白", "第 2 位室友的名字最多 30 個字", "阿安的房間租金要是 0 到 10000000 之間的整數",
    "的房間租金不能空白", "滿分要是 0.1 到 1000 之間的數字", "室友要 1 到 12 位", "室友最多 12 位", "公共空間最多 10 個",
    "家事最多 40 種", "請客品項最多 20 個", "匯出檔少了 member",
    "你的名字不能空白", "第 2 間房的名稱最多 30 個字", "第 1 間房的租金要是 0 到 10000000 之間的整數", "房間要 1 到 12 間",
    "一次最多改 15 項，分兩次送", "說明最多 200 個字", "2026-12-08 你有登記做家事，不能同一天登記不在家", "相簿滿了（每人 50 張 × 3 人 = 150 張）；刪掉一些舊照片再上傳"]) msgs.add(x);
  const missing = [...msgs].filter((m) => { const e = toEnglish(m); return !e || cjk.test(e.replace(/阿安/g, "")); });
  check(`${msgs.size} 句錯誤訊息都有英文`, missing.length === 0, `缺：${missing.join("／")}`);

  const enApi = async (method: string, path: string, body?: unknown) => {
    const r = await handle(new Request(`https://test.local${path}`, {
      method, headers: { "content-type": "application/json", "cf-connecting-ip": "9.9.9.9", "x-lang": "en" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), env, NOW);
    return { status: r.status, data: await r.json() as any };
  };
  const bad = await enApi("POST", "/api/houses", { ...NEW_HOUSE, total_rent: 5000 });
  check(`英文介面送錯資料，回英文：「${bad.data.error}」`, bad.status === 400 && bad.data.error === "The room rents add up to more than the total rent");
  const nf = await enApi("GET", "/api/h/AAAAAAAAAAAAAAAAAAAAAA/overview");
  const t1 = (await enApi("POST", "/api/houses", { ...NEW_HOUSE, name: "En" })).data.token;
  const nc = await enApi("POST", `/api/h/${t1}/presence`, { place: "home", direction: "in" });
  check(`英文介面沒帶代碼，回英文：「${nc.data.error}」`, nc.status === 401 && !cjk.test(nc.data.error));
  check("英文介面打錯連結，回英文的找不到", nf.status === 404 && !cjk.test(nf.data.error));
  const zh = await api("POST", "/api/houses", { ...NEW_HOUSE, total_rent: 5000 }, NOW, "8.8.8.8");
  check("沒帶語言的請求維持中文", zh.data.error === "房間租金加起來超過總租金");

  const h = await enApi("POST", "/api/houses", { ...NEW_HOUSE, name: "Elm St", lang: "en" });
  const o = (await enApi("GET", `/api/h/${h.data.token}/overview`)).data;
  check(`英文建立的家用英文預設：${o.chores.map((c: any) => c.name).join(", ")}；${o.treats.map((t: any) => t.name).join(", ")}`,
    o.chores.length === 6 && o.chores.every((c: any) => !cjk.test(c.name)) && o.treats.some((t: any) => t.name === "Coffee"));
}

async function testScoring() {
  console.log("十六、家事計分：拉桿尺、按次型用拉桿、匿名評分（週期型）、照片、誰都能提家事");
  const { tok, codes: [a, b, c] } = await threeHouse("計分家");
  let o = await overview(tok);
  const [A, B, C] = o.members.map((m: any) => m.member_id);
  const ch = (n: string) => o.chores.find((x: any) => x.name === n);
  const want: [string, string, number][] = [["洗碗", "per_use", 1], ["煮飯", "per_use", 3], ["倒垃圾", "periodic", 0.5], ["拖地", "periodic", 2.5], ["刷浴室", "periodic", 6], ["清冰箱", "periodic", 4]];
  check("預設家事照拉桿算分：洗碗 1、煮飯 3（按次型）、倒垃圾 0.5、拖地 2.5、刷浴室 6、清冰箱 4（週期型）",
    want.every(([n, k, p]) => ch(n).kind === k && ch(n).full_points === p && ch(n).suggested === p));
  const dish = ch("洗碗").chore_type_id, mop = ch("拖地").chore_type_id;

  // 按次型：份量併進時間拉桿，不走匿名評分（交易的部分在第十八節）
  const T = NOW + 3600;
  const trash = ch("倒垃圾").chore_type_id;
  check("份量改成用時間拉桿：送份量會被拒絕", (await api("POST", `/api/h/${tok}/chores/${dish}/done`, { qty: 1.5 }, T, "1.2.3.4", a)).data.code === 50108);
  check("週期型不能拉拉桿", (await api("POST", `/api/h/${tok}/chores/${mop}/done`, { minutes: 20, difficulty: 1, reluctance: 1 }, T, "1.2.3.4", a)).data.code === 50108);
  check("拉桿只能是規定的值", (await api("POST", `/api/h/${tok}/chores/${dish}/done`, { minutes: 15, difficulty: 1, reluctance: 1, quote: 30 }, T, "1.2.3.4", a)).data.code === 51301);
  const dd = await api("POST", `/api/h/${tok}/chores/${dish}/done`, { minutes: 20, difficulty: 1, reluctance: 1.3, for: [A, B], quote: 80 }, T, "1.2.3.4", a);
  o = await overview(tok, T + 10);
  const rd = o.done.find((x: any) => x.done_id === dd.data.done_id);
  check(`洗碗 20 分鐘 × 不太想做 1.3 = ${dd.data.points} 分；直接定案、不給大家評分，阿博那份變成一筆交易`,
    dd.status === 200 && dd.data.points === 2.5 && rd.status === "confirmed" && !!dd.data.job_id
    && o.books.jobs.find((j: any) => j.job_id === dd.data.job_id)?.lines.map((l: any) => l.payer_id).join() === String(B));

  // 匿名評分（週期型）
  const d1 = await api("POST", `/api/h/${tok}/chores/${mop}/done`, {}, T, "1.2.3.4", a);
  const d2 = await api("POST", `/api/h/${tok}/chores/${trash}/done`, {}, T + 60, "1.2.3.4", a);
  o = await overview(tok, T + 120);
  let r1 = o.done.find((x: any) => x.done_id === d1.data.done_id);
  const p0 = r1.points;
  check("評分期中看不到任何評分資訊", r1.status === "pending" && r1.rating_count === null && r1.comments.length === 0 && !!r1.rate_until);
  const b1 = await api("POST", `/api/h/${tok}/done/${d1.data.done_id}/rate`, { level: 0.3, comment: "還有油" }, T + 200, "1.2.3.4", b);
  const me = await api("GET", `/api/h/${tok}/me`, undefined, T + 210, "1.2.3.4", b);
  check("阿博評 3 成：阿丙還沒評，先不公布；只有阿博自己知道他評過", b1.status === 200 && b1.data.released === false
    && me.data.rated_pending.includes(d1.data.done_id));
  const ch1 = await api("POST", `/api/h/${tok}/done/${d1.data.done_id}/rate`, { level: 1 }, T + 220, "1.2.3.4", b);
  const me2 = await api("GET", `/api/h/${tok}/me`, undefined, T + 221, "1.2.3.4", b);
  check("公布前可以改：阿博改成滿分，自己看得到改後的分數", ch1.status === 200 && ch1.data.released === false
    && me2.data.my_ratings.find((x: any) => x.done_id === d1.data.done_id)?.level === 1);
  const wd = await api("DELETE", `/api/h/${tok}/done/${d1.data.done_id}/rate`, undefined, T + 222, "1.2.3.4", b);
  const me3 = await api("GET", `/api/h/${tok}/me`, undefined, T + 223, "1.2.3.4", b);
  check("公布前可以撤回（變成略過）", wd.status === 200 && !me3.data.rated_pending.includes(d1.data.done_id));
  check("沒評過的不能撤回", (await api("DELETE", `/api/h/${tok}/done/${d1.data.done_id}/rate`, undefined, T + 224, "1.2.3.4", b)).data.code === 50210);
  await api("POST", `/api/h/${tok}/done/${d1.data.done_id}/rate`, { level: 0.3, comment: "還有油" }, T + 225, "1.2.3.4", b);
  check("評分只能是 0、3 成、7 成、滿分", (await api("POST", `/api/h/${tok}/done/${d1.data.done_id}/rate`, { level: 0.5 }, T + 220, "1.2.3.4", c)).data.code === 50209);
  const c1 = await api("POST", `/api/h/${tok}/done/${d1.data.done_id}/rate`, { level: 1 }, T + 300, "1.2.3.4", c);
  o = await overview(tok, T + 310);
  r1 = o.done.find((x: any) => x.done_id === d1.data.done_id);
  check(`能評的人都評完就公布：中位數 ${r1.factor}，${p0} 分變 ${r1.points} 分，2 人評、留言匿名`,
    c1.data.released === true && r1.factor === 0.65 && Math.abs(r1.points - p0 * 0.65) < 1e-3 && r1.rating_count === 2
    && same(r1.comments, ["還有油"]) && !JSON.stringify(r1).includes("rater"));
  check("公布後不能撤回", (await api("DELETE", `/api/h/${tok}/done/${d1.data.done_id}/rate`, undefined, T + 320, "1.2.3.4", b)).data.code === 50206);
  check("公布後不能改", (await api("POST", `/api/h/${tok}/done/${d1.data.done_id}/rate`, { level: 1 }, T + 320, "1.2.3.4", b)).data.code === 50206);
  o = await overview(tok, T + 49 * 3600);
  const r2 = o.done.find((x: any) => x.done_id === d2.data.done_id);
  check("48 小時沒人評，自動滿分", r2.status === "confirmed" && r2.factor === 1 && r2.rating_count === 0);
  check("評分期過了不能再評", (await api("POST", `/api/h/${tok}/done/${d2.data.done_id}/rate`, { level: 0 }, T + 49 * 3600, "1.2.3.4", c)).data.code === 50206);


  // 誰都能提家事：阿博提「刷陽台」，同時主人有另一個設定提案在等
  const own = await api("POST", `/api/h/${tok}/proposals`, { ops: [{ op: "house", name: "計分家 2" }] }, NOW, "1.2.3.4", a);
  const notChore = await api("POST", `/api/h/${tok}/proposals`, { ops: [{ op: "house", name: "亂改" }] }, NOW, "1.2.3.4", b);
  check("不是主人不能改家事以外的設定", notChore.status === 403 && notChore.data.code === 50822);
  // 替別人提搬走（失聯）只有主人能做
  const smB = await api("POST", `/api/h/${tok}/proposals`, { ops: [{ op: "move_out", member_id: B }] }, NOW, "1.2.3.4", c);
  check("不是主人不能替別人提搬走", smB.data.code === 50822);
  const add = await api("POST", `/api/h/${tok}/proposals`, { ops: [{ op: "chore_add", name: "刷陽台", kind: "periodic", interval_days: 7,
    minutes: 30, dirty: 1.3, effort: 1, photo_rule: "required", sharers: [B, C] }] }, NOW, "1.2.3.4", b);
  check("阿博（不是主人）可以提新增家事，而且不用等主人的提案結束", own.status === 201 && add.status === 201);
  for (const code of [a, c]) await api("POST", `/api/h/${tok}/proposals/${add.data.proposal_id}/vote`, { approve: true }, NOW, "1.2.3.4", code);
  o = await overview(tok);
  const bal = ch("刷陽台");
  check(`大家同意後生效：建議分 ${bal?.suggested}、照片必填、只算阿博和阿丙`, !!bal && bal.full_points === 4 && bal.suggested === 4
    && bal.photo_rule === "required" && same([...bal.sharers].sort(), [B, C].sort()) && o.house.name === "計分家");

  // 兩個提案改同一件家事：後生效的那個失敗，不蓋掉前一個
  const e1 = await api("POST", `/api/h/${tok}/proposals`, { ops: [{ op: "chore_edit", chore_type_id: bal.chore_type_id, full_points: 5 }] }, NOW, "1.2.3.4", b);
  const e2 = await api("POST", `/api/h/${tok}/proposals`, { ops: [{ op: "chore_edit", chore_type_id: bal.chore_type_id, full_points: 3 }] }, NOW, "1.2.3.4", c);
  for (const code of [a, c]) await api("POST", `/api/h/${tok}/proposals/${e1.data.proposal_id}/vote`, { approve: true }, NOW, "1.2.3.4", code);
  await api("POST", `/api/h/${tok}/proposals/${e2.data.proposal_id}/vote`, { approve: true }, NOW, "1.2.3.4", a);
  const v2 = await api("POST", `/api/h/${tok}/proposals/${e2.data.proposal_id}/vote`, { approve: true }, NOW, "1.2.3.4", b);
  o = await overview(tok);
  check("同一件家事兩個改動：先生效的算數，後面那個失敗（不會蓋掉）", v2.data.status === "failed" && ch("刷陽台").full_points === 5);

  // 照片必填；期末還在評分的紀錄等下一次結算才算，算進去之後照片刪掉（這個家每期從 22 號起）
  const late = epoch(TZ, 2027, 1, 21, 23);
  const noPhoto = await api("POST", `/api/h/${tok}/chores/${bal.chore_type_id}/done`, {}, late, "1.2.3.4", c);
  check("照片必填的家事沒附照片不能登記", noPhoto.data.code === 50109);
  const f = new FormData();
  f.append("full0", new Blob([jpeg(1280, 720) as unknown as ArrayBuffer], { type: "image/jpeg" }), "a.jpg");
  f.append("thumb0", new Blob([jpeg(320, 180) as unknown as ArrayBuffer], { type: "image/jpeg" }), "b.jpg");
  const up = await handle(new Request(`https://test.local/api/h/${tok}/chores/${bal.chore_type_id}/done`,
    { method: "POST", body: f, headers: { "x-member-code": c } }), env, late);
  const dp = await up.json() as any;
  o = await overview(tok, late + 60);
  const rp = o.done.find((x: any) => x.done_id === dp.done_id);
  const img = await handle(new Request(`https://test.local/api/h/${tok}/done/${dp.done_id}/photos/${rp.photos[0]}/thumb`), env, late + 60);
  check("附照片登記成功，照片看得到、不佔相簿", up.status === 200 && rp.photos.length === 1 && img.status === 200
    && img.headers.get("content-type") === "image/jpeg" && o.photo_quota.used === 0);
  const photos = async () => (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM chore_photo WHERE done_id = ?`, dp.done_id))!.n;
  const s1 = await overview(tok, epoch(TZ, 2027, 1, 22, 1));
  check("1/22 結算第一期時那筆還在評分：不算進去，照片還在", s1.books.history.length === 1 && await photos() === 1);
  const s2 = await overview(tok, epoch(TZ, 2027, 2, 22, 1));
  check("下一期結算時算進去，照片刪掉", s2.books.history.length === 2 && await photos() === 0);
}

async function testTrade() {
  console.log("十八、第二層：拉桿、為誰做、適應期報價、駁回還價、投票、私人每分價、結算");
  const { tok, codes: [a, b, c] } = await threeHouse("交易家");
  let o = await overview(tok);
  const [A, B, C] = o.members.map((m: any) => m.member_id);
  const dish = o.chores.find((x: any) => x.name === "洗碗").chore_type_id;
  const job = (o: any, id: number) => o.books.jobs.find((j: any) => j.job_id === id);
  const line = (o: any, id: number, p: number) => job(o, id).lines.find((l: any) => l.payer_id === p);
  const say = (id: number, p: number, body: any, t: number, code: string) =>
    api("POST", `/api/h/${tok}/jobs/${id}/lines/${p}/respond`, body, t, "1.2.3.4", code);
  const t0 = NOW + 600;
  check("一開始是適應期：還沒有私人每分價", o.books.price.adapting === true && o.books.price.today === null);

  // 適應期：每次調完拉桿都要報價（別人看不到）
  check("適應期沒報價不能登記", (await api("POST", `/api/h/${tok}/chores/${dish}/done`, { minutes: 20, difficulty: 1, reluctance: 1.3 }, t0, "1.2.3.4", a)).data.code === 51302);
  const j1 = (await api("POST", `/api/h/${tok}/chores/${dish}/done`, { minutes: 20, difficulty: 1, reluctance: 1.3, quote: 75 }, t0, "1.2.3.4", a)).data;
  o = await overview(tok, t0 + 1);
  check("沒勾為誰做 = 全家：阿博、阿丙各付 1/3（阿安自己那份不用付）", job(o, j1.job_id).lines.length === 2
    && job(o, j1.job_id).lines.every((l: any) => Math.abs(l.share - 1 / 3) < 1e-9 && l.state === "open"));
  const meA = (await api("GET", `/api/h/${tok}/me`, undefined, t0 + 2, "1.2.3.4", a)).data;
  check("報價只有自己看得到", job(o, j1.job_id).offers.every((x: any) => x.quote == null) && meA.my_quotes.some((q: any) => q.quote === 75));

  // 阿博同意；阿丙還價
  const ag = await say(j1.job_id, B, { action: "agree" }, t0 + 60, b);
  check("阿博按同意：照阿安登記的 2.5 分成立", ag.data.state === "done" && ag.data.final_points === 2.5);
  check("做的人不能在對方還價前先改", (await say(j1.job_id, C, { action: "counter", minutes: 10, difficulty: 1, reluctance: 1, quote: 30 }, t0 + 61, a)).data.code === 51316);
  check("旁人不能回應", (await say(j1.job_id, C, { action: "agree" }, t0 + 62, b)).data.code === 51312);
  await say(j1.job_id, C, { action: "counter", minutes: 10, difficulty: 1, reluctance: 1, quote: 30 }, t0 + 100, c);   // 1 分
  check("各喊 2 次以前不能交給大家", (await say(j1.job_id, C, { action: "to_vote" }, t0 + 110, c)).data.code === 51317);
  await say(j1.job_id, C, { action: "counter", minutes: 20, difficulty: 1, reluctance: 1, quote: 60 }, t0 + 200, a);    // 2 分
  const c2 = await say(j1.job_id, C, { action: "counter", minutes: 10, difficulty: 1.3, reluctance: 1, quote: 45 }, t0 + 300, c);   // 1.5 分
  o = await overview(tok, t0 + 301);
  check("阿丙還價 1 分 → 阿安 2 分 → 阿丙 1.5 分：還沒碰到，雙方各喊 2 次，可以交給大家",
    c2.data.state === "talk" && line(o, j1.job_id, C).can_vote && line(o, j1.job_id, C).doer_min === 2 && line(o, j1.job_id, C).payer_max === 1.5);
  await say(j1.job_id, C, { action: "to_vote" }, t0 + 400, c);
  check("當事人不能投", (await api("POST", `/api/h/${tok}/jobs/${j1.job_id}/lines/${C}/vote`, { side: "payer" }, t0 + 500, "1.2.3.4", c)).data.code === 51321);
  const v = await api("POST", `/api/h/${tok}/jobs/${j1.job_id}/lines/${C}/vote`, { side: "doer" }, t0 + 500, "1.2.3.4", b);
  check("阿博（唯一的旁人）投阿安：大家都投完就出結果，用阿安喊過最低的 2 分", v.data.state === "done" && v.data.final_points === 2);

  // 為誰做不能勾那天登記不在家的人
  await api("POST", `/api/h/${tok}/absence`, { day: "2026-12-24" }, t0, "1.2.3.4", b);
  const t24 = epoch(TZ, 2026, 12, 24, 20);
  check("為誰做不能勾那天不在家的人", (await api("POST", `/api/h/${tok}/chores/${dish}/done`,
    { minutes: 10, difficulty: 1, reluctance: 1, for: [A, B], quote: 30 }, t24, "1.2.3.4", a)).data.code === 51305);
  const j0 = (await api("POST", `/api/h/${tok}/chores/${dish}/done`, { minutes: 10, difficulty: 1, reluctance: 1, quote: 30 }, t24, "1.2.3.4", a)).data;
  o = await overview(tok, t24 + 1);
  check("沒勾 = 全家，但那天不在家的阿博不算", job(o, j0.job_id).lines.map((l: any) => l.payer_id).join() === String(C));
  await api("POST", `/api/h/${tok}/jobs/${j0.job_id}/withdraw`, {}, t24 + 2, "1.2.3.4", a);
  o = await overview(tok, t24 + 3);
  check("做的人可以撤回", job(o, j0.job_id).lines.every((l: any) => l.state === "withdrawn"));

  // 沒人動 48 小時：照登記的成立；清單外的事要付錢的人按同意
  const j2 = (await api("POST", `/api/h/${tok}/chores/${dish}/done`, { minutes: 10, difficulty: 1, reluctance: 1, for: [A, B], quote: 20 }, t0 + 700, "1.2.3.4", b)).data;
  const j3 = (await api("POST", `/api/h/${tok}/jobs`, { title: "幫阿安搬書櫃", minutes: 60, difficulty: 1.3, reluctance: 1.3, for: [A], quote: 300 }, t0 + 800, "1.2.3.4", c)).data;
  const j4 = (await api("POST", `/api/h/${tok}/chores/${dish}/done`, { minutes: 10, difficulty: 1, reluctance: 1, for: [A, C], quote: 30 }, t0 + 900, "1.2.3.4", a)).data;
  const m4 = await say(j4.job_id, C, { action: "counter", minutes: 10, difficulty: 1, reluctance: 1, quote: 30 }, t0 + 950, c);
  check("還價喊到對方喊過的分數，直接成交", m4.data.state === "done" && m4.data.final_points === 1);
  check("清單外的事：要寫做了什麼", (await api("POST", `/api/h/${tok}/jobs`, { title: "", minutes: 10, difficulty: 1, reluctance: 1, for: [A], quote: 1 }, t0, "1.2.3.4", c)).data.code === 51304);
  o = await overview(tok, t0 + 60 * 3600);
  check("阿安一直沒打開 App：過了 48 小時也不會自己成立，最多等 7 天", line(o, j2.job_id, A).state === "open" && line(o, j2.job_id, A).seen_at === null
    && line(o, j2.job_id, A).deadline === stamp(TZ, t0 + 700 + 7 * 86400));
  await opens(tok, a, t0 + 60 * 3600);
  o = await overview(tok, t0 + 61 * 3600);
  check("他打開之後才開始算 48 小時；清單外的還是要按同意，沒有期限", line(o, j2.job_id, A).deadline === stamp(TZ, t0 + 108 * 3600) && line(o, j3.job_id, A).deadline === null);
  await opens(tok, a, t0 + 90 * 3600);
  o = await overview(tok, t0 + 109 * 3600);
  check("清單上的家事看到後 48 小時沒駁回（再打開一次不會重新算）：照登記的 1 分成立", line(o, j2.job_id, A).state === "done" && line(o, j2.job_id, A).how === "silent"
    && line(o, j2.job_id, A).final_points === 1);
  check(`清單外的事（${j3.points} 分）沒人按同意就不會自己成立`, line(o, j3.job_id, A).state === "open" && j3.points === 10);
  await say(j3.job_id, A, { action: "agree" }, t0 + 110 * 3600, a);
  check("做了清單外的事那天，不能再登記那天不在家", (await api("POST", `/api/h/${tok}/absence`, { day: "2026-12-22" }, t0 + 110 * 3600, "1.2.3.4", c)).data.code === 51205);

  // 第一期結算 = 適應期結束：算出建議價，7 天內可以提別的價；適應期的交易等價定下來才併進帳單
  const s1 = await overview(tok, epoch(TZ, 2027, 1, 22, 1));
  const pr = s1.books.price;
  check(`建議價 = 每人報價（錢 ÷ 分數）中間值的中間值 = ${pr.suggested} 元一分，7 天後定下來`, pr.adapting === false && pr.suggested === 30
    && pr.today === null && !!pr.fix_at);
  check("適應期的交易這次不併進帳單（價還沒定）", s1.books.bills.every((x: any) => x.layer2 === 0));
  const prop = await api("POST", `/api/h/${tok}/proposals`, { ops: [{ op: "setting", private_price: 40 }] }, epoch(TZ, 2027, 1, 23), "1.2.3.4", a);
  for (const code of [b, c]) await api("POST", `/api/h/${tok}/proposals/${prop.data.proposal_id}/vote`, { approve: true }, epoch(TZ, 2027, 1, 23), "1.2.3.4", code);
  o = await overview(tok, epoch(TZ, 2027, 1, 30, 12));
  check("7 天內大家同意改成 40 元：換掉建議價，定下來", o.books.price.suggested === 40 && o.books.price.today === 40);

  // 適應期過了：不用報價，錢 = 分數 × 私人每分價；預設拉桿用沒人還價的紀錄的中間值
  const dflt = o.chores.find((x: any) => x.chore_type_id === dish).defaults;
  const j6 = (await api("POST", `/api/h/${tok}/chores/${dish}/done`, { minutes: 10, difficulty: 1, reluctance: 1, for: [B, C] }, epoch(TZ, 2027, 1, 25, 20), "1.2.3.4", b)).data;
  o = await overview(tok, epoch(TZ, 2027, 1, 25, 21));
  check(`預設拉桿用以前沒人還價的紀錄（${dflt.from} 筆）的中間值 ${dflt.points} 分；登記時記下平常的分數`,
    dflt.from === 1 && dflt.points === 1 && job(o, j6.job_id).usual_points === 1);
  await say(j6.job_id, C, { action: "agree" }, epoch(TZ, 2027, 1, 25, 22), c);

  // 第二期結算：全部用 40 元一分
  const s2 = await overview(tok, epoch(TZ, 2027, 2, 22, 1));
  const l2 = Object.fromEntries(s2.books.bills.map((x: any) => [x.member_id, x.layer2]));
  // 阿安：−33（j1 阿博 2.5×40/3）−27（j1 阿丙 2×40/3）+20（j2）+400（j3）−20（j4）；阿博：+33 −20（j2）−20（j6）；阿丙：+27 −400 +20 +20
  check(`第二層進帳單：阿安 ${l2[A]}、阿博 ${l2[B]}、阿丙 ${l2[C]}，加起來是 0`, l2[A] === 340 && l2[B] === -7 && l2[C] === -333);
  const bl = s2.books.bills.find((x: any) => x.member_id === C);
  check("帳單明細列出每一筆", bl.detail.layer2.length === 4 && bl.detail.layer2.some((x: any) => x.what === "幫阿安搬書櫃" && x.money === -400));
  check("結算過的不能撤回", (await api("POST", `/api/h/${tok}/jobs/${j6.job_id}/withdraw`, {}, epoch(TZ, 2027, 2, 22, 2), "1.2.3.4", b)).data.code === 51307);

  // 匯出、匯入帶著交易
  const ex = (await api("GET", `/api/h/${tok}/export`, undefined, epoch(TZ, 2027, 2, 22, 3), "1.2.3.4", a)).data;
  const im = (await api("POST", "/api/import", ex, epoch(TZ, 2027, 2, 22, 3), "9.9.9.9")).data;
  const oi = await overview(im.token, epoch(TZ, 2027, 2, 22, 4));
  check("匯出、匯入帶著交易和私人每分價", oi.books.jobs.length === s2.books.jobs.length && oi.books.price.today === 40);
}

async function testMess() {
  console.log("十九、髒亂回報：本人優先收、我來收、大家填 k、不是我、補拍、結算進帳單和基金、有話要說");
  const { tok, codes: [a, b, c] } = await threeHouse("髒亂家");
  let o = await overview(tok);
  const [A, B, C] = o.members.map((m: any) => m.member_id);
  const ch = (n: string) => o.chores.find((x: any) => x.name === n);
  const mop = ch("拖地"), trash = ch("倒垃圾"), bath = ch("刷浴室"), dish = ch("洗碗");
  const multi = (path: string, fields: Record<string, unknown>, photos: number, t: number, code: string) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.append(k, typeof v === "string" ? v : JSON.stringify(v));
    for (let i = 0; i < photos; i++) {
      f.append(`full${i}`, new Blob([jpeg(1280, 720) as unknown as ArrayBuffer], { type: "image/jpeg" }), "a.jpg");
      f.append(`thumb${i}`, new Blob([jpeg(320, 180) as unknown as ArrayBuffer], { type: "image/jpeg" }), "b.jpg");
    }
    return handle(new Request(`https://test.local/api/h/${tok}${path}`, { method: "POST", body: f, headers: { "x-member-code": code } }), env, t)
      .then(async (r) => ({ status: r.status, data: await r.json() as any }));
  };
  const rep = (fields: Record<string, unknown>, t: number, code: string, photos = 1) => multi("/messes", fields, photos, t, code);
  const mess = (o: any, id: number) => o.books.messes.find((m: any) => m.mess_id === id);
  const t0 = NOW + 600;   // 12/22 22:10

  check("不知道是誰的不能回報", (await rep({ chore_type_id: String(mop.chore_type_id), k: "4", causers: [] }, t0, a)).data.code === 51401);
  check("回報要附照片", (await rep({ chore_type_id: String(mop.chore_type_id), k: "4", causers: [B] }, t0, a, 0)).data.code === 51403);
  check("洗碗這類按次型的不能記髒亂", (await rep({ chore_type_id: String(dish.chore_type_id), k: "1", causers: [B] }, t0, a)).data.code === 51405);
  check("量以半天為單位", (await rep({ chore_type_id: String(mop.chore_type_id), k: "0.3", causers: [B] }, t0, a)).data.code === 51406);

  // 一、阿安回報阿博把客廳弄髒：拖地（4 天一次 2.5 分，一天 0.625 分）4 天的量 = 2.5 分
  const m1 = (await rep({ chore_type_id: String(mop.chore_type_id), k: "4", causers: [B], note: "飲料打翻" }, t0, a)).data;
  check(`回報：拖地 4 天的量 = ${m1.points} 分`, m1.points === 2.5 && m1.unit === 0.625);
  check("1 小時內只有造成的人能收", (await multi(`/messes/${m1.mess_id}/clean`, {}, 1, t0 + 60, c)).data.code === 51419);
  check("不是造成的人不能按我來收", (await api("POST", `/api/h/${tok}/messes/${m1.mess_id}/reserve`, { at: "23:30" }, t0 + 60, "1.2.3.4", a)).data.code === 51413);
  check("我來收最晚到回報後第一個凌晨 4 點", (await api("POST", `/api/h/${tok}/messes/${m1.mess_id}/reserve`, { at: "05:00" }, t0 + 60, "1.2.3.4", b)).data.code === 51416);
  const rs = await api("POST", `/api/h/${tok}/messes/${m1.mess_id}/reserve`, { at: "23:30" }, t0 + 60, "1.2.3.4", b);
  check("阿博按我來收：晚上 11 點半前只有他能收", rs.status === 200 && rs.data.reserve_until === epoch(TZ, 2026, 12, 22, 23, 30));
  check("我來收只能按一次", (await api("POST", `/api/h/${tok}/messes/${m1.mess_id}/reserve`, { at: "23:00" }, t0 + 70, "1.2.3.4", b)).data.code === 51414);
  check("11 點還是只有阿博能收", (await multi(`/messes/${m1.mess_id}/clean`, {}, 1, epoch(TZ, 2026, 12, 22, 23), c)).data.code === 51419);
  const tClean = epoch(TZ, 2026, 12, 23, 0, 10);
  check("收好要拍「後」的照片", (await multi(`/messes/${m1.mess_id}/clean`, {}, 0, tClean, c)).data.code === 51417);
  const cl = await multi(`/messes/${m1.mess_id}/clean`, {}, 1, tClean, c);
  check("阿博沒在說好的時間收：過了以後阿丙收掉", cl.status === 200 && cl.data.points === 2.5);
  check("收好了別人不能再收", (await multi(`/messes/${m1.mess_id}/clean`, {}, 1, tClean + 60, b)).data.code === 51412);
  check("收了髒亂那天不能再登記不在家", (await api("POST", `/api/h/${tok}/absence`, { day: "2026-12-23" }, tClean + 60, "1.2.3.4", c)).data.code === 51205);

  // k 的投票：全家都能填（含當事人），匿名、取中間值；阿博說「不是我」要其他人過半數同意
  const vote = (id: number, body: any, t: number, code: string) => api("POST", `/api/h/${tok}/messes/${id}/vote`, body, t, "1.2.3.4", code);
  await vote(m1.mess_id, { k: 4 }, tClean + 100, a);
  await api("POST", `/api/h/${tok}/messes/${m1.mess_id}/dispute`, {}, tClean + 110, "1.2.3.4", b);
  await vote(m1.mess_id, { k: 2, clear: { [B]: false } }, tClean + 120, c);
  const v3 = await vote(m1.mess_id, { k: 1 }, tClean + 130, b);
  check("阿博說不是他之後，阿安還沒表示意見：投票還沒結束", v3.data.closed === null);
  o = await overview(tok, tClean + 131);
  const meA = (await api("GET", `/api/h/${tok}/me`, undefined, tClean + 131, "1.2.3.4", a)).data;
  check("投票匿名：大家只看到幾個人填了，自己填的只有自己看得到", mess(o, m1.mess_id).voted === 3 && mess(o, m1.mess_id).votes === undefined
    && meA.my_mess_votes.some((v: any) => v.mess_id === m1.mess_id && v.k === 4));
  const v4 = await vote(m1.mess_id, { k: 4, clear: { [B]: false } }, tClean + 140, a);
  check("大家都填完：k 取 4、2、1 的中間值 = 2 天；沒過半數同意，阿博還是造成的人",
    v4.data.closed?.k === 2 && v4.data.closed.removed.length === 0 && !v4.data.closed.voided);

  // 二、沒有家事涵蓋的地方用拉桿；阿丙說不是他、大家同意 → 拿掉，這筆取消
  const m2 = (await rep({ place: "陽台", minutes: "30", difficulty: "1", reluctance: "1", causers: [C] }, t0 + 300, a)).data;
  check(`沒有家事涵蓋的地方：拉桿 30 分鐘 = ${m2.points} 分`, m2.points === 3 && m2.unit === 1);
  await api("POST", `/api/h/${tok}/messes/${m2.mess_id}/dispute`, {}, t0 + 310, "1.2.3.4", c);
  await vote(m2.mess_id, { k: 0 }, t0 + 320, c);
  await vote(m2.mess_id, { k: 3, clear: { [C]: true } }, t0 + 330, a);
  const v5 = await vote(m2.mess_id, { k: 3, clear: { [C]: true } }, t0 + 340, b);
  check("其他兩人都同意不是阿丙：拿掉他，沒有造成的人了，這筆取消", v5.data.closed?.removed.join() === String(C) && v5.data.closed.voided === true);

  // 三、阿博回報阿安弄亂了倒垃圾的地方；阿安自己倒垃圾時順便收：等於沒事
  const m3 = (await rep({ chore_type_id: String(trash.chore_type_id), k: "2", causers: [A] }, t0 + 400, b)).data;
  const early = await api("POST", `/api/h/${tok}/messes/${m3.mess_id}/reserve`, { at: "22:30" }, t0 + 410, "1.2.3.4", a);
  check("我來收訂得比 1 小時還早：本人優先的時間不會變短", early.status === 200 && early.data.reserve_until === t0 + 400 + 3600);
  const tTrash = t0 + 900;
  const noPic = await api("POST", `/api/h/${tok}/chores/${trash.chore_type_id}/done`, { messes: [m3.mess_id] }, tTrash, "1.2.3.4", a);
  check("做整件家事順便收髒亂也要附照片", noPic.data.code === 51417);
  check("不能勾別件家事的髒亂", (await api("POST", `/api/h/${tok}/chores/${mop.chore_type_id}/done`, { messes: [m3.mess_id] }, tTrash, "1.2.3.4", a)).data.code === 51409);
  const dn = await multi(`/chores/${trash.chore_type_id}/done`, { messes: [m3.mess_id] }, 1, tTrash, a);
  o = await overview(tok, tTrash + 1);
  check("阿安倒垃圾時順便收了自己的髒亂", dn.status === 200 && mess(o, m3.mess_id).cleaner_id === A && mess(o, m3.mess_id).clean_done_id === dn.data.done_id);

  // 四、阿丙回報阿博把浴室弄髒（刷浴室 7 天一次 6 分）；越來越髒可以補拍調高；一直沒人收
  const m4 = (await rep({ chore_type_id: String(bath.chore_type_id), k: "7", causers: [B] }, t0 + 500, c)).data;
  check("補拍要比現在的量多", (await multi(`/messes/${m4.mess_id}/raise`, { k: "3" }, 1, t0 + 3600, a)).data.code === 51423);
  const up = await multi(`/messes/${m4.mess_id}/raise`, { k: "10" }, 1, t0 + 3600, a);
  o = await overview(tok, t0 + 3601);
  check("補拍調高到 10 天：投票重新開始", up.status === 200 && mess(o, m4.mess_id).k === 10 && mess(o, m4.mess_id).voted === 1
    && mess(o, m4.mess_id).photos.length === 2);

  // 被勾到的人都看到以後 48 小時：只算有填的人
  o = await overview(tok, t0 + 3600 + 49 * 3600);
  check("被勾到的人還沒打開 App：投票先不結束", mess(o, m3.mess_id).k_final === null && mess(o, m4.mess_id).k_final === null);
  for (const code of [a, b]) await opens(tok, code, t0 + 51 * 3600);
  o = await overview(tok, t0 + 100 * 3600);
  check("投票時間到：沒人填就照回報的 k", mess(o, m3.mess_id).k_final === 2 && mess(o, m4.mess_id).k_final === 10);
  const fundBefore = o.books.fund;

  // 有話要說：阿博告知搬走
  await api("POST", `/api/h/${tok}/move-out`, { day: "2027-03-01" }, t0 + 1000, "1.2.3.4", b);
  check("不能留言給自己", (await api("POST", `/api/h/${tok}/members/${B}/notes`, { body: "掰" }, t0 + 1100, "1.2.3.4", b)).data.code === 51242);
  check("只能留言給告知要搬走的人", (await api("POST", `/api/h/${tok}/members/${C}/notes`, { body: "嗨" }, t0 + 1100, "1.2.3.4", a)).data.code === 51243);
  const nt = await api("POST", `/api/h/${tok}/members/${B}/notes`, { body: "冷氣遙控器記得留下" }, t0 + 1100, "1.2.3.4", a);
  o = await overview(tok, t0 + 1101);
  check("有話要說：留言大家看得到", nt.status === 201 && o.books.leave_notes.some((n: any) => n.member_id === B && n.by_id === A && n.body === "冷氣遙控器記得留下"));

  // 結算（這個家每期從 22 號起）：用回報那天的每分價，造成的人付、收拾的人拿；還沒人收的留在基金
  const h = (await db.first<B.HouseRow>(`SELECT * FROM house WHERE token = ?`, tok))!;
  const snap = await BOOKS.snapshot(db, h, t0 + 2);
  const price = snap.led.days.get("2026-12-22")!.price!;
  const want1 = Math.round(2 * 0.625 * price), want3 = Math.round(2 * 0.25 * price), want4 = Math.round(10 * (6 / 7) * price);
  check(`還沒結算時基金含還沒人收的浴室 ${want4} 元`, fundBefore >= want4);
  const s1 = await overview(tok, epoch(TZ, 2027, 1, 22, 1));
  const ms = Object.fromEntries(s1.books.bills.map((x: any) => [x.member_id, x.mess]));
  check(`髒亂進帳單：阿安 ${ms[A]}（自己收自己的）、阿博 +${ms[B]}（客廳 ${want1}＋浴室 ${want4}）、阿丙 ${ms[C]}（收了客廳）`,
    ms[A] === 0 && ms[B] === want1 + want4 && ms[C] === -want1);
  const pr = await db.first<{ fund_after: number }>(`SELECT fund_after FROM period WHERE house_id = ? AND start_day = '2026-12-22'`, h.house_id);
  check(`還沒人收的浴室 ${want4} 元留在基金（結算後基金 ${pr!.fund_after}）`, pr!.fund_after >= want4);
  const bl = s1.books.bills.find((x: any) => x.member_id === B);
  check("帳單明細列出每一筆髒亂", bl.detail.mess.length === 2 && bl.detail.mess.every((x: any) => x.role === "caused"));
  const photos = async (id: number) => (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM mess_photo WHERE mess_id = ?`, id))!.n;
  check("兩邊都結算完的照片刪掉，還沒人收的留著", await photos(m1.mess_id) === 0 && await photos(m3.mess_id) === 0 && await photos(m4.mess_id) === 2);
  check("結算過的不能補拍", (await multi(`/messes/${m4.mess_id}/raise`, { k: "12" }, 1, epoch(TZ, 2027, 1, 22, 2), c)).data.code === 51425);
  check(`阿安自己收自己的那筆（${want3} 元）一進一出`, want3 > 0 && bl.detail.mess.every((x: any) => x.mess !== m3.mess_id)
    && s1.books.bills.find((x: any) => x.member_id === A).detail.mess.filter((x: any) => x.mess === m3.mess_id).reduce((n: number, x: any) => n + x.money, 0) === 0);

  // 下一期阿安收掉浴室：從基金拿
  await multi(`/messes/${m4.mess_id}/clean`, {}, 1, epoch(TZ, 2027, 1, 23, 12), a);
  const s2 = await overview(tok, epoch(TZ, 2027, 2, 22, 1));
  const ms2 = Object.fromEntries(s2.books.bills.map((x: any) => [x.member_id, x.mess]));
  const r4 = await db.first<{ clean_settled_in: number | null; money: number }>(`SELECT clean_settled_in, money FROM mess WHERE mess_id = ?`, m4.mess_id);
  check(`下一期阿安收掉浴室：從基金拿 ${-ms2[A]} 元，阿博不會再付一次`, ms2[A] === -want4 && (ms2[B] ?? 0) === 0
    && r4!.clean_settled_in != null && r4!.money === want4);
  const prevB = s1.books.bills.find((x: any) => x.member_id === B);
  const oldB = (s2.books.unpaid_bills ?? []).find((x: any) => x.member_id === B && x.period_id === prevB.period_id);
  check("上一期沒標記繳了的帳單換期後還看得到", !!oldB && oldB.period_id !== s2.books.period.period_id && oldB.total === prevB.total);

  // 匯出、匯入帶著髒亂
  const ex = (await api("GET", `/api/h/${tok}/export`, undefined, epoch(TZ, 2027, 2, 22, 3), "1.2.3.4", a)).data;
  const im = (await api("POST", "/api/import", ex, epoch(TZ, 2027, 2, 22, 3), "9.9.9.8")).data;
  const cnt = async (token: string) => (await db.first<{ n: number; c: number }>(`SELECT COUNT(*) AS n,
    (SELECT COUNT(*) FROM mess_causer x JOIN mess y ON y.mess_id = x.mess_id JOIN house z ON z.house_id = y.house_id WHERE z.token = ?) AS c
    FROM mess m JOIN house h ON h.house_id = m.house_id WHERE h.token = ?`, token, token))!;
  const [n0, n1] = [await cnt(tok), await cnt(im.token)];
  check(`匯出、匯入帶著髒亂紀錄（${n1.n} 筆、${n1.c} 個造成的人）`, ex.version === 5 && n0.n === 4 && n1.n === 4 && n1.c === n0.c);
}

/** 數一次請求用了幾個查詢 */
const countQueries = (d1: D1Database, hit: () => void) => new Proxy(d1, { get(t: any, k) {
  if (k === "prepare") return (sql: string) => { hit(); return t.prepare(sql); };
  const v = t[k]; return typeof v === "function" ? v.bind(t) : v;
} }) as D1Database;

async function testFinalizeBudget() {
  console.log("十七、很多筆同時過評分期：打開一次網頁不超過 D1 免費方案的 50 個查詢");
  const { h, ids: [a, b, c], ch } = await makeHouse("大量定分", "2026-12-20", 3);
  await B.ensure(db, h, NOW);   // 第一張帳單在建家後第一次打開網頁時就開好了
  const t0 = NOW + 3600;
  const dish = (await db.first<{ chore_type_id: number }>(`INSERT INTO chore_type (house_id, name, kind, interval_days, full_points, active_from)
    VALUES (?, '洗碗', 'per_use', 1, 1, ?) RETURNING chore_type_id`, h.house_id, t0 - 86400))!.chore_type_id;
  // 洗碗 30 筆：每筆阿博、阿丙各一條交易，48 小時沒人駁回一起成立
  for (let i = 0; i < 30; i++) await R.completeChore(db, h, dish, a, t0 + i * 60, { doneAt: t0 + i * 60, quote: 30 });
  const mops: number[] = [];
  for (let i = 0; i < 6; i++) {
    const at = t0 + 3600 + i * 600;
    mops.push((await R.completeChore(db, h, ch[0], b, at, { doneAt: at })).done_id);
    await R.rateChore(db, h, mops[i], c, 0, null, at + 60);   // 只有 C 評 0，A 沒評，先不公布
  }
  const t7 = t0 + 3 * 3600;
  const last = await R.completeChore(db, h, ch[0], a, t7, { doneAt: t7 });
  let n = 0;
  const counted = countQueries(d1, () => n++);
  for (const x of [b, c]) await U.seen(db, h, x, t7);   // 兩個付錢的人都打開看到了
  const later = t7 + 49 * 3600;
  const r1 = await handle(new Request(`https://test.local/api/h/${h.token}/overview`), { ...env, DB: counted }, later);
  check(`37 筆紀錄、60 條交易同時到期，打開一次網頁用了 ${n} 個查詢（上限 50）`, r1.status === 200 && n <= 50);
  n = 0;
  await handle(new Request(`https://test.local/api/h/${h.token}/overview`), { ...env, DB: counted }, later);
  check(`第二次打開用了 ${n} 個查詢`, n <= 40);
  for (let i = 0; i < 3; i++) await handle(new Request(`https://test.local/api/h/${h.token}/overview`), env, later + i);
  const rows = await db.all<{ done_id: number; status: string; factor: number; points: number }>(
    `SELECT d.done_id, d.status, d.factor, d.points FROM chore_done d JOIN chore_type c ON c.chore_type_id = d.chore_type_id WHERE c.house_id = ?`, h.house_id);
  const by = new Map(rows.map((r) => [r.done_id, r]));
  const dishes = rows.filter((r) => !mops.includes(r.done_id) && r.done_id !== last.done_id);
  const snap = await B.snapshot(db, h, later + 5);
  const want = 4;   // 12/20～12/23（最後一筆在 12/23 凌晨，算到當天）每天 1 分：前面 6 筆評 0，全部留給最後一筆
  check("洗碗 30 筆都滿分定案", dishes.length === 30 && dishes.every((r) => r.status === "confirmed" && r.factor === 1 && r.points === 1));
  const lines = await db.all<{ state: string; how: string }>(`SELECT l.state, l.how FROM job_line l JOIN job j ON j.job_id = l.job_id WHERE j.house_id = ?`, h.house_id);
  check("60 條交易都照登記的成立", lines.length === 60 && lines.every((l) => l.state === "done" && l.how === "silent"));
  check("拖地 6 筆評 0 的都退回", mops.every((id) => by.get(id)!.status === "rejected"));
  check(`最後一筆拖地接手前面 6 筆的天數：${snap.recPoints.get(last.done_id)!.toFixed(3)} 分`,
    by.get(last.done_id)!.status === "confirmed" && Math.abs(snap.recPoints.get(last.done_id)! - want) < 1e-3);
}

async function testRobust() {
  console.log("二十、壞資料、連按：不會 500、不會重複");
  const { tok, codes: [a, b] } = await threeHouse("壞資料家");
  const raw = await handle(new Request(`https://test.local/api/h/${tok}/presence`, { method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "1.2.3.4", "x-member-code": a }, body: "null" }), env, NOW);
  check("送 null 當資料：回 400，不是 500", raw.status === 400 && (await raw.json() as any).code === 40000);
  const o = await overview(tok);
  const ch = o.chores.find((x: any) => x.kind !== "per_use").chore_type_id;
  check("備註送數字：回 400", (await api("POST", `/api/h/${tok}/chores/${ch}/done`, { note: 5 }, NOW, "1.2.3.4", b)).status === 400);
  const rs = await Promise.all([1, 2, 3].map(() => api("POST", `/api/h/${tok}/chores/${ch}/done`, {}, NOW, "1.2.3.4", b)));
  check("連按「做了」三下：只登記一筆", rs.filter((r) => r.status === 200).length === 1 && rs.filter((r) => r.data.code === 50115).length === 2);
  check("過兩分鐘再登記一次可以", (await api("POST", `/api/h/${tok}/chores/${ch}/done`, {}, NOW + 120, "1.2.3.4", b)).status === 200);
  // 申請加入連按
  const h2 = (await api("POST", "/api/houses", NEW_HOUSE, NOW, "20.9.9.9")).data;
  const o2 = await overview(h2.token);
  const sp = o2.spaces.find((x: any) => x.name === "阿博的房間").space_id;
  const js = await Promise.all([1, 2, 3].map(() => api("POST", `/api/h/${h2.token}/join`,
    { name: "阿博", space_id: sp, agree: true, settings_rev: o2.house.settings_rev }, NOW, "20.9.9.8")));
  check("連按「申請加入」三下：只有一筆申請", js.filter((r) => r.status === 201).length === 1 && js.filter((r) => r.data.code === 50834).length === 2);
  // 被改壞的匯出檔
  const ex = (await api("GET", `/api/h/${tok}/export`, undefined, NOW, "1.2.3.4", a)).data;
  const before = (await d1.prepare("SELECT COUNT(*) AS n FROM member").first<{ n: number }>())!.n;
  const im = await api("POST", "/api/import", { ...ex, member: ex.member.map((m: any, i: number) => (i ? m : { ...m, name: null })) }, NOW, "9.9.9.7");
  const after = (await d1.prepare("SELECT COUNT(*) AS n FROM member").first<{ n: number }>())!.n;
  check("改壞的匯出檔：回 400、什麼都沒寫進去", im.status === 400 && im.data.code === 50044 && before === after, JSON.stringify(im));
  check("總租金不是數字：回 400", (await api("POST", "/api/import", { ...ex, house: { ...ex.house, total_rent: "x" } }, NOW, "9.9.9.6")).data.code === 50041);
}

async function testTogether() {
  console.log("二十一、幾個人一起做：對方確認後平分、不能互評、結算後鎖住；帳單點得開每一項算式");
  const { h, ids: [a, b, c, d], ch } = await makeHouse("一起做");
  await B.ensure(db, h, day("2026-09-02"));
  const log = (chore: number, who: number, dd: string, withIds: number[]) => R.completeChore(db, h, chore, who, day(dd, 21), { doneAt: day(dd, 20), withIds });
  const state = async (id: number) => Object.fromEntries((await db.all<{ member_id: number; state: string }>(`SELECT member_id, state FROM chore_done_with WHERE done_id = ?`, id)).map((x) => [x.member_id, x.state]));
  const r1 = await log(ch[0], a, "2026-09-10", [b, c, a]);
  check("加自己不算；被加的人先是「等確認」", same(await state(r1.done_id), { [b]: "asked", [c]: "asked" }));
  let snap = await B.snapshot(db, h, day("2026-09-10", 22));
  check("還沒確認：10 分先全部算登記的人", Math.abs(snap.live[a].done_points - 10) < 1e-9 && snap.live[b].done_points === 0);
  await R.answerWith(db, h, r1.done_id, b, true, day("2026-09-10", 22));
  snap = await B.snapshot(db, h, day("2026-09-10", 22));
  check("B 確認：A、B 各 5 分", Math.abs(snap.live[a].done_points - 5) < 1e-9 && Math.abs(snap.live[b].done_points - 5) < 1e-9 && Math.abs(snap.live[a].done - snap.live[b].done) < 1e-9);
  await expectError(() => R.rateChore(db, h, r1.done_id, b, 0, null, day("2026-09-10", 23)), 50211, "一起做的人不能評這筆");
  await expectError(() => R.rateChore(db, h, r1.done_id, c, 0, null, day("2026-09-10", 23)), 50211, "還沒回答的人也不能評");
  await expectError(() => R.answerWith(db, h, r1.done_id, d, true, day("2026-09-10", 23)), 50124, "沒被加的人不能自己說有做");
  await R.answerWith(db, h, r1.done_id, c, false, day("2026-09-10", 23));
  await R.rateChore(db, h, r1.done_id, c, 0.7, null, day("2026-09-10", 23));
  await R.answerWith(db, h, r1.done_id, c, true, day("2026-09-10", 23));
  check("C 說沒有 → 評了分 → 改口說有：他評的分拿掉", !(await db.first(`SELECT 1 AS x FROM chore_rating WHERE done_id = ?`, r1.done_id)));
  await R.answerWith(db, h, r1.done_id, c, false, day("2026-09-10", 23));
  const early = await R.rateChore(db, h, r1.done_id, d, 1, null, day("2026-09-10", 23)), last = await R.rateChore(db, h, r1.done_id, c, 1, null, day("2026-09-10", 23));
  check("能評的人（C、D）都評完就公布，不等一起做的 B", early.released === false && last.released === true);
  await expectError(() => U.setAbsence(db, h, me(b), { day: "2026-09-10" }, day("2026-09-11")), 51205, "確認一起做的那天不能登記不在家");
  await U.setAbsence(db, h, me(d), { day: "2026-09-20" }, day("2026-09-19"));
  await expectError(() => log(ch[0], a, "2026-09-20", [d]), 50122, "那天不在家的人不能加");
  const per = (await db.first<{ chore_type_id: number }>(`INSERT INTO chore_type (house_id, name, kind, interval_days, full_points, active_from)
    VALUES (?, '洗碗', 'per_use', 1, 1, ?) RETURNING chore_type_id`, h.house_id, day("2026-09-01", 0)))!.chore_type_id;
  await expectError(() => log(per, a, "2026-09-20", [b]), 50120, "幫人做的事各記各的，不能加一起做的人");
  const r2 = await log(ch[1], c, "2026-09-30", [d]);   // D 一直沒回答
  // 順便收的髒亂：錢也平分
  const m1 = await M.report(db, h, me(a), { chore_type_id: ch[0], k: 3, causers: [d], photos: PHOTO }, day("2026-09-20", 8));
  const r3 = await R.completeChore(db, h, ch[0], a, day("2026-09-30", 21), { doneAt: day("2026-09-30", 20), withIds: [b], messes: [m1.mess_id], photos: PHOTO });
  await R.answerWith(db, h, r3.done_id, b, true, day("2026-09-30", 22));
  await B.ensure(db, h, day("2026-10-01", 1));
  let bl = await bill(h, "2026-10-01");
  check("期末那筆還在評分：順便收的髒亂也等它（誰一起做還沒定）", bl.A.mess === 0 && bl.B.mess === 0 && !!(await db.first(`SELECT 1 AS x FROM mess WHERE mess_id = ? AND clean_settled_in IS NULL`, m1.mess_id)));
  check(`第一期：A、B 各拿 5 分（A ${bl.A.layer1}、B ${bl.B.layer1}）`, bl.A.layer1 === bl.B.layer1 && bl.A.layer1 < bl.C.layer1);
  const dA = JSON.parse(bl.A.detail);
  const sum = (xs: { money: number }[]) => xs.reduce((n, x) => n + x.money, 0);
  check("第一層點得開：每件家事該做的加起來 = 該做的錢，做過的加起來 = 做的錢", Math.abs(sum(dA.owe_by) - dA.owe) < 0.05 && Math.abs(sum(dA.did) - dA.done) < 0.05
    && dA.owe_by.length === 2 && dA.did.length === 1 && dA.did[0].n === 2 && dA.did[0].what === "拖地");
  check("基本房租點得開：房間 ＋ 公共 = 帳單上的數字", Math.abs(dA.base.room + dA.base.shared + dA.base.hold - bl.A.base) < 1 && dA.base.room === 1000 && dA.base.days === 31 && dA.base.of === 31);
  check("每分價點得開：公共租金 ÷ 全部分數", Math.abs(dA.public_rent / dA.all_points - dA.price) < 0.01);
  await expectError(() => R.answerWith(db, h, r1.done_id, c, true, day("2026-10-01", 2)), 50123, "結算過就不能再改");
  const t = day("2026-11-02");
  await R.finalizeDue(db, h, t); await M.due(db, h, t); await B.ensure(db, h, t);
  const paid = bl.D.mess;   // D 那邊在投票結束那期就付了，錢先放基金
  bl = await bill(h, "2026-11-01");
  const dC = JSON.parse(bl.C.detail), dD = JSON.parse(bl.D.detail);
  check("D 一直沒回答：分數全部算登記的 C", dC.did.some((x: any) => x.n === 1 && x.what === "倒垃圾") && dD.did.length === 0 && (await state(r2.done_id))[d] === "asked");
  check(`順便收的髒亂 A、B 平分（A ${bl.A.mess}、B ${bl.B.mess}），D 上一期付了 ${paid}`, paid > 0 && bl.A.mess + bl.B.mess === -paid && Math.abs(bl.A.mess - bl.B.mess) <= 1);
}
const PHOTO = [{ width: 4, height: 4, full: new Uint8Array([1]), thumb: new Uint8Array([1]) }] as any;

async function testMessVotes() {
  console.log("二十二、髒亂的量：只算有填的人");
  const { h, ids: [a, b, c, d], ch } = await makeHouse("髒亂投票", "2026-12-01");
  const k = async (id: number) => (await db.first<{ k_final: number | null }>(`SELECT k_final FROM mess WHERE mess_id = ?`, id))!.k_final;
  const t = day("2026-12-10");
  const m1 = await M.report(db, h, me(a), { chore_type_id: ch[0], k: 6, causers: [b], photos: PHOTO }, t);
  await M.vote(db, h, me(b), m1.mess_id, { k: 2 }, t + 60);
  await U.seen(db, h, b, t + 100);
  await M.due(db, h, t + 100 + 48 * 3600);
  check("A 回報 6 天、B 填 2 天、另外兩人沒填：取 4 天（以前沒填的都算 6，會變成 6 天）", await k(m1.mess_id) === 4);
  const m2 = await M.report(db, h, me(a), { chore_type_id: ch[0], k: 6, causers: [b, c], photos: PHOTO }, t);
  await U.seen(db, h, b, t + 100);
  await M.due(db, h, t + 100 + 49 * 3600);
  check("兩個人造成的：只有一個看到，還不倒數", await k(m2.mess_id) === null);
  await M.due(db, h, t + 7 * 86400);
  check("一直沒人打開、沒人填：7 天後照回報的人估的", await k(m2.mess_id) === 6);
  const m3 = await M.report(db, h, me(d), { chore_type_id: ch[0], k: 3, causers: [d], photos: PHOTO }, t);
  await M.due(db, h, t + 48 * 3600);
  check("自己回報自己：不用等看到，48 小時就定", await k(m3.mess_id) === 3);
}

async function testFinalSheet() {
  console.log("二十三、搬走的最後結算單：一張、一個金額；搬走後本人還能標記");
  const { tok, codes: [a, b, c] } = await threeHouse("結清家");
  let o = await overview(tok);
  const [A, B2, C] = o.members.map((m: any) => m.member_id);
  await api("POST", `/api/h/${tok}/move-out`, { day: "2027-01-10" }, epoch(TZ, 2026, 12, 30), "1.2.3.4", b);   // 最後住 1/9；通知期到 1/29
  o = await overview(tok, epoch(TZ, 2026, 12, 31));
  let f = o.books.finals.find((x: any) => x.member_id === B2);
  check(`最後一期還沒結算：估算 ${f.total} 元，通知期到 1/29，所以 2/22 才出正式金額`, f.status === "estimate" && f.ready_on === "2027-02-22" && o.books.finals.length === 1);
  check(`通知期跨到下一期的 ${f.notice_days} 天房租先算進去`, f.notice_days === 8 && f.notice === Math.round(3000 * 8 / 31));
  const trash = o.chores.find((x: any) => x.name === "倒垃圾").chore_type_id;
  await api("POST", `/api/h/${tok}/chores/${trash}/done`, {}, epoch(TZ, 2027, 1, 5), "1.2.3.4", b);
  const est = (await overview(tok, epoch(TZ, 2027, 1, 21, 20))).books.finals.find((x: any) => x.member_id === B2);
  o = await overview(tok, epoch(TZ, 2027, 1, 22, 9));
  f = o.books.finals.find((x: any) => x.member_id === B2);
  check(`1/22 結算後還有通知期那 8 天的房租：還是估算，跟前一天差 2 元以內（${est.total} → ${f.total}）`, f.status === "estimate" && f.ready_on === "2027-02-22" && Math.abs(f.total - est.total) <= 2);
  o = await overview(tok, epoch(TZ, 2027, 2, 22, 9));
  f = o.books.finals.find((x: any) => x.member_id === B2);
  const mine = [...o.books.bills, ...o.books.unpaid_bills].filter((x: any) => x.member_id === B2 && !x.paid_at).reduce((n: number, x: any) => n + x.total, 0);
  check(`結算後的正式金額 ${f.total} 元 = 還沒標記的帳單加起來；跟最早的估算 ${est.total} 差 2 元以內`, f.status === "final" && f.total === mine && Math.abs(f.total - est.total) <= 2, JSON.stringify([f, est]));
  const pay = (id: number, body: any, code: string) => api("POST", `/api/h/${tok}/final/${id}/pay`, body, epoch(TZ, 2027, 2, 22, 10), "1.2.3.4", code);
  check("旁人不能標記", (await pay(B2, { method: "cash", total: f.total }, c)).data.code === 50603);
  check("金額跟看到的不一樣就要重看", (await pay(B2, { method: "cash", total: f.total + 1 }, b)).data.code === 50606);
  check("搬走的人自己可以標記結清（一次全部）", (await pay(B2, { method: "cash", total: f.total }, b)).status === 200);
  check("沒有代碼不能標記", (await api("POST", `/api/h/${tok}/final/${B2}/pay`, { method: "cash", total: 1 }, epoch(TZ, 2027, 2, 22, 10), "1.2.3.4")).status === 401);
  o = await overview(tok, epoch(TZ, 2027, 2, 22, 11));
  f = o.books.finals.find((x: any) => x.member_id === B2);
  check("結清後金額是 0、不再列在沒繳的帳單", f.status === "settled" && f.total === 0 && !o.books.unpaid_bills.some((x: any) => x.member_id === B2));
  check("搬走的人還是不能登記家事", (await api("POST", `/api/h/${tok}/chores/${trash}/done`, {}, epoch(TZ, 2027, 2, 22, 11), "1.2.3.4", b)).data.code === 51002);
  o = await overview(tok, epoch(TZ, 2027, 4, 1));
  check("結清很久以後不再顯示", !o.books.finals.some((x: any) => x.member_id === B2));
  void A; void C; void a;
}

async function testPhotosOff() {
  console.log("二十四、關掉照片上傳的網站：不收照片，其他照常");
  const { tok, codes: [a, b] } = await threeHouse("沒照片家");
  const off = { ...env, PHOTOS: "off" };
  const send = async (path: string, fields: Record<string, string>, photo: boolean, code: string, extra = "0") => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.append(k, v);
    if (photo) { f.append(`full${extra}`, new Blob([jpeg(1280, 720) as unknown as ArrayBuffer]), "a.jpg"); f.append(`thumb${extra}`, new Blob([jpeg(320, 180) as unknown as ArrayBuffer]), "b.jpg"); }
    const r = await handle(new Request(`https://test.local/api/h/${tok}${path}`, { method: "POST", body: f, headers: { "x-member-code": code } }), off, NOW);
    return { status: r.status, data: await r.json() as any };
  };
  let o = await overview(tok);
  const [A, B2] = o.members.map((m: any) => m.member_id), mop = o.chores.find((x: any) => x.name === "拖地").chore_type_id;
  check("相簿不能上傳", (await send("/photos", {}, true, a, "")).data.code === 51111);
  const rep = { chore_type_id: String(mop), k: "2", causers: JSON.stringify([B2]) };
  check("髒亂附照片會被擋、不附照片可以回報", (await send("/messes", rep, true, a)).data.code === 51111 && (await send("/messes", rep, false, a)).status === 201);
  await db.run(`UPDATE chore_type SET photo_rule = 'required' WHERE chore_type_id = ?`, mop);
  const id = (await db.first<{ mess_id: number }>(`SELECT MAX(mess_id) AS mess_id FROM mess`))!.mess_id;
  const dn = await handle(new Request(`https://test.local/api/h/${tok}/chores/${mop}/done`, { method: "POST", headers: { "x-member-code": b }, body: JSON.stringify({ messes: [id] }) }), off, NOW + 60);
  check("設定要照片的家事也能登記、順便收髒亂不用「後」的照片", dn.status === 200);
  const ov = await (await handle(new Request(`https://test.local/api/h/${tok}/overview`), off, NOW + 61)).json() as any;
  o = await overview(tok, NOW + 61);
  check("網頁知道要藏起上傳按鈕", ov.photos_on === false && o.photos_on === true);
  void A;
}

function testVersion() {
  const read = (p: string) => readFileSync(new URL(p, import.meta.url).pathname, "utf8");
  const v = JSON.parse(read("../package.json")).version;
  check(`網頁上的版本號跟 package.json 一樣（${v}），更新紀錄也有這一版`, read("../public/app.js").includes(`const VERSION = "${v}"`) && read("../CHANGELOG.md").includes(`## ${v}`));
}

async function testOldExports() {
  console.log("二十六、以前每一版的匯出檔都讀得進來，帳一元不差");
  const dir = new URL("./fixtures/", import.meta.url).pathname;
  const files = readdirSync(dir).filter((f) => /^export-v\d+\.json$/.test(f)).sort();
  check(`現在的格式（第 ${H.EXPORT_VERSION} 版）有存樣本；改格式時跑 node test/make-fixture.ts`, files.includes(`export-v${H.EXPORT_VERSION}.json`));
  for (const [i, f] of files.entries()) {
    const { now, expect, data } = JSON.parse(readFileSync(dir + f, "utf8"));
    const im = await api("POST", "/api/import", data, now, `9.9.8.${i}`);
    const o = await overview(im.data.token, now);
    const got = Object.fromEntries(o.books.bills.map((b: any) => [o.members.find((m: any) => m.member_id === b.member_id).name, b.total]));
    check(`${f}：帳單 ${JSON.stringify(got)}、基金 ${o.books.fund}`, im.status === 201 && o.books.fund === expect.fund && Object.keys(expect.bills).every((n) => got[n] === expect.bills[n]));
    const ex = await (await handle(new Request(`https://test.local/api/h/${im.data.token}/export`), env, now)).json() as any;
    const v = await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM mess_vote v JOIN mess m ON m.mess_id = v.mess_id JOIN house h ON h.house_id = m.house_id WHERE h.token = ?`, im.data.token);
    check(`${f}：匯出檔看不到誰投了什麼（資料庫裡有 ${v!.n} 票）、也看不到別人的報價`, v!.n > 0
      && ["chore_rating", "job_vote", "mess_vote", "mess_clear"].every((t) => ex[t].length === 0) && ex.job_offer.length > 0 && ex.job_offer.every((x: any) => x.quote === null));
    const n = await overview(im.data.token, now + 40 * 86400);
    check(`${f}：匯入後過了一期，照常結算、開出下一期的帳單`, n.books.history.length === o.books.history.length + 1 && n.books.bills.length === o.books.bills.length);
  }
}

async function testDemo() {
  console.log("二十五、一鍵試玩：四個人、一個多月的紀錄，帳是真的算出來的，7 天後自動刪");
  const before = await db.first<{ w: number }>(`SELECT COALESCE(SUM(rows_written), 0) AS w FROM usage_day`);
  for (const [lang, t] of [["zh", NOW], ["en", epoch(TZ, 2027, 3, 31, 0, 5)], ["zh", epoch(TZ, 2028, 3, 9, 23)]] as const) {
    let n = 0;
    const counted = countQueries(d1, () => n++);
    let most = 0;
    const r = await handle(new Request("https://test.local/api/demo", { method: "POST", body: JSON.stringify({ lang }), headers: { "cf-connecting-ip": `77.0.0.${t % 200}` } }), { ...env, DB: counted }, t);
    const d = await r.json() as any, made = n; n = 0;
    let o: any, times = 0;
    do {
      n = 0; times++;
      o = await (await handle(new Request(`https://test.local/api/h/${d.token}/overview`), { ...env, DB: counted }, t + 5)).json();
      most = Math.max(most, n);
    } while (o.again && times < 9);
    check(`${lang}：建立用了 ${made} 個查詢；第一次打開先結算再算畫面，分 ${times} 次，最多一次 ${most} 個（上限 50）`, r.status === 201 && !o.again && times === 2 && made <= 50 && most <= 50);
    const h = (await db.first<B.HouseRow>(`SELECT * FROM house WHERE token = ?`, d.token))!;
    const p = o.books.history;
    const s = (k: string) => o.books.bills.reduce((a: number, x: any) => a + x[k], 0);
    check(`上一期結算好了：第一層 ＋ 髒亂 ${s("layer1") + s("mess")} = 基金 ${p[0]?.fund_after}，第二層加起來 ${s("layer2")}，補差 ${s("trueup")}`,
      p.length === 1 && s("layer1") + s("mess") - s("refund") === p[0].fund_after && s("layer2") === 0 && s("trueup") === 0 && s("base") === 26000);
    const m = await handle(new Request(`https://test.local/api/h/${d.token}/me`, { headers: { "x-member-code": d.members[0].code } }), env, t + 6);
    const who = await m.json() as any;
    check("四個人都有代碼，試玩的人是主人兼代收人", d.members.length === 4 && who.member.member_id === d.members[0].member_id && o.house.owner_id === d.members[0].member_id
      && o.books.collector_id === d.members[0].member_id);
    const meId = d.members[0].member_id;
    check("有事等試玩的人：一筆交易、一筆髒亂、一筆「一起做」、還在評分的家事", o.books.jobs.some((j: any) => j.lines.some((l: any) => l.payer_id === meId && l.state === "open"))
      && o.books.messes.some((x: any) => x.k_final === null) && o.done.some((x: any) => x.withs.some((w: any) => w.id === meId && w.state === "asked"))
      && o.done.some((x: any) => x.status === "pending") && o.demo?.until != null);
    void h;
  }
  const after = await db.first<{ w: number }>(`SELECT COALESCE(SUM(rows_written), 0) AS w FROM usage_day`);
  console.log(`    （一個試玩的家大約寫 ${Math.round((after!.w - before!.w) / 3)} 列）`);
  const lim = await handle(new Request("https://test.local/api/demo", { method: "POST", body: "{}" }), { ...env, MAX_DEMOS_PER_DAY: "1" }, NOW + 60);
  check("每天的試玩名額用完：回 429", lim.status === 429);
  const cnt = async () => (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM house WHERE demo_at IS NOT NULL`))!.n;
  const all = (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM house WHERE demo_at IS NULL`))!.n;
  const was = await cnt();
  // 排程在 Cloudflare 上一次最多 50 個查詢：每一輪都不能超過，輪幾次就全部做完
  for (let i = 0, k = 0; i < 10; i++) {
    const c2 = countQueries(d1, () => k++); k = 0;
    await cron({ ...env, DB: c2 }, NOW + 5 * 86400 + i * 900, 49);
    if (k > 50) check(`排程第 ${i + 1} 輪用了 ${k} 個查詢`, false);
  }
  check("排程每一輪都不超過 50 個查詢", true);
  await cron(env, NOW + 6 * 86400);
  const mid = await cnt();
  let k = 0;
  for (let i = 0; i < 5; i++) { k = 0; await cron({ ...env, DB: countQueries(d1, () => k++) }, epoch(TZ, 2028, 3, 20) + i * 900, 49); if (k > 50) check(`刪家那輪用了 ${k} 個查詢`, false); }
  check("滿 7 天刪掉（三個一次刪完），一般的家不動", was === 3 && mid === 3 && await cnt() === 0 && (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM house WHERE demo_at IS NULL`))!.n === all);
}

try {
  await testPeriodSettle();
  await testPendingCarry();
  await testPeople();
  await testRetireRefund();
  await testConcurrency();
  const tok = await testHouseLinks();
  await testAddMemberAndSettle(tok);
  await testExportImportDelete(tok);
  await testTrialAndLimits();
  const gtok = await testGovernance();
  await testCodes(gtok);
  await testPhotos();
  await testRemember();
  await testEnglish();
  await testScoring();
  await testTrade();
  await testMess();
  await testFinalizeBudget();
  await testRobust();
  await testTogether();
  await testMessVotes();
  await testFinalSheet();
  await testPhotosOff();
  await testDemo();
  await testOldExports();
  testVersion();
  console.log(`\n全部通過（${passed} 項）`);
} finally {
  await mf?.dispose();
}
