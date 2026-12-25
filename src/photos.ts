// 共用相簿。照片在手機上先縮成 720p（長邊 1280、短邊 720 以內）的 JPEG 再上傳，另外附一張小縮圖給相簿列表用。
// 容量 = 每人 N 張 × 現在住著的人數（PHOTOS_PER_PERSON，預設 50）。
// 照片存在資料庫裡（D1 一列最多 2 MB，一張 720p 大約 100–300 KB）。試用站另外有整站的上限（MAX_PHOTO_MB）。

import { Db, fail } from "./db.ts";
import { type House, type PhotoIn } from "./rules.ts";
import { type Me, activeMembers } from "./auth.ts";
import { dayOf } from "./time.ts";

export const MAX_FULL = 450_000, MAX_THUMB = 60_000;

export type PhotoEnv = { PHOTOS_PER_PERSON?: string; MAX_PHOTO_MB?: string; PHOTOS?: string };

/** PHOTOS=off：這個網站不收照片（公開的試用站用：陌生人傳的東西不該存在架站的人帳號裡）。以前傳過的照樣看得到、刪得掉 */
export const photosOn = (env: PhotoEnv) => env.PHOTOS !== "off";
export const noUpload = (env: PhotoEnv, photos: unknown[]) => { if (!photosOn(env) && photos.length) fail(51111, "這個網站沒有開放上傳照片；自己架一份就可以用"); };

export const perPerson = (env: PhotoEnv) => {
  const n = Number(env.PHOTOS_PER_PERSON ?? 50);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 50;
};

/** 讀 JPEG 的寬高（找 SOF 區塊）；不是 JPEG 就回 null */
export function jpegSize(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) { i++; continue; }
    const marker = b[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff) { i += marker === 0xff ? 1 : 2; continue; }
    const len = (b[i + 2] << 8) | b[i + 3];
    // SOF0–SOF15（扣掉 DHT C4、JPG C8、DAC CC）
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = (b[i + 5] << 8) | b[i + 6], width = (b[i + 7] << 8) | b[i + 8];
      return width && height ? { width, height } : null;
    }
    if (marker === 0xda) return null;   // 到影像資料了還沒看到尺寸
    i += 2 + len;
  }
  return null;
}

async function bytesOf(v: unknown): Promise<Uint8Array | null> {
  if (!v || typeof v === "string") return null;
  return new Uint8Array(await (v as Blob).arrayBuffer());
}

export async function quota(db: Db, h: House, env: PhotoEnv, now: number) {
  const people = (await activeMembers(db, h, now)).length;
  const used = await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM photo WHERE house_id = ?`, h.house_id);
  const each = perPerson(env);
  return { per_person: each, people, limit: each * people, used: used!.n };
}

/** 從表單讀一張照片（full＋thumb），檢查是 720p 以內的 JPEG；沒有這張回 null */
export async function readPhoto(form: FormData, fullKey: string, thumbKey: string): Promise<PhotoIn | null> {
  const fv = form.get(fullKey), tv = form.get(thumbKey);
  if (fv == null && tv == null) return null;
  const full = await bytesOf(fv), thumb = await bytesOf(tv);
  if (!full || !thumb) fail(51102, "上傳的格式不對");
  if (full!.length > MAX_FULL || thumb!.length > MAX_THUMB) fail(51101, "照片太大了（要先縮成 720p）", 413);
  const fs = jpegSize(full!), ts = jpegSize(thumb!);
  if (!fs || !ts) fail(51103, "只能上傳 JPEG 照片");
  if (Math.max(fs!.width, fs!.height) > 1280 || Math.min(fs!.width, fs!.height) > 720) fail(51104, "照片要縮成 720p 以內（長邊 1280、短邊 720）");
  if (Math.max(ts!.width, ts!.height) > 480) fail(51105, "縮圖太大了");
  return { full: full!, thumb: thumb!, width: fs!.width, height: fs!.height };
}

/** 登記家事的表單：份量、為誰做、備註、最多 2 張照片（full0/thumb0、full1/thumb1） */
export async function readDoneForm(req: Request) {
  const len = Number(req.headers.get("content-length") || 0);
  if (len > 2 * (MAX_FULL + MAX_THUMB) + 20_000) fail(51101, "照片太大了（要先縮成 720p）", 413);
  let form: FormData;
  try { form = await req.formData(); } catch { fail(51102, "上傳的格式不對"); }
  const photos: PhotoIn[] = [];
  for (const i of [0, 1]) { const p = await readPhoto(form!, `full${i}`, `thumb${i}`); if (p) photos.push(p); }
  const str = (k: string) => { const v = form!.get(k); return typeof v === "string" ? v : null; };
  let forIds: unknown = null;
  if (str("for")) { try { forIds = JSON.parse(str("for")!); } catch { fail(51102, "上傳的格式不對"); } }
  return { qty: str("qty") == null ? undefined : Number(str("qty")), note: str("note"), outsourced: str("is_outsourced") === "1",
    forIds, photos, doneAt: str("done_at"), minutes: str("minutes") ?? undefined, difficulty: str("difficulty") ?? undefined,
    reluctance: str("reluctance") ?? undefined, quote: str("quote") ?? undefined, messes: json(form!, "messes"), withIds: json(form!, "with") };
}

const json = (form: FormData, k: string): unknown => {
  const v = form.get(k);
  if (typeof v !== "string" || !v) return undefined;
  try { return JSON.parse(v); } catch { return fail(51102, "上傳的格式不對"); }
};

/** 髒亂的表單（回報、補拍、收好）：欄位＋最多 2 張照片 */
export async function readMessForm(req: Request) {
  const len = Number(req.headers.get("content-length") || 0);
  if (len > 2 * (MAX_FULL + MAX_THUMB) + 20_000) fail(51101, "照片太大了（要先縮成 720p）", 413);
  let form: FormData;
  try { form = await req.formData(); } catch { fail(51102, "上傳的格式不對"); }
  const photos: PhotoIn[] = [];
  for (const i of [0, 1]) { const p = await readPhoto(form!, `full${i}`, `thumb${i}`); if (p) photos.push(p); }
  const str = (k: string) => { const v = form!.get(k); return typeof v === "string" ? v : undefined; };
  return { chore_type_id: str("chore_type_id"), place: str("place"), causers: json(form!, "causers"), k: str("k"),
    minutes: str("minutes"), difficulty: str("difficulty"), reluctance: str("reluctance"), note: str("note"), photos };
}

/** 試用站整站的照片空間（相簿＋家事照片一起算）；自己架的預設沒有上限 */
export async function siteRoom(db: Db, env: PhotoEnv, adding: number) {
  const mb = Number(env.MAX_PHOTO_MB || 0);
  if (!(mb > 0) || adding <= 0) return;
  const all = await db.first<{ b: number }>(
    `SELECT (SELECT COALESCE(SUM(bytes), 0) FROM photo) + (SELECT COALESCE(SUM(bytes), 0) FROM chore_photo)
       + (SELECT COALESCE(SUM(bytes), 0) FROM mess_photo) AS b`);
  if (all!.b + adding > mb * 1_000_000) fail(51107, "這個網站的照片空間用完了；可以照說明自己架一份");
}

/** 家事照片：只有這個家的人看得到（跟相簿一樣，拿到家的連結就能看） */
export async function choreImage(db: Db, h: House, doneId: number, photoId: number, size: "full" | "thumb") {
  const col = size === "thumb" ? "thumb" : "full";
  const r = await db.first<{ img: ArrayBuffer | number[] }>(
    `SELECT p.${col} AS img FROM chore_photo p JOIN chore_done d ON d.done_id = p.done_id JOIN chore_type c ON c.chore_type_id = d.chore_type_id
     WHERE p.photo_id = ? AND p.done_id = ? AND c.house_id = ?`, photoId, doneId, h.house_id);
  if (!r) fail(51108, "找不到這張照片", 404);
  const img = r!.img;
  return img instanceof ArrayBuffer ? new Uint8Array(img) : new Uint8Array(img as any);
}

export async function upload(db: Db, h: House, me: Me, req: Request, env: PhotoEnv, now: number) {
  noUpload(env, [1]);
  const len = Number(req.headers.get("content-length") || 0);
  if (len > MAX_FULL + MAX_THUMB + 20_000) fail(51101, "照片太大了（要先縮成 720p）", 413);
  let form: FormData;
  try { form = await req.formData(); } catch { fail(51102, "上傳的格式不對"); }
  const ph = await readPhoto(form!, "full", "thumb");
  if (!ph) fail(51102, "上傳的格式不對");
  const full = ph!.full, thumb = ph!.thumb, fs = { width: ph!.width, height: ph!.height };
  const cap = String(form!.get("caption") ?? "").trim().slice(0, 100) || null;

  const q = await quota(db, h, env, now);
  if (q.used >= q.limit) fail(51106, `相簿滿了（每人 ${q.per_person} 張 × ${q.people} 人 = ${q.limit} 張）；刪掉一些舊照片再上傳`);
  await siteRoom(db, env, full!.length);
  const r = await db.batch([
    db.prep(`INSERT INTO photo (house_id, member_id, caption, width, height, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      h.house_id, me.member_id, cap, fs!.width, fs!.height, full!.length, now),
    db.prep(`INSERT INTO photo_data (photo_id, full, thumb) VALUES (last_insert_rowid(), ?, ?)`, full!, thumb!),
  ]);
  return { photo_id: Number(r[0].meta.last_row_id) };
}

export async function image(db: Db, h: House, id: number, size: "full" | "thumb") {
  const col = size === "thumb" ? "thumb" : "full";
  const r = await db.first<{ img: ArrayBuffer | number[] }>(
    `SELECT d.${col} AS img FROM photo_data d JOIN photo p ON p.photo_id = d.photo_id WHERE p.photo_id = ? AND p.house_id = ?`, id, h.house_id);
  if (!r) fail(51108, "找不到這張照片", 404);
  const img = r!.img;
  return img instanceof ArrayBuffer ? new Uint8Array(img) : new Uint8Array(img as any);
}

/** 自己上傳的可以刪；已經退租的人上傳的，住著的人都可以刪（不然會一直佔著容量） */
export async function remove(db: Db, h: House, me: Me, id: number, now: number) {
  const p = await db.first<{ member_id: number; move_out: string | null }>(
    `SELECT p.member_id, m.move_out FROM photo p JOIN member m ON m.member_id = p.member_id WHERE p.photo_id = ? AND p.house_id = ?`, id, h.house_id);
  if (!p) fail(51108, "找不到這張照片", 404);
  const gone = p!.move_out != null && p!.move_out <= dayOf(h.tz, now);
  if (p!.member_id !== me.member_id && !gone) fail(51109, "只能刪自己上傳的照片", 403);
  await db.batch([
    db.prep(`DELETE FROM photo_data WHERE photo_id = ?`, id),
    db.prep(`DELETE FROM photo WHERE photo_id = ?`, id),
  ]);
}

export async function list(db: Db, h: House, ts: (t: number) => string | null) {
  const rows = await db.all<Record<string, any>>(
    `SELECT photo_id, member_id, caption, width, height, created_at FROM photo WHERE house_id = ? ORDER BY created_at DESC, photo_id DESC`, h.house_id);
  for (const r of rows) r.created_at = ts(r.created_at);
  return rows;
}
