// D1 的小包裝：記錄每次請求讀寫了幾列（試算站要知道離免費額度多遠），把觸發程序的錯誤轉成中文訊息。

export class AppError extends Error {
  code: number;
  status: number;
  constructor(code: number, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export const fail = (code: number, message: string, status = 400): never => {
  throw new AppError(code, message, status);
};

// 觸發程序用 RAISE(ABORT, 'E50905:這個月已經結算過了…') 丟錯誤
function translate(e: unknown): never {
  const msg = e instanceof Error ? e.message : String(e);
  const m = msg.match(/E(\d{5}):([^:\n]+)/);
  if (m) throw new AppError(Number(m[1]), m[2].trim());
  if (/UNIQUE constraint failed/i.test(msg)) {
    if (/settlement\.house_id/.test(msg)) throw new AppError(50004, "這個月已經結算過了");
    if (/uq_space_owner|space\.owner_id/.test(msg)) throw new AppError(50010, "一個人最多一間房");
    if (/proposal\.house_id/.test(msg)) throw new AppError(50805, "已經有一個設定改動在等大家同意，等它結束（或撤回）再送新的");
    if (/proposal_vote\./.test(msg)) throw new AppError(50806, "你已經表示過意見了");
    if (/member\.house_id, member\.name|member\.name/.test(msg)) throw new AppError(50829, "這個家已經有人叫這個名字了（退租的也算），換一個名字");
    throw new AppError(50011, "名稱重複了，換一個名字");
  }
  if (/CHECK constraint failed/i.test(msg)) throw new AppError(50012, "輸入的資料不合規則（例如數字要大於 0、名字太長）");
  if (/FOREIGN KEY constraint failed/i.test(msg)) throw new AppError(50013, "找不到對應的資料");
  throw e;
}

type Meta = { rows_read?: number; rows_written?: number };

export class Db {
  d1: D1Database;
  read = 0;
  queries = 0;   // 這次請求用了幾個查詢（D1 免費方案一次最多 50 個，batch 裡每句都算）
  written = 0;
  constructor(d1: D1Database) {
    this.d1 = d1;
  }

  private count(meta: Meta | undefined) {
    this.read += meta?.rows_read ?? 0;
    this.written += meta?.rows_written ?? 0;
  }

  prep(sql: string, ...params: unknown[]): D1PreparedStatement {
    this.queries++;
    return this.d1.prepare(sql).bind(...params.map((p) => (p === undefined ? null : typeof p === "boolean" ? (p ? 1 : 0) : p)));
  }

  async all<T = Record<string, any>>(sql: string, ...params: unknown[]): Promise<T[]> {
    try {
      const r = await this.prep(sql, ...params).all<T>();
      this.count(r.meta as Meta);
      return r.results;
    } catch (e) { return translate(e); }
  }

  async first<T = Record<string, any>>(sql: string, ...params: unknown[]): Promise<T | null> {
    const rows = await this.all<T>(sql, ...params);
    return rows[0] ?? null;
  }

  async run(sql: string, ...params: unknown[]): Promise<D1Result> {
    try {
      const r = await this.prep(sql, ...params).run();
      this.count(r.meta as Meta);
      return r;
    } catch (e) { return translate(e); }
  }

  /** 同一個交易：全做或全不做 */
  async batch(stmts: D1PreparedStatement[]): Promise<D1Result[]> {
    try {
      const rs = await this.d1.batch(stmts);
      for (const r of rs) this.count(r.meta as Meta);
      return rs;
    } catch (e) { return translate(e); }
  }

  /** 把這次請求的用量記進 usage_day（UTC 日期，跟 Cloudflare 額度重置的時間一樣） */
  async flushUsage(now: number, newHouses = 0) {
    if (!this.read && !this.written && !newHouses) return;
    const day = new Date(now * 1000).toISOString().slice(0, 10);
    try {
      await this.d1.prepare(
        `INSERT INTO usage_day (day, rows_read, rows_written, new_houses) VALUES (?, ?, ?, ?)
         ON CONFLICT(day) DO UPDATE SET rows_read = rows_read + excluded.rows_read,
           rows_written = rows_written + excluded.rows_written, new_houses = new_houses + excluded.new_houses`,
      ).bind(day, this.read, this.written + 1, newHouses).run();
    } catch { /* 記用量失敗不影響使用者的動作 */ }
  }
}
