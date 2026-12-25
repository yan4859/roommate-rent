// 有人故意亂來時會怎樣：
//   node test/abuse.ts                 Cloudflare 的 D1
//   BACKEND=node node test/abuse.ts    自己架的 node:sqlite
//
//   一、改過的匯出檔：不能碰到別人的家，不能讓網站壞掉，匯入成功的就要打得開
//   二、別人家的編號、沒登入、只有連結、搬走的人：每一條路徑都看不到也改不到
//   三、每一條路徑的每一個欄位、網址、標頭放各種壞值：一次 500 都不能有
//   四、連按、兩個人同時按：只成立一次，錢不會多記

import { handle } from "../src/index.ts";
import type { Env } from "../src/house.ts";
import { NODE, openDb } from "./backend.ts";

const { d1, close } = await openDb();
const env: Env = { DB: d1 };
const NOW = Date.UTC(2026, 11, 22, 14) / 1000;
let passed = 0, ip = 0, sent = 0;
const boom: string[] = [];   // 回 500 的請求
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (!ok) throw new Error(`✗ ${name} ${typeof detail === "string" ? detail : JSON.stringify(detail)}`.slice(0, 3000));
  passed++; console.log(`  ✓ ${name}`);
};
console.error = () => { /* 500 的內容記在 boom，不用再印一次 */ };

type Who = { code?: string; headers?: Record<string, string>; now?: number };
async function call(method: string, path: string, body?: unknown, who: Who = {}) {
  const form = body instanceof FormData, n = ip++;
  const headers = new Headers({ ...(body !== undefined && !form ? { "content-type": "application/json" } : {}), "cf-connecting-ip": `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`,
    ...(who.code ? { "x-member-code": who.code } : {}), ...who.headers });
  const r = await handle(new Request("https://test.local" + path, { method, headers, body: body === undefined ? undefined : form ? body : JSON.stringify(body) }), env, who.now ?? NOW);
  const text = r.headers.get("content-type")?.startsWith("image/") ? "[圖]" : await r.text();
  let data: any = text;
  try { data = JSON.parse(text); } catch { /* 不是 JSON */ }
  sent++;
  if (r.status >= 500) boom.push(`${method} ${path.replace(/h\/\w+/, "h/…")} ${form ? "（表單）" : JSON.stringify(body)?.slice(0, 200)}`);
  return { status: r.status, data, text };
}
const noBoom = (name: string) => { const x = [...new Set(boom)]; boom.length = 0; check(`${name}：0 個 500`, x.length === 0, x.slice(0, 25).join("\n")); };

type Home = { token: string; codes: string[]; ids: number[] };
/** 試玩的家：四個人都有代碼，有帳單、髒亂、還在談的事、還在評分的家事 */
async function home(now = NOW): Promise<Home> {
  const d = (await call("POST", "/api/demo", { lang: "zh" }, { now })).data;
  const h = { token: d.token, codes: d.members.map((m: any) => m.code), ids: d.members.map((m: any) => m.member_id) };
  await view(h, 0, now);
  return h;
}
async function view(h: Home, who = 0, now = NOW) {
  for (let i = 0; i < 100; i++) { const r = await call("GET", `/api/h/${h.token}/overview`, undefined, { code: h.codes[who], now }); if (!r.data.again) return r.data; }
  throw new Error("一直叫網頁再問一次");
}
const exportOf = async (h: Home) => (await call("GET", `/api/h/${h.token}/export`, undefined, { code: h.codes[0] })).data;

/** 小小的合法 JPEG 檔頭（伺服器只看格式和尺寸） */
const jpeg = (w: number, h: number) => new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 0x11, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, ...Array(60).fill(0), 0xff, 0xd9])], { type: "image/jpeg" });
const form = (fields: Record<string, unknown>, photo = true) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, typeof v === "string" ? v : JSON.stringify(v));
  if (photo) { f.append("full0", jpeg(640, 480), "a.jpg"); f.append("thumb0", jpeg(160, 120), "b.jpg"); }
  return f;
};
const album = () => { const f = new FormData(); f.append("full", jpeg(640, 480), "a.jpg"); f.append("thumb", jpeg(160, 120), "b.jpg"); f.append("caption", "客廳"); return f; };

/** 整個資料庫的內容（不含用量、次數限制這類跟家無關的） */
const tables = (await d1.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf%' AND name NOT IN ('usage_day', 'rate_limit', 'd1_migrations')`).all<{ name: string }>()).results.map((x) => x.name);
const dump = async () => {
  const out = new Map<string, string>();
  for (const t of tables) for (const r of (await d1.prepare(`SELECT * FROM ${t}`).all<any>()).results) { const s = `${t} ${JSON.stringify(r)}`; out.set(s, t); }
  return out;
};
/** 前後差在哪幾列 */
const diff = (a: Map<string, string>, b: Map<string, string>) => [...[...a.keys()].filter((k) => !b.has(k)).map((k) => `− ${k}`), ...[...b.keys()].filter((k) => !a.has(k)).map((k) => `＋ ${k}`)];

// ---------------------------------------------------------------- 一、改過的匯出檔

async function testImport() {
  console.log("一、改過的匯出檔");
  const victim = await home(), mine = await home(), ex = await exportOf(mine);
  // 讓每一張表都有東西可以改
  const one = (t: string, r: any) => { if (!ex[t].length) ex[t].push(r); };
  const m = ex.member.map((x: any) => x.member_id), day = ex.house.ledger_from, ts = NOW - 86400;
  one("chore_sharer", { chore_type_id: ex.chore_type[0].chore_type_id, member_id: m[0] });
  one("chore_done_for", { done_id: ex.chore_done[0].done_id, member_id: m[0] });
  one("chore_confirm", { confirm_id: 1, done_id: ex.chore_done[0].done_id, reviewer_id: m[1], approve: 1, reviewed_at: ts });
  one("presence_event", { event_id: 1, member_id: m[0], place: "home", direction: "in", at: ts, source: "button" });
  one("presence_daily", { member_id: m[0], day, home_sec: 10, room_sec: 5 });
  one("guest_rule", { rule_id: 1, host_id: m[0], weekday: 5, count: 1, from_day: day, to_day: null });
  one("leave_note", { note_id: 1, member_id: m[0], by_id: m[1], body: "x", at: ts });
  one("payment", { payment_id: 1, period_id: ex.period.at(-1).period_id, member_id: m[1], kind: "bill", amount: 1, method: "cash", claimed_at: ts, claimed_by: m[1], created_at: ts });
  const good = await call("POST", "/api/import", ex);
  check("原本的檔案匯得進去", good.status === 201, good.data);

  // 每張表的每個編號，改成別人家的（這裡的編號是檔案裡的編號加位移，所以負數就會指到前面的家）、不存在的、超大的
  const before = await dump();
  let tried = 0; const let_in: string[] = [];
  const refs = (r: any) => Object.keys(r).filter((c) => /_id$|^(refunded_in|settled_in|owe_settled_in|clean_settled_in|marked_by|claimed_by|confirmed_by|voided_by|registered_by|from_member|to_member|hold_room)$/.test(c) && c !== "house_id");
  // 自己的編號沒有人參照時改成什麼都行（反正會重編），所以只試指到別張表的
  const OWN: Record<string, string> = { member: "member_id", space: "space_id", chore_type: "chore_type_id", chore_done: "done_id", period: "period_id", job: "job_id", mess: "mess_id", treat_item: "treat_id",
    payment: "payment_id", guest: "guest_id", guest_rule: "rule_id", leave_note: "note_id", presence_event: "event_id", chore_confirm: "confirm_id", job_offer: "offer_id" };
  const T = Object.keys(ex).filter((t) => Array.isArray(ex[t]) && ex[t].length);
  for (const t of T) for (const c of refs(ex[t][0])) if (OWN[t] !== c) for (const v of [-1, -5, 0, 99999, 2 ** 53, 1e300, "1", [1], 1.5]) {
    const r = await call("POST", "/api/import", { ...ex, [t]: ex[t].map((x: any, i: number) => (i ? x : { ...x, [c]: v })) });
    tried++; if (r.status !== 400) let_in.push(`${t}.${c} = ${v}`);
  }
  check(`編號指到檔案以外的東西：${tried} 種改法全部擋下`, let_in.length === 0 && tried > 200, let_in);
  const dup = await call("POST", "/api/import", { ...ex, member: ex.member.map((x: any) => ({ ...x, member_id: 1 })) });
  check("編號重複：擋下", dup.data.code === 50044);
  check("別人的家一個字都沒變", diff(before, await dump()).length === 0, diff(before, await dump()).slice(0, 5).join("\n"));

  // 每張表的每個欄位放壞值：可以擋下，也可以收下，但收下的家一定要打得開
  let ok = 0, no = 0; const dead: string[] = [];
  const bad = [null, "x", "<img src=x onerror=alert(1)>", -1, 1e15, {}, [], "0001-01-01", "9999-12-31", true, "{", "[-1]", "null"];
  const open = async (tok: string, what: string) => {
    const d = (await call("GET", `/api/h/${tok}/overview`)).data, who = d.unclaimed?.[0];
    if (!who) return;   // 每個人都搬走了：沒有人能領代碼，也就沒有人看得到
    const code = (await call("POST", `/api/h/${tok}/claim`, { member_id: who.member_id })).data.code;
    let r; for (let i = 0; i < 60; i++) { r = await call("GET", `/api/h/${tok}/overview`, undefined, { code }); if (!r.data?.again) break; }
    if (r!.status !== 200 || r!.data.again) dead.push(what);
    else if (/"(total|base|layer1|layer2|mess|trueup|refund|amount|points|private_rent|total_rent|price|count|k)":"[^"]*</.test(r!.text)) dead.push(`${what}（數字欄位裡有網頁碼）`);
  };
  const rows = T.flatMap((t) => Object.keys(ex[t][0]).map((c) => [t, c] as const)).filter((_, i) => NODE || i % 12 === 0);
  for (const [t, c] of rows) for (const v of bad) {
    const r = await call("POST", "/api/import", { ...ex, [t]: ex[t].map((x: any, i: number) => (i ? x : { ...x, [c]: v })) });
    if (r.status === 201) { ok++; await open(r.data.token, `${t}.${c} = ${JSON.stringify(v)}`); } else no++;
  }
  for (const c of Object.keys(ex.house)) for (const v of bad) {
    const r = await call("POST", "/api/import", { ...ex, house: { ...ex.house, [c]: v } });
    if (r.status === 201) { ok++; await open(r.data.token, `house.${c} = ${JSON.stringify(v)}`); } else no++;
  }
  for (const k of Object.keys(ex)) for (const v of [null, "x", {}, [null], [1], [[]], [{}]]) await call("POST", "/api/import", { ...ex, [k]: v });
  check(`欄位放壞值：擋下 ${no} 個、收下 ${ok} 個，收下的每一個都打得開`, dead.length === 0, dead.slice(0, 30).join("\n"));
  check("別人的家還是一個字都沒變", [...before.keys()].filter((k) => k.includes(`"house_id":${1},`)).length > 0
    && JSON.stringify((await view(victim)).members.map((x: any) => x.name)) === JSON.stringify(["小安", "阿哲", "小雨", "阿凱"]));
  noBoom("改過的匯出檔");
}

// ---------------------------------------------------------------- 每一條路徑（二、三共用）

type Req = { m: string; p: string; b?: any; f?: (b: any) => FormData; by?: number };
/** 這個家每一條會改資料的路徑，用這個家真的有的編號；b 是合法的內容 */
async function routes(h: Home): Promise<Req[]> {
  const o = await view(h), [A, B, C, E] = h.ids, today = o.today;
  const per = o.chores.find((x: any) => x.kind !== "per_use").chore_type_id, use = o.chores.find((x: any) => x.kind === "per_use").chore_type_id;
  const job = o.books.jobs.find((j: any) => j.lines.some((l: any) => l.state === "open")), line = job.lines.find((l: any) => l.state === "open").payer_id;
  const mess = o.books.messes.find((x: any) => x.cleaned_at == null).mess_id;
  const pend = o.done.find((x: any) => x.status === "pending").done_id;
  const per0 = o.books.bills[0].period_id;
  await call("POST", `/api/h/${h.token}/bills/${per0}/${B}/pay`, { method: "cash" }, { code: h.codes[1] });
  await call("POST", `/api/h/${h.token}/guests`, { host_id: A, day: today, count: 1 }, { code: h.codes[0] });
  const prop = (await call("POST", `/api/h/${h.token}/proposals`, { ops: [{ op: "house", total_rent: 27000 }] }, { code: h.codes[0] })).data.proposal_id;
  const photo = (await call("POST", `/api/h/${h.token}/photos`, album(), { code: h.codes[0] })).data.photo_id;
  await call("POST", `/api/h/${h.token}/ask-view`, { name: "路人" });
  const o2 = await view(h), pay = o2.books.payments.list.at(-1).payment_id;
  const guest = (await d1.prepare(`SELECT guest_id AS n FROM guest WHERE host_id = ? AND day = ?`).bind(A, today).first<{ n: number }>())!.n;
  const grant = (await d1.prepare(`SELECT MAX(grant_id) AS n FROM view_grant`).first<{ n: number }>())!.n;
  return [
    { m: "POST", p: `/chores/${per}/done`, b: { note: "拖好了", is_outsourced: false, messes: [], with: [B], done_at: `${today} 08:00` } },
    { m: "POST", p: `/chores/${per}/done`, b: { note: "拖好了", is_outsourced: "0", messes: "[]", with: `[${B}]`, qty: "1", done_at: `${today} 09:00` }, f: form },
    { m: "POST", p: `/chores/${use}/done`, b: { minutes: 20, difficulty: 1, reluctance: 1, for: h.ids, qty: 1, note: "x", quote: 50 }, by: 1 },
    { m: "POST", p: `/done/${pend}/rate`, b: { level: 0.7, comment: "還好" }, by: 3 },
    { m: "DELETE", p: `/done/${pend}/rate`, by: 3 },
    { m: "POST", p: `/done/${pend}/with`, b: { yes: true } },
    { m: "POST", p: `/done/${pend}/undo`, b: {}, by: 2 },
    { m: "POST", p: `/jobs`, b: { title: "搬包裹", minutes: 20, difficulty: 1, reluctance: 1, for: [B], quote: 3, note: "x", done_at: `${today} 08:00` }, by: 2 },
    { m: "POST", p: `/jobs/${job.job_id}/lines/${line}/respond`, b: { action: "counter", minutes: 30, difficulty: 1.3, reluctance: 1, quote: 2 }, by: h.ids.indexOf(line) },
    { m: "POST", p: `/jobs/${job.job_id}/lines/${line}/vote`, b: { side: "doer" }, by: 2 },
    { m: "POST", p: `/jobs/${job.job_id}/withdraw`, b: {}, by: 1 },
    { m: "POST", p: `/messes`, b: { chore_type_id: String(per), causers: `[${B}]`, k: "1", note: "泥巴" }, f: form },
    { m: "POST", p: `/messes`, b: { place: "陽台", causers: `[${C}]`, minutes: "20", difficulty: "1", reluctance: "1", note: "x" }, f: form },
    { m: "POST", p: `/messes/${mess}/reserve`, b: { at: "23:30" }, by: 3 },
    { m: "POST", p: `/messes/${mess}/vote`, b: { k: 2, clear: { [E]: true } }, by: 1 },
    { m: "POST", p: `/messes/${mess}/dispute`, b: {}, by: 3 },
    { m: "POST", p: `/messes/${mess}/raise`, b: { k: "6", note: "更多" }, f: form },
    { m: "POST", p: `/messes/${mess}/clean`, b: { note: "收好了" }, f: form, by: 3 },
    { m: "POST", p: `/members/${E}/notes`, b: { body: "謝謝" } },
    { m: "POST", p: `/presence`, b: { place: "home", direction: "in", source: "button" } },
    { m: "POST", p: `/absence`, b: { days: [today], away: true }, by: 3 },
    { m: "POST", p: `/guests`, b: { host_id: A, day: today, count: 1 } },
    { m: "DELETE", p: `/guests/${guest}` },
    { m: "POST", p: `/guest-rules`, b: { weekdays: [5, 6], count: 1 } },
    { m: "POST", p: `/bills/${per0}/${C}/pay`, b: { method: "cash", amount: 5 }, by: 2 },
    { m: "POST", p: `/final/${C}/pay`, b: { method: "cash", total: 1 }, by: 2 },
    { m: "POST", p: `/payments/${pay}/confirm`, b: {} },
    { m: "POST", p: `/payments/${pay}/undo`, b: {} },
    { m: "POST", p: `/advance/${per0}`, b: { amount: 5, method: "cash" }, by: 1 },
    { m: "POST", p: `/advance/${per0}/back/${B}`, b: { method: "cash" } },
    { m: "POST", p: `/collector`, b: { to: B, accept: false, received: false } },
    { m: "POST", p: `/owner`, b: { member_id: B } },
    { m: "POST", p: `/proposals`, b: { ops: [{ op: "chore_add", name: "澆花", kind: "periodic", interval_days: 3, full_points: 1, photo_rule: "none", sharers: [A, B] }], note: "x" }, by: 1 },
    { m: "POST", p: `/proposals`, b: { ops: [{ op: "chore_edit", chore_type_id: per, full_points: 2, interval_days: 5, sharers: [A] }] }, by: 1 },
    { m: "POST", p: `/proposals/${prop}/vote`, b: { approve: true }, by: 1 },
    { m: "POST", p: `/proposals/${prop}/block`, b: {}, by: 1 },
    { m: "POST", p: `/proposals/${prop}/withdraw`, b: {} },
    { m: "POST", p: `/views/${grant}`, b: { allow: true } },
    { m: "POST", p: `/invite`, b: {} },
    { m: "POST", p: `/push`, b: { endpoint: "https://fcm.googleapis.com/x", keys: { p256dh: "x", auth: "y" }, on_id: true } },
    { m: "POST", p: `/push/off`, b: { endpoint: "https://fcm.googleapis.com/x" } },
    { m: "POST", p: `/photos`, b: {}, f: album },
    { m: "DELETE", p: `/photos/${photo}` },
    { m: "POST", p: `/finish`, b: {} },
    { m: "POST", p: `/move-out`, b: { day: "2027-02-28", cancel: false }, by: 3 },
    { m: "GET", p: `/me` }, { m: "GET", p: `/overview` }, { m: "GET", p: `/export` },
    { m: "GET", p: `/photos/${photo}` }, { m: "GET", p: `/photos/${photo}/thumb` }, { m: "GET", p: `/done/${pend}/photos/1` }, { m: "GET", p: `/messes/${mess}/photos/1` },
  ];
}
const go = (h: Home, r: Req, who: Who, tok = h.token, b = r.b) => call(r.m, `/api/h/${tok}${r.p}`, r.m === "GET" || r.m === "DELETE" ? undefined : r.f ? r.f(b) : b, who);

// ---------------------------------------------------------------- 二、別人家

async function testOutsiders() {
  console.log("二、別人家的人、沒登入的人");
  const victim = await home(), thief = await home();
  await d1.prepare(`UPDATE member SET name = '受害' || name WHERE house_id = (SELECT house_id FROM house WHERE token = ?)`).bind(victim.token).run();
  const rs = await routes(victim);
  // 搬走的人：代碼還在，但只看得到自己的結算單
  const gone = await home();
  await d1.prepare(`UPDATE member SET move_out = '2026-12-01' WHERE member_id = ?`).bind(gone.ids[3]).run();
  const goneRs = await routes(gone);
  const before = await dump();
  const quiet = (t: string) => ["notice", "house", "member_device"].includes(t);   // 陌生人打開的紀錄、最後使用時間
  let n = 0;
  const seen: string[] = [], wrong: string[] = [];
  const tries: [string, string, Who][] = [
    ["別家室友拿自己的代碼、對受害者的連結", victim.token, { code: thief.codes[0] }],
    ["別家室友在自己家用受害者的編號", thief.token, { code: thief.codes[0] }],
    ["沒登入、只有連結", victim.token, {}],
    ["亂猜的代碼", victim.token, { code: "0123456789AB" }],
    ["亂猜的邀請", victim.token, { headers: { "x-guest-key": "0123456789ABCDEF" } }],
    ["把代碼放在 cookie 裡寫入（別的網站騙他按的）", victim.token, { headers: { cookie: `rr_${victim.token}=${victim.codes[0]}` } }],
  ];
  const own = /^\/(jobs|messes|chores|presence|absence|guests|guest-rules|collector|owner|proposals|invite|push|photos|finish|move-out|me|overview|export|link)(\/off)?$/;
  const hasId = (b: any) => /"(for|with|causers|host_id|to|member_id|chore_type_id)":/.test(JSON.stringify(b ?? {}));
  for (const [what, tok, who] of tries) for (const r of rs) {
    if (tok === thief.token && own.test(r.p) && !hasId(r.b)) continue;   // 這是他在自己家的正常動作
    if (what.startsWith("把代碼") && r.m === "GET") continue;   // 讀資料本來就認 cookie（圖片帶不了 header）
    const x = await go(victim, r, who, tok);
    n++;
    if (x.text.includes("受害") || x.text === "[圖]") seen.push(`${what}：${r.m} ${r.p}`);
    if (x.status < 400 && r.m !== "GET") wrong.push(`${what}：${r.m} ${r.p} → ${x.status} ${x.text.slice(0, 100)}`);
  }
  for (const r of goneRs) if (r.m !== "GET" && !/^\/(payments|final|bills)|\/pay$|withdraw$/.test(r.p)) {
    const x = await go(gone, r, { code: gone.codes[3] }); n++;
    if (x.status < 400) wrong.push(`搬走的人：${r.m} ${r.p} → ${x.status}`);
  }
  // 直接提到受害者家的人，或少掉、改掉任何一列原本的資料
  const mem = /^(member_id|host_id|payer_id|doer_id|by_id|voter_id|rater_id|causer_id|reporter_id|cleaner_id|registered_by|claimed_by|confirmed_by|proposer_id|target_id|owner_id)$/, vids = new Set(victim.ids);
  // 別家的人在自己家裡做的正常動作會留下資料，所以只看受害者的家有沒有變
  const hid = (await d1.prepare(`SELECT house_id AS n FROM house WHERE token = ?`).bind(victim.token).first<{ n: number }>())!.n;
  const touched = diff(before, await dump()).filter((l) => { const t = l.split(" ")[1], o = JSON.parse(l.slice(l.indexOf("{"))); return !quiet(t) && (l[0] === "−" || o.house_id === hid || Object.entries(o).some(([k, v]) => mem.test(k) && vids.has(v as number))); });
  check(`${n} 次嘗試：沒有一次改到別人的家`, touched.length === 0 && wrong.length === 0, [...touched.slice(0, 10), ...wrong.slice(0, 20)].join("\n"));
  check("也沒有一次看得到別人家室友的名字或照片", seen.length === 0, seen.slice(0, 20).join("\n"));
  const door = await call("GET", `/api/h/${victim.token}/overview`);
  check(`只有連結的人看得到的就這些：${Object.keys(door.data.house).join("、")}`, JSON.stringify(Object.keys(door.data.house).sort()) === JSON.stringify(["name", "people", "token"]) && door.data.unclaimed.length === 0);
  const f = (await view(gone, 3)) as any;
  check("搬走的人看不到現在的家事、照片、其他人的帳單", !f.chores?.length && !f.photos?.length && !f.books?.messes?.length && !JSON.stringify(f).includes('"proposals"'), Object.keys(f));

  // 猜代碼：同一個連線一小時 30 次；代碼有 60 位元，猜得到的機率可以當成 0
  const same = async (path: string, b: any) => { const s: number[] = []; for (let i = 0; i < 32; i++) s.push((await handle(new Request(`https://test.local/api/h/${victim.token}${path}`, { method: "POST", body: JSON.stringify(b), headers: { "content-type": "application/json", "cf-connecting-ip": "99.9.9.9" } }), env, NOW)).status); return s.at(-1); };
  check("一直猜個人代碼：第 31 次起被擋", await same("/login", { code: "0123456789AB" }) === 429);
  check("一直請人讓他看：被擋", await same("/ask-view", { name: "x" }) === 429);
  noBoom("別人家、沒登入");
}

// ---------------------------------------------------------------- 三、壞資料

async function testGarbage() {
  console.log("三、每一條路徑放壞值");
  const bad = [null, "", "abc", -1, 0, 1e15, 1.5, 1e300, [], {}, true, "9".repeat(3000), [1, "a", null], { a: 1 }, "2026-13-45", "25:99", [-1, 0], "\u0000", "🧹".repeat(20), "'; DROP TABLE member; --"];
  const vals = NODE ? bad : bad.filter((_, i) => i % 4 === 0);
  const start = sent;
  let h = await home(), rs = await routes(h);
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i], code = h.codes[r.by ?? 0];
    if (r.b) for (const k of Object.keys(r.b)) for (const v of vals) await go(h, r, { code }, h.token, { ...r.b, [k]: v });
    if (r.b?.ops) for (const k of Object.keys(r.b.ops[0])) for (const v of vals) await go(h, r, { code }, h.token, { ops: [{ ...r.b.ops[0], [k]: v }] });
    if (!r.f && r.m === "POST") for (const v of [null, [], "x", 5]) await go(h, r, { code }, h.token, v);
    if (r.f) await call("POST", `/api/h/${h.token}${r.p}`, form(r.b, false), { code });
    // 網址裡的編號
    if (/\d/.test(r.p)) for (const v of ["0", "-1", "1e3", "99999999999999999999", "1.5", "abc", "%00", "%E0%A4%A"]) await call(r.m, `/api/h/${h.token}${r.p.replace(/\d+/, v)}`, r.m === "POST" ? {} : undefined, { code });
    await go(h, r, { code });
  }
  // 其他設定的改法
  for (const op of [{ op: "house", name: "x", total_rent: 22000, notice_days: 30, period_day: 5, usage_enabled: 1, floor_ratio: 0.2, private_price: 30 }, { op: "space_add", name: "儲藏室", kind: "common", ping: 1, private_rent: 0 },
    { op: "space_edit", space_id: 1, name: "x", ping: 2, private_rent: 10, outside: 5 }, { op: "space_remove", space_id: 1 }, { op: "space", space_id: 1, private_rent: 5 }, { op: "chore_retire", chore_type_id: 1 }, { op: "treat_add", name: "手搖", unit: "杯", price: 60 }, { op: "treat_remove", treat_id: 1 },
    { op: "move_out", member_id: h.ids[2], lost: true, move_out: "2026-12-20" }, { op: "swap", member_id: h.ids[0], space_id: 1 }, { op: "dissolve", on: "2027-01-31" }, { op: "delete_house" }] as Record<string, unknown>[])
    for (const k of Object.keys(op)) for (const v of vals) {
      const p = await call("POST", `/api/h/${h.token}/proposals`, { ops: [{ ...op, [k]: v }] }, { code: h.codes[0] });
      if (p.data?.proposal_id) await call("POST", `/api/h/${h.token}/proposals/${p.data.proposal_id}/withdraw`, {}, { code: h.codes[0] });
    }
  check("被塞了一整輪壞值的家還打得開", !!(await view(h)).house);
  // 不用登入的
  const key = { "x-guest-key": (await call("POST", `/api/h/${h.token}/invite`, {}, { code: h.codes[0] })).data.key as string };
  for (const [p, b] of [["/api/houses", { name: "x", total_rent: 12000, me: "甲", tz: "Asia/Taipei", period_day: 5, lang: "zh", rooms: [{ name: "A", rent: 4000, mine: true, ping: 4, outside: null }], commons: [{ name: "客廳", ping: 8 }] }], ["/api/demo", { lang: "zh" }],
    [`/api/h/${h.token}/login`, { code: "x" }], [`/api/h/${h.token}/claim`, { member_id: 1 }], [`/api/h/${h.token}/ask-view`, { name: "x" }], [`/api/h/${h.token}/reset-code`, { name: "x" }],
    [`/api/h/${h.token}/join`, { name: "新人", space_id: 1, agree: true, settings_rev: 0, move_in: "2026-12-23" }], [`/api/h/${h.token}/logout`, {}]] as [string, any][])
    for (const k of Object.keys(b)) for (const v of vals) await call("POST", p, { ...b, [k]: v }, { headers: key });
  for (const k of ["name", "rent", "ping", "mine", "outside"]) for (const v of vals) await call("POST", "/api/houses", { name: "x", total_rent: 12000, me: "甲", rooms: [{ name: "A", rent: 4000, mine: true, ping: 4, [k]: v }] });
  // 標頭：壞掉的 cookie、超長的代碼、不是代碼的代碼
  for (const v of ["%", "%E0%A4%A", "=", ";;;", "x".repeat(5000), "=?UTF-8?B?eA==?="]) for (const k of ["cookie", "x-member-code", "x-guest-key", "x-device", "x-lang", "accept-language", "user-agent", "x-forwarded-proto"])
    for (const p of ["/me", "/overview", "/export", "/photos/1", "/manifest.webmanifest"]) await call("GET", `/api/h/${h.token}${p}`, undefined, { headers: { [k]: k === "cookie" ? `rr_${h.token}=${v}` : v } });
  for (const p of ["/api", "/api/", "/api/h", "/api/h/", "/api/h/%", "/api/h/%00%00", `/api/h/${"a".repeat(400)}`, `/api/h/${h.token}/../../x`, `/api/h/${h.token}//me`, "/api/usage?x=%"]) for (const m of ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) await call(m, p, m === "GET" || m === "OPTIONS" ? undefined : {});
  // 登入表單
  for (const b of ["password=%", "password=x&password=y", "", "x".repeat(5000)]) {
    const r = await handle(new Request(`https://test.local/api/h/${h.token}/login-form`, { method: "POST", body: b, headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": `11.0.0.${b.length % 200}` } }), env, NOW);
    if (r.status !== 303) boom.push(`登入表單 ${b.slice(0, 20)} → ${r.status}`);
  }
  noBoom(`送了 ${sent - start} 個請求`);
  h = await home(); rs = await routes(h);
}

// ---------------------------------------------------------------- 四、連按、同時按

async function testRapid() {
  console.log("四、連按五下、兩個人同時按");
  const h = await home(), rs = await routes(h), [A, B, C, E] = h.ids;
  const count = async (sql: string, ...p: unknown[]) => (await d1.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).bind(...p).first<{ n: number }>())!.n;
  const five = (p: string, b: any, who: number | number[], f?: (b: any) => FormData) => Promise.all([0, 1, 2, 3, 4].map((i) => call("POST", `/api/h/${h.token}${p}`, f ? f(b) : b, { code: h.codes[Array.isArray(who) ? who[i % who.length] : who] })));
  const o = await view(h), bill = o.books.bills.find((b: any) => b.member_id === C), pid = bill.period_id, today = o.today;
  await call("POST", `/api/h/${h.token}/payments/${(await d1.prepare(`SELECT payment_id AS n FROM payment WHERE member_id = ? AND voided_at IS NULL ORDER BY payment_id DESC LIMIT 1`).bind(B).first<{ n: number }>())!.n}/undo`, {}, { code: h.codes[1] });
  const live = (m: number, kind = "bill") => d1.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS s FROM payment WHERE member_id = ? AND period_id = ? AND kind = ? AND voided_at IS NULL`).bind(m, pid, kind).first<{ n: number; s: number }>();
  void rs;

  await five(`/bills/${pid}/${C}/pay`, { method: "cash", amount: 100 }, 2);
  check("連按「先繳 100」：只記一筆", (await live(C))!.n === 1, await live(C));
  await five(`/bills/${pid}/${B}/pay`, { method: "cash" }, 1);
  check("連按「我付了」：只記一筆，金額就是帳單", (await live(B))!.n === 1 && (await live(B))!.s === o.books.bills.find((b: any) => b.member_id === B).total);
  await five(`/bills/${pid}/${E}/pay`, { method: "cash" }, [3, 0]);
  check("他按「我付了」、代收人同時按「收到了」：不會記成兩倍", (await live(E))!.s === o.books.bills.find((b: any) => b.member_id === E).total, await live(E));
  const room = (await view(h)).books.payments.money.find((x: any) => x.period_id === pid).room;
  await five(`/advance/${pid}`, { amount: room, method: "transfer" }, 1);
  const adv = await d1.prepare(`SELECT COALESCE(SUM(amount), 0) AS s FROM payment WHERE period_id = ? AND kind = 'advance' AND voided_at IS NULL`).bind(pid).first<{ s: number }>();
  check(`連按「先墊 ${room}」：不會超過缺口`, room > 0 && adv!.s === room, { room, adv });
  const a1 = (await d1.prepare(`SELECT payment_id AS n FROM payment WHERE kind = 'advance' AND period_id = ?`).bind(pid).first<{ n: number }>())!.n;
  await call("POST", `/api/h/${h.token}/payments/${a1}/confirm`, {}, { code: h.codes[0] });
  await call("POST", `/api/h/${h.token}/bills/${pid}/${C}/pay`, { method: "cash" }, { code: h.codes[0] });
  await call("POST", `/api/h/${h.token}/bills/${pid}/${C}/pay`, { method: "cash" }, { code: h.codes[0] });
  await five(`/advance/${pid}/back/${B}`, { method: "cash" }, 0);
  const back = await live(B, "back");
  check("代收人連按「還他」：只還一次", back!.n === 1 && -back!.s <= room, back);
  check("每張帳單的付款加起來都不超過帳單", (await d1.prepare(`SELECT COUNT(*) AS n FROM bill_line b WHERE b.period_id = ? AND ABS(b.total) < (SELECT COALESCE(SUM(ABS(amount)), 0) FROM payment y WHERE y.period_id = b.period_id AND y.member_id = b.member_id AND y.kind = 'bill' AND y.voided_at IS NULL)`).bind(pid).first<{ n: number }>())!.n === 0);

  const jobs0 = await count(`job WHERE title = '修水管'`);
  await five("/jobs", { title: "修水管", minutes: 20, difficulty: 1, reluctance: 1, for: [B] }, 2);
  check("連按登記清單外的事：只有一筆", await count(`job WHERE title = '修水管'`) === jobs0 + 1);
  await five("/messes", { place: "後陽台", causers: `[${B}]`, minutes: "20", difficulty: "1", reluctance: "1" }, 0, form);
  check("連按回報髒亂：只有一筆", await count(`mess WHERE place = '後陽台'`) === 1);
  const mess = (await d1.prepare(`SELECT mess_id AS n FROM mess WHERE place = '後陽台'`).first<{ n: number }>())!.n;
  await d1.prepare(`UPDATE mess SET reserve_until = ? WHERE mess_id = ?`).bind(NOW - 1, mess).run();
  const cl = await five(`/messes/${mess}/clean`, {}, [2, 3], form);
  check("兩個人搶著按「收好了」：只有一個人成功，另一個人看得到沒成功", cl.filter((r) => r.status === 200).length === 1 && await count(`mess_photo WHERE mess_id = ? AND kind = 'after'`, mess) === 1, cl.map((r) => r.status));
  await five("/guests", { host_id: B, day: today, count: 2 }, 1);
  check("連按登記客人：那天只有一筆", await count(`guest WHERE host_id = ? AND day = ?`, B, today) === 1);
  await five("/owner", { member_id: C }, 1);
  check("連按提議換家主：只有一個提案", await count(`proposal WHERE kind = 'owner' AND status = 'open' AND proposer_id = ?`, B) === 1);
  await five("/proposals", { ops: [{ op: "chore_add", name: "擦窗戶", kind: "periodic", interval_days: 3, full_points: 1 }] }, 1);
  check("連按提家事改動：只有一個提案", await count(`proposal WHERE status = 'open' AND payload LIKE '%擦窗戶%'`) === 1);
  await five("/move-out", { day: "2027-02-28" }, 3);
  await five(`/members/${E}/notes`, { body: "掰掰" }, 1);
  check("連按留言：只有一則", await count(`leave_note WHERE member_id = ? AND by_id = ?`, E, B) === 1);
  await five("/collector", { to: B }, 0);
  await five("/collector", { accept: true }, 1);
  check("交接代收人連按：換成他，就這樣", (await view(h)).books.collector_id === B);
  const links = await five("/link", {}, 0), good = links.filter((r) => r.status === 200);
  const t2 = (await d1.prepare(`SELECT token FROM house WHERE house_id = (SELECT house_id FROM member WHERE member_id = ?)`).bind(A).first<{ token: string }>())!.token;
  check(`連按換連結：${good.length} 次成功，回給他的都是能用的新連結`, good.length >= 1 && good.every((r) => r.data.token === t2), good.map((r) => r.data.token === t2));
  noBoom("連按、同時按");
}

try {
  console.log(`資料庫：${NODE ? "node:sqlite（自己架）" : "Miniflare D1（Cloudflare）"}`);
  const only = process.argv[2];
  for (const [k, f] of Object.entries({ import: testImport, outsiders: testOutsiders, garbage: testGarbage, rapid: testRapid })) if (!only || only === k) await f();
  console.log(`\n全部通過（${passed} 項，${sent} 個請求）`);
} finally {
  await close();
}
