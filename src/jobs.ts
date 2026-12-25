// 第二層：按次型家事和清單外的私人交易怎麼成立、還價、投票，結算時算多少錢。
// 計算規則在 trade.ts（純函式）；這裡只管讀寫資料庫。
//
// 狀態（每個付錢的人一條）：
//   open  剛登記。清單上的家事：付錢的人看到以後 48 小時沒動，就照做的人登記的分數成立；清單外的：要付錢的人按同意
//   talk  有人還價。對方看到以後 48 小時沒動，就照最新喊的成立（沉默 = 接受對方最新的）
//         「看到」= 輪到回應的人（wait_id）打開 App；一直沒打開的，最多等 7 天
//   vote  交給大家投票，48 小時或大家都投完就出結果
//   done  成立（agree 按同意／silent 沒人動／meet 喊到對方的價／vote 投票）

import { Db, fail } from "./db.ts";
import * as T from "./trade.ts";
import type { Me } from "./auth.ts";
import type { HouseRow } from "./books.ts";
import { addDays, dayOf } from "./time.ts";
import { note as notify } from "./notice.ts";

type Line = { job_id: number; payer_id: number; share: number; state: string; deadline: number | null; ask_over: number | null;
  final_points: number | null; how: string | null; settled_in: number | null };
type Job = { job_id: number; doer_id: number; chore_type_id: number | null; title: string | null; day: string; points: number;
  withdrawn_at: number | null; created_at: number };

const MAX_QUOTE = 100_000;

// ---------------------------------------------------------------- 私人每分價

/** 那天的私人每分價：設定裡有就用；適應期的日子（NULL）在建議價定下來後用建議價；還沒定就是 null */
export function priceOn(h: HouseRow, revPrice: number | null | undefined, now: number) {
  if (revPrice != null) return revPrice;
  const s = (h as any).price_suggested as number | null, at = (h as any).price_fix_at as number | null;
  return s != null && at != null && at <= now ? s : null;
}
export const adapting = (h: HouseRow) => (h as any).price_suggested == null;

/** 適應期結束（第一期結算時）：用這段期間的報價算建議價，7 天後定下來 */
export async function suggestStmts(db: Db, h: HouseRow, now: number, end: string) {
  if (!adapting(h)) return [];
  // 適應期至少 14 天：月底才建家、隔天就換期的，等下一次結算（解散的話不等）
  if (h.ledger_from && !(h.dissolve_on && h.dissolve_on <= end) && end < addDays(h.ledger_from, T.ADAPT_DAYS)) return [];
  const qs = await db.all<{ by_id: number; quote: number; points: number }>(
    `SELECT o.by_id, o.quote, o.points FROM job_offer o JOIN job j ON j.job_id = o.job_id
     WHERE j.house_id = ? AND o.quote IS NOT NULL AND j.withdrawn_at IS NULL`, h.house_id);
  const n = (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM member WHERE house_id = ? AND move_out IS NULL`, h.house_id))!.n;
  const price = T.suggestPrice(qs.map((q) => ({ by: q.by_id, money: q.quote, points: q.points })), T.fallbackPrice(h.tz, h.total_rent, n));
  (h as any).price_suggested = price; (h as any).price_fix_at = now + T.PRICE_WINDOW;
  return [db.prep(`UPDATE house SET price_suggested = ?, price_fix_at = ? WHERE house_id = ? AND price_suggested IS NULL`,
    price, now + T.PRICE_WINDOW, h.house_id)];
}

// ---------------------------------------------------------------- 登記

export type JobIn = { chore_type_id?: number | null; done_id?: number | null; title?: unknown; done_at: number;
  minutes: unknown; difficulty: unknown; reluctance: unknown; for: unknown; quote?: unknown; note?: string | null };

/** 拉桿預設值要用的歷史（每件家事最近 30 次）：有別人付錢、從頭到尾沒人還價、沒撤回的紀錄（防慢慢灌水墊高預設） */
export async function history(db: Db, h: HouseRow, choreId?: number) {
  return db.all<{ chore_type_id: number; minutes: number; difficulty: number; reluctance: number }>(
    `SELECT j.chore_type_id, j.minutes, j.difficulty, j.reluctance FROM chore_type c JOIN job j ON j.job_id IN (
       SELECT x.job_id FROM job x WHERE x.chore_type_id = c.chore_type_id AND x.withdrawn_at IS NULL
         AND EXISTS (SELECT 1 FROM job_line l WHERE l.job_id = x.job_id AND l.state = 'done')
         AND NOT EXISTS (SELECT 1 FROM job_offer o WHERE o.job_id = x.job_id AND o.side = 'payer')
       ORDER BY x.done_at DESC, x.job_id DESC LIMIT 30)
     WHERE c.house_id = ? ${choreId ? "AND c.chore_type_id = ?" : ""} ORDER BY j.done_at DESC, j.job_id DESC`, ...(choreId ? [h.house_id, choreId] : [h.house_id]));
}

function sliders(b: { minutes: unknown; difficulty: unknown; reluctance: unknown }) {
  const m = Number(b.minutes), d = Number(b.difficulty), r = Number(b.reluctance);
  if (!T.validSliders(m, d, r)) fail(51301, "拉桿的值不對");
  return { minutes: m, difficulty: d, reluctance: r, points: T.points(m, d, r) };
}
function quoteOf(h: HouseRow, q: unknown) {
  if (!adapting(h)) return null;   // 適應期過了：錢 = 分數 × 私人每分價，不用另外報價
  if (q == null || q === "") fail(51302, "適應期每次調完拉桿都要給一個你自己覺得值多少錢的報價（別人看不到）");
  const n = Number(q);
  if (!Number.isInteger(n) || n < 0 || n > MAX_QUOTE) fail(51303, "報價要是 0 到 100000 的整數（元）");
  return n;
}

/**
 * 登記一件幫人做的事。清單上的按次型家事由 completeChore 呼叫（已經寫好完成紀錄）；
 * 清單外的事直接呼叫。為誰做的人（做的人自己除外）各付一份；只為自己做的不產生交易。
 */
export async function createJob(db: Db, h: HouseRow, me: Me, b: JobIn, now: number) {
  const s = sliders(b);
  const day = dayOf(h.tz, b.done_at);
  const off = b.chore_type_id == null;
  const title = off ? String(b.title ?? "").trim() : null;
  if (off && (!title || title.length > 60)) fail(51304, "要寫做了什麼（60 字以內）");
  if (b.note != null && typeof b.note !== "string") fail(50106, "備註最多 200 字");
  const note = b.note?.trim() || null;
  if (note && note.length > 200) fail(50106, "備註最多 200 字");
  if (!Array.isArray(b.for) || !b.for.length) fail(50111, "要勾至少一個人");
  const forIds = [...new Set((b.for as unknown[]).map(Number))];
  const living = (await db.all<{ member_id: number; away: number }>(
    `SELECT m.member_id, EXISTS (SELECT 1 FROM absence a WHERE a.member_id = m.member_id AND a.day = ?) AS away
     FROM member m WHERE m.house_id = ? AND m.move_in <= ? AND (m.move_out IS NULL OR m.move_out > ?)`, day, h.house_id, day, day));
  if (forIds.some((x) => !living.some((m) => m.member_id === x))) fail(50112, "勾的人要是那時候住在這個家的室友");
  // 「為誰做」不能勾那天登記不在家的人
  if (forIds.some((x) => x !== me.member_id && living.find((m) => m.member_id === x)!.away)) fail(51305, "勾到的人那天登記了不在家");
  if (off && living.find((m) => m.member_id === me.member_id)?.away) fail(50114, "那天你登記了不在家，不能同一天登記做家事");
  const payers = forIds.filter((x) => x !== me.member_id);
  if (!payers.length) {
    if (off) fail(51306, "清單外的事要勾至少一個要付錢的人");
    return null;   // 只為自己做：記成完成紀錄就好，沒有交易
  }
  const quote = quoteOf(h, b.quote);
  const hist = off ? [] : await history(db, h, Number(b.chore_type_id));
  const usual = hist.length ? T.defaults(hist, s).points : null;
  const job = await db.first<{ job_id: number }>(
    `INSERT INTO job (house_id, doer_id, chore_type_id, done_id, title, day, done_at, minutes, difficulty, reluctance, points, usual_points, note, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE ? = 0 OR NOT EXISTS (SELECT 1 FROM job WHERE house_id = ? AND doer_id = ? AND title = ? AND created_at > ? AND withdrawn_at IS NULL) RETURNING job_id`,
    h.house_id, me.member_id, off ? null : Number(b.chore_type_id), b.done_id ?? null, title, day, b.done_at,
    s.minutes, s.difficulty, s.reluctance, s.points, usual, note, now, off ? 1 : 0, h.house_id, me.member_id, title, now - 10);
  if (!job) fail(50115, "你剛剛已經登記過這件家事了");   // 連按：10 秒內同一個人、同一件事只算一筆（清單上的在 completeChore 擋）
  // 超過平常 1.5 倍的要他親自按同意，沉默不算。同一天同一件事對同一個人重複登記的加起來算（不然可以拆成好幾筆小的）
  let limit: number | null = null, before = new Map<number, number>();
  if (!off) {
    const c = await db.first<{ p: number }>(`SELECT full_points AS p FROM chore_type WHERE chore_type_id = ?`, Number(b.chore_type_id));
    limit = +((usual ?? c!.p) * T.ASK_OVER).toFixed(2);
    before = new Map((await db.all<{ payer_id: number; pts: number }>(`SELECT l.payer_id, SUM(COALESCE(l.final_points, x.points)) AS pts FROM job_line l JOIN job x ON x.job_id = l.job_id
      WHERE x.house_id = ? AND x.doer_id = ? AND x.chore_type_id = ? AND x.day = ? AND x.job_id <> ? AND x.withdrawn_at IS NULL AND l.state <> 'withdrawn' GROUP BY l.payer_id`,
      h.house_id, me.member_id, Number(b.chore_type_id), day, job!.job_id)).map((r) => [r.payer_id, r.pts]));
  }
  const left = (id: number) => (limit == null ? null : Math.max(0, limit - (before.get(id) ?? 0)));
  const ask = payers.filter((id) => off || s.points > left(id)!);
  const share = 1 / forIds.length;
  await db.batch([
    db.prep(`INSERT INTO job_line (job_id, payer_id, share, deadline, wait_id, ask_over) SELECT ?, json_extract(value, '$[0]'), ?, json_extract(value, '$[1]'), json_extract(value, '$[0]'), json_extract(value, '$[2]') FROM json_each(?)`,
      job!.job_id, share, JSON.stringify(payers.map((id) => [id, ask.includes(id) ? null : now + T.UNSEEN_WINDOW, left(id)]))),
    ...ask.map((id) => notify(db, h.house_id, "consent", now, { to: id, by: me.member_id, data: { job_id: job!.job_id } })),
    db.prep(`INSERT INTO job_offer (job_id, payer_id, by_id, side, minutes, difficulty, reluctance, points, quote, at)
      VALUES (?, NULL, ?, 'doer', ?, ?, ?, ?, ?, ?)`, job!.job_id, me.member_id, s.minutes, s.difficulty, s.reluctance, s.points, quote, now),
  ]);
  return { job_id: job!.job_id, points: s.points, payers, ask };
}

// ---------------------------------------------------------------- 回應

async function loadLine(db: Db, h: HouseRow, jobId: number, payerId: number) {
  const j = await db.first<Job>(`SELECT job_id, doer_id, chore_type_id, title, day, points, withdrawn_at, created_at FROM job WHERE job_id = ? AND house_id = ?`,
    jobId, h.house_id);
  if (!j) fail(51310, "找不到這筆");
  const l = await db.first<Line>(`SELECT * FROM job_line WHERE job_id = ? AND payer_id = ?`, jobId, payerId);
  if (!l) fail(51310, "找不到這筆");
  const os = await db.all<T.Offer & { payer_id: number | null }>(
    `SELECT side, points, at, payer_id FROM job_offer WHERE job_id = ? AND (payer_id IS NULL OR payer_id = ?) ORDER BY at, offer_id`, jobId, payerId);
  return { j: j!, l: l!, os };
}

const decide = (db: Db, jobId: number, payerId: number, pts: number, how: string, now: number) =>
  db.prep(`UPDATE job_line SET state = 'done', final_points = ?, how = ?, decided_at = ?, deadline = NULL, wait_id = NULL
    WHERE job_id = ? AND payer_id = ? AND state IN ('open', 'talk', 'vote')`, pts, how, now, jobId, payerId);

/** 投票的人：現在還住著、當事人以外的室友 */
async function voters(db: Db, h: HouseRow, j: Job, payerId: number, now: number) {
  const today = dayOf(h.tz, now);
  return (await db.all<{ member_id: number }>(`SELECT member_id FROM member WHERE house_id = ? AND move_in <= ? AND (move_out IS NULL OR move_out > ?)`,
    h.house_id, today, today)).map((r) => r.member_id).filter((x) => x !== j.doer_id && x !== payerId);
}

/**
 * 當事人的動作：
 *   agree   接受對方最新喊的分數
 *   counter 調拉桿還價（適應期要附報價）；喊到對方喊過的就直接成交
 *   to_vote 雙方各喊過 2 次以後，交給大家投票
 */
export async function respond(db: Db, h: HouseRow, me: Me, jobId: number, payerId: number, b: any, now: number) {
  await due(db, h, now);
  const { j, l, os } = await loadLine(db, h, jobId, payerId);
  if (j.withdrawn_at) fail(51311, "做的人已經撤回這筆了");
  const side = me.member_id === payerId ? "payer" : me.member_id === j.doer_id ? "doer" : null;
  if (!side) fail(51312, "只有做的人和要付錢的人能回應");
  if (l.state === "done") fail(51313, "這筆已經成立了");
  if (l.state === "vote") fail(51314, "已經交給大家投票了，等結果");
  const action = String(b?.action ?? "");
  if (action === "agree") {
    const other = os.filter((o) => o.side !== side);
    if (!other.length) fail(51315, "對方還沒喊分數");
    await db.batch([decide(db, jobId, payerId, T.latest(other), "agree", now)]);
    return { state: "done", final_points: T.latest(other) };
  }
  if (action === "counter") {
    if (side === "doer" && l.state === "open") fail(51316, "對方還沒還價；要改分數可以撤回重登");
    const s = sliders(b);
    const quote = quoteOf(h, b.quote);
    const hit = T.meets(os, side!, s.points);
    const stmts = [db.prep(`INSERT INTO job_offer (job_id, payer_id, by_id, side, minutes, difficulty, reluctance, points, quote, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, jobId, payerId, me.member_id, side, s.minutes, s.difficulty, s.reluctance, s.points, quote, now)];
    if (hit != null) stmts.push(decide(db, jobId, payerId, hit, "meet", now));
    else stmts.push(db.prep(`UPDATE job_line SET state = 'talk', deadline = ?, wait_id = ?, seen_at = NULL WHERE job_id = ? AND payer_id = ?`,
      // 輪到付錢的人，而且喊的分數超過平常：一樣要他按同意；清單外的（沒有「平常」可以比）也是
      side === "doer" && (j.chore_type_id == null || (l.ask_over != null && s.points > l.ask_over)) ? null : now + T.UNSEEN_WINDOW, side === "payer" ? j.doer_id : payerId, jobId, payerId));
    await db.batch(stmts);
    return hit != null ? { state: "done", final_points: hit } : { state: "talk", points: s.points };
  }
  if (action === "to_vote") {
    if (!T.canVote(os)) fail(51317, "雙方各喊過 2 次以後才能交給大家投票");
    const vs = await voters(db, h, j, payerId, now);
    if (!vs.length) {   // 沒有別人能投（例如兩個人住）：取平均
      const pts = T.voteResult(os, { doer: 0, payer: 0 });
      await db.batch([decide(db, jobId, payerId, pts, "vote", now)]);
      return { state: "done", final_points: pts };
    }
    await db.run(`UPDATE job_line SET state = 'vote', deadline = ?, wait_id = NULL WHERE job_id = ? AND payer_id = ? AND state = 'talk'`, now + T.TALK_WINDOW, jobId, payerId);
    return { state: "vote" };
  }
  fail(51318, "不認得這個動作");
}

/** 投票（匿名）：支持做的人的分數或付錢的人的分數；投完前可以改；大家都投了就馬上出結果 */
export async function vote(db: Db, h: HouseRow, me: Me, jobId: number, payerId: number, side: unknown, now: number) {
  await due(db, h, now);
  const { j, l, os } = await loadLine(db, h, jobId, payerId);
  if (l.state !== "vote") fail(51319, "這筆不在投票中");
  if (side !== "doer" && side !== "payer") fail(51320, "要選支持哪一邊");
  const vs = await voters(db, h, j, payerId, now);
  if (!vs.includes(me.member_id)) fail(51321, "當事人不能投；要是現在住在這裡的室友才能投");
  await db.run(`INSERT INTO job_vote (job_id, payer_id, voter_id, side, at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (job_id, payer_id, voter_id) DO UPDATE SET side = excluded.side, at = excluded.at`, jobId, payerId, me.member_id, side, now);
  const got = await db.all<{ voter_id: number; side: string }>(`SELECT voter_id, side FROM job_vote WHERE job_id = ? AND payer_id = ?`, jobId, payerId);
  if (vs.every((v) => got.some((g) => g.voter_id === v))) {
    const pts = T.voteResult(os, { doer: got.filter((g) => g.side === "doer").length, payer: got.filter((g) => g.side === "payer").length });
    await db.batch([decide(db, jobId, payerId, pts, "vote", now)]);
    return { state: "done", final_points: pts };
  }
  return { state: "vote" };
}

/** 做的人撤回整件事（還沒結算的才行） */
export async function withdraw(db: Db, h: HouseRow, me: Me, jobId: number, now: number) {
  const j = await db.first<Job>(`SELECT job_id, doer_id, withdrawn_at FROM job WHERE job_id = ? AND house_id = ?`, jobId, h.house_id);
  if (!j) fail(51310, "找不到這筆");
  if (j!.doer_id !== me.member_id) fail(51322, "只有做的人能撤回");
  if (j!.withdrawn_at) return { ok: true };
  if (await db.first(`SELECT 1 AS x FROM job_line WHERE job_id = ? AND settled_in IS NOT NULL`, jobId)) fail(51307, "這筆已經結算過了，不能再改");
  await db.batch([
    db.prep(`UPDATE job SET withdrawn_at = ? WHERE job_id = ?`, now, jobId),
    db.prep(`UPDATE job_line SET state = 'withdrawn', deadline = NULL, wait_id = NULL WHERE job_id = ?`, jobId),
  ]);
  return { ok: true };
}

/** 他打開 App 看到了：輪到他回應的，從現在起最多再等 48 小時（清單外的沒有期限，要按同意） */
export const seenStmts = (db: Db, h: HouseRow, mid: number, now: number) => [
  db.prep(`UPDATE job_line SET seen_at = ?, deadline = MIN(deadline, ?) WHERE wait_id = ? AND seen_at IS NULL AND state IN ('open', 'talk')
    AND job_id IN (SELECT job_id FROM job WHERE house_id = ?)`, now, now + T.TALK_WINDOW, mid, h.house_id),
];

/** 解散、最後一次結算：一直沒按同意的不算；還在談的照最新喊的 */
export const closeAll = (db: Db, h: HouseRow, now: number) => db.batch([
  db.prep(`UPDATE job_line SET state = 'withdrawn', wait_id = NULL WHERE state IN ('open', 'talk') AND deadline IS NULL AND job_id IN (SELECT job_id FROM job WHERE house_id = ?)`, h.house_id),
  db.prep(`UPDATE job_line SET deadline = ? WHERE state IN ('open', 'talk', 'vote') AND deadline IS NOT NULL AND job_id IN (SELECT job_id FROM job WHERE house_id = ?)`, now, h.house_id),
]);

/** 到期的：open／talk 照最新喊的成立，vote 照票數出結果。一次查、一次寫（D1 一次請求的查詢數有上限） */
export async function due(db: Db, h: HouseRow, now: number) {
  const rows = await db.all<{ job_id: number; payer_id: number; state: string; offers: string; votes: string | null }>(
    `SELECT l.job_id, l.payer_id, l.state,
       (SELECT json_group_array(json_object('side', o.side, 'points', o.points, 'at', o.at)) FROM job_offer o
         WHERE o.job_id = l.job_id AND (o.payer_id IS NULL OR o.payer_id = l.payer_id)) AS offers,
       (SELECT group_concat(v.side) FROM job_vote v WHERE v.job_id = l.job_id AND v.payer_id = l.payer_id) AS votes
     FROM job_line l CROSS JOIN job j ON j.job_id = l.job_id   -- CROSS JOIN：先找到期的那幾條，再看是不是這個家的
     WHERE j.house_id = ? AND l.state IN ('open', 'talk', 'vote') AND l.deadline IS NOT NULL AND l.deadline <= ? LIMIT 200`, h.house_id, now);
  if (!rows.length) return 0;
  const out = rows.map((r) => {
    const os = JSON.parse(r.offers) as T.Offer[];
    if (r.state !== "vote") return { j: r.job_id, p: r.payer_id, pts: T.latest(os), how: "silent" };
    const vs = r.votes ? r.votes.split(",") : [];
    return { j: r.job_id, p: r.payer_id, pts: T.voteResult(os, { doer: vs.filter((x) => x === "doer").length, payer: vs.filter((x) => x === "payer").length }), how: "vote" };
  });
  const v = JSON.stringify(out);
  const pick = (k: string) => `(SELECT json_extract(x.value, '$.${k}') FROM json_each(?) x
    WHERE json_extract(x.value, '$.j') = job_line.job_id AND json_extract(x.value, '$.p') = job_line.payer_id)`;
  await db.run(`UPDATE job_line SET state = 'done', final_points = ${pick("pts")}, how = ${pick("how")}, decided_at = ?, deadline = NULL, wait_id = NULL
    WHERE state IN ('open', 'talk', 'vote') AND job_id IN (SELECT json_extract(value, '$.j') FROM json_each(?)) AND EXISTS (SELECT 1 FROM json_each(?) x
      WHERE json_extract(x.value, '$.j') = job_line.job_id AND json_extract(x.value, '$.p') = job_line.payer_id)`, v, v, now, v, v);
  return out.length;
}

// ---------------------------------------------------------------- 結算

/**
 * 這次結算要併進來的第二層：已經成立、還沒結算、做的那天在這期結束前、那天的私人每分價已經定下來的。
 * 付錢的人 +錢、做的人 −錢；每條都是整數元，加起來剛好是 0。
 */
export async function forSettle(db: Db, h: HouseRow, end: string, now: number, priceAt: (day: string) => number | null) {
  const rows = await db.all<{ job_id: number; payer_id: number; share: number; final_points: number; doer_id: number; day: string;
    title: string | null; chore: string | null }>(
    `SELECT l.job_id, l.payer_id, l.share, l.final_points, j.doer_id, j.day, j.title, c.name AS chore
     FROM job_line l JOIN job j ON j.job_id = l.job_id LEFT JOIN chore_type c ON c.chore_type_id = j.chore_type_id
     WHERE j.house_id = ? AND l.state = 'done' AND l.settled_in IS NULL AND j.day < ?`, h.house_id, end);
  const sum = new Map<number, number>();
  const items = new Map<number, { job: number; what: string; with: number; pts: number; money: number }[]>();
  const lines: { j: number; p: number; m: number }[] = [];
  for (const r of rows) {
    const price = priceAt(r.day);
    if (price == null) continue;   // 適應期的價還沒定：等定了再併
    const m = T.lineMoney(r.final_points, price, r.share);
    lines.push({ j: r.job_id, p: r.payer_id, m });
    sum.set(r.payer_id, (sum.get(r.payer_id) ?? 0) + m);
    sum.set(r.doer_id, (sum.get(r.doer_id) ?? 0) - m);
    const what = r.title ?? r.chore ?? "";
    const pts = +(r.final_points * r.share).toFixed(2);
    (items.get(r.payer_id) ?? items.set(r.payer_id, []).get(r.payer_id)!).push({ job: r.job_id, what, with: r.doer_id, pts, money: m });
    (items.get(r.doer_id) ?? items.set(r.doer_id, []).get(r.doer_id)!).push({ job: r.job_id, what, with: r.payer_id, pts: -pts, money: -m });
  }
  return { sum, items, lines };
}

export const markSettled = (db: Db, periodId: number, lines: { j: number; p: number; m: number }[]) =>
  db.prep(`UPDATE job_line SET settled_in = ?, money = (SELECT json_extract(x.value, '$.m') FROM json_each(?) x
      WHERE json_extract(x.value, '$.j') = job_line.job_id AND json_extract(x.value, '$.p') = job_line.payer_id)
    WHERE settled_in IS NULL AND job_id IN (SELECT json_extract(value, '$.j') FROM json_each(?)) AND EXISTS (SELECT 1 FROM json_each(?) x
      WHERE json_extract(x.value, '$.j') = job_line.job_id AND json_extract(x.value, '$.p') = job_line.payer_id)`,
    periodId, ...Array(3).fill(JSON.stringify(lines)));

// ---------------------------------------------------------------- 給畫面看

/**
 * 總覽要的：還沒結算的、最近 7 天的交易（結算過的在帳單明細裡看得到；一天到晚重抓，不能越用越大），每條的狀態、雙方喊過的分數；
 * 報價只給喊的人自己看（適應期別人看不到），投票只給總共幾人投了；自己的報價和投了哪邊由 mine() 經 /me 給本人。
 */
export async function overview(db: Db, h: HouseRow, meId: number | null, now: number) {
  const since = addDays(dayOf(h.tz, now), -7);
  const rows = await db.all<{ job: string }>(
    `SELECT json_object('job_id', j.job_id, 'doer_id', j.doer_id, 'chore_type_id', j.chore_type_id, 'title', j.title, 'day', j.day,
       'done_at', j.done_at, 'minutes', j.minutes, 'difficulty', j.difficulty, 'reluctance', j.reluctance, 'points', j.points,
       'usual_points', j.usual_points, 'note', j.note, 'withdrawn_at', j.withdrawn_at,
       'lines', (SELECT json_group_array(json_object('payer_id', l.payer_id, 'share', l.share, 'state', l.state, 'deadline', l.deadline,
          'final_points', l.final_points, 'how', l.how, 'settled_in', l.settled_in, 'money', l.money,
          'wait_id', l.wait_id, 'seen_at', l.seen_at, 'ask_over', l.ask_over,
          'votes', (SELECT COUNT(*) FROM job_vote v WHERE v.job_id = l.job_id AND v.payer_id = l.payer_id),
          'my_vote', (SELECT v.side FROM job_vote v WHERE v.job_id = l.job_id AND v.payer_id = l.payer_id AND v.voter_id = ?)))
          FROM job_line l WHERE l.job_id = j.job_id),
       'offers', (SELECT json_group_array(json_object('payer_id', o.payer_id, 'side', o.side, 'by_id', o.by_id, 'minutes', o.minutes,
          'difficulty', o.difficulty, 'reluctance', o.reluctance, 'points', o.points, 'at', o.at,
          'quote', CASE WHEN o.by_id = ? THEN o.quote END)) FROM job_offer o WHERE o.job_id = j.job_id)) AS job
     FROM job j WHERE j.job_id IN (SELECT x.job_id FROM job x WHERE x.house_id = ? AND x.day >= ?
         UNION SELECT l.job_id FROM member m JOIN job_line l ON l.payer_id = m.member_id WHERE m.house_id = ? AND l.settled_in IS NULL AND l.state <> 'withdrawn')
     ORDER BY j.done_at DESC, j.job_id DESC LIMIT 100`, meId ?? -1, meId ?? -1, h.house_id, since, h.house_id);
  return rows.map((r) => {
    const j = JSON.parse(r.job);
    j.lines = JSON.parse(typeof j.lines === "string" ? j.lines : JSON.stringify(j.lines));
    j.offers = JSON.parse(typeof j.offers === "string" ? j.offers : JSON.stringify(j.offers));
    for (const l of j.lines) {
      const os = j.offers.filter((o: any) => o.payer_id == null || o.payer_id === l.payer_id);
      l.can_vote = l.state === "talk" && T.canVote(os);
      const e = T.extremes(os);
      l.doer_min = e.doerMin; l.payer_max = e.payerMax;
    }
    for (const x of [j, ...j.lines, ...j.offers]) for (const k in x) if (x[k] === null) delete x[k];   // 空的欄位不送
    return j;
  });
}

/** 只給本人：自己喊過的報價（適應期別人看不到）、自己投了哪邊 */
export async function mine(db: Db, h: HouseRow, meId: number) {
  const [quotes, votes] = await Promise.all([
    db.all<{ offer_id: number; quote: number }>(`SELECT o.offer_id, o.quote FROM job_offer o JOIN job j ON j.job_id = o.job_id
      WHERE j.house_id = ? AND o.by_id = ? AND o.quote IS NOT NULL`, h.house_id, meId),
    db.all<{ job_id: number; payer_id: number; side: string }>(`SELECT v.job_id, v.payer_id, v.side FROM job_vote v JOIN job j ON j.job_id = v.job_id
      WHERE j.house_id = ? AND v.voter_id = ?`, h.house_id, meId),
  ]);
  return { quotes, votes };
}
