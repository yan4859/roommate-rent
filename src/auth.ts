// 兩組代碼：
//   家的代碼（16 碼）：就是連結 /h/<代碼> 裡那串。只有它的人看得到家名和有幾個人；
//   要看規則，得有一位室友邀請或同意（view_grant，7 天到期）；其他資料要是這個家的室友。連結可以換。
//   個人代碼（12 碼）：每位室友一組。登記家事、確認、投票、上傳照片都要帶著它（網頁存在本人的手機上）。
// 字母用 Crockford Base32：不分大小寫，沒有 I、L、O、U，0/O、1/I/L 打錯也認得。
// 資料庫只存個人代碼的雜湊，資料庫外洩也拿不到原始代碼。

import { Db, fail } from "./db.ts";
import { type House } from "./rules.ts";
import { dayOf } from "./time.ts";

const ALPHA = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** n 個字的隨機代碼（每個字 5 位元：家的代碼 16 字 = 80 位元、個人代碼 12 字 = 60 位元，都猜不到） */
export function randomCode(n: number): string {
  const b = crypto.getRandomValues(new Uint8Array(n));
  return [...b].map((x) => ALPHA[x & 31]).join("");
}

/** 使用者打的代碼：去掉空白和連字號、轉大寫，容易看錯的字換回正確的 */
export function normalizeCode(s: unknown): string {
  return String(s ?? "").toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
}
export const isCode = (s: string, n: number) => s.length === n && [...s].every((c) => ALPHA.includes(c));

export const newHouseCode = () => randomCode(16);
export const newMemberCode = () => randomCode(12);

const sha = async (s: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))]
  .map((x) => x.toString(16).padStart(2, "0")).join("");
export const hashCode = (code: string) => sha(`member|${code}`);
export const hashKey = (key: string) => sha(`view|${key}`);

export type Me = { member_id: number; name: string; move_in: string; move_out: string | null };

async function byCode(db: Db, h: House, raw: unknown): Promise<Me | null> {
  const code = normalizeCode(raw);
  if (!isCode(code, 12)) return null;
  return db.first<Me>(`SELECT member_id, name, move_in, move_out FROM member WHERE house_id = ? AND code_hash = ?`,
    h.house_id, await hashCode(code));
}

/** 這次請求是哪位室友（看 X-Member-Code）。找不到就回 null。
 *  寫入一律只認 header，不認 cookie：別的網站沒辦法替你送出 header，所以不會被冒用（CSRF）。 */
export const whoIs = (db: Db, h: House, req: Request) => byCode(db, h, req.headers.get("x-member-code"));

// ---- 記住登入：除了網頁自己存的（Safari 7 天沒打開會清掉），伺服器再設一個 cookie（最多 400 天，每次打開都會延長）。
//      cookie 只用在 GET /me：網頁自己存的不見了，就從 cookie 找回來。
const COOKIE_DAYS = 400;
const cookieName = (h: House) => `rr_${h.token}`;
function readCookie(req: Request, name: string) {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();   // 代碼只有英文數字，不用解碼（壞掉的 % 會讓解碼出錯）
  }
  return null;
}
const secure = (req: Request) => new URL(req.url).protocol === "https:" || req.headers.get("x-forwarded-proto") === "https";
/** 舊連結打開的：兩個名字都找，之後只用新的 */
const cookieCode = (req: Request, h: House) => normalizeCode(readCookie(req, cookieName(h)) ?? (h.via ? readCookie(req, `rr_${h.via}`) : null));
export const loginCookie = (h: House, req: Request, code: string) =>
  `${cookieName(h)}=${code}; Path=/; Max-Age=${COOKIE_DAYS * 86400}; HttpOnly; SameSite=Lax${secure(req) ? "; Secure" : ""}`;
export const logoutCookie = (h: House, req: Request) =>
  `${cookieName(h)}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure(req) ? "; Secure" : ""}`;

/** 我是誰：先看 header，再看 cookie。回傳要設的 cookie（延長或清掉） */
export async function me(db: Db, h: House, req: Request, now: number) {
  const fromHeader = normalizeCode(req.headers.get("x-member-code"));
  const fromCookie = cookieCode(req, h);
  for (const code of [fromHeader, fromCookie]) {
    const m = await byCode(db, h, code);
    if (m) return {
      body: { member: { member_id: m.member_id, name: m.name, moved_out: !!(m.move_out && m.move_out <= dayOf(h.tz, now)) }, code },
      cookie: loginCookie(h, req, code),
    };
  }
  return { body: { member: null }, cookie: fromCookie ? logoutCookie(h, req) : null };
}

// ---- 誰看得到什麼

export type Viewer = { level: "member" | "former" | "guest" | "none"; me: Me | null };

/** 只用在讀資料（圖片、下載沒辦法帶 header，所以也認 cookie）。室友看全部、搬走的人看自己的結算單、受邀的人看規則 */
export async function viewer(db: Db, h: House, req: Request, now: number): Promise<Viewer> {
  const me = await byCode(db, h, req.headers.get("x-member-code")) ?? await byCode(db, h, cookieCode(req, h));
  if (me) return { level: me.move_out && me.move_out <= dayOf(h.tz, now) ? "former" : "member", me };
  return { level: await hasGrant(db, h, req, now) ? "guest" : "none", me: null };
}
export async function requireViewer(db: Db, h: House, req: Request, now: number) {
  const v = await viewer(db, h, req, now);
  if (v.level !== "member") fail(51007, "要用自己的個人代碼登入才看得到", 401);
  return v.me!;
}

const VIEW_DAYS = 7;
export async function hasGrant(db: Db, h: House, req: Request, now: number) {
  const key = normalizeCode(req.headers.get("x-guest-key"));
  if (!isCode(key, 16)) return false;
  return !!(await db.first(`SELECT 1 AS x FROM view_grant WHERE house_id = ? AND key_hash = ? AND by_id IS NOT NULL AND denied_at IS NULL AND expires_at > ?`,
    h.house_id, await hashKey(key), now));
}
/** 室友給的邀請：連結本身就帶著他的同意 */
export async function invite(db: Db, h: House, me: Me, now: number) {
  const n = await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM view_grant WHERE house_id = ? AND by_id IS NOT NULL AND denied_at IS NULL AND expires_at > ?`, h.house_id, now);
  if (n!.n >= 20) fail(51008, "還有效的邀請太多了，先在「設定」關掉幾個");
  const key = randomCode(16);
  await db.run(`INSERT INTO view_grant (house_id, key_hash, by_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`,
    h.house_id, await hashKey(key), me.member_id, now, now + VIEW_DAYS * 86400);
  return { key, days: VIEW_DAYS };
}
/** 只有家的連結的人：請任何一位室友讓他看 */
export async function askView(db: Db, h: House, body: any, now: number) {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 30) fail(51009, "寫一下你的名字（30 字以內），室友才知道是誰");
  const n = await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM view_grant WHERE house_id = ? AND by_id IS NULL AND denied_at IS NULL AND created_at > ?`,
    h.house_id, now - VIEW_DAYS * 86400);
  if (n!.n >= 5) fail(51010, "已經有 5 個人在等了，請室友先處理");
  const key = randomCode(16);
  await db.batch([
    db.prep(`INSERT INTO view_grant (house_id, key_hash, name, created_at) VALUES (?, ?, ?, ?)`, h.house_id, await hashKey(key), name, now),
    db.prep(`INSERT INTO notice (house_id, kind, data, at) VALUES (?, 'view_ask', ?, ?)`, h.house_id, JSON.stringify({ name }), now),
  ]);
  return { key };
}
/** 室友同意、拒絕，或提早收回 */
export async function answerView(db: Db, h: House, me: Me, id: number, allow: boolean, now: number) {
  const g = await db.first<{ by_id: number | null; denied_at: number | null }>(`SELECT by_id, denied_at FROM view_grant WHERE grant_id = ? AND house_id = ?`, id, h.house_id);
  if (!g || g.denied_at) fail(51011, "這個邀請已經不在了");
  if (allow) await db.run(`UPDATE view_grant SET by_id = ?, expires_at = ? WHERE grant_id = ? AND by_id IS NULL AND denied_at IS NULL`, me.member_id, now + VIEW_DAYS * 86400, id);
  else await db.run(`UPDATE view_grant SET denied_at = ? WHERE grant_id = ?`, now, id);
}

/** 換連結：舊的連結和還有效的邀請都失效；已經登入的手機照常用 */
export async function changeLink(db: Db, h: House, me: Me, now: number) {
  const n = await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM house_link WHERE house_id = ? AND replaced_at > ?`, h.house_id, now - 86400);
  if (n!.n >= 3) fail(51012, "一天最多換 3 次連結");
  const token = newHouseCode();
  await db.batch([
    db.prep(`UPDATE house SET token = ? WHERE house_id = ?`, token, h.house_id),
    db.prep(`INSERT INTO house_link (token, house_id, replaced_at) VALUES (?, ?, ?)`, h.token, h.house_id, now),
    db.prep(`UPDATE view_grant SET denied_at = ? WHERE house_id = ? AND denied_at IS NULL`, now, h.house_id),
    db.prep(`INSERT INTO notice (house_id, by_id, kind, at) VALUES (?, ?, 'link', ?)`, h.house_id, me.member_id, now),
  ]);
  return { token };
}

// ---- 裝置：網頁自己產生的隨機編號（不是 MAC，網站拿不到 MAC），只存雜湊

export async function deviceOf(req: Request) {
  const id = req.headers.get("x-device") ?? "";
  if (!/^[0-9a-f]{16,64}$/.test(id)) return null;
  const ua = req.headers.get("user-agent") ?? "";
  if (/bot|crawl|spider|preview|facebookexternalhit|linespider/i.test(ua)) return null;   // 聊天軟體產生預覽圖的機器人
  const label = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Macintosh/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows"
    : /Linux/.test(ua) ? "Linux" : "";
  const city = (req as any).cf?.city;   // Cloudflare 給的大概城市；自己架的沒有
  return { hash: (await sha(`device|${id}`)).slice(0, 32), label, city: typeof city === "string" ? city.slice(0, 60) : null };
}
/** 沒登入的人打開這個家：全家看得到（同一台裝置一天一次、一個家一天最多 20 筆） */
export async function strangerStmt(db: Db, h: House, req: Request, now: number) {
  const d = await deviceOf(req);
  if (!d) return null;
  return db.prep(`INSERT INTO notice (house_id, kind, data, dedupe, at) SELECT ?, 'visit', ?, ?, ?
    WHERE (SELECT COUNT(*) FROM notice WHERE house_id = ? AND kind = 'visit' AND at > ?) < 20 ON CONFLICT DO NOTHING`,
    h.house_id, JSON.stringify({ device: d.label, city: d.city }), `visit|${d.hash}|${dayOf(h.tz, now)}`, now, h.house_id, now - 86400);
}
/** 有人用這組代碼：沒看過的裝置就通知本人（第一台不通知） */
export async function deviceStmts(db: Db, h: House, req: Request, mid: number, now: number) {
  const d = await deviceOf(req);
  if (!d) return [];
  return [
    db.prep(`INSERT INTO notice (house_id, member_id, kind, data, at) SELECT ?, ?, 'device', ?, ?
      WHERE EXISTS (SELECT 1 FROM member_device WHERE member_id = ?) AND NOT EXISTS (SELECT 1 FROM member_device WHERE member_id = ? AND device = ?)`,
      h.house_id, mid, JSON.stringify({ device: d.label, city: d.city }), now, mid, mid, d.hash),
    db.prep(`INSERT INTO member_device (member_id, device, label, first_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`, mid, d.hash, d.label, now),
  ];
}

/** 要寫入資料的動作：一定要是這個家、還住著的室友 */
export async function requireMember(db: Db, h: House, req: Request, now: number): Promise<Me> {
  const me = await whoIs(db, h, req);
  if (!me) fail(51001, "要先輸入你的個人代碼", 401);
  if (me!.move_out && me!.move_out <= dayOf(h.tz, now)) fail(51002, "你已經退租了，不能再改這個家的資料", 403);
  return me!;
}

/** 現在還住著的室友（退租日還沒到的也算） */
export async function activeMembers(db: Db, h: House, now: number) {
  return db.all<{ member_id: number; name: string; move_in: string; move_out: string | null }>(
    `SELECT member_id, name, move_in, move_out FROM member WHERE house_id = ? AND (move_out IS NULL OR move_out > ?)
     ORDER BY move_in, member_id`, h.house_id, dayOf(h.tz, now));
}

/** 登入：用個人代碼找到自己是誰 */
export async function login(db: Db, h: House, body: any, now: number) {
  const code = normalizeCode(body?.code);
  if (!isCode(code, 12)) fail(51003, "個人代碼是 12 個英文字母或數字");
  const m = await db.first<Me>(`SELECT member_id, name, move_in, move_out FROM member WHERE house_id = ? AND code_hash = ?`,
    h.house_id, await hashCode(code));
  if (!m) fail(51004, "這個家沒有這組個人代碼（如果還在等大家同意，同意之後才能用）", 401);
  return { member_id: m!.member_id, name: m!.name, code, moved_out: !!(m!.move_out && m!.move_out <= dayOf(h.tz, now)) };
}

/** 之前建的家、匯入的家：室友還沒有代碼，第一次打開時自己領 */
export async function claim(db: Db, h: House, req: Request, body: any, now: number) {
  // 剛匯入、還沒有任何人領過代碼：打開連結的人直接領。有人領過以後，其他人要用室友給的邀請連結
  if (await db.first(`SELECT 1 AS x FROM member WHERE house_id = ? AND code_hash IS NOT NULL`, h.house_id) && !await hasGrant(db, h, req, now))
    fail(51015, "請已經登入的室友給你邀請連結，再領自己的代碼", 401);
  const id = Number(body?.member_id);
  const m = (await activeMembers(db, h, now)).find((x) => x.member_id === id);
  if (!m) fail(51005, "找不到這位室友");
  const code = newMemberCode();
  const r = await db.run(`UPDATE member SET code_hash = ? WHERE member_id = ? AND house_id = ? AND code_hash IS NULL`,
    await hashCode(code), id, h.house_id);
  if (r.meta.changes) await db.run(`INSERT INTO notice (house_id, by_id, kind, at) VALUES (?, ?, 'claimed', ?)`, h.house_id, id, now);
  if (!r.meta.changes) fail(51006, "這位室友已經領過代碼了；忘記的話用「我忘了代碼」");
  return { member_id: id, name: m!.name, code };
}
