// 第二層計算的單元測試，不經過資料庫。
//   node test/trade.ts

import * as T from "../src/trade.ts";

let passed = 0;
function check(name: string, cond: boolean, detail = "") {
  if (!cond) throw new Error(`✗ ${name} ${detail}`);
  passed++;
  console.log(`  ✓ ${name}`);
}

console.log("第二層：拉桿、私人每分價、還價、投票");
check("1 分 ≈ 10 分鐘：洗碗 10 分鐘、普通、還好 = 1 分", T.points(10, 1, 1) === 1);
check("時間 × 難度 × 不想做：30 分鐘 × 1.3 × 1.6 = 6.24 → 6 分（取到 0.5）", T.points(30, 1.3, 1.6) === 6);
check("最少 0.5 分", T.points(5, 1, 1) === 0.5);
check("拉桿只能是規定的值", !T.validSliders(15, 1, 1) && !T.validSliders(10, 1.2, 1) && T.validSliders(180, 1.6, 1.6));

// 建議價：先取每個人自己的中間值，再取所有人之間的中間值
const qs = [
  { by: 1, money: 30, points: 1 }, { by: 1, money: 40, points: 1 }, { by: 1, money: 50, points: 1 },   // 阿安：40
  { by: 1, money: 900, points: 1 }, { by: 1, money: 900, points: 1 },                                // 阿安灌很多筆也只算一個人：中間值 50
  { by: 2, money: 60, points: 2 },                                                                    // 阿博：30
  { by: 3, money: 100, points: 2 },                                                                   // 阿丙：50
];
check("建議價 = 每人中間值（50、30、50）的中間值 = 50，報價送得多的人影響不會比較大", T.suggestPrice(qs, 33) === 50, String(T.suggestPrice(qs, 33)));
check("沒有報價：用基本工資備案 33 元一分", T.suggestPrice([], T.fallbackPrice("Asia/Taipei", 26000, 4)) === 33);
check("大家都報 0 元：每分價不能是 0，用備案 33", T.suggestPrice([{ by: 1, money: 0, points: 1 }, { by: 2, money: 0, points: 1 }], 33) === 33);

check("台灣以外沒有報價：每人月租的 0.5%（900 → 4.5、500 → 2.5），最少 0.5",
  T.fallbackPrice("America/New_York", 3600, 4) === 4.5 && T.fallbackPrice("Europe/Berlin", 1000, 2) === 2.5 && T.fallbackPrice("Europe/Berlin", 100, 4) === 0.5);

// 還價
const os: T.Offer[] = [{ side: "doer", points: 3, at: 1 }];
check("付錢的人喊 1 分：還沒碰到做的人的 3 分", T.meets(os, "payer", 1) == null);
os.push({ side: "payer", points: 1, at: 2 });
check("做的人降到 1 分 = 碰到付錢的人喊過的，用 1 分成交", T.meets(os, "doer", 1) === 1);
check("做的人降到 2 分：還沒碰到", T.meets(os, "doer", 2) == null);
os.push({ side: "doer", points: 2.5, at: 3 });
check("雙方各喊 2 次以前不能投票", !T.canVote(os));
os.push({ side: "payer", points: 0.5, at: 4 });   // 最後一輪報復性亂喊
check("雙方各喊 2 次以後可以投票", T.canVote(os));
check("比的是做的人喊過的最低（2.5）和付錢的人喊過的最高（1），不是最後喊的", JSON.stringify(T.extremes(os)) === '{"doerMin":2.5,"payerMax":1}');
check("沒人投：取平均 1.75 → 1.8（取到 0.1 分）", T.voteResult(os, { doer: 0, payer: 0 }) === 1.8);
check("2 票支持做的人、1 票支持付錢的人：(2.5×2 + 1×1) ÷ 3 = 2", T.voteResult(os, { doer: 2, payer: 1 }) === 2);
check("沒人動到期限：照最新喊的（付錢的人的 0.5）", T.latest(os) === 0.5);

check("錢 = 分數 × 私人每分價 × 他付的比例：3 分 × 33 × 1/3 = 33", T.lineMoney(3, 33, 1 / 3) === 33);

// 拉桿預設值：以前沒人還價的紀錄的中間值
const base = { minutes: 10, difficulty: 1, reluctance: 1 };
check("沒有歷史：用家事設定的", T.defaults([], base).points === 1 && T.defaults([], base).from === 0);
const d = T.defaults([{ minutes: 10, difficulty: 1, reluctance: 1 }, { minutes: 20, difficulty: 1.3, reluctance: 1 }, { minutes: 20, difficulty: 1, reluctance: 1.3 }], base);
check("有歷史：每個拉桿各取中間值（20 分鐘、難度 1、不想做 1）= 2 分", d.minutes === 20 && d.difficulty === 1 && d.reluctance === 1 && d.points === 2);

console.log(`\n全部通過（${passed} 項）`);
