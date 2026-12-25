// 錢有沒有到手：付的人按「我付了」，收的人按「收到了」才算完成。另一邊一定是代收人。
//
//   bill     帳單。正的＝他繳給代收人；負的＝代收人付給他。可以分幾次繳
//   advance  有人沒繳、付房東的錢不夠，其他人自願先墊。可以好幾個人墊，總額不超過缺口
//   back     沒繳的人後來繳了，代收人先還墊的人（照各自墊的比例）
//
// 沒按就一直等著，不會自動算收到：這是現金有沒有到手的事實。按錯可以改回來，紀錄留著。

import { type Db, fail } from "./db.ts";
import type { HouseRow } from "./books.ts";
import type { Me } from "./auth.ts";
import { roundAll } from "./ledger.ts";
import { note } from "./notice.ts";

export type Pay = { payment_id: number; period_id: number; member_id: number; kind: "bill" | "advance" | "back"; amount: number; method: string;
  claimed_at: number | null; confirmed_at: number | null; voided_at: number | null };
const METHODS = ["transfer", "cash", "treat"];

/** 一期付房東的錢夠不夠：缺口、每個人還有多少墊的錢沒拿回來、現在可以還多少（純計算） */
export function shortfall(bills: { member_id: number; base: number; total: number }[], pays: Pay[]) {
  const live = pays.filter((p) => p.voided_at == null), ok = live.filter((p) => p.confirmed_at != null);
  const sum = (xs: { amount: number }[]) => xs.reduce((a, x) => a + x.amount, 0);
  const rent = bills.reduce((a, b) => a + b.base, 0), all = bills.reduce((a, b) => a + b.total, 0);
  const need = Math.max(0, Math.min(rent, all));   // 該收的比房租多：多的是進基金的，不急；比較少：差的由基金付
  const received = sum(ok.filter((p) => p.kind === "bill"));
  const out = new Map<number, number>();           // 墊了還沒拿回來的（已經說要還、他還沒按收到的也先扣）
  for (const p of live) if (p.kind === "back" || (p.kind === "advance" && p.confirmed_at != null)) out.set(p.member_id, (out.get(p.member_id) ?? 0) + p.amount);
  const lent = [...out.values()].reduce((a, b) => a + b, 0);
  // 還沒繳的人總共欠多少：缺口不會比這個大（都繳齊了就沒有缺口，墊的一定還得完；基金退出來的比房租多的那期也一樣）
  const owed = bills.reduce((a, b) => a + Math.max(0, b.total - (b.total > 0 ? sum(ok.filter((p) => p.kind === "bill" && p.member_id === b.member_id)) : 0)), 0);
  const missing = Math.min(owed, Math.max(0, need - received));
  const promised = sum(live.filter((p) => p.kind === "advance" && p.confirmed_at == null));
  const canBack = Math.max(0, lent - missing);
  const back = lent > 0 && canBack > 0 ? roundAll(new Map([...out].map(([id, x]) => [id, (canBack * x) / lent])), canBack) : new Map<number, number>();
  return { rent: need, received, missing, lent, gap: Math.max(0, missing - lent), room: Math.max(0, missing - lent - promised), out, back };
}

const collectorOf = async (db: Db, h: HouseRow) => (await db.first<{ c: number }>(`SELECT collector_id AS c FROM house WHERE house_id = ?`, h.house_id))!.c;
const methodOf = (m: unknown) => { if (!METHODS.includes(String(m))) fail(50604, "付款方式要是轉帳、現金或請客"); return String(m); };

/** 收到的加起來剛好 = 帳單：這張完成；改回來以後不夠了：變回沒繳 */
const syncBill = (db: Db, h: HouseRow, member: number, me: number, now: number) => {
  const got = `(SELECT COALESCE(SUM(y.amount), 0) FROM payment y WHERE y.period_id = bill_line.period_id AND y.member_id = bill_line.member_id
    AND y.kind = 'bill' AND y.confirmed_at IS NOT NULL AND y.voided_at IS NULL)`;
  const mine = `member_id = ? AND period_id IN (SELECT period_id FROM period WHERE house_id = ?)`;
  return [
    db.prep(`UPDATE bill_line SET paid_at = ?, marked_by = ?, paid_method = (SELECT y.method FROM payment y WHERE y.period_id = bill_line.period_id AND y.member_id = bill_line.member_id
        AND y.voided_at IS NULL ORDER BY y.payment_id DESC LIMIT 1) WHERE ${mine} AND paid_at IS NULL AND total <> 0 AND total = ${got}`, now, me, member, h.house_id),
    db.prep(`UPDATE bill_line SET paid_at = NULL, marked_by = NULL, paid_method = NULL WHERE ${mine} AND paid_at IS NOT NULL AND total <> 0 AND total <> ${got}`, member, h.house_id),
  ];
};
/**
 * 付款紀錄的「版本」：多一筆、確認一筆、改回一筆都會變大。member = null 看整期的。
 * 金額是先讀再算的，寫入時版本要跟讀的時候一樣才寫：連按、代收人和室友同時按，都只會記一次
 */
const VERSION = `COUNT(*) + COUNT(confirmed_at) + COUNT(voided_at)`;
const versionOf = async (db: Db, period: number) => (await db.first<{ v: number }>(`SELECT ${VERSION} AS v FROM payment WHERE period_id = ?`, period))!.v;
type NewPay = { period: number; member: number; kind: Pay["kind"]; amount: number; method: string; me: number; done: boolean; seen: number; own: boolean };
const insert = (db: Db, h: HouseRow, x: NewPay, now: number) =>
  db.prep(`INSERT INTO payment (house_id, period_id, member_id, kind, amount, method, claimed_at, claimed_by, confirmed_at, confirmed_by, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    WHERE (SELECT ${VERSION} FROM payment WHERE period_id = ?${x.own ? ` AND member_id = ? AND kind = 'bill'` : ""}) = ?`,
    h.house_id, x.period, x.member, x.kind, x.amount, x.method, now, x.me, x.done ? now : null, x.done ? x.me : null, now, x.period, ...(x.own ? [x.member] : []), x.seen);
/** 連按「先繳 100」：一筆接一筆送來，每一筆都算得過去。10 秒內同一個人記一樣的金額，當成按了兩下 */
async function notTwice(db: Db, period: number, member: number, kind: Pay["kind"], amount: number, me: number, now: number) {
  if (await db.first(`SELECT 1 AS x FROM payment WHERE period_id = ? AND member_id = ? AND kind = ? AND amount = ? AND claimed_by = ? AND created_at > ? AND voided_at IS NULL`,
    period, member, kind, amount, me, now - 10)) fail(50617, "你剛剛已經記過一樣的金額了；真的有兩筆的話，等幾秒再記一次");
}
const stale = () => fail(50606, "金額剛剛變了，請重新看一次再標記");

/**
 * 一張帳單，或搬走的人的整張結算單（period = null，他所有還沒完成的帳單一起）。
 * 付的人按：記「我付了」；收的人按：對方說付了的確認收到，對方沒說的直接記收到。
 */
export async function pay(db: Db, h: HouseRow, me: Me, period: number | null, member: number, body: any, now: number) {
  const method = methodOf(body?.method ?? "transfer"), c = await collectorOf(db, h);
  if (me.member_id !== member && me.member_id !== c) fail(50603, "只有本人或代收人可以標記");
  const rows = await db.all<{ period_id: number; total: number; got: number; claimed: number; seen: number }>(
    `SELECT b.period_id, b.total, (SELECT ${VERSION} FROM payment v WHERE v.period_id = b.period_id AND v.member_id = b.member_id AND v.kind = 'bill') AS seen, COALESCE(SUM(CASE WHEN y.confirmed_at IS NOT NULL THEN y.amount END), 0) AS got,
       COALESCE(SUM(CASE WHEN y.confirmed_at IS NULL THEN y.amount END), 0) AS claimed
     FROM bill_line b JOIN period p ON p.period_id = b.period_id
     LEFT JOIN payment y ON y.period_id = b.period_id AND y.member_id = b.member_id AND y.kind = 'bill' AND y.voided_at IS NULL
     WHERE p.house_id = ? AND b.member_id = ? AND ${period == null ? "b.paid_at IS NULL AND b.total <> 0" : "b.period_id = ?"} GROUP BY b.period_id`,
    ...[h.house_id, member, ...(period == null ? [] : [period])]);
  if (!rows.length) fail(period == null ? 50605 : 50601, period == null ? "沒有還沒結清的帳單" : "找不到這張帳單");
  const rest = rows.reduce((a, r) => a + r.total - r.got, 0), claimed = rows.reduce((a, r) => a + r.claimed, 0);
  if (!rows.some((r) => r.total !== r.got)) fail(50602, "這張已經標記過了");
  // 按下去的那一刻，金額要跟他看到的一樣（中間又結算了一期就重新看）
  if (period == null && Number(body?.total) !== rest) stale();
  const receiver = rest > 0 ? c : member;
  const got = !rest || me.member_id === receiver;   // 正負剛好抵掉：沒有誰付給誰，誰按都算結清
  const stmts: D1PreparedStatement[] = [];
  if (got && claimed) {   // 對方說付了 → 收到了
    stmts.push(db.prep(`UPDATE payment SET confirmed_at = ?, confirmed_by = ? WHERE member_id = ? AND kind = 'bill' AND voided_at IS NULL AND confirmed_at IS NULL
      AND period_id IN (SELECT value FROM json_each(?))`, now, me.member_id, member, JSON.stringify(rows.map((r) => r.period_id))));
  } else {
    let amount = rest - claimed;
    if (!amount && !rows.some((r) => r.total - r.got - r.claimed)) fail(50607, "已經按過「我付了」，等對方確認收到");
    if (period != null && body?.amount != null) {   // 先繳一部分
      const x = Number(body.amount) * Math.sign(rest);
      if (!Number.isInteger(x) || x * rest <= 0 || Math.abs(x) > Math.abs(amount)) fail(50608, "金額要是整數，而且不能超過還沒繳的");
      amount = x;
      await notTwice(db, period, member, "bill", amount, me.member_id, now);
      stmts.push(insert(db, h, { period, member, kind: "bill", amount, method, me: me.member_id, done: got, seen: rows[0].seen, own: true }, now));
    } else for (const r of rows) if (r.total - r.got - r.claimed)
      stmts.push(insert(db, h, { period: r.period_id, member, kind: "bill", amount: r.total - r.got - r.claimed, method, me: me.member_id, done: got, seen: r.seen, own: true }, now));
  }
  const n = stmts.length;
  if (got) stmts.push(...syncBill(db, h, member, me.member_id, now));
  const done = await db.batch(stmts);
  if (!done.slice(0, n).some((r) => r.meta.changes)) stale();   // 別人（或上一下）剛剛已經記了
  if (!got) await db.batch([note(db, h.house_id, "paid", now, { to: receiver, by: me.member_id })]);
  return { ok: true, state: got ? "confirmed" : "claimed" };
}

const load = (db: Db, h: HouseRow, id: number) => db.first<Pay & { created_at: number; claimed_by: number }>(`SELECT * FROM payment WHERE payment_id = ? AND house_id = ?`, id, h.house_id);
/**
 * 結算單一次付好幾張帳單（有正有負）：每張各記一筆，但錢只轉一次、只看淨額，所以確認和改回來都整組一起。
 * 同一個人、同一秒、同一次按下去的就是同一組。
 */
const GROUP = `house_id = ? AND member_id = ? AND kind = 'bill' AND created_at = ? AND claimed_by = ?`;
const groupOf = async (db: Db, h: HouseRow, p: { payment_id: number; member_id: number; kind: string; amount: number; created_at: number; claimed_by: number }) => {
  const rows = p.kind !== "bill" ? [p] : await db.all<{ payment_id: number; amount: number }>(`SELECT payment_id, amount FROM payment WHERE ${GROUP} AND voided_at IS NULL`, h.house_id, p.member_id, p.created_at, p.claimed_by);
  return { ids: JSON.stringify(rows.map((x) => x.payment_id)), amount: rows.reduce((a, x) => a + x.amount, 0) };
};

/** 收的人確認這一筆 */
export async function confirm(db: Db, h: HouseRow, me: Me, id: number, now: number) {
  const p = await load(db, h, id);
  if (!p || p.voided_at != null) fail(50609, "找不到這筆付款");
  if (p!.confirmed_at != null) fail(50602, "這張已經標記過了");
  const g = await groupOf(db, h, p!);
  if (me.member_id !== (g.amount > 0 ? await collectorOf(db, h) : p!.member_id)) fail(50610, "要收錢的人按「收到了」才算");
  await db.batch([db.prep(`UPDATE payment SET confirmed_at = ?, confirmed_by = ? WHERE payment_id IN (SELECT value FROM json_each(?)) AND confirmed_at IS NULL`, now, me.member_id, g.ids), ...syncBill(db, h, p!.member_id, me.member_id, now)]);
  return { ok: true };
}

/** 按錯了改回來：兩邊都可以，紀錄留著 */
export async function undo(db: Db, h: HouseRow, me: Me, id: number, now: number) {
  const p = await load(db, h, id);
  if (!p || p.voided_at != null) fail(50609, "找不到這筆付款");
  if (me.member_id !== p!.member_id && me.member_id !== await collectorOf(db, h)) fail(50603, "只有本人或代收人可以標記");
  // 已經還他的墊款：先把「還了」改回來，不然他會變成倒欠
  if (p!.kind === "advance" && p!.confirmed_at != null && ((await periodMoney(db, h, p!.period_id)).out.get(p!.member_id) ?? 0) < p!.amount)
    fail(50615, "這筆墊款已經還過了，要先把「還了」那筆改回來");
  const g = await groupOf(db, h, p!);
  await db.batch([db.prep(`UPDATE payment SET voided_at = ?, voided_by = ? WHERE payment_id IN (SELECT value FROM json_each(?))`, now, me.member_id, g.ids), ...syncBill(db, h, p!.member_id, me.member_id, now),
    note(db, h.house_id, "voided", now, { by: me.member_id, data: { member_id: p!.member_id } })]);
  return { ok: true };
}

export async function periodMoney(db: Db, h: HouseRow, period: number) {
  const bills = await db.all<{ member_id: number; base: number; total: number }>(`SELECT b.member_id, b.base, b.total FROM bill_line b JOIN period p ON p.period_id = b.period_id WHERE b.period_id = ? AND p.house_id = ?`, period, h.house_id);
  if (!bills.length) fail(50601, "找不到這張帳單");
  return shortfall(bills, await db.all<Pay>(`SELECT * FROM payment WHERE period_id = ?`, period));
}

/** 先墊：最多墊到缺口 */
export async function advance(db: Db, h: HouseRow, me: Me, period: number, body: any, now: number) {
  const method = methodOf(body?.method ?? "transfer"), amount = Number(body?.amount), seen = await versionOf(db, period), s = await periodMoney(db, h, period);
  if (method === "treat") fail(50616, "墊款要用轉帳或現金：是拿來付房東的");
  if (!Number.isInteger(amount) || amount <= 0) fail(50611, "要墊的金額要是 1 以上的整數");
  await notTwice(db, period, me.member_id, "advance", amount, me.member_id, now);
  if (amount > s.room) fail(50612, `最多還能墊 ${s.room} 元（只補付房東的缺口）`);
  const done = me.member_id === await collectorOf(db, h);   // 代收人自己墊：錢本來就在他那
  const r = await db.batch([insert(db, h, { period, member: me.member_id, kind: "advance", amount, method, me: me.member_id, done, seen, own: false }, now)]);
  if (!r[0].meta.changes) stale();
  await db.batch([note(db, h.house_id, "advance", now, { by: me.member_id }), ...(done ? [] : [note(db, h.house_id, "paid", now, { to: await collectorOf(db, h), by: me.member_id })])]);
  return { ok: true };
}

/** 代收人還墊的人：沒繳的人繳了多少，就照各自墊的比例還 */
export async function payBack(db: Db, h: HouseRow, me: Me, period: number, member: number, body: any, now: number) {
  const c = await collectorOf(db, h);
  if (me.member_id !== c) fail(50613, "還墊的錢由代收人付");
  const seen = await versionOf(db, period), x = (await periodMoney(db, h, period)).back.get(member) ?? 0;
  if (!x) fail(50614, "現在沒有要還給他的錢");
  const r = await db.batch([insert(db, h, { period, member, kind: "back", amount: -x, method: methodOf(body?.method ?? "transfer"), me: me.member_id, done: member === c, seen, own: false }, now)]);
  if (!r[0].meta.changes) stale();
  if (member !== c) await db.batch([note(db, h.house_id, "paid", now, { to: member, by: me.member_id })]);
  return { ok: true, amount: x };
}

/** 給畫面：這期和還沒結清的期，每一筆付款、缺口、該還誰多少 */
export async function overview(db: Db, h: HouseRow, periods: number[]) {
  const ids = JSON.stringify(periods);
  const bills = await db.all<{ period_id: number; member_id: number; base: number; total: number }>(`SELECT period_id, member_id, base, total FROM bill_line WHERE period_id IN (SELECT value FROM json_each(?))`, ids);
  const pays = await db.all<Pay>(`SELECT * FROM payment WHERE period_id IN (SELECT value FROM json_each(?)) ORDER BY payment_id`, ids);
  return {
    list: pays,
    money: periods.map((id) => {
      const s = shortfall(bills.filter((b) => b.period_id === id), pays.filter((p) => p.period_id === id));
      return { period_id: id, rent: s.rent, received: s.received, missing: s.missing, lent: s.lent, gap: s.gap, room: s.room,
        out: [...s.out].filter((x) => x[1]).map(([member_id, amount]) => ({ member_id, amount })), back: [...s.back].filter((x) => x[1]).map(([member_id, amount]) => ({ member_id, amount })) };
    }),
  };
}

/** 解散後可以刪了嗎：每一張帳單、每一筆墊款都兩清 */
export async function allSettled(db: Db, h: HouseRow) {
  const n = await db.first<{ n: number }>(`SELECT (SELECT COUNT(*) FROM bill_line b JOIN period p ON p.period_id = b.period_id WHERE p.house_id = ? AND b.paid_at IS NULL AND b.total <> 0)
    + (SELECT COUNT(*) FROM (SELECT SUM(amount) AS s FROM payment WHERE house_id = ? AND kind IN ('advance', 'back') AND voided_at IS NULL GROUP BY period_id, member_id) WHERE s <> 0)
    + (SELECT COUNT(*) FROM payment WHERE house_id = ? AND voided_at IS NULL AND confirmed_at IS NULL) AS n`, h.house_id, h.house_id, h.house_id);
  return n!.n === 0;
}
