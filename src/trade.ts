// 第二層：事情本身的價值的純計算。沒有資料庫，好測。
//
// 一件事（job）：誰做、為誰做、三個拉桿 → 分數。每個要付錢的人各一條（line），各自成立或還價。
// 談的是分數（拉桿）；錢 = 分數 × 私人每分價 × 他付的比例。適應期的報價只用來算私人每分價。

// 一把尺（兩層共用）：1 分 ≈ 10 分鐘的平常勞力
export const MINUTES = [5, 10, 20, 30, 60, 90, 120, 180];   // 家事設定只用到 90（舊欄位的限制）
export const DIFFICULTY = [1, 1.3, 1.6];                     // 難度：簡單／要花點力／很難
export const RELUCTANCE = [1, 1.3, 1.6];                     // 不想做的程度：還好／不太想／很不想
const TW_PRICE = 33;   // 台灣的基本工資時薪 196 元 ÷ 6（1 分 ≈ 10 分鐘）
/** 第一期沒有任何報價可算時的每分價。台灣照基本工資；其他地方不知道幣別，用每人平均月租的 0.5%（約是當地 10 分鐘的工錢） */
export const fallbackPrice = (tz: string, totalRent: number, people: number) =>
  tz === "Asia/Taipei" ? TW_PRICE : Math.max(0.5, Math.round((totalRent / Math.max(1, people)) * 0.005 * 2) / 2);
export const TALK_WINDOW = 48 * 3600;   // 輪到的人看到以後，沒動多久就照最新的成立；投票也是 48 小時
export const UNSEEN_WINDOW = 7 * 86400;  // 他一直沒打開 App 看到的話，最多等多久
export const ASK_OVER = 1.5;             // 超過平常幾倍，要付錢的人親自按同意
export const ADAPT_DAYS = 14;            // 適應期至少幾天
export const PRICE_WINDOW = 7 * 86400;  // 建議價公布後 7 天定下來

/** 三個拉桿 → 分數：分鐘 ÷ 10 × 難度 × 不想做，取到 0.5、最少 0.5 */
export const points = (minutes: number, difficulty: number, reluctance: number) =>
  Math.max(0.5, Math.round(minutes / 10 * difficulty * reluctance * 2) / 2);

export const validSliders = (m: number, d: number, r: number) =>
  MINUTES.includes(m) && DIFFICULTY.includes(d) && RELUCTANCE.includes(r);

export const median = (xs: number[]) => {
  const a = [...xs].sort((x, y) => x - y), n = a.length;
  if (!n) return null;
  return n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2;
};

/** 建議的私人每分價：每筆報價算「錢 ÷ 分數」，先取每個人自己的中間值，再取所有人之間的中間值；取到 0.5 元 */
export function suggestPrice(quotes: { by: number; money: number; points: number }[], fallback: number) {
  const per = new Map<number, number[]>();
  for (const q of quotes) if (q.points > 0 && q.money >= 0) per.set(q.by, [...(per.get(q.by) ?? []), q.money / q.points]);
  const m = median([...per.values()].map((xs) => median(xs)!));
  return m == null || m <= 0 ? fallback : Math.max(0.5, Math.round(m * 2) / 2);
}

export type Offer = { side: "doer" | "payer"; points: number; at: number };

/** 做的人喊過的最低分、付錢的人喊過的最高分（投票比的是這兩個，防最後一輪報復性亂喊） */
export function extremes(os: Offer[]) {
  const d = os.filter((o) => o.side === "doer").map((o) => o.points);
  const p = os.filter((o) => o.side === "payer").map((o) => o.points);
  return { doerMin: d.length ? Math.min(...d) : null, payerMax: p.length ? Math.max(...p) : null };
}

/** 新喊的分數碰到對方喊過的，就用對方那個成交；沒碰到回 null */
export function meets(os: Offer[], side: "doer" | "payer", pts: number) {
  const { doerMin, payerMax } = extremes(os);
  if (side === "payer" && doerMin != null && pts >= doerMin) return doerMin;
  if (side === "doer" && payerMax != null && pts <= payerMax) return payerMax;
  return null;
}

/** 雙方各喊過 2 次以後，任何一方都可以交給大家投票（做的人登記那次算 1 次） */
export const canVote = (os: Offer[]) =>
  os.filter((o) => o.side === "doer").length >= 2 && os.filter((o) => o.side === "payer").length >= 2;

/** 投票結果：照票數比例加權做的人的最低分和付錢的人的最高分；沒人投就取平均；取到 0.1 分 */
export function voteResult(os: Offer[], votes: { doer: number; payer: number }) {
  const { doerMin, payerMax } = extremes(os);
  if (doerMin == null || payerMax == null) return doerMin ?? payerMax ?? 0;
  const n = votes.doer + votes.payer;
  const x = n ? (doerMin * votes.doer + payerMax * votes.payer) / n : (doerMin + payerMax) / 2;
  return Math.round(x * 10) / 10;
}

/** 沒人動到期限：照最新的那個成立（沉默 = 接受對方最新喊的） */
export const latest = (os: Offer[]) => [...os].sort((a, b) => a.at - b.at).at(-1)!.points;

/** 一條的錢（整數元）：分數 × 私人每分價 × 他付的比例 */
export const lineMoney = (pts: number, price: number, share: number) => Math.round(pts * price * share);

type Sliders = { minutes: number; difficulty: number; reluctance: number };
/** 拉桿預設值：以前「有別人付錢、沒被駁回」的紀錄各拉桿的中間值；沒有就用家事設定的 */
export function defaults(history: Sliders[], base: Sliders) {
  const snap = (xs: number[], v: number) => xs.reduce((a, b) => (Math.abs(b - v) < Math.abs(a - v) ? b : a));
  const s = history.length ? {
    minutes: snap(MINUTES, median(history.map((x) => x.minutes))!),
    difficulty: snap(DIFFICULTY, median(history.map((x) => x.difficulty))!),
    reluctance: snap(RELUCTANCE, median(history.map((x) => x.reluctance))!),
  } : base;
  return { ...s, points: points(s.minutes, s.difficulty, s.reluctance), from: history.length };
}
