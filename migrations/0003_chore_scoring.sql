-- 0003：家事計分與評分（設計見 docs/設計-家事計分與評分.md）
--
-- 1. 家事分兩種：週期型（分數隨時間累積）、按次型（做一次拿固定分 × 份量）
-- 2. 滿分用拉桿算建議分：花多久 × 多髒 × 多累（1 分 ≈ 10 分鐘）；可以手動改，畫面標出差距
-- 3. 每件家事可以指定由誰分攤；按次型登記時可以勾「這次為誰做」
-- 4. 登記後 48 小時內其他人匿名評分（滿分／7 成／3 成／0），沒人評算滿分，有人評取中位數，期滿才一起公布
-- 5. 每件家事設定照片：不用／選填／必填；家事照片綁在那筆登記上，月底結算後刪掉
--
-- 已經結算的月份，家事紀錄被觸發程序鎖住不能改，所以這裡不回頭改舊資料：
-- 新欄位在舊紀錄上留 NULL，程式把它當成舊規則（raw_points NULL = 就是 points）。

ALTER TABLE chore_type ADD COLUMN kind TEXT NOT NULL DEFAULT 'periodic' CHECK (kind IN ('periodic', 'per_use'));
-- 拉桿：NULL = 改版前建的家事（沒有評分標準）
ALTER TABLE chore_type ADD COLUMN minutes INTEGER NULL CHECK (minutes IS NULL OR minutes IN (5, 10, 20, 30, 60, 90));
ALTER TABLE chore_type ADD COLUMN dirty REAL NULL CHECK (dirty IS NULL OR dirty IN (1, 1.3, 1.6));
ALTER TABLE chore_type ADD COLUMN effort REAL NULL CHECK (effort IS NULL OR effort IN (1, 1.3));
ALTER TABLE chore_type ADD COLUMN photo_rule TEXT NOT NULL DEFAULT 'none' CHECK (photo_rule IN ('none', 'optional', 'required'));
-- 按次型的 interval_days 沒有用到（欄位是 NOT NULL，存 1）

ALTER TABLE chore_done ADD COLUMN qty REAL NOT NULL DEFAULT 1 CHECK (qty IN (0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3));
-- 評分前的分數；points = raw_points × factor。NULL = 改版前的紀錄
ALTER TABLE chore_done ADD COLUMN raw_points REAL NULL CHECK (raw_points IS NULL OR raw_points >= 0);
-- 評分結果（中位數）；NULL = 還在評分期（status = 'pending'）
ALTER TABLE chore_done ADD COLUMN factor REAL NULL CHECK (factor IS NULL OR (factor >= 0 AND factor <= 1));

-- 這件家事由誰分攤：沒有列 = 全家
CREATE TABLE chore_sharer (
    chore_type_id INTEGER NOT NULL REFERENCES chore_type(chore_type_id),
    member_id     INTEGER NOT NULL REFERENCES member(member_id),
    PRIMARY KEY (chore_type_id, member_id)
);

-- 這筆紀錄是為誰做的（登記當下存下來）：沒有列 = 全家
CREATE TABLE chore_done_for (
    done_id   INTEGER NOT NULL REFERENCES chore_done(done_id),
    member_id INTEGER NOT NULL REFERENCES member(member_id),
    PRIMARY KEY (done_id, member_id)
);

-- 匿名評分：伺服器記下評分的人只為了不讓同一個人評兩次；網頁只看得到評分期結束後的結果
CREATE TABLE chore_rating (
    done_id  INTEGER NOT NULL REFERENCES chore_done(done_id),
    rater_id INTEGER NOT NULL REFERENCES member(member_id),
    level    REAL    NOT NULL CHECK (level IN (0, 0.3, 0.7, 1)),
    comment  TEXT    NULL CHECK (comment IS NULL OR length(comment) <= 200),
    rated_at INTEGER NOT NULL,
    PRIMARY KEY (done_id, rater_id)
);

-- 家事照片（每筆最多 2 張：做之前、做之後），不佔相簿容量，月底結算後刪掉
CREATE TABLE chore_photo (
    photo_id   INTEGER PRIMARY KEY,
    done_id    INTEGER NOT NULL REFERENCES chore_done(done_id),
    width      INTEGER NOT NULL CHECK (width BETWEEN 1 AND 1280),
    height     INTEGER NOT NULL CHECK (height BETWEEN 1 AND 1280),
    bytes      INTEGER NOT NULL CHECK (bytes BETWEEN 1 AND 450000),
    full       BLOB    NOT NULL,
    thumb      BLOB    NOT NULL,
    CHECK (MIN(width, height) <= 720)
);
CREATE INDEX ix_chore_photo_done ON chore_photo(done_id);

-- 家事的改動誰都可以提，而且可以跟主人的設定改動同時投票（payload.scope = 'chores'）；
-- 其他設定改動同一時間還是只能有一個
DROP INDEX uq_proposal_one_settings;
CREATE UNIQUE INDEX uq_proposal_one_settings ON proposal(house_id)
    WHERE kind = 'settings' AND status = 'open' AND json_extract(payload, '$.scope') IS NULL;

------------------------------------------------------------
-- 觸發程序
------------------------------------------------------------

-- 評分期結束（已經定分）就不能再評
CREATE TRIGGER trg_rating_open BEFORE INSERT ON chore_rating
WHEN (SELECT status FROM chore_done WHERE done_id = NEW.done_id) <> 'pending'
BEGIN
    SELECT RAISE(ABORT, 'E50206:評分期已經結束了');
END;

CREATE TRIGGER trg_rating_no_update BEFORE UPDATE ON chore_rating
BEGIN
    SELECT RAISE(ABORT, 'E50208:評過的分不能改');
END;

-- 每筆登記最多 2 張照片
CREATE TRIGGER trg_chore_photo_max BEFORE INSERT ON chore_photo
WHEN (SELECT COUNT(*) FROM chore_photo WHERE done_id = NEW.done_id) >= 2
BEGIN
    SELECT RAISE(ABORT, 'E51110:每筆家事最多 2 張照片');
END;
