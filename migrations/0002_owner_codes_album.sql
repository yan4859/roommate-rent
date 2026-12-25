-- 0002：家的主人、個人代碼、改設定要大家同意、共用相簿
--
-- 進一個家要兩組代碼：家的代碼（就是連結裡那串，拿到就能看）＋自己的個人代碼（要登記、確認、投票都要它）。
-- 主人只負責提出設定的改動；改動要所有室友都同意才生效。主人看到的資料跟大家一樣。

ALTER TABLE house ADD COLUMN owner_id INTEGER NULL REFERENCES member(member_id);
ALTER TABLE house ADD COLUMN settings_rev INTEGER NOT NULL DEFAULT 0;   -- 設定每生效一次 +1（申請加入時看的是哪一版）
ALTER TABLE member ADD COLUMN code_hash TEXT NULL;                      -- 個人代碼的雜湊；原始代碼只在本人手機上
CREATE UNIQUE INDEX uq_member_code ON member(code_hash) WHERE code_hash IS NOT NULL;

-- 之前建的家：主人先設成最早入住、還住著的人；室友第一次打開時自己領代碼
UPDATE house SET owner_id = (
    SELECT member_id FROM member m WHERE m.house_id = house.house_id AND m.move_out IS NULL
    ORDER BY m.move_in, m.member_id LIMIT 1);

------------------------------------------------------------
-- 提案：改設定、申請加入、轉移主人、重設代碼，都要相關的人同意才生效
------------------------------------------------------------

CREATE TABLE proposal (
    proposal_id INTEGER PRIMARY KEY,
    house_id    INTEGER NOT NULL REFERENCES house(house_id),
    kind        TEXT    NOT NULL CHECK (kind IN ('settings', 'join', 'owner', 'reset_code')),
    proposer_id INTEGER NULL REFERENCES member(member_id),   -- 申請加入、忘記代碼的人還不能登入：NULL
    target_id   INTEGER NULL REFERENCES member(member_id),   -- 轉移主人給誰、重設誰的代碼
    payload     TEXT    NOT NULL CHECK (json_valid(payload)),
    code_hash   TEXT    NULL,                                -- 申請加入、重設代碼：通過後才生效的新代碼
    status      TEXT    NOT NULL DEFAULT 'open'
                CHECK (status IN ('open', 'applied', 'rejected', 'withdrawn', 'failed')),
    result      TEXT    NULL CHECK (result IS NULL OR length(result) <= 300),
    created_at  INTEGER NOT NULL,
    closed_at   INTEGER NULL,
    CHECK ((status = 'open') = (closed_at IS NULL))
);
CREATE INDEX ix_proposal_house ON proposal(house_id, status, created_at);
-- 同一個家同時只能有一個「改設定」在等大家同意（兩個改動互相衝突時，不知道該照哪個）
CREATE UNIQUE INDEX uq_proposal_one_settings ON proposal(house_id) WHERE kind = 'settings' AND status = 'open';

CREATE TABLE proposal_vote (
    proposal_id INTEGER NOT NULL REFERENCES proposal(proposal_id),
    member_id   INTEGER NOT NULL REFERENCES member(member_id),
    approve     INTEGER NOT NULL CHECK (approve IN (0, 1)),
    voted_at    INTEGER NOT NULL,
    PRIMARY KEY (proposal_id, member_id)
);

------------------------------------------------------------
-- 共用相簿：照片在手機上先縮成 720p；容量 = 每人 N 張 × 住著的人數
------------------------------------------------------------

CREATE TABLE photo (
    photo_id   INTEGER PRIMARY KEY,
    house_id   INTEGER NOT NULL REFERENCES house(house_id),
    member_id  INTEGER NOT NULL REFERENCES member(member_id),
    caption    TEXT    NULL CHECK (caption IS NULL OR length(caption) <= 100),
    width      INTEGER NOT NULL CHECK (width BETWEEN 1 AND 1280),
    height     INTEGER NOT NULL CHECK (height BETWEEN 1 AND 1280),
    bytes      INTEGER NOT NULL CHECK (bytes BETWEEN 1 AND 450000),
    created_at INTEGER NOT NULL,
    CHECK (MIN(width, height) <= 720)                    -- 720p：短邊最多 720
);
CREATE INDEX ix_photo_house ON photo(house_id, created_at);

-- 照片本身另外一張表：列出相簿時不用讀到照片內容
CREATE TABLE photo_data (
    photo_id INTEGER PRIMARY KEY REFERENCES photo(photo_id),
    full     BLOB NOT NULL,
    thumb    BLOB NOT NULL
);

------------------------------------------------------------
-- 觸發程序
------------------------------------------------------------

-- 1. 已經結束的提案不能再改。也因為這條，兩個人同時按下最後一個同意，改動只會套用一次
CREATE TRIGGER trg_proposal_closed BEFORE UPDATE ON proposal
WHEN OLD.status <> 'open'
BEGIN
    SELECT RAISE(ABORT, 'E50801:這件事已經結束了');
END;

CREATE TRIGGER trg_vote_open BEFORE INSERT ON proposal_vote
WHEN (SELECT status FROM proposal WHERE proposal_id = NEW.proposal_id) <> 'open'
BEGIN
    SELECT RAISE(ABORT, 'E50801:這件事已經結束了');
END;

CREATE TRIGGER trg_vote_no_update BEFORE UPDATE ON proposal_vote
BEGIN
    SELECT RAISE(ABORT, 'E50802:投過的票不能改');
END;

-- 2. 主人一定是這個家還住著的人；主人要退租，得先把主人轉給別人
CREATE TRIGGER trg_house_owner BEFORE UPDATE OF owner_id ON house
WHEN NEW.owner_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM member WHERE member_id = NEW.owner_id AND house_id = NEW.house_id AND move_out IS NULL)
BEGIN
    SELECT RAISE(ABORT, 'E50803:主人要是這個家還住著的人');
END;

CREATE TRIGGER trg_owner_move_out BEFORE UPDATE OF move_out ON member
WHEN NEW.move_out IS NOT NULL AND EXISTS (SELECT 1 FROM house WHERE owner_id = NEW.member_id)
BEGIN
    SELECT RAISE(ABORT, 'E50804:主人退租前要先把主人轉給別人');
END;
