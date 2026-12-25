// 隨機的家跑一整年，每次結算都對帳：錢不能憑空多出來或不見。
//
//   node test/year.ts [每個行程幾個家] [起始種子]     全部的核心一起跑（預設約一分鐘）
//   SEED=123 node test/year.ts                        只重跑某一個家，出錯時用
//
// 每個家：隨機的租金、人數、起始日；每天隨機有人做家事、評分、幫別人做事、還價、投票、回報髒亂、
// 不在家、帶客人、搬走、搬進、失聯、換代收人、改租金和各種設定。有時候好幾週沒有人打開網頁。
//
// 對帳的規則：
//   1. 每張帳單 = 各欄加總
//   2. 每一期：大家預繳的基本房租 ＋ 下一張帳單的補差 = 那期的總租金（一元不差）
//   3. 第二層全家加起來 = 0
//   4. 第一層 ＋ 髒亂 − 退還 = 基金增加的錢（一元不差：代收人手上的現金要跟帳本一樣）
//   5. 基金不會是負的；到年底重算以前每一期的房租，跟當時結算的一樣
//   6. 帳單點開的明細：每件家事加起來 = 該做的錢、做的錢
//   7. 搬走的人的最後結算單：正式金額 = 他還沒標記的帳單加起來
//   8. 接著上次結算算，跟從帳本第一天重算，每個數字一樣
//   9. 繳清的帳單 = 收到的錢加起來；墊的錢不超過缺口
//  10. 解散後基金剛好退光，每個人結清後刪得掉
//  11. 沒有任何動作讓伺服器出錯（規則不允許的回錯誤碼可以）
//  12. 匯出、搬到另一個已經有別人的資料庫、再住兩個月：每張帳單、基金、付款、代收人都跟沒搬的一樣

import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { AppError, Db } from "../src/db.ts";
import * as B from "../src/books.ts";
import * as G from "../src/govern.ts";
import * as H from "../src/house.ts";
import * as J from "../src/jobs.ts";
import * as L from "../src/ledger.ts";
import * as M from "../src/mess.ts";
import * as R from "../src/rules.ts";
import * as U from "../src/people.ts";
import * as Y from "../src/pay.ts";
import { addDays, dayOf, dayStart } from "../src/time.ts";
import { LocalD1, asD1 } from "../selfhost/d1.ts";

// 計算核心自己發現基金跟分數對不上時會印「對帳：…」：在這裡當成錯誤
let alarm: string | null = null;
const realError = console.error;
console.error = (...a: unknown[]) => { if (String(a[0]).startsWith("對帳")) alarm = String(a[0]); else realError(...a); };

// 每個家換一個時區（含日光節約時間、半小時時差、換日線兩邊）
const TZS = ["Asia/Taipei", "America/New_York", "Europe/Berlin", "Pacific/Auckland", "Asia/Kolkata", "America/Los_Angeles"];
const MIG = decodeURIComponent(new URL("../migrations/", import.meta.url).pathname);

/** 固定種子的亂數（mulberry32）：同一個種子每次都一樣 */
function rng(seed: number) {
  let a = seed >>> 0;
  const f = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { f, int: (lo: number, hi: number) => lo + Math.floor(f() * (hi - lo + 1)), pick: <T,>(xs: readonly T[]) => xs[Math.floor(f() * xs.length)], p: (x: number) => f() < x };
}

type Stat = Record<string, number>;

async function runHouse(seed: number, stat: Stat) {
  const r = rng(seed), TZ = TZS[seed % TZS.length];
  const local = new LocalD1(":memory:");
  local.migrate(MIG);
  const db = new Db(asD1(local));
  const env = { TRIAL_DAYS: "0" };
  const log: string[] = [];
  const bad = (msg: string): never => { throw new Error(`種子 ${seed}：${msg}\n最近的動作：\n  ${log.slice(-25).join("\n  ")}`); };

  // ---- 建家
  const n = r.int(1, 5), extra = r.int(0, 2);
  const rents = Array.from({ length: n + extra }, () => r.int(20, 90) * 100 + (r.p(0.3) ? r.int(1, 99) : 0));
  let total = rents.reduce((a, b) => a + b, 0) + r.int(10, 150) * 100 + (r.p(0.3) ? r.int(1, 99) : 0);
  const from = addDays("2026-01-01", r.int(0, 364)), pd = r.int(1, 28);
  const t0 = dayStart(TZ, from) + r.int(0, 20) * 3600;
  const hid = (await db.first<{ house_id: number }>(`INSERT INTO house (token, name, total_rent, start_month, tz, created_at, last_active_at, ledger_from)
    VALUES (?, '隨機', ?, ?, ?, ?, ?, ?) RETURNING house_id`, `year${String(seed).padStart(16, "0")}`, total, from.slice(0, 7), TZ, t0, t0, from))!.house_id;
  await db.run(`INSERT INTO house_rev (house_id, from_day, total_rent, period_day, changed_at) VALUES (?, ?, ?, ?, ?)`, hid, from, total, pd, t0);
  const first: number[] = [];
  for (let i = 0; i < n + extra; i++) {
    const m = i < n ? (await db.first<{ member_id: number }>(`INSERT INTO member (house_id, name, move_in) VALUES (?, ?, ?) RETURNING member_id`, hid, "人" + i, from))!.member_id : null;
    const sp = (await db.first<{ space_id: number }>(`INSERT INTO space (house_id, name, kind, ping, owner_id, private_rent) VALUES (?, ?, 'private', 4, ?, ?) RETURNING space_id`,
      hid, "房" + i, m, rents[i]))!.space_id;
    await db.run(`INSERT INTO space_rev (space_id, from_day, private_rent) VALUES (?, ?, ?)`, sp, from, rents[i]);
    if (m) { first.push(m); await db.run(`INSERT INTO tenancy (member_id, space_id, from_day) VALUES (?, ?, ?)`, m, sp, from); }
  }
  await db.run(`UPDATE house SET owner_id = ?, collector_id = ? WHERE house_id = ?`, first[0], first[0], hid);
  for (let i = 0; i < r.int(1, 4); i++) {
    const kind = r.p(0.75) || i === 0 ? "periodic" : "per_use", iv = kind === "per_use" ? 1 : r.pick([1, 2, 3, 7, 14, 30]), pts = r.int(1, 12) / 2;
    const c = (await db.first<{ chore_type_id: number }>(`INSERT INTO chore_type (house_id, name, interval_days, full_points, active_from, kind) VALUES (?, ?, ?, ?, ?, ?) RETURNING chore_type_id`,
      hid, "事" + i, iv, pts, t0, kind))!.chore_type_id;
    await db.run(`INSERT INTO chore_rev (chore_type_id, from_day, full_points, interval_days) VALUES (?, ?, ?, ?)`, c, from, pts, iv);
  }

  const house = async () => (await db.first<B.HouseRow>(`SELECT * FROM house WHERE house_id = ?`, hid))!;
  const photo = () => [{ width: 4, height: 4, full: new Uint8Array([1]), thumb: new Uint8Array([1]) }] as any;
  let names = n, now = t0 + 60;
  const act = async (name: string, fn: () => Promise<unknown>) => {
    log.push(`${dayOf(TZ, now)} ${name}`);
    try { const x = await fn(); stat[name] = (stat[name] ?? 0) + 1; return x as any; } catch (e) {
      if (e instanceof AppError) { log[log.length - 1] += `（不行：${e.message}）`; stat["被規則擋下"] = (stat["被規則擋下"] ?? 0) + 1; return null; }
      bad(`${name} 出錯：${(e as Error).stack}`);
    }
  };

  // ---- 對帳
  type P = { period_id: number; start_day: string; end_day: string; settled_at: number | null; fund_after: number | null };
  const checked = new Set<number>();
  /** 某一期照設定該收的總租金（不靠計算核心：總租金 × 天數 ÷ 完整一期的天數） */
  const rentOf = (revs: { from_day: string; total_rent: number; period_day: number }[], s: string, e: string, outs: { space_id: number; from_day: string; outside: number | null }[], stop: string | null) => {
    let x = 0;
    for (let d = s; d < e; d = addDays(d, 1)) { const v = [...revs].reverse().find((y) => y.from_day <= d)!; 
      const out = outs.length ? [...new Set(outs.map((y) => y.space_id))].reduce((a, id) => a + (outs.filter((y) => y.space_id === id && y.from_day <= d).at(-1)?.outside ?? 0), 0) : 0;   // 不加入的人自己付的
      if (!stop || d < stop) x += (v.total_rent - out) / L.cycleOf(d, v.period_day).len; }
    return x;
  };
  const audit = async (all = false) => {
    const ps = await db.all<P>(`SELECT * FROM period WHERE house_id = ? ORDER BY start_day`, hid);
    const revs = await db.all<{ from_day: string; total_rent: number; period_day: number }>(`SELECT from_day, total_rent, period_day FROM house_rev WHERE house_id = ? ORDER BY from_day`, hid);
    const outs = await db.all<{ space_id: number; from_day: string; outside: number | null }>(`SELECT r.space_id, r.from_day, r.outside FROM space_rev r JOIN space s ON s.space_id = r.space_id WHERE s.house_id = ? ORDER BY r.from_day`, hid);
    const stop = (await house()).dissolve_on;
    for (let i = 0; i < ps.length; i++) {
      const p = ps[i], next = ps[i + 1];
      if (p.settled_at == null || (!all && checked.has(p.period_id))) continue;
      checked.add(p.period_id);
      stat["對過的期"] = (stat["對過的期"] ?? 0) + (all ? 0 : 1);
      if (next.start_day !== p.end_day) bad(`期沒有接上：${p.end_day} → ${next.start_day}`);
      const sum = async (id: number) => (await db.first<Record<string, number>>(`SELECT COALESCE(SUM(base), 0) AS base, COALESCE(SUM(layer1), 0) AS layer1, COALESCE(SUM(layer2), 0) AS layer2, COALESCE(SUM(mess), 0) AS mess,
        COALESCE(SUM(trueup), 0) AS trueup, COALESCE(SUM(refund), 0) AS refund, SUM(total <> base + layer1 + layer2 + mess + trueup - refund) AS wrong FROM bill_line WHERE period_id = ?`, id))!;
      const a = await sum(p.period_id), b = await sum(next.period_id);
      const span = `${p.start_day}～${p.end_day}`;
      if (b.wrong) bad(`${span} 的下一張帳單加總不對`);
      const rent = Math.round(rentOf(revs, p.start_day, p.end_day, outs, stop) + 1e-7), got = a.base + b.trueup;
      // 屋子空著的那幾天沒有人付公共租金：只有真的有空屋日的期才可以少收（不能多收）
      const lived = await db.all<{ a: string; b: string | null }>(`SELECT move_in AS a, move_out AS b FROM member WHERE house_id = ?`, hid);
      let empty = false;
      for (let d = p.start_day; d < p.end_day && !empty; d = addDays(d, 1)) empty = !(stop && d >= stop) && !lived.some((m) => m.a <= d && (m.b == null || d < m.b));
      if (empty ? got > rent : got !== rent) bad(`${span} 房租收了 ${got}，應該是 ${rent}`);
      if (b.layer2 !== 0) bad(`${span} 第二層加起來是 ${b.layer2}，應該是 0`);
      const before = i ? ps[i - 1].fund_after! : 0, moved = b.layer1 + b.mess - b.refund;
      if (moved !== p.fund_after! - before) bad(`${span} 收進來 ${moved}，基金卻變了 ${p.fund_after! - before}（${before} → ${p.fund_after}）`);
      if (p.fund_after! < 0) bad(`${span} 結算後基金是負的：${p.fund_after}`);
      for (const { member_id, detail } of await db.all<{ member_id: number; detail: string }>(`SELECT member_id, detail FROM bill_line WHERE period_id = ?`, next.period_id)) {
        const D = JSON.parse(detail);
        for (const [k, xs] of [["owe", D.owe_by ?? []], ["done", D.did ?? []]] as const) {
          const s = xs.reduce((a: number, x: any) => a + x.money, 0);
          if (Math.abs(s - (D[k] ?? 0)) > 0.02 + xs.length * 0.0051) bad(`${span} 室友 ${member_id} 的明細 ${k}：每件加起來 ${s}，總數 ${D[k]}`);
        }
      }
    }
  };

  /** 兩邊都按：付的人說付了、收的人說收到了 */
  const settleUp = async (id: number, total: number) => {
    const h = await house(), c = { member_id: h.collector_id } as any, me = { member_id: id } as any;
    const [payer, receiver] = total > 0 ? [me, c] : [c, me];
    if (payer.member_id !== receiver.member_id) await act("說付了", () => Y.pay(db, h, payer, null, id, { method: "cash", total }, now));
    await act("結清", () => Y.pay(db, h, receiver, null, id, { method: "cash", total }, now));
  };
  /** 繳帳單（有時只繳一部分、有時沒人確認、有時按錯改回來）、墊款、還墊款；每次都對：墊的不超過缺口、還的不超過墊的 */
  const money = async (me: any) => {
    const h = await house(), c = { member_id: h.collector_id } as any;
    const b = await db.all<{ period_id: number; member_id: number; total: number }>(`SELECT b.period_id, b.member_id, b.total FROM bill_line b JOIN period p ON p.period_id = b.period_id
      WHERE p.house_id = ? AND b.paid_at IS NULL AND b.total <> 0 ORDER BY b.period_id DESC LIMIT 12`, hid);
    const x = b.length ? r.pick(b) : null, w = r.f();
    if (x && w < 0.55) {
      const [payer, receiver] = x.total > 0 ? [{ member_id: x.member_id } as any, c] : [c, { member_id: x.member_id } as any];
      await act("我付了", () => Y.pay(db, h, payer, x.period_id, x.member_id, { method: "cash", ...(r.p(0.4) ? { amount: r.int(1, Math.abs(x.total)) } : {}) }, now));
      if (r.p(0.8)) await act("收到了", () => Y.pay(db, h, receiver, x.period_id, x.member_id, { method: "cash" }, now));
    } else if (x && w < 0.85) {
      const s = await Y.periodMoney(db, h, x.period_id);
      if (s.room) await act("先墊", () => Y.advance(db, h, me, x.period_id, { amount: r.int(1, s.room) }, now));
      for (const [id] of s.back) await act("還墊的錢", () => Y.payBack(db, h, c, x.period_id, id, {}, now));
      for (const y of await db.all<{ payment_id: number; amount: number; member_id: number }>(`SELECT * FROM payment WHERE house_id = ? AND confirmed_at IS NULL AND voided_at IS NULL LIMIT 3`, hid))
        await act("確認收到", () => Y.confirm(db, h, y.amount > 0 ? c : { member_id: y.member_id } as any, y.payment_id, now));
      const e = await Y.periodMoney(db, h, x.period_id);
      if ([...e.back.values()].reduce((a, y) => a + y, 0) > Math.max(0, e.lent)) bad(`要還的比墊的多：${JSON.stringify(e)}`);
    } else {
      const y = await db.first<{ payment_id: number }>(`SELECT payment_id FROM payment WHERE house_id = ? AND voided_at IS NULL ORDER BY (payment_id * 7919 + ${r.int(0, 999)}) % 1000 LIMIT 1`, hid);
      if (y) await act("改回來", () => Y.undo(db, h, c, y.payment_id, now));
    }
    const wrong = await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM bill_line b JOIN period p ON p.period_id = b.period_id WHERE p.house_id = ? AND b.total <> 0
      AND (b.paid_at IS NOT NULL) <> (b.total = COALESCE((SELECT SUM(y.amount) FROM payment y WHERE y.period_id = b.period_id AND y.member_id = b.member_id AND y.kind = 'bill' AND y.confirmed_at IS NOT NULL AND y.voided_at IS NULL), 0))`, hid);
    if (wrong!.n) bad("帳單標成繳清，但收到的錢加起來不對");
  };
  const open = async () => {
    for (let i = 0; i < 4; i++) if (!await act("時間到的提案", async () => await G.due(db, await house(), now))) break;
    const h = await house(), o = await act("打開網頁", () => H.overview(db, h, now, env as any));
    for (const f of o?.books?.finals ?? []) if (f.status !== "estimate") {
      const due = (await db.first<{ n: number }>(`SELECT COALESCE(SUM(b.total - COALESCE((SELECT SUM(y.amount) FROM payment y WHERE y.period_id = b.period_id AND y.member_id = b.member_id AND y.kind = 'bill' AND y.confirmed_at IS NOT NULL AND y.voided_at IS NULL), 0)), 0) AS n
        FROM bill_line b JOIN period p ON p.period_id = b.period_id WHERE p.house_id = ? AND b.member_id = ? AND b.paid_at IS NULL`, hid, f.member_id))!.n;
      if (due !== f.total) bad(`室友 ${f.member_id} 的最後結算單 ${f.total}，沒標記的帳單加起來 ${due}`);
      stat["最後結算單"] = (stat["最後結算單"] ?? 0) + 1;
      if (f.status === "final" && r.p(0.3)) await settleUp(f.member_id, f.total);
    }
    if (alarm) { const a = alarm; alarm = null; bad(a); } await audit();
    // 從上次結算接著算，跟從帳本第一天重算，每個數字都要一樣
    if (o && r.p(0.25)) {
      const h2 = await house(), x = await B.snapshot(db, h2, now), y = await B.snapshot(db, h2, now, undefined, true);
      const near = (a: number, b: number) => Math.abs(a - b) < 1e-5;
      if (Math.abs(x.fund - y.fund) > 1) bad(`接著算的基金 ${x.fund}，重算是 ${y.fund}`);
      for (const [c, a] of x.accrued) if (!near(a.pts, y.accrued.get(c)?.pts ?? 0) || !near(a.money, y.accrued.get(c)?.money ?? 0)) {
        if (x.ld.chores.find((k) => k.chore_type_id === c)?.refunded_in == null) bad(`家事 ${c} 接著算 ${JSON.stringify(a)}，重算是 ${JSON.stringify(y.accrued.get(c))}`); }
      for (const [k, a] of Object.entries(y.live)) { const b = x.live[Number(k)] ?? { owe: 0, done: 0 };
        if (!near(a.owe, b.owe) || !near(a.done, b.done)) bad(`室友 ${k} 接著算 ${JSON.stringify(b)}，重算是 ${JSON.stringify(a)}`); }
      for (const [d, a] of y.led.days) { const b = x.led.days.get(d);   // 每一天每個人的基本房租（含通知期）
        if (d >= x.ld.first && b) for (const [k, v] of a.base) if (!near(v, b.base.get(k) ?? 0)) bad(`${d} 室友 ${k} 的房租接著算 ${b.base.get(k)}，重算是 ${v}`); }
      stat["兩種算法一樣"] = (stat["兩種算法一樣"] ?? 0) + (x.ld.first > x.ld.origin ? 1 : 0);
    }
  };

  // ---- 搬家：匯出再匯入，跟「沒搬、照樣住下去」的比
  const books = async (x: Db, id: number) => {
    const who = new Map((await x.all<{ member_id: number; name: string }>(`SELECT member_id, name FROM member WHERE house_id = ?`, id)).map((m) => [m.member_id, m.name]));
    const nm = (v: number | null) => (v == null ? null : who.get(v) ?? `不是這個家的人 ${v}`);
    const h = (await x.first<any>(`SELECT * FROM house WHERE house_id = ?`, id))!;
    const out: string[] = [JSON.stringify(["家", nm(h.owner_id), nm(h.collector_id), nm(h.fund_with), h.dissolve_on, h.dissolve_auto, h.price_suggested, h.price_fix_at])];
    for (const p of await x.all<any>(`SELECT * FROM period WHERE house_id = ? ORDER BY start_day`, id)) {
      out.push(JSON.stringify(["期", p.start_day, p.end_day, p.settled_at == null, p.fund_after]));
      for (const b of await x.all<any>(`SELECT * FROM bill_line WHERE period_id = ? ORDER BY member_id`, p.period_id)) {
        const d = JSON.parse(b.detail);
        for (const y of d.layer2 ?? []) y.with = nm(y.with);
        for (const y of d.mess ?? []) delete y.mess;
        out.push(JSON.stringify(["帳單", p.start_day, nm(b.member_id), b.base, b.layer1, b.layer2, b.mess, b.trueup, b.refund, b.total, b.paid_at != null, d]));
      }
      for (const y of await x.all<any>(`SELECT * FROM payment WHERE period_id = ? AND voided_at IS NULL ORDER BY member_id, payment_id`, p.period_id))
        out.push(JSON.stringify(["付款", p.start_day, nm(y.member_id), y.kind, y.amount, y.confirmed_at != null]));
    }
    return out;
  };
  const move = async () => {
    for (let i = 0; i < 3; i++) await open();
    if (!await db.first(`SELECT 1 AS x FROM member WHERE house_id = ? AND (move_out IS NULL OR move_out > ?)`, hid, dayOf(TZ, now))) return;   // 都搬走了
    const file = JSON.parse(JSON.stringify(await H.exportHouse(db, await house(), now)));
    // 沒搬的：整個資料庫複製一份。照說明，匿名的評分、投票、報價和還沒結束的提案不會跟著搬，所以這份也拿掉
    const path = join(tmpdir(), `rr-year-${process.pid}-${seed}.sqlite`);
    rmSync(path, { force: true });
    local.backup(path);
    const stay = new LocalD1(path), a = new Db(asD1(stay));
    for (const t of ["chore_rating", "job_vote", "mess_vote", "mess_clear"]) await a.run(`DELETE FROM ${t}`);
    await a.run(`UPDATE job_offer SET quote = NULL`);
    await a.run(`UPDATE proposal SET status = 'withdrawn', closed_at = ? WHERE status = 'open'`, now);
    // 搬過去的：那邊已經有別的家，編號一定不一樣
    const there = new LocalD1(":memory:");
    there.migrate(MIG);
    const b = new Db(asD1(there));
    for (let i = 0; i <= seed % 3; i++) await H.createHouse(b, { name: "鄰居" + i, total_rent: 9000, me: "鄰", tz: TZ, rooms: [{ name: "A", rent: 3000, mine: true }, { name: "B", rent: 3000 }] }, now);
    const { token } = await H.importHouse(b, file, now), hb = (await b.first<{ house_id: number }>(`SELECT house_id FROM house WHERE token = ?`, token))!.house_id;
    let t = now;
    for (let k = 0; k < 5; k++, t += 15 * 86400) {
      for (const [x, id] of [[a, hid], [b, hb]] as const) for (let i = 0; i < 4; i++) {
        const h = (await x.first<B.HouseRow>(`SELECT * FROM house WHERE house_id = ?`, id))!;
        while (await G.due(x, h, t));
        await H.overview(x, h, t, env as any);
      }
      const p = await books(a, hid), q = await books(b, hb);
      const at = p.findIndex((y, i) => y !== q[i]);
      if (at >= 0 || p.length !== q.length) bad(`${dayOf(TZ, now)} 搬家，住到 ${dayOf(TZ, t)} 時不一樣了\n    沒搬 ${p[at] ?? p.length}\n    搬了 ${q[at] ?? q.length}`);
    }
    if (alarm) { const x = alarm; alarm = null; bad(x); }
    stay.close(); there.close();
    for (const s of ["", "-wal", "-shm"]) rmSync(path + s, { force: true });
    stat["搬家"] = (stat["搬家"] ?? 0) + 1;
  };

  // ---- 一天一天過
  const end = addDays(from, 366);
  let skipUntil = "", ended = false;
  const moves = new Set([addDays(from, 40 + seed % 50), addDays(from, 150 + seed % 190)]);   // 搬兩次；不用 r，舊種子跑出來才跟以前一樣
  for (let d = addDays(from, r.p(0.5) ? 0 : 1); d < end; d = addDays(d, 1)) {
    if (ended) break;
    if (d < skipUntil) continue;
    if (r.p(0.006)) skipUntil = addDays(d, r.int(5, 75));   // 好一陣子沒人打開
    now = Math.max(now + 60, dayStart(TZ, d) + r.int(0, 3) * 3600);
    if (r.p(0.35)) await open();
    if (moves.has(d)) await move();
    if (r.p(0.05)) await R.purgePresence(db, await house(), now);   // 超過 7 天的進出紀錄算成每日時數後刪掉
    for (let k = r.int(0, 5); k > 0; k--) {
      now += r.int(60, 4 * 3600);
      if (dayOf(TZ, now) !== d) break;
      const h = await house();
      const living = await db.all<{ member_id: number; name: string; move_in: string; move_out: string | null }>(
        `SELECT member_id, name, move_in, move_out FROM member WHERE house_id = ? AND move_in <= ? AND (move_out IS NULL OR move_out > ?)`, hid, d, d);
      if ((await house()).dissolve_on && !living.length) { ended = true; break; }
      if (!living.length) {   // 前一位搬走了、下一位還沒到：空幾天，那幾天的房租沒有人能收
        if (!await db.first(`SELECT 1 AS x FROM member WHERE house_id = ? AND move_in > ?`, hid, d)) bad("沒有人住了");
        break;
      }
      const me = r.pick(living) as any, other = r.pick(living) as any;
      const slide = () => ({ minutes: r.pick([5, 10, 20, 30, 60, 90, 120, 180]), difficulty: r.pick([1, 1.3, 1.6]), reluctance: r.pick([1, 1.3, 1.6]), quote: r.int(0, 400) });
      const chores = await db.all<{ chore_type_id: number; kind: string }>(`SELECT chore_type_id, kind FROM chore_type WHERE house_id = ? AND active_to IS NULL`, hid);
      /** 提一個改動，其他人都同意（偶爾有人反對） */
      const propose = async (name: string, by: any, ops: unknown[]) => act(name, async () => {
        const p = await G.proposeSettings(db, h, by, { ops }, now);
        if (p.status !== "open") return p;
        if (r.p(0.3)) now += r.int(1, 30) * 3600;   // 隔一陣子才同意
        for (const m of living) if (m.member_id !== by.member_id) {
          const q = await db.first<{ status: string }>(`SELECT status FROM proposal WHERE proposal_id = ?`, p.proposal_id);
          if (q!.status !== "open") break;
          if (r.p(0.35)) continue;   // 沒回應
          try { await G.vote(db, h, m as any, p.proposal_id, !r.p(0.2), now); } catch (e) { if (!(e instanceof AppError)) throw e; }
        }
        const q = await db.first<{ status: string; apply_at: number | null }>(`SELECT status, apply_at FROM proposal WHERE proposal_id = ?`, p.proposal_id);
        stat["等生效日"] = (stat["等生效日"] ?? 0) + (q!.apply_at != null ? 1 : 0);
        if (q!.status === "open" && q!.apply_at == null && r.p(0.4)) await db.run(`UPDATE proposal SET status = 'withdrawn', closed_at = ? WHERE proposal_id = ?`, now, p.proposal_id);
      });
      const owner = living.find((m) => m.member_id === (h as any).owner_id) as any;
      if (r.p(0.12)) await money(me);
      if (r.p(0.3)) await act("看到了", () => U.seen(db, h, me.member_id, now));
      if (r.p(0.15)) {
        const w = await db.all<{ done_id: number; member_id: number }>(`SELECT w.done_id, w.member_id FROM chore_done_with w JOIN chore_done d ON d.done_id = w.done_id JOIN chore_type c ON c.chore_type_id = d.chore_type_id
          WHERE c.house_id = ? AND d.settled_in IS NULL`, hid);
        if (w.length) { const y = r.pick(w); await act("一起做：回答", () => R.answerWith(db, h, y.done_id, y.member_id, r.p(0.7), now)); }
      }
      if (r.p(0.5) && await R.presenceWanted(db, h, now)) await act("進出", () => R.recordPresence(db, h, me.member_id, r.pick(["home", "room"]), r.pick(["in", "out"]), "button", now));
      const x = r.f() * 100;

      if (x < 38 && chores.length) {
        const c = r.pick(chores), back = r.p(0.2) ? r.int(1, 6) * 86400 : 0;
        const dirty = r.p(0.5) && c.kind === "periodic" ? (await db.all<{ mess_id: number }>(`SELECT mess_id FROM mess WHERE house_id = ? AND chore_type_id = ? AND cleaned_at IS NULL AND voided_at IS NULL LIMIT 2`, hid, c.chore_type_id)).map((y) => y.mess_id) : [];
        await act("做家事", () => R.completeChore(db, h, c.chore_type_id, me.member_id, now, { doneAt: now - back,
          ...(c.kind === "per_use" ? { ...slide(), forIds: r.p(0.5) ? living.filter(() => r.p(0.6)).map((m) => m.member_id) : undefined } : {}),
          ...(c.kind === "periodic" && r.p(0.3) ? { withIds: living.filter(() => r.p(0.4)).map((m) => m.member_id) } : {}),
          ...(dirty.length ? { messes: dirty, photos: photo() } : {}) } as any));
      } else if (x < 52) {
        const q = await db.all<{ done_id: number }>(`SELECT d.done_id FROM chore_done d JOIN chore_type c ON c.chore_type_id = d.chore_type_id WHERE c.house_id = ? AND d.status = 'pending'`, hid);
        if (q.length) { const t = r.pick(q), lv = r.pick([0, 0.3, 0.7, 1, 1, 1]);
          if (r.p(0.5)) await act("評分", () => R.rateChore(db, h, t.done_id, me.member_id, lv, null, now));
          else for (const m of living) await act("評分", () => R.rateChore(db, h, t.done_id, m.member_id, lv, null, now)); }
      } else if (x < 58) {
        const f = living.filter((m) => m.member_id !== me.member_id && r.p(0.6)).map((m) => m.member_id);
        if (f.length) await act("幫別人做事", () => J.createJob(db, h, me, { title: "搬東西", done_at: now, for: r.p(0.3) ? [...f, me.member_id] : f, ...slide() }, now));
      } else if (x < 70) {
        const q = await db.all<{ job_id: number; payer_id: number; doer_id: number; state: string }>(`SELECT l.job_id, l.payer_id, j.doer_id, l.state FROM job_line l JOIN job j ON j.job_id = l.job_id
          WHERE j.house_id = ? AND l.state IN ('open', 'talk', 'vote')`, hid);
        if (q.length) {
          const l = r.pick(q);
          if (l.state === "vote") await act("交易投票", () => J.vote(db, h, me, l.job_id, l.payer_id, r.pick(["doer", "payer"]), now));
          else for (let i = r.int(1, 5); i > 0; i--) {
            now += 60;
            const by = { member_id: i % 2 ? l.payer_id : l.doer_id } as any;
            await act("還價", () => J.respond(db, h, by, l.job_id, l.payer_id, { action: r.pick(["agree", "counter", "counter", "counter", "to_vote"]), ...slide() }, now));
          }
        }
      } else if (x < 72) {
        const q = await db.all<{ job_id: number; doer_id: number }>(`SELECT job_id, doer_id FROM job WHERE house_id = ? AND withdrawn_at IS NULL`, hid);
        if (q.length) { const j = r.pick(q); await act("撤回交易", () => J.withdraw(db, h, { member_id: j.doer_id } as any, j.job_id, now)); }
      } else if (x < 77) {
        const c = chores.filter((y) => y.kind === "periodic");
        await act("回報髒亂", () => M.report(db, h, me, { ...(c.length && r.p(0.7) ? { chore_type_id: r.pick(c).chore_type_id, k: r.int(1, 12) / 2 } : { place: "陽台", ...slide() }),
          causers: living.filter(() => r.p(0.5)).map((m) => m.member_id), photos: photo() } as any, now));
      } else if (x < 85) {
        const q = await db.all<{ mess_id: number }>(`SELECT mess_id FROM mess WHERE house_id = ? AND voided_at IS NULL AND clean_settled_in IS NULL`, hid);
        if (q.length) { const id = r.pick(q).mess_id, w = r.f();
          if (w < 0.45) await act("收髒亂", () => M.clean(db, h, me, id, photo(), now));
          else if (w < 0.8) await act("填髒亂的量", () => M.vote(db, h, me, id, { k: r.int(0, 20) / 2, clear: { [other.member_id]: r.p(0.6) } }, now));
          else if (w < 0.9) await act("不是我", () => M.dispute(db, h, me, id, now));
          else await act("補拍", () => M.raise(db, h, me, id, { k: r.int(4, 30) / 2, ...slide(), photos: photo() } as any, now)); }
      } else if (x < 89) {
        const s = addDays(d, r.int(-8, 10));
        await act("不在家", () => U.setAbsence(db, h, me, { days: Array.from({ length: r.int(1, 7) }, (_, i) => addDays(s, i)), away: !r.p(0.2) }, now));
      } else if (x < 92) await act("客人", () => U.addGuest(db, h, me, { host_id: other.member_id, day: addDays(d, r.int(-5, 5)), count: r.int(1, 2) }, now));
      else if (x < 93) await act("固定客人", () => U.setGuestRule(db, h, me, { weekdays: [r.int(0, 6)].slice(r.int(0, 1)), count: 1 }, now));
      else if (x < 94.2) await act("告知搬走", () => U.announceMoveOut(db, h, me, r.p(0.15) ? { cancel: true } : { day: addDays(d, r.int(1, 60)) }, now));
      else if (x < 95.6) {
        const rooms = await db.all<{ space_id: number }>(`SELECT space_id FROM space WHERE house_id = ? AND kind = 'private' AND owner_id IS NULL`, hid);
        if (rooms.length) await act("新室友", async () => {
          const p = await G.requestJoin(db, h, { agree: true, settings_rev: (h as any).settings_rev, name: "人" + names++, space_id: r.pick(rooms).space_id, move_in: addDays(d, r.p(0.5) ? -r.int(0, 25) : r.int(0, 25)) }, now);
          for (const m of living) { const q = await db.first<{ status: string }>(`SELECT status FROM proposal WHERE proposal_id = ?`, p.proposal_id); if (q!.status === "open") await G.vote(db, h, m as any, p.proposal_id, true, now); }
          const q = await db.first<{ status: string }>(`SELECT status FROM proposal WHERE proposal_id = ?`, p.proposal_id);
          if (q!.status !== "applied") { await db.run(`UPDATE proposal SET status = 'withdrawn', closed_at = ? WHERE proposal_id = ? AND status = 'open'`, now, p.proposal_id); throw new AppError(0, q!.status); }
        });
      } else if (x < 95.9 && living.length > 2 && owner && other.member_id !== owner.member_id)
        await propose("失聯搬走", owner, [{ op: "move_out", member_id: other.member_id, move_out: addDays(d, -r.int(0, r.p(0.3) ? 45 : 5)) }]);
      else if (x < 96.6) {
        const o = { member_id: h.collector_id } as any;
        await act("換代收人", async () => { await U.handOverCollector(db, h, o, { to: other.member_id }, now); await U.handOverCollector(db, await house(), other, { accept: true }, now); });
      } else if (x < 96.8) await act("撤回家事", async () => {
        const q = await db.all<{ done_id: number; member_id: number }>(`SELECT d.done_id, d.member_id FROM chore_done d JOIN chore_type c ON c.chore_type_id = d.chore_type_id WHERE c.house_id = ? ORDER BY d.done_id DESC LIMIT 6`, hid);
        if (q.length) { const t = r.pick(q); await R.undoChore(db, h, t.done_id, t.member_id, now); } });
      else if (x < 97.05) {
        const sp = await db.all<{ space_id: number }>(`SELECT space_id FROM space WHERE house_id = ? AND kind = 'private' AND owner_id IS NOT ?`, hid, me.member_id);
        if (sp.length) await propose("換房間", me, [{ op: "swap", member_id: me.member_id, space_id: r.pick(sp).space_id }]);
      } else if (x < 97.2 && owner) await act("換主人", async () => { const p = await G.proposeOwner(db, h, owner, { member_id: other.member_id, to: other.member_id }, now); await G.vote(db, h, other, p.proposal_id, true, now); });
      else if (x < 98) await propose("改家事", me, [r.p(0.4) || !chores.length ? { op: "chore_add", name: "新事" + seed + "_" + now, kind: r.p(0.8) ? "periodic" : "per_use", interval_days: r.pick([1, 2, 7]), full_points: r.int(1, 8) / 2,
          sharers: r.p(0.3) ? living.filter(() => r.p(0.5)).map((m) => m.member_id) : [] }
        : r.p(0.5) ? { op: "chore_edit", chore_type_id: r.pick(chores).chore_type_id, full_points: r.int(1, 12) / 2 } : { op: "chore_retire", chore_type_id: r.pick(chores).chore_type_id }]);
      else if (owner) {
        const sp = await db.all<{ space_id: number }>(`SELECT space_id FROM space WHERE house_id = ? AND kind = 'private'`, hid);
        await propose("改設定", owner, [r.pick<any>([
          { op: "house", total_rent: Math.max(1, total + r.int(-20, 30) * 100 + r.int(0, 9)) }, { op: "setting", period_day: r.int(1, 28) }, { op: "setting", floor_ratio: r.int(0, 10) / 10 }, { op: "setting", usage_enabled: r.p(0.7) },
          { op: "setting", notice_days: r.pick([0, 14, 30, 60]) }, { op: "setting", private_price: r.int(5, 200) }, { op: "space", space_id: r.pick(sp).space_id, private_rent: r.int(10, 90) * 100, ...(r.p(0.3) ? { when: "this" } : {}) },
          { op: "space", space_id: r.pick(sp).space_id, outside: r.p(0.7) ? r.int(20, 90) * 100 : null, when: r.pick(["this", "next"]) },
          { op: "house", total_rent: Math.max(1, total + r.int(-20, 30) * 100), when: "this" }])]);
      }
    }
  }
  if (ended || r.p(0.5)) {   // 一半的家解散（大家都搬走的也是）：基金要退光、每個人都結清、最後刪得掉
    const h = await house(), today = dayOf(TZ, now), day = addDays(today, r.int(1, 45));
    const living = await db.all<any>(`SELECT member_id, name, move_in, move_out FROM member WHERE house_id = ? AND (move_out IS NULL OR move_out > ?)`, hid, today);
    if (!ended && !h.dissolve_on) {
    const p = await act("解散", () => G.proposeSettings(db, h, living[0], { ops: [{ op: "delete_house", settle: true, day }] }, now));
    for (const m of living.slice(1)) await act("同意解散", () => G.vote(db, h, m, p.proposal_id, true, now));
    if ((await house()).dissolve_on !== day) bad(`解散沒有生效：${(await house()).dissolve_on}`);
    }
    for (let k = 0; k < 14; k++) { now += 9 * 86400; await open(); await open(); }
    await audit(true);
    const last = await db.first<{ fund_after: number }>(`SELECT fund_after FROM period WHERE house_id = ? AND settled_at IS NOT NULL ORDER BY start_day DESC LIMIT 1`, hid);
    if (Math.abs(last!.fund_after) > 0) bad(`解散結算完基金還剩 ${last!.fund_after}`);
    // 墊款還完、每個人結清
    for (let k = 0; k < 3; k++) {
      for (const { member_id } of await db.all<{ member_id: number }>(`SELECT DISTINCT b.member_id FROM bill_line b JOIN period p ON p.period_id = b.period_id WHERE p.house_id = ? AND b.paid_at IS NULL AND b.total <> 0`, hid)) {
        const f = (await H.overview(db, await house(), now, env as any)).books.finals.find((y: any) => y.member_id === member_id);
        if (!f || f.status !== "final") bad(`解散後 ${member_id} 的結算單還不是正式的：${JSON.stringify(f)}`);
        await settleUp(member_id, f!.total);
      }
      const h2 = await house(), c = { member_id: h2.collector_id } as any;
      for (const { period_id } of await db.all<{ period_id: number }>(`SELECT DISTINCT period_id FROM payment WHERE house_id = ? AND kind = 'advance'`, hid))
        for (const [id, amt] of (await Y.periodMoney(db, h2, period_id)).back) if (amt) await act("還墊的錢", () => Y.payBack(db, h2, c, period_id, id, {}, now));
      for (const y of await db.all<{ payment_id: number; amount: number; member_id: number }>(`SELECT * FROM payment WHERE house_id = ? AND confirmed_at IS NULL AND voided_at IS NULL`, hid))
        await act("確認收到", () => Y.confirm(db, h2, y.amount > 0 ? c : { member_id: y.member_id } as any, y.payment_id, now));
    }
    if (await H.stillOpen(db, await house(), now)) bad(`都結清了還不能刪：${JSON.stringify([await B.loose(db, await house()), await Y.allSettled(db, await house()),
      await db.all(`SELECT period_id, start_day, end_day, settled_at FROM period WHERE house_id = ? ORDER BY start_day DESC LIMIT 3`, hid), await Promise.all((await db.all<any>(`SELECT DISTINCT period_id FROM payment WHERE house_id = ? AND kind = 'advance'`, hid)).map(async (y) => { const z = await Y.periodMoney(db, await house(), y.period_id); return { ...z, out: [...z.out], back: [...z.back] }; })), await db.all(`SELECT * FROM payment WHERE house_id = ? AND ((confirmed_at IS NULL AND voided_at IS NULL) OR (kind <> 'bill' AND voided_at IS NULL))`, hid)])}`);
    await db.batch(H.deleteStatements(db, hid));
    stat["解散、結清、刪掉"] = (stat["解散、結清、刪掉"] ?? 0) + 1;
  } else {
    now = dayStart(TZ, addDays(end, 70)) + 3600;   // 最後放著兩個多月，讓還在談的都結束、結算
    await open(); await open();
    await audit(true);                              // 從頭再對一次：後來的改動不能動到以前結算過的期
  }
  local.close?.();
}

// ---------------------------------------------------------------- 平行跑

const one = process.env.SEED ? Number(process.env.SEED) : null;
if (one != null) { const s: Stat = {}; await runHouse(one, s); console.log("對得起來", s); }
else if (process.env.YEAR_WORKER) {
  const [a, count, step] = process.env.YEAR_WORKER.split(",").map(Number);
  const stat: Stat = {}, errs: string[] = [];
  for (let i = 0; i < count; i++) try { await runHouse(a + i * step, stat); } catch (e) { errs.push((e as Error).message); }
  console.log(JSON.stringify({ stat, errs, count }));
} else {
  const per = Number(process.argv[2] ?? 8), start = Number(process.argv[3] ?? 1);
  const w = Math.max(1, availableParallelism() - 2);   // 留兩個核心給別的工作
  const t = Date.now();
  const outs = await Promise.all(Array.from({ length: w }, (_, i) => new Promise<{ stat: Stat; errs: string[]; count: number }>((ok, no) => {
    const c = spawn(process.execPath, [process.argv[1]], { env: { ...process.env, YEAR_WORKER: `${start + i},${per},${w}` }, stdio: ["ignore", "pipe", "inherit"] });
    let s = ""; c.stdout.on("data", (b) => (s += b)); c.on("close", () => { try { ok(JSON.parse(s.trim().split("\n").at(-1)!)); } catch { no(new Error("行程沒有正常結束")); } });
  })));
  // 以前出過錯的種子，每次都再跑一遍（1260：最後一件家事停用退錢，剛好差 0.5 元時多退了 1 元；3287：兩位室友中間屋子空了兩天；325：最後的帳單正負剛好抵掉，結算單被藏起來、結不清）
  const again: string[] = [];
  for (const s of [1260, 3287, 325]) try { await runHouse(s, {}); } catch (e) { again.push((e as Error).message); }
  const stat: Stat = {}; for (const o of outs) for (const [k, v] of Object.entries(o.stat)) stat[k] = (stat[k] ?? 0) + v;
  const errs = [...again, ...outs.flatMap((o) => o.errs)], houses = outs.reduce((a, o) => a + o.count, 0);
  console.log(`${houses} 個隨機的家各跑一年（種子 ${start}～${start + houses - 1}，${((Date.now() - t) / 1000).toFixed(0)} 秒）`);
  console.log(Object.entries(stat).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join("、"));
  if (errs.length) { console.log(`\n✗ ${errs.length} 個家對不起來。`); console.log(errs.map((e) => e.split("\n")[0]).join("\n")); console.log(`\n第一個的經過：\n${errs[0]}`); process.exit(1); }
  console.log("✓ 每一期都對得起來");
}
