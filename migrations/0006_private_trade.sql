-- 0006：第二層：按次型家事和清單外的私人交易。
-- 分數 = 三個拉桿（時間、難度、不想做）；錢 = 分數 × 私人每分價，由「為誰做」的人平分；
-- 每個付錢的人各一條，各自成立或還價；談不攏交給大家投票。

-- 一把尺：家事設定的拉桿改成時間、難度、不想做（「多髒」就當難度；「不想做」新增一欄，舊的「多累」照抄過來）
ALTER TABLE chore_type ADD COLUMN reluctance REAL NULL CHECK (reluctance IS NULL OR reluctance IN (1, 1.3, 1.6));
UPDATE chore_type SET reluctance = effort WHERE effort IS NOT NULL;

-- 私人每分價：NULL = 還在適應期（第一期）。第一期結算時算出建議價，7 天後定下來
ALTER TABLE house_rev ADD COLUMN private_price REAL NULL CHECK (private_price IS NULL OR private_price > 0);
ALTER TABLE house ADD COLUMN price_suggested REAL NULL;      -- 適應期結束時算出的建議價（期間內通過的提案會換掉它）
ALTER TABLE house ADD COLUMN price_fix_at INTEGER NULL;      -- 建議價這個時間定下來

CREATE TABLE job (
    job_id         INTEGER PRIMARY KEY,
    house_id       INTEGER NOT NULL REFERENCES house(house_id),
    doer_id        INTEGER NOT NULL REFERENCES member(member_id),
    chore_type_id  INTEGER NULL REFERENCES chore_type(chore_type_id),   -- NULL = 清單外的事
    done_id        INTEGER NULL REFERENCES chore_done(done_id),         -- 清單上的家事：對應的完成紀錄（照片、動態用）
    title          TEXT    NULL CHECK (title IS NULL OR length(title) BETWEEN 1 AND 60),
    day            TEXT    NOT NULL,                                     -- 做的那天（照那天的私人每分價）
    done_at        INTEGER NOT NULL,
    minutes        INTEGER NOT NULL CHECK (minutes > 0),
    difficulty     REAL    NOT NULL CHECK (difficulty IN (1, 1.3, 1.6)),
    reluctance     REAL    NOT NULL CHECK (reluctance IN (1, 1.3, 1.6)),
    points         REAL    NOT NULL CHECK (points > 0),                  -- 做的人登記的分數
    usual_points   REAL    NULL,                                         -- 登記當下這件家事平常的分數（中間值），比它高要標出來
    note           TEXT    NULL CHECK (note IS NULL OR length(note) <= 200),
    created_at     INTEGER NOT NULL,
    withdrawn_at   INTEGER NULL,
    CHECK ((chore_type_id IS NULL) = (title IS NOT NULL))
);
CREATE INDEX ix_job_house ON job(house_id, day);

-- 每個付錢的人一條
CREATE TABLE job_line (
    job_id        INTEGER NOT NULL REFERENCES job(job_id),
    payer_id      INTEGER NOT NULL REFERENCES member(member_id),
    share         REAL    NOT NULL CHECK (share > 0 AND share <= 1),     -- 他付整件事的幾分之幾
    state         TEXT    NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'talk', 'vote', 'done', 'withdrawn')),
    deadline      INTEGER NULL,          -- open／talk：這時候還沒人動就照最新的成立；vote：投票截止
    final_points  REAL    NULL,
    how           TEXT    NULL CHECK (how IS NULL OR how IN ('agree', 'silent', 'meet', 'vote')),
    decided_at    INTEGER NULL,
    settled_in    INTEGER NULL REFERENCES period(period_id),
    money         INTEGER NULL,          -- 結算時算出的錢（付錢的人付、做的人拿）
    PRIMARY KEY (job_id, payer_id)
);

-- 雙方喊過的分數（拉桿）。payer_id NULL = 做的人登記時那次，算在每一條上
CREATE TABLE job_offer (
    offer_id    INTEGER PRIMARY KEY,
    job_id      INTEGER NOT NULL REFERENCES job(job_id),
    payer_id    INTEGER NULL REFERENCES member(member_id),
    by_id       INTEGER NOT NULL REFERENCES member(member_id),
    side        TEXT    NOT NULL CHECK (side IN ('doer', 'payer')),
    minutes     INTEGER NOT NULL CHECK (minutes > 0),
    difficulty  REAL    NOT NULL,
    reluctance  REAL    NOT NULL,
    points      REAL    NOT NULL CHECK (points > 0),
    quote       INTEGER NULL CHECK (quote IS NULL OR quote >= 0),      -- 適應期：自己覺得整件事值多少錢（別人看不到）
    at          INTEGER NOT NULL
);
CREATE INDEX ix_offer_job ON job_offer(job_id);

-- 投票：當事人以外的室友，匿名、48 小時
CREATE TABLE job_vote (
    job_id    INTEGER NOT NULL,
    payer_id  INTEGER NOT NULL,
    voter_id  INTEGER NOT NULL REFERENCES member(member_id),
    side      TEXT    NOT NULL CHECK (side IN ('doer', 'payer')),
    at        INTEGER NOT NULL,
    PRIMARY KEY (job_id, payer_id, voter_id),
    FOREIGN KEY (job_id, payer_id) REFERENCES job_line(job_id, payer_id)
);

-- 結算過的那條不能再改
CREATE TRIGGER trg_job_line_locked BEFORE UPDATE ON job_line
WHEN OLD.settled_in IS NOT NULL AND (NEW.final_points IS NOT OLD.final_points OR NEW.state <> OLD.state OR NEW.money IS NOT OLD.money)
BEGIN
    SELECT RAISE(ABORT, 'E51307:這筆已經結算過了，不能再改');
END;
