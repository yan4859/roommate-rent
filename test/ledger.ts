// 計算核心的單元測試：用規則裡的例子，不經過資料庫。
//   node test/ledger.ts

import { Ledger, calcDay, cycleOf, periods, replay, roundAll, type Input, type Member, type Rec } from "../src/ledger.ts";

let passed = 0;
function check(name: string, cond: boolean, detail = "") {
  if (!cond) throw new Error(`✗ ${name} ${detail}`);
  passed++;
  console.log(`  ✓ ${name}`);
}
const near = (a: number, b: number, e = 0.01) => Math.abs(a - b) < e;

/** 4 個人各一間房（各 1,000），總租金 10,000 → 公共租金 6,000 */
function house(o: Partial<Input> & { n?: number; from?: string } = {}): Input {
  const n = o.n ?? 4, from = o.from ?? "2026-09-01";
  const members: Member[] = Array.from({ length: n }, (_, i) => ({ id: i + 1, move_in: from, move_out: null, notice_day: null, notice_end: null, hold_room: null }));
  return {
    rent: [{ from: "2000-01-01", total: 6000 + n * 1000 }],
    rooms: new Map(members.map((m) => [100 + m.id, [{ from: "2000-01-01", rent: 1000 }]])),
    pd: [{ from: "2000-01-01", day: 1 }],
    setting: [{ from: "2000-01-01", usage: false, floor: 0.1 }],
    members,
    tenancy: members.map((m) => ({ member: m.id, space: 100 + m.id, from: m.move_in, to: null })),
    absent: new Map(), guests: new Map(), usage: new Map(),
    chores: [
      { id: 1, from: "2026-09-01", to: null, revs: [{ from: "2026-09-01", full: 1, interval: 1, sharers: [] }] },   // 拖地：每天 1 分
      { id: 2, from: "2026-09-01", to: null, revs: [{ from: "2026-09-01", full: 1, interval: 1, sharers: [] }] },
    ],
    records: [],
    ...o,
  };
}

console.log("一、基本例子：4 人、公共租金 6,000、每天產出 2 分");
{
  const inp = house();
  inp.records = [
    { id: 1, chore: 2, member: 1, day: "2026-09-30", factor: 1 },   // A 30 分
    { id: 2, chore: 1, member: 2, day: "2026-09-15", factor: 1 },   // B 15 分
    { id: 3, chore: 1, member: 3, day: "2026-09-20", factor: 1 },   // C 5 分；拖地 9/21～9/30 的 10 分沒人做
  ];
  const L = new Ledger(inp, "2026-09-01", "2026-11-01");
  check("每分價 = 這期公共租金 6,000 ÷ 這期產出 60 分 = 100", near(L.days.get("2026-09-10")!.price!, 100));
  check("整期一個價：9/1 和 9/30 一樣", L.days.get("2026-09-01")!.price === L.days.get("2026-09-30")!.price);
  const { claims, left } = replay(L.days, inp.chores, inp.records);
  const done = new Map<number, number>();
  for (const r of inp.records) done.set(r.member, (done.get(r.member) ?? 0) + L.value(claims.get(r.id)!));
  const owe = L.owe("2026-09-01", "2026-10-01");
  const adj = new Map([1, 2, 3, 4].map((id) => [id, owe.get(id)! - (done.get(id) ?? 0)]));
  check(`調整 A ${adj.get(1)!.toFixed(0)}、B ${adj.get(2)!.toFixed(0)}、C ${adj.get(3)!.toFixed(0)}、D ${adj.get(4)!.toFixed(0)}`,
    near(adj.get(1)!, -1500) && near(adj.get(2)!, 0) && near(adj.get(3)!, 1000) && near(adj.get(4)!, 1500));
  const sum = [...adj.values()].reduce((a, b) => a + b, 0);
  check(`加起來 ${sum.toFixed(2)} = 基金 ${L.fund(left, "2026-10-01").toFixed(2)}（那 10 分的價值）`, near(sum, 1000) && near(L.fund(left, "2026-10-01"), 1000));
  check("A 一個人包下全部 60 分：少繳 4,500（大家請他打掃）", near(owe.get(1)! - 60 * 100, -4500));

  // 下一期 D 去拖地，拿走 9 月累積的 10 分（用 9 月的價）＋ 10/1 的 1 分（用 10 月的價）
  inp.records.push({ id: 4, chore: 1, member: 4, day: "2026-10-01", factor: 1 });
  const r2 = replay(L.days, inp.chores, inp.records);
  const oct = L.days.get("2026-10-01")!.price!;
  check(`D 下一期拿到 ${L.value(r2.claims.get(4)!).toFixed(1)} 元 = 1,000 ＋ 10 月一天 ${oct.toFixed(1)}`, near(L.value(r2.claims.get(4)!), 1000 + oct));
  check("10 月有 10 月自己的價：6,000 ÷ 62 分", near(oct, 6000 / 62));
}

console.log("二、按天的基本房租");
{
  check("12/15 那期以 1 號起算：完整一期 31 天", cycleOf("2026-12-15", 1).len === 31 && cycleOf("2026-12-15", 1).start === "2026-12-01");
  const ps = periods("2026-12-15", [{ from: "2000-01-01", day: 1 }], "2027-03-01");
  check(`切期：${ps.map((p) => p.start.slice(5) + "～").join(" ")}`, ps[0].start === "2026-12-15" && ps[0].end === "2027-01-01" && ps[1].end === "2027-02-01");
  const inp = house({ from: "2026-12-15" });
  const L = new Ledger(inp, "2026-12-15", "2027-01-01");
  const b = L.base("2026-12-15", "2027-01-01");
  const sum = [...b.values()].reduce((a, x) => a + x, 0);
  check(`第一期 12/15～12/31 付 17/31：全家 ${sum.toFixed(0)} = 10,000 × 17 ÷ 31`, near(sum, 10000 * 17 / 31));
  const ps2 = periods("2026-09-01", [{ from: "2000-01-01", day: 1 }, { from: "2026-10-01", day: 15 }], "2027-01-01");
  check(`改成每月 15 號起算：過渡期 ${ps2[1].start}～${ps2[1].end}`, ps2[1].start === "2026-10-01" && ps2[1].end === "2026-10-15" && ps2[2].end === "2026-11-15");

  // 月中搬進：只付住的天數；空房的錢由住的人平分
  const inp2 = house();
  inp2.members[3].move_in = "2026-09-16";
  inp2.tenancy[3].from = "2026-09-16";
  const L2 = new Ledger(inp2, "2026-09-01", "2026-10-01");
  const b2 = L2.base("2026-09-01", "2026-10-01");
  // D 住 15 天：房間 500 ＋ 公共 6,000 ÷ 30 × 15 ÷ 4 = 750；前 15 天 A 付自己房 1,000 ＋ (公共＋空房 7,000 ÷ 30 × 15) ÷ 3 ＋ 後 15 天 (1,000 ÷ 2 ＋ 750)
  check(`9/16 搬進的 D 付 ${b2.get(4)!.toFixed(0)}（房間 500 ＋ 公共 750）`, near(b2.get(4)!, 1250));
  check(`A 付 ${b2.get(1)!.toFixed(1)}（前半空房一起分）`, near(b2.get(1)!, 500 + 7000 / 30 * 15 / 3 + 500 + 750));
  check("全家加起來剛好 10,000", near([...b2.values()].reduce((a, x) => a + x, 0), 10000));
}

console.log("三、通知期（30 天）");
{
  const inp = house({ from: "2026-12-01" });
  inp.rooms.set(101, [{ from: "2000-01-01", rent: 4000 }]);
  inp.rent = [{ from: "2000-01-01", total: 13000 }];
  // A 住到 12/31（1/1 搬走），12/27 才講：要多付 1/1～1/26
  Object.assign(inp.members[0], { move_out: "2027-01-01", notice_day: "2026-12-27", notice_end: "2027-01-27", hold_room: 101 });
  const L = new Ledger(inp, "2026-12-01", "2027-02-01");
  const jan = L.base("2027-01-01", "2027-02-01").get(1)!;
  check(`A 1 月付 ${jan.toFixed(0)} = 4,000 × 26 ÷ 31`, Math.round(jan) === 3355);
  check("通知期不算住：A 1 月不用做家事", !L.owe("2027-01-01", "2027-02-01").has(1));
  // 1/10 有新室友搬進那間：從那天起不用付
  inp.members.push({ id: 9, move_in: "2027-01-10", move_out: null, notice_day: null, notice_end: null, hold_room: null });
  inp.tenancy.push({ member: 9, space: 101, from: "2027-01-10", to: null });
  const L2 = new Ledger(inp, "2026-12-01", "2027-02-01");
  check(`新室友 1/10 搬進 → A 只付 9 天 ${L2.base("2027-01-01", "2027-02-01").get(1)!.toFixed(0)}`, near(L2.base("2027-01-01", "2027-02-01").get(1)!, 4000 * 9 / 31));
  // 原本的室友換進去不算
  const inp3 = house({ from: "2026-12-01" });
  Object.assign(inp3.members[0], { move_out: "2027-01-01", notice_day: "2026-12-27", notice_end: "2027-01-27", hold_room: 101 });
  inp3.tenancy[1].to = "2027-01-05";
  inp3.tenancy.push({ member: 2, space: 101, from: "2027-01-05", to: null });
  const L3 = new Ledger(inp3, "2026-12-01", "2027-02-01");
  check("原本的室友 B 換進那間：A 照付到通知期結束", near(L3.base("2027-01-01", "2027-02-01").get(1)!, 1000 * 26 / 31));
}

console.log("四、人頭");
{
  const inp = house();
  inp.guests.set("1|2026-09-05", 1);
  inp.absent.set("2|2026-09-06", "away");
  const L = new Ledger(inp, "2026-09-01", "2026-10-01");
  const g = L.days.get("2026-09-05")!.share.get(1)!;
  check(`A 的伴侶來過夜：A 負責 ${g.get(1)!.toFixed(2)}、其他人 ${g.get(2)!.toFixed(2)}（除以 5）`, near(g.get(1)!, 0.4) && near(g.get(2)!, 0.2));
  const a = L.days.get("2026-09-06")!.share.get(1)!;
  check(`B 整天不在家：B 負責 ${(a.get(2)! * 100).toFixed(1)}%（0.1 ÷ 3.1）`, near(a.get(2)!, 0.1 / 3.1, 1e-6));
  check("不在家不影響房租：B 那天照付", near(L.days.get("2026-09-06")!.base.get(2)!, L.days.get("2026-09-07")!.base.get(2)!));
  check("不在家、帶客人都不影響每分價", near(L.days.get("2026-09-06")!.price!, L.days.get("2026-09-07")!.price!));
  // 全部都不在：每人都是保底，自然平分
  for (const id of [1, 2, 3, 4]) inp.absent.set(`${id}|2026-09-08`, "away");
  const L2 = new Ledger(inp, "2026-09-01", "2026-10-01");
  check("全部住戶都不在：大家平分", near(L2.days.get("2026-09-08")!.share.get(1)!.get(3)!, 0.25));
  // 由誰分攤：二樓浴室只算 B、C
  inp.chores.push({ id: 3, from: "2026-09-01", to: null, revs: [{ from: "2026-09-01", full: 2, interval: 1, sharers: [2, 3] }] });
  const L3 = new Ledger(inp, "2026-09-01", "2026-10-01");
  const s = L3.days.get("2026-09-10")!.share.get(3)!;
  check("分攤名單 B、C：只有他們兩個人分", s.size === 2 && near(s.get(2)!, 0.5));
  check("有分攤名單的家事不算進每分價的產出", near(L3.days.get("2026-09-10")!.price!, 100));
}

console.log("四之二、隨機測試找到的");
{
  // 多一間 5,000 的空房：全部房間 9,000，總租金只有 8,000 → 公共租金算 0，不是 −1,000
  const inp = house();
  inp.rent = [{ from: "2000-01-01", total: 8000 }];
  inp.rooms.set(199, [{ from: "2000-01-01", rent: 5000 }]);
  const L = new Ledger(inp, "2026-09-01", "2026-10-01");
  check("空房租金太高：每分價是 0，不會變負的", L.days.get("2026-09-10")!.price === 0);
  check("總租金照樣收滿", near([...L.base("2026-09-01", "2026-10-01").values()].reduce((a, x) => a + x, 0), 8000));
  const xs = new Map([[1, 10.4], [2, -3.3], [3, 0.2]]);
  const sum = (m: Map<number, number>) => [...m.values()].reduce((a, b) => a + b, 0);
  check("湊整數：照原總和 7；指定 8、6 就湊成 8、6", sum(roundAll(xs)) === 7 && sum(roundAll(xs, 8)) === 8 && sum(roundAll(xs, 6)) === 6);
  check("差太多不硬湊", sum(roundAll(xs, 50)) === 7);
}

console.log("五、評分打折、一個人住、停用退還");
{
  const inp = house();
  inp.records = [
    { id: 1, chore: 1, member: 1, day: "2026-09-10", factor: 0.7 },   // A 做 10 天份，評 7 成
    { id: 2, chore: 1, member: 2, day: "2026-09-15", factor: 1 },
  ];
  const L = new Ledger(inp, "2026-09-01", "2026-10-01");
  const { claims } = replay(L.days, inp.chores, inp.records);
  const pts = (id: number) => claims.get(id)!.reduce((a, c) => a + c.pts, 0);
  check(`A 拿 ${pts(1).toFixed(1)} 分；剩下的 3 分留給 B，B 拿 ${pts(2).toFixed(1)}（3 ＋ 5）`, near(pts(1), 7) && near(pts(2), 8));

  const solo = house({ n: 2 });
  solo.members[1].move_out = "2026-09-11";
  const L2 = new Ledger(solo, "2026-09-01", "2026-10-01");
  check("只剩一個人住的日子不產生分數、沒有每分價", L2.days.get("2026-09-20")!.prod.size === 0 && L2.days.get("2026-09-20")!.price === null);
  // 9/1～9/10 兩個人住、產出 20 分；只算那 10 天的公共租金：6,000 ÷ 30 × 10 ÷ 20 = 100
  check(`有人搬走：價只看有產出的天 ${L2.days.get("2026-09-05")!.price!.toFixed(1)}`, near(L2.days.get("2026-09-05")!.price!, 100));

  // 期中加一件家事：整期還是一個價 = 整期公共租金 ÷ 整期產出
  const add = house();
  add.chores.push({ id: 5, from: "2026-09-16", to: null, revs: [{ from: "2026-09-16", full: 2, interval: 1, sharers: [] }] });
  const L4 = new Ledger(add, "2026-09-01", "2026-10-01");
  check(`期中加家事：前後同一個價 ${L4.days.get("2026-09-01")!.price!.toFixed(2)} = 6,000 ÷ 90`,
    near(L4.days.get("2026-09-01")!.price!, 6000 / 90) && L4.days.get("2026-09-01")!.price === L4.days.get("2026-09-20")!.price);
  // 期中看（帳本只算到今天）也是整期的價
  const L5 = new Ledger(add, "2026-09-01", "2026-09-06");
  check("期中看到的就是整期的價", near(L5.days.get("2026-09-05")!.price!, 6000 / 90));

  // 停用：A 整期出國，拖地 30 分沒人做 → 照每個人當初的份退
  const inp3 = house();
  for (let d = 1; d <= 30; d++) inp3.absent.set(`1|2026-09-${String(d).padStart(2, "0")}`, "away");
  const L3 = new Ledger(inp3, "2026-09-01", "2026-10-01");
  const { left } = replay(L3.days, inp3.chores, []);
  const rf = L3.refund(1, left.get(1)!);
  const ow = L3.owe("2026-09-01", "2026-10-01");
  check(`退 A ${rf.get(1)!.toFixed(1)}、B ${rf.get(2)!.toFixed(1)}：剛好是當初付進去的`, near(rf.get(1)! * 2, ow.get(1)!) && near(rf.get(2)! * 2, ow.get(2)!));
  check("A 付得少、退得少（不是平均退）：A 是 B 的 1/10", near(rf.get(1)! * 10, rf.get(2)!));
}

console.log("六、尾數");
{
  const r = roundAll(new Map([[1, 333.33], [2, 333.33], [3, 333.34]]));
  check(`333.33／333.33／333.34 → ${[...r.values()].join("／")}，加起來 1,000`, [...r.values()].reduce((a, b) => a + b, 0) === 1000);
  const n = roundAll(new Map([[1, -500.4], [2, 0.2], [3, 833.5]]));
  check(`有負數也對：${[...n.values()].join("／")}`, [...n.values()].reduce((a, b) => a + b, 0) === 333);
}

const _unused: Rec | undefined = undefined; void _unused; void calcDay;
console.log(`\n計算核心全部通過（${passed} 項）`);
