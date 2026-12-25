// 手機網頁通知（Web Push）。每個人在自己的手機上決定開不開；沒開的人不吃虧，期限都從「看到」起算。
//
// 流程：手機跟 Apple／Google／Mozilla 的通知伺服器拿一個收件網址，存進 push_sub。排程每 15 分鐘把還沒送的
// 通知（notice）加密後送到那個網址；內容只有那支手機解得開，通知伺服器看不到。
// 內容只寫有什麼事，不寫金額和人名：手機鎖著也看得到。晚上 11 點到早上 8 點不送，跟身分有關的例外。
//
// 加密照 RFC 8291（aes128gcm）、簽名照 RFC 8292（VAPID），只用 WebCrypto，Cloudflare 和 Node 都能跑。

import { type Db, fail } from "./db.ts";
import type { Me } from "./auth.ts";
import { KINDS, type Kind } from "./notice.ts";
import { dayOf, parts } from "./time.ts";

const enc = new TextEncoder();
const b64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b as ArrayBuffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const cat = (...xs: Uint8Array[]) => { const o = new Uint8Array(xs.reduce((a, x) => a + x.length, 0)); let i = 0; for (const x of xs) { o.set(x, i); i += x.length; } return o; };

// ---------------------------------------------------------------- 這個網站自己的金鑰：第一次用到時產生，存在資料庫

type Vapid = { pub: string; jwk: JsonWebKey };
const cache = new WeakMap<object, Vapid>();
async function vapid(db: Db): Promise<Vapid> {
  const hit = cache.get(db.d1);
  if (hit) return hit;
  const read = () => db.first<{ value: string }>(`SELECT value FROM app_secret WHERE name = 'vapid'`);
  let row = await read();
  if (!row) {
    const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
    const v = { pub: b64(await crypto.subtle.exportKey("raw", k.publicKey) as ArrayBuffer), jwk: await crypto.subtle.exportKey("jwk", k.privateKey) };
    await db.run(`INSERT INTO app_secret (name, value) VALUES ('vapid', ?) ON CONFLICT DO NOTHING`, JSON.stringify(v));   // 兩個請求同時產生：先寫的算
    row = await read();
  }
  const v = JSON.parse(row!.value) as Vapid;
  cache.set(db.d1, v);
  return v;
}
/** known：總覽已經順便讀出來的，省一個查詢 */
export const publicKey = async (db: Db, known: string | null = null) => (known ? JSON.parse(known) as Vapid : await vapid(db)).pub;

async function authHeader(v: Vapid, endpoint: string, contact: string, now: number) {
  const part = (o: unknown) => b64(enc.encode(JSON.stringify(o)));
  const head = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: new URL(endpoint).origin, exp: now + 12 * 3600, sub: contact })}`;
  const key = await crypto.subtle.importKey("jwk", v.jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  return `vapid t=${head}.${b64(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(head)))}, k=${v.pub}`;
}

const hmac = async (key: Uint8Array, data: Uint8Array) => new Uint8Array(await crypto.subtle.sign("HMAC",
  await crypto.subtle.importKey("raw", key as unknown as ArrayBuffer, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), data as unknown as ArrayBuffer));

export async function encrypt(text: string, p256dh: string, auth: string) {
  const ua = unb64(p256dh), one = new Uint8Array([1]);
  const mine = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", mine.publicKey) as ArrayBuffer);
  const theirs = await crypto.subtle.importKey("raw", ua as unknown as ArrayBuffer, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: theirs } as any, mine.privateKey, 256));
  const ikm = await hmac(await hmac(unb64(auth), shared), cat(enc.encode("WebPush: info\0"), ua, pub, one));
  const salt = crypto.getRandomValues(new Uint8Array(16)), prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, cat(enc.encode("Content-Encoding: aes128gcm\0"), one))).slice(0, 16);
  const iv = (await hmac(prk, cat(enc.encode("Content-Encoding: nonce\0"), one))).slice(0, 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, cat(enc.encode(text), new Uint8Array([2])) as unknown as ArrayBuffer));
  return cat(salt, new Uint8Array([0, 0, 16, 0, pub.length]), pub, body);
}

// ---------------------------------------------------------------- 開、關

/** 只收四家瀏覽器的通知伺服器：不然別人可以叫這個網站去連任何網址 */
const HOSTS = /^https:\/\/([a-z0-9-]+\.)*(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)\//;

export async function subscribe(db: Db, me: Me, b: any, lang: string, origin: string, now: number) {
  const endpoint = String(b?.endpoint ?? ""), p = String(b?.keys?.p256dh ?? ""), a = String(b?.keys?.auth ?? "");
  const len = (s: string) => { try { return unb64(s).length; } catch { return 0; } };
  if (endpoint.length > 1000 || !HOSTS.test(endpoint) || len(p) !== 65 || len(a) !== 16) fail(51501, "這支手機的瀏覽器給的通知資料不對，沒辦法開");
  const on = (k: string, d: boolean) => (b[k] == null ? d : b[k] === true) ? 1 : 0;
  await db.batch([
    db.prep(`INSERT INTO push_sub (member_id, endpoint, p256dh, auth, lang, on_id, on_act, on_info, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (member_id, endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, lang = excluded.lang,
        on_id = excluded.on_id, on_act = excluded.on_act, on_info = excluded.on_info, fails = 0`,
      me.member_id, endpoint, p, a, lang, on("on_id", true), on("on_act", true), on("on_info", false), now),
    // 同一支手機換了人登入同一個家：前一個人的不再送到這支
    db.prep(`DELETE FROM push_sub WHERE endpoint = ? AND member_id <> ? AND member_id IN (SELECT member_id FROM member WHERE house_id = (SELECT house_id FROM member WHERE member_id = ?))`, endpoint, me.member_id, me.member_id),
    db.prep(`DELETE FROM push_sub WHERE member_id = ? AND sub_id NOT IN (SELECT sub_id FROM push_sub WHERE member_id = ? ORDER BY sub_id DESC LIMIT 5)`, me.member_id, me.member_id),
    db.prep(`INSERT INTO app_secret (name, value) VALUES ('origin', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value`, origin),
  ]);
  return { ok: true };
}
export async function unsubscribe(db: Db, me: Me, b: any) {
  await db.run(`DELETE FROM push_sub WHERE member_id = ? AND endpoint = ?`, me.member_id, String(b?.endpoint ?? ""));
  return { ok: true };
}

// ---------------------------------------------------------------- 送

const TEXT: Partial<Record<Kind, [string, string]>> = {
  reset_you: ["有人要換你的個人代碼。不是你的話，打開來擋下", "Someone asked to replace your personal code. If it wasn't you, open to stop it"],
  lost_you: ["有人說聯絡不到你。打開網頁就會取消", "Someone says they can't reach you. Opening the page cancels it"],
  device: ["你的個人代碼剛在一台新裝置上使用", "Your personal code was just used on a new device"],
  proposal: ["有一項改動等你看", "A change is waiting for you"],
  join: ["有人申請住進來", "Someone asked to move in"],
  view_ask: ["有人想看這個家的規則", "Someone asked to see the house rules"],
  consent: ["有一筆帳要你同意", "A charge needs your OK"],
  mess: ["有一筆髒亂等你回應", "A mess report is waiting for you"],
  paid: ["有一筆付款等你確認收到", "A payment is waiting for you to confirm"],
  handover: ["有人要把代收人交給你", "Someone wants to hand the collector role to you"],
};
const INFO: [string, string] = ["這個家有新的消息", "There's news from your house"];
const QUIET = (h: number) => h >= 23 || h < 8;
const MAX_SEND = 20;

type Pending = { notice_id: number; house_id: number; member_id: number | null; by_id: number | null; kind: Kind; at: number; tz: string; token: string };
type Sub = { sub_id: number; member_id: number; house_id: number; endpoint: string; p256dh: string; auth: string; lang: string; on_id: number; on_act: number; on_info: number; info_day: string | null };

/** 把還沒送的送出去。一次最多 20 則（Cloudflare 免費方案一次對外連線有上限），剩下的下次 */
export async function send(db: Db, now: number, more: () => boolean = () => true) {
  const all = await db.all<Pending>(`SELECT n.notice_id, n.house_id, n.member_id, n.by_id, n.kind, n.at, h.tz, h.token FROM notice n JOIN house h ON h.house_id = n.house_id
    WHERE n.pushed_at IS NULL ORDER BY n.notice_id LIMIT 200`);
  const rows = all.filter((n) => KINDS[n.kind] === "id" || !QUIET(parts(n.tz, now).hh));
  if (!rows.length || !more()) return 0;
  const subs = await db.all<Sub>(`SELECT s.*, m.house_id FROM push_sub s JOIN member m ON m.member_id = s.member_id
    WHERE m.house_id IN (SELECT value FROM json_each(?)) AND (m.move_out IS NULL OR m.move_out > date(?, 'unixepoch', '-1 day'))`, JSON.stringify([...new Set(rows.map((r) => r.house_id))]), now);
  const jobs = new Map<string, { s: Sub; n: Pending }>(), done: number[] = [], infoDay = new Map<number, string>();
  for (const n of rows) {
    const c = KINDS[n.kind] ?? "info", today = dayOf(n.tz, now);
    const mine = n.at < now - 2 * 86400 ? [] : subs.filter((s) => s.house_id === n.house_id && (n.member_id == null || s.member_id === n.member_id) && s.member_id !== n.by_id
      && (c === "id" ? s.on_id : c === "act" ? s.on_act : s.on_info && s.info_day !== today));
    const fresh = mine.filter((s) => !jobs.has(`${s.sub_id}|${c === "info" ? c : n.kind}`));
    if (jobs.size + fresh.length > MAX_SEND) break;
    for (const s of fresh) { jobs.set(`${s.sub_id}|${c === "info" ? c : n.kind}`, { s, n }); if (c === "info") infoDay.set(s.sub_id, today); }
    done.push(n.notice_id);
  }
  const bad: number[] = [], gone: number[] = [];
  if (jobs.size) {
    const v = await vapid(db), origin = (await db.first<{ value: string }>(`SELECT value FROM app_secret WHERE name = 'origin'`))?.value ?? "https://localhost";
    await Promise.all([...jobs.values()].map(async ({ s, n }) => {
      const en = s.lang === "en" ? 1 : 0;
      const payload = JSON.stringify({ title: en ? "Roommate Rent" : "合租帳本", body: (TEXT[n.kind] ?? INFO)[en], url: `/h/${n.token}`, tag: n.kind });
      try {
        const r = await fetch(s.endpoint, { method: "POST", body: await encrypt(payload, s.p256dh, s.auth) as unknown as ArrayBuffer, signal: AbortSignal.timeout(8000),
          headers: { "content-encoding": "aes128gcm", "content-type": "application/octet-stream", ttl: "86400", urgency: KINDS[n.kind] === "id" ? "high" : "normal", authorization: await authHeader(v, s.endpoint, origin, now) } });
        if (r.status === 404 || r.status === 410) gone.push(s.sub_id); else if (!r.ok) bad.push(s.sub_id);
      } catch { bad.push(s.sub_id); }
    }));
  }
  // 送過（或沒有人要收）的記下來；那支手機不收了的刪掉，連續失敗 10 次的也刪
  await db.batch([
    db.prep(`UPDATE notice SET pushed_at = ? WHERE notice_id IN (SELECT value FROM json_each(?))`, now, JSON.stringify(done)),
    db.prep(`UPDATE push_sub SET fails = CASE WHEN sub_id IN (SELECT value FROM json_each(?)) THEN fails + 1 ELSE 0 END,
      info_day = COALESCE((SELECT json_extract(value, '$[1]') FROM json_each(?) WHERE json_extract(value, '$[0]') = sub_id), info_day)
      WHERE sub_id IN (SELECT value FROM json_each(?))`, JSON.stringify(bad), JSON.stringify([...infoDay]), JSON.stringify([...jobs.values()].map((x) => x.s.sub_id))),
    db.prep(`DELETE FROM push_sub WHERE fails >= 10 OR sub_id IN (SELECT value FROM json_each(?))`, JSON.stringify(gone)),
  ]);
  return jobs.size;
}
