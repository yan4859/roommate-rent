// 搬走的人的最後結算單：一張、最後一個金額。
//
// 最後一期還沒結算以前是估算：已經開的帳單（還沒標記的）＋ 這期到搬走那天為止的調整 ＋ 還沒開帳單的通知期房租。
// 都結算完就是正式金額：等於他所有還沒標記的帳單加起來，按一次「結清」全部標記。

import * as L from "./ledger.ts";
import type { snapshot } from "./books.ts";
import type { Row as Mess } from "./mess.ts";
import { addDays } from "./time.ts";

type Snap = Awaited<ReturnType<typeof snapshot>>;
type JobLine = { payer_id: number; share: number; state: string; final_points: number | null; settled_in: number | null };
type Job = { doer_id: number; day: string; points: number; withdrawn_at: unknown; lines: JobLine[]; offers: { payer_id: number | null; points: number; at: number }[] };

export type Sheet = {
  member_id: number; status: "estimate" | "final" | "settled"; total: number; ready_on: string | null;
  bills: { period_id: number; start: string; end: string; total: number }[];
  trueup: number; layer1: number; layer2: number; mess: number; notice: number; notice_days: number; notice_end: string | null;
  owe_points: number; done_points: number; layer2_unknown: boolean;
};

export function finalSheets(snap: Snap, members: { member_id: number; move_out: string | null; notice_end: string | null; hold_room: number | null }[],
  jobs: Job[], messes: Mess[], messNet: Map<number, number>, priceAt: (day: string) => number | null, loose = false): Sheet[] {   // loose：解散後還有東西沒結束，大家的金額都可能再變
  const P = snap.period, today = snap.ld.today;
  if (!P) return [];
  const out: Sheet[] = [];
  for (const m of members) {
    if (!m.move_out || m.move_out > P.end) continue;   // 還要住到下一期：等最後一期再出
    const id = m.member_id;
    const bills = [...snap.unpaid, ...snap.bills].filter((b) => b.member_id === id && b.paid_at == null && b.rest !== 0)
      .map((b) => ({ period_id: b.period_id as number, start: b.start_day as string, end: b.end_day as string, total: b.rest as number }));

    // 第二層：還沒進帳單的（還在談的照最新喊的）
    let l2 = 0, unknown = false, waiting = loose;
    for (const j of jobs) {
      if (j.withdrawn_at) continue;
      for (const l of j.lines) {
        if (l.settled_in != null || l.state === "withdrawn" || (l.payer_id !== id && j.doer_id !== id)) continue;
        waiting = true;
        const price = priceAt(j.day);
        if (price == null) { unknown = true; continue; }
        const last = j.offers.filter((o) => o.payer_id == null || o.payer_id === l.payer_id).sort((a, b) => a.at - b.at).at(-1);
        const x = Math.round((l.final_points ?? last?.points ?? j.points) * price * l.share);
        l2 += l.payer_id === id ? x : -x;
      }
    }
    if (messes.some((x) => x.voided_at == null && ((x.owe_settled_in == null && x.causers.some((c) => c.id === id && !c.removed))
      || (x.cleaned_at != null && x.clean_settled_in == null && (x.cleaner_id === id || x.withs.includes(id)))))) waiting = true;
    if (snap.ld.recs.some((r) => r.settled_in == null && r.day >= snap.ld.origin && (r.member_id === id || r.withs.includes(id)))) waiting = true;

    // 這期：住到搬走那天為止該做的 − 做了的；實際住的天數的房租 − 期初預繳的
    const owe = snap.led.owe(P.start, P.end).get(id) ?? 0, live = snap.live[id];
    const billed = snap.bills.find((b) => b.member_id === id)?.base ?? 0;
    const trueup = Math.round((snap.led.base(P.start, P.end).get(id) ?? 0) - billed);
    const layer1 = Math.round(owe - (live?.done ?? 0));
    const mess = messNet.get(id) ?? 0;
    // 下一期以後的通知期房租（還沒開帳單）
    let notice = 0, days = 0;
    if (m.notice_end && m.hold_room != null) for (let d = P.end; d < m.notice_end; d = addDays(d, 1)) {
      const h = L.calcDay(snap.ld.inp, d).hold.get(id) ?? 0;
      if (h) { notice += h; days++; }
    }
    notice = Math.round(notice);
    const total = bills.reduce((a, b) => a + b.total, 0) + trueup + layer1 + l2 + mess + notice;
    // 這期的帳單還有他預繳的房租（通知期還沒過完、或期中才搬走）：期末才補差，還不是正式的
    const final = m.move_out <= P.start && !waiting && !notice && !billed && !trueup;
    const until = m.notice_end && m.notice_end > P.end ? L.periods(P.start, snap.ld.inp.pd, m.notice_end).at(-1)!.end : P.end;
    if (final && !total && !bills.length && addDays(m.notice_end && m.notice_end > m.move_out ? m.notice_end : m.move_out, 60) < today) continue;   // 結清很久了：不用再顯示。還有帳單、只是正負剛好抵掉的，要留著給人按結清
    out.push({ member_id: id, status: !final ? "estimate" : total || bills.length ? "final" : "settled", total, ready_on: final ? null : until, bills,
      trueup, layer1, layer2: l2, mess, notice, notice_days: days, notice_end: m.notice_end,
      owe_points: Math.round((snap.led.owePoints(P.start, P.end).get(id) ?? 0) * 10) / 10, done_points: Math.round((live?.done_points ?? 0) * 10) / 10,
      layer2_unknown: unknown });
  }
  return out;
}
