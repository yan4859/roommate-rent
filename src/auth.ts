// 兩組代碼：
//   家的代碼（16 碼）：就是連結 /h/<代碼> 裡那串。拿到的人能看這個家的資料。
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

export async function hashCode(code: string): Promise<string> {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`member|${code}`));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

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
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}
const secure = (req: Request) => new URL(req.url).protocol === "https:" || req.headers.get("x-forwarded-proto") === "https";
export const loginCookie = (h: House, req: Request, code: string) =>
  `${cookieName(h)}=${code}; Path=/; Max-Age=${COOKIE_DAYS * 86400}; HttpOnly; SameSite=Lax${secure(req) ? "; Secure" : ""}`;
export const logoutCookie = (h: House, req: Request) =>
  `${cookieName(h)}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure(req) ? "; Secure" : ""}`;

/** 我是誰：先看 header，再看 cookie。回傳要設的 cookie（延長或清掉） */
export async function me(db: Db, h: House, req: Request, now: number) {
  const fromHeader = normalizeCode(req.headers.get("x-member-code"));
  const fromCookie = normalizeCode(readCookie(req, cookieName(h)));
  for (const code of [fromHeader, fromCookie]) {
    const m = await byCode(db, h, code);
    if (m) return {
      body: { member: { member_id: m.member_id, name: m.name, moved_out: !!(m.move_out && m.move_out <= dayOf(h.tz, now)) }, code },
      cookie: loginCookie(h, req, code),
    };
  }
  return { body: { member: null }, cookie: fromCookie ? logoutCookie(h, req) : null };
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
export async function claim(db: Db, h: House, body: any, now: number) {
  const id = Number(body?.member_id);
  const m = (await activeMembers(db, h, now)).find((x) => x.member_id === id);
  if (!m) fail(51005, "找不到這位室友");
  const code = newMemberCode();
  const r = await db.run(`UPDATE member SET code_hash = ? WHERE member_id = ? AND house_id = ? AND code_hash IS NULL`,
    await hashCode(code), id, h.house_id);
  if (!r.meta.changes) fail(51006, "這位室友已經領過代碼了；忘記的話用「我忘了代碼」");
  return { member_id: id, name: m!.name, code };
}
