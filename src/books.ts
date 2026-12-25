// 帳本：從資料庫讀出一個家的全部資料交給計算核心（ledger.ts），
// 一期結束就自動結算、開出下一期的帳單；也給總覽畫面「這期到目前為止」的試算。

import { Db, fail } from "./db.ts";
import * as L from "./ledger.ts";
import { note } from "./notice.ts";
import type { House } from "./rules.ts";
import { addDays, dayOf, dayStart, stamp } from "./time.ts";
import { rawDaily } from "./rules.ts";
import * as J from "./jobs.ts";
import * as M from "./mess.ts";

export type HouseRow = House & { ledger_from: string | null; collector_id: number | null; collector_next: number | null; dissolve_on: string | null };

type RevRow = { from_day: string; total_rent: number; period_day: number; notice_days: number; usage_enabled: number; floor_ratio: number; private_price: number | null };

export async function revs(db: Db, h: House): Promise<RevRow[]> {
  return db.all<RevRow>(`SELECT from_day, total_rent, period_day, notice_days, usage_enabled, floor_ratio, private_price FROM house_rev
    WHERE house_id = ? ORDER BY from_day`, h.house_id);
}

/** 那天生效的設定 */
export const revAt = (rs: RevRow[], d: string) => L.at(rs.map((r) => ({ ...r, from: r.from_day })), d) ?? rs[0];

export type Loaded = {
  /** first = 從哪天開始算（上次結算過的期結束那天；還沒結算過就是帳本開始那天 origin）；lots = 那之前還沒被拿走的分數 */
  inp: L.Input; first: string; origin: string; lots?: L.Lots; cuts: L.Cuts; prices: { start: string; price: number | null }[]; today: string; revs: RevRow[];
  recs: { done_id: number; chore_type_id: number; member_id: number; day: string; status: string; settled_in: number | null; done_at: number; factor: number | null; undone: boolean; withs: number[] }[];
  chores: { chore_type_id: number; name: string; active_to_day: string | null; refunded_in: number | null }[];
  members: { member_id: number; name: string; move_in: string; move_out: string | null }[];
};

/** full：從帳本第一天重算（測試用來跟「接著算」對答案；匯入的家、改版前結算的期沒有存，也走這條） */
export async function load(db: Db, h: HouseRow, now: number, known?: PeriodRow[], full = false): Promise<Loaded> {
  const tz = h.tz, hid = h.house_id;
  const today = dayOf(tz, now);
  const origin = h.ledger_from ?? today;
  const rows = known ?? await periodRows(db, h);
  const settled = rows.filter((r) => r.settled_at != null), lastP = settled.at(-1);
  const kept = !full && lastP?.has_carry ? (await db.first<{ carry: string }>(`SELECT carry FROM period WHERE period_id = ?`, lastP.period_id))!.carry : null;
  const first = kept ? lastP!.end_day : origin;
  const [rs, rooms, members, ten, abs, guests, rules, chores, crevs, recs] = await Promise.all([
    revs(db, h),
    db.all<{ space_id: number; from_day: string; private_rent: number; outside: number | null }>(
      `SELECT r.space_id, r.from_day, r.private_rent, r.outside FROM space_rev r JOIN space s ON s.space_id = r.space_id
       WHERE s.house_id = ? ORDER BY r.space_id, r.from_day`, hid),
    db.all<{ member_id: number; name: string; move_in: string; move_out: string | null; notice_day: string | null; notice_end: string | null; hold_room: number | null; fixed_rent: number | null; fixed_from: string | null }>(
      `SELECT member_id, name, move_in, move_out, notice_day, notice_end, hold_room, fixed_rent, fixed_from FROM member WHERE house_id = ? ORDER BY member_id`, hid),
    db.all<{ member_id: number; space_id: number; from_day: string; to_day: string | null }>(
      `SELECT t.member_id, t.space_id, t.from_day, t.to_day FROM tenancy t JOIN member m ON m.member_id = t.member_id WHERE m.house_id = ?`, hid),
    db.all<{ member_id: number; day: string; kind: "away" | "lost" }>(
      `SELECT a.member_id, a.day, a.kind FROM absence a JOIN member m ON m.member_id = a.member_id WHERE m.house_id = ? AND a.day >= ?`, hid, first),
    db.all<{ host_id: number; day: string; count: number }>(
      `SELECT g.host_id, g.day, g.count FROM guest g JOIN member m ON m.member_id = g.host_id
       WHERE m.house_id = ? AND g.denied_at IS NULL AND g.day >= ?`, hid, first),
    db.all<{ host_id: number; weekday: number; count: number; from_day: string; to_day: string | null }>(
      `SELECT r.host_id, r.weekday, r.count, r.from_day, r.to_day FROM guest_rule r JOIN member m ON m.member_id = r.host_id WHERE m.house_id = ?`, hid),
    db.all<{ chore_type_id: number; name: string; kind: string; active_from: number; active_to: number | null; refunded_in: number | null }>(
      `SELECT chore_type_id, name, kind, active_from, active_to, refunded_in FROM chore_type WHERE house_id = ?`, hid),
    db.all<{ chore_type_id: number; from_day: string; full_points: number; interval_days: number; sharers: string }>(
      `SELECT r.chore_type_id, r.from_day, r.full_points, r.interval_days, r.sharers FROM chore_rev r
       JOIN chore_type c ON c.chore_type_id = r.chore_type_id WHERE c.house_id = ? ORDER BY r.chore_type_id, r.from_day`, hid),
    db.all<{ done_id: number; chore_type_id: number; member_id: number; done_at: number; status: string; factor: number | null; settled_in: number | null; rated: number; undone: number; withs: string }>(
      `SELECT d.done_id, d.chore_type_id, d.member_id, d.done_at, d.status, d.factor, d.settled_in, d.rated, d.undone_at IS NOT NULL AS undone,
         (SELECT json_group_array(w.member_id) FROM chore_done_with w WHERE w.done_id = d.done_id AND w.state = 'yes') AS withs FROM chore_done d
       JOIN chore_type c ON c.chore_type_id = d.chore_type_id WHERE c.house_id = ? AND c.kind = 'periodic'${kept ? " AND d.settled_in IS NULL" : ""} ORDER BY d.done_at, d.done_id`, hid),
  ]);

  // 接著上次結算算的時候：以前的期裡，誰被扣過分（很少，有專用的索引）
  const cuts: L.Cuts = new Map();
  for (const x of kept ? await db.all<{ c: number; m: number; id: number; at: number }>(
    `SELECT d.chore_type_id AS c, d.member_id AS m, d.done_id AS id, d.done_at AS at FROM chore_type t CROSS JOIN chore_done d ON d.chore_type_id = t.chore_type_id
     WHERE t.house_id = ? AND t.kind = 'periodic' AND d.factor < 1 AND d.settled_in IS NOT NULL`, hid) : []) {
    const k = `${x.c}|${x.m}`;
    (cuts.get(k) ?? cuts.set(k, []).get(k)!).push({ id: x.id, day: dayOf(tz, x.at) });
  }

  const roomMap: L.Input["rooms"] = new Map();
  for (const r of rooms) (roomMap.get(r.space_id) ?? roomMap.set(r.space_id, []).get(r.space_id)!).push({ from: r.from_day, rent: r.private_rent, outside: r.outside });
  const absent = new Map<string, "away" | "lost">(abs.map((a) => [`${a.member_id}|${a.day}`, a.kind]));
  const gmap = new Map<string, number>();
  for (const g of guests) gmap.set(`${g.host_id}|${g.day}`, g.count);
  // 固定的客人：展開成每一天（同一天另外登記的以登記的為準）
  const horizon = addDays(today, 70);
  for (const r of rules) {
    for (let d = r.from_day < first ? first : r.from_day; d < (r.to_day ?? horizon) && d < horizon; d = addDays(d, 1)) {
      if (new Date(d + "T00:00:00Z").getUTCDay() !== r.weekday) continue;
      const k = `${r.host_id}|${d}`;
      if (!guests.some((g) => `${g.host_id}|${g.day}` === k)) gmap.set(k, (gmap.get(k) ?? 0) + r.count);
    }
  }
  // 否認的固定客人：那天登記了一筆 denied 的就蓋掉
  const denied = await db.all<{ host_id: number; day: string }>(`SELECT g.host_id, g.day FROM guest g JOIN member m ON m.member_id = g.host_id
    WHERE m.house_id = ? AND g.denied_at IS NOT NULL AND g.day >= ?`, hid, first);
  for (const g of denied) gmap.delete(`${g.host_id}|${g.day}`);

  const usage = new Map<string, number>();
  if (rs.some((r) => r.usage_enabled)) {
    const daily = await db.all<{ member_id: number; day: string; common_sec: number }>(
      `SELECT d.member_id, d.day, d.common_sec FROM presence_daily d JOIN member m ON m.member_id = d.member_id WHERE m.house_id = ? AND d.day >= ?`, hid, first);
    for (const x of daily) usage.set(`${x.member_id}|${x.day}`, x.common_sec);
    const from = h.presence_purged_before && h.presence_purged_before > first ? h.presence_purged_before : first;
    for (const [id, days] of await rawDaily(db, h, dayStart(tz, from), now))
      for (const [d, x] of days) usage.set(`${id}|${d}`, Math.max(x.home - x.room, 0));
  }

  const revBy = new Map<number, L.Chore["revs"]>();
  for (const r of crevs) (revBy.get(r.chore_type_id) ?? revBy.set(r.chore_type_id, []).get(r.chore_type_id)!)
    .push({ from: r.from_day, full: r.full_points, interval: r.interval_days, sharers: JSON.parse(r.sharers) });
  const periodic = chores.filter((c) => c.kind === "periodic");
  const dissolve = h.dissolve_on;
  // 解散那天起沒有房租：總租金、房間都是 0（那之後只剩結清）
  const stop = <T extends { from: string }>(xs: T[], zero: T) => (dissolve ? [...xs.filter((x) => x.from < dissolve), zero] : xs);
  if (dissolve) for (const [k, v] of roomMap) roomMap.set(k, stop(v, { from: dissolve, rent: 0, outside: null }));
  const lc: L.Chore[] = periodic.map((c) => {
    const f = dayOf(tz, c.active_from);
    let to = c.active_to != null ? dayOf(tz, c.active_to) : null;
    if (dissolve && (to == null || to > dissolve)) to = dissolve;
    return { id: c.chore_type_id, from: f < first ? first : f, to, revs: revBy.get(c.chore_type_id) ?? [] };
  });
  const lrecs = recs.map((r) => ({ ...r, undone: !!r.undone, withs: JSON.parse(r.withs) as number[], day: dayOf(tz, r.done_at) }));

  const inp: L.Input = {
    rent: stop(rs.map((r) => ({ from: r.from_day, total: r.total_rent })), { from: dissolve ?? "", total: 0 }),
    rooms: roomMap,
    pd: rs.map((r) => ({ from: r.from_day, day: r.period_day })),
    setting: rs.map((r) => ({ from: r.from_day, usage: !!r.usage_enabled, floor: r.floor_ratio })),
    members: members.map((m) => ({ id: m.member_id, move_in: m.move_in < origin ? origin : m.move_in,
      move_out: dissolve && (m.move_out == null || m.move_out > dissolve) ? dissolve : m.move_out,
      notice_day: m.notice_day, notice_end: m.notice_end, hold_room: m.hold_room,
      fixed: m.fixed_from != null ? { from: m.fixed_from, rent: m.fixed_rent ?? 0 } : null })),
    tenancy: ten.map((t) => ({ member: t.member_id, space: t.space_id, from: t.from_day, to: t.to_day })),
    absent, guests: gmap, usage,
    chores: lc,
    records: lrecs.filter((r) => r.day >= origin).map((r) => ({ id: r.done_id, chore: r.chore_type_id, member: r.member_id, day: r.day,
      factor: r.status === "pending" ? null : r.status === "rejected" ? 0 : (r.factor ?? 1), rated: r.status !== "pending" && !!r.rated })),
  };
  return {
    inp, first, origin, lots: kept ? L.unpackLots(kept) : undefined, cuts, today, revs: rs, recs: lrecs,
    prices: settled.filter((r) => r.start_day < first).map((r) => ({ start: r.start_day, price: r.price })),
    chores: periodic.map((c) => ({ chore_type_id: c.chore_type_id, name: c.name, active_to_day: lc.find((x) => x.id === c.chore_type_id)!.to, refunded_in: c.refunded_in })),
    members: members.map((m) => ({ member_id: m.member_id, name: m.name, move_in: m.move_in, move_out: m.move_out })),
  };
}

// ---------------------------------------------------------------- 期

export function periodList(ld: Loaded, until: string) {
  return L.periods(ld.first, ld.inp.pd, until);
}

export type PeriodRow = { period_id: number; start_day: string; end_day: string; settled_at: number | null; fund_after: number | null; price: number | null; has_carry: number };

export const ledgerOf = (ld: Loaded, until: string) => new L.Ledger(ld.inp, ld.first, until, ld.lots, ld.cuts);

/** 某一天所在那一期的每分價；那期沒有價（只有一個人住）就用前一個有價的期 */
export function priceFor(ld: Loaded, led: L.Ledger) {
  const all = [...ld.prices, ...[...led.periodInfo].map(([start, x]) => ({ start, price: x.price }))];
  return (d: string) => all.filter((x) => x.start <= d && x.price != null).at(-1)?.price ?? null;
}

const sumMap = (m: Map<number, number>) => [...m.values()].reduce((a, b) => a + b, 0);
const residentOn = (ld: Loaded, id: number, d: string) => {
  const m = ld.inp.members.find((x) => x.id === id);
  return !!m && m.move_in <= d && (m.move_out == null || d < m.move_out);
};

const r2 = (x: number) => Math.round(x * 100) / 100;
/** 基本房租的算式：房間、公共（含空房）、通知期的房間；of 是完整一期的天數 */
const partsView = (p: { room: number; shared: number; hold: number; days: number; hold_days: number } | undefined, of: number) =>
  p ? { room: r2(p.room), shared: r2(p.shared), hold: r2(p.hold), days: p.days, hold_days: p.hold_days, of } : null;
/** 這筆家事算誰做的：登記的人和確認過一起做的人平分 */
const doers = (r: { member_id: number; withs: number[] }) => [r.member_id, ...r.withs];

/** 這期的帳單（期初預繳）：照現在知道的住戶算這期的基本房租，加上上一期結算的調整 */
type Carry = { layer1: number; layer2: number; mess: number; trueup: number; refund: number; detail: any };
function billLines(ld: Loaded, led: L.Ledger, p: L.Period, carry: Map<number, Carry>) {
  const base = L.roundAll(led.base(p.start, p.end));
  const parts = led.baseParts(p.start, p.end), full = L.cycleOf(p.start, L.at(ld.inp.pd, p.start)?.day ?? 1).len;
  const ids = new Set([...base.keys(), ...carry.keys()]);
  return [...ids].sort((a, b) => a - b).map((id) => {
    const c = carry.get(id) ?? { layer1: 0, layer2: 0, mess: 0, trueup: 0, refund: 0, detail: {} };
    const b = base.get(id) ?? 0;
    const total = b + c.layer1 + c.layer2 + c.mess + c.trueup - c.refund;
    return { member_id: id, base: b, layer1: c.layer1, layer2: c.layer2, mess: c.mess, trueup: c.trueup, refund: c.refund, total,
      cash: !residentOn(ld, id, p.start) || total < 0 ? 1 : 0, detail: JSON.stringify({ ...c.detail, base: partsView(parts.get(id), full) }) };
  }).filter((x) => x.base || x.total || x.layer1 || x.layer2 || x.mess || x.trueup || x.refund);
}

function insertBill(db: Db, h: House, p: L.Period, lines: ReturnType<typeof billLines>) {
  const pid = `(SELECT period_id FROM period WHERE house_id = ${Number(h.house_id)} AND start_day = '${p.start}')`;
  const v = (k: string) => `json_extract(value, '$.${k}')`;
  return [
    db.prep(`INSERT INTO period (house_id, start_day, end_day) VALUES (?, ?, ?) ON CONFLICT (house_id, start_day) DO NOTHING`, h.house_id, p.start, p.end),
    db.prep(`INSERT INTO bill_line (period_id, member_id, base, layer1, layer2, mess, trueup, refund, total, cash, detail)
      SELECT ${pid}, ${["member_id", "base", "layer1", "layer2", "mess", "trueup", "refund", "total", "cash", "detail"].map(v).join(", ")} FROM json_each(?)`,
      JSON.stringify(lines)),
  ];
}

/**
 * 一期結算：
 *   第一層 = 那期每天的每分價 × 該做的份 − 這次併進來的紀錄拿走的分數值多少（評分還沒結束的下一次再算）
 *   基本房租補差 = 那期實際的基本房租 − 期初預繳的
 *   停用的家事：基金裡它剩下的分數，照當初每個人該做的份退
 *   髒亂：k 定下來的，造成的人付、收好的人拿（mess.ts）；還沒人收的錢留在基金
 * 結果寫進下一期的帳單。
 */
async function settleOne(db: Db, h: HouseRow, ld: Loaded, p: L.Period, row: PeriodRow, next: L.Period, now: number) {
  const led = ledgerOf(ld, next.end > p.end ? next.end : p.end);
  const { claims, left } = led.replay();
  const included = ld.recs.filter((r) => r.status !== "pending" && r.settled_in == null && r.day < p.end && r.day >= ld.origin);
  const owe = led.owe(p.start, p.end), owePts = led.owePoints(p.start, p.end);
  const pinfo = led.periodInfo.get(p.start);
  const done = new Map<number, number>(), donePts = new Map<number, number>();
  const choreName = new Map(ld.chores.map((c) => [c.chore_type_id, c.name]));
  type Did = { what: string; day: string; pts: number; money: number; n: number; f: number };
  const did = new Map<number, Did[]>();   // 帳單點開看：做了哪幾件、各幾分
  for (const r of included) {
    const c = claims.get(r.done_id) ?? [], who = doers(r);
    const v = led.value(c) / who.length, pt = c.reduce((a, x) => a + x.pts, 0) / who.length;
    for (const id of who) {
      done.set(id, (done.get(id) ?? 0) + v);
      donePts.set(id, (donePts.get(id) ?? 0) + pt);
      if (r.undone) continue;   // 撤回的不列在帳單上
      (did.get(id) ?? did.set(id, []).get(id)!).push({ what: choreName.get(r.chore_type_id) ?? "", day: r.day, pts: +pt.toFixed(3), money: r2(v),
        n: who.length, f: r.status === "rejected" ? 0 : r.factor ?? 1 });
    }
  }
  const oweBy = led.oweByChore(p.start, p.end), actualParts = led.baseParts(p.start, p.end);
  const pFull = L.cycleOf(p.start, L.at(ld.inp.pd, p.start)?.day ?? 1).len;
  const layer1 = new Map<number, number>();
  for (const id of new Set([...owe.keys(), ...done.keys()])) layer1.set(id, (owe.get(id) ?? 0) - (done.get(id) ?? 0));

  const billed = new Map((await db.all<{ member_id: number; base: number }>(`SELECT member_id, base FROM bill_line WHERE period_id = ?`, row.period_id))
    .map((x) => [x.member_id, x.base]));
  const actual = led.base(p.start, p.end);
  const trueup = new Map<number, number>();
  for (const id of new Set([...actual.keys(), ...billed.keys()])) trueup.set(id, (actual.get(id) ?? 0) - (billed.get(id) ?? 0));

  // 停用的家事：到這期結束前已經停用、紀錄都定分了（上面的髒亂投票也結束了），就把基金裡它剩下的錢退掉
  const messRows = await M.openRows(db, h);
  const pending = new Set([...ld.recs.filter((r) => r.status === "pending").map((r) => r.chore_type_id), ...M.pendingChores(messRows)]);
  const refund = new Map<number, number>();
  const refunded: number[] = [], refundBy = new Map<number, { what: string; money: number }[]>();
  for (const c of ld.chores) {
    if (c.refunded_in != null || c.active_to_day == null || c.active_to_day > p.end || pending.has(c.chore_type_id)) continue;
    for (const [id, x] of led.refund(c.chore_type_id, left.get(c.chore_type_id) ?? new Map())) {
      refund.set(id, (refund.get(id) ?? 0) + x);
      (refundBy.get(id) ?? refundBy.set(id, []).get(id)!).push({ what: c.name, money: r2(x) });
    }
    refunded.push(c.chore_type_id);
  }

  // 第二層：已經成立、私人每分價已經定下來的交易；每條都是整數元，不用再分尾數
  const suggest = await J.suggestStmts(db, h, now, p.end);   // 第一次結算 = 適應期結束：算出建議價，7 天後定下來
  const l2 = await J.forSettle(db, h, p.end, now, (d) => J.priceOn(h, revAt(ld.revs, d)?.private_price, now));

  // 髒亂：用回報那天的每分價；每筆都是整數元
  const stillOpen = new Set(ld.recs.filter((r) => r.status === "pending" && r.settled_in == null).map((r) => r.done_id));
  const ms = M.forSettle(messRows, h.tz, p.end, priceFor(ld, led),
    new Set(refunded), !!h.dissolve_on && h.dissolve_on <= p.end, (c, place) => (c != null ? choreName.get(c) ?? "" : place ?? ""),
    (id) => stillOpen.has(id));

  // 這次結算後，基金裡還沒人拿的分數值多少（還沒人收的髒亂的錢也在裡面）
  const settledIds = new Set(ld.recs.filter((x) => x.settled_in != null || included.includes(x)).map((x) => x.done_id));
  const { left: settledLeft, cuts } = led.replay((r) => settledIds.has(r.id));
  const gone = new Set([...refunded, ...ld.chores.filter((c) => c.refunded_in != null).map((c) => c.chore_type_id)]);
  const worth = Math.round(led.fund(settledLeft, p.end, gone)) + ms.fund;
  // 下一期從這裡接著算：還沒定案的紀錄會來拿到它那天為止的分數，那之後的日子要分開留
  const waitingFrom = new Map<number, string>();
  for (const r of ld.recs) if (!settledIds.has(r.done_id) && r.day < p.end)
    waitingFrom.set(r.chore_type_id, [waitingFrom.get(r.chore_type_id) ?? "9999", addDays(r.day, 1)].sort()[0]);
  const carryLots = L.packLots(led.lots, settledLeft, p.end, (c) => waitingFrom.get(c) ?? p.end, gone, cuts);
  const before = (await db.first<{ fund_after: number }>(`SELECT fund_after FROM period WHERE house_id = ? AND end_day <= ? AND fund_after IS NOT NULL
    ORDER BY end_day DESC LIMIT 1`, h.house_id, p.start))?.fund_after ?? 0;

  // 這期沒有人有第一層的錢（家事都停用了，只剩退錢）：零頭由退的錢吸收，不然會多退或少退 1 元
  const rt = L.roundAll(trueup), rr = L.roundAll(refund, layer1.size ? undefined : before + sumMap(ms.sum) - sumMap(ms.refund) - worth);
  for (const [id, x] of ms.refund) rr.set(id, (rr.get(id) ?? 0) + x);
  // 代收人收進來的都是整數元。零頭跟著基金走：第一層湊成「基金該有的錢 − 原本的錢」，
  // 這樣帳本上的基金永遠等於代收人手上的現金，不會每期差 1 元、越差越多
  const others = sumMap(ms.sum) - sumMap(rr);
  const r1 = L.roundAll(layer1, worth - before - others);
  const fund = before + sumMap(r1) + others;
  if (Math.abs(fund - worth) > 2) console.error(`對帳：家 ${h.house_id} ${p.start} 結算後基金 ${fund}，照分數算是 ${worth}`);
  // 為什麼該做的不是剛好平分：住了幾天、幾天不在家、幾個客人晚
  const lived = (id: number) => {
    let days = 0, away = 0, guests = 0;
    for (let d = p.start; d < p.end; d = addDays(d, 1)) if (residentOn(ld, id, d)) {
      const a = ld.inp.absent.get(`${id}|${d}`);
      days++; if (a) away++; if (a !== "lost") guests += ld.inp.guests.get(`${id}|${d}`) ?? 0;
    }
    return { days, away, guests };
  };
  const carry = new Map<number, Carry>();
  for (const id of new Set([...r1.keys(), ...rt.keys(), ...rr.keys(), ...l2.sum.keys(), ...ms.sum.keys()]))
    carry.set(id, { layer1: r1.get(id) ?? 0, layer2: l2.sum.get(id) ?? 0, mess: ms.sum.get(id) ?? 0, trueup: rt.get(id) ?? 0, refund: rr.get(id) ?? 0,
      detail: { period: [p.start, p.end], owe: +(owe.get(id) ?? 0).toFixed(2), done: +(done.get(id) ?? 0).toFixed(2),
        owe_points: +(owePts.get(id) ?? 0).toFixed(3), price: pinfo?.price != null ? +pinfo.price.toFixed(4) : null,
        done_points: +(donePts.get(id) ?? 0).toFixed(3), lived: lived(id),
        owe_by: [...(oweBy.get(id) ?? new Map<number, { pts: number; money: number }>())].map(([c, x]) => ({ what: choreName.get(c) ?? "", pts: +x.pts.toFixed(3), money: r2(x.money) })),
        did: did.get(id) ?? [], public_rent: pinfo ? r2(pinfo.rent) : null, all_points: pinfo ? r2(pinfo.points) : null,
        actual: partsView(actualParts.get(id), pFull), refund_by: refundBy.get(id) ?? [], base_actual: +(actual.get(id) ?? 0).toFixed(2), base_billed: billed.get(id) ?? 0,
        refund: +(refund.get(id) ?? 0).toFixed(2), layer2: l2.items.get(id) ?? [], mess: ms.items.get(id) ?? [] } });
  const lines = billLines(ld, led, next, carry);

  await db.batch([
    db.prep(`UPDATE period SET settled_at = ?, fund_after = ?, price = ?, carry = ? WHERE period_id = ? AND settled_at IS NULL`,
      now, fund, pinfo?.price ?? null, carryLots, row.period_id),
    ...insertBill(db, h, next, lines),
    db.prep(`UPDATE chore_done SET settled_in = ? WHERE done_id IN (SELECT value FROM json_each(?))`, row.period_id, JSON.stringify(included.map((r) => r.done_id))),
    // 以後不再重算這幾筆：把拿到的分數存下來給畫面用
    db.prep(`UPDATE chore_done SET points = (SELECT json_extract(value, '$[1]') FROM json_each(?) WHERE json_extract(value, '$[0]') = done_id)
      WHERE done_id IN (SELECT json_extract(value, '$[0]') FROM json_each(?))`,
      ...(() => { const x = JSON.stringify([...settledIds].filter((i) => claims.has(i)).map((i) => [i, +claims.get(i)!.reduce((a, y) => a + y.pts, 0).toFixed(4)])); return [x, x]; })()),
    db.prep(`UPDATE chore_type SET refunded_in = ? WHERE chore_type_id IN (SELECT value FROM json_each(?))`, row.period_id, JSON.stringify(refunded)),
    J.markSettled(db, row.period_id, l2.lines),
    ...M.markSettled(db, h, row.period_id, ms, now),
    ...suggest,
    note(db, h.house_id, "bill", now, { data: { start: next.start } }),
    // 按次型的照片：那筆的錢都結算了（或沒有交易）就刪
    db.prep(`DELETE FROM chore_photo WHERE done_id IN (SELECT d.done_id FROM chore_done d JOIN chore_type c ON c.chore_type_id = d.chore_type_id
      WHERE c.house_id = ? AND c.kind = 'per_use' AND d.done_at < ? AND NOT EXISTS (SELECT 1 FROM job j JOIN job_line l ON l.job_id = j.job_id
        WHERE j.done_id = d.done_id AND l.settled_in IS NULL AND l.state <> 'withdrawn'))`, h.house_id, dayStart(h.tz, p.end)),
    // 家事照片只是評分用的證明，結算完就刪掉（還在評分的留著）
    db.prep(`DELETE FROM chore_photo WHERE done_id IN (SELECT value FROM json_each(?))`, JSON.stringify(included.map((r) => r.done_id))),
  ]);
}

/**
 * 這一期就生效的改動（補填入住日、改這一期的租金、解散）：還沒有人動過的帳單照現在的情況重算，
 * 還沒有帳單的人補一張。已經繳了（或按了「我付了」）的不動，差額在這期結算時補。
 */
export async function reissue(db: Db, old: HouseRow, now: number) {
  const h = (await db.first<HouseRow>(`SELECT * FROM house WHERE house_id = ?`, old.house_id))!;
  const rows = await periodRows(db, h), open = rows.find((r) => r.settled_at == null);
  if (!open || open.end_day === NEVER) return;
  const ld = await load(db, h, now, rows), led = ledgerOf(ld, open.end_day);
  const base = L.roundAll(led.base(open.start_day, open.end_day)), parts = led.baseParts(open.start_day, open.end_day);
  const full = L.cycleOf(open.start_day, L.at(ld.inp.pd, open.start_day)?.day ?? 1).len;
  const bills = await db.all<{ member_id: number; base: number; total: number; paid_at: number | null; busy: number }>(
    `SELECT b.member_id, b.base, b.total, b.paid_at, EXISTS (SELECT 1 FROM payment y WHERE y.period_id = b.period_id AND y.member_id = b.member_id
       AND y.kind = 'bill' AND y.voided_at IS NULL) AS busy FROM bill_line b WHERE b.period_id = ?`, open.period_id);
  const out = [...new Set([...base.keys(), ...bills.map((b) => b.member_id)])].map((id) => ({ id, base: base.get(id) ?? 0, old: bills.find((b) => b.member_id === id) }))
    .filter((x) => !(x.old && (x.old.paid_at != null || x.old.busy)) && x.base !== (x.old?.base ?? 0))
    .map((x) => ({ id: x.id, base: x.base, total: (x.old?.total ?? 0) - (x.old?.base ?? 0) + x.base, part: partsView(parts.get(x.id), full), is_new: x.old ? 0 : 1 }));
  if (!out.length) return;
  const j = JSON.stringify(out), v = (k: string) => `json_extract(value, '$.${k}')`;
  const pick = (k: string) => `(SELECT ${v(k)} FROM json_each(?) WHERE ${v("id")} = bill_line.member_id)`;
  await db.batch([
    db.prep(`UPDATE bill_line SET base = ${pick("base")}, total = ${pick("total")}, cash = CASE WHEN ${pick("total")} < 0 THEN 1 ELSE cash END,
      detail = json_set(detail, '$.base', json(${pick("part")}))
      WHERE period_id = ? AND member_id IN (SELECT ${v("id")} FROM json_each(?) WHERE ${v("is_new")} = 0)`, j, j, j, j, open.period_id, j),
    db.prep(`INSERT INTO bill_line (period_id, member_id, base, layer1, layer2, mess, trueup, refund, total, cash, detail)
      SELECT ?, ${v("id")}, ${v("base")}, 0, 0, 0, 0, 0, ${v("total")}, 0, json_object('base', json(${v("part")})) FROM json_each(?) WHERE ${v("is_new")} = 1`, open.period_id, j),
  ]);
}

/** 每個人都要搬走了：最後一個人搬走那天就是解散日，不用另外提案（不然最後一個人會走不了）；有人取消或有人住進來就恢復 */
export async function syncEnd(db: Db, h: HouseRow) {
  const x = (await db.first<{ on: string | null; auto: number; staying: number; last: string | null }>(`SELECT h.dissolve_on AS "on", h.dissolve_auto AS auto,
      (SELECT COUNT(*) FROM member m WHERE m.house_id = h.house_id AND m.move_out IS NULL) AS staying, (SELECT MAX(m.move_out) FROM member m WHERE m.house_id = h.house_id) AS last
    FROM house h WHERE h.house_id = ?`, h.house_id))!;
  const to = x.staying ? null : x.last;
  if ((x.on && !x.auto) || to === x.on) return;
  const open = (await periodRows(db, h)).find((r) => r.settled_at == null);
  const pd = (await revs(db, h)).map((r) => ({ from: r.from_day, day: r.period_day }));
  const natural = open ? L.periods(open.start_day, pd, addDays(open.start_day, 1))[0].end : null;
  await db.batch([
    db.prep(`UPDATE house SET dissolve_on = ?, dissolve_auto = ?, reissue = 1 WHERE house_id = ?`, to, to ? 1 : 0, h.house_id),
    ...(open ? [db.prep(`UPDATE period SET end_day = ? WHERE period_id = ?`, to && to > open.start_day && to < natural! ? to : natural, open.period_id)] : []),
  ]);
}

/** 解散以後還有沒有東西沒結束：評分中、還在談、還沒進帳單、停用的家事還沒退基金 */
export async function loose(db: Db, h: HouseRow) {
  const hid = h.house_id;
  return (await db.first<{ n: number }>(`SELECT
      EXISTS (SELECT 1 FROM chore_done d JOIN chore_type c ON c.chore_type_id = d.chore_type_id WHERE c.house_id = ? AND c.kind = 'periodic' AND d.settled_in IS NULL)
    + EXISTS (SELECT 1 FROM job_line l JOIN job j ON j.job_id = l.job_id WHERE j.house_id = ? AND l.settled_in IS NULL AND l.state <> 'withdrawn')
    + EXISTS (SELECT 1 FROM mess m WHERE m.house_id = ? AND m.voided_at IS NULL AND m.clean_settled_in IS NULL)
    + EXISTS (SELECT 1 FROM chore_type c WHERE c.house_id = ? AND c.kind = 'periodic' AND c.refunded_in IS NULL) AS n`, hid, hid, hid, hid))!.n > 0;
}

export const periodRows = (db: Db, h: HouseRow) =>
  db.all<PeriodRow>(`SELECT period_id, start_day, end_day, settled_at, fund_after, price, carry IS NOT NULL AS has_carry FROM period WHERE house_id = ? ORDER BY start_day`, h.house_id);

/** 有一期結束了還沒結算？網頁打開時先看這個：結算和算畫面分兩次請求做，各自不超過 D1 的查詢上限 */
export const settleDue = (rows: PeriodRow[], h: HouseRow, now: number) => rows.some((r) => r.settled_at == null && r.end_day <= dayOf(h.tz, now) && r.end_day < NEVER);
/** 解散後都結清了：最後一期不再結束 */
export const NEVER = "9999-12-31";

/** 確保：第一期的帳單開了；已經結束的期都結算了（一次最多 limit 期，D1 一次請求的查詢數有上限） */
export async function ensure(db: Db, h: HouseRow, now: number, limit = 3, known?: PeriodRow[]): Promise<PeriodRow[] | undefined> {
  if (!h.ledger_from) return;
  // 平常的情況（這期還沒結束）只要一個查詢就知道不用做事；D1 免費方案一次請求最多 50 個查詢
  const today = dayOf(h.tz, now);
  const quick = known ?? await periodRows(db, h);
  const q = quick.find((r) => r.settled_at == null);
  if (q && q.end_day > today) return quick;
  // 新的家：第一張帳單等建家隔天才開，建家當天加入的室友都算在第一張裡（不用等下一期補差）
  if (!quick.length && today <= h.ledger_from) return quick;
  for (let i = 0; i <= limit; i++) {
    if (i === limit && quick.length) return;   // 這次的份做完了，不用再讀一次
    const ld = await load(db, h, now);
    const ps = periodList(ld, addDays(ld.today, 1));
    if (!ps.length) return;
    const D = h.dissolve_on, cutEnd = (p: L.Period): L.Period => (D && p.start < D && D < p.end ? { ...p, end: D } : p);
    const rows = await periodRows(db, h);
    if (!rows.length) {
      const led = new L.Ledger(ld.inp, ld.first, ps[0].end), p0 = cutEnd(ps[0]);
      await db.batch(insertBill(db, h, p0, billLines(ld, led, p0, new Map())));
      continue;
    }
    const open = rows.find((r) => r.settled_at == null);
    if (!open || open.end_day > ld.today || i === limit) return;
    const p = { start: open.start_day, end: open.end_day };
    let nextP = cutEnd(L.periods(open.end_day, ld.inp.pd, addDays(open.end_day, 1))[0]);
    if (D && nextP.start >= D) {   // 解散以後：每 8 天結算一次還沒結束的，都結束了就停
      if (open.start_day >= D) {
        if (!await loose(db, h)) { await db.run(`UPDATE period SET end_day = ? WHERE period_id = ? AND settled_at IS NULL`, NEVER, open.period_id); return; }
        await J.closeAll(db, h, now);   // 等了 8 天還沒按同意的不算；還在還價的照最新喊的
      }
      nextP = { start: open.end_day, end: addDays(open.end_day, 8) };
    }
    await J.due(db, h, now);   // 到期的交易先成立，才併得進這次
    await M.due(db, h, now);   // 髒亂的投票也是
    await settleOne(db, h, ld, p, open, nextP, now);
  }
}

// ---------------------------------------------------------------- 給畫面看

/** 這期到目前為止：每個人的帳單、第一層試算、基金、每件家事累積了多少 */
export async function snapshot(db: Db, h: HouseRow, now: number, known?: PeriodRow[], full = false) {
  const rows = known ?? await periodRows(db, h);
  const ld = await load(db, h, now, rows, full);
  // 還沒開第一張帳單（建家當天）：照算出來的第一期顯示估算
  const first = rows.length ? null : periodList(ld, addDays(ld.today, 1))[0];
  let cur = rows.find((r) => r.settled_at == null)
    ?? (first ? { period_id: null as unknown as number, start_day: first.start, end_day: first.end, settled_at: null, fund_after: null, price: null, has_carry: 0 } : null);
  if (cur?.end_day === NEVER) cur = { ...cur, end_day: addDays(ld.today, 1) };   // 解散後都結束了：算到今天就好
  const end = cur?.end_day ?? addDays(ld.today, 1);
  const led = ledgerOf(ld, end > addDays(ld.today, 1) ? end : addDays(ld.today, 1));
  const { claims, left, cuts, held } = led.replay();
  const tomorrow = addDays(ld.today, 1);
  // 被扣過分的人現在再做一次，沒有人評的話只拿得到這麼多：家事 → 室友 → 分數和錢
  const own = new Map<number, Record<number, { pts: number; money: number }>>();
  for (const [k, v] of cuts) {
    const day = v.map((x) => x.day).sort().at(-1)!;
    const [chore, id] = k.split("|").map(Number), rem = left.get(chore);
    if (!rem || ![...rem].some(([d, x]) => d <= day && x > 1e-9)) continue;
    const w = led.waiting(new Map([[chore, new Map([...rem].filter(([d]) => d > day))]]), tomorrow).get(chore)!;
    (own.get(chore) ?? own.set(chore, {}).get(chore)!)[id] = w;
  }

  // 每件家事現在累積了多少分、值多少錢（還沒被拿走的）
  const accrued = led.waiting(left, tomorrow);
  // 每筆紀錄拿了幾分（評分打折的剩下會留給下一筆，所以分數會變）
  const recPoints = new Map<number, number>();
  for (const [id, c] of claims) recPoints.set(id, c.reduce((a, x) => a + x.pts, 0));

  // 這期到今天為止的第一層試算：還沒結算的紀錄都算（評分中的先當滿分）
  let live: Record<number, { owe: number; done: number; owe_points: number; done_points: number }> = {};
  if (cur) {
    const owe = led.owe(cur.start_day, tomorrow);
    const ids = new Set(owe.keys());
    for (const id of ids) live[id] = { owe: owe.get(id)!, done: 0, owe_points: 0, done_points: 0 };
    for (const [d, c] of led.days) {
      if (d < cur.start_day || d >= tomorrow) continue;
      for (const [chore, p] of c.prod) for (const [id, w] of c.share.get(chore)!) {
        live[id] ??= { owe: 0, done: 0, owe_points: 0, done_points: 0 };
        live[id].owe_points += p * w;
      }
    }
    for (const r of ld.recs) {
      if (r.settled_in != null || r.day < ld.origin) continue;
      const c = claims.get(r.done_id) ?? [], who = doers(r);
      for (const id of who) {
        live[id] ??= { owe: 0, done: 0, owe_points: 0, done_points: 0 };
        live[id].done += led.value(c) / who.length;
        live[id].done_points += c.reduce((a, x) => a + x.pts, 0) / who.length;
      }
    }
  }
  const t = led.days.get(ld.today);
  // 這期的帳單＋以前還沒標記繳了的（同一句查詢，不多花 D1 的查詢數）：沒繳的帳單換期後不能就這樣不見
  const billRows = await db.all<Record<string, any>>(
    `SELECT b.*, m.name, p.start_day, p.end_day, b.total - COALESCE((SELECT SUM(y.amount) FROM payment y WHERE y.period_id = b.period_id AND y.member_id = b.member_id
       AND y.kind = 'bill' AND y.confirmed_at IS NOT NULL AND y.voided_at IS NULL), CASE WHEN b.paid_at IS NULL THEN 0 ELSE b.total END) AS rest FROM bill_line b JOIN member m ON m.member_id = b.member_id JOIN period p ON p.period_id = b.period_id
     WHERE p.house_id = ? AND (b.period_id = ? OR (b.paid_at IS NULL AND b.total <> 0)) ORDER BY b.period_id, b.member_id`,
    h.house_id, cur?.period_id ?? -1);
  for (const b of billRows) { b.detail = JSON.parse(b.detail); b.paid_at = stamp(h.tz, b.paid_at); }
  const bills = billRows.filter((b) => b.period_id === cur?.period_id);
  const unpaid = billRows.filter((b) => b.period_id !== cur?.period_id);
  const history = rows.filter((r) => r.settled_at != null).reverse().map((r) => ({ ...r, settled_at: stamp(h.tz, r.settled_at) }));
  return {
    ld, led, priceFor: priceFor(ld, led),
    period: cur ? { period_id: cur.period_id, start: cur.start_day, end: cur.end_day } : null,
    today: { price: t?.price ?? null, public_rent: t?.publicRent ?? 0, residents: t?.residents.length ?? 0,
      head: t ? Object.fromEntries(t.head) : {}, produced: t ? [...t.prod.values()].reduce((a, b) => a + b, 0) : 0,
      // 照現在的住戶和租金，這期實際要付房東多少：期中改過的話，會跟已經繳過的帳單加起來不一樣（差額下一期補）
      due: cur ? Math.round([...led.base(cur.start_day, cur.end_day).values()].reduce((a, b) => a + b, 0)) : 0,
      period_rent: cur ? led.periodInfo.get(cur.start_day)?.rent ?? 0 : 0, period_points: cur ? led.periodInfo.get(cur.start_day)?.points ?? 0 : 0 },
    fund: Math.round(led.fund(left, tomorrow, new Set(ld.chores.filter((c) => c.refunded_in != null).map((c) => c.chore_type_id)))),
    accrued, own, held, recPoints, live, bills, unpaid, history,
  };
}

export const noticeEnd = (day: string, days: number) => (days > 0 ? addDays(day, days + 1) : null);

export function assertNotSettled(rows: { start_day: string; end_day: string; settled_at: number | null }[], day: string) {
  if (rows.some((r) => r.settled_at != null && day >= r.start_day && day < r.end_day)) fail(50905, "那一期已經結算過了，不能再改");
}
