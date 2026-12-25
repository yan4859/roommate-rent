-- 0005：每天的帳
--
-- 1. 搬進搬出哪天都可以（原本只能是某月 1 號）；搬走是本人告知，有通知期
-- 2. 期：每個家選每月幾號開始一期；房租期初預繳，一期結束自動結算、開出下一期的帳單
-- 3. 人頭：不在家、客人過夜，影響那天家事該做的份
-- 4. 設定、房租、家事分數都有生效日：只影響改了以後的日子
--
-- 舊的月結算表（settlement…）留著不動，新的帳不用它們。舊的家從改版那天（ledger_from）開始用新的算法。

------------------------------------------------------------
-- 住戶：搬走日哪天都可以
------------------------------------------------------------

-- 原本的 move_out 欄位有「一定是 1 號」的限制，SQLite 不能拿掉欄位的限制，所以改名留著（不再用），另外加新的
DROP TRIGGER IF EXISTS trg_owner_move_out;
ALTER TABLE member RENAME COLUMN move_out TO move_out_v1;
ALTER TABLE member ADD COLUMN move_out TEXT NULL;            -- 搬走那天（那天不算住）
UPDATE member SET move_out = move_out_v1;
ALTER TABLE member ADD COLUMN notice_day TEXT NULL;          -- 告知搬走那天
ALTER TABLE member ADD COLUMN notice_end TEXT NULL;          -- 通知期結束的隔天（告知當下算好，之後改設定不影響）
ALTER TABLE member ADD COLUMN hold_room INTEGER NULL REFERENCES space(space_id);   -- 通知期間他付哪間的租金
ALTER TABLE member ADD COLUMN lost INTEGER NOT NULL DEFAULT 0 CHECK (lost IN (0, 1));   -- 失聯（主人提、大家同意）

CREATE TRIGGER trg_member_move_out_after_in BEFORE UPDATE OF move_out ON member
WHEN NEW.move_out IS NOT NULL AND NEW.move_out <= NEW.move_in
BEGIN
    SELECT RAISE(ABORT, 'E50304:搬走日要在入住日之後');
END;

-- 改名後 trg_house_owner 看的是舊欄位，重建
DROP TRIGGER IF EXISTS trg_house_owner;
CREATE TRIGGER trg_house_owner BEFORE UPDATE OF owner_id ON house
WHEN NEW.owner_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM member WHERE member_id = NEW.owner_id AND house_id = NEW.house_id AND move_out IS NULL)
BEGIN
    SELECT RAISE(ABORT, 'E50803:主人要是這個家還住著、沒有要搬走的人');
END;

CREATE TRIGGER trg_owner_move_out BEFORE UPDATE OF move_out ON member
WHEN NEW.move_out IS NOT NULL AND EXISTS (SELECT 1 FROM house WHERE owner_id = NEW.member_id)
BEGIN
    SELECT RAISE(ABORT, 'E50804:主人搬走前要先把主人轉給別人');
END;

-- 誰住哪間：有起訖日，換房間就是兩段（space.owner_id 仍然是「現在」住的人，給畫面用）
CREATE TABLE tenancy (
    member_id INTEGER NOT NULL REFERENCES member(member_id),
    space_id  INTEGER NOT NULL REFERENCES space(space_id),
    from_day  TEXT    NOT NULL,
    to_day    TEXT    NULL,
    PRIMARY KEY (member_id, from_day),
    CHECK (to_day IS NULL OR to_day > from_day)
);
CREATE INDEX ix_tenancy_space ON tenancy(space_id, from_day);
INSERT INTO tenancy (member_id, space_id, from_day, to_day)
SELECT m.member_id, s.space_id, m.move_in, m.move_out FROM member m JOIN space s ON s.owner_id = m.member_id;

------------------------------------------------------------
-- 家：期、代收人、生效日
------------------------------------------------------------

ALTER TABLE house ADD COLUMN ledger_from TEXT NULL;          -- 新算法從這天開始算（舊的家 = 改版那天）
ALTER TABLE house ADD COLUMN collector_id INTEGER NULL REFERENCES member(member_id);    -- 代收人
ALTER TABLE house ADD COLUMN collector_next INTEGER NULL REFERENCES member(member_id);  -- 交接中：對方按「已收到」才算
ALTER TABLE house ADD COLUMN dissolve_on TEXT NULL;          -- 整個家解散那天（那天起沒有人住）
UPDATE house SET collector_id = owner_id, ledger_from = date('now', '+8 hours');

-- 設定的每一版：從 from_day 起整套生效（改一項就複製上一版、改那一項）
CREATE TABLE house_rev (
    house_id      INTEGER NOT NULL REFERENCES house(house_id),
    from_day      TEXT    NOT NULL,
    total_rent    INTEGER NOT NULL CHECK (total_rent > 0),
    period_day    INTEGER NOT NULL DEFAULT 1 CHECK (period_day BETWEEN 1 AND 28),
    notice_days   INTEGER NOT NULL DEFAULT 30 CHECK (notice_days BETWEEN 0 AND 365),
    usage_enabled INTEGER NOT NULL DEFAULT 0 CHECK (usage_enabled IN (0, 1)),
    floor_ratio   REAL    NOT NULL DEFAULT 0.1 CHECK (floor_ratio BETWEEN 0 AND 1),
    changed_at    INTEGER NOT NULL,
    PRIMARY KEY (house_id, from_day)
);
INSERT INTO house_rev (house_id, from_day, total_rent, period_day, notice_days, usage_enabled, floor_ratio, changed_at)
SELECT h.house_id, h.ledger_from, h.total_rent, 1, 30,
       COALESCE((SELECT s.usage_enabled FROM house_setting s WHERE s.house_id = h.house_id ORDER BY s.effective_month DESC LIMIT 1), 0),
       COALESCE((SELECT s.floor_ratio FROM house_setting s WHERE s.house_id = h.house_id ORDER BY s.effective_month DESC LIMIT 1), 0.1),
       h.created_at
FROM house h;

-- 房間租金的每一版（房東漲價：從下一期開始）
CREATE TABLE space_rev (
    space_id     INTEGER NOT NULL REFERENCES space(space_id),
    from_day     TEXT    NOT NULL,
    private_rent INTEGER NOT NULL CHECK (private_rent >= 0),
    PRIMARY KEY (space_id, from_day)
);
INSERT INTO space_rev (space_id, from_day, private_rent)
SELECT s.space_id, h.ledger_from, s.private_rent FROM space s JOIN house h ON h.house_id = s.house_id WHERE s.kind = 'private';

------------------------------------------------------------
-- 人頭：不在家、客人過夜
------------------------------------------------------------

CREATE TABLE absence (
    member_id  INTEGER NOT NULL REFERENCES member(member_id),
    day        TEXT    NOT NULL,
    kind       TEXT    NOT NULL DEFAULT 'away' CHECK (kind IN ('away', 'lost')),   -- lost = 失聯回推（不算保底）
    created_at INTEGER NOT NULL,
    PRIMARY KEY (member_id, day)
);

CREATE TABLE guest (
    guest_id      INTEGER PRIMARY KEY,
    host_id       INTEGER NOT NULL REFERENCES member(member_id),
    day           TEXT    NOT NULL,
    count         INTEGER NOT NULL CHECK (count BETWEEN 1 AND 10),
    registered_by INTEGER NOT NULL REFERENCES member(member_id),
    denied_at     INTEGER NULL,                  -- 帶的人一鍵否認（別人替他登記的）
    created_at    INTEGER NOT NULL,
    UNIQUE (host_id, day)
);

-- 固定的客人：每週幾（0 = 星期日）
CREATE TABLE guest_rule (
    rule_id  INTEGER PRIMARY KEY,
    host_id  INTEGER NOT NULL REFERENCES member(member_id),
    weekday  INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
    count    INTEGER NOT NULL CHECK (count BETWEEN 1 AND 10),
    from_day TEXT    NOT NULL,
    to_day   TEXT    NULL,
    CHECK (to_day IS NULL OR to_day > from_day)
);

------------------------------------------------------------
-- 家事：分數的每一版
------------------------------------------------------------

CREATE TABLE chore_rev (
    chore_type_id INTEGER NOT NULL REFERENCES chore_type(chore_type_id),
    from_day      TEXT    NOT NULL,
    full_points   REAL    NOT NULL CHECK (full_points > 0),
    interval_days REAL    NOT NULL CHECK (interval_days > 0),
    sharers       TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(sharers)),   -- 由誰分攤；[] = 全家
    PRIMARY KEY (chore_type_id, from_day)
);
INSERT INTO chore_rev (chore_type_id, from_day, full_points, interval_days, sharers)
SELECT c.chore_type_id, h.ledger_from, c.full_points, c.interval_days,
       COALESCE((SELECT json_group_array(x.member_id) FROM chore_sharer x WHERE x.chore_type_id = c.chore_type_id), '[]')
FROM chore_type c JOIN house h ON h.house_id = c.house_id;

ALTER TABLE chore_type ADD COLUMN refunded_in INTEGER NULL;   -- 停用後，基金裡它的錢在哪一期退了

------------------------------------------------------------
-- 期與帳單
------------------------------------------------------------

CREATE TABLE period (
    period_id  INTEGER PRIMARY KEY,
    house_id   INTEGER NOT NULL REFERENCES house(house_id),
    start_day  TEXT    NOT NULL,
    end_day    TEXT    NOT NULL,                 -- 不含這天
    settled_at INTEGER NULL,                     -- 結算時間；NULL = 還沒結束或還沒結算
    fund_after INTEGER NULL,                     -- 結算後基金餘額（元）
    UNIQUE (house_id, start_day),
    CHECK (end_day > start_day)
);

-- 每期期初的帳單：這期的基本房租（照期初知道的住戶先算）＋上一期結算的調整
CREATE TABLE bill_line (
    period_id INTEGER NOT NULL REFERENCES period(period_id),
    member_id INTEGER NOT NULL REFERENCES member(member_id),
    base      INTEGER NOT NULL,                  -- 這期的基本房租（預繳）
    layer1    INTEGER NOT NULL DEFAULT 0,        -- 上一期：第一層（該做的 − 做的）
    layer2    INTEGER NOT NULL DEFAULT 0,        -- 上一期：第二層
    mess      INTEGER NOT NULL DEFAULT 0,        -- 上一期：髒亂
    trueup    INTEGER NOT NULL DEFAULT 0,        -- 上一期：基本房租補差（實際 − 預繳）
    refund    INTEGER NOT NULL DEFAULT 0,        -- 停用家事、解散時，基金退給他（負的 = 少繳）
    total     INTEGER NOT NULL,                  -- 這期要繳給代收人的錢；負的 = 代收人付他
    cash      INTEGER NOT NULL DEFAULT 0 CHECK (cash IN (0, 1)),   -- 1 = 用現金或請客（已經搬走、或是負的）
    detail    TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(detail)),   -- 算式（點開看）
    paid_at   INTEGER NULL,
    paid_method TEXT  NULL CHECK (paid_method IS NULL OR paid_method IN ('transfer', 'cash', 'treat')),
    marked_by INTEGER NULL REFERENCES member(member_id),
    PRIMARY KEY (period_id, member_id)
);

-- 結算時這筆紀錄併進了哪一期（還在評分的等定分後併進下一次）
ALTER TABLE chore_done ADD COLUMN settled_in INTEGER NULL REFERENCES period(period_id);

------------------------------------------------------------
-- 觸發程序
------------------------------------------------------------

-- 結算後的帳單金額不能改（只能標記付款）
CREATE TRIGGER trg_bill_amount_locked BEFORE UPDATE ON bill_line
WHEN NEW.base <> OLD.base OR NEW.layer1 <> OLD.layer1 OR NEW.layer2 <> OLD.layer2 OR NEW.mess <> OLD.mess
  OR NEW.trueup <> OLD.trueup OR NEW.refund <> OLD.refund OR NEW.total <> OLD.total OR NEW.cash <> OLD.cash
BEGIN
    SELECT RAISE(ABORT, 'E50907:帳單金額是結算算出來的，不能改');
END;

CREATE TRIGGER trg_bill_no_delete BEFORE DELETE ON bill_line
WHEN NOT EXISTS (SELECT 1 FROM period p JOIN house h ON h.house_id = p.house_id WHERE p.period_id = OLD.period_id AND h.deleting = 1)
BEGIN
    SELECT RAISE(ABORT, 'E50906:帳單不能刪除');
END;

CREATE TRIGGER trg_period_settled BEFORE UPDATE ON period
WHEN OLD.settled_at IS NOT NULL
BEGIN
    SELECT RAISE(ABORT, 'E50903:已經結算的期不能修改');
END;

-- 已經結算的期，不能補登那期的家事、不在家；還在評分的紀錄可以照常定分
CREATE TRIGGER trg_absence_locked BEFORE INSERT ON absence
WHEN EXISTS (SELECT 1 FROM period p JOIN member m ON m.house_id = p.house_id
             WHERE m.member_id = NEW.member_id AND p.settled_at IS NOT NULL AND NEW.day >= p.start_day AND NEW.day < p.end_day)
BEGIN
    SELECT RAISE(ABORT, 'E50905:那一期已經結算過了，不能再改');
END;

CREATE TRIGGER trg_absence_locked_delete BEFORE DELETE ON absence
WHEN EXISTS (SELECT 1 FROM period p JOIN member m ON m.house_id = p.house_id JOIN house h ON h.house_id = p.house_id
             WHERE m.member_id = OLD.member_id AND h.deleting = 0 AND p.settled_at IS NOT NULL
               AND OLD.day >= p.start_day AND OLD.day < p.end_day)
BEGIN
    SELECT RAISE(ABORT, 'E50905:那一期已經結算過了，不能再改');
END;
