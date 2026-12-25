// 規則：設定的版本、登記家事、一起做、匿名評分、使用量時數。
// SQLite（D1）沒有預存程序，所以這些規則寫在程式裡。
// 「已結算不能改」「付過的轉帳不能改」這類保護仍然放在資料庫的觸發程序（migrations/0001_init.sql）。

import { Db, fail } from "./db.ts";
import { addDays, dayOf, dayStart, monthStart } from "./time.ts";
import * as T from "./trade.ts";
import * as M from "./mess.ts";
import * as J from "./jobs.ts";

export type House = {
  house_id: number; token: string; name: string; total_rent: number; start_month: string; tz: string;
  presence_purged_before: string | null; created_at: number; last_active_at: number;
  via?: string | null;   // 從換掉的舊連結進來的：網址上那串
};

const round4 = (x: number) => Math.round(x * 1e4) / 1e4;
const firstDay = (month: string) => `${month}-01`;

export const startTs = (h: House) => monthStart(h.tz, h.start_month);

// ---------------------------------------------------------------- 設定

/** 某一天生效的設定（house_rev 裡 from_day ≤ 那天的最後一版） */
export async function settingOn(db: Db, h: House, day: string) {
  const s = await db.first<{ usage_enabled: number; floor_ratio: number; notice_days: number; period_day: number; total_rent: number; from_day: string }>(
    `SELECT * FROM house_rev WHERE house_id = ? AND from_day <= ? ORDER BY from_day DESC LIMIT 1`, h.house_id, day);
  return s ?? { usage_enabled: 0, floor_ratio: 0.1, notice_days: 30, period_day: 1, total_rent: (h as any).total_rent ?? 0, from_day: "1900-01-01" };
}

// ---------------------------------------------------------------- 家事

export const LEVELS = [0, 0.3, 0.7, 1];                      // 評分：0／沒做好 3 成／堪用 7 成／滿分
export const RATE_WINDOW = 48 * 3600;                         // 登記後 48 小時內可以評分
// 拉桿（兩層同一把尺，trade.ts）：時間（分鐘）、難度、不想做 → 分數 = 分鐘 ÷ 10 × 難度 × 不想做，取到 0.5、最少 0.5
// 家事設定的時間只到 90 分鐘（舊欄位的限制）；「難度」存在舊的 dirty 欄、「不想做」存在 reluctance 欄
export const MINUTES = T.MINUTES.filter((m) => m <= 90), DIRTY = T.DIFFICULTY, EFFORT = T.RELUCTANCE;
export const suggestPoints = T.points;

export type PhotoIn = { full: Uint8Array; thumb: Uint8Array; width: number; height: number };
export type DoneOpts = { doneAt?: number; outsourced?: boolean; note?: string | null; qty?: number;
  forIds?: unknown; photos?: PhotoIn[]; minutes?: unknown; difficulty?: unknown; reluctance?: unknown; quote?: unknown;
  messes?: unknown;     // 做整件家事時順便收的髒亂
  withIds?: unknown;    // 一起做的人：他們確認後分數平分
  noPhotos?: boolean };   // 這個網站關掉照片上傳：要照片的規則先不管

/** 中位數；偶數個取中間兩個的平均 */
export const median = (xs: number[]) => {
  const a = [...xs].sort((x, y) => x - y), n = a.length;
  return n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2;
};

/** 那一天住在這個家的室友 */
export async function livingOn(db: Db, h: House, day: string) {
  return (await db.all<{ member_id: number }>(
    `SELECT member_id FROM member WHERE house_id = ? AND move_in <= ? AND (move_out IS NULL OR move_out > ?)`,
    h.house_id, day, day)).map((r) => r.member_id);
}

export async function completeChore(db: Db, h: House, choreTypeId: number, memberId: number, now: number, opt: DoneOpts = {}) {
  const c = await db.first<{ active_from: number; active_to: number | null; full_points: number; interval_days: number;
    kind: string; photo_rule: string; minutes: number | null; dirty: number | null; reluctance: number | null }>(
    `SELECT active_from, active_to, full_points, interval_days, kind, photo_rule, minutes, dirty, reluctance FROM chore_type WHERE chore_type_id = ? AND house_id = ?`,
    choreTypeId, h.house_id);
  if (!c) fail(50101, "找不到這件家事");
  const at = opt.doneAt ?? now;
  const day = dayOf(h.tz, at);
  const living = await livingOn(db, h, day);
  if (!living.includes(memberId)) fail(50102, "這位室友那時候不住在這個家");
  if (at < c!.active_from || (c!.active_to != null && at > c!.active_to)) fail(50103, "這件家事那時候沒有啟用");
  if (at > now + 300) fail(50104, "不能登記未來的時間");
  if (at < now - 300 && Array.isArray(opt.messes) && opt.messes.length) fail(50125, "補登以前做的，不能順便收髒亂");
  const hl = await db.first<{ ledger_from: string | null }>(`SELECT ledger_from FROM house WHERE house_id = ?`, h.house_id);
  if (hl?.ledger_from && day < hl.ledger_from) fail(50113, "那天在帳本開始之前");
  if (await db.first(`SELECT 1 AS x FROM period WHERE house_id = ? AND settled_at IS NOT NULL AND ? >= start_day AND ? < end_day`, h.house_id, day, day))
    fail(50905, "那一期已經結算過了，家事紀錄不能再改");
  // 登記不在家的那天，不能登記自己做了家事
  if (await db.first(`SELECT 1 AS x FROM absence WHERE member_id = ? AND day = ?`, memberId, day))
    fail(50114, "那天你登記了不在家，不能同一天登記做家事");
  if (opt.note != null && typeof opt.note !== "string") fail(50106, "備註最多 200 字");
  const note = opt.note?.trim() || null;
  if (note && note.length > 200) fail(50106, "備註最多 200 字");
  const perUse = c!.kind === "per_use";
  // 份量併進「時間」拉桿：按次型改用三個拉桿；沒給就用以前紀錄的中間值（沒有就用家事設定的）
  if (opt.qty != null && (opt.qty as unknown) !== "" && Number(opt.qty) !== 1) fail(50108, "份量改成用「時間」拉桿表示");
  let sl = { minutes: 0, difficulty: 1, reluctance: 1, points: 0 };
  if (perUse) {
    const base = { minutes: c!.minutes ?? Math.max(5, Math.min(180, c!.full_points * 10)), difficulty: c!.dirty ?? 1, reluctance: c!.reluctance ?? 1 };
    const snapBase = T.defaults([], { ...base, minutes: T.MINUTES.reduce((a, b) => (Math.abs(b - base.minutes) < Math.abs(a - base.minutes) ? b : a)) });
    const d = opt.minutes == null ? T.defaults(await J.history(db, h as any, choreTypeId), snapBase) : null;
    const m = Number(opt.minutes ?? d!.minutes), df = Number(opt.difficulty ?? d?.difficulty ?? 1), r = Number(opt.reluctance ?? d?.reluctance ?? 1);
    if (!T.validSliders(m, df, r)) fail(51301, "拉桿的值不對");
    sl = { minutes: m, difficulty: df, reluctance: r, points: T.points(m, df, r) };
  } else if (opt.minutes != null) fail(50108, "週期型的家事分數是設定好的，不用拉拉桿");
  const photos = opt.photos ?? [];
  if (photos.length > 2) fail(51110, "每筆家事最多 2 張照片");
  if (c!.photo_rule === "required" && !photos.length && !opt.noPhotos) fail(50109, "這件家事要附照片");
  // 不用照片的按次型家事，分數比家事設定高 1.5 倍以上可以附前後照片，讓付錢的人比較容易認同
  // 順便收髒亂時要拍「後」的照片，不管這件家事平常要不要照片
  const withMess = Array.isArray(opt.messes) && opt.messes.length > 0;
  if (c!.photo_rule === "none" && photos.length && !withMess && !(perUse && sl.points >= c!.full_points * 1.5)) fail(50110, "這件家事不用附照片");

  // 這次為誰做：按次型可以自己勾；沒勾就照家事設定的分攤對象。登記當下存下來
  let forIds: number[];
  if (perUse && opt.forIds != null) {
    if (!Array.isArray(opt.forIds) || !opt.forIds.length) fail(50111, "要勾至少一個人");
    forIds = [...new Set((opt.forIds as unknown[]).map(Number))];
    if (forIds.some((x) => !living.includes(x))) fail(50112, "勾的人要是那時候住在這個家的室友");
  } else {
    forIds = (await db.all<{ member_id: number }>(`SELECT member_id FROM chore_sharer WHERE chore_type_id = ?`, choreTypeId))
      .map((r) => r.member_id).filter((x) => living.includes(x));
  }
  // 按次型：沒勾 = 全家（那天登記不在家的人不算）
  if (perUse && !forIds.length) {
    const away = new Set((await db.all<{ member_id: number }>(`SELECT a.member_id FROM absence a JOIN member m ON m.member_id = a.member_id
      WHERE m.house_id = ? AND a.day = ?`, h.house_id, day)).map((r) => r.member_id));
    forIds = living.filter((x) => !away.has(x) || x === memberId);
  }
  const jobFor = [...forIds];
  // 順便收了這件家事上的髒亂：「後」的照片就是這筆登記的照片
  const messes = perUse ? [] : await M.forChore(db, h as any, choreTypeId, memberId, opt.messes, now);
  if (messes.length && !photos.length && !opt.noPhotos) fail(51417, "收好要拍一張「後」的照片");
  if (living.every((x) => forIds.includes(x))) forIds = [];   // 全部勾 = 全家
  // 一起做的人：登記時加上，他本人確認後分數才平分。按次型的各記各的（每個人各登記自己做的那部分）
  let withIds: number[] = [];
  if (opt.withIds != null) {
    if (!Array.isArray(opt.withIds)) fail(40000, "資料格式不對");
    withIds = [...new Set((opt.withIds as unknown[]).map(Number))].filter((x) => x !== memberId);
    if (withIds.length && perUse) fail(50120, "幫人做的事各記各的：一起做的人自己登記他做的那部分");
    if (withIds.some((x) => !living.includes(x))) fail(50121, "一起做的人要是那時候住在這個家的室友");
    if (withIds.length && await db.first(`SELECT 1 AS x FROM absence WHERE day = ? AND member_id IN (SELECT value FROM json_each(?))`, day, JSON.stringify(withIds)))
      fail(50122, "一起做的人那天登記了不在家");
  }

  let r: { done_id: number; points: number; done_at: number } | null;
  // 連按（網路慢時按了好幾下）：同一個人、同一件家事、同一個時間，一分鐘內只算一筆；判斷寫在同一句 INSERT 裡，同時送來的也擋得住
  const notDup = `NOT EXISTS (SELECT 1 FROM chore_done WHERE chore_type_id = ? AND member_id = ? AND recorded_at > ? AND ABS(done_at - ?) < 60)`;
  const dupArgs = [choreTypeId, memberId, now - 60, at];
  if (perUse) {
    // 按次型不走匿名評分（只跟付錢的人有關），直接定案；錢在第二層（jobs.ts）成立或還價
    r = await db.first(
      `INSERT INTO chore_done (chore_type_id, member_id, done_at, points, raw_points, factor, status, is_outsourced, note, recorded_at)
       SELECT ?, ?, ?, ?, ?, 1, 'confirmed', ?, ?, ? WHERE ${notDup} RETURNING done_id, points, done_at`,
      choreTypeId, memberId, at, sl.points, sl.points, opt.outsourced ? 1 : 0, note, now, ...dupArgs);
  } else {
    // 計分和寫入是同一句 SQL：D1 一次只執行一個寫入，兩個人同時按，後面那句看到的「上次完成」就是前面那句剛寫的，
    // 所以後登記的人分數 ≈ 0。
    r = await db.first(
      `INSERT INTO chore_done (chore_type_id, member_id, done_at, points, raw_points, is_outsourced, note, recorded_at)
       SELECT x.chore_type_id, ?, ?, x.pts, x.pts, ?, ?, ?
       FROM (SELECT c.chore_type_id,
                    ROUND(MAX(0, c.full_points / c.interval_days * (? - MAX(c.active_from, ?, COALESCE(l.last, 0))) / 86400.0), 4) AS pts
             FROM chore_type c
             LEFT JOIN (SELECT MAX(done_at) AS last FROM chore_done WHERE chore_type_id = ? AND status <> 'rejected') l ON 1
             WHERE c.chore_type_id = ? AND (l.last IS NULL OR l.last <= ?) AND ${notDup}) x
       RETURNING done_id, points, done_at`,
      memberId, at, opt.outsourced ? 1 : 0, note, now, at, startTs(h), choreTypeId, choreTypeId, at, ...dupArgs);
  }
  if (!r && await db.first(`SELECT 1 AS x WHERE ${notDup.replace("NOT EXISTS", "EXISTS")}`, ...dupArgs)) fail(50115, "你剛剛已經登記過這件家事了");
  if (!r) fail(50105, "這件家事已經有比這更晚的完成紀錄");
  const extra = [
    ...forIds.map((m) => db.prep(`INSERT INTO chore_done_for (done_id, member_id) VALUES (?, ?)`, r!.done_id, m)),
    ...photos.map((ph) => db.prep(`INSERT INTO chore_photo (done_id, width, height, bytes, full, thumb) VALUES (?, ?, ?, ?, ?, ?)`,
      r!.done_id, ph.width, ph.height, ph.full.length, ph.full, ph.thumb)),
    ...withIds.map((m) => db.prep(`INSERT INTO chore_done_with (done_id, member_id, at) VALUES (?, ?, ?)`, r!.done_id, m, now)),
    ...(messes.length ? [M.markForChore(db, messes, memberId, at, r!.done_id)] : []),
  ];
  let job: Awaited<ReturnType<typeof J.createJob>> = null;
  {
    try {
      if (extra.length) await db.batch(extra);
      if (perUse) job = await J.createJob(db, h as any, { member_id: memberId } as any, { chore_type_id: choreTypeId, done_id: r!.done_id,
        done_at: at, minutes: sl.minutes, difficulty: sl.difficulty, reluctance: sl.reluctance, for: jobFor, quote: opt.quote, note }, now);
    } catch (e) {   // 照片、勾選或交易寫不進去：這筆登記也不算，整個取消
      await db.batch([db.prep(`DELETE FROM chore_done_for WHERE done_id = ?`, r!.done_id),
        db.prep(`DELETE FROM chore_done_with WHERE done_id = ?`, r!.done_id),
        db.prep(`UPDATE mess SET cleaner_id = NULL, cleaned_at = NULL, clean_done_id = NULL WHERE clean_done_id = ?`, r!.done_id),
        db.prep(`DELETE FROM chore_photo WHERE done_id = ?`, r!.done_id),
        db.prep(`DELETE FROM job_offer WHERE job_id IN (SELECT job_id FROM job WHERE done_id = ?)`, r!.done_id),
        db.prep(`DELETE FROM job_line WHERE job_id IN (SELECT job_id FROM job WHERE done_id = ?)`, r!.done_id),
        db.prep(`DELETE FROM job WHERE done_id = ?`, r!.done_id),
        db.prep(`DELETE FROM chore_done WHERE done_id = ?`, r!.done_id)]);
      throw e;
    }
  }
  return { ...r!, job_id: job?.job_id ?? null, messes, ...(perUse ? { minutes: sl.minutes, difficulty: sl.difficulty, reluctance: sl.reluctance } : {}) };
}

/** 按錯了：登記的人結算前可以撤回，就當沒登記過（分數還給下一個真的做的人）。幫人做的事連交易一起撤回 */
export async function undoChore(db: Db, h: House, doneId: number, memberId: number, now: number) {
  const d = await db.first<{ member_id: number; settled_in: number | null; kind: string; job_id: number | null; reviewed: number }>(
    `SELECT d.member_id, d.settled_in, c.kind, (COALESCE(d.factor, 1) < 1 OR EXISTS (SELECT 1 FROM chore_rating r WHERE r.done_id = d.done_id)) AS reviewed, (SELECT j.job_id FROM job j WHERE j.done_id = d.done_id) AS job_id
     FROM chore_done d JOIN chore_type c ON c.chore_type_id = d.chore_type_id WHERE d.done_id = ? AND c.house_id = ?`, doneId, h.house_id);
  if (!d) fail(50201, "找不到這筆紀錄");
  if (d!.member_id !== memberId) fail(50126, "只能撤回自己登記的");
  if (d!.settled_in != null) fail(50123, "這筆已經結算過了，不能再改");
  if (d!.job_id != null) {   // 有交易的留著紀錄（標成撤回），不刪
    await J.withdraw(db, h as any, { member_id: memberId } as any, d!.job_id, now);
    await db.run(`UPDATE chore_done SET status = 'rejected', factor = 0, points = 0 WHERE done_id = ?`, doneId);
    return { ok: true };
  }
  // 已經有人評過：留著紀錄、算 0 分。整筆刪掉的話，撤回重登就能把別人的評分洗掉
  if (d!.reviewed) {
    await db.batch([
      db.prep(`UPDATE mess SET cleaner_id = NULL, cleaned_at = NULL, clean_done_id = NULL WHERE clean_done_id = ?`, doneId),
      ...["chore_done_with", "chore_photo"].map((t) => db.prep(`DELETE FROM ${t} WHERE done_id = ?`, doneId)),
      db.prep(`UPDATE chore_done SET status = 'rejected', factor = 0, points = 0, rated = 1, undone_at = ? WHERE done_id = ? AND settled_in IS NULL`, now, doneId),
    ]);
    return { ok: true };
  }
  await db.batch([
    db.prep(`UPDATE mess SET cleaner_id = NULL, cleaned_at = NULL, clean_done_id = NULL WHERE clean_done_id = ?`, doneId),
    ...["chore_rating", "chore_confirm", "chore_done_with", "chore_done_for", "chore_photo", "chore_done"].map((t) => db.prep(`DELETE FROM ${t} WHERE done_id = ?`, doneId)),
  ]);
  return { ok: true };
}

/**
 * 被加的人回答「我也有做」或「我沒有」：確認了才平分；結算前都能改，結算時還沒回答的，全部算登記的人的。
 * 一起做的人（還沒回答的也算）不能評這筆，所以改口說「有」時，把他之前評的拿掉。
 */
export async function answerWith(db: Db, h: House, doneId: number, memberId: number, yes: boolean, now: number) {
  const d = await db.first<{ done_at: number; settled_in: number | null; status: string; state: string | null }>(
    `SELECT d.done_at, d.settled_in, d.status, (SELECT w.state FROM chore_done_with w WHERE w.done_id = d.done_id AND w.member_id = ?) AS state
     FROM chore_done d JOIN chore_type c ON c.chore_type_id = d.chore_type_id WHERE d.done_id = ? AND c.house_id = ?`, memberId, doneId, h.house_id);
  if (!d) fail(50201, "找不到這筆紀錄");
  if (!d!.state) fail(50124, "這筆沒有把你加成一起做的人");
  if (d!.settled_in != null) fail(50123, "這筆已經結算過了，不能再改");
  if (yes && await db.first(`SELECT 1 AS x FROM absence WHERE member_id = ? AND day = ?`, memberId, dayOf(h.tz, d!.done_at)))
    fail(50114, "那天你登記了不在家，不能同一天登記做家事");
  await db.batch([
    db.prep(`UPDATE chore_done_with SET state = ?, at = ? WHERE done_id = ? AND member_id = ?`, yes ? "yes" : "no", now, doneId, memberId),
    ...(yes && d!.status === "pending" ? [db.prep(`DELETE FROM chore_rating WHERE done_id = ? AND rater_id = ?`, doneId, memberId)] : []),
  ]);
  return { ok: true, state: yes ? "yes" : "no" };
}

/** 匿名評分。能評的人（做的人以外、還住著的室友）都評完了就馬上公布；不然等 48 小時到 */
export async function rateChore(db: Db, h: House, doneId: number, raterId: number, level: number,
  comment: string | null, now: number) {
  await finalizeDue(db, h, now);
  const d = await db.first<{ member_id: number; status: string }>(
    `SELECT d.member_id, d.status FROM chore_done d JOIN chore_type c ON c.chore_type_id = d.chore_type_id
     WHERE d.done_id = ? AND c.house_id = ?`, doneId, h.house_id);
  if (!d) fail(50201, "找不到這筆紀錄");
  if (d!.status !== "pending") fail(50206, "評分期已經結束了");
  if (raterId === d!.member_id) fail(50203, "不能評自己做的家事");
  const withs = (await db.all<{ member_id: number }>(`SELECT member_id FROM chore_done_with WHERE done_id = ? AND state <> 'no'`, doneId)).map((r) => r.member_id);
  if (withs.includes(raterId)) fail(50211, "你是一起做的人，不能評這筆");
  const living = await livingOn(db, h, dayOf(h.tz, now));
  if (!living.includes(raterId)) fail(50204, "評分的人不是這個家的室友");
  if (!LEVELS.includes(Number(level))) fail(50209, "評分只能是滿分、7 成、3 成或 0");
  if (comment != null && typeof comment !== "string") fail(50205, "原因最多 200 字");
  comment = comment?.trim() || null;
  if (comment && comment.length > 200) fail(50205, "原因最多 200 字");
  // 公布前可以改：同一個人再評一次就是改分數和留言
  await db.run(`INSERT INTO chore_rating (done_id, rater_id, level, comment, rated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (done_id, rater_id) DO UPDATE SET level = excluded.level, comment = excluded.comment, rated_at = excluded.rated_at`,
    doneId, raterId, Number(level), comment, now);
  const n = await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM chore_rating WHERE done_id = ?`, doneId);
  const eligible = living.filter((x) => x !== d!.member_id && !withs.includes(x)).length;
  const released = n!.n >= eligible && (await finalize(db, h, doneId)) === true;
  return { released };
}

/** 撤回自己的評分（變成略過）；結果公布後就不能撤回 */
export async function withdrawRating(db: Db, h: House, doneId: number, raterId: number, now: number) {
  await finalizeDue(db, h, now);
  const d = await db.first<{ status: string }>(
    `SELECT d.status FROM chore_done d JOIN chore_type c ON c.chore_type_id = d.chore_type_id WHERE d.done_id = ? AND c.house_id = ?`,
    doneId, h.house_id);
  if (!d) fail(50201, "找不到這筆紀錄");
  if (d!.status !== "pending") fail(50206, "評分期已經結束了");
  const r = await db.run(`DELETE FROM chore_rating WHERE done_id = ? AND rater_id = ?`, doneId, raterId);
  if (!r.meta.changes) fail(50210, "你沒有評過這筆");
}

/** 定分：沒人評 = 滿分；有人評 = 中位數。評成 0 的週期型家事，累積時間留給下一個真的做的人 */
export async function finalize(db: Db, h: House, doneId: number) {
  const d = await db.first<{ chore_type_id: number; done_at: number; status: string; raw: number; kind: string;
    active_from: number; full_points: number; interval_days: number }>(
    `SELECT d.chore_type_id, d.done_at, d.status, COALESCE(d.raw_points, d.points) AS raw, c.kind,
            c.active_from, c.full_points, c.interval_days
     FROM chore_done d JOIN chore_type c ON c.chore_type_id = d.chore_type_id WHERE d.done_id = ? AND c.house_id = ?`,
    doneId, h.house_id);
  if (!d || d.status !== "pending") return;
  // 同一件家事照完成時間依序定分：前一筆還在評分，這筆就等它（不然這筆會先拿走前一筆的天數）
  if (d.kind === "periodic" && await db.first(`SELECT 1 AS x FROM chore_done WHERE chore_type_id = ? AND status = 'pending' AND done_id <> ?
      AND (done_at < ? OR (done_at = ? AND done_id < ?))`, d.chore_type_id, doneId, d.done_at, d.done_at, doneId)) return false;
  const levels = (await db.all<{ level: number }>(`SELECT level FROM chore_rating WHERE done_id = ?`, doneId)).map((r) => r.level);
  const f = levels.length ? median(levels) : 1;
  const stmts = [db.prep(`UPDATE chore_done SET factor = ?, points = ?, raw_points = ?, status = ?, rated = ? WHERE done_id = ? AND status = 'pending'`,
    f, round4(d.raw * f), d.raw, f === 0 ? "rejected" : "confirmed", levels.length ? 1 : 0, doneId)];
  await db.batch(stmts);
  return true;
}

/** 評分期（登記後 48 小時）過了還沒定分的，現在定分。
 *  D1 免費方案一次請求最多 50 個查詢，所以一般的一次查、一次寫完（2 個查詢）；
 *  評成 0 的週期型家事要把累積時間交給下一筆，逐筆處理，一次最多 zeroLimit 筆，剩下的下次再做 */
export async function finalizeDue(db: Db, h: House, now: number, limit = 200, zeroLimit = 2) {
  const due = await db.all<{ done_id: number; raw: number; kind: string; levels: string | null }>(
    `SELECT d.done_id, COALESCE(d.raw_points, d.points) AS raw, c.kind,
            (SELECT group_concat(r.level) FROM chore_rating r WHERE r.done_id = d.done_id) AS levels
     FROM chore_done d JOIN chore_type c ON c.chore_type_id = d.chore_type_id
     WHERE c.house_id = ? AND d.status = 'pending' AND COALESCE(d.recorded_at, d.done_at) <= ? ORDER BY d.done_at, d.done_id LIMIT ?`,
    h.house_id, now - RATE_WINDOW, limit);
  const simple: { id: number; f: number; p: number; raw: number; st: string; n: number }[] = [];
  const zeros: number[] = [];
  for (const d of due) {
    const levels = d.levels ? d.levels.split(",").map(Number) : [];
    const f = levels.length ? median(levels) : 1;
    simple.push({ id: d.done_id, f, p: round4(d.raw * f), raw: d.raw, st: f === 0 ? "rejected" : "confirmed", n: levels.length ? 1 : 0 });
  }
  if (simple.length) {
    const j = JSON.stringify(simple);
    const pick = (k: string) => `(SELECT json_extract(x.value, '$.${k}') FROM json_each(?) x WHERE json_extract(x.value, '$.id') = chore_done.done_id)`;
    await db.run(`UPDATE chore_done SET factor = ${pick("f")}, points = ${pick("p")}, raw_points = ${pick("raw")}, status = ${pick("st")}, rated = ${pick("n")}
      WHERE status = 'pending' AND done_id IN (SELECT json_extract(value, '$.id') FROM json_each(?))`, j, j, j, j, j, j);
  }
  void zeros; void zeroLimit;
  return due.length;
}

/**
 * 某段時間內全家產出多少分：
 *   週期型：每天產出（滿分 ÷ 幾天一次）× 這段時間裡啟用的天數
 *   按次型：實際做了（沒被評成 0）的分數
 */
export async function produced(db: Db, h: House, from: number, to: number): Promise<number> {
  const rows = await db.all<{ full_points: number; interval_days: number; active_from: number; active_to: number | null }>(
    `SELECT full_points, interval_days, active_from, active_to FROM chore_type
     WHERE house_id = ? AND kind = 'periodic' AND active_from < ? AND (active_to IS NULL OR active_to > ?)`, h.house_id, to, from);
  let g = 0;
  for (const c of rows) {
    const s = Math.max(c.active_from, from), e = Math.min(c.active_to ?? to, to);
    if (e > s) g += (c.full_points / c.interval_days) * (e - s) / 86400;
  }
  const u = await db.first<{ p: number }>(
    `SELECT COALESCE(SUM(d.points), 0) AS p FROM chore_done d JOIN chore_type c ON c.chore_type_id = d.chore_type_id
     WHERE c.house_id = ? AND c.kind = 'per_use' AND d.status <> 'rejected' AND d.done_at >= ? AND d.done_at < ?`, h.house_id, from, to);
  return g + u!.p;
}

// ---------------------------------------------------------------- 使用量

type DayBucket = Map<string, { home: number; room: number }>;

/** 原始進出紀錄 → 每人每天在家、在房間各幾秒（只算 [from, to) 這段） */
export async function rawDaily(db: Db, h: House, from: number, to: number): Promise<Map<number, DayBucket>> {
  const out = new Map<number, DayBucket>();
  if (to <= from) return out;
  // 這段期間的紀錄，加上每人每個地點在這段之前的最後一筆（才知道一開始在不在家）
  const ev = await db.all<{ member_id: number; place: string; direction: string; at: number; event_id: number }>(
    `SELECT e.member_id, e.place, e.direction, e.at, e.event_id
     FROM presence_event e JOIN member m ON m.member_id = e.member_id
     WHERE m.house_id = ? AND e.at < ? AND (e.at >= ? OR e.event_id IN (
       SELECT event_id FROM (
         SELECT e2.event_id, ROW_NUMBER() OVER (PARTITION BY e2.member_id, e2.place ORDER BY e2.at DESC, e2.event_id DESC) AS rn
         FROM presence_event e2 JOIN member m2 ON m2.member_id = e2.member_id
         WHERE m2.house_id = ? AND e2.at < ?) WHERE rn = 1))
     ORDER BY e.member_id, e.place, e.at, e.event_id`,
    h.house_id, to, from, h.house_id, from);
  for (let i = 0; i < ev.length; i++) {
    const e = ev[i];
    if (e.direction !== "in") continue;
    const n = ev[i + 1];
    const end = n && n.member_id === e.member_id && n.place === e.place ? Math.min(n.at, to) : to;
    let s = Math.max(e.at, from);
    while (s < end) {
      const d = dayOf(h.tz, s);
      const next = Math.min(end, dayStart(h.tz, addDays(d, 1)));
      let b = out.get(e.member_id);
      if (!b) out.set(e.member_id, (b = new Map()));
      let x = b.get(d);
      if (!x) b.set(d, (x = { home: 0, room: 0 }));
      if (e.place === "home") x.home += next - s; else x.room += next - s;
      s = next;
    }
  }
  return out;
}

/** 每人在 [from, to) 用了公共空間幾秒：已刪原始紀錄的日子讀每日時數，之後的從原始紀錄算 */
export async function commonSeconds(db: Db, h: House, from: number, to: number): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  const add = (id: number, s: number) => out.set(id, (out.get(id) ?? 0) + s);
  let rawFrom = from;
  if (h.presence_purged_before) {
    const purgedTs = dayStart(h.tz, h.presence_purged_before);
    if (purgedTs > from) {
      const lastDay = dayOf(h.tz, Math.min(to, purgedTs) - 1);
      const rows = await db.all<{ member_id: number; s: number }>(
        `SELECT d.member_id, SUM(d.common_sec) AS s FROM presence_daily d JOIN member m ON m.member_id = d.member_id
         WHERE m.house_id = ? AND d.day >= ? AND d.day <= ? GROUP BY d.member_id`,
        h.house_id, dayOf(h.tz, from), lastDay);
      for (const r of rows) add(r.member_id, r.s);
      rawFrom = Math.max(from, purgedTs);
    }
  }
  for (const [id, days] of await rawDaily(db, h, rawFrom, to))
    for (const x of days.values()) add(id, Math.max(x.home - x.room, 0));
  return out;
}

/** 需不需要記進出：這個月或之後排定的月份有開使用量計價才需要（沒開就不收這份資料） */
export async function presenceWanted(db: Db, h: House, now: number) {
  const today = dayOf(h.tz, now);
  return !!(await db.first(`SELECT 1 AS x FROM house_rev WHERE house_id = ? AND usage_enabled = 1
    AND from_day >= COALESCE((SELECT MAX(from_day) FROM house_rev WHERE house_id = ? AND from_day <= ?), '')`, h.house_id, h.house_id, today));
}

export async function recordPresence(db: Db, h: House, memberId: number, place: string, direction: string,
  source: string, now: number) {
  if (!(await presenceWanted(db, h, now))) fail(50704, "這個家沒有開使用量計價，不用記進出");
  if (!["home", "room"].includes(place) || !["in", "out"].includes(direction)) fail(50701, "進出的地點或方向不對");
  if (!["button", "touch", "sensor"].includes(source)) fail(50702, "來源要是 button、touch 或 sensor");
  const today = dayOf(h.tz, now);
  const m = await db.first(`SELECT 1 AS x FROM member WHERE member_id = ? AND house_id = ? AND (move_out IS NULL OR move_out > ?)`,
    memberId, h.house_id, today);
  if (!m) fail(50703, "這位室友不住在這個家");
  return db.first<{ event_id: number; at: number }>(
    `INSERT INTO presence_event (member_id, place, direction, at, source) VALUES (?, ?, ?, ?, ?) RETURNING event_id, at`,
    memberId, place, direction, now, source);
}

/** 隱私：原始進出紀錄只留 keepDays 天；刪之前先算成每日時數。每人每個地點保留最後一筆，下一天才知道一開始在不在家。 */
export async function purgePresence(db: Db, h: House, now: number, keepDays = 7) {
  const cutoff = addDays(dayOf(h.tz, now), -keepDays);
  const from = h.presence_purged_before ?? firstDay(h.start_month);
  if (from >= cutoff) {
    // 還沒有要刪的；先記下起點，排程就不會一直挑到這個家
    if (!h.presence_purged_before) {
      await db.run(`UPDATE house SET presence_purged_before = ? WHERE house_id = ?`, from, h.house_id);
      h.presence_purged_before = from;
    }
    return { deleted: 0, purged_before: h.presence_purged_before };
  }
  const fromTs = dayStart(h.tz, from), cutTs = dayStart(h.tz, cutoff);
  const rows: { member_id: number; day: string; home_sec: number; room_sec: number }[] = [];
  for (const [id, days] of await rawDaily(db, h, fromTs, cutTs))
    for (const [day, x] of days) rows.push({ member_id: id, day, home_sec: Math.min(x.home, 90000), room_sec: Math.min(x.room, 90000) });
  const rs = await db.batch([
    db.prep(`INSERT INTO presence_daily (member_id, day, home_sec, room_sec)
             SELECT json_extract(value, '$.member_id'), json_extract(value, '$.day'),
                    json_extract(value, '$.home_sec'), json_extract(value, '$.room_sec') FROM json_each(?) WHERE 1
             ON CONFLICT(member_id, day) DO UPDATE SET home_sec = excluded.home_sec, room_sec = excluded.room_sec`,
      JSON.stringify(rows)),
    db.prep(`DELETE FROM presence_event WHERE event_id IN (
               SELECT event_id FROM (
                 SELECT e.event_id, ROW_NUMBER() OVER (PARTITION BY e.member_id, e.place ORDER BY e.at DESC, e.event_id DESC) AS rn
                 FROM presence_event e JOIN member m ON m.member_id = e.member_id
                 WHERE m.house_id = ? AND e.at < ?) WHERE rn > 1)`, h.house_id, cutTs),
    db.prep(`UPDATE house SET presence_purged_before = ? WHERE house_id = ?`, cutoff, h.house_id),
  ]);
  h.presence_purged_before = cutoff;
  return { deleted: rs[1].meta.changes ?? 0, purged_before: cutoff };
}
