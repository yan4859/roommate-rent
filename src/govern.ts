// 同意的規則（docs/設計訪談.md 第 4、5、6 題）：
//
//   改設定、改家事、投票換家主   過半同意就通過；或每個人看到後 7 天內沒人反對（一直沒打開的最多等 14 天）
//                                有人反對、靠過半通過的：下一期才生效，而且至少隔 7 天
//   新室友入住                   過半同意。不會因為沒人回應就通過
//   換代碼、室友失聯             其他人過半同意之後，再等 3 天／7 天，這段時間本人能擋
//   解散、刪除整個家             每個人都要親自同意
//   家主轉給別人、兩個人換房間   當事人同意
//
// 沉默只在「可以改回來的事」算同意；拿不回來的要親自按；動到身分的，本人可以擋。
//
// 套用改動時，所有寫入放在同一批（D1 batch = 同一個交易）：要嘛全部生效，要嘛全部不生效。
// 寫入前先在記憶體裡照順序模擬一次，檢查「房間租金加起來不能超過總租金」這類要看全部改動才知道的規則。

import { Db, AppError, fail } from "./db.ts";
import { type House, MINUTES, DIRTY, EFFORT, suggestPoints } from "./rules.ts";
import { activeMembers, hashCode, newMemberCode, normalizeCode, isCode, type Me } from "./auth.ts";
import { addDays, addMonths, dayOf, dayStart, isDay, monthOf, stamp } from "./time.ts";
import { LIMITS, markDeleted, num, str } from "./house.ts";
import { note } from "./notice.ts";
import * as B from "./books.ts";
import * as L from "./ledger.ts";

export type Op =
  | { op: "house"; name?: string; total_rent?: number; when?: "this" | "next" }
  | { op: "space"; space_id: number; name?: string; ping?: number; private_rent?: number; outside?: number | null; when?: "this" | "next" }
  | { op: "space_add"; name: string; kind: "private" | "common"; ping: number; private_rent?: number | null }
  | { op: "setting"; effective_month: string; usage_enabled: boolean; floor_ratio: number }
  | { op: "chore_add"; name: string; kind: "periodic" | "per_use"; interval_days: number; full_points: number;
      minutes: number | null; dirty: number | null; effort: number | null; photo_rule: string; sharers: number[] }
  | { op: "chore_edit"; chore_type_id: number; name?: string; interval_days?: number; full_points?: number;
      minutes?: number; dirty?: number; effort?: number; photo_rule?: string; sharers?: number[] }
  | { op: "chore_retire"; chore_type_id: number }
  | { op: "treat_add"; name: string; unit: string; price: number }
  | { op: "treat_remove"; treat_id: number }
  | { op: "move_out"; member_id: number; move_out: string }
  | { op: "swap"; member_id: number; space_id: number }
  | { op: "delete_house"; settle?: boolean; day?: string };

const MAX_OPS = 15, MAX_WRITES = 22;   // D1 免費方案一次請求最多 50 個查詢；套用改動時前後還要讀十幾次

// 設定的生效日：房租、房間租金從下一期開始（也可以選這一期）；每期起始日從下一期；其他設定、家事分數從明天開始
const openPeriod = (db: Db, h: House) =>
  db.first<{ start_day: string; end_day: string }>(`SELECT start_day, end_day FROM period WHERE house_id = ? AND settled_at IS NULL ORDER BY start_day LIMIT 1`, h.house_id);

const DAY = 86400;
export const SILENT_DAYS = 7, SILENT_MAX = 14, RESET_WAIT = 3, LOST_WAIT = 7, OBJECT_DAYS = 7;

/** 有人反對、靠過半通過的：下一期生效，而且至少隔 7 天；不到就再下一期 */
export async function laterStart(db: Db, h: House, now: number) {
  const today = dayOf(h.tz, now), min = addDays(today, OBJECT_DAYS), p = await openPeriod(db, h);
  const pd = (await B.revs(db, h)).map((r) => ({ from: r.from_day, day: r.period_day }));
  const first = (h as any).ledger_from ?? today;   // 建家當天還沒開帳單：從帳本第一天算出第一期到哪天
  let d = p?.end_day ?? L.periods(first, pd, addDays(first, 1))[0].end;
  while (d < min) d = L.periods(d, pd, addDays(d, 1))[0].end;
  return d;
}

/** 從 from 起改設定的某一欄：複製那天生效的那一版、改這一欄；之後已經排好的版本也一起改 */
function revStmts(db: Db, hid: number, from: string, col: string, value: number, now: number) {
  const cols = ["total_rent", "period_day", "notice_days", "usage_enabled", "floor_ratio", "private_price"];
  if (!cols.includes(col)) throw new Error(col);
  return [
    db.prep(`INSERT INTO house_rev (house_id, from_day, ${cols.join(", ")}, changed_at)
      SELECT * FROM (SELECT house_id, ?, ${cols.join(", ")}, ? FROM house_rev WHERE house_id = ? AND from_day <= ? ORDER BY from_day DESC LIMIT 1) WHERE 1
      ON CONFLICT (house_id, from_day) DO NOTHING`, from, now, hid, from),
    db.prep(`UPDATE house_rev SET ${col} = ?, changed_at = ? WHERE house_id = ? AND from_day >= ?`, value, now, hid, from),
  ];
}

type Chore = { chore_type_id: number; name: string; active_to: number | null; active_from: number; kind: string;
  interval_days: number; full_points: number; minutes: number | null; dirty: number | null; effort: number | null;
  photo_rule: string; sharer_list: string | null };
export const CHORE_OPS = new Set(["chore_add", "chore_edit", "chore_retire"]);
const PHOTO_RULES = ["none", "optional", "required"];
const sameSet = (a: number[], b: number[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join();

type Space = { space_id: number | null; name: string; kind: string; ping: number; owner_id: number | null; private_rent: number | null; outside: number | null };

async function snapshot(db: Db, h: House, now: number) {
  const [spaces, members, chores, treats, settled, house] = await Promise.all([
    db.all<Space>(`SELECT space_id, name, kind, ping, owner_id, private_rent, outside FROM space WHERE house_id = ?`, h.house_id),
    activeMembers(db, h, now),
    db.all<Chore>(
      `SELECT c.chore_type_id, c.name, c.active_to, c.active_from, c.kind, c.interval_days, c.full_points, c.minutes, c.dirty, COALESCE(c.reluctance, c.effort) AS effort,
              c.photo_rule, (SELECT group_concat(member_id) FROM chore_sharer x WHERE x.chore_type_id = c.chore_type_id) AS sharer_list
       FROM chore_type c WHERE c.house_id = ?`, h.house_id),
    db.all<{ treat_id: number; name: string; unit: string; price: number }>(`SELECT treat_id, name, unit, price FROM treat_item WHERE house_id = ?`, h.house_id),
    db.all<{ period_month: string }>(`SELECT period_month FROM settlement WHERE house_id = ?`, h.house_id),
    db.first<{ name: string; total_rent: number; owner_id: number | null; settings_rev: number }>(
      `SELECT name, total_rent, owner_id, settings_rev FROM house WHERE house_id = ?`, h.house_id),
  ]);
  return { spaces, members, chores, treats, settled: new Set(settled.map((s) => s.period_month)), house: house! };
}

/**
 * 檢查一串改動、算出要執行的 SQL。提出時跑一次（不合規則就不讓送出），全部同意後再跑一次（這段時間資料可能變了）。
 * eff：從哪天起生效（有人反對、延到之後才生效的）。
 * 回傳的 ops 補上了「改之前」的值，網頁用它顯示「總租金 12,000 → 13,000」。
 */
export async function plan(db: Db, h: House, raw: unknown, now: number, eff?: string) {
  if (!Array.isArray(raw) || raw.length === 0) fail(50810, "沒有要改的東西");
  const list = raw as any[];
  if (list.length > MAX_OPS) fail(50811, `一次最多改 ${MAX_OPS} 項，分兩次送`);
  if (list.some((o) => o?.op === "delete_house") && list.length > 1) fail(50812, "刪除整個家要單獨送出");
  const s = await snapshot(db, h, now);
  const hid = h.house_id, today = dayOf(h.tz, now), tomorrow = eff ?? addDays(today, 1);
  const P = await openPeriod(db, h);
  /** 下一期（或 eff 剛好是這期第一天）起；when = this：這一期第一天起 */
  const periodFrom = (when?: unknown) => (eff ? (P && P.start_day !== eff && P.end_day !== eff ? P.end_day : eff) : when === "this" ? P?.start_day ?? today : P?.end_day ?? today);
  const whenOf = (o: any): "this" | undefined => (o.when === "this" && !eff ? "this" : undefined);
  const roomRev = (sp: Space, from: string) => [
    db.prep(`INSERT INTO space_rev (space_id, from_day, private_rent, outside) VALUES (?, ?, ?, ?)
      ON CONFLICT (space_id, from_day) DO UPDATE SET private_rent = excluded.private_rent, outside = excluded.outside`, sp.space_id, from, sp.private_rent, sp.outside),
    db.prep(`UPDATE space_rev SET private_rent = ?, outside = ? WHERE space_id = ? AND from_day > ?`, sp.private_rent, sp.outside, sp.space_id, from)];
  let reissue = false;   // 改到這一期：套用後把還沒繳的帳單重算
  const stmts: D1PreparedStatement[] = [];
  const ops: any[] = [];
  let total = s.house.total_rent, name = s.house.name;
  let owner = s.house.owner_id;
  const leaving = new Set<number>();
  const spaceNames = new Set(s.spaces.map((x) => x.name));
  const choreNames = new Set(s.chores.map((x) => x.name));
  const treatNames = new Set(s.treats.map((x) => x.name));
  let chores = s.chores.filter((c) => c.active_to == null).length, treats = s.treats.length, spaces = s.spaces.length;

  for (const o of list) {
    switch (o?.op) {
      case "house": {
        const before = { name, total_rent: total };
        if (o.name != null) name = str(o.name, 50, "家的名字");
        if (o.total_rent != null) total = num(o.total_rent, 1, 10_000_000, "總租金", true);
        ops.push({ op: "house", name, total_rent: total, before, when: whenOf(o) });
        stmts.push(db.prep(`UPDATE house SET name = ?, total_rent = ? WHERE house_id = ?`, name, total, hid));
        if (o.total_rent != null && total !== before.total_rent) {
          stmts.push(...revStmts(db, hid, periodFrom(o.when), "total_rent", total, now));
          if (whenOf(o)) reissue = true;
        }
        break;
      }
      case "space": {
        const sp = s.spaces.find((x) => x.space_id === Number(o.space_id));
        if (!sp) fail(50030, "找不到這個空間");
        const before = { name: sp!.name, ping: sp!.ping, private_rent: sp!.private_rent, outside: sp!.outside };
        if (o.name != null && o.name !== sp!.name) {
          const n = str(o.name, 30, "空間名稱");
          if (spaceNames.has(n)) fail(50027, "空間名稱不能重複");
          spaceNames.delete(sp!.name); spaceNames.add(n); sp!.name = n;
        }
        if (o.ping != null) sp!.ping = num(o.ping, 0.1, 1000, "坪數");
        if (o.private_rent != null && sp!.kind === "private") sp!.private_rent = num(o.private_rent, 0, 10_000_000, "房間租金", true);
        if (o.outside !== undefined && sp!.kind === "private") {
          if (o.outside != null && sp!.owner_id != null) fail(50842, "這間住著已經加入的室友，不能標成不加入");
          sp!.outside = o.outside == null ? null : num(o.outside, 0, 10_000_000, "他每月付的錢", true);
        }
        ops.push({ op: "space", space_id: sp!.space_id, name: sp!.name, ping: sp!.ping, private_rent: sp!.private_rent, outside: sp!.outside, before, when: whenOf(o) });
        stmts.push(db.prep(`UPDATE space SET name = ?, ping = ?, private_rent = ?, outside = ? WHERE space_id = ? AND house_id = ?`,
          sp!.name, sp!.ping, sp!.private_rent, sp!.outside, sp!.space_id, hid));
        if (sp!.kind === "private" && (sp!.private_rent !== before.private_rent || sp!.outside !== before.outside)) {
          // 有人住、或改「不加入的人」：下一期起（可以選這一期）；空房的租金：今天起（沒人在付，下一個住進來的人照新價）
          const from = eff || whenOf(o) || sp!.owner_id != null || sp!.outside !== before.outside ? periodFrom(o.when) : today;
          stmts.push(...roomRev(sp!, from));
          if (whenOf(o)) reissue = true;
        }
        break;
      }
      case "space_add": {
        const n = str(o.name, 30, "空間名稱");
        if (spaceNames.has(n)) fail(50027, "空間名稱不能重複");
        if (++spaces > LIMITS.members + LIMITS.commons) fail(50028, "空間太多了");
        const kind = o.kind === "private" ? "private" : "common";
        const ping = num(o.ping ?? (kind === "private" ? 4 : 1), 0.1, 1000, "坪數");
        const rent = kind === "private" ? num(o.private_rent, 0, 10_000_000, "房間租金", true) : null;
        spaceNames.add(n);
        s.spaces.push({ space_id: null, name: n, kind, ping, owner_id: null, private_rent: rent, outside: null });
        ops.push({ op: "space_add", name: n, kind, ping, private_rent: rent });
        stmts.push(db.prep(`INSERT INTO space (house_id, name, kind, ping, private_rent) VALUES (?, ?, ?, ?, ?)`, hid, n, kind, ping, rent));
        if (kind === "private") stmts.push(db.prep(`INSERT INTO space_rev (space_id, from_day, private_rent)
          SELECT space_id, ?, ? FROM space WHERE house_id = ? AND name = ?`, dayOf(h.tz, now), rent, hid, n));
        break;
      }
      case "setting": {
        // 使用量、保底、通知期天數從明天起；每期起始日從下一期起
        const after: Record<string, number | boolean> = {};
        if (o.floor_ratio != null) {
          const floor = Number(o.floor_ratio);
          if (!(floor >= 0 && floor <= 1)) fail(50403, "保底比例要在 0% 到 100% 之間");
          after.floor_ratio = floor;
          stmts.push(...revStmts(db, hid, tomorrow, "floor_ratio", floor, now));
        }
        if (o.usage_enabled != null) {
          after.usage_enabled = !!o.usage_enabled;
          stmts.push(...revStmts(db, hid, tomorrow, "usage_enabled", o.usage_enabled ? 1 : 0, now));
        }
        if (o.notice_days != null) {
          after.notice_days = num(o.notice_days, 0, 365, "通知期天數", true);
          stmts.push(...revStmts(db, hid, tomorrow, "notice_days", after.notice_days as number, now));
        }
        if (o.period_day != null) {
          after.period_day = num(o.period_day, 1, 28, "每期起始日", true);
          stmts.push(...revStmts(db, hid, periodFrom(), "period_day", after.period_day as number, now));
        }
        if (o.private_price != null) {
          // 私人每分價：適應期還沒有建議價；建議價公布的 7 天內通過的提案換掉建議價（適應期的交易也用它補算），
          // 之後改的從下一期起
          const pr = num(o.private_price, 1, 10000, "私人每分價", false);
          const hh = await db.first<{ price_suggested: number | null; price_fix_at: number | null }>(
            `SELECT price_suggested, price_fix_at FROM house WHERE house_id = ?`, hid);
          if (hh?.price_suggested == null) fail(50841, "還在適應期：第一期結算後才會算出建議的私人每分價，之後才能改");
          after.private_price = pr;
          if (hh!.price_fix_at! > now) stmts.push(db.prep(`UPDATE house SET price_suggested = ? WHERE house_id = ?`, pr, hid));
          else stmts.push(...revStmts(db, hid, periodFrom(), "private_price", pr, now));
        }
        if (!Object.keys(after).length) fail(50810, "沒有要改的東西");
        ops.push({ op: "setting", ...after });
        break;
      }
      case "chore_add":
      case "chore_edit": {
        const add = o.op === "chore_add";
        const cur = add ? null : s.chores.find((x) => x.chore_type_id === Number(o.chore_type_id) && x.active_to == null);
        if (!add && !cur) fail(50814, "找不到這件家事（可能已經停用了）");
        const curSharers = cur?.sharer_list ? cur.sharer_list.split(",").map(Number) : [];
        if (!add && o.before) {   // 提出之後有別的提案先改了這件家事：不要蓋掉別人的改動
          const b = o.before;
          if (b.name !== cur!.name || Number(b.full_points) !== cur!.full_points || Number(b.interval_days) !== cur!.interval_days
            || (b.photo_rule ?? "none") !== cur!.photo_rule || !sameSet(b.sharers ?? [], curSharers))
            fail(50826, "提出之後這件家事已經被改過了，請看過現在的設定再重新提出");
        }
        const n = o.name == null && cur ? cur.name : str(o.name, 30, "家事名稱");
        if (n !== cur?.name && choreNames.has(n)) fail(50011, "已經有同名的家事（停用過的也算），換一個名字");
        const kind = add ? (o.kind === "per_use" ? "per_use" : "periodic") : cur!.kind;
        if (!add && o.kind != null && o.kind !== cur!.kind) fail(50828, "家事的種類不能改；要換種類請停用再新增一件");
        const days = kind === "per_use" ? 1
          : o.interval_days == null && cur ? cur.interval_days : num(o.interval_days, 0.5, 365, "幾天一次");
        // 拉桿：花多久 × 多髒 × 多累 → 建議分；沒給拉桿（API 直接送）就要給滿分
        const minutes = o.minutes == null ? cur?.minutes ?? null : Number(o.minutes);
        const dirty = o.dirty == null ? cur?.dirty ?? (minutes != null ? 1 : null) : Number(o.dirty);
        const effort = o.effort == null ? cur?.effort ?? (minutes != null ? 1 : null) : Number(o.effort);
        if (minutes != null && (!MINUTES.includes(minutes) || !DIRTY.includes(dirty!) || !EFFORT.includes(effort!)))
          fail(50829, "評分標準的選項不對");
        const suggested = minutes != null ? suggestPoints(minutes, dirty!, effort!) : null;
        const pts = o.full_points != null ? num(o.full_points, 0.1, 1000, "分數")
          : !add && o.minutes == null && o.dirty == null && o.effort == null ? cur!.full_points
          : suggested ?? num(o.full_points, 0.1, 1000, "分數");
        const photo = o.photo_rule == null ? cur?.photo_rule ?? "none" : String(o.photo_rule);
        if (!PHOTO_RULES.includes(photo)) fail(50830, "照片規定要是不用、選填或必填");
        // 由誰分攤：空的 = 全家；勾滿全部住著的人也當成全家
        let sharers = o.sharers == null ? curSharers : Array.isArray(o.sharers) ? [...new Set((o.sharers as unknown[]).map(Number))] : [];
        if (o.sharers != null && !Array.isArray(o.sharers)) fail(50831, "分攤的人格式不對");
        const living = s.members.filter((m) => !m.move_out).map((m) => m.member_id);
        if (o.sharers != null && sharers.some((x) => !living.includes(x))) fail(50832, "分攤的人要是還住著的室友");
        if (living.every((x) => sharers.includes(x))) sharers = [];
        const after = { name: n, kind, interval_days: days, full_points: pts, minutes, dirty, effort, photo_rule: photo, sharers, suggested };
        if (add) {
          if (choreNames.has(n)) fail(50011, "已經有同名的家事（停用過的也算），換一個名字");
          if (++chores > LIMITS.chores) fail(50034, `家事最多 ${LIMITS.chores} 種`);
          choreNames.add(n);
          ops.push({ op: "chore_add", ...after });
          // 「不想做」存在 reluctance 欄（舊的 effort 欄只收 1、1.3，照抄能存的部分）
          stmts.push(db.prep(`INSERT INTO chore_type (house_id, name, interval_days, full_points, active_from, kind, minutes, dirty, effort, reluctance, photo_rule)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, hid, n, days, pts, now, kind, minutes, dirty, effort != null && effort <= 1.3 ? effort : null, effort, photo));
          for (const m of sharers) stmts.push(db.prep(`INSERT INTO chore_sharer (chore_type_id, member_id)
            SELECT chore_type_id, ? FROM chore_type WHERE house_id = ? AND name = ?`, m, hid, n));
          // 新加的家事從加入那天開始產生分數
          stmts.push(db.prep(`INSERT INTO chore_rev (chore_type_id, from_day, full_points, interval_days, sharers)
            SELECT chore_type_id, ?, ?, ?, ? FROM chore_type WHERE house_id = ? AND name = ?`, dayOf(h.tz, now), pts, days, JSON.stringify(sharers), hid, n));
        } else {
          if (n !== cur!.name) { choreNames.delete(cur!.name); choreNames.add(n); }
          ops.push({ op: "chore_edit", chore_type_id: cur!.chore_type_id, ...after,
            before: { name: cur!.name, interval_days: cur!.interval_days, full_points: cur!.full_points, minutes: cur!.minutes,
              dirty: cur!.dirty, effort: cur!.effort, photo_rule: cur!.photo_rule, sharers: curSharers } });
          Object.assign(cur!, { name: n, interval_days: days, full_points: pts, minutes, dirty, effort, photo_rule: photo,
            sharer_list: sharers.join(",") || null });
          stmts.push(db.prep(`UPDATE chore_type SET name = ?, interval_days = ?, full_points = ?, minutes = ?, dirty = ?, effort = ?, reluctance = ?, photo_rule = ?
            WHERE chore_type_id = ? AND house_id = ?`, n, days, pts, minutes, dirty, effort != null && effort <= 1.3 ? effort : null, effort, photo, cur!.chore_type_id, hid),
            db.prep(`DELETE FROM chore_sharer WHERE chore_type_id = ?`, cur!.chore_type_id),
            ...sharers.map((m) => db.prep(`INSERT INTO chore_sharer (chore_type_id, member_id) VALUES (?, ?)`, cur!.chore_type_id, m)),
            // 分數、間隔、分攤名單只影響明天以後，已經產生的分數不變
            db.prep(`INSERT INTO chore_rev (chore_type_id, from_day, full_points, interval_days, sharers) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT (chore_type_id, from_day) DO UPDATE SET full_points = excluded.full_points, interval_days = excluded.interval_days,
              sharers = excluded.sharers`, cur!.chore_type_id, tomorrow, pts, days, JSON.stringify(sharers)));
        }
        break;
      }
      case "chore_retire": {
        const c = s.chores.find((x) => x.chore_type_id === Number(o.chore_type_id) && x.active_to == null);
        if (!c) fail(50814, "找不到這件家事（可能已經停用了）");
        if (c!.active_from >= now) fail(50815, "剛加的家事要等一下才能停用");
        const until = dayStart(h.tz, eff && eff > today ? eff : addDays(today, 1));   // 今天照常產生，明天起停（基金裡它的錢在這期結算時退）
        c!.active_to = until; chores--;
        ops.push({ op: "chore_retire", chore_type_id: c!.chore_type_id, before: { name: c!.name } });
        stmts.push(db.prep(`UPDATE chore_type SET active_to = ? WHERE chore_type_id = ? AND house_id = ? AND active_to IS NULL`,
          until, c!.chore_type_id, hid));
        break;
      }
      case "treat_add": {
        const n = str(o.name, 20, "品項"), unit = str(o.unit, 5, "單位"), price = num(o.price, 1, 100000, "價格", true);
        if (treatNames.has(n)) fail(50011, "名稱重複了，換一個名字");
        if (++treats > LIMITS.treats) fail(50035, `請客品項最多 ${LIMITS.treats} 個`);
        treatNames.add(n);
        ops.push({ op: "treat_add", name: n, unit, price });
        stmts.push(db.prep(`INSERT INTO treat_item (house_id, name, unit, price) VALUES (?, ?, ?, ?)`, hid, n, unit, price));
        break;
      }
      case "treat_remove": {
        const t = s.treats.find((x) => x.treat_id === Number(o.treat_id));
        if (!t) fail(50816, "找不到這個請客品項");
        s.treats = s.treats.filter((x) => x !== t); treatNames.delete(t!.name); treats--;
        ops.push({ op: "treat_remove", treat_id: t!.treat_id, before: { name: t!.name, unit: t!.unit, price: t!.price } });
        stmts.push(db.prep(`DELETE FROM treat_item WHERE treat_id = ? AND house_id = ?`, t!.treat_id, hid));
        break;
      }
      case "move_out": {
        // 室友失聯：任何室友替他提，其他人過半同意、再等 7 天。房租算到提出那天；家事的份回推到這一期第一天停；不套通知期
        const m = s.members.find((x) => x.member_id === Number(o.member_id));
        if (!m || (m.move_out && m.move_out <= dayOf(h.tz, now))) fail(50302, "這位室友已經搬走了，或不住在這個家");
        let date = o.move_out == null ? today : String(o.move_out);
        if (!isDay(date) || date > today) fail(50303, "失聯的室友搬走日是今天或之前（自己要搬走的人到「搬走」那裡告知）");
        if (date <= m!.move_in) fail(50304, "搬走日要在入住日之後");
        // 已經結算過的期不能動：搬走日最早只能到還沒結算的這一期第一天
        const ps = P;
        if (ps && date < ps.start_day) date = ps.start_day;
        if (date <= m!.move_in) fail(50304, "搬走日要在入住日之後");
        leaving.add(m!.member_id);
        const rest = s.members.filter((x) => !leaving.has(x.member_id)), still = rest.filter((x) => !x.move_out), stay = still.length ? still : rest;
        stay.sort((a, b) => (a.move_in < b.move_in ? -1 : a.move_in > b.move_in ? 1 : a.member_id - b.member_id));   // 住最久的人接
        if (!stay.length) fail(50817, "最後一位室友不能退租；整個家不用了的話，用「刪除這個家」");
        if (owner === m!.member_id) {
          owner = stay[0].member_id;
          stmts.push(db.prep(`UPDATE house SET owner_id = ? WHERE house_id = ?`, owner, hid));
        }
        for (const sp of s.spaces) if (sp.owner_id === m!.member_id) sp.owner_id = null;
        const from = ps?.start_day && ps.start_day > m!.move_in ? ps.start_day : m!.move_in;
        const lostDays: string[] = [];
        for (let d = from; d < date && lostDays.length < 62; d = addDays(d, 1)) lostDays.push(d);
        ops.push({ op: "move_out", member_id: m!.member_id, move_out: date, lost: true, before: { name: m!.name },
          ...(owner !== s.house.owner_id ? { new_owner: owner, new_owner_name: stay[0].name } : {}) });
        stmts.push(db.prep(`UPDATE house SET collector_id = ?, collector_next = NULL, fund_with = collector_id WHERE house_id = ? AND collector_id = ?`, stay[0].member_id, hid, m!.member_id),
          db.prep(`UPDATE member SET move_out = ?, lost = 1, notice_day = NULL, notice_end = NULL, hold_room = NULL WHERE member_id = ? AND house_id = ?`, date, m!.member_id, hid),
          db.prep(`UPDATE space SET owner_id = NULL WHERE owner_id = ? AND house_id = ?`, m!.member_id, hid),
          db.prep(`UPDATE tenancy SET to_day = ? WHERE member_id = ? AND to_day IS NULL`, date, m!.member_id),
          db.prep(`INSERT INTO absence (member_id, day, kind, created_at) SELECT ?, value, 'lost', ? FROM json_each(?) WHERE 1
            ON CONFLICT (member_id, day) DO UPDATE SET kind = 'lost'`, m!.member_id, now, JSON.stringify(lostDays)));
        break;
      }
      case "swap": {   // 換房間：跟別人對調，或搬到空房。房租跟著房間走，從生效那天起按天算
        const me = s.members.find((x) => x.member_id === Number(o.member_id)), to = s.spaces.find((x) => x.space_id === Number(o.space_id) && x.kind === "private");
        const from = s.spaces.find((x) => x.kind === "private" && x.owner_id === me?.member_id);
        if (!me || !from || !to || from === to) fail(50843, "換房間：要選另一間房");
        if (to!.outside != null) fail(50844, "那間住著沒有加入的人");
        const other = to!.owner_id == null ? null : s.members.find((x) => x.member_id === to!.owner_id)!;
        if (me!.move_out || other?.move_out) fail(50845, "已經告知要搬走的人不能換房間");
        const day = tomorrow;
        if (me!.move_in >= day || (other && other.move_in >= day)) fail(50846, "住進來以後才能換房間");
        ops.push({ op: "swap", member_id: me!.member_id, space_id: to!.space_id, with: other?.member_id ?? null,
          before: { room: from!.name, to: to!.name, rent: from!.private_rent, to_rent: to!.private_rent } });
        const move = (m: number, sp: number) => [
          db.prep(`UPDATE tenancy SET to_day = ? WHERE member_id = ? AND to_day IS NULL`, day, m),
          db.prep(`UPDATE space SET owner_id = ? WHERE space_id = ?`, m, sp),
          db.prep(`INSERT INTO tenancy (member_id, space_id, from_day) VALUES (?, ?, ?)`, m, sp, day)];
        stmts.push(db.prep(`UPDATE space SET owner_id = NULL WHERE space_id IN (?, ?)`, from!.space_id, to!.space_id),
          ...move(me!.member_id, to!.space_id!), ...(other ? move(other.member_id, from!.space_id!) : []));
        from!.owner_id = other?.member_id ?? null; to!.owner_id = me!.member_id;
        break;
      }
      case "delete_house":
        if (o.settle) {   // 解散：住到 day 前一天，照平常結算、退基金；都結清以後才刪
          const day = o.day == null ? addDays(today, 1) : String(o.day);
          if (!isDay(day) || day > addDays(today, 180)) fail(50847, "解散的日子要在今天之後、半年以內");
          if ((h as any).dissolve_on && !(h as any).dissolve_auto) fail(50848, "已經定好解散的日子了");
          const real = day <= today ? addDays(today, 1) : day;
          ops.push({ op: "delete_house", settle: true, day, before: { name } });
          stmts.push(db.prep(`UPDATE house SET dissolve_on = ?, dissolve_auto = 0 WHERE house_id = ?`, real, hid),
            db.prep(`UPDATE period SET end_day = ? WHERE house_id = ? AND settled_at IS NULL AND end_day > ? AND start_day < ?`, real, hid, real, real));
          reissue = true;
        } else {
          ops.push({ op: "delete_house", before: { name } });
          stmts.push(markDeleted(db, hid));
        }
        break;
      default:
        fail(50818, "看不懂這個改動");
    }
  }
  // 全部改完之後：住著的人的房間租金加起來不能超過總租金
  const priv = s.spaces.filter((x) => x.kind === "private" && x.owner_id != null && !leaving.has(x.owner_id)
    && s.members.some((m) => m.member_id === x.owner_id && !m.move_out)).reduce((a, x) => a + (x.private_rent ?? 0), 0);
  if (priv + s.spaces.reduce((a, x) => a + (x.outside ?? 0), 0) > total) fail(50008, "房間租金加起來超過總租金");
  return { ops, stmts, rev: s.house.settings_rev, reissue };
}

// ---------------------------------------------------------------- 誰要同意

type Proposal = {
  proposal_id: number; house_id: number; kind: "settings" | "join" | "owner" | "reset_code";
  proposer_id: number | null; target_id: number | null; payload: string; code_hash: string | null; status: string;
  created_at: number; apply_at: number | null;
};
type Act = { member_id: number; move_out?: string | null };
type Vote = { member_id: number; approve: number };
type Seen = { member_id: number; seen_at: number };

/** silent 過半，或沒人反對｜majority 過半｜identity 其他人過半，再等幾天｜all 每個人都要｜people 當事人 */
export type Rule = "silent" | "majority" | "identity" | "all" | "people";
export function ruleOf(p: Pick<Proposal, "kind" | "payload">): Rule {
  const d = JSON.parse(p.payload || "{}");
  if (p.kind === "join") return "majority";
  if (p.kind === "reset_code") return "identity";
  if (p.kind === "owner") return d.vote ? "silent" : "people";
  return d.scope === "lost" ? "identity" : d.scope === "delete" ? "all" : d.scope === "swap" && d.ops[0].with ? "people" : "silent";
}

/** 哪些人的同意算數。失聯、換代碼的那個人不算（他另外有「擋下來」的按鈕） */
export function needed(p: Pick<Proposal, "kind" | "proposer_id" | "target_id" | "payload">, active: Act[]): number[] {
  const ids = active.map((m) => m.member_id), d = JSON.parse(p.payload || "{}");
  if (p.kind === "reset_code" || d.scope === "lost") return ids.filter((x) => x !== p.target_id);
  if (ruleOf(p) === "people") {
    const who = p.kind === "owner" ? [p.target_id] : [d.ops[0].member_id, d.ops[0].with];
    return ids.filter((x) => who.includes(x));
  }
  return ids;
}

/** 現在的票數到了沒：pass 通過、reject 不可能通過了、open 還在等；deadline = 沒人反對的話什麼時候通過 */
export function tally(p: Proposal, active: Act[], votes: Vote[], seen: Seen[], now: number) {
  const rule = ruleOf(p), need = needed(p, active), n = need.length;
  const mine = votes.filter((v) => need.includes(v.member_id));
  const yes = mine.filter((v) => v.approve).length, no = mine.length - yes;
  const waiting = need.filter((x) => !mine.some((v) => v.member_id === x));
  const unseen = waiting.filter((x) => !seen.some((y) => y.member_id === x));
  const goal = rule === "all" || rule === "people" ? n : Math.floor(n / 2) + 1;
  const base = { rule, need, yes, no, goal, waiting, unseen, deadline: null as number | null };
  if (!n) return { ...base, state: "open" as const };   // 沒有人能確認的不會自己通過
  // 投票換家主：接手的人自己也要同意
  const okTarget = p.kind !== "owner" || mine.some((v) => v.member_id === p.target_id && v.approve);
  if (p.kind === "owner" && mine.some((v) => v.member_id === p.target_id && !v.approve)) return { ...base, state: "reject" as const };
  if (yes >= goal && okTarget) return { ...base, state: "pass" as const };
  if (n - no < goal) return { ...base, state: "reject" as const };
  if (rule !== "silent") return { ...base, state: "open" as const };
  const deadline = Math.max(...waiting.map((x) => {
    const s = seen.find((y) => y.member_id === x)?.seen_at, max = p.created_at + SILENT_MAX * DAY;
    return s != null && s <= max ? s + SILENT_DAYS * DAY : max;
  }), 0);
  if (deadline > now) return { ...base, deadline, state: "open" as const };
  return { ...base, deadline, state: no || !okTarget ? "reject" as const : "pass" as const };
}

async function getProposal(db: Db, h: House, id: number) {
  const p = await db.first<Proposal>(`SELECT * FROM proposal WHERE proposal_id = ? AND house_id = ?`, id, h.house_id);
  if (!p) fail(50819, "找不到這件事");
  return p!;
}

const close = (db: Db, id: number, status: string, result: string | null, now: number) =>
  db.prep(`UPDATE proposal SET status = ?, result = ?, closed_at = ? WHERE proposal_id = ?`, status, result, now, id);

/** 看票數決定要不要套用。兩個人同時投下最後一票時，觸發程序讓它只套用一次。 */
async function decide(db: Db, h: House, p: Proposal, now: number): Promise<string> {
  const active = await activeMembers(db, h, now);
  const [votes, seen] = [await db.all<Vote>(`SELECT member_id, approve FROM proposal_vote WHERE proposal_id = ?`, p.proposal_id),
    await db.all<Seen>(`SELECT member_id, seen_at FROM proposal_seen WHERE proposal_id = ?`, p.proposal_id)];
  const t = tally(p, active, votes, seen, now);
  const tell = (kind: "passed" | "rejected") => note(db, h.house_id, kind, now, { data: { proposal_id: p.proposal_id, kind: p.kind } });
  try {
    if (p.apply_at != null) {   // 已經通過、在等生效日
      if (t.rule === "identity" && t.state !== "pass") {   // 有人改口，同意的人不到一半了：回到等同意
        await db.run(`UPDATE proposal SET apply_at = NULL WHERE proposal_id = ?`, p.proposal_id);
        return await decide(db, h, { ...p, apply_at: null }, now);
      }
      if (p.apply_at > now) return "waiting";
      return await apply(db, h, p, now, t.rule === "identity" ? undefined : dayOf(h.tz, p.apply_at));
    }
    if (t.state === "reject") { await db.batch([close(db, p.proposal_id, "rejected", null, now), tell("rejected")]); return "rejected"; }
    if (t.state === "open") return "open";
    if (t.rule === "identity") {
      const wait = p.kind === "reset_code" ? RESET_WAIT : LOST_WAIT;
      await db.batch([db.prep(`UPDATE proposal SET apply_at = ? WHERE proposal_id = ?`, now + wait * DAY, p.proposal_id),
        note(db, h.house_id, p.kind === "reset_code" ? "reset_you" : "lost_you", now, { to: p.target_id, data: { proposal_id: p.proposal_id } })]);
      return "waiting";
    }
    if (t.rule !== "silent" || p.kind === "owner") return await apply(db, h, p, now);
    // 改規則：反對的人、還沒看到的人，之後 7 天內告知搬走的話，通知期和房租照舊的算
    const eff = t.no ? await laterStart(db, h, now) : undefined;
    const no = votes.filter((v) => !v.approve && t.need.includes(v.member_id)).map((v) => v.member_id);
    const guards = await guardStmts(db, h, p, active, no, t.unseen, eff, now);
    if (!eff) return await apply(db, h, p, now, undefined, guards);
    await db.batch([db.prep(`UPDATE proposal SET apply_at = ? WHERE proposal_id = ?`, dayStart(h.tz, eff), p.proposal_id), ...guards, tell("passed")]);
    return "waiting";
  } catch (e) {
    if (e instanceof AppError && e.code === 50801) return "closed";   // 別人剛好先完成了
    throw e;
  }
}

async function apply(db: Db, h: House, p: Proposal, now: number, eff?: string, extra: D1PreparedStatement[] = []) {
  let r: Awaited<ReturnType<typeof applyStatements>>;
  try {
    r = await applyStatements(db, h, p, now, eff);
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
    await db.batch([close(db, p.proposal_id, "failed", e.message.slice(0, 300), now)]);
    return "failed";
  }
  const op = JSON.parse(p.payload).ops?.[0], gone = op?.op === "delete_house" && !op.settle;   // 整個家刪掉：不用留通知
  await db.batch([close(db, p.proposal_id, "applied", null, now), ...(gone ? [] : [...extra, note(db, h.house_id, "passed", now, { data: { proposal_id: p.proposal_id, kind: p.kind } })]), ...r.stmts,
    ...(r.reissue && !gone ? [db.prep(`UPDATE house SET reissue = 1 WHERE house_id = ?`, h.house_id)] : [])]);
  if (!gone) await B.syncEnd(db, h as any);
  return "applied";
}

/** 只有「通知期變長」和「他的房間漲價」會讓人想走卻走不起，所以只記這兩種 */
async function guardStmts(db: Db, h: House, p: Proposal, active: Act[], no: number[], unseen: number[], eff: string | undefined, now: number) {
  const who = [...no, ...unseen], ops = JSON.parse(p.payload).ops ?? [];
  if (!who.length) return [];
  const today = dayOf(h.tz, now), cur = B.revAt(await B.revs(db, h), today).notice_days;
  const days = ops.find((o: any) => o.op === "setting" && o.notice_days > cur) ? cur : null;
  const rooms = ops.some((o: any) => o.op === "space" && o.private_rent > (o.before?.private_rent ?? 0))
    ? await db.all<{ space_id: number; owner_id: number }>(`SELECT space_id, owner_id FROM space WHERE house_id = ? AND owner_id IS NOT NULL`, h.house_id) : [];
  const P = await openPeriod(db, h);
  return who.flatMap((id) => {
    const o = ops.find((x: any) => x.op === "space" && x.private_rent > (x.before?.private_rent ?? 0) && rooms.some((r) => r.space_id === x.space_id && r.owner_id === id));
    if (days == null && !o) return [];
    const from = eff ?? (o?.when === "this" ? P?.start_day : P?.end_day) ?? today;
    return [db.prep(`INSERT INTO rule_guard (proposal_id, member_id, until, notice_days, rent, rent_from) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      p.proposal_id, id, no.includes(id) ? now + OBJECT_DAYS * DAY : null, days, o?.before.private_rent ?? null, o ? from : null)];
  });
}

/** 不用有人按、時間到了就該處理的：沒人反對的期限到了、等待期過了、搬走的家主和代收人。回傳有沒有做事 */
export async function due(db: Db, h: House, now: number, limit = 2): Promise<boolean> {
  const today = dayOf(h.tz, now);
  const hh = await db.first<{ o: number; c: number; ids: string; r: number }>(
    `SELECT h.reissue AS r, EXISTS (SELECT 1 FROM member m WHERE m.member_id = h.owner_id AND m.move_out <= ?) AS o,
       EXISTS (SELECT 1 FROM member m WHERE m.member_id = h.collector_id AND m.move_out <= ?) AS c,
       (SELECT json_group_array(proposal_id) FROM (SELECT p.proposal_id FROM proposal p WHERE p.house_id = h.house_id AND p.status = 'open' AND (p.apply_at <= ?
          OR (p.apply_at IS NULL AND p.created_at <= ? AND ((p.kind = 'settings' AND COALESCE(json_extract(p.payload, '$.scope'), '') NOT IN ('lost', 'delete')
                AND json_extract(p.payload, '$.ops[0].with') IS NULL) OR (p.kind = 'owner' AND json_extract(p.payload, '$.vote')))
            AND NOT EXISTS (SELECT 1 FROM member m LEFT JOIN proposal_seen s ON s.proposal_id = p.proposal_id AND s.member_id = m.member_id
              WHERE m.house_id = p.house_id AND (m.move_out IS NULL OR m.move_out > ?)
                AND NOT EXISTS (SELECT 1 FROM proposal_vote v WHERE v.proposal_id = p.proposal_id AND v.member_id = m.member_id)
                AND CASE WHEN s.seen_at <= p.created_at + ? THEN s.seen_at + ? ELSE p.created_at + ? END > ?)))
        ORDER BY COALESCE(p.apply_at, p.created_at) LIMIT ?)) AS ids
     FROM house h WHERE h.house_id = ?`,
    today, today, now, now - SILENT_DAYS * DAY, today, SILENT_MAX * DAY, SILENT_DAYS * DAY, SILENT_MAX * DAY, now, limit, h.house_id);
  if (hh?.r) {   // 上次有改動生效，這期的帳單還沒跟著重算
    await B.reissue(db, h as any, now);
    await db.run(`UPDATE house SET reissue = 0 WHERE house_id = ?`, h.house_id);
    return true;
  }
  const ids: number[] = JSON.parse(hh?.ids ?? "[]");
  if (hh?.o || hh?.c) {   // 搬走的人是家主或代收人：轉給住最久的人（沒有要搬走的優先）
    const next = (await activeMembers(db, h, now)).filter((m) => m.move_in <= today)
      .sort((a, b) => Number(!!a.move_out) - Number(!!b.move_out) || (a.move_in < b.move_in ? -1 : a.move_in > b.move_in ? 1 : a.member_id - b.member_id))[0];
    if (next) await db.batch([
      ...(hh.o ? [db.prep(`UPDATE house SET owner_id = ? WHERE house_id = ?`, next.member_id, h.house_id)] : []),
      ...(hh.c ? [db.prep(`UPDATE house SET fund_with = collector_id, collector_id = ?, collector_next = NULL WHERE house_id = ?`, next.member_id, h.house_id)] : []),
      note(db, h.house_id, "role", now, { data: { to: next.member_id, owner: !!hh.o, collector: !!hh.c } })]);
    else hh.o = hh.c = 0;
  }
  for (const id of ids) await decide(db, h, await getProposal(db, h, id), now);
  return !!(hh?.o || hh?.c || ids.length);
}

/** 他用自己的代碼打開了：記下看到了哪些提案；有人說他失聯的話，自動取消 */
export const seenStmts = (db: Db, h: House, mid: number, now: number) => [
  db.prep(`INSERT INTO proposal_seen (proposal_id, member_id, seen_at) SELECT proposal_id, ?, ? FROM proposal WHERE house_id = ? AND status = 'open' ON CONFLICT DO NOTHING`, mid, now, h.house_id),
  db.prep(`UPDATE rule_guard SET until = ? WHERE member_id = ? AND until IS NULL`, now + OBJECT_DAYS * DAY, mid),
  db.prep(`INSERT INTO notice (house_id, by_id, kind, data, at) SELECT house_id, ?, 'blocked', json_object('proposal_id', proposal_id, 'kind', 'lost'), ? FROM proposal
    WHERE house_id = ? AND status = 'open' AND target_id = ? AND json_extract(payload, '$.scope') = 'lost'`, mid, now, h.house_id, mid),
  db.prep(`UPDATE proposal SET status = 'rejected', result = 'blocked', closed_at = ? WHERE house_id = ? AND status = 'open' AND target_id = ?
    AND json_extract(payload, '$.scope') = 'lost'`, now, h.house_id, mid),
];

/** 「不是我要換」：本人用舊代碼擋下來 */
export async function block(db: Db, h: House, me: Me, id: number, now: number) {
  const p = await getProposal(db, h, id);
  if (p.status !== "open") fail(50801, "這件事已經結束了");
  if (p.target_id !== me.member_id || ruleOf(p) !== "identity") fail(50823, "這件事不用你同意", 403);
  await db.batch([close(db, id, "rejected", "blocked", now), note(db, h.house_id, "blocked", now, { by: me.member_id, data: { proposal_id: id, kind: p.kind } })]);
}
/** 同一個人被擋下或否決過，7 天內不能再替他提 */
async function notAgain(db: Db, h: House, target: number, kind: string, now: number) {
  if (await db.first(`SELECT 1 AS x FROM proposal WHERE house_id = ? AND target_id = ? AND kind = ? AND status = 'rejected' AND closed_at > ?
      AND (kind = 'reset_code' OR json_extract(payload, '$.scope') = 'lost')`, h.house_id, target, kind, now - 7 * DAY))
    fail(50849, "這位室友 7 天內擋下過一次，過幾天再提");
}

async function applyStatements(db: Db, h: House, p: Proposal, now: number, eff?: string): Promise<{ stmts: D1PreparedStatement[]; reissue?: boolean }> {
  const data = JSON.parse(p.payload);
  const hid = h.house_id;
  switch (p.kind) {
    case "settings": {
      const { stmts, reissue } = await plan(db, h, data.ops, now, eff);
      // 家事的改動不算「設定改過了」：不然有人提一件家事，等著的入住申請就要重來
      if (data.scope) return { stmts, reissue };
      return { stmts: [db.prep(`UPDATE house SET settings_rev = settings_rev + 1 WHERE house_id = ?`, hid), ...stmts], reissue };
    }
    case "join": {
      const cur = await db.first<{ settings_rev: number }>(`SELECT settings_rev FROM house WHERE house_id = ?`, hid);
      if (cur!.settings_rev !== data.rev) fail(50820, "申請之後設定改過了，要請他重新看過設定再申請一次");
      const room = await checkJoin(db, h, data, now);
      const mid = `(SELECT member_id FROM member WHERE house_id = ${Number(hid)} AND name = ?)`;
      return { reissue: data.move_in <= dayOf(h.tz, now), stmts: [
        db.prep(`INSERT INTO member (house_id, name, move_in, code_hash) VALUES (?, ?, ?, ?)`, hid, data.name, data.move_in, p.code_hash),
        db.prep(`UPDATE space SET owner_id = ${mid} WHERE space_id = ? AND house_id = ? AND owner_id IS NULL`, data.name, data.space_id, hid),
        db.prep(`INSERT INTO tenancy (member_id, space_id, from_day) SELECT ${mid}, ?, ?`, data.name, data.space_id, data.move_in),
        // 原本標成「住的人不加入」的房間：從他入住那天起變回一般的房間
        ...(room.outside != null ? [db.prep(`UPDATE space SET outside = NULL WHERE space_id = ?`, data.space_id),
          db.prep(`INSERT INTO space_rev (space_id, from_day, private_rent) VALUES (?, ?, ?) ON CONFLICT (space_id, from_day) DO UPDATE SET outside = NULL`, data.space_id, data.move_in, room.private_rent),
          db.prep(`UPDATE space_rev SET outside = NULL WHERE space_id = ? AND from_day > ?`, data.space_id, data.move_in)] : []),
      ] };
    }
    case "owner": {
      const cur = await db.first<{ owner_id: number | null; ok: number }>(`SELECT h.owner_id, EXISTS (SELECT 1 FROM member m WHERE m.member_id = ?
        AND m.house_id = h.house_id AND (m.move_out IS NULL OR m.move_out > ?)) AS ok FROM house h WHERE h.house_id = ?`, p.target_id, dayOf(h.tz, now), hid);
      if (!data.vote && cur!.owner_id !== p.proposer_id) fail(50821, "提出轉移的人已經不是主人了");
      if (!cur!.ok) fail(50827, "主人要轉給還住著、沒有要退租的室友");
      return { stmts: [db.prep(`UPDATE house SET owner_id = ? WHERE house_id = ?`, p.target_id, hid)] };
    }
    case "reset_code":
      return { stmts: [db.prep(`UPDATE member SET code_hash = ? WHERE member_id = ? AND house_id = ?`, p.code_hash, p.target_id, hid),
        db.prep(`DELETE FROM member_device WHERE member_id = ?`, p.target_id), db.prep(`DELETE FROM push_sub WHERE member_id = ?`, p.target_id)] };
  }
}

// ---------------------------------------------------------------- 提出、投票、撤回

/**
 * 送出一串改動。家事、換自己的房間、說室友失聯、解散，誰都可以提，而且可以跟其他提案同時進行；
 * 其他設定（租金、使用量、房間…）只有主人能提，同一時間只能有一個在等同意
 */
export async function proposeSettings(db: Db, h: House, me: Me, body: any, now: number) {
  const ops: any[] = Array.isArray(body?.ops) ? body.ops : [];
  if (ops.some((x) => x?.op === "move_out" && Number(x.member_id) === me.member_id)) fail(50838, "自己搬走不用大家同意：到「搬走」那裡直接告知");
  const only = (op: string) => ops.length === 1 && ops[0]?.op === op;
  const scope = ops.length && ops.every((x) => CHORE_OPS.has(x?.op)) ? "chores" : only("move_out") ? "lost" : only("delete_house") ? "delete" : only("swap") ? "swap" : null;
  if (!scope && ops.some((x) => ["move_out", "delete_house", "swap"].includes(x?.op))) fail(50812, "刪除整個家、室友失聯、換房間要單獨送出");
  if (scope === "swap" && Number(ops[0].member_id) !== me.member_id) fail(50840, "只能提自己換房間");
  if (!scope) {
    const o = await db.first<{ owner_id: number | null }>(`SELECT owner_id FROM house WHERE house_id = ?`, h.house_id);
    if (o!.owner_id !== me.member_id) fail(50822, "只有主人可以改這項設定；家事的改動、自己搬走誰都可以提", 403);
  }
  const target = scope === "lost" ? Number(ops[0].member_id) : null;
  if (scope) {
    const n = await db.first<{ n: number; same: number }>(`SELECT COUNT(*) AS n, COALESCE(SUM(target_id IS ?), 0) AS same FROM proposal WHERE house_id = ? AND kind = 'settings'
      AND status = 'open' AND json_extract(payload, '$.scope') = ?`, target, h.house_id, scope);
    if (scope === "chores" ? n!.n >= 10 : scope === "lost" ? n!.same > 0 : scope === "delete" ? n!.n > 0 : n!.n >= 5)
      fail(50827, scope === "chores" ? "等大家同意的家事改動太多了（最多 10 個），先處理完再提" : "已經有一個一樣的提案在等大家回應了");
  }
  if (target) await notAgain(db, h, target, "settings", now);
  const { ops: done, rev, stmts } = await plan(db, h, ops.length ? ops : body?.ops, now);
  if (stmts.length > MAX_WRITES && scope !== "delete") fail(50854, "這次改的東西太多了，分兩次送");
  if (target && ops[0].move_out == null) done[0].move_out = dayOf(h.tz, now);   // 房租算到提出那天，不是生效那天
  const memo = body?.note ? str(body.note, 200, "說明") : null;
  const p = await db.first<Proposal>(
    `INSERT INTO proposal (house_id, kind, proposer_id, target_id, payload, created_at) SELECT ?1, 'settings', ?2, ?3, ?4, ?5
     WHERE NOT EXISTS (SELECT 1 FROM proposal WHERE house_id = ?1 AND kind = 'settings' AND status = 'open' AND proposer_id = ?2 AND payload = ?4) RETURNING *`,
    h.house_id, me.member_id, target, JSON.stringify({ ops: done, note: memo, rev, ...(scope ? { scope } : {}) }), now);
  if (!p) fail(50827, "已經有一個一樣的提案在等大家回應了");   // 連按
  await db.batch([
    db.prep(`INSERT INTO proposal_vote (proposal_id, member_id, approve, voted_at) VALUES (?, ?, 1, ?)`, p!.proposal_id, me.member_id, now),
    note(db, h.house_id, "proposal", now, { by: me.member_id, data: { proposal_id: p!.proposal_id, scope } }),
    ...(target ? [note(db, h.house_id, "lost_you", now, { to: target, by: me.member_id, data: { proposal_id: p!.proposal_id } })] : [])]);
  return { proposal_id: p!.proposal_id, status: await decide(db, h, p!, now) };
}

export async function vote(db: Db, h: House, me: Me, id: number, approve: boolean, now: number) {
  const p = await getProposal(db, h, id);
  if (p.status !== "open") fail(50801, "這件事已經結束了");
  if (!needed(p, await activeMembers(db, h, now)).includes(me.member_id)) fail(50823, "這件事不用你同意", 403);
  if (p.apply_at != null && ruleOf(p) !== "identity") fail(50839, "已經通過了，在等生效那天");
  await db.run(`INSERT INTO proposal_vote (proposal_id, member_id, approve, voted_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (proposal_id, member_id) DO UPDATE SET approve = excluded.approve, voted_at = excluded.voted_at`,
    id, me.member_id, approve ? 1 : 0, now);
  return { status: await decide(db, h, p, now) };
}

/** 撤回：改設定、轉移主人由提出的人撤回；申請加入、重設代碼由申請的那支手機（帶著新代碼）撤回 */
export async function withdraw(db: Db, h: House, req: Request, me: Me | null, id: number, now: number) {
  const p = await getProposal(db, h, id);
  if (p.status !== "open") fail(50801, "這件事已經結束了");
  const code = normalizeCode(req.headers.get("x-member-code"));
  const mine = p.proposer_id != null ? me?.member_id === p.proposer_id
    : isCode(code, 12) && (await hashCode(code)) === p.code_hash;
  if (!mine) fail(50824, "只有提出的人可以撤回", 403);
  await db.batch([close(db, id, "withdrawn", null, now)]);
}

/** 換家主：家主自己轉（對方同意），或任何室友提出、大家投票（不用等家主同意） */
export async function proposeOwner(db: Db, h: House, me: Me, body: any, now: number) {
  const o = await db.first<{ owner_id: number | null }>(`SELECT owner_id FROM house WHERE house_id = ?`, h.house_id);
  const byVote = o!.owner_id !== me.member_id, to = Number(body?.member_id);
  if (to === o!.owner_id) fail(50826, "要轉給別人");
  const t = (await activeMembers(db, h, now)).find((m) => m.member_id === to);
  if (!t || t.move_out) fail(50827, "主人要轉給還住著、沒有要退租的室友");
  if (await db.first(`SELECT 1 AS x FROM proposal WHERE house_id = ? AND kind = 'owner' AND status = 'open' AND COALESCE(json_extract(payload, '$.vote'), 0) = ?`, h.house_id, byVote ? 1 : 0))
    fail(50828, "已經有一個換主人的提案在等回應");
  const p = await db.first<Proposal>(
    `INSERT INTO proposal (house_id, kind, proposer_id, target_id, payload, created_at) SELECT ?1, 'owner', ?2, ?3, ?4, ?5
     WHERE NOT EXISTS (SELECT 1 FROM proposal WHERE house_id = ?1 AND kind = 'owner' AND status = 'open' AND payload = ?4) RETURNING *`,
    h.house_id, me.member_id, to, JSON.stringify(byVote ? { vote: 1 } : {}), now);
  if (!p) fail(50828, "已經有一個換主人的提案在等回應");
  await db.batch([
    ...(byVote ? [db.prep(`INSERT INTO proposal_vote (proposal_id, member_id, approve, voted_at) VALUES (?, ?, 1, ?)`, p!.proposal_id, me.member_id, now)] : []),
    note(db, h.house_id, "proposal", now, { to: byVote ? null : to, by: me.member_id, data: { proposal_id: p!.proposal_id, scope: "owner" } })]);
  return { proposal_id: p!.proposal_id, status: byVote ? await decide(db, h, p!, now) : "open" };
}

// ---------------------------------------------------------------- 新室友申請加入、忘記代碼

async function checkJoin(db: Db, h: House, d: { name: string; space_id: number; move_in: string }, now: number) {
  const dup = await db.first(`SELECT 1 AS x FROM member WHERE house_id = ? AND name = ?`, h.house_id, d.name);
  if (dup) fail(50829, "這個家已經有人叫這個名字了（退租的也算），換一個名字");
  // 早就住在一起的人：入住日可以往前填，最早到帳本第一天，不能落在結算過的期、也不能跟前一位住這間的人重疊
  const b = await db.first<{ ledger: string | null; open: string | null; busy: string | null }>(`SELECT ledger_from AS ledger,
      (SELECT MAX(end_day) FROM period p WHERE p.house_id = h.house_id AND p.settled_at IS NOT NULL) AS open,
      (SELECT MAX(COALESCE(t.to_day, m.move_out)) FROM tenancy t JOIN member m ON m.member_id = t.member_id WHERE t.space_id = ?) AS busy
    FROM house h WHERE house_id = ?`, d.space_id, h.house_id);
  const first = b!.ledger ?? dayOf(h.tz, now);
  if (!isDay(d.move_in) || d.move_in < first) fail(50031, `入住日最早填到 ${first}（這個家開始記帳那天）`);
  if (b!.open && d.move_in < b!.open) fail(50851, `入住日最早填到 ${b!.open}：更早的已經結算過了`);
  if (b!.busy && d.move_in < b!.busy) fail(50852, `那間房到 ${b!.busy} 以前還有人住`);
  if (d.move_in > addMonths(monthOf(h.tz, now), 3) + "-01") fail(50830, "入住日最多選到三個月後");
  const s = await db.first<{ private_rent: number; outside: number | null }>(
    `SELECT private_rent, outside FROM space WHERE space_id = ? AND house_id = ? AND kind = 'private' AND owner_id IS NULL`, d.space_id, h.house_id);
  if (!s) fail(50033, "這間房不是空房");
  const n = (await activeMembers(db, h, now)).length;
  if (n >= LIMITS.members) fail(50025, `室友最多 ${LIMITS.members} 位`);
  const p = await db.first<{ s: number; total: number }>(
    `SELECT COALESCE(SUM(s.private_rent), 0) + (SELECT COALESCE(SUM(outside), 0) FROM space x WHERE x.house_id = s.house_id AND x.space_id <> ${Number(d.space_id)}) AS s, (SELECT total_rent FROM house WHERE house_id = ?) AS total
     FROM space s JOIN member m ON m.member_id = s.owner_id WHERE s.house_id = ? AND m.move_out IS NULL`, h.house_id, h.house_id);
  if (p!.s + s!.private_rent > p!.total) fail(50008, "房間租金加起來超過總租金");
  return s!;
}

/** 新室友：先看過所有設定、勾同意，送出申請；代碼現在就給，過半數室友同意後才能用 */
export async function requestJoin(db: Db, h: House, body: any, now: number) {
  if (body?.agree !== true) fail(50831, "要先看過這個家的所有設定，勾選同意");
  const rev = Number(body?.settings_rev);
  const cur = await db.first<{ settings_rev: number }>(`SELECT settings_rev FROM house WHERE house_id = ?`, h.house_id);
  if (cur!.settings_rev !== rev) fail(50832, "設定剛剛改過了，請重新整理、再看一次設定");
  const d = { name: str(body?.name, 30, "名字"), space_id: Number(body?.space_id), move_in: String(body?.move_in ?? dayOf(h.tz, now)), rev };
  await checkJoin(db, h, d, now);
  const open = await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM proposal WHERE house_id = ? AND kind = 'join' AND status = 'open'`, h.house_id);
  if (open!.n >= 5) fail(50833, "已經有 5 個人在等加入了，請大家先處理");
  const same = await db.first(`SELECT 1 AS x FROM proposal WHERE house_id = ? AND kind = 'join' AND status = 'open'
                               AND (json_extract(payload, '$.name') = ? OR json_extract(payload, '$.space_id') = ?)`, h.house_id, d.name, d.space_id);
  if (same) fail(50834, "已經有人用這個名字或這間房在申請了");
  const code = newMemberCode(), hash = await hashCode(code);
  // 上面的檢查再寫進同一句 INSERT：連按好幾下同時送來，也只會有一筆申請
  const p = await db.first<{ proposal_id: number }>(
    `INSERT INTO proposal (house_id, kind, payload, code_hash, created_at) SELECT ?, 'join', ?, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM proposal WHERE house_id = ? AND kind = 'join' AND status = 'open'
                       AND (json_extract(payload, '$.name') = ? OR json_extract(payload, '$.space_id') = ?))
       AND (SELECT COUNT(*) FROM proposal WHERE house_id = ? AND kind = 'join' AND status = 'open') < 5
     RETURNING proposal_id`,
    h.house_id, JSON.stringify(d), hash, now, h.house_id, d.name, d.space_id, h.house_id);
  if (!p) fail(50834, "已經有人用這個名字或這間房在申請了");
  await db.batch([note(db, h.house_id, "join", now, { data: { proposal_id: p!.proposal_id } })]);
  return { proposal_id: p!.proposal_id, code };
}

/** 忘記代碼：任何拿到家的連結的人都能申請（自己打名字，不列名單），所以要其他室友過半同意（請當面確認是本人），再等 3 天，本人能擋 */
export async function requestReset(db: Db, h: House, body: any, now: number) {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const active = await activeMembers(db, h, now);
  const id = active.find((m) => m.name === name)?.member_id ?? 0;
  if (!id) fail(51005, "找不到這位室友");
  if (active.length < 2) fail(50835, "這個家只有你一個人，沒有人能幫你確認。可以先匯出資料，再匯入成一個新的家");
  await notAgain(db, h, id, "reset_code", now);
  const open = await db.first(`SELECT 1 AS x FROM proposal WHERE house_id = ? AND kind = 'reset_code' AND status = 'open' AND target_id = ?`, h.house_id, id);
  if (open) fail(50836, "已經有人在幫這位室友申請新代碼了；要重來的話，請室友先按不同意");
  const code = newMemberCode(), hash = await hashCode(code);
  const p = await db.first<{ proposal_id: number }>(
    `INSERT INTO proposal (house_id, kind, target_id, payload, code_hash, created_at) SELECT ?, 'reset_code', ?, '{}', ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM proposal WHERE house_id = ? AND kind = 'reset_code' AND status = 'open' AND target_id = ?) RETURNING proposal_id`,
    h.house_id, id, hash, now, h.house_id, id);
  if (!p) fail(50836, "已經有人在幫這位室友申請新代碼了；要重來的話，請室友先按不同意");
  await db.batch([note(db, h.house_id, "proposal", now, { data: { proposal_id: p!.proposal_id, scope: "reset" } }),
    note(db, h.house_id, "reset_you", now, { to: id, data: { proposal_id: p!.proposal_id } })]);
  return { proposal_id: p!.proposal_id, code };
}

// ---------------------------------------------------------------- 給網頁看

/** 還在等同意的申請人（入住、換代碼）：他還看不到這個家，只告訴他這件事的進度，不說誰同意誰沒有 */
export async function pendingOf(db: Db, h: House, raw: string | null, now: number) {
  const code = normalizeCode(raw ?? "");
  if (!isCode(code, 12)) return null;
  const p = await db.first<Proposal & { result: string | null }>(`SELECT * FROM proposal WHERE house_id = ? AND code_hash = ? AND kind IN ('join', 'reset_code') ORDER BY proposal_id DESC LIMIT 1`,
    h.house_id, await hashCode(code));
  if (!p) return null;
  const t = tally(p, await activeMembers(db, h, now), await db.all<Vote>(`SELECT member_id, approve FROM proposal_vote WHERE proposal_id = ?`, p.proposal_id), [], now);
  return { proposal_id: p.proposal_id, kind: p.kind, status: p.status === "open" && p.apply_at != null ? "waiting" : p.status, result: p.result, yes: t.yes, goal: t.goal,
    apply_at: stamp(h.tz, p.apply_at) };
}

/** 還沒結束的，加上最近結束的幾件；每件附上誰同意了、還在等誰 */
export async function listProposals(db: Db, h: House, active: Act[], ts: (t: number | null) => string | null, now: number) {
  const rows = await db.all<Proposal & { closed_at: number | null; result: string | null; votes: string; seens: string }>(
    `SELECT p.*, (SELECT json_group_array(json_object('member_id', v.member_id, 'approve', v.approve)) FROM proposal_vote v WHERE v.proposal_id = p.proposal_id) AS votes,
       (SELECT json_group_array(json_object('member_id', s.member_id, 'seen_at', s.seen_at)) FROM proposal_seen s WHERE s.proposal_id = p.proposal_id) AS seens
     FROM proposal p WHERE house_id = ? AND (status = 'open' OR proposal_id IN (
       SELECT proposal_id FROM proposal WHERE house_id = ? AND status <> 'open' ORDER BY closed_at DESC LIMIT 8))
     ORDER BY created_at DESC, proposal_id DESC`, h.house_id, h.house_id);
  return rows.map((r) => {
    const v = JSON.parse(r.votes) as Vote[], t = tally(r, active, v, JSON.parse(r.seens), now), open = r.status === "open";
    return {
      proposal_id: r.proposal_id, kind: r.kind, proposer_id: r.proposer_id, target_id: r.target_id,
      data: JSON.parse(r.payload), status: open && r.apply_at != null ? "waiting" : r.status, result: r.result, rule: t.rule,
      created_at: ts(r.created_at), closed_at: ts(r.closed_at), apply_at: ts(r.apply_at), deadline: open && !t.no ? ts(t.deadline) : null,
      approved: v.filter((x) => x.approve).map((x) => x.member_id),
      rejected: v.filter((x) => !x.approve).map((x) => x.member_id),
      need: open ? t.need : [], goal: t.goal, waiting: open && r.apply_at == null ? t.waiting : [],
    };
  });
}
