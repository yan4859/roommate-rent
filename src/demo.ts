// 一鍵試玩：產生一個已經住了四個人、記了一個多月的家，路過的人不用拉室友就能看懂。
//
// 只寫原始紀錄（誰做了什麼、誰不在家、哪筆還在談），日期都相對於今天；
// 金額一律不寫：第一次打開時，跟一般的家走同一套結算，看到的數字就是真的算出來的。
// 四個人的個人代碼都給試玩的人，可以切換身分看每個人的帳單。7 天後自動刪（index.ts 的 cron）。

import { DEFAULT_CHORES, DEFAULT_CHORES_EN, DEFAULT_TREATS, DEFAULT_TREATS_EN, EXPORT_VERSION, importHouse } from "./house.ts";
import { hashCode, newMemberCode } from "./auth.ts";
import type { Db } from "./db.ts";
import * as L from "./ledger.ts";
import * as T from "./trade.ts";
import { addDays, dayOf, dayStart } from "./time.ts";

const TZ = "Asia/Taipei";
const TEXT = {
  zh: { house: "試玩的家", names: ["小安", "阿哲", "小雨", "阿凱"], rooms: ["主臥", "雅房 A", "雅房 B", "雅房 C"], commons: ["客廳", "廚房"],
    mirror: "鏡子沒擦到", shelf: "組裝書櫃", curry: "煮了咖哩，大家都有", drink: "飲料打翻沒擦" },
  en: { house: "Demo home", names: ["Ann", "Ben", "Chloe", "Dan"], rooms: ["Main bedroom", "Room A", "Room B", "Room C"], commons: ["Living room", "Kitchen"],
    mirror: "The mirror was missed", shelf: "Built a bookshelf", curry: "Made curry for everyone", drink: "Spilled a drink and left it" },
};
const RENT = 26_000, ROOMS = [6000, 5500, 5000, 4500];   // 公共 5,000，每人 1,250

/** 試玩的家的原始資料，格式跟匯出檔一樣。me = 1（小安）是試玩的人：主人兼代收人 */
export function demoData(lang: "zh" | "en", now: number) {
  const x = TEXT[lang], today = dayOf(TZ, now);
  let first = addDays(today, -38);
  while (Number(first.slice(8)) > 28) first = addDays(first, -1);   // 每期起始日只能是 1～28 號
  const pd = Number(first.slice(8)), p1 = L.cycleOf(first, pd).end;
  const at = (d: string, hh: number, mm = 0) => dayStart(TZ, d) + hh * 3600 + mm * 60;
  const D = (n: number) => addDays(first, n), yest = addDays(today, -1);
  const t0 = at(first, 0);
  const ids = [1, 2, 3, 4];
  const defs = lang === "en" ? DEFAULT_CHORES_EN : DEFAULT_CHORES;
  const [TRASH, MOP, BATH, , DISH, COOK] = [1, 2, 3, 4, 5, 6];
  const chores = defs.map(([name, kind, interval, minutes, dirty, reluctance], i) => ({ id: i + 1, name, kind, interval, minutes, dirty, reluctance,
    points: T.points(minutes, dirty, reluctance) }));

  const out: Record<string, any> = {
    format: "roommate-rent", version: EXPORT_VERSION, exported_at: now,
    house: { name: x.house, total_rent: RENT, start_month: first.slice(0, 7), tz: TZ, ledger_from: first, created_at: at(first, 10), owner_member: 1,
      price_suggested: 35, price_fix_at: at(D(1), 10) },
    member: ids.map((i) => ({ member_id: i, name: x.names[i - 1], move_in: first })),
    space: [...ids.map((i) => ({ space_id: i, name: x.rooms[i - 1], kind: "private", ping: 4, owner_id: i, private_rent: ROOMS[i - 1] })),
      ...x.commons.map((name, i) => ({ space_id: 5 + i, name, kind: "common", ping: 5 }))],
    house_setting: [], chore_confirm: [], presence_event: [], presence_daily: [], settlement: [], settlement_line: [], settlement_transfer: [],
    house_rev: [{ from_day: first, total_rent: RENT, period_day: pd, notice_days: 30, usage_enabled: 0, floor_ratio: 0.1, changed_at: t0 }],
    space_rev: ids.map((i) => ({ space_id: i, from_day: first, private_rent: ROOMS[i - 1] })),
    tenancy: ids.map((i) => ({ member_id: i, space_id: i, from_day: first })),
    treat_item: (lang === "en" ? DEFAULT_TREATS_EN : DEFAULT_TREATS).map(([name, unit, price], i) => ({ treat_id: i + 1, name, unit, price })),
    chore_type: chores.map((c) => ({ chore_type_id: c.id, name: c.name, kind: c.kind, interval_days: c.interval, full_points: c.points, active_from: t0,
      minutes: c.minutes, dirty: c.dirty, effort: c.reluctance <= 1.3 ? c.reluctance : null, reluctance: c.reluctance, photo_rule: "none" })),
    chore_rev: chores.map((c) => ({ chore_type_id: c.id, from_day: first, full_points: c.points, interval_days: c.interval, sharers: "[]" })),
    period: [{ period_id: 1, start_day: first, end_day: p1 }],
    bill_line: ids.map((i) => { const base = ROOMS[i - 1] + 1250; return { period_id: 1, member_id: i, base, layer1: 0, layer2: 0, mess: 0, trueup: 0, refund: 0,
      total: base, cash: 0, detail: "{}", paid_at: at(D(1), 20), paid_method: i === 1 ? "cash" : "transfer", marked_by: 1 }; }),
    absence: [0, 1, 2, 3, 4].map((k) => ({ member_id: 4, day: D(10 + k), kind: "away", created_at: at(D(9), 21) })),
    guest: [0, 1].map((k) => ({ guest_id: k + 1, host_id: 2, day: D(20 + k), count: 1, registered_by: 2, created_at: at(D(20), 22) })),
    chore_done: [], chore_done_with: [], chore_rating: [], job: [], job_line: [], job_offer: [], mess: [], mess_causer: [], mess_vote: [],
  };

  // ---- 家事：48 小時以前的已經定分；最近的還在評分
  const log = (chore: number, who: number, t: number, opt: { pending?: boolean } = {}) => {
    const c = chores[chore - 1], id = out.chore_done.length + 1;
    const open = c.kind === "periodic" && (opt.pending || t > now - 48 * 3600);
    out.chore_done.push({ done_id: id, chore_type_id: chore, member_id: who, done_at: t, recorded_at: t, points: c.points, raw_points: c.points,
      is_outsourced: 0, status: open ? "pending" : "confirmed", factor: open ? null : 1 });
    return id;
  };
  const span = Math.round((Date.parse(yest) - Date.parse(first)) / 86400e3);
  const trash = [1, 2, 1, 3, 1, 2, 3], mop = [3, 2, 3, 1];
  for (let d = 1, i = 0; d < span; d += 2, i++) log(TRASH, trash[i % trash.length], at(D(d), 21, 10));
  for (let d = 4, i = 0; d < span - 2; d += 5, i++) log(MOP, mop[i % mop.length], at(D(d), 15, 30));
  // 刷浴室：有一次大家覺得只有 7 成（打開時照一般的規則定分，留言看得到）
  const b1 = log(BATH, 1, at(D(7), 11), { pending: true });
  for (const [rater, level, comment] of [[2, 0.7, x.mirror], [3, 0.7, null], [4, 1, null]] as const)
    out.chore_rating.push({ done_id: b1, rater_id: rater, level, comment, rated_at: at(D(8), 9) });
  log(BATH, 3, at(D(16), 14));
  log(BATH, 2, at(D(28), 16));
  // 昨天小雨刷浴室，說小安也一起：等他確認才平分。清冰箱一直沒人做，分數越堆越高
  const b2 = log(BATH, 3, at(yest, 16));
  out.chore_done_with.push({ done_id: b2, member_id: 1, state: "asked", at: at(yest, 16) });
  log(TRASH, 2, at(yest, 21, 10));

  // ---- 幫人做的事
  type J = { chore?: number; title?: string; who: number; t: number; m: number; d?: number; r?: number; for?: number[]; note?: string; open?: number[]; usual?: number };
  const job = (j: J) => {
    const d = j.d ?? 1, r = j.r ?? 1, pts = T.points(j.m, d, r), id = out.job.length + 1, f = j.for ?? ids;
    out.job.push({ job_id: id, doer_id: j.who, chore_type_id: j.chore ?? null, done_id: j.chore ? log(j.chore, j.who, j.t) : null, title: j.title ?? null,
      day: dayOf(TZ, j.t), done_at: j.t, minutes: j.m, difficulty: d, reluctance: r, points: pts, usual_points: j.usual ?? null, note: j.note ?? null, created_at: j.t });
    if (j.chore) Object.assign(out.chore_done.at(-1), { points: pts, raw_points: pts, note: j.note ?? null });
    out.job_offer.push({ offer_id: id, job_id: id, by_id: j.who, side: "doer", minutes: j.m, difficulty: d, reluctance: r, points: pts, at: j.t });
    for (const p of f) if (p !== j.who) out.job_line.push(j.open?.includes(p)
      ? { job_id: id, payer_id: p, share: 1 / f.length, state: "open", wait_id: p, ask_over: (j.usual ?? pts) * T.ASK_OVER,
          deadline: pts > (j.usual ?? pts) * T.ASK_OVER ? null : j.t + T.UNSEEN_WINDOW }
      : { job_id: id, payer_id: p, share: 1 / f.length, state: "done", final_points: pts, how: "agree", decided_at: j.t + 3600 });
  };
  for (const [d, who] of [[3, 1], [9, 3], [18, 1], [25, 2]]) job({ chore: DISH, who, t: at(D(d), 20, 30), m: 10 });
  for (const [d, who] of [[5, 2], [17, 2], [23, 4]]) job({ chore: COOK, who, t: at(D(d), 19), m: 30 });
  job({ title: x.shelf, who: 2, t: at(D(21), 14), m: 60, d: 1.3, for: [4] });
  job({ chore: DISH, who: 1, t: at(addDays(today, -4), 20, 30), m: 10 });
  // 昨晚阿哲煮了一大鍋，比平常多：等小安和阿凱看過
  job({ chore: COOK, who: 2, t: at(yest, 19), m: 60, d: 1.3, note: x.curry, open: [1, 4], usual: T.points(30, 1, 1) });

  // ---- 髒亂：以前一筆收好了；昨晚一筆等大家填
  const unit = chores[MOP - 1].points / chores[MOP - 1].interval;
  const mess = (id: number, day: string, by: number, from: number, k: number, more: object) => {
    const t = at(day, 21, 30);
    out.mess.push({ mess_id: id, chore_type_id: MOP, reporter_id: by, day, reported_at: t, unit, k, reserve_until: t + 3600, reserved: 0, ...more });
    out.mess_causer.push({ mess_id: id, member_id: from, removed: 0, seen_at: (more as any).k_final != null ? t : null });
    out.mess_vote.push({ mess_id: id, voter_id: by, k, at: t });
  };
  mess(1, D(24), 1, 4, 3, { k_final: 3, cleaner_id: 1, cleaned_at: at(D(25), 10) });
  mess(2, yest, 3, 4, 4, { vote_deadline: at(yest, 21, 30) + T.UNSEEN_WINDOW, note: x.drink });
  return out;
}

export async function createDemo(db: Db, lang: "zh" | "en", now: number) {
  const data = demoData(lang, now);
  const codes = data.member.map((m: any) => ({ id: m.member_id as number, name: m.name as string, code: newMemberCode() }));
  const hashed = await Promise.all(codes.map(async (c: any) => ({ id: c.id, hash: await hashCode(c.code) })));
  const r = await importHouse(db, data, now, { codes: hashed, demo: true });
  return { token: r.token, members: codes.map((c: any) => ({ member_id: c.id + r.member_offset, name: c.name, code: c.code })) };
}
