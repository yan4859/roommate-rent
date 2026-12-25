// 合租帳本：Cloudflare Worker。網頁檔由 Workers Static Assets 直接送，只有 /api/* 會進到這裡。
//
// 每個家有一條連結 /h/<家的代碼>（不用註冊帳號）。誰看得到什麼（auth.ts）：
//   只有連結          家的名字、有幾個人
//   室友邀請或同意    還看得到規則：租金、房間、家事、設定（X-Guest-Key，7 天）
//   室友              全部（個人代碼 X-Member-Code；讀資料也認登入的 cookie，寫入只認 header）
//   搬走的人          自己的最後結算單
// 改設定要大家同意（govern.ts）。
//
// 同一份程式可以跑在 Cloudflare（這個檔案的 export default），也可以跑在自己的電腦或樹莓派（selfhost/server.ts）。

import { AppError, Db } from "./db.ts";
import * as H from "./house.ts";
import * as R from "./rules.ts";
import { addDays, dayOf, epoch } from "./time.ts";
import { langOf, localize } from "./i18n.ts";
import * as A from "./auth.ts";
import * as G from "./govern.ts";
import * as P from "./photos.ts";
import * as U from "./people.ts";
import * as B from "./books.ts";
import * as J from "./jobs.ts";
import * as M from "./mess.ts";
import * as Y from "./pay.ts";
import * as N from "./notice.ts";
import * as W from "./push.ts";
import { createDemo } from "./demo.ts";

type Env = H.Env;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });

const withCookie = (r: Response, cookie: string | null) => { if (cookie) r.headers.append("set-cookie", cookie); return r; };
const redirect = (to: string, cookie: string | null) =>
  withCookie(new Response(null, { status: 303, headers: { location: to, "cache-control": "no-store" } }), cookie);

const nowSec = () => Math.floor(Date.now() / 1000);

async function textOf(req: Request, max: number) {
  if (Number(req.headers.get("content-length") || 0) > max) throw new AppError(41300, "資料太大了", 413);
  const text = await req.text();
  if (text.length > max) throw new AppError(41300, "資料太大了", 413);
  return text;
}
async function body(req: Request, max = 20_000): Promise<any> {
  const text = await textOf(req, max);
  let v: any;
  try { v = text ? JSON.parse(text) : {}; } catch { throw new AppError(40000, "資料格式不對"); }
  // 一定要是 {…}：送 null、陣列、數字進來，後面讀欄位時會整個壞掉（壞資料測試找到的）
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new AppError(40000, "資料格式不對");
  return v;
}

/** 補登的時間：這個家的當地時間「2026-12-24 21:30」；沒給就是現在 */
const whenOf = (h: { tz: string }, s: unknown): number | undefined => {
  if (s == null || s === "") return undefined;
  const m = typeof s === "string" ? s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/) : null;
  if (!m) throw new AppError(51201, "日期格式不對（一次最多 62 天）");
  return epoch(h.tz, +m[1], +m[2], +m[3], +m[4], +m[5]);
};
/** 解散以後還能做的事：評分、回應、投票、付款、換代收人、通知設定 */
const AFTER_END = /^\/(done\/\d+\/(rate|with)|jobs\/\d+\/.*|messes\/\d+\/(vote|dispute)|collector|push.*|payments.*|advance.*|proposals\/\d+\/(vote|block)|finish|link|invite|views.*)$/;

const id = (s: string | undefined) => {
  const n = Number(s);
  if (!Number.isInteger(n) || n <= 0) throw new AppError(40001, "編號不對");
  return n;
};

export async function handle(req: Request, env: Env, now = nowSec()): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const method = req.method;
  const db = new Db(env.DB);
  const lang = langOf(req);
  let newHouses = 0;
  try {
    // ------------------------------------------------ 不屬於某個家的
    if (path === "/api/usage" && method === "GET") return json(await H.usage(db, env, now));
    if (path === "/api/houses" && method === "POST") {
      await H.checkCreateAllowed(db, env, req.headers.get("cf-connecting-ip") ?? "local", now);
      const r = await H.createHouse(db, await body(req), now);
      newHouses = 1;
      return json(r, 201);
    }
    if (path === "/api/import" && method === "POST") {
      await H.checkCreateAllowed(db, env, req.headers.get("cf-connecting-ip") ?? "local", now);
      const { token } = await H.importHouse(db, await body(req, 3_000_000), now), r = { token };
      newHouses = 1;
      return json(r, 201);
    }
    // 一鍵試玩：一個已經住了四個人、記了一個多月的家，7 天後自動刪
    if (path === "/api/demo" && method === "POST") {
      const b = await body(req);
      await H.checkCreateAllowed(db, env, req.headers.get("cf-connecting-ip") ?? "local", now);
      await H.checkDemoAllowed(db, env, now);
      const r = await createDemo(db, b.lang === "en" ? "en" : "zh", now);
      newHouses = 1;
      return json(r, 201);
    }

    // ------------------------------------------------ /api/h/<token>/...
    const m = path.match(/^\/api\/h\/([A-Za-z0-9_-]+)(\/.*)?$/);
    if (!m) return json({ error: localize("找不到這個網址", lang) }, 404);
    const h = await H.houseByToken(db, m[1]);
    const rest = m[2] ?? "";
    const seg = rest.split("/").filter(Boolean);
    await H.touch(db, h, now);
    const ok = { ok: true };

    if (method === "GET") {
      if (rest === "/me") {
        const r = await A.me(db, h, req, now);
        // 自己評過、還沒公布的紀錄（只給本人看，網頁用來顯示「你評過了」）
        const mid = (r.body as any).member?.member_id;
        if (mid) {
          const mine = await db.all<{ done_id: number; level: number; comment: string | null }>(
            `SELECT r.done_id, r.level, r.comment FROM chore_rating r JOIN chore_done d ON d.done_id = r.done_id
             WHERE r.rater_id = ? AND d.status = 'pending'`, mid);
          (r.body as any).rated_pending = mine.map((x) => x.done_id);
          (r.body as any).my_ratings = mine;   // 公布前可以改，網頁要顯示「你評了幾成」
          const jm = await J.mine(db, h as any, mid);   // 第二層：自己的報價、投了哪邊
          (r.body as any).my_quotes = jm.quotes;
          (r.body as any).my_votes = jm.votes;
          const mm = await M.mine(db, h as any, mid);   // 髒亂：自己填的量、對「不是我」的意見
          (r.body as any).my_mess_votes = mm.votes;
          (r.body as any).my_mess_clears = mm.clears;
          // 本人帶著代碼打開 App = 看到了，48 小時從這裡起算
          if (req.headers.get("x-member-code")) {
            const ds = await A.deviceStmts(db, h, req, mid, now);
            await U.seen(db, h as any, mid, now);
            if (ds.length) await db.batch(ds);
          }
        }
        if (!mid) (r.body as any).pending = await G.pendingOf(db, h, req.headers.get("x-member-code"), now);   // 還在等大家同意的人看進度
        return withCookie(json(r.body), r.cookie);
      }
      if (rest === "/manifest.webmanifest") return H.manifest(h);
      if (rest === "/overview") {
        const v = await A.viewer(db, h, req, now);
        if (v.level === "none") {
          if (h.via) throw new AppError(51014, "這條連結已經換過了，請跟室友要新的", 410);
          const st = await A.strangerStmt(db, h, req, now);
          if (st) await db.batch([st]);
          return json(await H.door(db, h, now));
        }
        // 時間到了的提案先生效、搬走的家主先換人，才結算、算畫面（一樣分兩次請求做）
        if (await G.due(db, h, now)) return json({ again: true });
        // 一期剛結束：這次先結算一期，網頁再問一次才算畫面（兩件事擠在同一次會超過 D1 免費方案的 50 個查詢）
        const rows = await B.periodRows(db, h as any);
        if (B.settleDue(rows, h as any, now)) {
          await R.finalizeDue(db, h, now);
          await B.ensure(db, h as any, now, 1, rows);
          return json({ again: true });
        }
        if (v.level === "guest") return json(await H.rules(db, h, now, rows));
        const all = await H.overview(db, h, now, env, rows, v.me!.member_id);
        return json(v.level === "former" ? H.leaver(all, v.me!.member_id) : { view: "member", ...all });
      }
      if (rest === "/export") {
        await A.requireViewer(db, h, req, now);
        const data = await H.exportHouse(db, h, now);
        return new Response(JSON.stringify(data), {
          headers: {
            "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
            "content-disposition": `attachment; filename="roommate-rent-${new Date(now * 1000).toISOString().slice(0, 10)}.json"`,
          },
        });
      }
    }

    // 照片：室友才能看（<img> 帶不了 header，認登入的 cookie）
    if (method === "GET" && ((seg[0] === "photos" && seg.length >= 2) || seg[2] === "photos")) await A.requireViewer(db, h, req, now);
    if (method === "GET" && seg[0] === "photos" && seg.length >= 2) {
      const img = await P.image(db, h, id(seg[1]), seg[2] === "thumb" ? "thumb" : "full");
      return new Response(img, { headers: { "content-type": "image/jpeg", "cache-control": "private, max-age=31536000, immutable",
        "x-content-type-options": "nosniff" } });
    }
    if (method === "GET" && seg[0] === "done" && seg[2] === "photos" && seg.length >= 4) {
      const img = await P.choreImage(db, h, id(seg[1]), id(seg[3]), seg[4] === "thumb" ? "thumb" : "full");
      return new Response(img, { headers: { "content-type": "image/jpeg", "cache-control": "private, max-age=31536000, immutable",
        "x-content-type-options": "nosniff" } });
    }
    if (method === "GET" && seg[0] === "messes" && seg[2] === "photos" && seg.length >= 4) {
      const img = await M.image(db, h as any, id(seg[1]), id(seg[3]), seg[4] === "thumb" ? "thumb" : "full");
      return new Response(img, { headers: { "content-type": "image/jpeg", "cache-control": "private, max-age=31536000, immutable",
        "x-content-type-options": "nosniff" } });
    }
    // 髒亂：回報、補拍、收好都要附照片（multipart）
    if (method === "POST" && seg[0] === "messes" && (rest === "/messes" || seg[2] === "raise" || seg[2] === "clean")) {
      const me = await A.requireMember(db, h, req, now);
      const f = await P.readMessForm(req);
      P.noUpload(env, f.photos);
      await P.siteRoom(db, env, f.photos.reduce((n, x) => n + x.full.length, 0));
      const need = P.photosOn(env);
      if (rest === "/messes") return json(await M.report(db, h as any, me, f, now, need), 201);
      if (seg[2] === "raise") return json(await M.raise(db, h as any, me, id(seg[1]), f, now, need));
      return json(await M.clean(db, h as any, me, id(seg[1]), f.photos, now, need));
    }
    // 登記家事附照片：multipart 表單（沒有照片的也可以用 JSON）
    if (method === "POST" && seg[0] === "chores" && seg[2] === "done" && (req.headers.get("content-type") ?? "").startsWith("multipart/")) {
      const me = await A.requireMember(db, h, req, now);
      const f0 = await P.readDoneForm(req), f = { ...f0, doneAt: whenOf(h, f0.doneAt), noPhotos: !P.photosOn(env) };
      P.noUpload(env, f.photos);
      await P.siteRoom(db, env, f.photos.reduce((n, x) => n + x.full.length, 0));
      return json(await withLedgerPoints(db, h, now, await R.completeChore(db, h, id(seg[1]), me.member_id, now, f)));
    }
    if (method === "POST" && rest === "/photos") {
      const me = await A.requireMember(db, h, req, now);
      return json(await P.upload(db, h, me, req, env, now), 201);
    }

    // 登入表單：一般的 HTML 表單送出（不是 fetch），手機的密碼管理員才會問「要不要存起來」、下次才會自動填入。
    // 成功設 cookie、回到這個家；失敗也回到這個家，網址帶著錯誤碼讓網頁顯示
    if (method === "POST" && rest === "/login-form") {
      const back = `/h/${h.token}`;
      try {
        await H.checkRate(db, env, `login|${req.headers.get("cf-connecting-ip") ?? "local"}`, now, 30);
        const form = new URLSearchParams(await textOf(req, 2_000));
        const r = await A.login(db, h, { code: form.get("password") }, now);
        return redirect(`${back}?login=ok`, A.loginCookie(h, req, r.code));
      } catch (e) {
        if (e instanceof AppError) return redirect(`${back}?login=${e.code}`, null);
        throw e;
      }
    }

    if (method === "POST") {
      const b = await body(req);
      // ---------- 不用登入：登入、第一次領代碼、申請加入、忘記代碼、撤回自己的申請
      if (rest === "/login") {
        await H.checkRate(db, env, `login|${req.headers.get("cf-connecting-ip") ?? "local"}`, now, 30);
        return json(await A.login(db, h, b, now));
      }
      if (rest === "/logout") return withCookie(json(ok), A.logoutCookie(h, req));
      if (rest === "/claim") {
        await H.checkRate(db, env, `claim|${req.headers.get("cf-connecting-ip") ?? "local"}`, now, 30);
        return json(await A.claim(db, h, req, b, now));
      }
      if (rest === "/ask-view") {
        await H.checkRate(db, env, `view|${req.headers.get("cf-connecting-ip") ?? "local"}`, now, 10);
        return json(await A.askView(db, h, b, now), 201);
      }
      if (rest === "/join") {
        await H.checkRate(db, env, `join|${req.headers.get("cf-connecting-ip") ?? "local"}`, now, 10);
        if (!await A.hasGrant(db, h, req, now)) throw new AppError(51013, "要先看過這個家的規則：請室友邀請你，或讓你看", 401);
        return json(await G.requestJoin(db, h, b, now), 201);
      }
      if (rest === "/reset-code") {
        await H.checkRate(db, env, `reset|${req.headers.get("cf-connecting-ip") ?? "local"}`, now, 10);
        return json(await G.requestReset(db, h, b, now), 201);
      }
      if (seg[0] === "proposals" && seg[2] === "withdraw") {
        await G.withdraw(db, h, req, await A.whoIs(db, h, req), id(seg[1]), now);
        return json(ok);
      }

      // ---------- 付款：本人（搬走了也可以）或代收人
      if ((seg[0] === "bills" && seg[3] === "pay") || (seg[0] === "final" && seg[2] === "pay") || seg[0] === "payments") {
        const who = await A.whoIs(db, h, req);
        if (!who) throw new AppError(51001, "要先輸入你的個人代碼", 401);
        if (seg[0] === "bills") return json(await Y.pay(db, h as any, who, id(seg[1]), id(seg[2]), b, now));
        if (seg[0] === "final") return json(await Y.pay(db, h as any, who, null, id(seg[1]), b, now));
        if (seg[2] === "confirm") return json(await Y.confirm(db, h as any, who, id(seg[1]), now));
        if (seg[2] === "undo") return json(await Y.undo(db, h as any, who, id(seg[1]), now));
      }

      // ---------- 以下都要是這個家還住著的室友
      const me = await A.requireMember(db, h, req, now);
      if ((h as any).dissolve_on && (h as any).dissolve_on <= dayOf(h.tz, now) && !AFTER_END.test(rest)) throw new AppError(50850, "這個家已經解散了，只剩結清");
      if (rest === "/invite") return json(await A.invite(db, h, me, now), 201);
      if (rest === "/link") return json(await A.changeLink(db, h, me, now));
      if (seg[0] === "views" && seg.length === 2) { await A.answerView(db, h, me, id(seg[1]), b.allow === true, now); return json(ok); }
      if (seg[0] === "advance" && seg.length === 2) return json(await Y.advance(db, h as any, me, id(seg[1]), b, now));
      if (seg[0] === "advance" && seg[2] === "back") return json(await Y.payBack(db, h as any, me, id(seg[1]), id(seg[3]), b, now));
      if (rest === "/push") return json(await W.subscribe(db, me, b, lang, (req.headers.get("x-forwarded-proto") === "https" ? url.origin.replace(/^http:/, "https:") : url.origin), now));
      if (rest === "/push/off") return json(await W.unsubscribe(db, me, b));
      if (rest === "/finish") {   // 解散、都結清了：刪掉（解散時每個人都同意過了）
        if (!(h as any).dissolve_on || (h as any).dissolve_on > dayOf(h.tz, now) || (await H.stillOpen(db, h, now))) throw new AppError(50853, "還沒有全部結清，不能刪");
        await db.batch([H.markDeleted(db, h.house_id)]);
        return json({ ok: true, deleted: true });
      }
      if (seg[0] === "done" && seg[2] === "undo") return json(await R.undoChore(db, h, id(seg[1]), me.member_id, now));
      if (seg[0] === "proposals" && seg[2] === "block") { await G.block(db, h, me, id(seg[1]), now); return json(ok); }
      if (seg[0] === "chores" && seg[2] === "done")
        return json(await withLedgerPoints(db, h, now, await R.completeChore(db, h, id(seg[1]), me.member_id, now,
          { doneAt: whenOf(h, b.done_at), outsourced: !!b.is_outsourced, note: b.note ?? null, qty: b.qty, forIds: b.for ?? null,
            minutes: b.minutes, difficulty: b.difficulty, reluctance: b.reluctance, quote: b.quote, messes: b.messes,
            withIds: b.with, noPhotos: !P.photosOn(env) })));
      if (seg[0] === "done" && seg[2] === "with") return json(await R.answerWith(db, h, id(seg[1]), me.member_id, b.yes === true, now));
      if (seg[0] === "messes" && seg[2] === "reserve") return json(await M.reserve(db, h as any, me, id(seg[1]), b.at, now));
      if (seg[0] === "messes" && seg[2] === "vote") return json(await M.vote(db, h as any, me, id(seg[1]), b, now));
      if (seg[0] === "messes" && seg[2] === "dispute") return json(await M.dispute(db, h as any, me, id(seg[1]), now));
      if (seg[0] === "members" && seg[2] === "notes") return json(await U.leaveNote(db, h as any, me, id(seg[1]), b.body, now), 201);
      // 第二層：清單外的事、回應、投票、撤回
      if (rest === "/jobs")
        return json(await J.createJob(db, h as any, me, { title: b.title, done_at: whenOf(h, b.done_at) ?? now, minutes: b.minutes, difficulty: b.difficulty,
          reluctance: b.reluctance, for: b.for, quote: b.quote, note: b.note ?? null }, now), 201);
      if (seg[0] === "jobs" && seg[2] === "lines" && seg[4] === "respond")
        return json(await J.respond(db, h as any, me, id(seg[1]), id(seg[3]), b, now));
      if (seg[0] === "jobs" && seg[2] === "lines" && seg[4] === "vote")
        return json(await J.vote(db, h as any, me, id(seg[1]), id(seg[3]), b.side, now));
      if (seg[0] === "jobs" && seg[2] === "withdraw") return json(await J.withdraw(db, h as any, me, id(seg[1]), now));
      if (seg[0] === "done" && seg[2] === "rate")
        return json(await R.rateChore(db, h, id(seg[1]), me.member_id, Number(b.level), b.comment ?? null, now));
      if (rest === "/presence")
        return json(await R.recordPresence(db, h, me.member_id, b.place, b.direction, b.source ?? "button", now));
      if (rest === "/absence") return json(await U.setAbsence(db, h as any, me, b, now));
      if (rest === "/guests") return json(await U.addGuest(db, h as any, me, b, now), 201);
      if (rest === "/guest-rules") return json(await U.setGuestRule(db, h as any, me, b, now));
      if (rest === "/move-out") return json(await U.announceMoveOut(db, h as any, me, b, now));
      if (rest === "/collector") return json(await U.handOverCollector(db, h as any, me, b, now));
      if (rest === "/proposals") return json(await G.proposeSettings(db, h, me, b, now), 201);
      if (seg[0] === "proposals" && seg[2] === "vote") return json(await G.vote(db, h, me, id(seg[1]), !!b.approve, now));
      if (rest === "/owner") return json(await G.proposeOwner(db, h, me, b, now), 201);
    }

    if (method === "DELETE" && seg[0] === "done" && seg[2] === "rate") {
      const me = await A.requireMember(db, h, req, now);
      await R.withdrawRating(db, h, id(seg[1]), me.member_id, now);
      return json(ok);
    }
    if (method === "DELETE" && seg[0] === "guests" && seg.length === 2) {
      const me = await A.requireMember(db, h, req, now);
      return json(await U.removeGuest(db, h as any, me, id(seg[1]), now));
    }
    if (method === "DELETE" && seg[0] === "photos" && seg.length === 2) {
      const me = await A.requireMember(db, h, req, now);
      await P.remove(db, h, me, id(seg[1]), now);
      return json(ok);
    }
    return json({ error: localize("找不到這個網址", lang) }, 404);
  } catch (e) {
    if (e instanceof AppError) return json({ error: localize(e.message, lang), code: e.code }, e.status);
    // Cloudflare 免費方案一天能讀 500 萬列、寫 10 萬列，用完以後查詢會直接失敗，到 UTC 0 點才恢復
    if (/free tier daily|daily row (read|write) limit/i.test(String((e as any)?.message) + String((e as any)?.cause?.message ?? "")))
      return json({ error: localize("這個網站今天的免費用量用完了，資料都還在。台灣時間早上 8 點後就能再用", lang), code: 42905 }, 503);
    console.error(e);
    return json({ error: localize("伺服器出了點問題，請稍後再試", lang) }, 500);
  } finally {
    await db.flushUsage(now, newHouses);
  }
}

/**
 * 排程（每 15 分鐘）：
 *   1. 隱私：原始進出紀錄超過 7 天的算成每日時數後刪掉（每次最多 8 個家）
 *   2. 評分期過了的定分；一期結束了的結算、開下一期的帳單（每次一個家）——沒人打開的家也照時間走
 *      沒人反對、等待期過了的提案生效；手機通知送出去
 *   3. 大家同意刪除的家（那一刻起就打不開了）、試玩的家滿 7 天、試用站 TRIAL_DAYS 天沒人打開的家整個刪掉（一次最多 20 個，查詢數跟刪一個一樣）
 *   4. 清掉舊的次數限制、用量紀錄
 * D1 免費方案一次最多 50 個查詢：budget 用完就停，沒做完的下次再做；每次從不同的一項開始，每一項都輪得到。
 */
export async function cron(env: Env, now = nowSec(), budget = Infinity) {
  const db = new Db(env.DB);
  const room = (need: number) => db.queries + need <= budget;
  const utcToday = new Date(now * 1000).toISOString().slice(0, 10);
  const parts: (() => Promise<void>)[] = [
    async () => {   // 刪家：最多 48 個查詢，一定要排第一才夠
      if (!room(48)) return;
      const days = Number(env.TRIAL_DAYS || 0);
      const old = await db.all<{ house_id: number }>(
        `SELECT house_id FROM house WHERE deleting = 1 OR demo_at < ? OR (? > 0 AND last_active_at < ?) ORDER BY deleting DESC, last_active_at LIMIT 20`,
        now - H.DEMO_DAYS * 86400, days, now - days * 86400);
      if (old.length) await db.batch(H.deleteStatements(db, old.map((x) => x.house_id)));
    },
    async () => {
      if (!room(9)) return;
      const due = await db.all<R.House>(
        `SELECT DISTINCT h.* FROM house h JOIN chore_type c ON c.house_id = h.house_id JOIN chore_done d ON d.chore_type_id = c.chore_type_id
         WHERE h.deleting = 0 AND d.status = 'pending' AND COALESCE(d.recorded_at, d.done_at) <= ? LIMIT 3`, now - R.RATE_WINDOW);
      for (const h of due) await R.finalizeDue(db, h, now);
    },
    async () => {
      if (!room(48)) return;
      // 每個家的時區不同：等全世界都過了那一天才由排程結算（有人打開網頁的話，照自己的時區當下就結算）
      const ended = await db.first<B.HouseRow>(`SELECT h.* FROM house h JOIN period p ON p.house_id = h.house_id
        WHERE h.deleting = 0 AND p.settled_at IS NULL AND p.end_day <= date(?, 'unixepoch', '-12 hours') LIMIT 1`, now);
      if (!ended) return;
      if (await G.due(db, ended, now, 1)) return;   // 這一期第一天要生效的改動先生效，下一次再結算
      await R.finalizeDue(db, ended, now);   // 過了評分期的先定分，才併得進這次
      await B.ensure(db, ended, now, 1);
    },
    async () => {   // 時間到了的提案（沒人反對的、等待期過了的）：一次可能要寫三十句，一輪做一個家
      if (!room(48)) return;
      const x = await db.first<R.House>(`SELECT DISTINCT h.* FROM house h JOIN proposal p ON p.house_id = h.house_id
        WHERE h.deleting = 0 AND p.status = 'open' AND (p.apply_at <= ? OR (p.apply_at IS NULL AND p.created_at <= ?)) ORDER BY RANDOM() LIMIT 1`, now, now - 7 * 86400);
      if (x) await G.due(db, x, now, 1);
    },
    async () => { if (room(6)) await W.send(db, now, () => room(3)); },   // 手機通知
    async () => {
      if (!room(8)) return;
      const houses = await db.all<R.House>(
        `SELECT * FROM house WHERE deleting = 0 AND (presence_purged_before IS NULL OR presence_purged_before < ?)
         ORDER BY COALESCE(presence_purged_before, '') LIMIT 8`, addDays(utcToday, -8));
      for (const h of houses) if (room(7)) await R.purgePresence(db, h, now);
    },
    async () => {
      if (!room(5)) return;
      await db.batch([
        N.purge(db, now),   // 通知、過期的邀請、陌生人打開連結的紀錄：留 7 天
        db.prep(`DELETE FROM view_grant WHERE COALESCE(expires_at, created_at + 604800) < ?`, now - 7 * 86400),
        db.prep(`DELETE FROM rate_limit WHERE window < ?`, Math.floor(now / 3600) - 48),
        db.prep(`DELETE FROM usage_day WHERE day < ?`, addDays(utcToday, -90)),
      ]);
    },
  ];
  try {
    const from = Math.floor(now / 900) % parts.length;
    for (let i = 0; i < parts.length; i++) await parts[(from + i) % parts.length]();
  } finally {
    await db.flushUsage(now);
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (new URL(req.url).pathname.startsWith("/api/")) return handle(req, env);
    return env.ASSETS ? env.ASSETS.fetch(req) : new Response("Not found", { status: 404 });
  },
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(cron(env, Math.floor(event.scheduledTime / 1000), 49));
  },
} satisfies ExportedHandler<Env>;

/** 週期型家事登記後回給網頁的分數用每天的帳算（跟畫面上一致）；按次型照原本的分數 */
async function withLedgerPoints<T extends { done_id: number; points: number; job_id?: number | null; minutes?: number }>(db: Db, h: any, now: number, r: T): Promise<T> {
  if (!h.ledger_from || r.minutes != null) return r;   // 按次型的分數就是拉桿算的
  const snap = await B.snapshot(db, h, now);
  const p = snap.recPoints.get(r.done_id);
  return p == null ? r : { ...r, points: Math.round(p * 1e4) / 1e4 };
}
