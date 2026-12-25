// 測試用的資料庫，兩種：預設用 Miniflare（跟 Cloudflare 一樣的 D1）；
// BACKEND=node 用自己架時的 node:sqlite，證明兩邊跑的是同一套規則。
import { readFileSync, readdirSync } from "node:fs";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { LocalD1, asD1 } from "../selfhost/d1.ts";

export const NODE = process.env.BACKEND === "node";
export const MIG = decodeURIComponent(new URL("../migrations/", import.meta.url).pathname);

export async function openDb(): Promise<{ d1: D1Database; close: () => Promise<void> }> {
  if (NODE) {
    const local = new LocalD1(":memory:");
    local.migrate(MIG);
    return { d1: asD1(local), close: async () => local.close() };
  }
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: "export default {}", d1Databases: ["DB"] }));
  const d1 = await mf.getD1Database("DB") as unknown as D1Database;
  // 照 wrangler 的方式套用 migration：一句一句執行（觸發程序的 BEGIN…END 裡也有分號）
  for (const file of readdirSync(MIG).filter((f) => f.endsWith(".sql")).sort()) {
    const lines = readFileSync(MIG + file, "utf8").split("\n");
    let buf = "", inTrigger = false;
    for (const raw of lines) {
      const line = raw.replace(/--.*$/, "");
      if (!line.trim()) continue;
      buf += line + "\n";
      if (/^\s*CREATE TRIGGER/i.test(line)) inTrigger = true;
      if ((inTrigger && /^\s*END;\s*$/i.test(line)) || (!inTrigger && /;\s*$/.test(line))) {
        await d1.prepare(buf).run();
        buf = ""; inTrigger = false;
      }
    }
  }
  return { d1, close: () => mf.dispose() };
}
