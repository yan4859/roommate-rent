-- 評分在結果公布前可以改、可以撤回
-- 公布後（紀錄不是 pending）就鎖住。撤回在程式裡檢查：刪除整個家時也要刪評分，觸發程序擋不得

DROP TRIGGER IF EXISTS trg_rating_no_update;

CREATE TRIGGER trg_rating_edit_open BEFORE UPDATE ON chore_rating
WHEN (SELECT status FROM chore_done WHERE done_id = NEW.done_id) <> 'pending'
BEGIN
    SELECT RAISE(ABORT, 'E50206:評分期已經結束了');
END;
