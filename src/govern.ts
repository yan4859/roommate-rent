// 改設定要大家同意：主人提出改動 → 其他室友在網頁上看到改了什麼 → 全部同意才生效，有一人不同意就取消。
// 同一套機制也用在：新室友申請加入（大家同意才住進來）、轉移主人（對方同意）、忘記代碼（其他人同意才換新代碼）。
//
// 套用改動時，所有寫入放在同一批（D1 batch = 同一個交易）：要嘛全部生效，要嘛全部不生效。
// 寫入前先在記憶體裡照順序模擬一次，檢查「房間租金加起來不能超過總租金」這類要看全部改動才知道的規則。

import { Db, AppError, fail } from "./db.ts";
import { type House, MINUTES, DIRTY, EFFORT, suggestPoints } from "./rules.ts";
import { activeMembers, hashCode, newMemberCode, normalizeCode, isCode, type Me } from "./auth.ts";
import { addDays, addMonths, dayOf, dayStart, isDay, monthOf } from "./time.ts";
import { LIMITS, deleteStatements, num, str } from "./house.ts";

export type Op =
  | { op: "house"; name?: string; total_rent?: number }
  | { op: "space"; space_id: number; name?: string; ping?: number; private_rent?: number }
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
  | { op: "delete_house" };

const MAX_OPS = 15;   // D1 免費方案一次請求最多 50 個查詢

// 設定的生效日：房租、房間租金、每期起始日從下一期開始；其他設定、家事分數從明天開始
async function nextPeriodStart(db: Db, h: House, today: string) {
  const p = await db.first<{ end_day: string }>(`SELECT end_day FROM period WHERE house_id = ? AND settled_at IS NULL ORDER BY start_day LIMIT 1`, h.house_id);
  return p?.end_day ?? today;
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

type Space = { space_id: number | null; name: string; kind: string; ping: number; owner_id: number | null; private_rent: number | null };

async function snapshot(db: Db, h: House, now: number) {
  const [spaces, members, chores, treats, settled, house] = await Promise.all([
    db.all<Space>(`SELECT space_id, name, kind, ping, owner_id, private_rent FROM space WHERE house_id = ?`, h.house_id),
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
 * 回傳的 ops 補上了「改之前」的值，網頁用它顯示「總租金 12,000 → 13,000」。
 */
export async function plan(db: Db, h: House, raw: unknown, now: number) {
  if (!Array.isArray(raw) || raw.length === 0) fail(50810, "沒有要改的東西");
  const list = raw as any[];
  if (list.length > MAX_OPS) fail(50811, `一次最多改 ${MAX_OPS} 項，分兩次送`);
  if (list.some((o) => o?.op === "delete_house") && list.length > 1) fail(50812, "刪除整個家要單獨送出");
  const s = await snapshot(db, h, now);
  const hid = h.house_id;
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
        ops.push({ op: "house", name, total_rent: total, before });
        stmts.push(db.prep(`UPDATE house SET name = ?, total_rent = ? WHERE house_id = ?`, name, total, hid));
        if (o.total_rent != null && total !== before.total_rent)
          stmts.push(...revStmts(db, hid, await nextPeriodStart(db, h, dayOf(h.tz, now)), "total_rent", total, now));
        break;
      }
      case "space": {
        const sp = s.spaces.find((x) => x.space_id === Number(o.space_id));
        if (!sp) fail(50030, "找不到這個空間");
        const before = { name: sp!.name, ping: sp!.ping, private_rent: sp!.private_rent };
        if (o.name != null && o.name !== sp!.name) {
          const n = str(o.name, 30, "空間名稱");
          if (spaceNames.has(n)) fail(50027, "空間名稱不能重複");
          spaceNames.delete(sp!.name); spaceNames.add(n); sp!.name = n;
        }
        if (o.ping != null) sp!.ping = num(o.ping, 0.1, 1000, "坪數");
        if (o.private_rent != null && sp!.kind === "private") sp!.private_rent = num(o.private_rent, 0, 10_000_000, "房間租金", true);
        ops.push({ op: "space", space_id: sp!.space_id, name: sp!.name, ping: sp!.ping, private_rent: sp!.private_rent, before });
        stmts.push(db.prep(`UPDATE space SET name = ?, ping = ?, private_rent = ? WHERE space_id = ? AND house_id = ?`,
          sp!.name, sp!.ping, sp!.private_rent, sp!.space_id, hid));
        if (sp!.kind === "private" && sp!.private_rent !== before.private_rent) {
          // 有人住：下一期起；空房：今天起（沒人在付，下一個住進來的人照新價）
          const today = dayOf(h.tz, now);
          const from = sp!.owner_id == null ? today : await nextPeriodStart(db, h, today);
          stmts.push(db.prep(`INSERT INTO space_rev (space_id, from_day, private_rent) VALUES (?, ?, ?)
            ON CONFLICT (space_id, from_day) DO UPDATE SET private_rent = excluded.private_rent`, sp!.space_id, from, sp!.private_rent),
            db.prep(`UPDATE space_rev SET private_rent = ? WHERE space_id = ? AND from_day > ?`, sp!.private_rent, sp!.space_id, from));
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
        s.spaces.push({ space_id: null, name: n, kind, ping, owner_id: null, private_rent: rent });
        ops.push({ op: "space_add", name: n, kind, ping, private_rent: rent });
        stmts.push(db.prep(`INSERT INTO space (house_id, name, kind, ping, private_rent) VALUES (?, ?, ?, ?, ?)`, hid, n, kind, ping, rent));
        if (kind === "private") stmts.push(db.prep(`INSERT INTO space_rev (space_id, from_day, private_rent)
          SELECT space_id, ?, ? FROM space WHERE house_id = ? AND name = ?`, dayOf(h.tz, now), rent, hid, n));
        break;
      }
      case "setting": {
        // 使用量、保底、通知期天數從明天起；每期起始日從下一期起
        const today = dayOf(h.tz, now), tomorrow = addDays(today, 1);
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
          stmts.push(...revStmts(db, hid, await nextPeriodStart(db, h, today), "period_day", after.period_day as number, now));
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
          else stmts.push(...revStmts(db, hid, await nextPeriodStart(db, h, today), "private_price", pr, now));
        }
        if (!Object.keys(after).length) fail(50810, "沒有要改的東西");
        ops.push({ op: "setting", ...after, from: tomorrow });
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
              sharers = excluded.sharers`, cur!.chore_type_id, addDays(dayOf(h.tz, now), 1), pts, days, JSON.stringify(sharers)));
        }
        break;
      }
      case "chore_retire": {
        const c = s.chores.find((x) => x.chore_type_id === Number(o.chore_type_id) && x.active_to == null);
        if (!c) fail(50814, "找不到這件家事（可能已經停用了）");
        if (c!.active_from >= now) fail(50815, "剛加的家事要等一下才能停用");
        const until = dayStart(h.tz, addDays(dayOf(h.tz, now), 1));   // 今天照常產生，明天起停（基金裡它的錢在這期結算時退）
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
        // 室友失聯：主人替他提搬走、其他人都同意。房租算到提出那天；家事的份回推到這一期第一天停；不套通知期
        const m = s.members.find((x) => x.member_id === Number(o.member_id));
        if (!m || (m.move_out && m.move_out <= dayOf(h.tz, now))) fail(50302, "這位室友已經搬走了，或不住在這個家");
        const today = dayOf(h.tz, now);
        let date = o.move_out == null ? today : String(o.move_out);
        if (!isDay(date) || date > today) fail(50303, "失聯的室友搬走日是今天或之前（自己要搬走的人到「搬走」那裡告知）");
        if (date <= m!.move_in) fail(50304, "搬走日要在入住日之後");
        // 已經結算過的期不能動：搬走日最早只能到還沒結算的這一期第一天
        const ps = await db.first<{ start_day: string }>(`SELECT start_day FROM period WHERE house_id = ? AND settled_at IS NULL ORDER BY start_day LIMIT 1`, hid);
        if (ps && date < ps.start_day) date = ps.start_day;
        if (date <= m!.move_in) fail(50304, "搬走日要在入住日之後");
        leaving.add(m!.member_id);
        const stay = s.members.filter((x) => !leaving.has(x.member_id) && !x.move_out);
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
        stmts.push(db.prep(`UPDATE house SET collector_id = ? WHERE house_id = ? AND collector_id = ?`, owner, hid, m!.member_id),
          db.prep(`UPDATE member SET move_out = ?, lost = 1, notice_day = NULL, notice_end = NULL, hold_room = NULL WHERE member_id = ? AND house_id = ?`, date, m!.member_id, hid),
          db.prep(`UPDATE space SET owner_id = NULL WHERE owner_id = ? AND house_id = ?`, m!.member_id, hid),
          db.prep(`UPDATE tenancy SET to_day = ? WHERE member_id = ? AND to_day IS NULL`, date, m!.member_id),
          db.prep(`INSERT INTO absence (member_id, day, kind, created_at) SELECT ?, value, 'lost', ? FROM json_each(?) WHERE 1
            ON CONFLICT (member_id, day) DO UPDATE SET kind = 'lost'`, m!.member_id, now, JSON.stringify(lostDays)));
        break;
      }
      case "delete_house":
        ops.push({ op: "delete_house", before: { name } });
        stmts.push(...deleteStatements(db, hid));
        break;
      default:
        fail(50818, "看不懂這個改動");
    }
  }
  // 全部改完之後：住著的人的房間租金加起來不能超過總租金
  const priv = s.spaces.filter((x) => x.kind === "private" && x.owner_id != null && !leaving.has(x.owner_id)
    && s.members.some((m) => m.member_id === x.owner_id && !m.move_out)).reduce((a, x) => a + (x.private_rent ?? 0), 0);
  if (priv > total) fail(50008, "房間租金加起來超過總租金");
  return { ops, stmts, rev: s.house.settings_rev };
}

// ---------------------------------------------------------------- 誰要同意

type Proposal = {
  proposal_id: number; house_id: number; kind: "settings" | "join" | "owner" | "reset_code";
  proposer_id: number | null; target_id: number | null; payload: string; code_hash: string | null; status: string;
};

/** 這件事要哪些人同意：改設定＝提出的人以外的所有室友；加入＝所有室友；轉移主人＝接手的人；重設代碼＝本人以外的所有室友 */
export function needed(p: Pick<Proposal, "kind" | "proposer_id" | "target_id"> & { payload?: string | null }, active: { member_id: number }[]): number[] {
  const ids = active.map((m) => m.member_id);
  switch (p.kind) {
    case "settings": {
      // 失聯的人不用（也沒辦法）同意自己被搬走
      let lost: number[] = [];
      try { lost = (JSON.parse(p.payload ?? "{}").ops ?? []).filter((o: any) => o.op === "move_out").map((o: any) => Number(o.member_id)); } catch {}
      return ids.filter((x) => x !== p.proposer_id && !lost.includes(x));
    }
    case "join": return ids;
    case "owner": return p.target_id != null && ids.includes(p.target_id) ? [p.target_id] : [];
    case "reset_code": return ids.filter((x) => x !== p.target_id);
  }
}

async function getProposal(db: Db, h: House, id: number) {
  const p = await db.first<Proposal>(`SELECT * FROM proposal WHERE proposal_id = ? AND house_id = ?`, id, h.house_id);
  if (!p) fail(50819, "找不到這件事");
  return p!;
}

const close = (db: Db, id: number, status: string, result: string | null, now: number) =>
  db.prep(`UPDATE proposal SET status = ?, result = ?, closed_at = ? WHERE proposal_id = ?`, status, result, now, id);

/** 看票數決定：有人不同意 → 取消；該同意的都同意了 → 套用。兩個人同時投下最後一票時，觸發程序讓它只套用一次。 */
async function decide(db: Db, h: House, p: Proposal, now: number): Promise<string> {
  const active = await activeMembers(db, h, now);
  const need = needed(p, active);
  const votes = await db.all<{ member_id: number; approve: number }>(
    `SELECT member_id, approve FROM proposal_vote WHERE proposal_id = ?`, p.proposal_id);
  const counted = votes.filter((v) => need.includes(v.member_id));
  try {
    if (counted.some((v) => !v.approve)) {
      await db.run(`UPDATE proposal SET status = 'rejected', closed_at = ? WHERE proposal_id = ?`, now, p.proposal_id);
      return "rejected";
    }
    if (need.length && counted.length < need.length) return "open";
    if (!need.length && p.kind !== "settings") return "open";   // 沒有人能確認的（例如只住一個人時忘記代碼）不會自己通過
    let stmts: D1PreparedStatement[];
    try {
      stmts = await applyStatements(db, h, p, now);
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      await db.batch([close(db, p.proposal_id, "failed", e.message.slice(0, 300), now)]);
      return "failed";
    }
    await db.batch([close(db, p.proposal_id, "applied", null, now), ...stmts]);
    return "applied";
  } catch (e) {
    if (e instanceof AppError && e.code === 50801) return "closed";   // 別人剛好先完成了
    throw e;
  }
}

async function applyStatements(db: Db, h: House, p: Proposal, now: number): Promise<D1PreparedStatement[]> {
  const data = JSON.parse(p.payload);
  const hid = h.house_id;
  switch (p.kind) {
    case "settings": {
      const { stmts } = await plan(db, h, data.ops, now);
      // 家事的改動不算「設定改過了」：不然有人提一件家事，等著的入住申請就要重來
      if (data.scope === "chores") return stmts;
      return [db.prep(`UPDATE house SET settings_rev = settings_rev + 1 WHERE house_id = ?`, hid), ...stmts];
    }
    case "join": {
      const cur = await db.first<{ settings_rev: number }>(`SELECT settings_rev FROM house WHERE house_id = ?`, hid);
      if (cur!.settings_rev !== data.rev) fail(50820, "申請之後設定改過了，要請他重新看過設定再申請一次");
      await checkJoin(db, h, data, now);
      const mid = `(SELECT member_id FROM member WHERE house_id = ${Number(hid)} AND name = ?)`;
      return [
        db.prep(`INSERT INTO member (house_id, name, move_in, code_hash) VALUES (?, ?, ?, ?)`, hid, data.name, data.move_in, p.code_hash),
        db.prep(`UPDATE space SET owner_id = ${mid} WHERE space_id = ? AND house_id = ? AND owner_id IS NULL`, data.name, data.space_id, hid),
        db.prep(`INSERT INTO tenancy (member_id, space_id, from_day) SELECT ${mid}, ?, ?`, data.name, data.space_id, data.move_in),
      ];
    }
    case "owner": {
      const cur = await db.first<{ owner_id: number | null }>(`SELECT owner_id FROM house WHERE house_id = ?`, hid);
      if (cur!.owner_id !== p.proposer_id) fail(50821, "提出轉移的人已經不是主人了");
      return [db.prep(`UPDATE house SET owner_id = ? WHERE house_id = ?`, p.target_id, hid)];
    }
    case "reset_code":
      return [db.prep(`UPDATE member SET code_hash = ? WHERE member_id = ? AND house_id = ?`, p.code_hash, p.target_id, hid)];
  }
}

// ---------------------------------------------------------------- 提出、投票、撤回

/**
 * 送出一串設定改動。家事的改動（新增、修改、停用）誰都可以提，而且可以跟其他提案同時投票；
 * 其他設定（租金、使用量、房間…）只有主人能提，同一時間只能有一個
 */
export async function proposeSettings(db: Db, h: House, me: Me, body: any, now: number) {
  const o = await db.first<{ owner_id: number | null }>(`SELECT owner_id FROM house WHERE house_id = ?`, h.house_id);
  const choresOnly = Array.isArray(body?.ops) && body.ops.length > 0 && body.ops.every((x: any) => CHORE_OPS.has(x?.op));
  // 本人提自己搬走：誰都可以，跟其他改動一樣要大家同意；替別人提搬走只有主人能做
  // 自己搬走改成本人告知（POST /move-out），不再走提案
  if (Array.isArray(body?.ops) && body.ops.some((x: any) => x?.op === "move_out" && Number(x.member_id) === me.member_id))
    fail(50838, "自己搬走不用大家同意：到「搬走」那裡直接告知");
  const selfMove = false;
  if (!choresOnly && !selfMove && o!.owner_id !== me.member_id)
    fail(50822, "只有主人可以改這項設定；家事的改動、自己搬走誰都可以提", 403);
  if (selfMove) {
    const n = await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM proposal WHERE house_id = ? AND kind = 'settings'
      AND status = 'open' AND proposer_id = ? AND json_extract(payload, '$.scope') = 'self_move'`, h.house_id, me.member_id);
    if (n!.n) fail(50837, "你已經提過搬走了，等大家回應或先撤回");
  }
  if (choresOnly) {
    const n = await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM proposal WHERE house_id = ? AND kind = 'settings'
      AND status = 'open' AND json_extract(payload, '$.scope') = 'chores'`, h.house_id);
    if (n!.n >= 10) fail(50827, "等大家同意的家事改動太多了（最多 10 個），先處理完再提");
  }
  const { ops, rev } = await plan(db, h, body?.ops, now);
  const note = body?.note ? str(body.note, 200, "說明") : null;
  const p = await db.first<Proposal>(
    `INSERT INTO proposal (house_id, kind, proposer_id, payload, created_at) VALUES (?, 'settings', ?, ?, ?) RETURNING *`,
    h.house_id, me.member_id, JSON.stringify({ ops, note, rev, ...(choresOnly ? { scope: "chores" } : selfMove ? { scope: "self_move" } : {}) }), now);
  await db.run(`INSERT INTO proposal_vote (proposal_id, member_id, approve, voted_at) VALUES (?, ?, 1, ?)`, p!.proposal_id, me.member_id, now);
  return { proposal_id: p!.proposal_id, status: await decide(db, h, p!, now) };
}

export async function vote(db: Db, h: House, me: Me, id: number, approve: boolean, now: number) {
  const p = await getProposal(db, h, id);
  if (p.status !== "open") fail(50801, "這件事已經結束了");
  if (!needed(p, await activeMembers(db, h, now)).includes(me.member_id)) fail(50823, "這件事不用你同意", 403);
  await db.run(`INSERT INTO proposal_vote (proposal_id, member_id, approve, voted_at) VALUES (?, ?, ?, ?)`,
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

/** 轉移主人：主人提出，對方同意才生效 */
export async function proposeOwner(db: Db, h: House, me: Me, body: any, now: number) {
  const o = await db.first<{ owner_id: number | null }>(`SELECT owner_id FROM house WHERE house_id = ?`, h.house_id);
  if (o!.owner_id !== me.member_id) fail(50825, "只有主人可以轉移主人", 403);
  const to = Number(body?.member_id);
  if (to === me.member_id) fail(50826, "要轉給別人");
  const active = await activeMembers(db, h, now);
  const t = active.find((m) => m.member_id === to);
  if (!t || t.move_out) fail(50827, "主人要轉給還住著、沒有要退租的室友");
  const open = await db.first(`SELECT 1 AS x FROM proposal WHERE house_id = ? AND kind = 'owner' AND status = 'open'`, h.house_id);
  if (open) fail(50828, "已經有一個轉移主人在等對方同意");
  const p = await db.first<Proposal>(
    `INSERT INTO proposal (house_id, kind, proposer_id, target_id, payload, created_at) VALUES (?, 'owner', ?, ?, '{}', ?) RETURNING *`,
    h.house_id, me.member_id, to, now);
  return { proposal_id: p!.proposal_id, status: "open" };
}

// ---------------------------------------------------------------- 新室友申請加入、忘記代碼

async function checkJoin(db: Db, h: House, d: { name: string; space_id: number; move_in: string }, now: number) {
  const dup = await db.first(`SELECT 1 AS x FROM member WHERE house_id = ? AND name = ?`, h.house_id, d.name);
  if (dup) fail(50829, "這個家已經有人叫這個名字了（退租的也算），換一個名字");
  const today = dayOf(h.tz, now);
  if (!isDay(d.move_in) || d.move_in < today) fail(50031, "入住日要是今天或之後");
  if (d.move_in > addMonths(monthOf(h.tz, now), 3) + "-01") fail(50830, "入住日最多選到三個月後");
  const s = await db.first<{ private_rent: number }>(
    `SELECT private_rent FROM space WHERE space_id = ? AND house_id = ? AND kind = 'private' AND owner_id IS NULL`, d.space_id, h.house_id);
  if (!s) fail(50033, "這間房不是空房");
  const n = (await activeMembers(db, h, now)).length;
  if (n >= LIMITS.members) fail(50025, `室友最多 ${LIMITS.members} 位`);
  const p = await db.first<{ s: number; total: number }>(
    `SELECT COALESCE(SUM(s.private_rent), 0) AS s, (SELECT total_rent FROM house WHERE house_id = ?) AS total
     FROM space s JOIN member m ON m.member_id = s.owner_id WHERE s.house_id = ? AND m.move_out IS NULL`, h.house_id, h.house_id);
  if (p!.s + s!.private_rent > p!.total) fail(50008, "房間租金加起來超過總租金");
}

/** 新室友：先看過所有設定、勾同意，送出申請；代碼現在就給，大家同意後才能用 */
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
  return { proposal_id: p!.proposal_id, code };
}

/** 忘記代碼：任何拿到家的連結的人都能申請，所以要本人以外的室友都同意（請當面確認是本人）才換新代碼 */
export async function requestReset(db: Db, h: House, body: any, now: number) {
  const id = Number(body?.member_id);
  const active = await activeMembers(db, h, now);
  if (!active.some((m) => m.member_id === id)) fail(51005, "找不到這位室友");
  if (active.length < 2) fail(50835, "這個家只有你一個人，沒有人能幫你確認。可以先匯出資料，再匯入成一個新的家");
  const open = await db.first(`SELECT 1 AS x FROM proposal WHERE house_id = ? AND kind = 'reset_code' AND status = 'open' AND target_id = ?`, h.house_id, id);
  if (open) fail(50836, "已經有人在幫這位室友申請新代碼了；要重來的話，請室友先按不同意");
  const code = newMemberCode(), hash = await hashCode(code);
  const p = await db.first<{ proposal_id: number }>(
    `INSERT INTO proposal (house_id, kind, target_id, payload, code_hash, created_at) SELECT ?, 'reset_code', ?, '{}', ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM proposal WHERE house_id = ? AND kind = 'reset_code' AND status = 'open' AND target_id = ?) RETURNING proposal_id`,
    h.house_id, id, hash, now, h.house_id, id);
  if (!p) fail(50836, "已經有人在幫這位室友申請新代碼了；要重來的話，請室友先按不同意");
  return { proposal_id: p!.proposal_id, code };
}

// ---------------------------------------------------------------- 給網頁看

/** 還沒結束的，加上最近結束的幾件；每件附上誰同意了、還在等誰 */
export async function listProposals(db: Db, h: House, active: { member_id: number }[], ts: (t: number | null) => string | null) {
  const rows = await db.all<Proposal & { created_at: number; closed_at: number | null; result: string | null }>(
    `SELECT * FROM proposal WHERE house_id = ? AND (status = 'open' OR proposal_id IN (
       SELECT proposal_id FROM proposal WHERE house_id = ? AND status <> 'open' ORDER BY closed_at DESC LIMIT 8))
     ORDER BY created_at DESC, proposal_id DESC`, h.house_id, h.house_id);
  if (!rows.length) return [];
  const votes = await db.all<{ proposal_id: number; member_id: number; approve: number }>(
    `SELECT v.proposal_id, v.member_id, v.approve FROM proposal_vote v JOIN proposal p ON p.proposal_id = v.proposal_id
     WHERE p.house_id = ? AND p.proposal_id IN (${rows.map(() => "?").join(",")})`, h.house_id, ...rows.map((r) => r.proposal_id));
  return rows.map((r) => {
    const v = votes.filter((x) => x.proposal_id === r.proposal_id);
    const need = r.status === "open" ? needed(r, active) : [];
    return {
      proposal_id: r.proposal_id, kind: r.kind, proposer_id: r.proposer_id, target_id: r.target_id,
      data: JSON.parse(r.payload), status: r.status, result: r.result,
      created_at: ts(r.created_at), closed_at: ts(r.closed_at),
      approved: v.filter((x) => x.approve).map((x) => x.member_id),
      rejected: v.filter((x) => !x.approve).map((x) => x.member_id),
      waiting: need.filter((id) => !v.some((x) => x.member_id === id)),
    };
  });
}
