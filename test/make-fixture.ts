// 產生匯出檔的樣本：node test/make-fixture.ts
// 匯出格式改版（EXPORT_VERSION 加 1）時跑一次，存一份新的；舊的樣本永遠不要刪、不要改。
// test/run.ts 會把每一份都匯進現在的程式，帳單和基金要跟當時一元不差。
import { existsSync, writeFileSync } from "node:fs";
import { Db } from "../src/db.ts";
import { createDemo } from "../src/demo.ts";
import { EXPORT_VERSION, exportHouse } from "../src/house.ts";
import { handle } from "../src/index.ts";
import { epoch } from "../src/time.ts";
import { LocalD1, asD1 } from "../selfhost/d1.ts";

const file = new URL(`./fixtures/export-v${EXPORT_VERSION}.json`, import.meta.url).pathname;
if (existsSync(file)) { console.error(`已經有 ${file}，樣本不能改`); process.exit(1); }
const local = new LocalD1(":memory:");
local.migrate(new URL("../migrations/", import.meta.url).pathname);
const env = { DB: asD1(local) }, db = new Db(env.DB), now = epoch("Asia/Taipei", 2026, 12, 22, 22);
const { token, members } = await createDemo(db, "zh", now);
let o: any;
do o = await (await handle(new Request(`https://test.local/api/h/${token}/overview`, { headers: { "x-member-code": members[0].code } }), env, now)).json(); while (o.again);
const h = (await db.first<any>(`SELECT * FROM house WHERE token = ?`, token))!;
const data = await exportHouse(db, h, now);
const name = (id: number) => o.members.find((m: any) => m.member_id === id).name;
writeFileSync(file, JSON.stringify({ now, expect: { fund: o.books.fund, bills: Object.fromEntries(o.books.bills.map((b: any) => [name(b.member_id), b.total])) }, data }) + "\n");
console.log(`存好了：${file}`);
