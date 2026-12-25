// 髒亂回報：髒亂就是多出來的家事，只扣一次。
//
//   多出來的分數 = k × 涵蓋那個空間的週期型家事一天的分數（沒有家事涵蓋的地方：用第二層的拉桿估，k 就是分數）
//   錢 = 分數 × 回報那天的每分價（第一層的價）；造成的人一起付（幾個人就平分），收拾的人拿，同一個價
//   還沒人收：跟其他沒人做的家事一樣，錢先放在基金
//
// 誰能收：回報後 1 小時內只有造成的人；他可以按「我來收」訂一個收好的時間（最晚到回報後第一個凌晨 4 點）。
// k 怎麼定：全家匿名填、取中間值；回報的人估的就是他自己那一票，沒填的人不算。
// 期限：被勾到的人都打開 App 看到之後 48 小時，最多等 7 天；大家都填完就提早結束。
// 「不是我」：造成的人在同一個投票裡提出，其他人過半數同意才拿掉他；全部拿掉 = 這筆取消。
// 計算規則是這檔前半的純函式；後半讀寫資料庫。

import { Db, fail } from "./db.ts";
import * as T from "./trade.ts";
import { note as notify } from "./notice.ts";
import * as L from "./ledger.ts";
import type { Me } from "./auth.ts";
import type { HouseRow } from "./books.ts";
import { type PhotoIn, livingOn, median } from "./rules.ts";
import { addDays, dayOf, epoch, parts } from "./time.ts";

export const RESERVE = 3600;              // 回報後這段時間只有造成的人能收
export const VOTE_WINDOW = T.TALK_WINDOW, VOTE_MAX = T.UNSEEN_WINDOW;   // 看到以後 48 小時、最多 7 天
export const MAX_DAYS = 60, MAX_POINTS = 100;

// ---------------------------------------------------------------- 純函式

export const halfStep = (x: number) => Number.isFinite(x) && Math.abs(x * 2 - Math.round(x * 2)) < 1e-9;

/** 「我來收」最晚到哪：回報後第一個凌晨 4 點（家的時區）；離回報不到 1 小時就以 1 小時為準 */
export function reserveCap(tz: string, reportedAt: number) {
  let day = dayOf(tz, reportedAt);
  if (parts(tz, reportedAt).hh >= 4) day = addDays(day, 1);
  const [y, m, d] = day.split("-").map(Number);
  return Math.max(epoch(tz, y, m, d, 4), reportedAt + RESERVE);
}

/** 「HH:MM」→ 現在之後第一次到這個時間（家的時區） */
export function nextClock(tz: string, now: number, hhmm: string): number | null {
  const mt = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!mt) return null;
  for (const day of [dayOf(tz, now), addDays(dayOf(tz, now), 1)]) {
    const [y, m, d] = day.split("-").map(Number);
    const t = epoch(tz, y, m, d, Number(mt[1]), Number(mt[2]));
    if (t > now) return t;
  }
  return null;
}

export type Ballot = { voter: number; k: number };
export type Clear = { causer: number; voter: number; agree: boolean };

/** 投票結果：有填的人取中間值，沒填的不算（回報的人的 k 在回報時就記成他那一票）；「不是我」要其他人過半數同意才拿掉 */
export function outcome(k: number, eligible: number[], votes: Ballot[], disputed: number[], clears: Clear[]) {
  const filled = votes.filter((v) => eligible.includes(v.voter)).map((v) => v.k);
  const answers = filled.length ? filled : [k];
  const removed = disputed.filter((c) => {
    const others = eligible.filter((x) => x !== c);
    const yes = clears.filter((x) => x.causer === c && x.agree && others.includes(x.voter)).length;
    return others.length > 0 && yes * 2 > others.length;
  });
  return { k: Math.round(median(answers) * 100) / 100, removed };
}

/** 大家都填完了（有人說「不是我」的話，其他人也都回答了）就不用等到期限 */
export function complete(eligible: number[], votes: Ballot[], disputed: number[], clears: Clear[]) {
  return eligible.length > 0 && eligible.every((v) => votes.some((b) => b.voter === v)
    && disputed.every((c) => c === v || clears.some((x) => x.causer === c && x.voter === v)));
}

/** 造成的人怎麼分這筆錢：平分，整數元，加起來剛好是 money */
export function split(money: number, causers: number[]) {
  return L.roundAll(new Map(causers.map((id) => [id, money / causers.length])));
}

// ---------------------------------------------------------------- 讀

type Causer = { id: number; disputed: number; removed: number; seen: number };
export type Row = {
  mess_id: number; house_id: number; chore_type_id: number | null; place: string | null; reporter_id: number; day: string;
  reported_at: number; unit: number; k: number; k_final: number | null; vote_deadline: number | null; reserve_until: number;
  reserved: number; cleaner_id: number | null; cleaned_at: number | null; clean_done_id: number | null; note: string | null;
  voided_at: number | null; money: number | null; owe_settled_in: number | null; clean_settled_in: number | null;
  withs: number[];   // 做整件家事時順便收的：確認過一起做的人（錢也平分）
  causers: Causer[]; votes: Ballot[]; clears: Clear[]; eligible: number[]; photos: { id: number; kind: string }[];
};

const SELECT = `SELECT m.*,
  (SELECT json_group_array(json_object('id', c.member_id, 'disputed', c.disputed_at IS NOT NULL, 'removed', c.removed, 'seen', c.seen_at IS NOT NULL))
     FROM mess_causer c WHERE c.mess_id = m.mess_id) AS causers,
  (SELECT json_group_array(w.member_id) FROM chore_done_with w WHERE w.done_id = m.clean_done_id AND w.state = 'yes') AS withs,
  (SELECT json_group_array(json_object('voter', v.voter_id, 'k', v.k)) FROM mess_vote v WHERE v.mess_id = m.mess_id) AS votes,
  (SELECT json_group_array(json_object('causer', x.causer_id, 'voter', x.voter_id, 'agree', x.agree)) FROM mess_clear x WHERE x.mess_id = m.mess_id) AS clears,
  (SELECT json_group_array(e.member_id) FROM member e WHERE e.house_id = m.house_id AND e.move_in <= m.day
     AND (e.move_out IS NULL OR e.move_out > m.day)) AS eligible,
  (SELECT json_group_array(json_object('id', p.photo_id, 'kind', p.kind)) FROM (SELECT photo_id, kind FROM mess_photo
     WHERE mess_id = m.mess_id ORDER BY photo_id) p) AS photos
  FROM mess m`;

function parse(r: any): Row {
  const j = (s: string | null) => (s ? JSON.parse(s) : []);
  return { ...r, withs: j(r.withs), causers: j(r.causers), votes: j(r.votes), eligible: j(r.eligible), photos: j(r.photos),
    clears: j(r.clears).map((x: any) => ({ ...x, agree: !!x.agree })) };
}

async function one(db: Db, h: HouseRow, id: number) {
  const r = await db.first(`${SELECT} WHERE m.mess_id = ? AND m.house_id = ?`, id, h.house_id);
  if (!r) fail(51408, "找不到這筆髒亂");
  return parse(r);
}

const active = (m: Row) => m.causers.filter((c) => !c.removed).map((c) => c.id);
const cleaners = (m: Row) => [m.cleaner_id!, ...m.withs];
const disputed = (m: Row) => m.causers.filter((c) => c.disputed && !c.removed).map((c) => c.id);

// ---------------------------------------------------------------- 回報

export type MessIn = { chore_type_id?: unknown; place?: unknown; causers?: unknown; k?: unknown;
  minutes?: unknown; difficulty?: unknown; reluctance?: unknown; note?: unknown; photos: PhotoIn[] };

/** 量：有家事涵蓋的填天數（半天為單位）；沒有的用拉桿算分數 */
function amount(isChore: boolean, b: MessIn) {
  if (isChore) {
    const k = Number(b.k);
    if (!halfStep(k) || k < 0.5 || k > MAX_DAYS) fail(51406, "髒亂的量要是 0.5 到 60 天（以半天為單位）");
    return k;
  }
  const m = Number(b.minutes), df = Number(b.difficulty), r = Number(b.reluctance);
  if (!T.validSliders(m, df, r)) fail(51301, "拉桿的值不對");
  return T.points(m, df, r);
}

/** need = false：這個網站關掉照片上傳，不用附也不能附（index.ts 先擋） */
function photoCheck(photos: PhotoIn[], what: "before" | "after", need: boolean) {
  if (!photos.length && need) fail(what === "before" ? 51403 : 51417, what === "before" ? "回報要附照片" : "收好要拍一張「後」的照片");
  if (photos.length > 2) fail(51404, "一次最多 2 張照片");
}

/** 回報（或補拍）的人估的量就是他自己的那一票 */
const ownVote = (db: Db, id: number, me: Me, k: number, now: number) =>
  db.prep(`INSERT INTO mess_vote (mess_id, voter_id, k, at) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM mess m JOIN member e ON e.member_id = ?
    WHERE m.mess_id = ? AND e.move_in <= m.day)`, id, me.member_id, k, now, me.member_id, id);

const photoStmts = (db: Db, id: number, photos: PhotoIn[], kind: "before" | "after") =>
  photos.map((ph) => db.prep(`INSERT INTO mess_photo (mess_id, kind, width, height, bytes, full, thumb) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    id, kind, ph.width, ph.height, ph.full.length, ph.full, ph.thumb));

export async function report(db: Db, h: HouseRow, me: Me, b: MessIn, now: number, needPhotos = true) {
  const today = dayOf(h.tz, now);
  const living = await livingOn(db, h, today);
  const causers = Array.isArray(b.causers) ? [...new Set((b.causers as unknown[]).map(Number))] : [];
  // 不知道是誰的不能回報：收拾的人登記涵蓋它的週期型家事，或第二層「幫全家做」
  if (!causers.length) fail(51401, "要勾是誰造成的；不知道是誰的不能回報");
  if (causers.some((x) => !living.includes(x))) fail(51402, "勾的人要是現在住在這個家的室友");
  const note = typeof b.note === "string" && b.note.trim() ? b.note.trim() : null;
  if (note && note.length > 200) fail(50106, "備註最多 200 字");
  photoCheck(b.photos, "before", needPhotos);
  let choreId: number | null = null, place: string | null = null, unit = 1;
  const isChore = b.chore_type_id != null && b.chore_type_id !== "";
  if (isChore) {
    choreId = Number(b.chore_type_id);
    const c = await db.first<{ kind: string; full_points: number; interval_days: number; active_from: number; active_to: number | null }>(
      `SELECT kind, full_points, interval_days, active_from, active_to FROM chore_type WHERE chore_type_id = ? AND house_id = ?`, choreId, h.house_id);
    if (!c) fail(50101, "找不到這件家事");
    if (c!.kind !== "periodic") fail(51405, "髒亂要記在週期型的家事上；洗碗這類按次型的，收拾的人登記成幫人做的事");
    if (c!.active_from > now || (c!.active_to != null && c!.active_to <= now)) fail(50103, "這件家事那時候沒有啟用");
    unit = c!.full_points / c!.interval_days;
  } else {
    place = typeof b.place === "string" ? b.place.trim() : "";
    if (!place || place.length > 60) fail(51407, "要寫髒亂在哪裡（最多 60 字）");
  }
  const k = amount(isChore, b);
  // 被勾到的人還沒看到：最多等 7 天；都看到了（或只勾自己）就 48 小時
  const until = now + (causers.every((x) => x === me.member_id) ? VOTE_WINDOW : VOTE_MAX);
  const r = await db.first<{ mess_id: number }>(
    `INSERT INTO mess (house_id, chore_type_id, place, reporter_id, day, reported_at, unit, k, vote_deadline, reserve_until, note)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM mess WHERE house_id = ? AND reporter_id = ? AND chore_type_id IS ? AND place IS ? AND k = ? AND note IS ? AND reported_at > ?) RETURNING mess_id`,
    h.house_id, choreId, place, me.member_id, today, now, unit, k, until, now + RESERVE, note, h.house_id, me.member_id, choreId, place, k, note, now - 10);
  if (!r) fail(51426, "你剛剛已經回報過這筆了");   // 連按：10 秒內一模一樣的只算一筆
  const id = r!.mess_id;
  try {
    await db.batch([
      ...causers.map((c) => db.prep(`INSERT INTO mess_causer (mess_id, member_id, seen_at) VALUES (?, ?, ?)`, id, c, c === me.member_id ? now : null)),
      ownVote(db, id, me, k, now),
      ...causers.filter((c) => c !== me.member_id).map((c) => notify(db, h.house_id, "mess", now, { to: c, by: me.member_id, data: { mess_id: id } })),
      ...photoStmts(db, id, b.photos, "before"),
    ]);
  } catch (e) {
    await db.batch([db.prep(`DELETE FROM mess_causer WHERE mess_id = ?`, id), db.prep(`DELETE FROM mess_vote WHERE mess_id = ?`, id), db.prep(`DELETE FROM mess_photo WHERE mess_id = ?`, id),
      db.prep(`DELETE FROM mess WHERE mess_id = ?`, id)]);
    throw e;
  }
  return { mess_id: id, k, unit, points: Math.round(k * unit * 100) / 100, reserve_until: now + RESERVE };
}

// ---------------------------------------------------------------- 收

/** 本人優先收：1 小時內（或他自己訂的時間前）只有造成的人能收 */
export async function reserve(db: Db, h: HouseRow, me: Me, id: number, at: unknown, now: number) {
  const m = await one(db, h, id);
  if (m.voided_at != null || m.cleaned_at != null) fail(51412, "這筆已經收好了或取消了");
  if (!active(m).includes(me.member_id)) fail(51413, "只有造成的人能按「我來收」");
  if (m.reserved) fail(51414, "已經按過「我來收」了");
  if (now >= m.reported_at + RESERVE) fail(51415, "回報超過 1 小時了，現在誰都能收");
  const until = nextClock(h.tz, now, String(at ?? ""));
  if (until == null || until > reserveCap(h.tz, m.reported_at)) fail(51416, "「我來收」最晚只能訂到今晚的凌晨 4 點（回報後第一個凌晨 4 點）；要更晚收的話，先讓大家知道，時間過了誰都能收");
  // 訂得比 1 小時還早也不會縮短本人優先的時間：按「我來收」不該讓自己吃虧
  const end = Math.max(until!, m.reported_at + RESERVE);
  await db.run(`UPDATE mess SET reserve_until = ?, reserved = 1 WHERE mess_id = ? AND reserved = 0`, end, id);
  return { ok: true, reserve_until: end };
}

/** 能不能收：沒取消、還沒收、大家不是覺得根本沒多出來；造成的人自己收的時間內只有他們能收 */
export function checkClean(m: Row, who: number, now: number) {
  if (m.voided_at != null || m.cleaned_at != null) fail(51412, "這筆已經收好了或取消了");
  if (m.k_final === 0) fail(51418, "大家覺得沒有多出來的工作，不用收");
  if (now < m.reserve_until && !active(m).includes(who)) fail(51419, "現在還是造成的人自己收的時間");
}

export async function clean(db: Db, h: HouseRow, me: Me, id: number, photos: PhotoIn[], now: number, needPhotos = true) {
  const m = await one(db, h, id);
  checkClean(m, me.member_id, now);
  photoCheck(photos, "after", needPhotos);
  const r = await db.run(`UPDATE mess SET cleaner_id = ?, cleaned_at = ? WHERE mess_id = ? AND cleaner_id IS NULL`, me.member_id, now, id);
  if (!r.meta.changes) fail(51412, "這筆已經收好了或取消了");   // 兩個人同時按：先寫進去的算
  if (photos.length) try { await db.batch(photoStmts(db, id, photos, "after")); } catch (e) {
    await db.run(`UPDATE mess SET cleaner_id = NULL, cleaned_at = NULL WHERE mess_id = ? AND cleaner_id = ?`, id, me.member_id);
    throw e;
  }
  return { ok: true, points: Math.round((m.k_final ?? m.k) * m.unit * 100) / 100 };
}

/** 做整件家事時順便收的（completeChore 用）：先檢查，登記寫進去後再標記 */
export async function forChore(db: Db, h: HouseRow, choreId: number, who: number, ids: unknown, now: number) {
  if (ids == null) return [];
  if (!Array.isArray(ids)) fail(40000, "資料格式不對");
  const list = [...new Set((ids as unknown[]).map(Number))];
  if (!list.length) return [];
  const rows = (await db.all(`${SELECT} WHERE m.house_id = ? AND m.mess_id IN (SELECT value FROM json_each(?))`, h.house_id, JSON.stringify(list))).map(parse);
  if (rows.length !== list.length || rows.some((m) => m.chore_type_id !== choreId)) fail(51409, "勾的髒亂不是這件家事的");
  for (const m of rows) checkClean(m, who, now);
  return list;
}
export const markForChore = (db: Db, ids: number[], who: number, at: number, doneId: number) =>
  db.prep(`UPDATE mess SET cleaner_id = ?, cleaned_at = ?, clean_done_id = ? WHERE mess_id IN (SELECT value FROM json_each(?)) AND cleaner_id IS NULL`,
    who, at, doneId, JSON.stringify(ids));

// ---------------------------------------------------------------- k 的投票、不是我、補拍

function closeStmts(db: Db, m: Row, now: number) {
  const o = outcome(m.k, m.eligible, m.votes, disputed(m), m.clears);
  const left = active(m).filter((x) => !o.removed.includes(x));
  return { k: o.k, removed: o.removed, voided: !left.length, stmts: [
    db.prep(`UPDATE mess SET k_final = ?, vote_deadline = NULL, voided_at = ? WHERE mess_id = ? AND vote_deadline IS NOT NULL`,
      o.k, left.length ? null : now, m.mess_id),
    db.prep(`UPDATE mess_causer SET removed = 1 WHERE mess_id = ? AND member_id IN (SELECT value FROM json_each(?))`, m.mess_id, JSON.stringify(o.removed)),
  ] };
}

export async function vote(db: Db, h: HouseRow, me: Me, id: number, b: any, now: number) {
  const m = await one(db, h, id);
  if (m.vote_deadline == null || m.vote_deadline <= now) fail(51420, "這筆的投票已經結束了");
  if (!m.eligible.includes(me.member_id)) fail(51421, "回報那天住在這裡的人才能填");
  const k = Number(b?.k);
  if (!halfStep(k) || k < 0 || k > (m.chore_type_id ? MAX_DAYS : MAX_POINTS)) fail(51422, "填的量不對");
  const clear = b?.clear && typeof b.clear === "object" ? b.clear as Record<string, unknown> : {};
  const ds = disputed(m).filter((c) => c !== me.member_id);
  const stmts = [db.prep(`INSERT INTO mess_vote (mess_id, voter_id, k, at) VALUES (?, ?, ?, ?)
    ON CONFLICT (mess_id, voter_id) DO UPDATE SET k = excluded.k, at = excluded.at`, id, me.member_id, k, now)];
  m.votes = [...m.votes.filter((v) => v.voter !== me.member_id), { voter: me.member_id, k }];
  for (const c of ds) {
    if (clear[String(c)] == null) continue;
    const agree = clear[String(c)] === true;
    stmts.push(db.prep(`INSERT INTO mess_clear (mess_id, causer_id, voter_id, agree, at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (mess_id, causer_id, voter_id) DO UPDATE SET agree = excluded.agree, at = excluded.at`, id, c, me.member_id, agree ? 1 : 0, now));
    m.clears = [...m.clears.filter((x) => !(x.causer === c && x.voter === me.member_id)), { causer: c, voter: me.member_id, agree }];
  }
  let closed: ReturnType<typeof closeStmts> | null = null;
  if (complete(m.eligible, m.votes, disputed(m), m.clears)) { closed = closeStmts(db, m, now); stmts.push(...closed.stmts); }
  await db.batch(stmts);
  return { ok: true, closed: closed ? { k: closed.k, removed: closed.removed, voided: closed.voided } : null };
}

/** 造成的人說「不是我」：在同一個投票裡請其他人表示意見 */
export async function dispute(db: Db, h: HouseRow, me: Me, id: number, now: number) {
  const m = await one(db, h, id);
  if (!active(m).includes(me.member_id)) fail(51424, "只有被勾到的人能說不是自己");
  if (m.vote_deadline == null || m.vote_deadline <= now) fail(51420, "這筆的投票已經結束了");
  await db.run(`UPDATE mess_causer SET disputed_at = ? WHERE mess_id = ? AND member_id = ? AND disputed_at IS NULL`, now, id, me.member_id);
  return { ok: true };
}

/** 越來越髒：補拍、調高 k，投票重新開始（只多記差額：還沒結算前，整筆照新的結果算） */
export async function raise(db: Db, h: HouseRow, me: Me, id: number, b: MessIn, now: number, needPhotos = true) {
  const m = await one(db, h, id);
  if (m.voided_at != null || m.cleaned_at != null) fail(51412, "這筆已經收好了或取消了");
  if (m.owe_settled_in != null) fail(51425, "這筆上一期已經結算了；變得更髒就另外回報一筆");
  photoCheck(b.photos, "before", needPhotos);
  const k = amount(m.chore_type_id != null, b);
  if (k <= Math.max(m.k, m.k_final ?? 0)) fail(51423, "補拍要比現在的量多");
  const others = active(m).some((x) => x !== me.member_id);
  await db.batch([
    db.prep(`UPDATE mess SET k = ?, k_final = NULL, vote_deadline = ? WHERE mess_id = ?`, k, now + (others ? VOTE_MAX : VOTE_WINDOW), id),
    db.prep(`UPDATE mess_causer SET seen_at = CASE WHEN member_id = ? THEN ? END WHERE mess_id = ?`, me.member_id, now, id),
    db.prep(`DELETE FROM mess_vote WHERE mess_id = ?`, id),
    ownVote(db, id, me, k, now),
    db.prep(`DELETE FROM mess_clear WHERE mess_id = ?`, id),
    ...photoStmts(db, id, b.photos, "before"),
  ]);
  return { ok: true, k };
}

/** 他打開 App 看到了：被勾到的人都看到以後，投票最多再等 48 小時。重複執行沒有影響 */
export const seenStmts = (db: Db, h: HouseRow, mid: number, now: number) => [
  db.prep(`UPDATE mess_causer SET seen_at = ? WHERE member_id = ? AND seen_at IS NULL
    AND mess_id IN (SELECT mess_id FROM mess WHERE house_id = ? AND vote_deadline IS NOT NULL)`, now, mid, h.house_id),
  db.prep(`UPDATE mess SET vote_deadline = ? WHERE house_id = ? AND vote_deadline > ?
    AND NOT EXISTS (SELECT 1 FROM mess_causer c WHERE c.mess_id = mess.mess_id AND c.removed = 0 AND c.seen_at IS NULL)`,
    now + VOTE_WINDOW, h.house_id, now + VOTE_WINDOW),
];

/** 投票時間到了的，算出結果（打開網頁、結算前都會做）：一個查詢；有到期的才多一次寫入 */
export async function due(db: Db, h: HouseRow, now: number) {
  const rows = (await db.all(`${SELECT} WHERE m.house_id = ? AND m.vote_deadline IS NOT NULL AND m.vote_deadline <= ? LIMIT 50`, h.house_id, now)).map(parse);
  if (!rows.length) return 0;
  await db.batch(rows.flatMap((m) => closeStmts(db, m, now).stmts));
  return rows.length;
}

// ---------------------------------------------------------------- 結算

export type Item = { mess: number; what: string; role: "caused" | "cleaned" | "refund"; money: number };

/**
 * 這次結算要併進來的髒亂：
 *   造成的那邊：k 定下來、回報那天在這期結束前 → 造成的人 +錢（平分）
 *   收拾的那邊：收好的那天在這期結束前、造成的那邊已經算過（或這次一起算）→ 收拾的人 −錢
 *   退回：家事停用（或家解散）時還沒人收的，造成的人付過的錢退回去
 * 投票還沒結束的等下一次。回傳每個人的錢、明細、要寫回資料庫的，以及結算後基金裡還留著多少髒亂的錢。
 */
export async function openRows(db: Db, h: HouseRow) {
  return (await db.all(`${SELECT} WHERE m.house_id = ? AND m.voided_at IS NULL AND m.clean_settled_in IS NULL`, h.house_id)).map(parse);
}
/** 投票還沒結束的髒亂在哪些家事上：那件家事停用後要等投票結束才退基金 */
export const pendingChores = (rows: Row[]) => new Set(rows.filter((m) => m.k_final == null && m.chore_type_id != null).map((m) => m.chore_type_id!));

export function forSettle(rows: Row[], tz: string, end: string, priceAt: (day: string) => number | null,
  refundChores: Set<number>, dissolving: boolean, names: (choreId: number | null, place: string | null) => string,
  doneOpen: (doneId: number) => boolean = () => false) {   // 順便收的那筆家事還沒定案：等它，誰一起做才確定
  const sum = new Map<number, number>(), refund = new Map<number, number>();
  const items = new Map<number, Item[]>();
  const add = (map: Map<number, number>, id: number, x: number, it: Item) => {
    map.set(id, (map.get(id) ?? 0) + x);
    (items.get(id) ?? items.set(id, []).get(id)!).push(it);
  };
  const owe: { id: number; money: number }[] = [], cleaned: number[] = [], voided: number[] = [];
  let fund = 0;
  for (const m of rows) {
    if (m.k_final == null) continue;   // 投票還沒結束
    const what = names(m.chore_type_id, m.place);
    let money = m.money;
    if (m.owe_settled_in == null) {
      if (m.day >= end) continue;
      money = Math.round(m.k_final * m.unit * (priceAt(m.day) ?? 0));
      owe.push({ id: m.mess_id, money });
      for (const [id, x] of split(money, active(m))) if (x) add(sum, id, x, { mess: m.mess_id, what, role: "caused", money: x });
    }
    if (money === 0) { cleaned.push(m.mess_id); continue; }   // 沒有多出來的工作：兩邊都結束
    const cleanDay = m.cleaned_at != null ? dayOf(tz, m.cleaned_at) : null;
    if (cleanDay != null && cleanDay < end && !(m.clean_done_id != null && doneOpen(m.clean_done_id))) {
      cleaned.push(m.mess_id);
      for (const [id, x] of split(money!, cleaners(m))) if (x) add(sum, id, -x, { mess: m.mess_id, what, role: "cleaned", money: -x });
    } else if (cleanDay == null && ((m.chore_type_id != null && refundChores.has(m.chore_type_id)) || (m.chore_type_id == null && dissolving))) {
      // 再也不會有人收了：造成的人付的錢從基金退回去
      voided.push(m.mess_id);
      for (const [id, x] of split(money!, active(m))) if (x) add(refund, id, x, { mess: m.mess_id, what, role: "refund", money: -x });
    } else fund += money!;
  }
  return { sum, refund, items, owe, cleaned, voided, fund };
}

export function markSettled(db: Db, h: HouseRow, pid: number, r: ReturnType<typeof forSettle>, now: number) {
  return [
    db.prep(`UPDATE mess SET money = (SELECT json_extract(x.value, '$.money') FROM json_each(?) x WHERE json_extract(x.value, '$.id') = mess.mess_id),
      owe_settled_in = ? WHERE mess_id IN (SELECT json_extract(value, '$.id') FROM json_each(?))`, JSON.stringify(r.owe), pid, JSON.stringify(r.owe)),
    db.prep(`UPDATE mess SET clean_settled_in = ? WHERE mess_id IN (SELECT value FROM json_each(?))`, pid, JSON.stringify(r.cleaned)),
    db.prep(`UPDATE mess SET voided_at = ? WHERE mess_id IN (SELECT value FROM json_each(?))`, now, JSON.stringify(r.voided)),
    // 照片只是證明：兩邊都結算完（或取消了）就刪
    db.prep(`DELETE FROM mess_photo WHERE mess_id IN (SELECT mess_id FROM mess WHERE house_id = ? AND (clean_settled_in IS NOT NULL OR voided_at IS NOT NULL))`, h.house_id),
  ];
}

// ---------------------------------------------------------------- 給畫面看

/** 最近的髒亂（還沒結束的全部，加上 14 天內的）；投票時間到了的順便出結果（平常只要一個查詢） */
export async function list(db: Db, h: HouseRow, now: number): Promise<Row[]> {
  const rows = await listOnly(db, h, now);
  const due = rows.filter((m) => m.vote_deadline != null && m.vote_deadline <= now);
  if (!due.length) return rows;
  await db.batch(due.flatMap((m) => closeStmts(db, m, now).stmts));
  return listOnly(db, h, now);
}
async function listOnly(db: Db, h: HouseRow, now: number) {
  return (await db.all(`${SELECT} WHERE m.house_id = ? AND ((m.voided_at IS NULL AND m.clean_settled_in IS NULL) OR m.reported_at > ?)
    ORDER BY m.reported_at DESC LIMIT 100`, h.house_id, now - 14 * 86400)).map(parse);
}

/**
 * 這期到目前為止：每個人的髒亂試算（投票還沒結束的照回報的 k），以及還沒人收的錢（在基金裡）
 */
export function live(rows: Row[], tz: string, priceAt: (day: string) => number | null) {
  const net = new Map<number, number>();
  let fund = 0;
  const value = new Map<number, number>();
  for (const m of rows) {
    if (m.voided_at != null || m.clean_settled_in != null) continue;
    const money = m.money ?? Math.round((m.k_final ?? m.k) * m.unit * (priceAt(m.day) ?? 0));
    value.set(m.mess_id, money);
    if (m.owe_settled_in == null) for (const [id, x] of split(money, active(m))) net.set(id, (net.get(id) ?? 0) + x);
    if (m.cleaned_at != null) for (const [id, x] of split(money, cleaners(m))) net.set(id, (net.get(id) ?? 0) - x);
    else fund += money;
  }
  return { net, fund, value };
}

export function view(m: Row, tz: string, ts: (t: number | null) => string | null, money: number | null) {
  return {
    mess_id: m.mess_id, chore_type_id: m.chore_type_id, place: m.place, reporter_id: m.reporter_id, day: m.day,
    reported_at: ts(m.reported_at), unit: m.unit, k: m.k, k_final: m.k_final, points: Math.round((m.k_final ?? m.k) * m.unit * 100) / 100,
    vote_deadline: ts(m.vote_deadline), voted: m.votes.length, eligible: m.eligible,
    reserve_until: ts(m.reserve_until), reserved: !!m.reserved, open_until: ts(m.reported_at + RESERVE), cap: ts(reserveCap(tz, m.reported_at)),
    cleaner_id: m.cleaner_id, cleaned_at: ts(m.cleaned_at), clean_done_id: m.clean_done_id, note: m.note,
    voided: m.voided_at != null, settled: m.clean_settled_in != null, owe_settled: m.owe_settled_in != null,
    causers: m.causers.map((c) => ({ id: c.id, disputed: !!c.disputed, removed: !!c.removed, seen: !!c.seen })),
    photos: m.photos, money,
  };
}

/** 自己填了什麼（只給本人看） */
export async function mine(db: Db, h: HouseRow, mid: number) {
  const votes = await db.all<{ mess_id: number; k: number }>(`SELECT v.mess_id, v.k FROM mess_vote v JOIN mess m ON m.mess_id = v.mess_id
    WHERE v.voter_id = ? AND m.house_id = ? AND m.vote_deadline IS NOT NULL`, mid, h.house_id);
  const clears = await db.all<{ mess_id: number; causer_id: number; agree: number }>(`SELECT x.mess_id, x.causer_id, x.agree FROM mess_clear x
    JOIN mess m ON m.mess_id = x.mess_id WHERE x.voter_id = ? AND m.house_id = ? AND m.vote_deadline IS NOT NULL`, mid, h.house_id);
  return { votes, clears: clears.map((c) => ({ ...c, agree: !!c.agree })) };
}

export async function image(db: Db, h: HouseRow, messId: number, photoId: number, size: "full" | "thumb") {
  const col = size === "thumb" ? "thumb" : "full";
  const r = await db.first<{ img: ArrayBuffer | number[] }>(`SELECT p.${col} AS img FROM mess_photo p JOIN mess m ON m.mess_id = p.mess_id
    WHERE p.photo_id = ? AND p.mess_id = ? AND m.house_id = ?`, photoId, messId, h.house_id);
  if (!r) fail(51108, "找不到這張照片", 404);
  const img = r!.img;
  return img instanceof ArrayBuffer ? new Uint8Array(img) : new Uint8Array(img as any);
}
