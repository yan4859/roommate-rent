-- 0009：補設計漏洞（docs/設計訪談.md）
--
-- 1. 誰看得到：只有連結的人看家名和人數；邀請／請人開放 7 天；連結可以換；陌生人打開、代碼在新裝置用，都留通知
-- 2. 改設定：過半，或看到後 7 天沒人反對；換代碼、失聯要等幾天，本人能擋
-- 3. 錢：付的人和收的人各按一次；有人沒繳時其他人可以先墊；不加入的人；結算過的期不再重算
-- 4. 手機網頁通知
--
-- 新的表都用 ON DELETE CASCADE：刪一個家的查詢數不變（D1 免費方案一次請求最多 50 個）

------------------------------------------------------------
-- 一、誰看得到
------------------------------------------------------------

-- 換過的舊連結：登入過的手機照常用，沒登入的人看到「這條連結已經換過了」
CREATE TABLE house_link (
    token       TEXT    PRIMARY KEY,
    house_id    INTEGER NOT NULL REFERENCES house(house_id) ON DELETE CASCADE,
    replaced_at INTEGER NOT NULL
);
CREATE INDEX ix_house_link ON house_link(house_id);

-- 還沒住進來的人能看規則：室友給的邀請，或他請人開放、任一位室友按同意。7 天到期
CREATE TABLE view_grant (
    grant_id   INTEGER PRIMARY KEY,
    house_id   INTEGER NOT NULL REFERENCES house(house_id) ON DELETE CASCADE,
    key_hash   TEXT    NOT NULL UNIQUE,
    name       TEXT    NULL CHECK (name IS NULL OR length(name) BETWEEN 1 AND 30),   -- 請人開放時自己寫的名字
    by_id      INTEGER NULL REFERENCES member(member_id) ON DELETE CASCADE,                             -- 誰開放的；NULL = 還在等
    created_at INTEGER NOT NULL,
    expires_at INTEGER NULL,
    denied_at  INTEGER NULL
);
CREATE INDEX ix_view_grant ON view_grant(house_id, created_at);

-- 哪些裝置用過這個人的代碼（只存隨機編號的雜湊和裝置種類）：新裝置出現時通知本人
CREATE TABLE member_device (
    member_id INTEGER NOT NULL REFERENCES member(member_id) ON DELETE CASCADE,
    device    TEXT    NOT NULL,
    label     TEXT    NOT NULL,
    first_at  INTEGER NOT NULL,
    PRIMARY KEY (member_id, device)
);

------------------------------------------------------------
-- 二、通知和最近發生的事
------------------------------------------------------------

CREATE TABLE notice (
    notice_id INTEGER PRIMARY KEY,
    house_id  INTEGER NOT NULL REFERENCES house(house_id) ON DELETE CASCADE,
    member_id INTEGER NULL REFERENCES member(member_id) ON DELETE CASCADE,     -- 給誰；NULL = 全家
    by_id     INTEGER NULL REFERENCES member(member_id) ON DELETE CASCADE,     -- 誰做的（不用通知他自己）
    kind      TEXT    NOT NULL,
    data      TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(data)),
    dedupe    TEXT    NULL,                                  -- 同一件事只記一次（例如同一台陌生裝置一天一次）
    at        INTEGER NOT NULL,
    pushed_at INTEGER NULL                                   -- 送過手機通知（或不用送）
);
CREATE INDEX ix_notice_house ON notice(house_id, at);
CREATE INDEX ix_notice_push ON notice(notice_id) WHERE pushed_at IS NULL;
CREATE UNIQUE INDEX uq_notice_dedupe ON notice(house_id, dedupe) WHERE dedupe IS NOT NULL;

-- 開了手機通知的裝置。三類可以分開關：身分、要你回應、知道就好
CREATE TABLE push_sub (
    sub_id     INTEGER PRIMARY KEY,
    member_id  INTEGER NOT NULL REFERENCES member(member_id) ON DELETE CASCADE,
    endpoint   TEXT    NOT NULL,
    p256dh     TEXT    NOT NULL,
    auth       TEXT    NOT NULL,
    lang       TEXT    NOT NULL DEFAULT 'zh',
    on_id      INTEGER NOT NULL DEFAULT 1,
    on_act     INTEGER NOT NULL DEFAULT 1,
    on_info    INTEGER NOT NULL DEFAULT 0,
    info_day   TEXT    NULL,                                 -- 「知道就好」一天最多一則：上次送的那天
    fails      INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE (member_id, endpoint)                             -- 同一支手機可以同時開好幾個家的通知
);

-- 這個網站自己的金鑰（送手機通知要簽名），第一次用到時自動產生，不用架站的人設定
CREATE TABLE app_secret (name TEXT PRIMARY KEY, value TEXT NOT NULL);

------------------------------------------------------------
-- 三、同意
------------------------------------------------------------

ALTER TABLE proposal ADD COLUMN apply_at INTEGER NULL;       -- 換代碼、失聯：同意夠了，等到這個時間才生效（這之前本人能擋）
-- 已經通過、在等生效日的，不擋住下一個改設定的提案
DROP INDEX uq_proposal_one_settings;
CREATE UNIQUE INDEX uq_proposal_one_settings ON proposal(house_id)
    WHERE kind = 'settings' AND status = 'open' AND apply_at IS NULL AND json_extract(payload, '$.scope') IS NULL;
CREATE TABLE proposal_seen (
    proposal_id INTEGER NOT NULL REFERENCES proposal(proposal_id) ON DELETE CASCADE,
    member_id   INTEGER NOT NULL REFERENCES member(member_id) ON DELETE CASCADE,
    seen_at     INTEGER NOT NULL,
    PRIMARY KEY (proposal_id, member_id)
);
-- 結束以前可以改票（反對的人談過以後可以改成同意）
DROP TRIGGER trg_vote_no_update;
CREATE TRIGGER trg_vote_edit_open BEFORE UPDATE ON proposal_vote
WHEN (SELECT status FROM proposal WHERE proposal_id = NEW.proposal_id) <> 'open'
BEGIN
    SELECT RAISE(ABORT, 'E50801:這件事已經結束了');
END;

-- 過半通過、但他反對或還沒看到的改動：看到後 7 天內告知搬走，通知期天數和房間租金照舊的算
CREATE TABLE rule_guard (
    proposal_id INTEGER NOT NULL REFERENCES proposal(proposal_id) ON DELETE CASCADE,
    member_id   INTEGER NOT NULL REFERENCES member(member_id) ON DELETE CASCADE,
    until       INTEGER NULL,                                -- NULL = 他還沒看到
    notice_days INTEGER NULL,
    rent        INTEGER NULL,
    rent_from   TEXT    NULL,
    PRIMARY KEY (proposal_id, member_id)
);
ALTER TABLE member ADD COLUMN fixed_rent INTEGER NULL;       -- 用了上面那條：從 fixed_from 起，他的房間照這個租金算
ALTER TABLE member ADD COLUMN fixed_from TEXT NULL;

-- 家主搬走不用先找到人接：搬走那天自動轉給住最久的人
DROP TRIGGER trg_owner_move_out;

------------------------------------------------------------
-- 四、錢
------------------------------------------------------------

-- 每一筆現金：付的人按「我付了」、收的人按「收到了」。改回來是蓋上 voided_at，紀錄留著
CREATE TABLE payment (
    payment_id   INTEGER PRIMARY KEY,
    house_id     INTEGER NOT NULL REFERENCES house(house_id) ON DELETE CASCADE,
    period_id    INTEGER NOT NULL REFERENCES period(period_id) ON DELETE CASCADE,
    member_id    INTEGER NOT NULL REFERENCES member(member_id) ON DELETE CASCADE,   -- 跟代收人之間的錢，另一邊一定是代收人
    kind         TEXT    NOT NULL CHECK (kind IN ('bill', 'advance', 'back')),
    amount       INTEGER NOT NULL CHECK (amount <> 0),            -- 正 = 他付給代收人；負 = 代收人付給他
    method       TEXT    NOT NULL DEFAULT 'transfer' CHECK (method IN ('transfer', 'cash', 'treat')),
    claimed_at   INTEGER NULL,
    claimed_by   INTEGER NULL REFERENCES member(member_id) ON DELETE CASCADE,
    confirmed_at INTEGER NULL,
    confirmed_by INTEGER NULL REFERENCES member(member_id) ON DELETE CASCADE,
    voided_at    INTEGER NULL,
    voided_by    INTEGER NULL REFERENCES member(member_id) ON DELETE CASCADE,
    created_at   INTEGER NOT NULL
);
CREATE INDEX ix_payment_period ON payment(period_id, member_id);
CREATE INDEX ix_payment_house ON payment(house_id, created_at);
-- 以前標記過的：當成收到了
INSERT INTO payment (house_id, period_id, member_id, kind, amount, method, claimed_at, claimed_by, confirmed_at, confirmed_by, created_at)
SELECT p.house_id, b.period_id, b.member_id, 'bill', b.total, COALESCE(b.paid_method, 'transfer'), b.paid_at, b.marked_by, b.paid_at, b.marked_by, b.paid_at
FROM bill_line b JOIN period p ON p.period_id = b.period_id WHERE b.paid_at IS NOT NULL AND b.total <> 0;

-- 帳單金額：這一期還沒結束、也還沒有人付過的可以重算（有人補填入住日、這一期就改租金）；其他時候不能改
DROP TRIGGER trg_bill_amount_locked;
CREATE TRIGGER trg_bill_amount_locked BEFORE UPDATE ON bill_line
WHEN (NEW.base <> OLD.base OR NEW.layer1 <> OLD.layer1 OR NEW.layer2 <> OLD.layer2 OR NEW.mess <> OLD.mess
  OR NEW.trueup <> OLD.trueup OR NEW.refund <> OLD.refund OR NEW.total <> OLD.total)
  AND (OLD.paid_at IS NOT NULL
    OR NEW.layer1 <> OLD.layer1 OR NEW.layer2 <> OLD.layer2 OR NEW.mess <> OLD.mess OR NEW.trueup <> OLD.trueup OR NEW.refund <> OLD.refund
    OR EXISTS (SELECT 1 FROM period p WHERE p.period_id = OLD.period_id AND p.settled_at IS NOT NULL)
    OR EXISTS (SELECT 1 FROM payment y WHERE y.period_id = OLD.period_id AND y.member_id = OLD.member_id AND y.kind = 'bill' AND y.voided_at IS NULL))
BEGIN
    SELECT RAISE(ABORT, 'E50907:帳單金額是結算算出來的，不能改');
END;

-- 不加入的人住的房間：每月自己付多少（NULL = 一般的房間）
ALTER TABLE space ADD COLUMN outside INTEGER NULL CHECK (outside IS NULL OR outside >= 0);
ALTER TABLE space_rev ADD COLUMN outside INTEGER NULL;

-- 結算過的期不再重算：那期的每分價，和結算後還沒被拿走的分數（下一期從這裡接著算）
ALTER TABLE period ADD COLUMN price REAL NULL;
ALTER TABLE period ADD COLUMN carry TEXT NULL;

-- 沒看到的帳：分數超過這個數，要他本人按同意才成立（沉默不算）
ALTER TABLE job_line ADD COLUMN ask_over REAL NULL;

-- 家主只要是這個家的人（系統會在他搬走那天自動轉給別人）
DROP TRIGGER trg_house_owner;
CREATE TRIGGER trg_house_owner BEFORE UPDATE OF owner_id ON house
WHEN NEW.owner_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM member WHERE member_id = NEW.owner_id AND house_id = NEW.house_id)
BEGIN
    SELECT RAISE(ABORT, 'E50803:主人要是這個家的室友');
END;

-- 代收人搬走或失聯時自動換人：基金還在前一位手上，新的代收人按「已收到」才清掉
ALTER TABLE house ADD COLUMN fund_with INTEGER NULL;
-- 每個人都告知要搬走：最後一個人搬走那天自動解散（1 = 自動的；有人改變主意就取消）
ALTER TABLE house ADD COLUMN dissolve_auto INTEGER NOT NULL DEFAULT 0;
-- 改動生效了，這一期的帳單要跟著重算：留到下一次打開網頁做（同一次請求做完會超過 D1 免費方案的 50 個查詢）
ALTER TABLE house ADD COLUMN reissue INTEGER NOT NULL DEFAULT 0;
