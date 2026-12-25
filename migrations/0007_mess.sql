-- 0007：髒亂回報＋搬走的「有話要說」
-- 髒亂就是多出來的家事，只扣一次：k 天 × 涵蓋那個空間的週期型家事一天的分數，記在造成的人「該做的」，收拾的人拿。
-- 回報後 1 小時內只有造成的人能收；k 由全家匿名填、48 小時、取中間值。

CREATE TABLE mess (
    mess_id          INTEGER PRIMARY KEY,
    house_id         INTEGER NOT NULL REFERENCES house(house_id),
    chore_type_id    INTEGER NULL REFERENCES chore_type(chore_type_id),   -- 涵蓋那個空間的週期型家事；NULL = 沒有家事涵蓋
    place            TEXT    NULL CHECK (place IS NULL OR length(place) BETWEEN 1 AND 60),   -- 沒有家事涵蓋時：在哪裡
    reporter_id      INTEGER NOT NULL REFERENCES member(member_id),
    day              TEXT    NOT NULL,                     -- 回報那天（照那天的每分價）
    reported_at      INTEGER NOT NULL,
    unit             REAL    NOT NULL CHECK (unit > 0),    -- 1 個 k 是幾分：那件家事一天的分數；沒有家事涵蓋 = 1（k 就是分數）
    k                REAL    NOT NULL CHECK (k > 0),       -- 回報（或補拍）的人估的
    k_final          REAL    NULL CHECK (k_final IS NULL OR k_final >= 0),   -- 投票的結果
    vote_deadline    INTEGER NULL,                         -- 投票截止；投完 NULL
    reserve_until    INTEGER NOT NULL,                     -- 這之前只有造成的人能收
    reserved         INTEGER NOT NULL DEFAULT 0 CHECK (reserved IN (0, 1)),   -- 造成的人按了「我來收」
    cleaner_id       INTEGER NULL REFERENCES member(member_id),
    cleaned_at       INTEGER NULL,
    clean_done_id    INTEGER NULL REFERENCES chore_done(done_id),   -- 做整件家事時順便收的（「後」的照片在那筆紀錄）
    note             TEXT    NULL CHECK (note IS NULL OR length(note) <= 200),
    voided_at        INTEGER NULL,                         -- 造成的人都被投票拿掉，或家事停用、家解散時退回
    money            INTEGER NULL,                         -- 結算時算出的錢（造成的人一起付、收拾的人拿）
    owe_settled_in   INTEGER NULL REFERENCES period(period_id),
    clean_settled_in INTEGER NULL REFERENCES period(period_id),
    CHECK ((chore_type_id IS NULL) = (place IS NOT NULL)),
    CHECK ((cleaner_id IS NULL) = (cleaned_at IS NULL))
);
CREATE INDEX ix_mess_house ON mess(house_id, day);

CREATE TABLE mess_causer (
    mess_id      INTEGER NOT NULL REFERENCES mess(mess_id),
    member_id    INTEGER NOT NULL REFERENCES member(member_id),
    disputed_at  INTEGER NULL,                              -- 他選了「不是我」
    removed      INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1)),   -- 投票過半數同意不是他
    PRIMARY KEY (mess_id, member_id)
);

-- 全家都可以填（含造成的人和回報的人），匿名；沒填的算同意回報的人
CREATE TABLE mess_vote (
    mess_id   INTEGER NOT NULL REFERENCES mess(mess_id),
    voter_id  INTEGER NOT NULL REFERENCES member(member_id),
    k         REAL    NOT NULL CHECK (k >= 0),
    at        INTEGER NOT NULL,
    PRIMARY KEY (mess_id, voter_id)
);

-- 「不是我」：其他人同不同意不是他
CREATE TABLE mess_clear (
    mess_id    INTEGER NOT NULL REFERENCES mess(mess_id),
    causer_id  INTEGER NOT NULL REFERENCES member(member_id),
    voter_id   INTEGER NOT NULL REFERENCES member(member_id),
    agree      INTEGER NOT NULL CHECK (agree IN (0, 1)),
    at         INTEGER NOT NULL,
    PRIMARY KEY (mess_id, causer_id, voter_id)
);

-- 回報和補拍的照片是「前」，收好時拍的是「後」；結算完就刪
CREATE TABLE mess_photo (
    photo_id  INTEGER PRIMARY KEY,
    mess_id   INTEGER NOT NULL REFERENCES mess(mess_id),
    kind      TEXT    NOT NULL CHECK (kind IN ('before', 'after')),
    width     INTEGER NOT NULL CHECK (width BETWEEN 1 AND 1280),
    height    INTEGER NOT NULL CHECK (height BETWEEN 1 AND 1280),
    bytes     INTEGER NOT NULL CHECK (bytes BETWEEN 1 AND 450000),
    full      BLOB    NOT NULL,
    thumb     BLOB    NOT NULL,
    CHECK (MIN(width, height) <= 720)
);
CREATE INDEX ix_mess_photo ON mess_photo(mess_id);

CREATE TRIGGER trg_mess_photo_max BEFORE INSERT ON mess_photo
WHEN (SELECT COUNT(*) FROM mess_photo WHERE mess_id = NEW.mess_id) >= 6
BEGIN
    SELECT RAISE(ABORT, 'E51410:每筆髒亂最多 6 張照片');
END;

-- 結算過的那一邊不能再改
CREATE TRIGGER trg_mess_locked BEFORE UPDATE ON mess
WHEN (OLD.owe_settled_in IS NOT NULL AND (NEW.k_final IS NOT OLD.k_final OR NEW.k <> OLD.k OR NEW.money IS NOT OLD.money))
  OR (OLD.clean_settled_in IS NOT NULL AND (NEW.cleaner_id IS NOT OLD.cleaner_id OR NEW.voided_at IS NOT OLD.voided_at))
BEGIN
    SELECT RAISE(ABORT, 'E51411:這筆髒亂已經結算過了，不能再改');
END;

-- 搬走：別人擋不住，但可以留一句「有話要說」
CREATE TABLE leave_note (
    note_id    INTEGER PRIMARY KEY,
    member_id  INTEGER NOT NULL REFERENCES member(member_id),   -- 要搬走的人
    by_id      INTEGER NOT NULL REFERENCES member(member_id),
    body       TEXT    NOT NULL CHECK (length(body) BETWEEN 1 AND 200),
    at         INTEGER NOT NULL
);
CREATE INDEX ix_leave_note ON leave_note(member_id);
