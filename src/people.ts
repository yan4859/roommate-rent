// 住戶的日常：不在家、客人過夜、搬走告知和通知期、代收人交接、帳單標記付款。

import { Db, fail } from "./db.ts";
import * as B from "./books.ts";
import * as J from "./jobs.ts";
import * as M from "./mess.ts";
import { note } from "./notice.ts";
import * as G from "./govern.ts";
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
    const put = await db.run(`INSERT INTO absence (member_id, day, kind, created_at) SELECT ?, value, 'away', ? FROM json_each(?) WHERE 1
      ON CONFLICT (member_id, day) DO NOTHING`, me.member_id, now, JSON.stringify(days));
    // 事後才補的要讓大家知道：他該做的份會變少，別人的會變多
    const past = days.filter((d) => d < today).sort();
    if (past.length && put.meta.changes) await note(db, h.house_id, "away", now, { by: me.member_id, data: { from: past[0], until: past.at(-1), n: past.length } }).run();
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
 * 家主、代收人也一樣：到那天還沒有人接，系統自動轉給住最久的人（govern.ts due）。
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
  if (cancel) {
    if (!m!.move_out) fail(51221, "你沒有要搬走");
    await db.run(`UPDATE member SET move_out = NULL, notice_day = NULL, notice_end = NULL, hold_room = NULL, fixed_rent = NULL, fixed_from = NULL WHERE member_id = ?`, me.member_id);
    await B.syncEnd(db, h);
    return { ok: true };
  }
  const day = String(body?.day ?? "");
  if (!isDay(day)) fail(50303, "搬走日格式不對");
  if (day <= today) fail(51222, "搬走日要在今天之後（今天還住著）");
  if (day <= m!.move_in) fail(50304, "搬走日要在入住日之後");
  const rs = await B.revs(db, h);
  // 改動是靠過半通過、他反對或沒看到的：看到後 7 天內告知搬走，通知期和房租照舊的算（不然過半的人可以把他困住）
  const g = await db.first<{ days: number | null; rent: number | null; from: string | null }>(`SELECT MIN(notice_days) AS days, MIN(rent) AS rent, MIN(rent_from) AS "from"
    FROM rule_guard WHERE member_id = ? AND (until IS NULL OR until > ?)`, me.member_id, now);
  const cur = B.revAt(rs, today).notice_days, days = Math.min(cur, g?.days ?? cur);
  // 第一次告知、或往前改：通知期從今天起算；往後改：通知期不變（告知很遠再往前改躲不掉）
  const restart = !m!.move_out || day < m!.move_out;
  const noticeDay = restart ? today : m!.notice_day;
  const noticeEnd = restart ? B.noticeEnd(today, days) : m!.notice_end;
  await db.run(`UPDATE member SET move_out = ?, notice_day = ?, notice_end = ?, hold_room = ?, fixed_rent = COALESCE(?, fixed_rent), fixed_from = COALESCE(?, fixed_from) WHERE member_id = ?`,
    day, noticeDay, noticeEnd, m!.room ?? m!.hold_room, g?.rent ?? null, g?.from ?? null, me.member_id);
  await B.syncEnd(db, h);
  return { ok: true, notice_end: noticeEnd, kept: g?.days != null || g?.rent != null };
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
  await db.run(`INSERT INTO leave_note (member_id, by_id, body, at) SELECT ?1, ?2, ?3, ?4
    WHERE NOT EXISTS (SELECT 1 FROM leave_note WHERE member_id = ?1 AND by_id = ?2 AND body = ?3)`, memberId, me.member_id, body, now);   // 一模一樣的留一次就好（連按）
  return { ok: true };
}

// ---------------------------------------------------------------- 代收人

/** 代收人交接：現任提出 → 下一位按「已收到」才算完成 */
export async function handOverCollector(db: Db, h: HouseRow, me: Me, body: any, now: number) {
  const cur = await db.first<{ collector_id: number | null; collector_next: number | null }>(
    `SELECT collector_id, collector_next FROM house WHERE house_id = ?`, h.house_id);
  const today = dayOf(h.tz, now);
  if (body?.received === true) {   // 自動接手的代收人：收到前一位手上的基金了
    if (cur!.collector_id !== me.member_id) fail(51232, "只有現在的代收人能交接");
    await db.run(`UPDATE house SET fund_with = NULL WHERE house_id = ?`, h.house_id);
    return { ok: true };
  }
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
  await db.batch([db.prep(`UPDATE house SET collector_next = ? WHERE house_id = ?`, to, h.house_id), note(db, h.house_id, "handover", now, { to, by: me.member_id })]);
  return { ok: true };
}

// ---------------------------------------------------------------- 看到了

/** 他打開 App：等他回應的交易、勾到他的髒亂，從現在起最多再等 48 小時；提案的 7 天也從這時起算；有人說他失聯的自動取消 */
export const seen = (db: Db, h: HouseRow, mid: number, now: number) =>
  db.batch([...J.seenStmts(db, h, mid, now), ...M.seenStmts(db, h, mid, now), ...G.seenStmts(db, h, mid, now)]);
