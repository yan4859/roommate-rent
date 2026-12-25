// 住戶的日常：不在家、客人過夜、搬走告知和通知期、代收人交接、帳單標記付款。

import { Db, fail } from "./db.ts";
import * as B from "./books.ts";
import * as J from "./jobs.ts";
import * as M from "./mess.ts";
import type { Me } from "./auth.ts";
import { addDays, dayOf, isDay } from "./time.ts";

type HouseRow = B.HouseRow;

async function periodsOf(db: Db, h: HouseRow) {
  return db.all<{ start_day: string; end_day: string; settled_at: number | null }>(
    `SELECT start_day, end_day, settled_at FROM period WHERE house_id = ?`, h.house_id);
}

async function living(db: Db, h: HouseRow, id: number, day: string) {
  return db.first<{ member_id: number; name: string }>(`SELECT member_id, name FROM member WHERE member_id = ? AND house_id = ?
    AND move_in <= ? AND (move_out IS NULL OR move_out > ?)`, id, h.house_id, day, day);
}

// ---------------------------------------------------------------- 不在家

/** 本人登記某天整天不在家（那天完全沒回來）；可以事前或事後補，結算前都能改 */
export async function setAbsence(db: Db, h: HouseRow, me: Me, body: any, now: number) {
  const days: string[] = Array.isArray(body?.days) ? body.days : [body?.day];
  if (!days.length || days.length > 62 || !days.every(isDay)) fail(51201, "日期格式不對（一次最多 62 天）");
  const away = body?.away !== false;
  const today = dayOf(h.tz, now);
  const ps = await periodsOf(db, h);
  for (const d of days) {
    if (d > addDays(today, 365)) fail(51202, "最多登記一年以內的日子");
    if (h.ledger_from && d < h.ledger_from) fail(51203, "那天在帳本開始之前");
    B.assertNotSettled(ps, d);
    if (!(await living(db, h, me.member_id, d))) fail(51204, "那天你不住在這個家");
  }
  if (away) {
    // 登記不在家的那天，不能登記自己做了家事（不然一個人在家也登記不在家、照樣領分數）
    // 清單外的事（第二層）沒有完成紀錄，一起查
    const since = Date.parse([...days].sort()[0] + "T00:00:00Z") / 1000 - 86400;
    const dd = await db.all<{ done_at: number }>(`SELECT d.done_at FROM chore_done d JOIN chore_type c ON c.chore_type_id = d.chore_type_id
      WHERE d.member_id = ? AND c.house_id = ? AND d.status <> 'rejected' AND d.done_at >= ?
      UNION ALL SELECT done_at FROM job WHERE doer_id = ? AND house_id = ? AND withdrawn_at IS NULL AND done_id IS NULL AND done_at >= ?
      UNION ALL SELECT cleaned_at FROM mess WHERE cleaner_id = ? AND house_id = ? AND clean_done_id IS NULL AND cleaned_at >= ?
      UNION ALL SELECT d.done_at FROM chore_done_with w JOIN chore_done d ON d.done_id = w.done_id
        WHERE w.member_id = ? AND w.state = 'yes' AND d.status <> 'rejected' AND d.done_at >= ?`,
      me.member_id, h.house_id, since, me.member_id, h.house_id, since, me.member_id, h.house_id, since, me.member_id, since);
    const doneDays = new Set(dd.map((x) => dayOf(h.tz, x.done_at)));
    const clash = days.find((d) => doneDays.has(d));
    if (clash) fail(51205, `${clash} 你有登記做家事，不能同一天登記不在家`);
    await db.run(`INSERT INTO absence (member_id, day, kind, created_at) SELECT ?, value, 'away', ? FROM json_each(?) WHERE 1
      ON CONFLICT (member_id, day) DO NOTHING`, me.member_id, now, JSON.stringify(days));
  } else {
    await db.run(`DELETE FROM absence WHERE member_id = ? AND kind = 'away' AND day IN (SELECT value FROM json_each(?))`, me.member_id, JSON.stringify(days));
  }
  return { ok: true };
}

// ---------------------------------------------------------------- 客人

/** 客人過夜：帶的人或任何住戶都能登記；別人替你登記的，你可以一鍵否認（紀錄大家看得到） */
export async function addGuest(db: Db, h: HouseRow, me: Me, body: any, now: number) {
  const host = Number(body?.host_id ?? me.member_id), day = String(body?.day ?? "");
  const count = Number(body?.count ?? 1);
  if (!isDay(day)) fail(51211, "日期格式不對");
  if (!Number.isInteger(count) || count < 1 || count > 10) fail(51212, "客人要是 1 到 10 位");
  if (h.ledger_from && day < h.ledger_from) fail(51203, "那天在帳本開始之前");
  B.assertNotSettled(await periodsOf(db, h), day);
  if (!(await living(db, h, host, day))) fail(51213, "帶客人的人那天要住在這個家");
  await db.run(`INSERT INTO guest (host_id, day, count, registered_by, created_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (host_id, day) DO UPDATE SET count = excluded.count, registered_by = excluded.registered_by, denied_at = NULL, created_at = excluded.created_at`,
    host, day, count, me.member_id, now);
  return { ok: true };
}

export async function removeGuest(db: Db, h: HouseRow, me: Me, guestId: number, now: number) {
  const g = await db.first<{ host_id: number; registered_by: number; day: string }>(`SELECT g.host_id, g.registered_by, g.day FROM guest g
    JOIN member m ON m.member_id = g.host_id WHERE g.guest_id = ? AND m.house_id = ?`, guestId, h.house_id);
  if (!g) fail(51214, "找不到這筆客人紀錄");
  B.assertNotSettled(await periodsOf(db, h), g!.day);
  if (g!.registered_by === me.member_id) {   // 自己登記的：直接刪掉
    await db.run(`DELETE FROM guest WHERE guest_id = ?`, guestId);
  } else if (g!.host_id === me.member_id) {  // 別人替我登記的：否認（留紀錄）
    await db.run(`UPDATE guest SET denied_at = ? WHERE guest_id = ?`, now, guestId);
  } else fail(51215, "只有登記的人或帶客人的人能改");
  return { ok: true };
}

/** 固定的客人（例如每週五、六）：本人設定 */
export async function setGuestRule(db: Db, h: HouseRow, me: Me, body: any, now: number) {
  const today = dayOf(h.tz, now);
  const weekdays: number[] = Array.isArray(body?.weekdays) ? body.weekdays.map(Number) : [];
  if (weekdays.some((w) => !Number.isInteger(w) || w < 0 || w > 6)) fail(51216, "星期要是 0（日）到 6（六）");
  const count = Number(body?.count ?? 1);
  if (!Number.isInteger(count) || count < 1 || count > 10) fail(51212, "客人要是 1 到 10 位");
  const from = addDays(today, 1);   // 從明天起：只影響改了以後的日子
  await db.batch([
    db.prep(`UPDATE guest_rule SET to_day = ? WHERE host_id = ? AND to_day IS NULL AND from_day < ?`, from, me.member_id, from),
    db.prep(`DELETE FROM guest_rule WHERE host_id = ? AND from_day >= ?`, me.member_id, from),
    db.prep(`INSERT INTO guest_rule (host_id, weekday, count, from_day) SELECT ?, value, ?, ? FROM json_each(?)`,
      me.member_id, count, from, JSON.stringify([...new Set(weekdays)])),
  ]);
  return { ok: true };
}

// ---------------------------------------------------------------- 搬走

/**
 * 搬走 = 本人告知：提出就生效，搬走日之前可以改或取消。
 * 通知期從告知那天算（預設 30 天）：這段期間他原本房間的租金照付，有新室友住進那間就停。
 * 把搬走日往前改，通知期從改的那天重算；往後改或取消，通知期照舊。
 */
export async function announceMoveOut(db: Db, h: HouseRow, me: Me, body: any, now: number) {
  const today = dayOf(h.tz, now);
  const cancel = body?.cancel === true;
  const m = await db.first<{ move_in: string; move_out: string | null; notice_day: string | null; notice_end: string | null; hold_room: number | null; room: number | null }>(
    `SELECT m.move_in, m.move_out, m.notice_day, m.notice_end, m.hold_room, s.space_id AS room FROM member m
     LEFT JOIN space s ON s.owner_id = m.member_id WHERE m.member_id = ? AND m.house_id = ?`, me.member_id, h.house_id);
  if (!m) fail(50301, "找不到這位室友");
  if (m!.move_out && m!.move_out <= today) fail(50302, "你已經搬走了");
  const owner = await db.first<{ owner_id: number; collector_id: number | null }>(`SELECT owner_id, collector_id FROM house WHERE house_id = ?`, h.house_id);
  if (cancel) {
    if (!m!.move_out) fail(51221, "你沒有要搬走");
    await db.run(`UPDATE member SET move_out = NULL, notice_day = NULL, notice_end = NULL, hold_room = NULL WHERE member_id = ?`, me.member_id);
    return { ok: true };
  }
  const day = String(body?.day ?? "");
  if (!isDay(day)) fail(50303, "搬走日格式不對");
  if (day <= today) fail(51222, "搬走日要在今天之後（今天還住著）");
  if (day <= m!.move_in) fail(50304, "搬走日要在入住日之後");
  if (owner!.owner_id === me.member_id) fail(50804, "主人搬走前要先把主人轉給別人");
  if (owner!.collector_id === me.member_id) fail(51223, "代收人搬走前要先把代收人轉給別人");
  const rs = await B.revs(db, h);
  const days = B.revAt(rs, today).notice_days;
  // 第一次告知、或往前改：通知期從今天起算；往後改：通知期不變（告知很遠再往前改躲不掉）
  const restart = !m!.move_out || day < m!.move_out;
  const noticeDay = restart ? today : m!.notice_day;
  const noticeEnd = restart ? B.noticeEnd(today, days) : m!.notice_end;
  await db.run(`UPDATE member SET move_out = ?, notice_day = ?, notice_end = ?, hold_room = ? WHERE member_id = ?`,
    day, noticeDay, noticeEnd, m!.room ?? m!.hold_room, me.member_id);
  return { ok: true, notice_end: noticeEnd };
}

/**
 * 「有話要說」：搬走別人擋不住，但可以留一句話（例如「冷氣遙控器記得留下」）。
 * 只在他告知之後、搬走之前可以留；全家都看得到（跟家裡其他資料一樣透明）
 */
export async function leaveNote(db: Db, h: HouseRow, me: Me, memberId: number, text: unknown, now: number) {
  const body = typeof text === "string" ? text.trim() : "";
  if (!body || body.length > 200) fail(51241, "留言要 1 到 200 字");
  if (memberId === me.member_id) fail(51242, "不能留言給自己");
  const m = await db.first<{ move_out: string | null }>(`SELECT move_out FROM member WHERE member_id = ? AND house_id = ?`, memberId, h.house_id);
  if (!m) fail(50301, "找不到這位室友");
  if (!m!.move_out || m!.move_out <= dayOf(h.tz, now)) fail(51243, "只能留言給已經告知、還沒搬走的室友");
  if ((await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM leave_note WHERE member_id = ? AND by_id = ?`, memberId, me.member_id))!.n >= 5)
    fail(51244, "給同一個人最多留 5 則");
  await db.run(`INSERT INTO leave_note (member_id, by_id, body, at) VALUES (?, ?, ?, ?)`, memberId, me.member_id, body, now);
  return { ok: true };
}

// ---------------------------------------------------------------- 代收人

/** 代收人交接：現任提出 → 下一位按「已收到」才算完成 */
export async function handOverCollector(db: Db, h: HouseRow, me: Me, body: any, now: number) {
  const cur = await db.first<{ collector_id: number | null; collector_next: number | null }>(
    `SELECT collector_id, collector_next FROM house WHERE house_id = ?`, h.house_id);
  const today = dayOf(h.tz, now);
  if (body?.accept === true) {
    if (cur!.collector_next !== me.member_id) fail(51231, "沒有要交接給你的代收人");
    await db.run(`UPDATE house SET collector_id = ?, collector_next = NULL WHERE house_id = ?`, me.member_id, h.house_id);
    return { ok: true };
  }
  if (cur!.collector_id !== me.member_id) fail(51232, "只有現在的代收人能交接");
  if (body?.to == null) { await db.run(`UPDATE house SET collector_next = NULL WHERE house_id = ?`, h.house_id); return { ok: true }; }
  const to = Number(body.to);
  const t = await db.first(`SELECT 1 AS x FROM member WHERE member_id = ? AND house_id = ? AND move_in <= ? AND move_out IS NULL`, to, h.house_id, today);
  if (!t || to === me.member_id) fail(51233, "要交接給還住著、沒有要搬走的室友");
  await db.run(`UPDATE house SET collector_next = ? WHERE house_id = ?`, to, h.house_id);
  return { ok: true };
}

// ---------------------------------------------------------------- 看到了

/** 他打開 App：等他回應的交易、勾到他的髒亂，從現在起最多再等 48 小時 */
export const seen = (db: Db, h: HouseRow, mid: number, now: number) =>
  db.batch([...J.seenStmts(db, h, mid, now), ...M.seenStmts(db, h, mid, now)]);

// ---------------------------------------------------------------- 帳單

/** 標記這期繳了（繳的人或代收人都能標）；負的帳單是代收人付他，也由兩人之一標 */
export async function markBill(db: Db, h: HouseRow, me: Me, periodId: number, memberId: number, method: string, now: number) {
  if (!["transfer", "cash", "treat"].includes(method)) fail(50604, "付款方式要是轉帳、現金或請客");
  const b = await db.first<{ paid_at: number | null }>(`SELECT b.paid_at FROM bill_line b JOIN period p ON p.period_id = b.period_id
    WHERE b.period_id = ? AND b.member_id = ? AND p.house_id = ?`, periodId, memberId, h.house_id);
  if (!b) fail(50601, "找不到這張帳單");
  if (b!.paid_at != null) fail(50602, "這張已經標記過了");
  const c = await db.first<{ collector_id: number | null }>(`SELECT collector_id FROM house WHERE house_id = ?`, h.house_id);
  if (me.member_id !== memberId && me.member_id !== c!.collector_id) fail(50603, "只有本人或代收人可以標記");
  await db.run(`UPDATE bill_line SET paid_at = ?, paid_method = ?, marked_by = ? WHERE period_id = ? AND member_id = ?`,
    now, method, me.member_id, periodId, memberId);
  return { ok: true };
}

/** 搬走的人一次結清：還沒標記的帳單全部標記，金額就是最後結算單上那一個數字 */
export async function markFinal(db: Db, h: HouseRow, me: Me, memberId: number, body: any, now: number) {
  const method = body?.method;
  if (!["transfer", "cash", "treat"].includes(method)) fail(50604, "付款方式要是轉帳、現金或請客");
  const c = await db.first<{ collector_id: number | null }>(`SELECT collector_id FROM house WHERE house_id = ?`, h.house_id);
  if (me.member_id !== memberId && me.member_id !== c!.collector_id) fail(50603, "只有本人或代收人可以標記");
  const rows = await db.all<Record<string, any>>(`SELECT b.period_id, b.total FROM bill_line b JOIN period p ON p.period_id = b.period_id
    WHERE p.house_id = ? AND b.member_id = ? AND b.paid_at IS NULL AND b.total <> 0`, h.house_id, memberId);
  if (!rows.length) fail(50605, "沒有還沒結清的帳單");
  // 按下去的那一刻，金額要跟他看到的一樣（中間又結算了一期就重新看）
  const total = rows.reduce((a, r) => a + r.total, 0);
  if (Number(body?.total) !== total) fail(50606, "金額剛剛變了，請重新看一次再標記");
  await db.run(`UPDATE bill_line SET paid_at = ?, paid_method = ?, marked_by = ? WHERE member_id = ? AND paid_at IS NULL
    AND period_id IN (SELECT value FROM json_each(?))`, now, method, me.member_id, memberId, JSON.stringify(rows.map((r) => r.period_id)));
  return { ok: true, total };
}
