// 時間工具：資料庫裡存 Unix 秒；「哪一天、哪個月」照家的時區算（預設 Asia/Taipei）。
// Workers 的時鐘是 UTC，直接用 UTC 切月份，台灣的月初 0 點到 8 點會被算到上個月。

const fmtCache = new Map<string, Intl.DateTimeFormat>();

function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    fmtCache.set(tz, f);
  }
  return f;
}

export function validTz(tz: string): boolean {
  try { fmt(tz); return true; } catch { return false; }
}

export type Parts = { y: number; m: number; d: number; hh: number; mm: number; ss: number };

// 某個時區跟 UTC 差幾秒。問 Intl 很慢（打開一次網頁要換算幾百個時間），而時差只會在整刻鐘的時候變，所以每 15 分鐘記一個答案
const offCache = new Map<string, Map<number, number>>();
function offset(tz: string, t: number): number {
  let c = offCache.get(tz);
  if (!c || c.size > 20_000) offCache.set(tz, c = new Map());
  const q = Math.floor(t / 900);
  let o = c.get(q);
  if (o == null) {
    const p: Record<string, number> = {};
    for (const x of fmt(tz).formatToParts(new Date(q * 900_000))) if (x.type !== "literal") p[x.type] = Number(x.value);
    o = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000 - q * 900;
    c.set(q, o);
  }
  return o;
}

export function parts(tz: string, t: number): Parts {
  const d = new Date((Math.floor(t) + offset(tz, t)) * 1000);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), hh: d.getUTCHours(), mm: d.getUTCMinutes(), ss: d.getUTCSeconds() };
}

/** 家的時區裡的某個時間 → Unix 秒 */
export function epoch(tz: string, y: number, m: number, d = 1, hh = 0, mm = 0, ss = 0): number {
  const guess = Date.UTC(y, m - 1, d, hh, mm, ss) / 1000;
  let t = guess - offset(tz, guess);
  const o2 = offset(tz, t);
  if (guess - o2 !== t) t = guess - o2;
  return t;
}

const p2 = (n: number) => String(n).padStart(2, "0");

/** 'YYYY-MM' */
export function monthOf(tz: string, t: number): string {
  const p = parts(tz, t);
  return `${p.y}-${p2(p.m)}`;
}

/** 'YYYY-MM-DD' */
export function dayOf(tz: string, t: number): string {
  const p = parts(tz, t);
  return `${p.y}-${p2(p.m)}-${p2(p.d)}`;
}

/** 'YYYY-MM-DD HH:MM:SS'（給網頁顯示用，家的時區） */
export function stamp(tz: string, t: number | null | undefined): string | null {
  if (t == null) return null;
  const p = parts(tz, t);
  return `${p.y}-${p2(p.m)}-${p2(p.d)} ${p2(p.hh)}:${p2(p.mm)}:${p2(p.ss)}`;
}

export function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  const k = y * 12 + (m - 1) + n;
  return `${Math.floor(k / 12)}-${p2((k % 12) + 1)}`;
}

export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${p2(t.getUTCMonth() + 1)}-${p2(t.getUTCDate())}`;
}

export function monthStart(tz: string, month: string): number {
  const [y, m] = month.split("-").map(Number);
  return epoch(tz, y, m, 1);
}

export function dayStart(tz: string, day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return epoch(tz, y, m, d);
}

export const isMonth = (s: unknown): s is string => typeof s === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
export const isDay = (s: unknown): s is string =>
  typeof s === "string" && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(s) && addDays(s, 0) === s;
