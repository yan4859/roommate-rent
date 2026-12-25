// 自己架的時候用：把 Node 內建的 SQLite（node:sqlite）包成跟 Cloudflare D1 一樣的用法，
// 這樣 src/ 裡的程式一行都不用改，Cloudflare 版和自己架的版本跑的是同一份規則、同一套觸發程序。
//
// 用到的 D1 功能只有：prepare().bind().all() / .run()、batch()（同一個交易）、meta 裡的讀寫列數。

import { DatabaseSync, type StatementSync } from "node:sqlite";
import { readdirSync, readFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

type Meta = { rows_read: number; rows_written: number; changes: number; last_row_id: number; duration: number };
type Result = { results: any[]; success: true; meta: Meta };

const toParam = (v: unknown) => {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  return v as any;
};

class Stmt {
  db: LocalD1; sql: string; params: unknown[];
  constructor(db: LocalD1, sql: string, params: unknown[] = []) { this.db = db; this.sql = sql; this.params = params; }
  bind(...params: unknown[]) { return new Stmt(this.db, this.sql, params); }
  async all<T = any>() { return this.db.exec1(this) as unknown as { results: T[]; success: true; meta: Meta }; }
  async run() { return this.db.exec1(this); }
  async first<T = any>(col?: string) {
    const r = this.db.exec1(this).results[0] ?? null;
    return (r && col ? r[col] : r) as T;
  }
  async raw() { return this.db.exec1(this).results.map((r) => Object.values(r)); }
}

export class LocalD1 {
  private db: DatabaseSync;
  private cache = new Map<string, StatementSync>();

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  }

  prepare(sql: string) { return new Stmt(this, sql); }

  private statement(sql: string) {
    let s = this.cache.get(sql);
    if (!s) { s = this.db.prepare(sql); this.cache.set(sql, s); }
    return s;
  }

  exec1(st: Stmt): Result {
    const s = this.statement(st.sql);
    const params = st.params.map(toParam);
    const t0 = performance.now();
    const results = s.columns().length ? (s.all(...params) as any[]) : (s.run(...params), []);
    const info = this.statement("SELECT changes() AS c, last_insert_rowid() AS id").get() as { c: number; id: number };
    const writes = /^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(st.sql) ? Number(info.c) : 0;
    return {
      results: results.map((r) => ({ ...r })), success: true,
      meta: { rows_read: results.length, rows_written: writes, changes: writes, last_row_id: Number(info.id),
              duration: performance.now() - t0 },
    };
  }

  /** 跟 D1 一樣：一批裡的句子在同一個交易，任何一句失敗就全部不算 */
  async batch(stmts: Stmt[]): Promise<Result[]> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = stmts.map((s) => this.exec1(s));
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  async exec(sql: string) { this.db.exec(sql); return { count: 1, duration: 0 }; }

  /** 照檔名順序套用還沒套用過的 migrations/*.sql（跟 wrangler d1 migrations apply 一樣） */
  migrate(dir: string): string[] {
    this.db.exec(`CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE,
                  applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    const done = new Set((this.db.prepare("SELECT name FROM d1_migrations").all() as { name: string }[]).map((r) => r.name));
    const applied: string[] = [];
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) {
      if (done.has(f)) continue;
      this.db.exec("BEGIN");
      try {
        this.db.exec(readFileSync(join(dir, f), "utf8"));
        this.db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(f);
        this.db.exec("COMMIT");
      } catch (e) { this.db.exec("ROLLBACK"); throw e; }
      applied.push(f);
    }
    return applied;
  }

  /** 備份：VACUUM INTO 會在不停機的情況下寫出一份完整、一致的資料檔 */
  backup(file: string) { this.db.prepare("VACUUM INTO ?").run(file); }

  /** 有沒有任何一個家：全空的資料庫不值得備份 */
  hasHomes(): boolean { return !!this.db.prepare("SELECT 1 FROM house LIMIT 1").get(); }

  /** 資料檔有沒有壞：開機時檢查一次 */
  check(): string { return String((this.db.prepare("PRAGMA quick_check").get() as any)?.quick_check ?? "?"); }

  close() { this.db.close(); }
}

/** 給 src/ 用：型別上當成 D1Database */
export const asD1 = (x: LocalD1) => x as unknown as D1Database;
