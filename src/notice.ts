// 最近發生的事：誰提了什麼、陌生人打開連結、代碼在新裝置用……留 7 天，也是手機通知（push.ts）的來源。
//
// 三類（每個人可以分開關手機通知）：
//   id    跟你的身分有關：有人要換你的代碼、說你失聯、你的代碼在新裝置用。半夜也送
//   act   要你回應：改規則、入住申請、要你同意的帳、髒亂勾到你、收錢確認
//   info  知道就好：帳單開出來、陌生人打開連結……預設不送，一天最多一則

import type { Db } from "./db.ts";

export const KINDS = {
  device: "id", reset_you: "id", lost_you: "id",
  proposal: "act", join: "act", view_ask: "act", consent: "act", mess: "act", paid: "act", handover: "act",
  bill: "info", visit: "info", link: "info", claimed: "info", passed: "info", rejected: "info", blocked: "info", role: "info", advance: "info", voided: "info", away: "info",
} as const;
export type Kind = keyof typeof KINDS;
export const KEEP_DAYS = 7;

export const note = (db: Db, hid: number, kind: Kind, now: number, o: { to?: number | null; by?: number | null; data?: unknown; dedupe?: string } = {}) =>
  db.prep(`INSERT INTO notice (house_id, member_id, by_id, kind, data, dedupe, at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    hid, o.to ?? null, o.by ?? null, kind, JSON.stringify(o.data ?? {}), o.dedupe ?? null, now);

/** 給畫面：全家的和給我的，最近 7 天 */
export const recent = (db: Db, hid: number, mid: number, now: number) =>
  db.all<{ notice_id: number; kind: Kind; by_id: number | null; mine: number; data: string; at: number }>(
    `SELECT notice_id, kind, by_id, member_id IS NOT NULL AS mine, data, at FROM notice
     WHERE house_id = ? AND (member_id IS NULL OR member_id = ?) AND at > ? ORDER BY at DESC, notice_id DESC LIMIT 60`, hid, mid, now - KEEP_DAYS * 86400);

export const purge = (db: Db, now: number) => db.prep(`DELETE FROM notice WHERE at < ?`, now - KEEP_DAYS * 86400);
