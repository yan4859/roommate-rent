// 用算得出答案的範例驗證整套規則和 API。
//
//   npm test
//
// 範例：總租金 12,000；A 房間 4,000、B 房間 6,000、公共 2,000；
// 兩件家事各「15 天一次、23 分」，9 月 30 天 → G = 92，每分價 = 2000 ÷ 92 = 21.74 元。
// 月初每人照固定的錢繳（A 5,000、B 7,000）；月底少做的人付給多做的人。

import { readFileSync, readdirSync } from "node:fs";
import { MIG, NODE, openDb } from "./backend.ts";
import { AppError, Db } from "../src/db.ts";
import * as H from "../src/house.ts";
import { cron, handle } from "../src/index.ts";
import * as R from "../src/rules.ts";
import { epoch, stamp } from "../src/time.ts";
import * as B from "../src/books.ts";
import * as M from "../src/mess.ts";
import * as U from "../src/people.ts";
import * as Y from "../src/pay.ts";
import { hashCode } from "../src/auth.ts";
import { toEnglish } from "../src/i18n.ts";
const BOOKS = B;   // 測試裡 B 常常是室友阿博的編號

const TZ = "Asia/Taipei";
const NOW = epoch(TZ, 2026, 12, 22, 22, 0, 0);    // 測試裡的「現在」

let passed = 0;
function check(name: string, cond: boolean, detail = "") {
  if (!cond && process.env.KEEP) { console.log(`  ✗ ${name} ${detail.slice(0, 900)}`); return; }   // 開發時用：一次看完所有不對的
  if (!cond) throw new Error(`✗ ${name} ${detail}`);
  passed++;
  console.log(`  ✓ ${name}`);
}

const { d1, close } = await openDb();
console.log(`資料庫：${NODE ? "node:sqlite（自己架）" : "Miniflare D1（Cloudflare）"}`);
const env: H.Env = { DB: d1 };
const db = new Db(d1);

let seq = 0;
/** 每個家一位室友的代碼：看總覽、照片、匯出都要登入 */
const CODES: Record<string, string> = {};
const login = (tok: string) => ({ headers: { "x-member-code": CODES[tok] ?? "" } });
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
  CODES[token] = `TESTC0DE${String(seq).padStart(4, "0")}`;
  await db.run(`UPDATE member SET code_hash = ? WHERE member_id = ?`, await hashCode(CODES[token]), ids[0]);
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

/** 被扣掉的分數，同一個人再登記時要有人評過才拿得到（不然匿名評分擋不住沒做的人） */
async function testCutPoints() {
  console.log("被扣掉的分數不能自己拿回去：連登兩筆、評完再登、撤回重登、等換期再登");
  const T = (d: string, hh = 20, mm = 0) => day(d, hh) + mm * 60;
  const did = async (h: B.HouseRow, start: string) => JSON.parse((await bill(h, start)).A.detail).done_points;
  const settle = async (h: B.HouseRow, t: number) => { await R.finalizeDue(db, h, t); await B.ensure(db, h, t); };
  const zero = async (h: B.HouseRow, id: number, who: number[], t: number, level = 0) => { for (const x of who) await R.rateChore(db, h, id, x, level, null, t); };
  const fresh = async (n: string) => { const x = await makeHouse(n); await B.ensure(db, x.h, day("2026-09-02")); return x; };
  const log = (h: B.HouseRow, c: number, who: number, t: number) => R.completeChore(db, h, c, who, t, {});

  { const { h, ids: [a, b, c, d], ch } = await fresh("連登兩筆");
    const x = await log(h, ch[0], a, T("2026-09-20")); await log(h, ch[0], a, T("2026-09-20", 20, 5));
    await zero(h, x.done_id, [b, c, d], T("2026-09-20", 21));
    await settle(h, day("2026-10-03"));
    check("連登兩筆、第一筆被評 0 分：第二筆拿不到", (await did(h, "2026-10-01")) === 0); }

  { const { h, ids: [a, b, c, d], ch } = await fresh("日期往前填");
    await log(h, ch[1], a, T("2026-09-05"));   // 之前好好做的，不受後來被扣的影響
    const x = await log(h, ch[0], a, T("2026-09-20")); await zero(h, x.done_id, [b, c, d], T("2026-09-20", 21));
    await R.completeChore(db, h, ch[0], a, T("2026-09-21"), { doneAt: T("2026-09-19") });
    const y = await log(h, ch[1], a, T("2026-09-22")); await zero(h, y.done_id, [b, c, d], T("2026-09-22", 21));
    await settle(h, day("2026-10-03"));
    check("被評 0 分以後，把日期往前填一天再登也拿不到；更早好好做的 5 分還在", (await did(h, "2026-10-01")) === 5); }

  { const { h, ids: [a, b, c, d], ch } = await fresh("評完再登");
    const x = await log(h, ch[0], a, T("2026-09-20")); await zero(h, x.done_id, [b, c, d], T("2026-09-20", 21));
    await log(h, ch[0], a, T("2026-09-25"));
    await settle(h, day("2026-09-28"));
    const mine = (await B.snapshot(db, await reload(h), day("2026-09-28"))).own.get(ch[0])?.[a];
    check(`評 0 分以後再登、沒人評：只拿新累積的 5 分；畫面給本人看的也是（9/26～9/28 的 ${mine?.pts} 分）`, mine?.pts === 3);
    await settle(h, day("2026-10-03"));
    check("帳單上 A 做了 5 分", (await did(h, "2026-10-01")) === 5);
    await log(h, ch[0], a, T("2026-10-05"));   // 換期以後再登：上一期被扣的還是拿不到，9/26 起的拿得到
    const y = await log(h, ch[1], b, T("2026-10-05"));
    await settle(h, day("2026-11-03"));
    check("等換期再登也拿不到（9/26～10/5 是 10 分）", (await did(h, "2026-11-01")) === 10 && y.done_id > 0);
    await log(h, ch[0], c, T("2026-11-05"));
    await settle(h, day("2026-12-03"));
    const dc = JSON.parse((await bill(h, "2026-12-01")).C.detail).done_points;
    check(`別人來做，留下的 20 分全部拿得到（20 ＋ 10/6～11/5 的 31 ＝ ${dc}）`, dc === 51); }

  { const { h, ids: [, b] } = await fresh("補登不在家");
    const told = () => db.all<{ data: string }>(`SELECT data FROM notice WHERE house_id = ? AND kind = 'away'`, h.house_id);
    await U.setAbsence(db, h, me(b), { days: ["2026-09-25"] }, day("2026-09-20"));
    check("事前登記不在家：不用通知", (await told()).length === 0);
    for (let k = 0; k < 2; k++) await U.setAbsence(db, h, me(b), { days: ["2026-09-06", "2026-09-07"] }, day("2026-09-20"));
    check("事後補登：全家收到一次通知，寫了哪幾天", (await told()).map((x) => x.data).join() === '{"from":"2026-09-06","until":"2026-09-07","n":2}'); }

  { const { h, ids: [a, b, c, d], ch } = await fresh("真的重做");
    const x = await log(h, ch[0], a, T("2026-09-20")); await zero(h, x.done_id, [b, c, d], T("2026-09-20", 21));
    const y = await log(h, ch[0], a, T("2026-09-21")); await zero(h, y.done_id, [b], T("2026-09-21", 21), 1);
    await settle(h, day("2026-10-03"));
    check("真的重做、有一位室友評滿分：21 分全部拿到", (await did(h, "2026-10-01")) === 21); }

  { const { h, ids: [a, b, c], ch } = await fresh("撤回重登");
    const x = await log(h, ch[0], a, T("2026-09-20")); await zero(h, x.done_id, [b, c], T("2026-09-20", 21));
    await R.undoChore(db, h, x.done_id, a, T("2026-09-20", 22)); await log(h, ch[0], a, T("2026-09-20", 23));
    const y = await log(h, ch[1], a, T("2026-09-20")); await R.undoChore(db, h, y.done_id, a, T("2026-09-20", 21));   // 沒人評過的，照舊當作沒登記過
    await log(h, ch[1], a, T("2026-09-20", 22));
    await settle(h, day("2026-10-03"));
    check("有人評過才撤回重登：拿不到；沒人評過的按錯撤回：重登照樣 20 分", (await did(h, "2026-10-01")) === 20); }
}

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
  check("打折留下的 9 分還在拖地上，下一個做的人會拿到", (left.accrued.get(ch[0])?.pts ?? 0) > 9);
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
  await expectError(() => Y.pay(db, h, me(c), pid, a, { method: "transfer" }, t), 50603, "別人的帳單只有代收人能標");
  await Y.pay(db, h, me(b), pid, a, { method: "transfer" }, t);
  await expectError(() => Y.pay(db, h, me(a), pid, a, { method: "cash" }, t), 50602, "標過的不能再標");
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

const api = async (method: string, path: string, body?: unknown, now = NOW, ip = "1.2.3.4", code?: string, e: H.Env = env, extra: Record<string, string> = {}) => {
  const headers: Record<string, string> = { "content-type": "application/json", "cf-connecting-ip": ip, ...extra };
  if (code) headers["x-member-code"] = code;
  const r = await handle(new Request(`https://test.local${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  }), e, now);
  const text = await r.text();
  let data: any = {};
  try { data = JSON.parse(text); } catch { data = text; }
  if (method === "POST" && path === "/api/houses" && data.code) CODES[data.token] = data.code;
  const cl = path.match(/^\/api\/h\/(\w+)\/claim$/);
  if (cl && data.code && r.status === 200) CODES[cl[1]] ??= data.code;
  return { status: r.status, data };
};

const NEW_HOUSE = {
  name: "測試公寓", total_rent: 12000, start_month: "2026-11", me: "阿安",
  rooms: [{ name: "阿安的房間", rent: 4000, mine: true }, { name: "阿博的房間", rent: 6000, ping: 6 }],
  commons: [{ name: "客廳", ping: 8 }],
};

/** 室友給的邀請連結（7 天有效） */
const guest = async (tok: string, now = NOW) => ({ "x-guest-key": (await api("POST", `/api/h/${tok}/invite`, {}, now, "1.2.3.4", CODES[tok])).data.key as string });
/** 新室友用邀請連結進來、看過規則、選空房申請加入；回傳他的個人代碼（還要過半同意才生效） */
async function join(tok: string, name: string, room: string, moveIn: string, now = NOW, ip = "1.2.3.4") {
  const key = await guest(tok, now);
  let o: any;
  do o = (await api("GET", `/api/h/${tok}/overview`, undefined, now, ip, undefined, env, key)).data; while (o.again);
  const sp = o.rooms.find((s: any) => s.name === room);
  return api("POST", `/api/h/${tok}/join`, { name, space_id: sp?.space_id, move_in: moveIn, agree: true, settings_rev: o.house.settings_rev }, now, ip, undefined, env, key);
}
/** 剛匯入的家：第一個人直接領代碼 */
async function claimFirst(tok: string, now = NOW) {
  const o = (await api("GET", `/api/h/${tok}/overview`, undefined, now)).data;
  return api("POST", `/api/h/${tok}/claim`, { member_id: o.unclaimed[0].member_id }, now);
}
/** 打開網頁：一期剛結束時伺服器先結算、回「再問一次」，網頁會自動接著問 */
const overview = async (tok: string, now = NOW, e: H.Env = env, code = CODES[tok]) => {
  for (let i = 0; i < 100; i++) {
    const r = await handle(new Request(`https://test.local/api/h/${tok}/overview`, { headers: { "x-member-code": code ?? "" } }), e, now), d = await r.json() as any;
    if (!d.again) return d;
  }
  throw new Error("一直叫網頁再問一次");
};
const openOf = (o: any, kind: string) => o.proposals.find((p: any) => p.kind === kind && ["open", "waiting"].includes(p.status));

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
  const noKey = await api("POST", `/api/h/${tok}/join`, { name: "阿博", space_id: o.spaces[1].space_id, move_in: "2026-12-22", agree: true, settings_rev: 0 });
  check("只有家的連結、沒有邀請：不能申請加入", noKey.status === 401 && noKey.data.code === 51013);
  const key = await guest(tok);
  const stale = await api("POST", `/api/h/${tok}/join`, { name: "阿博", space_id: o.spaces[1].space_id, move_in: "2026-12-22", agree: true, settings_rev: 99 }, NOW, "1.2.3.4", undefined, env, key);
  check("申請加入時看的設定不是最新的 → 要重新看", stale.data.code === 50832);
  const noAgree = await api("POST", `/api/h/${tok}/join`, { name: "阿博", space_id: o.spaces[1].space_id, move_in: "2026-12-22", settings_rev: 0 }, NOW, "1.2.3.4", undefined, env, key);
  check("沒勾「看過所有設定、同意」不能申請", noAgree.data.code === 50831);
  const past = await join(tok, "阿博", "阿博的房間", "2026-12-01");
  check("入住日不能比這個家開始記帳還早", past.data.code === 50031);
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
  const ex = await handle(new Request(`https://test.local/api/h/${tok}/export`, login(tok)), env, NOW);
  const data = await ex.json() as any;
  check(`匯出：${data.member.length} 位室友、${data.chore_done.length} 筆家事、${data.settlement.length} 次結算，不含連結和任何人的代碼`,
    ex.status === 200 && data.member.length === 3 && !JSON.stringify(data).includes(tok) && !JSON.stringify(data).includes("code_hash"));
  const im = await api("POST", "/api/import", data, NOW, "9.9.9.9");
  check("匯入成功，拿到新的家的代碼", im.status === 201 && im.data.token !== tok, JSON.stringify(im.data));
  // 匯入的家沒有人有代碼：第一個打開的人直接領，之後的人要有室友的邀請
  const d0 = (await api("GET", `/api/h/${im.data.token}/overview`)).data;
  check("匯入的家，大家都還沒有代碼：打開連結可以選自己是誰", d0.view === "none" && d0.unclaimed.length === 3);
  const codes: string[] = [(await claimFirst(im.data.token)).data.code];
  const noInv = await api("POST", `/api/h/${im.data.token}/claim`, { member_id: d0.unclaimed[1].member_id });
  check("有人領過以後，沒有邀請的不能再領", noInv.status === 401 && noInv.data.code === 51015
    && (await api("GET", `/api/h/${im.data.token}/overview`)).data.unclaimed.length === 0);
  const inv = await guest(im.data.token);
  for (const m of d0.unclaimed.slice(1)) codes.push((await api("POST", `/api/h/${im.data.token}/claim`, { member_id: m.member_id }, NOW, "1.2.3.4", undefined, env, inv)).data.code);
  const twice = await api("POST", `/api/h/${im.data.token}/claim`, { member_id: d0.unclaimed[0].member_id }, NOW, "1.2.3.4", undefined, env, inv);
  check("每個人領一次；領過的不能再領（別人不能搶）", codes.every((c) => /^[0-9A-Z]{12}$/.test(c)) && twice.data.code === 51006);
  const a = await overview(tok), b = await overview(im.data.token);
  const pick = (o: any) => ({ m: o.members.map((x: any) => [x.name, x.room, x.private_rent]), s: o.settlements.length,
    d: o.done.map((x: any) => [x.chore, x.member, x.points, x.status]), rent: o.house.public_rent,
    owner: o.members.find((m: any) => m.member_id === o.house.owner_id)?.name });
  check("匯入後的室友、房間、家事、結算、主人都跟原本一樣", same(pick(a), pick(b)));
  const jan = epoch(TZ, 2027, 1, 22, 10), ba = (await overview(tok, jan)).books, bb = (await overview(im.data.token, jan)).books;
  const sum = (bk: any) => bk.bills.map((x: any) => x.total);
  check(`匯入後帳單、這一期、基金都一樣（${sum(bb).join("、")}）`, same(sum(ba), sum(bb)) && ba.period.start === bb.period.start && ba.period.end === bb.period.end && ba.fund === bb.fund, JSON.stringify([sum(ba), ba.period, ba.fund, bb.period, bb.fund]));

  const del0 = await api("POST", `/api/h/${im.data.token}/proposals`, { ops: [{ op: "delete_house" }, { op: "house", name: "x" }] }, NOW, "1.2.3.4", codes[0]);
  check("刪除整個家要單獨送出", del0.data.code === 50812);
  const p = await api("POST", `/api/h/${im.data.token}/proposals`, { ops: [{ op: "delete_house" }] }, NOW, "1.2.3.4", codes[1]);
  await api("POST", `/api/h/${im.data.token}/proposals/${p.data.proposal_id}/vote`, { approve: true }, NOW, "1.2.3.4", codes[0]);
  check("誰都能提刪除，但過半不夠：三個人裡兩個同意時還在", (await api("GET", `/api/h/${im.data.token}/overview`)).status === 200);
  await api("POST", `/api/h/${im.data.token}/proposals/${p.data.proposal_id}/vote`, { approve: true }, NOW, "1.2.3.4", codes[2]);
  const gone = await api("GET", `/api/h/${im.data.token}/overview`);
  check("三個人都同意後刪除整個家（包含已結算的月份），連結就失效", gone.status === 404);
  const left = async () => (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM house WHERE deleting = 1`))!.n, was = await left();
  for (let i = 0; i < 7; i++) await cron(env, NOW + i * 900, 49);
  check("資料由排程接著清掉", was === 1 && await left() === 0);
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
    const o = await overview(us, t);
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
  await overview(h.token);   // 有人住進來後，帳單在下一次打開時重算
  return { tok: h.token as string, codes };
}

const D = 86400;
async function testGovernance() {
  console.log("十二、改設定：過半同意或沒人反對就生效、有人反對的等下一期、換家主、搬走、失聯");
  const { tok, codes: [a, b, c] } = await threeHouse("三人家");
  let o = await overview(tok);
  check("三個人都住進來了（過半同意就能住進來）", o.members.length === 3);
  const ids = o.members.map((m: any) => m.member_id);
  const post = (path: string, body: unknown, code: string, t = NOW) => api("POST", `/api/h/${tok}${path}`, body, t, "1.2.3.4", code);
  const vote = (id: number, approve: boolean, code: string, t = NOW) => post(`/proposals/${id}/vote`, { approve }, code, t);

  const nb = await post("/proposals", { ops: [{ op: "house", total_rent: 9900 }] }, b);
  check("不是主人不能改設定", nb.status === 403 && nb.data.code === 50822);
  const p = await post("/proposals", { ops: [{ op: "house", total_rent: 9900, when: "this" }, { op: "chore_add", name: "澆花", interval_days: 3, full_points: 1 }] }, a);
  check("主人送出兩項改動 → 還差一個人同意", p.status === 201 && p.data.status === "open");
  o = await overview(tok);
  const op = openOf(o, "settings");
  check(`網頁看得到改了什麼：總租金 ${op.data.ops[0].before.total_rent} → ${op.data.ops[0].total_rent}、新增家事「${op.data.ops[1].name}」；要 ${op.goal} 個人同意`,
    op.data.ops[0].before.total_rent === 12000 && op.data.ops[0].total_rent === 9900 && op.goal === 2 && same(op.waiting, [ids[1], ids[2]]) && o.house.total_rent === 12000);
  check("同時只能有一個設定改動在等同意", (await post("/proposals", { ops: [{ op: "house", name: "x" }] }, a)).data.code === 50805);
  // 兩個人同時按下同意：只會套用一次
  const [v1, v2] = await Promise.all([vote(op.proposal_id, true, b), vote(op.proposal_id, true, c)]);
  o = await overview(tok);
  check(`阿博、阿丙同時按同意 → 生效一次（總租金 ${o.house.total_rent}、設定版本 ${o.house.settings_rev}、澆花 ${o.chores.filter((x: any) => x.name === "澆花").length} 件）`,
    [v1, v2].some((x) => x.status === 200) && o.house.total_rent === 9900 && o.house.settings_rev === 1 && o.chores.filter((x: any) => x.name === "澆花").length === 1);
  check("結束的事不能再投", (await vote(op.proposal_id, true, b)).data.code === 50801);

  // 沒人反對：看到後 7 天自動通過；一直沒打開的人最多等 14 天
  const q = (await post("/proposals", { ops: [{ op: "house", name: "沉默家" }] }, a)).data;
  await opens(tok, b, NOW + D);
  check("阿博看到 7 天了、阿丙還沒打開：還在等", (await overview(tok, NOW + 9 * D)).house.name === "三人家");
  await opens(tok, c, NOW + 10 * D);
  check("阿丙第 10 天才打開：再等到第 14 天", (await overview(tok, NOW + 13 * D)).house.name === "三人家");
  await opens(tok, c, NOW + 13 * D);
  o = await overview(tok, NOW + 17 * D + 60);
  check("每個人看到後都過了 7 天、沒人反對：自動通過", o.house.name === "沉默家" && o.proposals.find((x: any) => x.proposal_id === q.proposal_id).status === "applied");
}

/** 同意規則裡跟期別、通知期、身分有關的 */
async function testMajority() {
  console.log("十二之二、有人反對、保護少數、換家主、失聯、家主搬走");
  const { tok, codes: [a, b, c] } = await threeHouse("過半家");
  const post = (path: string, body: unknown, code: string, t = NOW) => api("POST", `/api/h/${tok}${path}`, body, t, "1.2.3.4", code);
  const vote = (id: number, approve: boolean, code: string, t = NOW) => post(`/proposals/${id}/vote`, { approve }, code, t);
  let o = await overview(tok);
  const [A, B, C] = o.members.map((m: any) => m.member_id), room = (id: number) => o.spaces.find((x: any) => x.owner_id === id);

  // 過半通過、有人反對：下一期而且至少隔 7 天；反對的人 7 天內告知搬走，照舊的通知期和房租
  const p = (await post("/proposals", { ops: [{ op: "setting", notice_days: 60 }, { op: "space", space_id: room(C).space_id, private_rent: 4000 }] }, a)).data;
  check("阿丙反對：還差一個人，沒有直接取消", (await vote(p.proposal_id, false, c)).data.status === "open");
  const ap = await vote(p.proposal_id, true, b);
  o = await overview(tok);
  const w = o.proposals.find((x: any) => x.proposal_id === p.proposal_id);
  check(`過半通過、有人反對：等到下一期（${w.apply_at}）才生效`, ap.data.status === "waiting" && w.status === "waiting" && w.apply_at.startsWith("2027-01-22") && room(C).private_rent === 3000);
  check("已經通過的不能再改票", (await vote(p.proposal_id, false, b)).data.code === 50839);
  const go = await post("/move-out", { day: "2027-01-25" }, c, NOW + 3 * D);
  check(`反對的人 7 天內告知搬走：通知期照舊的 30 天（到 ${go.data.notice_end}）`, go.status === 200 && go.data.kept === true && go.data.notice_end === "2027-01-25");
  const jan = epoch(TZ, 2027, 1, 23, 12);
  o = await overview(tok, jan);
  const bill = (id: number) => o.books.bills.find((x: any) => x.member_id === id);
  check(`下一期起新規則生效；阿丙的房間還是照舊的 3,000 算（這期住 3 天：${JSON.stringify(bill(C)?.detail?.base?.room)}）`, room(C).private_rent === 4000
    && Math.abs((bill(C).detail.base.room ?? 0) - 3000 * 3 / 31) < 1, JSON.stringify(bill(C)));
  await post("/move-out", { cancel: true }, c, jan);

  // 投票換家主：任何人都能提、不用家主同意，但接手的人要同意
  const ow = (await post("/owner", { member_id: B }, c, jan)).data;
  check("阿丙提議換阿博當家主：阿博還沒同意，不會過", ow.status === "open");
  check("家主反對，過半同意還是會換", (await vote(ow.proposal_id, false, a, jan)).data.status === "open" && (await vote(ow.proposal_id, true, b, jan)).data.status === "applied"
    && (await overview(tok, jan)).house.owner_id === B);
  const back = (await post("/owner", { member_id: A }, b, jan)).data;
  check("家主自己轉：只要接手的人同意", (await vote(back.proposal_id, true, c, jan)).data.code === 50823 && (await vote(back.proposal_id, true, a, jan)).data.status === "applied");

  // 失聯：誰都能提；其他人過半同意後再等 7 天，他打開網頁就取消
  check("失聯的搬走日不能選未來", (await post("/proposals", { ops: [{ op: "move_out", member_id: C, move_out: "2027-02-10" }] }, b, jan)).data.code === 50303);
  check("自己搬走不走提案", (await post("/proposals", { ops: [{ op: "move_out", member_id: B }] }, b, jan)).data.code === 50838);
  const l1 = (await post("/proposals", { ops: [{ op: "move_out", member_id: C }] }, b, jan)).data;
  check("過半同意後還要等 7 天", (await vote(l1.proposal_id, true, a, jan)).data.status === "waiting");
  await opens(tok, c, jan + 2 * D);
  o = await overview(tok, jan + 8 * D);
  check("阿丙打開網頁 → 自動取消，他還住著", o.proposals.find((x: any) => x.proposal_id === l1.proposal_id).result === "blocked" && o.members.find((m: any) => m.member_id === C).move_out == null);
  check("被擋下以後 7 天內不能再提", (await post("/proposals", { ops: [{ op: "move_out", member_id: C }] }, b, jan + 3 * D)).data.code === 50849);
  const l2 = (await post("/proposals", { ops: [{ op: "move_out", member_id: C }] }, b, jan + 10 * D)).data;
  await vote(l2.proposal_id, true, a, jan + 10 * D);
  o = await overview(tok, jan + 17 * D + 60);
  const lm = o.members.find((m: any) => m.member_id === C);
  check(`真的沒出現：7 天後生效，房租算到提出那天（${lm.move_out}），不套通知期`, lm.move_out === "2027-02-02" && lm.lost === 1 && !lm.notice_end);

  // 家主兼代收人要搬走：不會被擋；到那天自動轉給住最久的人
  const mv = await post("/move-out", { day: "2027-03-20" }, a, jan + 18 * D);
  o = await overview(tok, epoch(TZ, 2027, 3, 20, 9), env, b);
  check("家主兼代收人直接告知搬走；搬走那天自動轉給阿博，基金還在前一位手上", mv.status === 200 && o.house.owner_id === B && o.books.collector_id === B && o.books.fund_with === A);
  await post("/collector", { received: true }, b, epoch(TZ, 2027, 3, 20, 10));
  check("阿博按「收到基金了」", (await overview(tok, epoch(TZ, 2027, 3, 20, 11), env, b)).books.fund_with === null);
  // 最後一個人也要走：自動解散，不會走不了
  const last = await post("/move-out", { day: "2027-04-25" }, b, epoch(TZ, 2027, 3, 21));
  o = await overview(tok, epoch(TZ, 2027, 3, 21, 1), env, b);
  check(`最後一個人也告知搬走：那天自動解散（${o.books.dissolve_on ?? o.house.dissolve_on}）`, last.status === 200 && (o.books.dissolve_on ?? o.house.dissolve_on) === "2027-04-25");
  await post("/move-out", { cancel: true }, b, epoch(TZ, 2027, 3, 22));
  o = await overview(tok, epoch(TZ, 2027, 3, 22, 1), env, b);
  check("他取消搬走：解散也跟著取消", (o.books.dissolve_on ?? o.house.dissolve_on) == null);
}

async function testCodes() {
  console.log("十三、忘記代碼：其他人過半同意、再等 3 天，本人能擋");
  const { tok, codes: [a, b, c] } = await threeHouse("代碼家");
  const reset = (name: string, t = NOW) => api("POST", `/api/h/${tok}/reset-code`, { name }, t);
  const o = await overview(tok), C = o.members[2].member_id;
  check("名字打錯：找不到", (await reset("阿丁")).data.code === 51005);
  const r = await reset("阿丙");
  check("阿丙換手機忘了代碼 → 打自己的名字申請，馬上拿到新代碼", r.status === 201 && /^[0-9A-Z]{12}$/.test(r.data.code));
  const p = openOf(await overview(tok), "reset_code");
  const vote = (id: number, code: string, t = NOW) => api("POST", `/api/h/${tok}/proposals/${id}/vote`, { approve: true }, t, "1.2.3.4", code);
  await vote(p.proposal_id, a);
  const v = await vote(p.proposal_id, b);
  const try1 = (t: number, code = r.data.code) => api("POST", `/api/h/${tok}/login`, { code }, t);
  check("兩個人都同意了，還要等 3 天；舊代碼照常能用", v.data.status === "waiting" && (await try1(NOW + D)).status === 401 && (await try1(NOW + D, c)).status === 200);
  const me = (await overview(tok, NOW + D, env, c)).notices;
  check("阿丙本人的手機會收到「有人要換你的代碼」", me.some((x: any) => x.kind === "reset_you") && !(await overview(tok, NOW + D)).notices.some((x: any) => x.kind === "reset_you"));
  const bl = await api("POST", `/api/h/${tok}/proposals/${p.proposal_id}/block`, {}, NOW + D, "1.2.3.4", c);
  await overview(tok, NOW + 4 * D);
  check("阿丙按「不是我」→ 擋下來，新代碼永遠不能用；7 天內不能再替他申請", bl.status === 200 && (await try1(NOW + 4 * D)).status === 401 && (await reset("阿丙", NOW + 5 * D)).data.code === 50849);
  const r2 = await reset("阿丙", NOW + 9 * D), p2 = openOf(await overview(tok, NOW + 9 * D), "reset_code");
  await vote(p2.proposal_id, a, NOW + 9 * D); await vote(p2.proposal_id, b, NOW + 9 * D);
  await overview(tok, NOW + 12 * D + 60);
  check("沒人擋：3 天後新代碼生效、舊的失效", (await try1(NOW + 13 * D, r2.data.code)).data.member_id === C && (await try1(NOW + 13 * D, c)).status === 401);
  const solo = (await api("POST", "/api/houses", { ...NEW_HOUSE, name: "一個人" }, NOW, "4.4.4.4")).data;
  check("只住一個人時不能用這個方法重設（沒有人能確認，不然拿到連結的人就能冒充）", (await api("POST", `/api/h/${solo.token}/reset-code`, { name: "阿安" })).data.code === 50835);
}

async function testViewing() {
  console.log("二十七、誰看得到什麼：只有連結、受邀的人、室友；換連結；陌生人打開、新裝置會通知");
  const { tok, codes: [a, b] } = await threeHouse("門口家");
  const get = (t = NOW, extra = {}, code?: string, tk = tok) => api("GET", `/api/h/${tk}/overview`, undefined, t, "1.2.3.4", code, env, extra);
  const dev = (x: string) => ({ "x-device": x.repeat(32), "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)" });
  const d = await get(NOW, dev("a"));
  check(`只有連結：看得到家名和有 ${d.data.house.people} 個人，沒有名字、房間、照片、帳`, d.data.view === "none" && same(Object.keys(d.data).sort(), ["house", "unclaimed", "view"])
    && same(Object.keys(d.data.house).sort(), ["name", "people", "token"]) && d.data.unclaimed.length === 0);
  await get(NOW + 60, dev("a"));
  const bot = await get(NOW + 60, { "x-device": "b".repeat(32), "user-agent": "facebookexternalhit/1.1;line-poker/1.0" });
  let o = await overview(tok, NOW + 120);
  const visits = o.notices.filter((x: any) => x.kind === "visit");
  check("陌生人打開連結：全家看得到一則（同一台一天一次、聊天軟體的預覽機器人不算）", bot.status === 200 && visits.length === 1 && visits[0].data.device === "iPhone");
  check("沒登入不能匯出", (await api("GET", `/api/h/${tok}/export`)).status === 401);

  // 請求觀看：任何一位室友同意就可以
  const ask = await api("POST", `/api/h/${tok}/ask-view`, { name: "小明" });
  const gk = { "x-guest-key": ask.data.key };
  check("還沒同意前跟只有連結一樣", (await get(NOW, gk)).data.view === "none");
  o = await overview(tok);
  const v = o.views.find((x: any) => x.name === "小明");
  await api("POST", `/api/h/${tok}/views/${v.grant_id}`, { allow: true }, NOW, "1.2.3.4", b);
  const g = (await get(NOW, gk)).data, txt = JSON.stringify(g);
  check("同意後看得到租金、房間、家事、設定；沒有帳單、照片、不在家、誰住哪間", g.view === "guest" && g.rooms.length === 3 && g.house.total_rent === 12000 && g.chores.length > 0
    && !/阿博|阿丙|bills|photos|absence|guest_rules|owner_id/.test(txt), txt.slice(0, 400));
  check("7 天後到期", (await get(NOW + 8 * D, gk)).data.view === "none");
  await api("POST", `/api/h/${tok}/views/${v.grant_id}`, { allow: false }, NOW, "1.2.3.4", a);
  check("室友可以提早收回", (await get(NOW, gk)).data.view === "none");

  // 換連結
  const inv = await guest(tok);
  const ch = (await api("POST", `/api/h/${tok}/link`, {}, NOW, "1.2.3.4", b)).data;
  check("換連結：舊連結只說換過了，邀請也失效", (await get()).data.code === 51014 && (await get()).status === 410 && (await get(NOW, inv, undefined, ch.token)).data.view === "none");
  const old = await get(NOW, {}, a);
  check("已經登入的手機用舊連結照樣進得去，而且拿到新的連結", old.data.view === "member" && old.data.house.token === ch.token);
  for (let i = 0; i < 2; i++) await api("POST", `/api/h/${ch.token}/link`, {}, NOW, "1.2.3.4", b);
  check("一天最多換 3 次", (await api("POST", `/api/h/${tok}/link`, {}, NOW, "1.2.3.4", b)).data.code === 51012);

  // 新裝置用了他的代碼：通知本人
  const me = (x: string, t: number) => api("GET", `/api/h/${tok}/me`, undefined, t, "1.2.3.4", b, env, dev(x));
  await me("c", NOW); await me("c", NOW + 60);
  const n1 = (await overview(tok, NOW + 61, env, b)).notices.filter((x: any) => x.kind === "device").length;
  await me("d", NOW + 70);
  const n2 = (await overview(tok, NOW + 71, env, b)).notices.filter((x: any) => x.kind === "device").length;
  check("第一台手機不通知；代碼在第二台用了才通知，只有本人看得到", n1 === 0 && n2 === 1 && !(await overview(tok, NOW + 71, env, a)).notices.some((x: any) => x.kind === "device"));
}

async function testPayments() {
  console.log("二十八、付款兩邊都按、分次繳、缺口有人先墊、還墊款照比例、按錯改回來");
  const { h, ids: [a, b, c, d] } = await makeHouse("付款家", "2026-12-01");   // 每人 2,500，A 是代收人
  const t = day("2026-12-03");
  await B.ensure(db, h, t);
  const pid = (await db.first<{ period_id: number }>(`SELECT period_id FROM period WHERE house_id = ?`, h.house_id))!.period_id;
  const pay = (who: number, m: number, body: any = {}) => Y.pay(db, h, me(who), pid, m, { method: "transfer", ...body }, t);
  const paid = async (m: number) => (await db.first<{ p: number | null }>(`SELECT paid_at AS p FROM bill_line WHERE period_id = ? AND member_id = ?`, pid, m))!.p != null;
  const money = () => Y.periodMoney(db, h, pid);
  check("B 按「我付了」：等代收人確認，還不算繳清", (await pay(b, b)).state === "claimed" && !(await paid(b)));
  await expectError(() => pay(b, b), 50607, "不能重複按「我付了」");
  await pay(a, b);
  check("代收人按「收到了」才算繳清", await paid(b));
  check("代收人自己那份：按一次就好", (await pay(a, a)).state === "confirmed" && await paid(a));
  await pay(c, c, { amount: 1000 }); await pay(a, c);
  let m = await money();
  check(`C 先繳 1,000：付房東還差 ${m.missing}（C 1,500 ＋ D 2,500）`, m.missing === 4000 && !(await paid(c)));
  await expectError(() => pay(c, c, { amount: 1501 }), 50608, "不能繳得比還沒繳的多");
  await pay(c, c); await pay(a, c);
  check("剩下的繳完：繳清", await paid(c) && (await money()).missing === 2500);

  // D 沒繳 2,500：B 墊 1,600、C 墊 900
  const adv = (who: number, amount: number) => Y.advance(db, h, me(who), pid, { amount }, t);
  await expectError(() => adv(b, 2501), 50612, "墊的不能超過缺口");
  await adv(b, 1600);
  await expectError(() => adv(c, 901), 50612, "還沒確認的也先算進去");
  await adv(c, 900);
  for (const p of await db.all<{ payment_id: number }>(`SELECT payment_id FROM payment WHERE house_id = ? AND kind = 'advance'`, h.house_id)) {
    await expectError(() => Y.confirm(db, h, me(b), p.payment_id, t), 50610, "墊的錢要代收人按收到");
    await Y.confirm(db, h, me(a), p.payment_id, t);
  }
  check("兩個人墊滿：沒有缺口了；D 還是欠 2,500", (await money()).gap === 0 && !(await paid(d)));
  await expectError(() => Y.payBack(db, h, me(a), pid, b, {}, t), 50614, "D 還沒繳之前不能還");
  await pay(d, d, { amount: 1250 }); await pay(a, d);
  m = await money();
  check(`D 先繳 1,250：照墊的比例還 B ${m.back.get(b)}、C ${m.back.get(c)}`, m.back.get(b) === 800 && m.back.get(c) === 450);
  const bk = await Y.payBack(db, h, me(a), pid, b, {}, t);
  const last = (await db.first<{ payment_id: number }>(`SELECT MAX(payment_id) AS payment_id FROM payment WHERE house_id = ?`, h.house_id))!.payment_id;
  await expectError(() => Y.confirm(db, h, me(a), last, t), 50610, "還給 B 的錢要 B 自己按收到");
  await Y.confirm(db, h, me(b), last, t);
  await pay(d, d); await pay(a, d);
  m = await money();
  check(`D 繳清：還要還 B ${m.back.get(b)}、C ${m.back.get(c)}，沒有利息`, bk.amount === 800 && m.back.get(b) === 800 && m.back.get(c) === 900 && await paid(d));
  const first = (await db.first<{ payment_id: number }>(`SELECT payment_id FROM payment WHERE house_id = ? AND kind = 'advance' AND member_id = ?`, h.house_id, b))!.payment_id;
  await expectError(() => Y.undo(db, h, me(b), first, t), 50615, "已經還過一部分的墊款不能直接改回來");
  // 按錯改回來
  const mine = (await db.first<{ payment_id: number }>(`SELECT payment_id FROM payment WHERE house_id = ? AND kind = 'bill' AND member_id = ?`, h.house_id, b))!.payment_id;
  await expectError(() => Y.undo(db, h, me(c), mine, t), 50603, "旁人不能改別人的付款");
  await Y.undo(db, h, me(a), mine, t);
  check("按錯改回來：變回沒繳，紀錄還在", !(await paid(b)) && !!(await db.first(`SELECT 1 AS x FROM payment WHERE payment_id = ? AND voided_at IS NOT NULL`, mine)));
}

async function testFixes() {
  console.log("二十九、補登、撤回家事、往前填入住日、不加入的人、換房間、超過平常要同意、解散結清");
  const { tok, codes: [a, b, c] } = await threeHouse("修正家");
  const post = (path: string, body: unknown, code: string, t = NOW) => api("POST", `/api/h/${tok}${path}`, body, t, "1.2.3.4", code);
  let o = await overview(tok);
  const [A, B, C] = o.members.map((m: any) => m.member_id), ch = (n: string) => o.chores.find((x: any) => x.name === n).chore_type_id;
  const t = epoch(TZ, 2026, 12, 26, 20);

  // 補登昨天的
  const r1 = await post(`/chores/${ch("拖地")}/done`, { done_at: "2026-12-25 21:00" }, b, t);
  o = await overview(tok, t);
  const d1 = o.done.find((x: any) => x.done_id === r1.data.done_id);
  check(`補登昨天拖地：分數算到昨天（${r1.data.points} 分）、評分期從補登那時起算（到 ${d1.rate_until}）`, r1.status === 200 && d1.done_at.startsWith("2026-12-25 21:00") && d1.rate_until === stamp(TZ, t + 48 * 3600));
  check("不能登記未來", (await post(`/chores/${ch("拖地")}/done`, { done_at: "2026-12-27 21:00" }, b, t)).data.code === 50104);
  // 按錯撤回
  check("別人不能撤回你的", (await post(`/done/${r1.data.done_id}/undo`, {}, c, t)).data.code === 50126);
  await post(`/done/${r1.data.done_id}/rate`, { level: 0.7 }, c, t);
  await post(`/done/${r1.data.done_id}/undo`, {}, b, t);
  const r2 = await post(`/chores/${ch("拖地")}/done`, {}, c, t + 600);
  const un = (await overview(tok, t + 601)).done.find((x: any) => x.member_id === B);
  check(`撤回以後，累積的分數給下一個做的人（${r2.data.points} 分）；有人評過的留著標「撤回了」，不公布評分`, r2.data.points === 3.125 && !!un.undone && un.points === 0 && un.rating_count == null && !un.comments.length);

  // 第二層：平常 1 分；一次 5 分要對方親自同意
  for (let i = 0; i < 2; i++) await post(`/chores/${ch("洗碗")}/done`, { minutes: 10, difficulty: 1, reluctance: 1, for: [B], quote: 30 }, a, t + 1000 + i * 100);
  const big = (await post(`/chores/${ch("洗碗")}/done`, { minutes: 60, difficulty: 1, reluctance: 1, for: [C], quote: 150 }, a, t + 1300)).data;
  await opens(tok, c, t + 1400);
  o = await overview(tok, t + 60 * 3600);
  const ln = o.books.jobs.find((x: any) => x.job_id === big.job_id).lines[0];
  check(`比平常多很多（${ln.points ?? big.points} 分）：48 小時沒回應也不會自己成立`, ln.state === "open" && ln.deadline === null && ln.ask_over != null && big.ask?.includes?.(C) !== false);

  // 換房間：跟現在住的人交換，兩個人同意
  const room = (id: number) => o.members.find((m: any) => m.member_id === id).room;
  const rb = o.members.find((m: any) => m.member_id === B).room_id;
  const sw = (await post("/proposals", { ops: [{ op: "swap", member_id: A, space_id: rb }] }, a, t)).data;
  check("換房間：旁人不用投", (await post(`/proposals/${sw.proposal_id}/vote`, { approve: true }, c, t)).data.code === 50823);
  const before = [room(A), room(B)];
  await post(`/proposals/${sw.proposal_id}/vote`, { approve: true }, b, t);
  o = await overview(tok, epoch(TZ, 2027, 1, 22, 12));
  check(`阿安、阿博換房間（${before.join("、")} → ${room(A)}、${room(B)}）`, room(A) === before[1] && room(B) === before[0]);

  check(`期中換房間：這期要付房東的還是整個家的房租 ${o.books.period_due}`, o.books.period_due === o.house.total_rent);

  // 解散：每個人同意；那天以後只剩結清；每個人都結清才能刪
  const j = epoch(TZ, 2027, 1, 23, 12);
  const dp = (await post("/proposals", { ops: [{ op: "delete_house", settle: true, day: "2027-02-05" }] }, b, j)).data;
  await post(`/proposals/${dp.proposal_id}/vote`, { approve: true }, a, j);
  check("解散要每個人同意，過半不夠", (await overview(tok, j)).books.dissolve_on == null);
  await post(`/proposals/${dp.proposal_id}/vote`, { approve: true }, c, j);
  o = await overview(tok, j);
  check("三個人都同意：2/5 解散，在那天以前照常", o.books.dissolve_on === "2027-02-05" && (await post(`/chores/${ch("倒垃圾")}/done`, {}, b, j)).status === 200);
  const f0 = epoch(TZ, 2027, 2, 5, 12);
  check("解散後不能再登記家事", (await post(`/chores/${ch("倒垃圾")}/done`, {}, b, f0)).data.code === 50850);
  for (let k = 0; k < 5; k++) o = await overview(tok, f0 + k * 9 * D);
  const end = f0 + 37 * D;
  o = await overview(tok, end);
  const fin = o.books.finals;
  check(`每個人一張最後結算單：${fin.map((x: any) => x.total).join("、")}；基金退光`, fin.length === 3 && fin.every((x: any) => ["final", "settled"].includes(x.status)) && Math.abs(o.books.fund) < 0.01, JSON.stringify([fin.map((x: any) => [x.status, x.total]), o.books.fund]));
  check("還沒結清不能刪", (await post("/finish", {}, a, end)).data.code === 50853);
  const col = o.books.collector_id, codeOf: Record<number, string> = { [A]: a, [B]: b, [C]: c };
  // 結算單一次付好幾張帳單（有正有負）：錢只轉一次，所以按一次就整組，確認、改回來都是
  const rows = async (id: number) => (await db.all<any>(`SELECT * FROM payment WHERE member_id = ? AND kind = 'bill' AND voided_at IS NULL AND confirmed_at IS NULL`, id));
  const mix = fin.find((x: any) => x.member_id !== col && x.total && x.bills.length > 1);
  check("有人的結算單含兩張以上的帳單", !!mix, JSON.stringify(fin.map((x: any) => x.bills)));
  const giver = mix.total > 0 ? mix.member_id : col, taker = mix.total > 0 ? col : mix.member_id;
  const say = () => api("POST", `/api/h/${tok}/final/${mix.member_id}/pay`, { method: "transfer", total: mix.total }, end, "1.2.3.4", codeOf[giver]);
  await say();
  const g1 = await rows(mix.member_id);
  check(`按一次「我付了」記 ${g1.length} 筆、加起來是淨額 ${mix.total}`, g1.length > 1 && g1.reduce((n, y) => n + y.amount, 0) === mix.total);
  check("付的人不能自己按收到了（不管是哪一筆）", (await Promise.all(g1.map((y) => api("POST", `/api/h/${tok}/payments/${y.payment_id}/confirm`, {}, end, "1.2.3.4", codeOf[giver])))).every((z) => z.data.code === 50610));
  await api("POST", `/api/h/${tok}/payments/${g1[0].payment_id}/undo`, {}, end, "1.2.3.4", codeOf[giver]);
  check("改回來：整組一起", (await rows(mix.member_id)).length === 0);
  await api("POST", `/api/h/${tok}/final/${mix.member_id}/pay`, { method: "transfer", total: mix.total }, end + 1, "1.2.3.4", codeOf[giver]);
  await api("POST", `/api/h/${tok}/payments/${(await rows(mix.member_id))[1].payment_id}/confirm`, {}, end + 2, "1.2.3.4", codeOf[taker]);
  check("收的人按一次「收到了」，整張就結清", (await overview(tok, end + 3)).books.finals.find((x: any) => x.member_id === mix.member_id).status === "settled");
  for (const x of fin) if (x.total && x !== mix) {
    const receiver = x.total > 0 ? col : x.member_id;
    const z = await api("POST", `/api/h/${tok}/final/${x.member_id}/pay`, { method: "cash", total: x.total }, end, "1.2.3.4", codeOf[receiver]);
    if (z.status !== 200) check(`標記結清 ${JSON.stringify(z)}`, false);
  }
  const gone = await post("/finish", {}, a, end);
  check("都結清了：刪掉整個家", gone.data.deleted === true && (await api("GET", `/api/h/${tok}/overview`)).status === 404, JSON.stringify(gone));

  // 早就住在一起：入住日往前填到帳本第一天，這期的帳單跟著重算
  const g = (await api("POST", "/api/houses", { ...NEW_HOUSE, name: "往前填", rooms: [{ name: "甲", rent: 3000, mine: true }, { name: "乙", rent: 3000 }, { name: "丙", rent: 2000, outside: 4500 }] }, NOW, "31.1.1.1")).data;
  o = await overview(g.token, NOW + 3 * D);
  const one = o.books.bills[0];
  check(`丙房的人不加入、每月自己付 4,500：阿安一個人的帳單是 ${one.base}（12,000 − 4,500）`, o.books.bills.length === 1 && one.base === 7500);
  const jn = await join(g.token, "阿博", "乙", "2026-12-22", NOW + 3 * D, "31.1.1.2");
  const jp = openOf(await overview(g.token, NOW + 3 * D), "join");
  await api("POST", `/api/h/${g.token}/proposals/${jp.proposal_id}/vote`, { approve: true }, NOW + 3 * D, "1.2.3.4", g.code);
  o = await overview(g.token, NOW + 3 * D + 5);
  check(`阿博三天後才加入、入住日填第一天：兩個人這期各 ${o.books.bills.map((x: any) => x.base).join("、")}`, jn.status === 201 && o.books.bills.length === 2 && o.books.bills.every((x: any) => x.base === 3750));
}

async function testPush() {
  console.log("三十、手機通知：加密、只送給該收的人、安靜時段、內容沒有金額和人名");
  const { tok, codes: [a, b, c] } = await threeHouse("通知家");
  const W = await import("../src/push.ts");
  await db.run(`UPDATE notice SET pushed_at = 1`);
  // 假裝是一支手機：自己產生收件金鑰，收到以後解得開才算
  const b64 = (x: ArrayBuffer | Uint8Array) => Buffer.from(x as any).toString("base64url");
  const phone = async (name: string, host = "fcm.googleapis.com") => {
    const k = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair, auth = crypto.getRandomValues(new Uint8Array(16));
    const pub = new Uint8Array(await crypto.subtle.exportKey("raw", k.publicKey) as ArrayBuffer);
    return { k, auth, pub, sub: { endpoint: `https://${host}/${name}`, keys: { p256dh: b64(pub), auth: b64(auth) } } };
  };
  const { createDecipheriv, createHmac } = await import("node:crypto");
  const hm = (key: Uint8Array, d: Uint8Array) => createHmac("sha256", key).update(d).digest();
  const open = async (p: Awaited<ReturnType<typeof phone>>, raw: Uint8Array) => {
    const salt = raw.slice(0, 16), len = raw[20], as = raw.slice(21, 21 + len), body = raw.slice(21 + len);
    const key = await crypto.subtle.importKey("raw", as, { name: "ECDH", namedCurve: "P-256" }, false, []);
    const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: key } as any, p.k.privateKey, 256));
    const ikm = hm(hm(p.auth, secret), Buffer.concat([Buffer.from("WebPush: info\0"), p.pub, as, Buffer.from([1])])), prk = hm(salt, ikm);
    const cek = hm(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01")).subarray(0, 16), iv = hm(prk, Buffer.from("Content-Encoding: nonce\0\x01")).subarray(0, 12);
    const dc = createDecipheriv("aes-128-gcm", cek, iv); dc.setAuthTag(body.slice(-16));
    const out = Buffer.concat([dc.update(body.slice(0, -16)), dc.final()]);
    return JSON.parse(out.subarray(0, out.lastIndexOf(2)).toString());
  };
  const pb = await phone("bo"), pc = await phone("bing");
  const sub = (p: { sub: any }, code: string, extra = {}) => api("POST", `/api/h/${tok}/push`, { ...p.sub, ...extra }, NOW, "1.2.3.4", code);
  check("只收真的通知伺服器的網址", (await sub(await phone("x", "evil.example.com"), b)).data.code === 51501 && (await sub(pb, b)).status === 200 && (await sub(pc, c, { on_act: false, on_info: true })).status === 200);

  const real = globalThis.fetch, got: { url: string; raw: Uint8Array; h: any }[] = [];
  let status = 201;
  globalThis.fetch = (async (u: string, init: any) => { got.push({ url: String(u), raw: new Uint8Array(init.body), h: init.headers }); return new Response(null, { status }); }) as any;
  try {
    const noon = epoch(TZ, 2026, 12, 24, 12);
    await api("POST", `/api/h/${tok}/proposals`, { ops: [{ op: "house", total_rent: 12345 }] }, noon, "1.2.3.4", a);
    await W.send(db, epoch(TZ, 2026, 12, 24, 23, 30));
    check("晚上 11 點到早上 8 點不送", got.length === 0);
    await W.send(db, epoch(TZ, 2026, 12, 25, 8, 1));
    const msg = await open(pb, got[0].raw);
    check(`早上送出；阿博的手機解得開：「${msg.body}」，沒有金額和人名`, got.length === 1 && got[0].url.endsWith("/bo") && msg.url === `/h/${tok}` && !/12345|12,345|阿安/.test(JSON.stringify(msg)));
    const [, jwt, k] = got[0].h.authorization.match(/^vapid t=([^,]+), k=(.+)$/), [h1, p1, s1] = jwt.split(".");
    const vk = await crypto.subtle.importKey("raw", Buffer.from(k, "base64url"), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    check("簽名是對的、收件伺服器是對的", await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, vk, Buffer.from(s1, "base64url"), Buffer.from(`${h1}.${p1}`))
      && JSON.parse(Buffer.from(p1, "base64url").toString()).aud === "https://fcm.googleapis.com" && k === (await overview(tok)).push_key);
    got.length = 0;
    await W.send(db, epoch(TZ, 2026, 12, 25, 9));
    check("送過的不再送", got.length === 0);
    // 跟身分有關的：半夜也送，只給本人；知道就好的：一天最多一則
    await api("POST", `/api/h/${tok}/reset-code`, { name: "阿丙" }, epoch(TZ, 2026, 12, 26, 2));
    await W.send(db, epoch(TZ, 2026, 12, 26, 2, 5));
    check("有人要換阿丙的代碼：半夜也送，只送阿丙", got.length === 1 && got[0].url.endsWith("/bing") && /不是你的話/.test((await open(pc, got[0].raw)).body));
    got.length = 0;
    for (const hh of [10, 14]) { await api("POST", `/api/h/${tok}/link`, {}, epoch(TZ, 2026, 12, 27, hh), "1.2.3.4", a); await W.send(db, epoch(TZ, 2026, 12, 27, hh, 5)); }
    check("「知道就好」的一天最多一則、沒開的人不送", got.filter((x) => x.url.endsWith("/bing")).length === 1 && got.filter((x) => x.url.endsWith("/bo")).length <= 1);
    status = 410; got.length = 0;
    await api("POST", `/api/h/${tok}/reset-code`, { name: "阿博" }, epoch(TZ, 2026, 12, 28, 12));
    await W.send(db, epoch(TZ, 2026, 12, 28, 12, 5));
    check("那支手機不收了（410）：刪掉它的收件網址", !(await db.first(`SELECT 1 AS x FROM push_sub WHERE endpoint LIKE '%/bo'`)));
  } finally { globalThis.fetch = real; }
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
  const o = (await api("GET", `/api/h/${tok}/overview`, undefined, NOW, "1.2.3.4", a, pEnv)).data;
  check(`相簿列表 ${o.photos.length} 張、容量 ${o.photo_quota.used}/${o.photo_quota.limit}`, o.photos.length === 3 && o.photo_quota.limit === 3);
  check("沒登入看不到照片，就算有網址", (await handle(new Request(`https://test.local/api/h/${tok}/photos/${p1.data.photo_id}`), env, NOW)).status === 401);
  const img = await handle(new Request(`https://test.local/api/h/${tok}/photos/${p1.data.photo_id}`, login(tok)), env, NOW);
  const bytes = new Uint8Array(await img.arrayBuffer());
  check(`拿到原圖（${bytes.length} bytes、image/jpeg），跟上傳的一樣`, img.status === 200 && img.headers.get("content-type") === "image/jpeg"
    && bytes.length === jpeg(1280, 720, 5000).length && bytes[0] === 0xff && bytes[1] === 0xd8);
  const other = (await api("POST", "/api/houses", { ...NEW_HOUSE, name: "隔壁二" }, NOW, "3.3.3.3")).data.token;
  check("別的家的連結拿不到這張照片", (await handle(new Request(`https://test.local/api/h/${other}/photos/${p1.data.photo_id}`, login(other)), env, NOW)).status === 404);
  const delB = await api("DELETE", `/api/h/${tok}/photos/${p1.data.photo_id}`, undefined, NOW, "1.2.3.4", b);
  const delA = await api("DELETE", `/api/h/${tok}/photos/${p1.data.photo_id}`, undefined, NOW, "1.2.3.4", a);
  check("阿博不能刪阿安的照片，阿安自己可以", delB.status === 403 && delA.status === 200 && (await overview(tok)).photos.length === 2);
}

// ---------------------------------------------------------------- 十一：中英雙語

async function testEnglish() {
  console.log("十一、英文介面：錯誤訊息和預設家事");
  // 掃過所有程式和觸發程序裡寫死的中文訊息，每一句都要有英文
  const cjk = /[\u3400-\u9fff]/;
  const srcs = ["db.ts", "house.ts", "index.ts", "rules.ts", "auth.ts", "govern.ts", "photos.ts", "people.ts", "books.ts", "jobs.ts", "mess.ts", "pay.ts", "push.ts"]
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
    "入住日最早填到 2026-12-22（這個家開始記帳那天）", "入住日最早填到 2027-01-22：更早的已經結算過了", "那間房到 2027-01-22 以前還有人住", "最多還能墊 2500 元（只補付房東的缺口）",
    "你的名字不能空白", "第 2 間房的名稱最多 30 個字", "第 1 間房的租金要是 0 到 10000000 之間的整數", "房間要 1 到 12 間",
    "一次最多改 15 項，分兩次送", "說明最多 200 個字", "2026-12-08 你有登記做家事，不能同一天登記不在家", "相簿滿了（每人 50 張 × 3 人 = 150 張）；刪掉一些舊照片再上傳"]) msgs.add(x);
  const missing = [...msgs].filter((m) => { const e = toEnglish(m); return !e || cjk.test(e.replace(/阿安/g, "")); });
  check(`${msgs.size} 句錯誤訊息都有英文`, missing.length === 0, `缺：${missing.join("／")}`);

  const enApi = async (method: string, path: string, body?: unknown, code = "") => {
    const r = await handle(new Request(`https://test.local${path}`, {
      method, headers: { "content-type": "application/json", "cf-connecting-ip": "9.9.9.9", "x-lang": "en", "x-member-code": code },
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
  const o = (await enApi("GET", `/api/h/${h.data.token}/overview`, undefined, h.data.code)).data;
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
  const v2 = await api("POST", `/api/h/${tok}/proposals/${e2.data.proposal_id}/vote`, { approve: true }, NOW, "1.2.3.4", a);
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
  const img = await handle(new Request(`https://test.local/api/h/${tok}/done/${dp.done_id}/photos/${rp.photos[0]}/thumb`, login(tok)), env, late + 60);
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
  await claimFirst(im.token, epoch(TZ, 2027, 2, 22, 4));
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
  check(`匯出、匯入帶著髒亂紀錄（${n1.n} 筆、${n1.c} 個造成的人）`, ex.version === H.EXPORT_VERSION && n0.n === 4 && n1.n === 4 && n1.c === n0.c);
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
  // 一天 30 次遠超過平常，本來要對方親自同意；這裡要量的是「很多筆同時到期」，先當成平常
  await db.run(`UPDATE job_line SET ask_over = NULL, deadline = ? WHERE state = 'open'`, t0 + 7 * 86400);
  let n = 0;
  const counted = countQueries(d1, () => n++);
  for (const x of [b, c]) await U.seen(db, h, x, t7);   // 兩個付錢的人都打開看到了
  const later = t7 + 49 * 3600;
  const r1 = await handle(new Request(`https://test.local/api/h/${h.token}/overview`, login(h.token)), { ...env, DB: counted }, later);
  check(`37 筆紀錄、60 條交易同時到期，打開一次網頁用了 ${n} 個查詢（上限 50）`, r1.status === 200 && n <= 50);
  n = 0;
  await handle(new Request(`https://test.local/api/h/${h.token}/overview`, login(h.token)), { ...env, DB: counted }, later);
  check(`第二次打開用了 ${n} 個查詢`, n <= 45);
  for (let i = 0; i < 3; i++) await handle(new Request(`https://test.local/api/h/${h.token}/overview`, login(h.token)), env, later + i);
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

async function testQueryBudget() {
  console.log("三十一、一次改很多項、刪除整個家：每一個請求都不超過 50 個查詢");
  let n = 0, most = 0, what = "";
  const e = { ...env, DB: countQueries(d1, () => n++) };
  const call = async (method: string, path: string, code: string, body?: unknown) => {
    n = 0;
    const r = await api(method, path, body, NOW, "61.1.1.1", code, e);
    if (n > most) { most = n; what = `${method} ${path.split("/").slice(4).join("/")}`; }
    return r.data;
  };
  const d = (await call("POST", "/api/demo", "", {})), H2 = `/api/h/${d.token}`, cs = d.members.map((x: any) => x.code);
  CODES[d.token] = cs[0];
  const see = async () => { let o: any; do o = await call("GET", `${H2}/overview`, cs[0]); while (o.again); return o; };
  const o = await see();
  const all = [{ op: "house", name: "新家", total_rent: 27000, when: "this" }, { op: "setting", floor_ratio: 0.3 }, { op: "setting", notice_days: 60 },
    ...o.spaces.filter((x: any) => x.kind === "private").map((x: any) => ({ op: "space", space_id: x.space_id, private_rent: x.private_rent + 100, ping: 5, name: x.name + "x", when: "this" })),
    ...o.chores.map((c: any) => ({ op: "chore_edit", chore_type_id: c.chore_type_id, name: c.name + "y", full_points: c.full_points + 1 }))];
  let p: any, k = all.length;
  for (; k && !p?.proposal_id; k--) p = await call("POST", `${H2}/proposals`, cs[0], { ops: all.slice(0, k) });
  let st = "";
  for (const c of cs.slice(1, 3)) st = (await call("POST", `${H2}/proposals/${p.proposal_id}/vote`, c, { approve: true })).status;
  const o2 = await see();
  check(`一次改 ${k + 1} 項（再多會請他分兩次送）：過半同意後生效，帳單在下一次打開時重算`, st === "applied" && o2.house.total_rent === 27000
    && o2.books.bills.reduce((a: number, b: any) => a + b.base, 0) === 27000, JSON.stringify([st, o2.books.bills.map((b: any) => b.base)]));
  const q = await call("POST", `${H2}/proposals`, cs[1], { ops: [{ op: "delete_house" }] });
  for (const c of [cs[0], cs[2], cs[3]]) st = (await call("POST", `${H2}/proposals/${q.proposal_id}/vote`, c, { approve: true })).status;
  check(`最多的一次是 ${what}：${most} 個查詢`, st === "applied" && most <= 50);
  if (!NODE) {   // 讀的列數只看自己家最近的事，不隨整站有幾個家變多（免費方案一天 500 萬列）
    const used = async () => (await api("GET", "/api/usage", undefined, NOW)).data.rows_read, houses = (await d1.prepare("SELECT COUNT(*) AS n FROM house").first<any>())!.n;
    const x = (await api("POST", "/api/demo", {}, NOW, "61.1.1.2")).data, open = async () => { let r: any; do r = await api("GET", `/api/h/${x.token}/overview`, undefined, NOW, "61.1.1.2", x.members[0].code); while (r.data.again); };
    const a = await used(); await open(); const b = await used(); await open(); const c = await used();
    check(`站上有 ${houses} 個家時，試玩第一次打開讀 ${b - a} 列、之後每次 ${c - b} 列`, c > b && b - a < 5000 && c - b < 1500);
  }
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
  const key2 = await guest(h2.token);
  const js = await Promise.all([1, 2, 3].map(() => api("POST", `/api/h/${h2.token}/join`,
    { name: "阿博", space_id: sp, agree: true, settings_rev: o2.house.settings_rev }, NOW, "20.9.9.8", undefined, env, key2)));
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
  const r3 = await R.completeChore(db, h, ch[0], a, day("2026-09-30", 21), { doneAt: day("2026-09-30", 21), withIds: [b], messes: [m1.mess_id], photos: PHOTO });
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
  const m2 = await M.report(db, h, me(a), { chore_type_id: ch[0], k: 6, causers: [b, c], photos: PHOTO }, t + 30);
  await U.seen(db, h, b, t + 100);
  await M.due(db, h, t + 100 + 49 * 3600);
  check("兩個人造成的：只有一個看到，還不倒數", await k(m2.mess_id) === null);
  await M.due(db, h, t + 30 + 7 * 86400);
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
  const say = await pay(B2, { method: "cash", total: f.total }, b);
  const left = (await api("GET", `/api/h/${tok}/overview`, undefined, epoch(TZ, 2027, 2, 22, 10), "1.2.3.4", b)).data;
  check("搬走的人按「我付了」：等代收人確認；他只看得到自己的結算單", say.data.state === "claimed" && left.view === "former" && left.finals[0].total === f.total
    && left.payments.length > 0 && left.members === undefined && left.done === undefined && left.bills.every((x: any) => x.member_id === B2));
  check("代收人按「收到了」才算結清", (await pay(B2, { method: "cash", total: f.total }, a)).data.state === "confirmed");
  check("沒有代碼不能標記", (await api("POST", `/api/h/${tok}/final/${B2}/pay`, { method: "cash", total: 1 }, epoch(TZ, 2027, 2, 22, 10), "1.2.3.4")).status === 401);
  o = await overview(tok, epoch(TZ, 2027, 2, 22, 11));
  f = o.books.finals.find((x: any) => x.member_id === B2);
  check("結清後金額是 0、不再列在沒繳的帳單", f.status === "settled" && f.total === 0 && !o.books.unpaid_bills.some((x: any) => x.member_id === B2));
  check("搬走的人還是不能登記家事", (await api("POST", `/api/h/${tok}/chores/${trash}/done`, {}, epoch(TZ, 2027, 2, 22, 11), "1.2.3.4", b)).data.code === 51002);
  o = await overview(tok, epoch(TZ, 2027, 4, 1));
  check("結清很久以後不再顯示", !o.books.finals.some((x: any) => x.member_id === B2));
  // 帳單有正有負、加起來剛好 0：不能當成結清很久而藏起來，不然標不掉、整個家也刪不掉
  const t2 = await threeHouse("抵掉家"), [a2, b2] = t2.codes;
  const X = (await overview(t2.tok)).members[1].member_id;
  await api("POST", `/api/h/${t2.tok}/move-out`, { day: "2027-01-10" }, epoch(TZ, 2026, 12, 25), "1.2.3.4", b2);
  for (const d of [22, 53, 84, 115, 146]) o = await overview(t2.tok, epoch(TZ, 2027, 1, d, 9));
  const late = epoch(TZ, 2027, 5, 26, 9), sum = o.books.finals.find((x: any) => x.member_id === X).total;
  await db.run(`INSERT INTO bill_line (period_id, member_id, base, trueup, total) SELECT MAX(p.period_id), ?, 0, ?, ? FROM period p JOIN member m ON m.house_id = p.house_id WHERE m.member_id = ?`, X, -sum, -sum, X);
  f = (await overview(t2.tok, late)).books.finals.find((x: any) => x.member_id === X);
  check(`${f?.bills.length} 張帳單剛好抵掉：結算單留著，寫 0 元等人按`, f?.status === "final" && f.total === 0 && f.bills.length > 1, JSON.stringify(f));
  const ev = await api("POST", `/api/h/${t2.tok}/final/${X}/pay`, { method: "cash", total: 0 }, late, "1.2.3.4", b2);
  check("任何一方按一次就結清，之後不再顯示", ev.data.state === "confirmed" && !(await overview(t2.tok, late + 60)).books.finals.some((x: any) => x.member_id === X), JSON.stringify(ev));
  void A; void C; void a; void a2;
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
  const ov = await (await handle(new Request(`https://test.local/api/h/${tok}/overview`, login(tok)), off, NOW + 61)).json() as any;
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
    await claimFirst(im.data.token, now);
    const o = await overview(im.data.token, now);
    const got = Object.fromEntries(o.books.bills.map((b: any) => [o.members.find((m: any) => m.member_id === b.member_id).name, b.total]));
    check(`${f}：帳單 ${JSON.stringify(got)}、基金 ${o.books.fund}`, im.status === 201 && o.books.fund === expect.fund && Object.keys(expect.bills).every((n) => got[n] === expect.bills[n]));
    const ex = await (await handle(new Request(`https://test.local/api/h/${im.data.token}/export`, login(im.data.token)), env, now)).json() as any;
    const v = await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM mess_vote v JOIN mess m ON m.mess_id = v.mess_id JOIN house h ON h.house_id = m.house_id WHERE h.token = ?`, im.data.token);
    check(`${f}：匯出檔看不到誰投了什麼（資料庫裡有 ${v!.n} 票）、也看不到別人的報價`, (v!.n > 0 || !f.includes("v5"))   // 第 6 版起匯出檔本來就不帶票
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
    CODES[d.token] = d.members[0].code;
    let o: any, times = 0;
    do {
      n = 0; times++;
      o = await (await handle(new Request(`https://test.local/api/h/${d.token}/overview`, login(d.token)), { ...env, DB: counted }, t + 5)).json();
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
    // 代收人記一筆收到，那個人上一期已經繳清的帳單不能跟著變回沒繳
    const four = d.members[3].member_id, pre = o.books.unpaid_bills.length;
    const go = (m: string, path: string, body?: unknown) => handle(new Request(`https://test.local/api/h/${d.token}${path}`, { method: m, body: body ? JSON.stringify(body) : undefined,
      headers: { "x-member-code": d.members[0].code } }), env, t + 7).then((r) => r.json()) as any;
    await go("POST", `/bills/${o.books.period.period_id}/${four}/pay`, { method: "transfer", amount: 100 });
    const o2 = await go("GET", "/overview");
    check("繳清過的舊帳單，記新的一筆收款之後還是繳清", pre === 0 && o2.books.unpaid_bills.length === 0 && o2.books.payments.list.some((y: any) => y.member_id === four && y.amount === 100));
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
  for (let i = 0; i < 7; i++) { k = 0; await cron({ ...env, DB: countQueries(d1, () => k++) }, epoch(TZ, 2028, 3, 20) + i * 900, 49); if (k > 50) check(`刪家那輪用了 ${k} 個查詢`, false); }
  check("滿 7 天刪掉（三個一次刪完），一般的家不動", was === 3 && mid === 3 && await cnt() === 0 && (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM house WHERE demo_at IS NULL`))!.n === all);
}

try {
  await testCutPoints();
await testPeriodSettle();
  await testPendingCarry();
  await testPeople();
  await testRetireRefund();
  await testConcurrency();
  const tok = await testHouseLinks();
  await testAddMemberAndSettle(tok);
  await testExportImportDelete(tok);
  await testTrialAndLimits();
  await testGovernance();
  await testMajority();
  await testCodes();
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
  await testViewing();
  await testPayments();
  await testFixes();
  await testPush();
  await testQueryBudget();
  testVersion();
  console.log(`\n全部通過（${passed} 項）`);
} finally {
  await close();
}
