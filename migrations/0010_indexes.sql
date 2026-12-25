-- 打開一次網頁要讀的列數不能隨著住得越久越多（Cloudflare 免費方案一天能讀 500 萬列，畫面開著每 30 秒會更新一次）。
-- 這些都是部分索引：只收「還沒處理完」的那幾列，處理完就不佔空間。
CREATE INDEX ix_done_open    ON chore_done(chore_type_id) WHERE settled_in IS NULL;
CREATE INDEX ix_done_pending ON chore_done(chore_type_id, done_at) WHERE status = 'pending';
CREATE INDEX ix_job_chore    ON job(chore_type_id, done_at) WHERE chore_type_id IS NOT NULL;
CREATE INDEX ix_line_due     ON job_line(deadline) WHERE state IN ('open', 'talk', 'vote');
CREATE INDEX ix_line_wait    ON job_line(wait_id) WHERE wait_id IS NOT NULL;
CREATE INDEX ix_line_open    ON job_line(payer_id) WHERE settled_in IS NULL;
CREATE INDEX ix_offer_quote  ON job_offer(by_id) WHERE quote IS NOT NULL;
CREATE INDEX ix_vote_voter   ON job_vote(voter_id);
CREATE INDEX ix_job_done     ON job(done_id) WHERE done_id IS NOT NULL;
-- 每 15 分鐘的排程：不管整站有幾個家，只看到期的
CREATE INDEX ix_period_open  ON period(end_day) WHERE settled_at IS NULL;
CREATE INDEX ix_proposal_open ON proposal(created_at) WHERE status = 'open';
CREATE INDEX ix_notice_at    ON notice(at);
