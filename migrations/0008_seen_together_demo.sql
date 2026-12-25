-- 0008：看到才開始倒數、幾個人一起做、一鍵試玩的家

-- 交易：現在輪到誰回應、他什麼時候打開 App 看到的。
-- 期限先給 7 天；他打開 App 看到之後，最多再等 48 小時。
ALTER TABLE job_line ADD COLUMN wait_id INTEGER NULL REFERENCES member(member_id);
ALTER TABLE job_line ADD COLUMN seen_at INTEGER NULL;
-- 已經在談的照舊（期限不變）：當成已經看到了
UPDATE job_line SET seen_at = (SELECT created_at FROM job WHERE job.job_id = job_line.job_id) WHERE state IN ('open', 'talk');
UPDATE job_line SET wait_id = CASE WHEN state = 'open' THEN payer_id
    WHEN (SELECT o.side FROM job_offer o WHERE o.job_id = job_line.job_id AND (o.payer_id IS NULL OR o.payer_id = job_line.payer_id)
          ORDER BY o.at DESC, o.offer_id DESC LIMIT 1) = 'doer' THEN payer_id
    ELSE (SELECT doer_id FROM job WHERE job.job_id = job_line.job_id) END
  WHERE state IN ('open', 'talk');

-- 髒亂：被勾到的人什麼時候看到的；全部看到後投票最多再 48 小時
ALTER TABLE mess_causer ADD COLUMN seen_at INTEGER NULL;
UPDATE mess_causer SET seen_at = (SELECT reported_at FROM mess WHERE mess.mess_id = mess_causer.mess_id);
-- 沒填的人不算了：回報的人估的量改成他自己的那一票（投票還沒結束的補上）
INSERT INTO mess_vote (mess_id, voter_id, k, at)
  SELECT m.mess_id, m.reporter_id, m.k, m.reported_at FROM mess m
  WHERE m.vote_deadline IS NOT NULL AND NOT EXISTS (SELECT 1 FROM mess_vote v WHERE v.mess_id = m.mess_id AND v.voter_id = m.reporter_id);

-- 幾個人一起做：登記的人加上誰，被加的人自己確認；確認了才平分
CREATE TABLE chore_done_with (
    done_id    INTEGER NOT NULL REFERENCES chore_done(done_id),
    member_id  INTEGER NOT NULL REFERENCES member(member_id),
    state      TEXT    NOT NULL DEFAULT 'asked' CHECK (state IN ('asked', 'yes', 'no')),
    at         INTEGER NOT NULL,
    PRIMARY KEY (done_id, member_id)
);

-- 結算過的紀錄不能再改誰一起做
CREATE TRIGGER trg_with_locked BEFORE UPDATE ON chore_done_with
WHEN (SELECT settled_in FROM chore_done WHERE done_id = NEW.done_id) IS NOT NULL
BEGIN
    SELECT RAISE(ABORT, 'E50123:這筆已經結算過了，不能再改');
END;

-- 一鍵試玩的家：什麼時候產生的（7 天後自動刪）；一般的家是 NULL
ALTER TABLE house ADD COLUMN demo_at INTEGER NULL;
CREATE INDEX ix_house_demo ON house(demo_at) WHERE demo_at IS NOT NULL;
