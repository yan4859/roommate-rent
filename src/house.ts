// 家的建立、總覽、設定類的增修、匯出匯入、刪除、排程整理、用量。

import { Db, fail } from "./db.ts";
import { type House, settingOn, startTs, commonSeconds, presenceWanted, finalizeDue, suggestPoints, RATE_WINDOW } from "./rules.ts";
import { hashCode, isCode, newHouseCode, newMemberCode, normalizeCode } from "./auth.ts";
import { listProposals } from "./govern.ts";
import * as P from "./photos.ts";
import * as B from "./books.ts";
import * as L from "./ledger.ts";
import * as M from "./mess.ts";
import * as J from "./jobs.ts";
import * as T from "./trade.ts";
import * as Y from "./pay.ts";
import * as N from "./notice.ts";
import * as W from "./push.ts";
import { finalSheets } from "./final.ts";
import { addDays, addMonths, dayOf, isDay, isMonth, monthOf, monthStart, stamp, validTz } from "./time.ts";

// 預設家事：名稱, 種類, 幾天一次（按次型不用）, 拉桿：時間（分鐘）、難度、不想做 → 分數 = suggestPoints（兩層同一把尺）
// 第一層（週期型）：倒垃圾每 2 天 0.5、拖地 2.5、刷浴室 6、清冰箱 4；第二層（按次型）：洗碗 1、煮飯 3
type DefaultChore = [string, "periodic" | "per_use", number, number, number, number];
export const DEFAULT_CHORES: DefaultChore[] = [
  ["倒垃圾", "periodic", 2, 5, 1, 1], ["拖地", "periodic", 4, 20, 1, 1.3],
  ["刷浴室", "periodic", 7, 30, 1.6, 1.3], ["清冰箱", "periodic", 30, 30, 1.3, 1],
  ["洗碗", "per_use", 1, 10, 1, 1], ["煮飯", "per_use", 1, 30, 1, 1],
];
export const DEFAULT_TREATS: [string, string, number][] = [["手搖飲", "杯", 60], ["便當", "個", 100], ["火鍋", "頓", 400]];
// 英文介面建立的家用英文的預設值（請客價格用美元的量級，幣別不同時到設定改）
export const DEFAULT_CHORES_EN: DefaultChore[] = [
  ["Trash", "periodic", 2, 5, 1, 1], ["Mop the floor", "periodic", 4, 20, 1, 1.3],
  ["Clean the bathroom", "periodic", 7, 30, 1.6, 1.3], ["Clean the fridge", "periodic", 30, 30, 1.3, 1],
  ["Dishes", "per_use", 1, 10, 1, 1], ["Cooking", "per_use", 1, 30, 1, 1],
];
export const DEFAULT_TREATS_EN: [string, string, number][] = [["Coffee", "cup", 5], ["Takeout", "meal", 15], ["Pizza", "night", 40]];

export const DEMO_DAYS = 7;   // 試玩的家留幾天

export const LIMITS = { members: 12, commons: 10, chores: 40, treats: 20 };

export const str = (v: unknown, max: number, what: string): string => {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s) fail(50020, `${what}不能空白`);
  if (s.length > max) fail(50021, `${what}最多 ${max} 個字`);
  return s;
};
export const num = (v: unknown, lo: number, hi: number, what: string, int = false): number => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < lo || n > hi || (int && !Number.isInteger(n))) fail(50022, `${what}要是 ${lo} 到 ${hi} 之間的${int ? "整數" : "數字"}`);
  return n;
};

export async function houseByToken(db: Db, token: string): Promise<House> {
  if (!/^[A-Za-z0-9_-]{16,40}$/.test(token)) fail(40400, "找不到這個家（連結可能打錯了）", 404);
  let h = await db.first<House>(`SELECT * FROM house WHERE token = ? AND deleting = 0`, token);
  // 手打的家的代碼：不分大小寫、容易看錯的字自動換（舊的家用的是 22 字、分大小寫的連結，只認原字串）
  const n = normalizeCode(token);
  if (!h && n !== token && isCode(n, 16)) h = await db.first<House>(`SELECT * FROM house WHERE token = ? AND deleting = 0`, n);
  if (!h) {   // 換過的舊連結：登入過的手機照常用
    h = await db.first<House>(`SELECT h.*, l.token AS via FROM house_link l JOIN house h ON h.house_id = l.house_id WHERE l.token IN (?, ?) AND h.deleting = 0`, token, n);
    if (!h) fail(40400, "找不到這個家（連結可能打錯了，或試用站已經刪掉太久沒人用的家）", 404);
  }
  return h!;
}

export async function touch(db: Db, h: House, now: number) {
  if (h.last_active_at < now - 3600) await db.run(`UPDATE house SET last_active_at = ? WHERE house_id = ?`, now, h.house_id);
}

// ---------------------------------------------------------------- 建立

/**
 * 建立一個家：建的人就是主人，先把所有房間和租金設好，自己住其中一間。
 * 其他室友用家的代碼進來、看過設定、選一間空房申請加入，大家同意後住進來。
 */
export async function createHouse(db: Db, body: any, now: number) {
  const name = str(body?.name, 50, "家的名字");
  const total = num(body?.total_rent, 1, 10_000_000, "總租金", true);
  const tz = typeof body?.tz === "string" && body.tz ? body.tz : "Asia/Taipei";
  if (!validTz(tz)) fail(50023, "時區不對");
  const thisMonth = monthOf(tz, now);
  const start = thisMonth;
  const today = dayOf(tz, now);
  // 每月幾號開始一期：預設建家那天（29～31 號建的家預設 1 號）
  const pd = body?.period_day == null || body.period_day === "" ? (Number(today.slice(8)) <= 28 ? Number(today.slice(8)) : 1)
    : num(body.period_day, 1, 28, "每期起始日", true);
  const me = str(body?.me, 30, "你的名字");
  const rooms = Array.isArray(body?.rooms) ? body.rooms : [];
  if (rooms.length < 1 || rooms.length > LIMITS.members) fail(50025, `房間要 1 到 ${LIMITS.members} 間`);
  const rs = rooms.map((r: any, i: number) => ({
    name: str(r?.name, 30, `第 ${i + 1} 間房的名稱`),
    ping: r?.ping == null || r.ping === "" ? 4 : num(r.ping, 0.1, 1000, "房間坪數"),
    rent: num(r?.rent, 0, 10_000_000, `第 ${i + 1} 間房的租金`, true),
    mine: r?.mine === true,
    outside: r?.outside == null || r.outside === "" ? null : num(r.outside, 0, 10_000_000, "他每月付的錢", true),   // 住的人不加入，每月自己付多少
  }));
  if (rs.some((r: any) => r.mine && r.outside != null)) fail(50842, "這間住著已經加入的室友，不能標成不加入");
  if (rs.filter((r: any) => r.mine).length !== 1) fail(50045, "要選一間你自己住的房間");
  if (new Set(rs.map((r: any) => r.name)).size !== rs.length) fail(50027, "房間名稱不能重複");
  // 房間全部住滿時的租金加起來也不能超過總租金（不然之後有人住進空房就會超過）
  const priv = rs.reduce((a: number, r: any) => a + (r.outside ?? r.rent), 0);
  if (priv > total) fail(50008, "房間租金加起來超過總租金");
  const commons = (Array.isArray(body?.commons) ? body.commons : []).map((c: any) => ({
    name: str(c?.name, 30, "公共空間名稱"), ping: c?.ping == null || c.ping === "" ? 1 : num(c.ping, 0.1, 1000, "公共空間坪數"),
  }));
  if (commons.length > LIMITS.commons) fail(50028, `公共空間最多 ${LIMITS.commons} 個`);
  if (new Set([...rs.map((r: any) => r.name), ...commons.map((c: any) => c.name)]).size !== rs.length + commons.length)
    fail(50027, "空間名稱不能重複");

  const token = newHouseCode();
  const code = newMemberCode();
  // 家事從「開始月份」和「建立這個家」兩者較晚的那個時間開始累積：
  // 月中才建立的家，月初到建立那天沒有人在記，不能讓第一個登記的人一次拿走那段的分數
  const hid = `(SELECT house_id FROM house WHERE token = '${token}')`;
  const mid = `(SELECT member_id FROM member WHERE house_id = ${hid} AND name = ?)`;
  const v = (k: string) => `json_extract(value, '$.${k}')`;
  const en = body?.lang === "en";
  const chores = body?.default_chores === false ? [] : (en ? DEFAULT_CHORES_EN : DEFAULT_CHORES).map(([n, k, d, mi, di, ef]) => ({ n, k, d, mi, di, ef, p: suggestPoints(mi, di, ef) }));
  const treats = body?.default_treats === false ? [] : (en ? DEFAULT_TREATS_EN : DEFAULT_TREATS).map(([n, u, p]) => ({ n, u, p }));
  const mine = rs.find((r: any) => r.mine);
  await db.batch([
    db.prep(`INSERT INTO house (token, name, total_rent, start_month, tz, created_at, last_active_at, ledger_from) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      token, name, total, start, tz, now, now, today),
    db.prep(`INSERT INTO house_rev (house_id, from_day, total_rent, period_day, notice_days, usage_enabled, floor_ratio, changed_at)
             VALUES (${hid}, ?, ?, ?, 30, 0, 0.1, ?)`, today, total, pd, now),
    db.prep(`INSERT INTO member (house_id, name, move_in, code_hash) VALUES (${hid}, ?, ?, ?)`, me, today, await hashCode(code)),
    db.prep(`UPDATE house SET owner_id = ${mid}, collector_id = ${mid} WHERE token = ?`, me, me, token),
    db.prep(`INSERT INTO space (house_id, name, kind, ping, owner_id, private_rent, outside)
             SELECT ${hid}, ${v("name")}, 'private', ${v("ping")}, CASE WHEN ${v("name")} = ? THEN ${mid} END, ${v("rent")}, ${v("outside")}
             FROM json_each(?)`, mine.name, me, JSON.stringify(rs)),
    db.prep(`INSERT INTO space_rev (space_id, from_day, private_rent, outside) SELECT space_id, ?, private_rent, outside FROM space WHERE house_id = ${hid} AND kind = 'private'`, today),
    db.prep(`INSERT INTO tenancy (member_id, space_id, from_day) SELECT owner_id, space_id, ? FROM space WHERE house_id = ${hid} AND owner_id IS NOT NULL`, today),
    db.prep(`INSERT INTO space (house_id, name, kind, ping) SELECT ${hid}, ${v("name")}, 'common', ${v("ping")} FROM json_each(?)`,
      JSON.stringify(commons)),
    db.prep(`INSERT INTO chore_type (house_id, name, interval_days, full_points, active_from, kind, minutes, dirty, effort, reluctance)
             SELECT ${hid}, ${v("n")}, ${v("d")}, ${v("p")}, ?, ${v("k")}, ${v("mi")}, ${v("di")}, CASE WHEN ${v("ef")} <= 1.3 THEN ${v("ef")} END, ${v("ef")} FROM json_each(?)`,
      now, JSON.stringify(chores)),
    db.prep(`INSERT INTO chore_rev (chore_type_id, from_day, full_points, interval_days) SELECT chore_type_id, ?, full_points, interval_days
             FROM chore_type WHERE house_id = ${hid}`, today),
    db.prep(`INSERT INTO treat_item (house_id, name, unit, price) SELECT ${hid}, ${v("n")}, ${v("u")}, ${v("p")} FROM json_each(?)`,
      JSON.stringify(treats)),
  ]);
  const m = await db.first<{ member_id: number }>(`SELECT member_id FROM member WHERE code_hash = ?`, await hashCode(code));
  return { token, code, member_id: m!.member_id };
}

// ---------------------------------------------------------------- 還沒住進來的人、搬走的人看到的

/** 只有連結：家的名字、有幾個人。剛匯入、還沒有人領過代碼的家，要讓人選自己是誰 */
export async function door(db: Db, h: House, now: number) {
  const m = await db.all<{ member_id: number; name: string; c: number }>(`SELECT member_id, name, code_hash IS NOT NULL AS c FROM member
    WHERE house_id = ? AND (move_out IS NULL OR move_out > ?) ORDER BY member_id`, h.house_id, dayOf(h.tz, now));
  return { view: "none", house: { name: h.name, token: h.token, people: m.length }, unclaimed: m.some((x) => x.c) ? [] : m.map(({ member_id, name }) => ({ member_id, name })) };
}

/** 受邀的人：租金、房間、家事、設定。沒有帳單、照片、誰哪天不在家，也沒有誰住哪間 */
export async function rules(db: Db, h: House, now: number, rows: B.PeriodRow[]) {
  const today = dayOf(h.tz, now), snap = await B.snapshot(db, h as B.HouseRow, now, rows), rev = B.revAt(snap.ld.revs, today);
  const rooms = await db.all<Record<string, any>>(`SELECT s.space_id, s.name, s.private_rent, s.owner_id IS NOT NULL AS taken, s.outside,
      (SELECT MAX(COALESCE(t.to_day, m.move_out)) FROM tenancy t JOIN member m ON m.member_id = t.member_id WHERE t.space_id = s.space_id) AS free_from
    FROM space s WHERE s.house_id = ? AND s.kind = 'private' ORDER BY s.space_id`, h.house_id);
  const chores = await db.all(`SELECT name, kind, interval_days, full_points FROM chore_type WHERE house_id = ? AND (active_to IS NULL OR active_to > ?) ORDER BY kind, chore_type_id`, h.house_id, now);
  const people = await db.all<{ member_id: number; name: string; c: number }>(`SELECT member_id, name, code_hash IS NOT NULL AS c FROM member WHERE house_id = ? AND (move_out IS NULL OR move_out > ?)`, h.house_id, today);
  return {
    view: "guest", now: stamp(h.tz, now), today, rooms, chores, unclaimed: people.filter((x) => !x.c).map(({ member_id, name }) => ({ member_id, name })),
    house: { name: h.name, token: h.token, people: people.length, total_rent: rev.total_rent, tz: h.tz, period_day: rev.period_day, notice_days: rev.notice_days, floor_ratio: rev.floor_ratio,
      usage_enabled: rev.usage_enabled, settings_rev: (h as any).settings_rev, ledger_from: (h as any).ledger_from,
      join_from: rows.filter((r) => r.settled_at != null).at(-1)?.end_day ?? (h as any).ledger_from, price: snap.today.price, private_price: J.priceOn(h as B.HouseRow, rev.private_price, now) },
  };
}

/** 搬走的人：從總覽裡只留他自己的結算單、帳單和付款 */
export function leaver(o: Awaited<ReturnType<typeof overview>>, id: number) {
  const B = o.books, mine = <T extends { member_id: number }>(xs: T[]) => xs.filter((x) => x.member_id === id), c = o.members.find((m) => m.member_id === B.collector_id);
  return { view: "former", now: o.now, today: o.today, house: { name: o.house.name, token: o.house.token, tz: o.house.tz }, collector: c ? { member_id: c.member_id, name: c.name } : null,
    me: mine(o.members as any).map((m: any) => ({ member_id: m.member_id, name: m.name, move_out: m.move_out }))[0],
    finals: mine(B.finals), bills: mine(B.bills as any), unpaid_bills: mine(B.unpaid_bills as any), payments: mine(B.payments.list) };
}

/** 解散後還有沒有沒結清的 */
export async function stillOpen(db: Db, h: House, now: number) {
  const rows = await B.periodRows(db, h as B.HouseRow), last = rows.at(-1);
  if (last && (last.start_day < (h as any).dissolve_on || await B.loose(db, h as B.HouseRow))) return true;
  void now;
  return !await Y.allSettled(db, h as B.HouseRow);
}

// ---------------------------------------------------------------- 總覽

export async function overview(db: Db, h: House, now: number, env: { TRIAL_DAYS?: string } & P.PhotoEnv, known?: B.PeriodRow[], meId = 0) {
  const tz = h.tz;
  await finalizeDue(db, h, now);   // 評分期過了的先定分、公布
  const periods = await B.ensure(db, h as B.HouseRow, now, 3, known);   // 一期結束了就結算、開下一期的帳單
  const month = monthOf(tz, now);
  const today = dayOf(tz, now);
  const ts = (t: number | null) => stamp(tz, t);

  const members = await db.all<Record<string, any>>(
    `SELECT m.member_id, m.name, m.move_in, m.move_out, m.notice_day, m.notice_end, m.hold_room, m.lost, s.space_id AS room_id, s.name AS room, s.ping AS room_ping, s.private_rent,
            m.code_hash IS NOT NULL AS claimed,
            (SELECT json_group_array(json_object('note_id', n.note_id, 'by_id', n.by_id, 'body', n.body, 'at', n.at))
               FROM leave_note n WHERE n.member_id = m.member_id) AS notes
     FROM member m LEFT JOIN space s ON s.owner_id = m.member_id WHERE m.house_id = ? ORDER BY m.member_id`, h.house_id);
  // 每人現在在不在家、在不在房間（看最後一筆進出紀錄）
  const last = await db.all<{ member_id: number; place: string; direction: string; at: number }>(
    `SELECT member_id, place, direction, at FROM (
       SELECT e.member_id, e.place, e.direction, e.at,
              ROW_NUMBER() OVER (PARTITION BY e.member_id, e.place ORDER BY e.at DESC, e.event_id DESC) AS rn
       FROM presence_event e JOIN member m ON m.member_id = e.member_id WHERE m.house_id = ?) WHERE rn = 1`, h.house_id);
  for (const m of members) {
    const home = last.find((x) => x.member_id === m.member_id && x.place === "home");
    const room = last.find((x) => x.member_id === m.member_id && x.place === "room");
    m.at_home = home?.direction === "in" ? 1 : 0;
    m.in_room = room?.direction === "in" ? 1 : 0;
    m.home_changed_at = ts(home?.at ?? null);
    m.room_changed_at = ts(room?.at ?? null);
    m.active = !m.move_out || m.move_out > today ? 1 : 0;
  }
  const spaces = await db.all<Record<string, any>>(
    `SELECT s.*, m.name AS owner_name FROM space s LEFT JOIN member m ON m.member_id = s.owner_id
     WHERE s.house_id = ? ORDER BY s.kind DESC, s.space_id`, h.house_id);
  // 公共租金 = 總租金 − 現在住著的人的房間租金（空房的租金併進公共）
  const privateSum = spaces.filter((s) => s.kind === "private" && s.owner_id &&
    members.find((m) => m.member_id === s.owner_id && !m.move_out)).reduce((a, s) => a + s.private_rent, 0) + spaces.reduce((a, s) => a + (s.outside ?? 0), 0);

  // 每件家事現在累積了多少分（從上次完成、家事啟用、入住月份三者最晚的那個開始算）
  const chores = await db.all<Record<string, any>>(
    `SELECT c.chore_type_id, c.name, c.interval_days, c.full_points, c.active_from, c.kind, c.minutes, c.dirty, COALESCE(c.reluctance, c.effort) AS effort, c.photo_rule,
            (SELECT group_concat(x.member_id) FROM chore_sharer x WHERE x.chore_type_id = c.chore_type_id) AS sharer_list,
            (SELECT d.done_at FROM chore_done d WHERE d.chore_type_id = c.chore_type_id AND d.status <> 'rejected'
               ORDER BY d.done_at DESC, d.done_id DESC LIMIT 1) AS last_done_at,
            (SELECT d.member_id FROM chore_done d WHERE d.chore_type_id = c.chore_type_id AND d.status <> 'rejected'
               ORDER BY d.done_at DESC, d.done_id DESC LIMIT 1) AS last_done_by
     FROM chore_type c WHERE c.house_id = ? AND (c.active_to IS NULL OR c.active_to > ?)`, h.house_id, now);
  const st = startTs(h);
  const snap = await B.snapshot(db, h as B.HouseRow, now, periods);
  await J.due(db, h as B.HouseRow, now);   // 到期的交易先成立
  // 髒亂（投票時間到了的順便出結果）：這期到目前為止的試算（回報那天的每分價），還沒人收的錢在基金裡
  const messRows = await M.list(db, h as B.HouseRow, now);
  const messLive = M.live(messRows, tz, snap.priceFor);
  const hist = await J.history(db, h as B.HouseRow);
  for (const c of chores) {
    c.sharers = c.sharer_list ? String(c.sharer_list).split(",").map(Number) : [];
    delete c.sharer_list;
    c.suggested = c.minutes != null ? suggestPoints(c.minutes, c.dirty, c.effort) : null;
    if (c.kind === "per_use") {   // 按次型：做一次拿固定分，不累積
      c.points_per_day = null;
      c.accrued_points = c.full_points;
      c.accrue_from = null;
      // 拉桿預設值：以前沒人還價的紀錄的中間值；沒有就用家事設定的
      const base = { minutes: c.minutes ?? T.MINUTES.reduce((a, b) => (Math.abs(b - c.full_points * 10) < Math.abs(a - c.full_points * 10) ? b : a)),
        difficulty: c.dirty ?? 1, reluctance: c.effort ?? 1 };
      c.defaults = T.defaults(hist.filter((x) => x.chore_type_id === c.chore_type_id), base);
    } else {
      const base = Math.max(c.active_from, st, c.last_done_at ?? 0);
      c.points_per_day = c.full_points / c.interval_days;
      c.accrued_money = Math.round(snap.accrued.get(c.chore_type_id)?.money ?? 0);   // 現在做大約拿多少錢
      if (snap.own.has(c.chore_type_id)) c.own = snap.own.get(c.chore_type_id);   // 被扣過分的人再做一次，沒人評只拿得到這些
      c.accrued_points = snap.accrued.get(c.chore_type_id)?.pts ?? 0;   // 照天算、扣掉已經被拿走的（打折留下的也算在內）
      c.accrue_from = ts(base);
    }
    c.last_done_by_name = members.find((m) => m.member_id === c.last_done_by)?.name ?? null;
    c.last_done_at = ts(c.last_done_at);
    delete c.active_from;
  }
  // 拖越久的週期型排前面；按次型（隨時可做）排在「到期」和「還沒到期」之間
  const urgency = (c: any) => (c.kind === "per_use" ? 0.999 : c.accrued_points / c.full_points);
  chores.sort((a, b) => urgency(b) - urgency(a));

  // 評分是匿名的：評分期中什麼都不給（連有幾個人評過都不給，免得從時間猜出是誰）；
  // 公布後只給中位數、評分人數和留言，不給誰評了幾分
  const done = await db.all<Record<string, any>>(
    `SELECT d.done_id, d.chore_type_id, c.name AS chore, c.kind, d.member_id, m.name AS member, d.done_at, d.recorded_at, d.points,
            COALESCE(d.raw_points, d.points) AS raw_points, d.qty, d.factor,
            d.is_outsourced, d.status, d.note,
            (SELECT group_concat(f.member_id) FROM chore_done_for f WHERE f.done_id = d.done_id) AS for_list,
            (SELECT group_concat(p.photo_id) FROM chore_photo p WHERE p.done_id = d.done_id) AS photo_list,
            (SELECT json_group_array(json_object('id', w.member_id, 'state', w.state)) FROM chore_done_with w WHERE w.done_id = d.done_id) AS withs,
            d.settled_in IS NOT NULL AS settled,
            d.undone_at IS NOT NULL AS undone,
            CASE WHEN d.status = 'pending' OR d.undone_at IS NOT NULL THEN NULL ELSE (SELECT COUNT(*) FROM chore_rating r WHERE r.done_id = d.done_id) END AS rating_count,
            CASE WHEN d.status = 'pending' OR d.undone_at IS NOT NULL THEN NULL ELSE COALESCE(
              (SELECT json_group_array(r.comment) FROM chore_rating r WHERE r.done_id = d.done_id AND r.comment IS NOT NULL HAVING COUNT(*) > 0),
              (SELECT json_group_array(x.comment) FROM chore_confirm x WHERE x.done_id = d.done_id AND x.comment IS NOT NULL HAVING COUNT(*) > 0))
            END AS comments
     FROM chore_done d JOIN chore_type c ON c.chore_type_id = d.chore_type_id JOIN member m ON m.member_id = d.member_id
     WHERE d.done_id IN (SELECT x.done_id FROM member w JOIN chore_done x ON x.done_id IN (   -- 每個人最近 60 筆，再挑出全家最近 60 筆：不用掃過整個家的歷史
         SELECT y.done_id FROM chore_done y WHERE y.member_id = w.member_id ORDER BY y.done_at DESC, y.done_id DESC LIMIT 60)
       WHERE w.house_id = ? ORDER BY x.done_at DESC, x.done_id DESC LIMIT 60)
     ORDER BY d.done_at DESC, d.done_id DESC`, h.house_id);
  for (const d of done) {
    d.rate_until = d.status === "pending" ? ts((d.recorded_at ?? d.done_at) + RATE_WINDOW) : null;
    d.done_at = ts(d.done_at);
    d.for = d.for_list ? String(d.for_list).split(",").map(Number) : [];
    d.photos = d.photo_list ? String(d.photo_list).split(",").map(Number) : [];
    d.withs = JSON.parse(d.withs);
    d.comments = d.comments ? JSON.parse(d.comments) : [];
    // 週期型的分數以每天的帳為準；登記當下存的是舊算法（照秒算），不給畫面用，免得同一筆出現兩個數字
    if (d.kind === "periodic" && snap.recPoints.has(d.done_id)) d.points = d.raw_points = snap.recPoints.get(d.done_id);
    if (d.status === "pending" && snap.held.has(d.done_id)) d.held = snap.held.get(d.done_id);   // 他自己上次被扣的：有人評這筆才算給他
    delete d.recorded_at; delete d.for_list; delete d.photo_list;
  }

  // 設定的每一版（從哪天起）：使用量計價、保底、通知期、每期起始日、總租金
  const settings = await db.all<Record<string, any>>(
    `SELECT from_day, total_rent, period_day, notice_days, usage_enabled, floor_ratio, changed_at FROM house_rev WHERE house_id = ? ORDER BY from_day DESC`, h.house_id);
  for (const s of settings) s.changed_at = ts(s.changed_at);
  const cur = settings.find((s) => s.from_day <= today) ?? await settingOn(db, h, today);
  // 這幾樣都很小，併成一句查：打開一次網頁最多只能用 50 個查詢（D1 免費方案）
  const hr = (await db.first<{ collector_id: number | null; collector_next: number | null; fund_with: number | null; ledger_from: string | null; dissolve_on: string | null; owner_id: number | null; settings_rev: number;
    settlements: string; guest_rules: string; views: string; vapid: string | null }>(
    `SELECT collector_id, collector_next, fund_with, ledger_from, dissolve_on, owner_id, settings_rev,
       (SELECT json_group_array(json_object('settlement_id', s.settlement_id, 'period_month', s.period_month, 'settled_at', s.settled_at)) FROM (SELECT * FROM settlement WHERE house_id = h.house_id ORDER BY period_month DESC) s) AS settlements,
       (SELECT json_group_array(json_object('host_id', r.host_id, 'weekday', r.weekday, 'count', r.count)) FROM guest_rule r JOIN member m ON m.member_id = r.host_id WHERE m.house_id = h.house_id AND r.to_day IS NULL) AS guest_rules,
       (SELECT json_group_array(json_object('grant_id', v.grant_id, 'name', v.name, 'by_id', v.by_id, 'created_at', v.created_at, 'expires_at', v.expires_at))
          FROM (SELECT * FROM view_grant WHERE house_id = h.house_id AND denied_at IS NULL AND COALESCE(expires_at, created_at + 604800) > ? ORDER BY grant_id DESC) v) AS views,
       (SELECT value FROM app_secret WHERE name = 'vapid') AS vapid
     FROM house h WHERE house_id = ?`, now, h.house_id))!;
  const settlements = JSON.parse(hr.settlements) as Record<string, any>[], guestRules = JSON.parse(hr.guest_rules);
  const views = (JSON.parse(hr.views) as Record<string, any>[]).map((x) => ({ ...x, created_at: ts(x.created_at), expires_at: ts(x.expires_at) }));
  for (const s of settlements) { s.period_month += "-01"; s.settled_at = ts(s.settled_at); }
  const unpaid = await db.all<Record<string, any>>(
    `SELECT s.period_month, t.transfer_id, t.amount, t.from_member, f.name AS from_name, t.to_member, r.name AS to_name
     FROM settlement_transfer t JOIN settlement s ON s.settlement_id = t.settlement_id
     JOIN member f ON f.member_id = t.from_member JOIN member r ON r.member_id = t.to_member
     WHERE s.house_id = ? AND t.paid_at IS NULL ORDER BY s.period_month, t.transfer_id`, h.house_id);
  for (const u of unpaid) u.period_month += "-01";
  const treats = await db.all(`SELECT * FROM treat_item WHERE house_id = ? ORDER BY price`, h.house_id);
  const ms = monthStart(tz, month), me = monthStart(tz, addMonths(month, 1));
  const monthPoints = await db.all(
    `SELECT d.member_id, COUNT(*) AS chores, SUM(d.points) AS points FROM chore_done d JOIN member m ON m.member_id = d.member_id
     WHERE m.house_id = ? AND d.status <> 'rejected' AND d.done_at >= ? AND d.done_at < ? GROUP BY d.member_id`,
    h.house_id, ms, me);
  const secs = await commonSeconds(db, h, ms, Math.min(now, me));
  const trialDays = Number(env.TRIAL_DAYS || 0);
  const rev = B.revAt(snap.ld.revs, today);
  const absences = await db.all(`SELECT a.member_id, a.day, a.kind FROM absence a JOIN member m ON m.member_id = a.member_id
    WHERE m.house_id = ? AND a.day >= ? ORDER BY a.day`, h.house_id, snap.period?.start ?? today);
  const guests = await db.all(`SELECT g.guest_id, g.host_id, g.day, g.count, g.registered_by, g.denied_at IS NOT NULL AS denied
    FROM guest g JOIN member m ON m.member_id = g.host_id WHERE m.house_id = ? AND g.day >= ? ORDER BY g.day`, h.house_id, snap.period?.start ?? today);
  const r2 = (x: number) => Math.round(x * 100) / 100;
  const jobRows = await J.overview(db, h as B.HouseRow, null, now);
  const payments = await Y.overview(db, h as B.HouseRow, [...new Set([...snap.bills, ...snap.unpaid].map((b) => b.period_id as number))]);
  for (const x of payments.list as any[]) for (const k of ["claimed_at", "confirmed_at", "voided_at", "created_at"]) x[k] = ts(x[k]);
  const books = {
    // 搬走的人的最後結算單
    finals: finalSheets(snap, (hr.dissolve_on ? members.map((m) => ({ ...m, move_out: m.move_out && m.move_out < hr.dissolve_on! ? m.move_out : hr.dissolve_on })) : members) as any, jobRows, messRows, messLive.net,
      (d) => J.priceOn(h as B.HouseRow, B.revAt(snap.ld.revs, d)?.private_price, now), !!hr.dissolve_on && await B.loose(db, h as B.HouseRow)),
    period: snap.period, fund: snap.fund + messLive.fund, collector_id: hr.collector_id, collector_next: hr.collector_next, fund_with: hr.fund_with,
    ledger_from: hr.ledger_from, dissolve_on: hr.dissolve_on, dissolve_auto: !!(h as any).dissolve_auto,
    price_today: snap.today.price, public_rent_today: r2(snap.today.public_rent), produced_today: snap.today.produced,
    head_today: snap.today.head,
    period_due: snap.today.due, period_public_rent: Math.round(snap.today.period_rent), period_points: r2(snap.today.period_points),
    bills: snap.bills, unpaid_bills: snap.unpaid,
    live: [...new Set([...Object.keys(snap.live).map(Number), ...messLive.net.keys()])].map((id) => {
      const x = snap.live[id] ?? { owe: 0, done: 0, owe_points: 0, done_points: 0 };
      return { member_id: id, owe: r2(x.owe), done: r2(x.done), owe_points: r2(x.owe_points), done_points: r2(x.done_points),
        adjust: Math.round(x.owe - x.done), mess: messLive.net.get(id) ?? 0 };
    }),
    messes: messRows.map((m) => M.view(m, tz, ts, messLive.value.get(m.mess_id) ?? m.money)),
    // 有話要說：搬走前、搬走後 30 天內看得到
    leave_notes: members.filter((m) => m.move_out && m.move_out > addDays(today, -30))
      .flatMap((m) => (JSON.parse(m.notes || "[]") as any[]).map((n) => ({ ...n, member_id: m.member_id, at: ts(n.at) }))),
    payments, history: snap.history,
    absences, guests, guest_rules: guestRules,
    // 第二層：私人每分價（適應期 = 還沒有建議價；建議價 fix_at 前可以提別的價）和交易
    price: { adapting: J.adapting(h as B.HouseRow), today: J.priceOn(h as B.HouseRow, rev.private_price, now),
      suggested: (h as any).price_suggested ?? null, fix_at: ts((h as any).price_fix_at ?? null) },
    jobs: jobRows.map((j) => ({ ...j, done_at: ts(j.done_at),
      withdrawn_at: ts(j.withdrawn_at), lines: j.lines.map((l: any) => ({ ...l, deadline: ts(l.deadline), seen_at: ts(l.seen_at) })),
      offers: j.offers.map((o: any) => ({ ...o, at: ts(o.at) })) })),
  };
  for (const m of members) delete m.notes;   // 已經整理到 books.leave_notes
  const act = members.filter((m) => m.active) as { member_id: number }[];
  const proposals = await listProposals(db, h, act, ts, now);
  const notices = (await N.recent(db, h.house_id, meId, now)).map((x) => ({ ...x, data: JSON.parse(x.data), at: ts(x.at) }));
  const photos = await P.list(db, h, (t) => ts(t));
  const each = P.perPerson(env);

  return {
    house: {
      house_id: h.house_id, token: h.token, name: h.name, total_rent: h.total_rent, start_month: h.start_month + "-01",
      tz, private_sum: privateSum, public_rent: h.total_rent - privateSum, created_at: ts(h.created_at),
      owner_id: hr.owner_id, settings_rev: hr.settings_rev,
      period_day: rev.period_day, notice_days: rev.notice_days, total_rent_now: rev.total_rent,
    },
    books,
    proposals, notices, views, push_key: await W.publicKey(db, hr.vapid),
    photos, photo_quota: { per_person: each, people: act.length, limit: each * act.length, used: photos.length },
    photos_on: P.photosOn(env),
    trial: trialDays > 0 ? { days: trialDays } : null,
    demo: (h as any).demo_at != null ? { until: ts((h as any).demo_at + DEMO_DAYS * 86400) } : null,
    now: ts(now), today, month: month + "-01",
    members, spaces, chores, done, settings,
    current_setting: { usage_enabled: cur.usage_enabled, floor_ratio: cur.floor_ratio, notice_days: cur.notice_days, period_day: cur.period_day, from: cur.from_day },
    presence_on: await presenceWanted(db, h, now),
    settlements, unpaid, treats, month_points: monthPoints,
    month_common_hours: [...secs].map(([member_id, s]) => ({ member_id, common_hours: s / 3600 })),
  };
}

// ---------------------------------------------------------------- 匯出、匯入、刪除

const memberOf = (hid: number) => `(SELECT member_id FROM member WHERE house_id = ${Number(hid)})`;
const choreOf = (hid: number) => `(SELECT chore_type_id FROM chore_type WHERE house_id = ${Number(hid)})`;
const settleOf = (hid: number) => `(SELECT settlement_id FROM settlement WHERE house_id = ${Number(hid)})`;

const TABLES: { t: string; where: (hid: number) => string; id?: string }[] = [
  { t: "member", where: (h) => `house_id = ${h}`, id: "member_id" },
  { t: "space", where: (h) => `house_id = ${h}`, id: "space_id" },
  { t: "house_setting", where: (h) => `house_id = ${h}` },
  { t: "treat_item", where: (h) => `house_id = ${h}`, id: "treat_id" },
  { t: "chore_type", where: (h) => `house_id = ${h}`, id: "chore_type_id" },
  { t: "chore_sharer", where: (h) => `chore_type_id IN ${choreOf(h)}` },
  { t: "chore_done", where: (h) => `chore_type_id IN ${choreOf(h)}`, id: "done_id" },
  { t: "chore_done_for", where: (h) => `done_id IN (SELECT done_id FROM chore_done WHERE chore_type_id IN ${choreOf(h)})` },
  { t: "chore_done_with", where: (h) => `done_id IN (SELECT done_id FROM chore_done WHERE chore_type_id IN ${choreOf(h)})` },   // 0008
  // 評分只匯出還在評分期的（已經定分的結果在 chore_done 裡；觸發程序也不讓已定分的紀錄再加評分）
  { t: "chore_rating", where: (h) => `done_id IN (SELECT done_id FROM chore_done WHERE status = 'pending' AND chore_type_id IN ${choreOf(h)})` },
  { t: "chore_confirm", where: (h) => `done_id IN (SELECT done_id FROM chore_done WHERE chore_type_id IN ${choreOf(h)})`, id: "confirm_id" },
  { t: "presence_event", where: (h) => `member_id IN ${memberOf(h)}`, id: "event_id" },
  { t: "presence_daily", where: (h) => `member_id IN ${memberOf(h)}` },
  { t: "settlement", where: (h) => `house_id = ${h}`, id: "settlement_id" },
  { t: "settlement_line", where: (h) => `settlement_id IN ${settleOf(h)}` },
  { t: "settlement_transfer", where: (h) => `settlement_id IN ${settleOf(h)}`, id: "transfer_id" },
  // 0005：每天的帳
  { t: "house_rev", where: (h) => `house_id = ${h}` },
  { t: "space_rev", where: (h) => `space_id IN (SELECT space_id FROM space WHERE house_id = ${h})` },
  { t: "tenancy", where: (h) => `member_id IN ${memberOf(h)}` },
  { t: "absence", where: (h) => `member_id IN ${memberOf(h)}` },
  { t: "guest", where: (h) => `host_id IN ${memberOf(h)}`, id: "guest_id" },
  { t: "guest_rule", where: (h) => `host_id IN ${memberOf(h)}`, id: "rule_id" },
  { t: "chore_rev", where: (h) => `chore_type_id IN ${choreOf(h)}` },
  { t: "period", where: (h) => `house_id = ${h}`, id: "period_id" },
  { t: "bill_line", where: (h) => `period_id IN (SELECT period_id FROM period WHERE house_id = ${h})` },
  // 0006：第二層
  { t: "job", where: (h) => `house_id = ${h}`, id: "job_id" },
  { t: "job_line", where: (h) => `job_id IN (SELECT job_id FROM job WHERE house_id = ${h})` },
  { t: "job_offer", where: (h) => `job_id IN (SELECT job_id FROM job WHERE house_id = ${h})`, id: "offer_id" },
  { t: "job_vote", where: (h) => `job_id IN (SELECT job_id FROM job WHERE house_id = ${h})` },
  // 0007：髒亂、有話要說（照片不匯出，跟家事照片一樣）
  { t: "mess", where: (h) => `house_id = ${h}`, id: "mess_id" },
  { t: "mess_causer", where: (h) => `mess_id IN (SELECT mess_id FROM mess WHERE house_id = ${h})` },
  { t: "mess_vote", where: (h) => `mess_id IN (SELECT mess_id FROM mess WHERE house_id = ${h})` },
  { t: "mess_clear", where: (h) => `mess_id IN (SELECT mess_id FROM mess WHERE house_id = ${h})` },
  { t: "payment", where: (h) => `house_id = ${h}`, id: "payment_id" },   // 0009
  { t: "leave_note", where: (h) => `member_id IN ${memberOf(h)}`, id: "note_id" },
];

export const EXPORT_VERSION = 7;   // 5：一起做的人、看到的時間；6：付款紀錄、不加入的人、照舊的租金；7：這筆有沒有人評過

// 匿名的東西不放進匯出檔：拿到連結的人都能匯出，放進去就看得到誰評了幾分、投了什麼。
// 已經有結果的不受影響（結果另外存）；還沒結束的，匯入後重新評、重新投。
const ANONYMOUS = new Set(["chore_rating", "job_vote", "mess_vote", "mess_clear"]);

export async function exportHouse(db: Db, h: House, now: number) {
  const out: Record<string, any> = {
    format: "roommate-rent", version: EXPORT_VERSION, exported_at: now,
    house: { name: h.name, total_rent: h.total_rent, start_month: h.start_month, tz: h.tz,
             ledger_from: (h as any).ledger_from ?? null, collector_id: (h as any).collector_id ?? null, dissolve_on: (h as any).dissolve_on ?? null,
             price_suggested: (h as any).price_suggested ?? null, price_fix_at: (h as any).price_fix_at ?? null,
             fund_with: (h as any).fund_with ?? null, dissolve_auto: (h as any).dissolve_auto ?? 0, reissue: (h as any).reissue ?? 0,
             presence_purged_before: h.presence_purged_before, created_at: h.created_at,
             owner_member: (await db.first<{ o: number | null }>(`SELECT owner_id AS o FROM house WHERE house_id = ?`, h.house_id))!.o },
  };
  for (const { t, where } of TABLES) {
    const rows = ANONYMOUS.has(t) ? [] : await db.all(`SELECT * FROM ${t} WHERE ${where(h.house_id)}`);
    if (t === "job_offer") for (const r of rows as any[]) r.quote = null;            // 適應期的報價只有本人看得到
    if (t === "presence_daily") for (const r of rows as any[]) delete r.common_sec;   // 計算欄位，匯入時自動算
    // 接著算用的存檔：只有最後一次結算的用得到
    if (t === "period") { const last = (rows as any[]).filter((r) => r.settled_at != null).sort((a, b) => (a.start_day < b.start_day ? 1 : -1))[0]; for (const r of rows as any[]) if (r !== last) delete r.carry; }
    if (t === "member") for (const r of rows as any[]) delete r.code_hash;            // 代碼不跟著匯出檔走
    out[t] = rows;
  }
  return out;
}

// 匯入時每張表的欄位，以及哪些欄位是別張表的編號（要加上位移）
// 第三格：舊版匯出檔沒有這個欄位時用的預設值（SQL）
const COLS: Record<string, [string, string?, string?][]> = {
  member: [["member_id", "member"], ["house_id", "house"], ["name"], ["move_in"], ["move_out"], ["notice_day"], ["notice_end"],
    ["lost", undefined, "0"], ["fixed_rent"], ["fixed_from"]],   // hold_room 參照 space，space 又參照 member：最後另外補
  space: [["space_id", "space"], ["house_id", "house"], ["name"], ["kind"], ["ping"], ["owner_id", "member"], ["private_rent"], ["outside"]],
  house_setting: [["house_id", "house"], ["effective_month"], ["usage_enabled"], ["floor_ratio"], ["changed_at"]],
  treat_item: [["treat_id", "treat_item"], ["house_id", "house"], ["name"], ["unit"], ["price"]],
  chore_type: [["chore_type_id", "chore_type"], ["house_id", "house"], ["name"], ["interval_days"], ["full_points"], ["active_from"], ["active_to"],
    ["kind", undefined, "'periodic'"], ["minutes"], ["dirty"], ["effort"], ["photo_rule", undefined, "'none'"], ["refunded_in", "period"],
    ["reluctance", undefined, "json_extract(value, '$.effort')"]],
  chore_sharer: [["chore_type_id", "chore_type"], ["member_id", "member"]],
  chore_done: [["done_id", "chore_done"], ["chore_type_id", "chore_type"], ["member_id", "member"], ["done_at"], ["points"],
    ["is_outsourced"], ["status"], ["note"], ["recorded_at"], ["qty", undefined, "1"], ["raw_points"], ["factor"], ["settled_in", "period"],
    ["rated", undefined, "1"], ["undone_at"]],
  chore_done_for: [["done_id", "chore_done"], ["member_id", "member"]],
  chore_done_with: [["done_id", "chore_done"], ["member_id", "member"], ["state"], ["at"]],
  chore_rating: [["done_id", "chore_done"], ["rater_id", "member"], ["level"], ["comment"], ["rated_at"]],
  chore_confirm: [["confirm_id", "chore_confirm"], ["done_id", "chore_done"], ["reviewer_id", "member"], ["approve"], ["comment"], ["reviewed_at"]],
  presence_event: [["event_id", "presence_event"], ["member_id", "member"], ["place"], ["direction"], ["at"], ["source"]],
  presence_daily: [["member_id", "member"], ["day"], ["home_sec"], ["room_sec"]],
  settlement: [["settlement_id", "settlement"], ["house_id", "house"], ["period_month"], ["start_ts"], ["end_ts"], ["member_count"],
    ["total_rent"], ["public_rent"], ["produced_points"], ["claimed_points"], ["price_per_point"], ["usage_enabled"], ["floor_ratio"], ["settled_at"]],
  settlement_line: [["settlement_id", "settlement"], ["member_id", "member"], ["private_rent"], ["base_rent"], ["common_hours"], ["weight"],
    ["fair_share"], ["points"], ["chore_adjust"], ["usage_adjust"], ["net_amount"]],
  settlement_transfer: [["transfer_id", "settlement_transfer"], ["settlement_id", "settlement"], ["from_member", "member"], ["to_member", "member"],
    ["amount"], ["method"], ["note"], ["marked_by", "member"], ["paid_at"]],
  house_rev: [["house_id", "house"], ["from_day"], ["total_rent"], ["period_day"], ["notice_days"], ["usage_enabled"], ["floor_ratio"], ["changed_at"],
    ["private_price"]],
  space_rev: [["space_id", "space"], ["from_day"], ["private_rent"], ["outside"]],
  tenancy: [["member_id", "member"], ["space_id", "space"], ["from_day"], ["to_day"]],
  absence: [["member_id", "member"], ["day"], ["kind"], ["created_at"]],
  guest: [["guest_id", "guest"], ["host_id", "member"], ["day"], ["count"], ["registered_by", "member"], ["denied_at"], ["created_at"]],
  guest_rule: [["rule_id", "guest_rule"], ["host_id", "member"], ["weekday"], ["count"], ["from_day"], ["to_day"]],
  chore_rev: [["chore_type_id", "chore_type"], ["from_day"], ["full_points"], ["interval_days"], ["sharers"]],
  period: [["period_id", "period"], ["house_id", "house"], ["start_day"], ["end_day"], ["settled_at"], ["fund_after"], ["price"], ["carry"]],
  bill_line: [["period_id", "period"], ["member_id", "member"], ["base"], ["layer1"], ["layer2"], ["mess"], ["trueup"], ["refund"], ["total"],
    ["cash"], ["detail"], ["paid_at"], ["paid_method"], ["marked_by", "member"]],
  job: [["job_id", "job"], ["house_id", "house"], ["doer_id", "member"], ["chore_type_id", "chore_type"], ["done_id", "chore_done"], ["title"],
    ["day"], ["done_at"], ["minutes"], ["difficulty"], ["reluctance"], ["points"], ["usual_points"], ["note"], ["created_at"], ["withdrawn_at"]],
  job_line: [["job_id", "job"], ["payer_id", "member"], ["share"], ["state"], ["deadline"], ["final_points"], ["how"], ["decided_at"],
    ["settled_in", "period"], ["money"], ["wait_id", "member"], ["seen_at"], ["ask_over"]],
  job_offer: [["offer_id", "job_offer"], ["job_id", "job"], ["payer_id", "member"], ["by_id", "member"], ["side"], ["minutes"], ["difficulty"],
    ["reluctance"], ["points"], ["quote"], ["at"]],
  job_vote: [["job_id", "job"], ["payer_id", "member"], ["voter_id", "member"], ["side"], ["at"]],
  mess: [["mess_id", "mess"], ["house_id", "house"], ["chore_type_id", "chore_type"], ["place"], ["reporter_id", "member"], ["day"], ["reported_at"],
    ["unit"], ["k"], ["k_final"], ["vote_deadline"], ["reserve_until"], ["reserved"], ["cleaner_id", "member"], ["cleaned_at"],
    ["clean_done_id", "chore_done"], ["note"], ["voided_at"], ["money"], ["owe_settled_in", "period"], ["clean_settled_in", "period"]],
  mess_causer: [["mess_id", "mess"], ["member_id", "member"], ["disputed_at"], ["removed"], ["seen_at"]],
  mess_vote: [["mess_id", "mess"], ["voter_id", "member"], ["k"], ["at"]],
  mess_clear: [["mess_id", "mess"], ["causer_id", "member"], ["voter_id", "member"], ["agree"], ["at"]],
  payment: [["payment_id", "payment"], ["house_id", "house"], ["period_id", "period"], ["member_id", "member"], ["kind"], ["amount"], ["method"], ["claimed_at"], ["claimed_by", "member"],
    ["confirmed_at"], ["confirmed_by", "member"], ["voided_at"], ["voided_by", "member"], ["created_at"]],
  leave_note: [["note_id", "leave_note"], ["member_id", "member"], ["by_id", "member"], ["body"], ["at"]],
};
// 匯入的順序：被參照的表先放
// 不在家要在期之前（觸發程序不讓已結算的期再加不在家）
const IMPORT_ORDER = ["member", "space", "absence", "house_setting", "treat_item", "period", "chore_type", "chore_sharer", "chore_done", "chore_done_for", "chore_done_with",
  "chore_rating", "chore_confirm", "presence_event", "presence_daily", "settlement", "settlement_line", "settlement_transfer",
  "house_rev", "space_rev", "tenancy", "guest", "guest_rule", "chore_rev", "bill_line", "job", "job_line", "job_offer", "job_vote",
  "mess", "mess_causer", "mess_vote", "mess_clear", "payment", "leave_note"];
const ID_COL: Record<string, string> = Object.fromEntries(TABLES.filter((x) => x.id).map((x) => [x.t, x.id!]));

// 匯入的檔案誰都能改，不能相信裡面的任何東西：
//   編號    全部重編成 1、2、3……（大小順序不變）。參照只能指到檔案自己有的資料，
//           不然把編號改成負數，加上位移後就會指到別人家的室友和帳單
//   型別    文字欄位只收文字、其他只收數字（SQLite 的整數欄位也存得進文字，網頁會把它當數字直接顯示）
//   日期    只收 2000 到 2199 年：排程和結算會一天一天算，寫西元 1 年會算很久
const TEXT_COLS = new Set(["name", "kind", "unit", "photo_rule", "status", "note", "state", "comment", "place", "direction", "source", "method", "sharers", "detail", "carry",
  "paid_method", "title", "how", "side", "body", "effective_month", "period_month"]);
// mess.unit 是例外：一天幾分，是數字
const DAY_COLS = new Set(["move_in", "move_out", "notice_day", "notice_end", "fixed_from", "day", "from_day", "to_day", "start_day", "end_day"]);
const okDay = (d: unknown) => isDay(d) && ((d >= "2000-01-01" && d < "2200-01-01") || d === B.NEVER);
const okTime = (t: unknown) => Number.isSafeInteger(t) && (t as number) > 0 && (t as number) < 1e11;
const broken = () => fail(50044, "匯出檔的內容不完整或被改過，沒辦法匯入");

const items = (xs: unknown) => (Array.isArray(xs) ? xs.filter((x) => x && typeof x === "object") : []) as any[];
/** 文字欄位裡的編號也要加上位移，跟其他欄位一樣 */
function withOffsets(rows: Record<string, any[]>, max: Record<string, number>): Record<string, any[]> {
  const up = (x: number | null, kind: string) => (x == null ? null : x + max[kind]);
  return { ...rows,
    period: rows.period.map((r) => (r.carry == null ? r : { ...r, carry: JSON.stringify(r.carry.map(([c, ls]: any) =>
      [c + max.chore_type, ls.map(([d, p, m, s]: any) => [d, p, m, s.map(([id, y]: any) => [id + max.member, y])])])) })),
    chore_rev: rows.chore_rev.map((r) => (r.sharers == null ? r : { ...r, sharers: JSON.stringify(r.sharers.map((x: number) => x + max.member)) })),
    bill_line: rows.bill_line.map((r) => (r.detail == null ? r : { ...r, detail: JSON.stringify({ ...r.detail,
      ...(r.detail.layer2 ? { layer2: items(r.detail.layer2).map((x) => ({ ...x, with: up(x.with, "member"), job: up(x.job, "job") })) } : {}),
      ...(r.detail.mess ? { mess: items(r.detail.mess).map((x) => ({ ...x, mess: up(x.mess, "mess") })) } : {}) }) })),
  };
}

export function cleanImport(data: any): { rows: Record<string, any[]>; member: (x: unknown) => number | null } {
  const ids: Record<string, Map<number, number>> = {};
  for (const [t, c] of Object.entries(ID_COL)) {
    const old = (data[t] as any[]).map((r) => r?.[c]);
    if (!old.every((x) => Number.isSafeInteger(x)) || new Set(old).size !== old.length) broken();
    ids[t] = new Map(old.sort((a, b) => a - b).map((x, i) => [x, i + 1]));
  }
  const member = (x: unknown) => ids.member.get(x as number) ?? null;
  const rows: Record<string, any[]> = {};
  for (const [t, cols] of Object.entries(COLS)) rows[t] = (data[t] as any[]).map((r) => {
    if (r === null || typeof r !== "object" || Array.isArray(r)) broken();
    const o: Record<string, any> = {};
    for (const [c, kind] of t === "member" ? [...cols, ["hold_room", "space"]] : cols) {
      const v = r[c];
      if (v == null || kind === "house") continue;   // 缺的欄位：有預設值的用預設值，其他的由資料庫的規則擋
      if (kind) { if (!ids[kind].has(v)) broken(); o[c] = ids[kind].get(v); }
      else if (DAY_COLS.has(c)) { if (!okDay(v)) broken(); o[c] = v; }
      else if (TEXT_COLS.has(c) && !(t === "mess" && c === "unit")) { if (typeof v !== "string") broken(); o[c] = v; }
      else { if (typeof v !== "boolean" && !(typeof v === "number" && Math.abs(v) <= 1e12)) broken(); o[c] = v; }
    }
    return o;
  });
  // 藏在文字欄位裡的室友編號：分攤某件家事的人、帳單明細裡「跟誰」。沒跟著換的話，搬家後會變成全家分攤，錢就不一樣了
  const parse = (s: string) => { try { return JSON.parse(s); } catch { return broken(); } };
  for (const r of rows.chore_rev) if (r.sharers != null) {
    const xs = parse(r.sharers);
    if (!Array.isArray(xs)) broken();
    r.sharers = xs.map(member).filter((x: number | null) => x != null);   // 這兩種匯入時再加位移、轉回文字（withOffsets）
  }
  for (const r of rows.bill_line) if (r.detail != null) {
    const d = parse(r.detail);
    if (d === null || typeof d !== "object" || Array.isArray(d)) broken();
    for (const x of items(d.layer2)) { x.with = member(x.with); x.job = ids.job.get(x.job) ?? null; }
    for (const x of items(d.mess)) x.mess = ids.mess.get(x.mess) ?? null;
    r.detail = d;
  }
  for (const r of rows.period) if (r.carry != null) {   // 接著算的存檔：[家事, [[哪天, 分數, 錢, [[室友, 分數]…]]…]]…
    const num = (x: unknown) => typeof x === "number" && Math.abs(x) <= 1e12, xs = parse(r.carry);
    if (r.settled_at == null || !Array.isArray(xs) || !xs.every((c) => Array.isArray(c) && ids.chore_type.has(c[0]) && Array.isArray(c[1]) && c[1].every((l: any) => Array.isArray(l)
      && (l[0] === L.OLD || okDay(l[0])) && num(l[1]) && num(l[2]) && Array.isArray(l[3]) && l[3].every((y: any) => Array.isArray(y) && ids.member.has(y[0]) && num(y[1]))))) broken();
    r.carry = xs.map(([c, ls]: any) => [ids.chore_type.get(c), ls.map(([d, p, m, s]: any) => [d, p, m, s.map(([id, y]: any) => [member(id), y])])]);
  }
  // 期要一期接一期，結算過的在前面，還沒結算的最多一期
  const ps = [...rows.period].sort((a, b) => (a.start_day < b.start_day ? -1 : 1));
  if (ps.some((p, i) => (i && p.start_day !== ps[i - 1].end_day) || (p.settled_at == null && i < ps.length - 1))) broken();
  return { rows, member };
}

/** 舊版（4 以前）的檔案，照 0008 的方式補：輪到誰回應、當成已經看到（期限不變）、回報髒亂的人自己那一票 */
function fillWait(data: any) {
  const by = new Map((data.mess as any[]).map((m) => [m.mess_id, m]));
  for (const c of data.mess_causer as any[]) c.seen_at ??= by.get(c.mess_id)?.reported_at ?? null;
  for (const m of data.mess as any[]) if (m.vote_deadline != null && !data.mess_vote.some((v: any) => v.mess_id === m.mess_id && v.voter_id === m.reporter_id))
    data.mess_vote.push({ mess_id: m.mess_id, voter_id: m.reporter_id, k: m.k, at: m.reported_at });
  const doer = new Map((data.job as any[]).map((j) => [j.job_id, j.doer_id]));
  for (const l of data.job_line as any[]) {
    if (l.wait_id != null || !["open", "talk"].includes(l.state)) continue;
    const last = (data.job_offer as any[]).filter((o) => o.job_id === l.job_id && (o.payer_id == null || o.payer_id === l.payer_id))
      .sort((a, b) => a.at - b.at || a.offer_id - b.offer_id).at(-1);
    l.seen_at = last?.at ?? null;
    l.wait_id = l.state === "talk" && last?.side === "payer" ? doer.get(l.job_id) ?? null : l.payer_id;
  }
}

/** opt：一鍵試玩用。codes = 舊編號 → 個人代碼的雜湊；demo = 記下是試玩的家 */
export async function importHouse(db: Db, data: any, now: number, opt: { codes?: { id: number; hash: string }[]; demo?: boolean } = {}) {
  if (data?.format === "roommate-rent" && Number.isInteger(data?.version) && data.version > EXPORT_VERSION)
    fail(50046, "這個檔案是比較新的版本匯出的，請先把這裡的程式更新到最新版再匯入");
  if (data?.format !== "roommate-rent" || ![1, 2, 3, 4, 5, 6, 7].includes(data?.version) || !data?.house) fail(50040, "這不是合租帳本匯出的檔案");
  const hs = data.house, version = data.version as number;
  if (!isMonth(hs.start_month) || !validTz(hs.tz ?? "Asia/Taipei") || !(Number.isInteger(Number(hs.total_rent)) && Number(hs.total_rent) > 0))
    fail(50041, "匯出檔裡的家資料不完整");
  // 0003、0005 才有的表：舊匯出檔沒有，當成空的（0005 的設定版本等等匯入後補）
  const LATER = new Set(["chore_sharer", "chore_done_for", "chore_done_with", "chore_rating", "house_rev", "space_rev", "tenancy", "absence", "guest",
    "guest_rule", "chore_rev", "period", "bill_line", "job", "job_line", "job_offer", "job_vote",
    "mess", "mess_causer", "mess_vote", "mess_clear", "payment", "leave_note"]);
  for (const t of LATER) if (data[t] == null) data[t] = [];
  for (const t of Object.keys(COLS)) if (!Array.isArray(data[t])) fail(50041, `匯出檔少了 ${t}`);
  if ((data.member as any[]).length > 50) fail(50042, "室友人數太多");
  const safe = cleanImport(data), ownerNew = safe.member(hs.owner_member);
  data = safe.rows;
  if (version < 5) fillWait(data);
  // 繳清了但沒有付款紀錄的帳單（0009 以前標記的、試玩的家）：補一筆「收到了」。沒補的話，之後記任何一筆付款都會把它改回沒繳
  const has = new Set((data.payment as any[]).filter((y) => y.kind === "bill" && y.voided_at == null).map((y) => `${y.period_id}:${y.member_id}`));
  let pid = Math.max(0, ...(data.payment as any[]).map((y) => Number(y.payment_id) || 0));
  for (const b of data.bill_line as any[]) if (b.paid_at != null && b.total && !has.has(`${b.period_id}:${b.member_id}`))
    data.payment.push({ payment_id: ++pid, period_id: b.period_id, member_id: b.member_id, kind: "bill", amount: b.total, method: b.paid_method ?? "transfer",
      claimed_at: b.paid_at, claimed_by: b.marked_by, confirmed_at: b.paid_at, confirmed_by: b.marked_by, created_at: b.paid_at });

  // 新編號 = 舊編號 + 這裡目前的最大編號（舊編號都 ≥ 1，所以不會撞到）；萬一同時有別人匯入撞到，整批會失敗、重試
  for (let attempt = 0; attempt < 3; attempt++) {
    const maxes = await db.first<Record<string, number>>(`SELECT ${Object.entries(ID_COL)
      .map(([t, c]) => `(SELECT COALESCE(MAX(${c}), 0) FROM ${t}) AS ${t}`).join(", ")},
      (SELECT COALESCE(MAX(house_id), 0) FROM house) AS house`);
    const newHid = maxes!.house + 1;
    const token = newHouseCode();
    const off = (kind: string) => (kind === "house" ? 0 : maxes![kind]);
    const stmts = [db.prep(
      `INSERT INTO house (house_id, token, name, total_rent, start_month, tz, presence_purged_before, created_at, last_active_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      newHid, token, String(hs.name ?? "匯入的家").slice(0, 50), Number(hs.total_rent), hs.start_month, hs.tz ?? "Asia/Taipei",
      okDay(hs.presence_purged_before) ? hs.presence_purged_before : null, okTime(hs.created_at) ? hs.created_at : now, now)];
    const put = withOffsets(data, maxes!);
    for (const t of IMPORT_ORDER) {
      if (!data[t].length) continue;   // 空的表不用送（D1 一次請求的查詢數有上限）
      const cols = COLS[t];
      const sel = cols.map(([c, kind, def]) => {
        const x = def ? `COALESCE(json_extract(value, '$.${c}'), ${def})` : `json_extract(value, '$.${c}')`;
        if (kind === "house") return String(newHid);
        if (kind) return `CASE WHEN ${x} IS NULL THEN NULL ELSE ${x} + ${off(kind)} END`;
        return x;
      });
      stmts.push(db.prep(`INSERT INTO ${t} (${cols.map((c) => c[0]).join(", ")}) SELECT ${sel.join(", ")} FROM json_each(?)`,
        JSON.stringify(put[t])));
    }
    const today = dayOf(hs.tz ?? "Asia/Taipei", now);
    const v1 = version === 1;
    stmts.push(db.prep(`UPDATE house SET ledger_from = ?, dissolve_on = ?, price_suggested = ?, price_fix_at = ? WHERE house_id = ?`,
      !v1 && okDay(hs.ledger_from) ? hs.ledger_from : today, !v1 && okDay(hs.dissolve_on) ? hs.dissolve_on : null,
      hs.price_suggested > 0 && hs.price_suggested < 1e9 ? Number(hs.price_suggested) : null, okTime(hs.price_fix_at) ? hs.price_fix_at : null, newHid));
    for (const m of data.member as any[]) if (m.hold_room != null)
      stmts.push(db.prep(`UPDATE member SET hold_room = ? WHERE member_id = ?`, Number(m.hold_room) + maxes!.space, Number(m.member_id) + maxes!.member));
    if (v1) {   // 舊版匯出檔：照 0005 的方式補設定版本、房間租金、誰住哪間、家事分數
      stmts.push(
        db.prep(`INSERT INTO house_rev (house_id, from_day, total_rent, changed_at) VALUES (?, ?, ?, ?)`, newHid, today, Number(hs.total_rent), now),
        db.prep(`INSERT INTO space_rev (space_id, from_day, private_rent) SELECT space_id, ?, private_rent FROM space WHERE house_id = ? AND kind = 'private'`, today, newHid),
        db.prep(`INSERT INTO tenancy (member_id, space_id, from_day, to_day) SELECT owner_id, space_id, ?, NULL FROM space WHERE house_id = ? AND owner_id IS NOT NULL`, today, newHid),
        db.prep(`INSERT INTO chore_rev (chore_type_id, from_day, full_points, interval_days, sharers)
          SELECT c.chore_type_id, ?, c.full_points, c.interval_days,
                 COALESCE((SELECT json_group_array(x.member_id) FROM chore_sharer x WHERE x.chore_type_id = c.chore_type_id), '[]')
          FROM chore_type c WHERE c.house_id = ?`, today, newHid));
    }
    // 匯出檔不含任何人的代碼：匯入後每位室友第一次打開時自己領新代碼
    // 家主、代收人照檔案的：就算剛搬走，換人和「基金還在他手上」都由平常的規則接著處理（govern.ts due）
    if (ownerNew != null) stmts.push(db.prep(`UPDATE house SET owner_id = ? WHERE house_id = ?`, ownerNew + maxes!.member, newHid));
    else stmts.push(db.prep(`UPDATE house SET owner_id = (SELECT member_id FROM member WHERE house_id = ? AND move_out IS NULL
                              ORDER BY move_in, member_id LIMIT 1) WHERE house_id = ?`, newHid, newHid));
    // 舊檔案沒記代收人的，先設成主人
    const coll = safe.member(hs.collector_id), fund = safe.member(hs.fund_with);
    stmts.push(db.prep(`UPDATE house SET collector_id = COALESCE(?, owner_id), fund_with = ?, dissolve_auto = ?, reissue = ?, demo_at = ? WHERE house_id = ?`,
      coll == null ? null : coll + maxes!.member, fund == null ? null : fund + maxes!.member, hs.dissolve_auto ? 1 : 0, hs.reissue ? 1 : 0, opt.demo ? now : null, newHid));
    if (opt.codes) stmts.push(db.prep(`UPDATE member SET code_hash = (SELECT json_extract(x.value, '$.hash') FROM json_each(?) x
      WHERE json_extract(x.value, '$.id') + ? = member.member_id) WHERE house_id = ?`, JSON.stringify(opt.codes), maxes!.member, newHid));
    try {
      await db.batch(stmts);
      return { token, member_offset: maxes!.member };
    } catch (e: any) {
      if (attempt < 2 && /重複|UNIQUE|PRIMARY/.test(String(e?.message))) continue;
      // 匯出檔被改過、缺欄位：資料庫擋下來（整批一起取消，不會留下半個家），回一般的錯誤訊息而不是 500
      if (/constraint|NOT NULL|FOREIGN KEY|CHECK|SQLITE_CONSTRAINT/i.test(String(e?.message) + String(e?.cause?.message ?? "") + String(e?.code ?? "")))
        fail(50044, "匯出檔的內容不完整或被改過，沒辦法匯入");
      throw e;
    }
  }
  return fail(50043, "匯入失敗，請再試一次");
}

/** 刪掉整個家：這一刻起誰都打不開；資料由排程在兩小時內清掉（四十幾句，跟投票擠在同一次請求會超過 D1 免費方案的上限） */
export const markDeleted = (db: Db, hid: number) => db.prep(`UPDATE house SET deleting = 1 WHERE house_id = ?`, hid);

/** 刪掉一個或好幾個家：幾個家都是同樣幾句（D1 一次請求的查詢數有上限） */
export function deleteStatements(db: Db, hid: number | number[]): D1PreparedStatement[] {
  const IN = `IN (${(Array.isArray(hid) ? hid : [hid]).map(Number).join(", ")})`;
  const s = `(SELECT settlement_id FROM settlement WHERE house_id ${IN})`, c = `(SELECT chore_type_id FROM chore_type WHERE house_id ${IN})`,
    m = `(SELECT member_id FROM member WHERE house_id ${IN})`;
  return [
    db.prep(`UPDATE house SET deleting = 1, owner_id = NULL, collector_id = NULL, collector_next = NULL WHERE house_id ${IN}`),
    db.prep(`DELETE FROM proposal_vote WHERE proposal_id IN (SELECT proposal_id FROM proposal WHERE house_id ${IN})`),
    db.prep(`DELETE FROM proposal WHERE house_id ${IN}`),
    db.prep(`DELETE FROM photo_data WHERE photo_id IN (SELECT photo_id FROM photo WHERE house_id ${IN})`),
    db.prep(`DELETE FROM photo WHERE house_id ${IN}`),
    db.prep(`DELETE FROM settlement_transfer WHERE settlement_id IN ${s}`),
    db.prep(`DELETE FROM settlement_line WHERE settlement_id IN ${s}`),
    db.prep(`DELETE FROM settlement WHERE house_id ${IN}`),
    db.prep(`DELETE FROM job_vote WHERE job_id IN (SELECT job_id FROM job WHERE house_id ${IN})`),
    db.prep(`DELETE FROM mess_photo WHERE mess_id IN (SELECT mess_id FROM mess WHERE house_id ${IN})`),
    db.prep(`DELETE FROM mess_clear WHERE mess_id IN (SELECT mess_id FROM mess WHERE house_id ${IN})`),
    db.prep(`DELETE FROM mess_vote WHERE mess_id IN (SELECT mess_id FROM mess WHERE house_id ${IN})`),
    db.prep(`DELETE FROM mess_causer WHERE mess_id IN (SELECT mess_id FROM mess WHERE house_id ${IN})`),
    db.prep(`DELETE FROM mess WHERE house_id ${IN}`),
    db.prep(`DELETE FROM leave_note WHERE member_id IN ${m}`),
    db.prep(`DELETE FROM job_offer WHERE job_id IN (SELECT job_id FROM job WHERE house_id ${IN})`),
    db.prep(`DELETE FROM job_line WHERE job_id IN (SELECT job_id FROM job WHERE house_id ${IN})`),
    db.prep(`DELETE FROM job WHERE house_id ${IN}`),
    db.prep(`DELETE FROM chore_confirm WHERE done_id IN (SELECT done_id FROM chore_done WHERE chore_type_id IN ${c})`),
    db.prep(`DELETE FROM chore_rating WHERE done_id IN (SELECT done_id FROM chore_done WHERE chore_type_id IN ${c})`),
    db.prep(`DELETE FROM chore_done_for WHERE done_id IN (SELECT done_id FROM chore_done WHERE chore_type_id IN ${c})`),
    db.prep(`DELETE FROM chore_done_with WHERE done_id IN (SELECT done_id FROM chore_done WHERE chore_type_id IN ${c})`),
    db.prep(`DELETE FROM chore_photo WHERE done_id IN (SELECT done_id FROM chore_done WHERE chore_type_id IN ${c})`),
    db.prep(`DELETE FROM chore_done WHERE chore_type_id IN ${c}`),
    db.prep(`DELETE FROM presence_event WHERE member_id IN ${m}`),
    db.prep(`DELETE FROM presence_daily WHERE member_id IN ${m}`),
    db.prep(`DELETE FROM bill_line WHERE period_id IN (SELECT period_id FROM period WHERE house_id ${IN})`),
    db.prep(`UPDATE chore_type SET refunded_in = NULL WHERE house_id ${IN}`),
    db.prep(`DELETE FROM period WHERE house_id ${IN}`),
    db.prep(`DELETE FROM absence WHERE member_id IN ${m}`),
    db.prep(`DELETE FROM guest WHERE host_id IN ${m}`),
    db.prep(`DELETE FROM guest_rule WHERE host_id IN ${m}`),
    db.prep(`DELETE FROM tenancy WHERE member_id IN ${m}`),
    db.prep(`DELETE FROM chore_rev WHERE chore_type_id IN ${c}`),
    db.prep(`DELETE FROM space_rev WHERE space_id IN (SELECT space_id FROM space WHERE house_id ${IN})`),
    db.prep(`DELETE FROM house_rev WHERE house_id ${IN}`),
    db.prep(`UPDATE member SET hold_room = NULL WHERE house_id ${IN}`),
    db.prep(`DELETE FROM treat_item WHERE house_id ${IN}`),
    db.prep(`DELETE FROM house_setting WHERE house_id ${IN}`),
    db.prep(`DELETE FROM chore_sharer WHERE chore_type_id IN ${c}`),
    db.prep(`DELETE FROM chore_type WHERE house_id ${IN}`),
    db.prep(`DELETE FROM space WHERE house_id ${IN}`),
    db.prep(`DELETE FROM member WHERE house_id ${IN}`),
    db.prep(`DELETE FROM house WHERE house_id ${IN}`),
  ];
}

// ---------------------------------------------------------------- 建立家的次數限制、用量

async function sha(s: string): Promise<string> {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].slice(0, 16).map((x) => x.toString(16).padStart(2, "0")).join("");
}

export type Env = P.PhotoEnv & {
  DB: D1Database; ASSETS?: Fetcher;
  TRIAL_DAYS?: string; MAX_NEW_HOUSES_PER_DAY?: string; MAX_HOUSES?: string; MAX_DEMOS_PER_DAY?: string; RATE_SALT?: string;
};

/** 同一個連線來源一小時內最多做幾次（登入、申請加入這類不用代碼就能呼叫的動作） */
export async function checkRate(db: Db, env: Env, what: string, now: number, max: number) {
  const key = await sha(`${env.RATE_SALT ?? ""}|${what}`);
  const r = await db.first<{ count: number }>(
    `INSERT INTO rate_limit (key, window, count) VALUES (?, ?, 1)
     ON CONFLICT(key, window) DO UPDATE SET count = count + 1 RETURNING count`, key, Math.floor(now / 3600));
  if (r!.count > max) fail(42903, "試太多次了，一小時後再試", 429);
}

export async function checkCreateAllowed(db: Db, env: Env, ip: string, now: number) {
  const key = await sha(`${env.RATE_SALT ?? ""}|${ip}`);
  const win = Math.floor(now / 3600);
  const r = await db.first<{ count: number }>(
    `INSERT INTO rate_limit (key, window, count) VALUES (?, ?, 1)
     ON CONFLICT(key, window) DO UPDATE SET count = count + 1 RETURNING count`, key, win);
  if (r!.count > 5) fail(42900, "建立得太頻繁了，一小時後再試", 429);
  const perDay = Number(env.MAX_NEW_HOUSES_PER_DAY || 0);
  if (perDay > 0) {
    const u = await db.first<{ n: number }>(`SELECT new_houses AS n FROM usage_day WHERE day = ?`,
      new Date(now * 1000).toISOString().slice(0, 10));
    if ((u?.n ?? 0) >= perDay) fail(42901, "試用站今天的新家名額用完了，明天再來；或照說明自己部署一份", 429);
  }
  const max = Number(env.MAX_HOUSES || 0);
  if (max > 0) {
    const n = await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM house`);
    if (n!.n >= max) fail(42902, "試用站的家已經滿了；請照說明自己部署一份", 429);
  }
}

/** 一天最多開幾個試玩的家（一個要寫一千列左右，免費方案一天能寫 10 萬列）；0 = 不限 */
export async function checkDemoAllowed(db: Db, env: Env, now: number) {
  const max = Number(env.MAX_DEMOS_PER_DAY || 0);
  if (!(max > 0)) return;
  const n = await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM house WHERE demo_at >= ?`, Math.floor(now / 86400) * 86400);
  if (n!.n >= max) fail(42904, "今天的試玩名額用完了，明天再來；也可以直接建立自己的家", 429);
}

export const FREE_LIMITS = { rows_written: 100_000, rows_read: 5_000_000 };

export async function usage(db: Db, env: Env, now: number) {
  const day = new Date(now * 1000).toISOString().slice(0, 10);
  const u = await db.first<Record<string, number>>(`SELECT * FROM usage_day WHERE day = ?`, day);
  const n = await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM house`);
  const read = u?.rows_read ?? 0, written = u?.rows_written ?? 0;
  return {
    day_utc: day, rows_read: read, rows_written: written, new_houses: u?.new_houses ?? 0, houses: n!.n,
    free_limits: FREE_LIMITS,
    ratio: Math.max(read / FREE_LIMITS.rows_read, written / FREE_LIMITS.rows_written),
    trial_days: Number(env.TRIAL_DAYS || 0),
  };
}

/** 「加到主畫面」用的 manifest：每個家一份，從主畫面打開就直接是這個家 */
export function manifest(h: House) {
  const start = `/h/${h.token}`;
  const body = {
    id: start, name: h.name, short_name: h.name.slice(0, 12), start_url: start, scope: start, display: "standalone",
    background_color: "#f3f5f8", theme_color: "#2b5bd7",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/manifest+json; charset=utf-8", "cache-control": "no-cache" } });
}
