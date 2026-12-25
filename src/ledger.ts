// 每天的帳。純函式，不碰資料庫：
// 輸入一個家的全部資料，算出每一天每個人的基本房租、每件家事的產出和該做的份、每分價，
// 再把完成紀錄「拿走」的分數攤回那幾天。試算、正式結算、基金餘額、停用退還都用同一套。

import { addDays } from "./time.ts";

export type Day = string;   // 'YYYY-MM-DD'（家的時區）
export type Rev<T> = { from: Day } & T;   // 從這天（含）起生效；陣列照 from 由小到大

export const dayDiff = (a: Day, b: Day) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);

export function at<T extends { from: Day }>(revs: T[], d: Day): T | null {
  let r: T | null = null;
  for (const x of revs) { if (x.from <= d) r = x; else break; }
  return r;
}

// ---------------------------------------------------------------- 期

/** 那天所在的「完整一期」：以每月 pd 號起算，含 d 的那一段 [start, end) */
export function cycleOf(d: Day, pd: number): { start: Day; end: Day; len: number } {
  const [y, m, dd] = d.split("-").map(Number);
  const mk = (yy: number, mm: number) => {   // mm 可以超出 1～12
    const t = new Date(Date.UTC(yy, mm - 1, pd));
    return t.toISOString().slice(0, 10);
  };
  const start = dd >= pd ? mk(y, m) : mk(y, m - 1);
  const [sy, sm] = start.split("-").map(Number);
  const end = mk(sy, sm + 1);
  return { start, end, len: dayDiff(start, end) };
}

export type Period = { start: Day; end: Day };

/** 從第一天開始切期；每期起始日的改動（pdRevs）從它生效那天之後的第一個期初開始用 */
export function periods(first: Day, pdRevs: Rev<{ day: number }>[], until: Day): Period[] {
  const out: Period[] = [];
  let s = first;
  while (s < until && out.length < 5000) {
    const pd = at(pdRevs, s)?.day ?? 1;
    const e = cycleOf(s, pd).end;
    out.push({ start: s, end: e });
    s = e;
  }
  return out;
}

// ---------------------------------------------------------------- 輸入

export type Member = {
  id: number; move_in: Day; move_out: Day | null;
  notice_day: Day | null;   // 告知搬走那天
  notice_end: Day | null;   // 通知期最後一天的隔天（告知當下就算好存下來，之後改設定不影響）
  hold_room: number | null; // 通知期間他付租金的房間
  fixed?: { from: Day; rent: number } | null;   // 沒同意漲房租、7 天內告知搬走：從這天起他的房間照舊的租金
};
export type Tenancy = { member: number; space: number; from: Day; to: Day | null };
export type Chore = {
  id: number; from: Day; to: Day | null;   // [from, to)
  revs: Rev<{ full: number; interval: number; sharers: number[] }>[];
};
export type Rec = { id: number; chore: number; member: number; day: Day; factor: number | null; rated?: boolean };   // factor null = 還在評分；rated = 有人評過
/** 誰在哪件家事上被扣過分：「家事|室友」→ 哪幾筆、各做到哪一天。編號 = 登記的先後 */
export type Cuts = Map<string, { id: number; day: Day }[]>;

export type Input = {
  rent: Rev<{ total: number }>[];
  // 所有私人房間的租金（含空房）。outside = 住的人沒有加入，每月自己付這麼多：這間不算空房，這筆錢從總租金扣掉
  rooms: Map<number, Rev<{ rent: number; outside?: number | null }>[]>;
  pd: Rev<{ day: number }>[];
  setting: Rev<{ usage: boolean; floor: number }>[];
  members: Member[];
  tenancy: Tenancy[];
  absent: Map<string, "away" | "lost">;   // `${member}|${day}`
  guests: Map<string, number>;            // `${host}|${day}` → 幾位
  usage: Map<string, number>;             // `${member}|${day}` → 公共空間秒數
  chores: Chore[];
  records: Rec[];
};

// ---------------------------------------------------------------- 每一天

export type DayCalc = {
  day: Day;
  residents: number[];
  base: Map<number, number>;          // 這天每個人的基本房租（含通知期的房間）
  room: Map<number, number>;          // 其中自己房間的部分
  hold: Map<number, number>;          // 其中通知期繼續付的房間（人已經搬走）
  publicRent: number;                 // 這天的公共租金（不含任何房間，空房也不算）
  price: number | null;               // 每分價：整期一個價（Ledger 算好填進來；calcDay 單獨用時是這天自己的比值）
  points: number;                     // 這天算價用的產出分數（全家共用的家事；一個人住的那天是 0）
  prod: Map<number, number>;          // 每件家事這天產出幾分
  share: Map<number, Map<number, number>>;   // 家事 → 每個人該做的比例（加起來 1）
  head: Map<number, number>;          // 人頭
};

const key = (a: number, d: Day) => `${a}|${d}`;

export function calcDay(inp: Input, d: Day): DayCalc {
  const pd = at(inp.pd, d)?.day ?? 1;
  const full = cycleOf(d, pd).len;
  const residents = inp.members.filter((m) => m.move_in <= d && (m.move_out == null || d < m.move_out)).map((m) => m.id);
  const N = residents.length;
  let total = (at(inp.rent, d)?.total ?? 0) / full;
  for (const revs of inp.rooms.values()) total -= (at(revs, d)?.outside ?? 0) / full;
  const base = new Map<number, number>();
  const add = (id: number, x: number) => base.set(id, (base.get(id) ?? 0) + x);

  const room = new Map<number, number>(), hold = new Map<number, number>();
  let rooms = 0, paid = 0;
  // 沒同意漲房租的人照舊的付，差額由大家分（每分價照新的租金算，不受影響）
  const rentFor = (id: number, r: number) => {
    const f = inp.members.find((x) => x.id === id)?.fixed;
    return f && d >= f.from ? Math.min(r, f.rent / full) : r;
  };
  for (const [space, revs] of inp.rooms) {
    if (at(revs, d)?.outside != null) continue;
    const r = (at(revs, d)?.rent ?? 0) / full;
    rooms += r;
    const t = inp.tenancy.find((x) => x.space === space && x.from <= d && (x.to == null || d < x.to) && residents.includes(x.member));
    if (t) { const y = rentFor(t.member, r); add(t.member, y); room.set(t.member, (room.get(t.member) ?? 0) + y); paid += y; }
  }
  // 通知期：搬走的人繼續付他原本房間那份租金，抵掉大家要分的空房錢，直到通知期結束或有新室友住進那間
  //（原本的室友換進去不算：空出來的變成他原本的房間，搬走的人照付）
  for (const m of inp.members) {
    if (m.hold_room == null || m.move_out == null || m.notice_end == null || d < m.move_out || d >= m.notice_end) continue;
    const newcomer = inp.tenancy.some((x) => x.member !== m.id && x.space === m.hold_room && x.from <= d && (x.to == null || d < x.to)
      && (inp.members.find((y) => y.id === x.member)?.move_in ?? "") > (m.notice_day ?? ""));
    const rv = at(inp.rooms.get(m.hold_room) ?? [], d);
    if (newcomer || rv?.outside != null) continue;
    const r = rentFor(m.id, (rv?.rent ?? 0) / full);
    add(m.id, r); hold.set(m.id, r); paid += r;
  }
  const pool = total - paid;                 // 公共空間＋空房，由那天住的人分
  // 算每分價用的公共租金：不含空房。空房的租金設太高、全部房間加起來超過總租金時算 0，
  // 不然每分價會變成負的，做家事反而要付錢
  const publicRent = Math.max(0, total - rooms);
  const set = at(inp.setting, d) ?? { usage: false, floor: 0.1 };

  const head = new Map<number, number>();
  for (const id of residents) {
    const a = inp.absent.get(key(id, d));
    head.set(id, (a === "lost" ? 0 : a === "away" ? set.floor : 1) + (a === "lost" ? 0 : inp.guests.get(key(id, d)) ?? 0));
  }
  // 使用量模組：公共租金照時間分（客人不付租金）；該做的份照「保底 × 人頭 ＋ 其餘 × 時間（客人讓帶的人時間變大）」
  const sec = new Map(residents.map((id) => [id, set.usage ? inp.usage.get(key(id, d)) ?? 0 : 0]));
  const T = [...sec.values()].reduce((a, b) => a + b, 0);
  const sw = new Map(residents.map((id) => [id, (sec.get(id) ?? 0) * (1 + (inp.guests.get(key(id, d)) ?? 0))]));
  const S = [...sw.values()].reduce((a, b) => a + b, 0);
  for (const id of residents) {
    const w = set.usage && T > 0 ? set.floor / N + (1 - set.floor) * sec.get(id)! / T : 1 / N;
    add(id, pool * w);
  }
  const oblW = (ids: number[]) => {
    const H = ids.reduce((a, id) => a + head.get(id)!, 0);
    const S2 = ids.reduce((a, id) => a + sw.get(id)!, 0);
    const m = new Map<number, number>();
    for (const id of ids) {
      const hw = H > 0 ? head.get(id)! / H : 1 / ids.length;
      m.set(id, set.usage && S2 > 0 && S > 0 ? set.floor * hw + (1 - set.floor) * sw.get(id)! / S2 : hw);
    }
    return m;
  };

  const prod = new Map<number, number>(), share = new Map<number, Map<number, number>>();
  let pHouse = 0, pAll = 0;
  for (const c of inp.chores) {
    if (N < 2 || d < c.from || (c.to != null && d >= c.to)) continue;   // 一個人住的那天不產生分數
    const r = at(c.revs, d);
    if (!r) continue;
    const p = r.full / r.interval;
    prod.set(c.id, p);
    pAll += p;
    const listed = r.sharers.filter((x) => residents.includes(x));
    if (!r.sharers.length) pHouse += p;
    share.set(c.id, oblW(r.sharers.length && listed.length ? listed : residents));
  }
  const P = N >= 2 ? (pHouse > 0 ? pHouse : pAll) : 0;
  const price = P > 0 ? publicRent / P : null;
  return { day: d, residents, base, room, hold, publicRent, price, points: P, prod, share, head };
}

// ---------------------------------------------------------------- 紀錄拿走的分數

/** 還沒被拿走的一份：某件家事某一天產出的分數、值多少錢、當初誰付的 */
export type Lot = { pts: number; money: number; share: Map<number, number> };   // share：每個人付了幾元，加起來 = money
export type Lots = Map<number, Map<Day, Lot>>;   // 家事 → 哪一天 → 那份
/** 結算時把以前每一天剩下的併成一份，記在這個 key（排在所有日期前面） */
export const OLD = "*";

export type Claim = { day: Day; pts: number; money: number };

/**
 * 每件家事照完成時間依序：一筆紀錄拿走「到它那天為止、還沒被拿走的分數」× 評分倍數，
 * 打折留下的留在原本那幾天，給下一筆。還在評分的先當滿分算（只給試算看）。
 * 自己被扣掉的分數，自己再登記時要有人評過才拿得到：不然被評 0 分以後再登一次，沒人再評就全部拿回去了。
 * 別人來做照樣拿得到；自己被扣之後新累積的也不受影響。先後看登記的順序，不看填的日期：不然把日期往前填一天就繞過去了。
 * 回傳每筆紀錄拿了哪幾天多少分、因為沒人評而沒拿到幾分，以及每件家事每天最後還剩多少比例沒人拿。
 */
export function replay(lots: Lots, records: Rec[], use: (r: Rec) => boolean = () => true, before: Cuts = new Map()) {
  const cuts: Cuts = new Map([...before].map(([k, v]) => [k, [...v]])), held = new Map<number, number>();
  for (const r of records) if (use(r) && r.factor != null && r.factor < 1) {
    const k = `${r.chore}|${r.member}`;
    (cuts.get(k) ?? cuts.set(k, []).get(k)!).push({ id: r.id, day: r.day });
  }
  const claims = new Map<number, Claim[]>();
  const left = new Map<number, Map<Day, number>>();   // 家事 → 天 → 剩下的比例
  const byChore = new Map<number, Rec[]>();
  for (const r of records) if (use(r)) (byChore.get(r.chore) ?? byChore.set(r.chore, []).get(r.chore)!).push(r);
  for (const [chore, mine] of lots) {
    const rem = new Map<Day, number>([...mine.keys()].sort().map((d) => [d, 1]));
    const recs = (byChore.get(chore) ?? []).sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.id - b.id));
    for (const r of recs) {
      const f = r.factor ?? 1;
      const own = r.rated ? "" : (cuts.get(`${chore}|${r.member}`) ?? []).reduce((a, c) => (c.id < r.id && c.day > a ? c.day : a), "");
      const out: Claim[] = [];
      for (const [d, x] of rem) {
        if (d > r.day) break;
        if (x <= 0) continue;
        const l = mine.get(d)!;
        if (d <= own) { held.set(r.id, (held.get(r.id) ?? 0) + x * l.pts); continue; }
        if (x * f * l.pts > 0) out.push({ day: d, pts: x * f * l.pts, money: x * f * l.money });
        rem.set(d, x * (1 - f));
      }
      claims.set(r.id, out);
      for (const [d, x] of rem) if (x <= 1e-12) rem.delete(d);   // 拿完的天不用再看
    }
    left.set(chore, rem);
  }
  return { claims, left, cuts, held };
}

// ---- 結算過的期不再重算：結算時存下「還沒被拿走的」，下一期從那裡接著算

/** 剩下的份。keep 之後的日子還有沒定案的紀錄要來拿，分開留著；更早的併成一份。
 *  有人被扣過分的家事，在他被扣的那天切開：那天以前的他要有人評過才拿得到，之後的不用 */
export function packLots(lots: Lots, left: Map<number, Map<Day, number>>, end: Day, keepFrom: (chore: number) => Day, skip: Set<number>, cuts: Cuts = new Map()) {
  const cutDays = new Map<number, Day[]>();
  for (const [k, v] of cuts) { const c = Number(k.split("|")[0]); cutDays.set(c, [...(cutDays.get(c) ?? []), ...v.map((x) => x.day)].sort()); }
  const out: [number, [Day, number, number, [number, number][]][]][] = [];
  for (const [chore, rem] of left) {
    if (skip.has(chore)) continue;
    const mine = new Map<Day, Lot>(), keep = keepFrom(chore), at = cutDays.get(chore) ?? [];
    // 切點不能晚於 keep 前一天：還沒定案的那筆只拿得到它那天以前的
    const old = (d: Day) => {
      if (!at.length) return OLD;
      const c = at.find((x) => d <= x);
      return c == null ? addDays(at.at(-1)!, 1) : c < keep ? c : addDays(keep, -1);
    };
    for (const [d, x] of rem) {
      if (d >= end || x <= 0) continue;
      const l = lots.get(chore)!.get(d)!, k = d < keep ? old(d) : d;
      const t = mine.get(k) ?? mine.set(k, { pts: 0, money: 0, share: new Map() }).get(k)!;
      t.pts += x * l.pts; t.money += x * l.money;
      for (const [id, y] of l.share) t.share.set(id, (t.share.get(id) ?? 0) + x * y);
    }
    if (mine.size) out.push([chore, [...mine].map(([k, l]) => [k, l.pts, l.money, [...l.share]])]);
  }
  return JSON.stringify(out);
}
export const unpackLots = (s: string): Lots => new Map((JSON.parse(s) as any[]).map(([c, ls]) =>
  [c, new Map(ls.map(([k, pts, money, share]: any) => [k, { pts, money, share: new Map(share) }]))]));

// ---------------------------------------------------------------- 一期的錢

export type Money = { base: number; owe: number; done: number; refund: number };

export class Ledger {
  inp: Input;
  days = new Map<Day, DayCalc>();
  /** 每一期（期初那天）的公共租金、產出分數和每分價 */
  periodInfo = new Map<Day, { rent: number; points: number; price: number | null }>();
  /** 每件家事每天產出的分數和它的價錢；prev = 以前的期結算後剩下的 */
  lots: Lots = new Map();
  cuts: Cuts;
  constructor(inp: Input, first: Day, until: Day, prev?: Lots, cuts: Cuts = new Map()) {
    this.inp = inp; this.cuts = cuts;
    for (let d = first; d < until; d = addDays(d, 1)) this.days.set(d, calcDay(inp, d));
    // 每分價整期一個：這期的公共租金 ÷ 這期產出的總分。
    // 只算有產出的那幾天（一個人住的那天不產生分數，也不計它的公共租金）；
    // 這期還沒過完的日子照現在知道的住戶和家事先算進來，所以期中看到的就是整期的價。
    for (const p of periods(first, inp.pd, until)) {
      let R = 0, P = 0;
      for (let d = p.start; d < p.end; d = addDays(d, 1)) {
        const c = this.days.get(d) ?? calcDay(inp, d);
        if (c.points > 0) { R += c.publicRent; P += c.points; }
      }
      const price = P > 0 ? R / P : null;
      this.periodInfo.set(p.start, { rent: R, points: P, price });
      for (let d = p.start; d < p.end && d < until; d = addDays(d, 1)) {
        const c = this.days.get(d);
        if (c) c.price = c.points > 0 ? price : null;
      }
    }
    for (const c of inp.chores) this.lots.set(c.id, new Map(prev?.get(c.id)));
    for (const [d, c] of this.days) for (const [chore, pts] of c.prod) {
      const price = c.price ?? 0;
      this.lots.get(chore)!.set(d, { pts, money: pts * price, share: new Map([...c.share.get(chore)!].map(([id, w]) => [id, pts * w * price])) });
    }
  }

  replay(use?: (r: Rec) => boolean) { return replay(this.lots, this.inp.records, use, this.cuts); }

  value(c: Claim[]) { return c.reduce((a, x) => a + x.money, 0); }

  /** 某人在 [s, e) 該做的份值多少錢、產出多少分 */
  owe(s: Day, e: Day) {
    const out = new Map<number, number>();
    for (const [d, c] of this.days) {
      if (d < s || d >= e || c.price == null) continue;
      for (const [chore, p] of c.prod)
        for (const [id, w] of c.share.get(chore)!) out.set(id, (out.get(id) ?? 0) + p * w * c.price);
    }
    return out;
  }

  /** 每個人在 [s, e) 該做幾分 */
  owePoints(s: Day, e: Day) {
    const out = new Map<number, number>();
    for (const [d, c] of this.days) {
      if (d < s || d >= e || c.price == null) continue;
      for (const [chore, p] of c.prod)
        for (const [id, w] of c.share.get(chore)!) out.set(id, (out.get(id) ?? 0) + p * w);
    }
    return out;
  }

  base(s: Day, e: Day) {
    const out = new Map<number, number>();
    for (const [d, c] of this.days) {
      if (d < s || d >= e) continue;
      for (const [id, x] of c.base) out.set(id, (out.get(id) ?? 0) + x);
    }
    return out;
  }

  /** 基本房租怎麼來的（給帳單點開看）：房間、公共（含空房）、通知期的房間，各住幾天 */
  baseParts(s: Day, e: Day) {
    const out = new Map<number, { room: number; shared: number; hold: number; days: number; hold_days: number }>();
    for (const [d, c] of this.days) {
      if (d < s || d >= e) continue;
      for (const [id, x] of c.base) {
        const p = out.get(id) ?? out.set(id, { room: 0, shared: 0, hold: 0, days: 0, hold_days: 0 }).get(id)!;
        const r = c.room.get(id) ?? 0, h = c.hold.get(id) ?? 0;
        p.room += r; p.hold += h; p.shared += x - r - h;
        if (c.residents.includes(id)) p.days++;
        if (h) p.hold_days++;
      }
    }
    return out;
  }

  /** 某人在 [s, e) 每件家事該做幾分、值多少錢：member → 家事 → {pts, money} */
  oweByChore(s: Day, e: Day) {
    const out = new Map<number, Map<number, { pts: number; money: number }>>();
    for (const [d, c] of this.days) {
      if (d < s || d >= e || c.price == null) continue;
      for (const [chore, p] of c.prod) for (const [id, w] of c.share.get(chore)!) {
        const m = out.get(id) ?? out.set(id, new Map()).get(id)!;
        const x = m.get(chore) ?? m.set(chore, { pts: 0, money: 0 }).get(chore)!;
        x.pts += p * w; x.money += p * w * c.price;
      }
    }
    return out;
  }

  /** 剩下沒人拿的分數，照當初每個人該做的份退：rem 是 replay 的 left */
  refund(chore: number, rem: Map<Day, number>) {
    const out = new Map<number, number>();
    for (const [d, x] of rem) for (const [id, y] of this.lots.get(chore)?.get(d)?.share ?? []) if (y) out.set(id, (out.get(id) ?? 0) + x * y);
    return out;
  }

  /** 基金：每件還在用的家事，到 e 為止還沒人拿的分數值多少 */
  fund(rem: Map<number, Map<Day, number>>, e: Day, skip: Set<number> = new Set()) {
    let f = 0;
    for (const [chore, m] of rem) {
      if (skip.has(chore)) continue;
      for (const [d, x] of m) if (d < e) f += x * (this.lots.get(chore)?.get(d)?.money ?? 0);
    }
    return f;
  }

  /** 還沒人拿的分數（到 e 為止）：家事 → 幾分 */
  waiting(rem: Map<number, Map<Day, number>>, e: Day) {
    const out = new Map<number, { pts: number; money: number }>();
    for (const [chore, m] of rem) {
      const t = { pts: 0, money: 0 };
      for (const [d, x] of m) if (d < e) { const l = this.lots.get(chore)!.get(d)!; t.pts += x * l.pts; t.money += x * l.money; }
      out.set(chore, t);
    }
    return out;
  }
}

// ---------------------------------------------------------------- 尾數

/**
 * 最大餘數法：每個數變整數，總和 = 原總和四捨五入。
 * 給了 target 就湊成 target（零頭跟著基金走，見 books.ts），差太多（超過 2 元）表示帳有問題，不硬湊。
 */
export function roundAll(xs: Map<number, number>, target?: number): Map<number, number> {
  const ids = [...xs.keys()].sort((a, b) => a - b);
  const natural = Math.round(ids.reduce((a, id) => a + xs.get(id)!, 0) + 1e-9);
  const sum = target != null && ids.length && Math.abs(target - natural) <= 2 ? target : natural;
  const fl = new Map(ids.map((id) => [id, Math.floor(xs.get(id)! + 1e-9)]));
  let k = sum - [...fl.values()].reduce((a, b) => a + b, 0);
  const order = [...ids].sort((a, b) => (xs.get(b)! - fl.get(b)!) - (xs.get(a)! - fl.get(a)!) || a - b);
  for (let i = 0; k > 0 && order.length; i++, k--) fl.set(order[i % order.length], fl.get(order[i % order.length])! + 1);
  for (let i = order.length - 1; k < 0 && order.length; i--, k++) { const id = order[(i + order.length * 9) % order.length]; fl.set(id, fl.get(id)! - 1); }
  return fl;
}
