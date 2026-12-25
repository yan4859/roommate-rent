-- 被室友扣掉的分數，同一個人再登記時，要有人評過才拿得到（不然連登兩筆、撤回重登，就能把扣掉的分數拿回來）。
-- rated：這筆定分時有沒有人評過。以前定分的都當成評過，算過的結果不變。
ALTER TABLE chore_done ADD COLUMN rated INTEGER NOT NULL DEFAULT 0;
UPDATE chore_done SET rated = 1 WHERE status <> 'pending';
-- undone_at：已經有人評過才撤回的。留著紀錄、0 分，不能當成沒登記過。
ALTER TABLE chore_done ADD COLUMN undone_at INTEGER NULL;
CREATE INDEX ix_done_cut ON chore_done(chore_type_id, member_id, done_at) WHERE factor < 1;
