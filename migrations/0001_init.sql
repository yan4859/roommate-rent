-- 室友合租帳本：資料表與觸發程序（Cloudflare D1 / SQLite）
-- 時間一律存 Unix 秒（INTEGER）；月份存 'YYYY-MM'；日期存 'YYYY-MM-DD'（以家的時區為準）。
-- 觸發程序丟的錯誤訊息開頭是 'E<代碼>:'，程式把它轉成中文訊息給使用者看。

------------------------------------------------------------
-- 一、入住時（幾乎不變）
------------------------------------------------------------

CREATE TABLE house (
    house_id      INTEGER PRIMARY KEY,
    token         TEXT    NOT NULL UNIQUE,              -- 家的連結：/h/<token>，不容易被猜到
    name          TEXT    NOT NULL CHECK (length(name) BETWEEN 1 AND 50),
    total_rent    INTEGER NOT NULL CHECK (total_rent > 0),
    start_month   TEXT    NOT NULL CHECK (start_month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
    tz            TEXT    NOT NULL DEFAULT 'Asia/Taipei',
    presence_purged_before TEXT NULL,                   -- 這天以前的原始進出紀錄已刪，只剩每日時數
    created_at    INTEGER NOT NULL,
    last_active_at INTEGER NOT NULL,                    -- 試用站：太久沒人用的家會自動刪
    deleting      INTEGER NOT NULL DEFAULT 0            -- 1 = 正在整個家刪除（只有這時候能刪結算）
);

CREATE TABLE member (
    member_id  INTEGER PRIMARY KEY,
    house_id   INTEGER NOT NULL REFERENCES house(house_id),
    name       TEXT    NOT NULL CHECK (length(name) BETWEEN 1 AND 30),
    move_in    TEXT    NOT NULL,
    move_out   TEXT    NULL,
    UNIQUE (house_id, name),
    CHECK (move_out IS NULL OR move_out > move_in),
    -- 退租以月為單位：退租日是某月 1 號（＝住到上個月底）
    CHECK (move_out IS NULL OR substr(move_out, 9, 2) = '01')
);

-- 私有租金放在空間上，不放在室友表（3NF：租金是房間的屬性，不是人的屬性）
CREATE TABLE space (
    space_id     INTEGER PRIMARY KEY,
    house_id     INTEGER NOT NULL REFERENCES house(house_id),
    name         TEXT    NOT NULL CHECK (length(name) BETWEEN 1 AND 30),
    kind         TEXT    NOT NULL CHECK (kind IN ('private', 'common')),
    ping         REAL    NOT NULL CHECK (ping > 0),
    owner_id     INTEGER NULL REFERENCES member(member_id),
    private_rent INTEGER NULL CHECK (private_rent >= 0),
    UNIQUE (house_id, name),
    -- 私人空間一定有私有租金；公共空間不能有房主、不能有私有租金
    CHECK ((kind = 'private' AND private_rent IS NOT NULL)
        OR (kind = 'common'  AND owner_id IS NULL AND private_rent IS NULL))
);
-- 一個人最多一間房
CREATE UNIQUE INDEX uq_space_owner ON space(owner_id) WHERE owner_id IS NOT NULL;

-- 設定以月為單位生效；保留每一次的設定，過去的結算才查得到當時用什麼規則
CREATE TABLE house_setting (
    house_id        INTEGER NOT NULL REFERENCES house(house_id),
    effective_month TEXT    NOT NULL,
    usage_enabled   INTEGER NOT NULL DEFAULT 0 CHECK (usage_enabled IN (0, 1)),
    floor_ratio     REAL    NOT NULL DEFAULT 0.1 CHECK (floor_ratio BETWEEN 0 AND 1),
    changed_at      INTEGER NOT NULL,
    PRIMARY KEY (house_id, effective_month)
);

-- 月底轉帳可以換算成請客：品項和價格由室友自己定
CREATE TABLE treat_item (
    treat_id  INTEGER PRIMARY KEY,
    house_id  INTEGER NOT NULL REFERENCES house(house_id),
    name      TEXT    NOT NULL CHECK (length(name) BETWEEN 1 AND 20),
    unit      TEXT    NOT NULL CHECK (length(unit) BETWEEN 1 AND 5),
    price     INTEGER NOT NULL CHECK (price > 0),
    UNIQUE (house_id, name)
);

------------------------------------------------------------
-- 二、每天（一直增加）
------------------------------------------------------------

-- 每件家事每天產出 full_points / interval_days 分
CREATE TABLE chore_type (
    chore_type_id INTEGER PRIMARY KEY,
    house_id      INTEGER NOT NULL REFERENCES house(house_id),
    name          TEXT    NOT NULL CHECK (length(name) BETWEEN 1 AND 30),
    interval_days REAL    NOT NULL CHECK (interval_days > 0),
    full_points   REAL    NOT NULL CHECK (full_points > 0),
    active_from   INTEGER NOT NULL,
    active_to     INTEGER NULL,
    UNIQUE (house_id, name),
    CHECK (active_to IS NULL OR active_to > active_from)
);

-- 分數在完成當下算好存下來（之後改家事設定，不會回頭改到過去的分數）
CREATE TABLE chore_done (
    done_id        INTEGER PRIMARY KEY,
    chore_type_id  INTEGER NOT NULL REFERENCES chore_type(chore_type_id),
    member_id      INTEGER NOT NULL REFERENCES member(member_id),
    done_at        INTEGER NOT NULL,
    points         REAL    NOT NULL CHECK (points >= 0),
    is_outsourced  INTEGER NOT NULL DEFAULT 0 CHECK (is_outsourced IN (0, 1)),
    status         TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rejected')),
    note           TEXT    NULL CHECK (note IS NULL OR length(note) <= 200),
    recorded_at    INTEGER NOT NULL
);
CREATE INDEX ix_done_chore_time  ON chore_done(chore_type_id, done_at);
CREATE INDEX ix_done_member_time ON chore_done(member_id, done_at);

CREATE TABLE chore_confirm (
    confirm_id  INTEGER PRIMARY KEY,
    done_id     INTEGER NOT NULL REFERENCES chore_done(done_id),
    reviewer_id INTEGER NOT NULL REFERENCES member(member_id),
    approve     INTEGER NOT NULL CHECK (approve IN (0, 1)),
    comment     TEXT    NULL CHECK (comment IS NULL OR length(comment) <= 200),
    reviewed_at INTEGER NOT NULL,
    UNIQUE (done_id, reviewer_id)
);

-- 原始進出紀錄：place = home（家門口）或 room（自己的房間）
-- source 是硬體介面：網頁按鈕、門口觸控螢幕、房間感測器都寫進同一張表
CREATE TABLE presence_event (
    event_id   INTEGER PRIMARY KEY,
    member_id  INTEGER NOT NULL REFERENCES member(member_id),
    place      TEXT    NOT NULL CHECK (place IN ('home', 'room')),
    direction  TEXT    NOT NULL CHECK (direction IN ('in', 'out')),
    at         INTEGER NOT NULL,
    source     TEXT    NOT NULL DEFAULT 'button' CHECK (source IN ('button', 'touch', 'sensor', 'import'))
);
CREATE INDEX ix_presence_member_time ON presence_event(member_id, place, at);

-- 每日時數：原始紀錄過 7 天就算成這個、刪掉原始紀錄
CREATE TABLE presence_daily (
    member_id  INTEGER NOT NULL REFERENCES member(member_id),
    day        TEXT    NOT NULL,
    home_sec   INTEGER NOT NULL CHECK (home_sec BETWEEN 0 AND 90000),
    room_sec   INTEGER NOT NULL CHECK (room_sec BETWEEN 0 AND 90000),
    -- 公共空間時數 = 在家 − 在房間（資料有誤時不讓它變負）
    common_sec INTEGER GENERATED ALWAYS AS (MAX(home_sec - room_sec, 0)) STORED,
    PRIMARY KEY (member_id, day)
);

------------------------------------------------------------
-- 三、每月（算出來的結果，寫入後不能改）
------------------------------------------------------------

-- 房租月初照固定的錢繳（私有租金＋公共租金 ÷ 人數）；
-- 月底結算這個月的家事與使用量，少做的人付給多做的人，室友之間的錢加起來 = 0
CREATE TABLE settlement (
    settlement_id   INTEGER PRIMARY KEY,
    house_id        INTEGER NOT NULL REFERENCES house(house_id),
    period_month    TEXT    NOT NULL,
    start_ts        INTEGER NOT NULL,       -- 這個月在家的時區裡從幾點開始
    end_ts          INTEGER NOT NULL,
    member_count    INTEGER NOT NULL CHECK (member_count >= 1),
    total_rent      INTEGER NOT NULL,
    public_rent     INTEGER NOT NULL,
    produced_points REAL    NOT NULL,       -- G：這個月全家產出的分數
    claimed_points  REAL    NOT NULL,       -- S：這個月大家實際做的分數
    price_per_point REAL    NOT NULL,       -- 公共租金 ÷ [(N − 1) × G]
    usage_enabled   INTEGER NOT NULL,
    floor_ratio     REAL    NOT NULL,
    settled_at      INTEGER NOT NULL,
    UNIQUE (house_id, period_month)
);

CREATE TABLE settlement_line (
    settlement_id INTEGER NOT NULL REFERENCES settlement(settlement_id),
    member_id     INTEGER NOT NULL REFERENCES member(member_id),
    private_rent  INTEGER NOT NULL,
    base_rent     INTEGER NOT NULL,   -- 月初繳的房租 = 私有租金 + 公共租金 ÷ 人數
    common_hours  REAL    NOT NULL,
    weight        REAL    NOT NULL CHECK (weight BETWEEN 0 AND 1),
    fair_share    REAL    NOT NULL,   -- 應做份量 = S × 權重
    points        REAL    NOT NULL,   -- 實際分數
    chore_adjust  REAL    NOT NULL,   -- 家事：每分價 × (實際分數 − 應做份量)
    usage_adjust  REAL    NOT NULL,   -- 使用量：−公共租金 × (權重 − 1/N)；關著時 = 0
    net_amount    INTEGER NOT NULL,   -- 正 = 收錢、負 = 付錢；同一次結算加起來 = 0
    PRIMARY KEY (settlement_id, member_id)
);

-- 誰付給誰多少；付現金或請客，付了再標記
CREATE TABLE settlement_transfer (
    transfer_id   INTEGER PRIMARY KEY,
    settlement_id INTEGER NOT NULL REFERENCES settlement(settlement_id),
    from_member   INTEGER NOT NULL REFERENCES member(member_id),
    to_member     INTEGER NOT NULL REFERENCES member(member_id),
    amount        INTEGER NOT NULL CHECK (amount > 0),
    method        TEXT    NULL CHECK (method IN ('cash', 'treat')),
    note          TEXT    NULL CHECK (note IS NULL OR length(note) <= 100),
    marked_by     INTEGER NULL REFERENCES member(member_id),
    paid_at       INTEGER NULL,
    CHECK (from_member <> to_member),
    CHECK ((method IS NULL AND paid_at IS NULL) OR (method IS NOT NULL AND paid_at IS NOT NULL))
);

------------------------------------------------------------
-- 四、營運（試用站用）
------------------------------------------------------------

-- 每天用了多少 D1 額度（免費方案：每天寫 10 萬列、讀 500 萬列）
CREATE TABLE usage_day (
    day         TEXT    PRIMARY KEY,      -- UTC 日期（Cloudflare 的額度在 UTC 00:00 重置）
    rows_read   INTEGER NOT NULL DEFAULT 0,
    rows_written INTEGER NOT NULL DEFAULT 0,
    new_houses  INTEGER NOT NULL DEFAULT 0
);

-- 建立家的次數限制（key = 連線來源的雜湊，不存原始 IP）
CREATE TABLE rate_limit (
    key     TEXT    NOT NULL,
    window  INTEGER NOT NULL,             -- 第幾個小時
    count   INTEGER NOT NULL,
    PRIMARY KEY (key, window)
);

------------------------------------------------------------
-- 觸發程序：不管從哪裡改資料（網頁、wrangler d1 execute 手動下 SQL），這幾條規則都擋得住
------------------------------------------------------------

-- 1. 結算寫入後就不能改；只有整個家刪除時能刪
CREATE TRIGGER trg_settlement_no_update BEFORE UPDATE ON settlement
BEGIN
    SELECT RAISE(ABORT, 'E50903:已經結算的月份不能修改');
END;

CREATE TRIGGER trg_settlement_no_delete BEFORE DELETE ON settlement
WHEN NOT EXISTS (SELECT 1 FROM house WHERE house_id = OLD.house_id AND deleting = 1)
BEGIN
    SELECT RAISE(ABORT, 'E50903:已經結算的月份不能修改');
END;

CREATE TRIGGER trg_settlement_line_no_update BEFORE UPDATE ON settlement_line
BEGIN
    SELECT RAISE(ABORT, 'E50904:已經結算的明細不能修改');
END;

CREATE TRIGGER trg_settlement_line_no_delete BEFORE DELETE ON settlement_line
WHEN NOT EXISTS (SELECT 1 FROM settlement s JOIN house h ON h.house_id = s.house_id
                 WHERE s.settlement_id = OLD.settlement_id AND h.deleting = 1)
BEGIN
    SELECT RAISE(ABORT, 'E50904:已經結算的明細不能修改');
END;

-- 2. 月底轉帳：金額、誰付誰不能改；付過的不能再改；不能刪
CREATE TRIGGER trg_transfer_no_delete BEFORE DELETE ON settlement_transfer
WHEN NOT EXISTS (SELECT 1 FROM settlement s JOIN house h ON h.house_id = s.house_id
                 WHERE s.settlement_id = OLD.settlement_id AND h.deleting = 1)
BEGIN
    SELECT RAISE(ABORT, 'E50906:月底轉帳紀錄不能刪除');
END;

CREATE TRIGGER trg_transfer_guard BEFORE UPDATE ON settlement_transfer
WHEN NEW.amount <> OLD.amount OR NEW.from_member <> OLD.from_member OR NEW.to_member <> OLD.to_member
  OR NEW.settlement_id <> OLD.settlement_id OR OLD.paid_at IS NOT NULL
BEGIN
    SELECT RAISE(ABORT, 'E50907:轉帳金額和對象是結算算出來的，不能改；已經付過的也不能再改');
END;

-- 3. 已經結算的月份，家事紀錄不能新增、修改、刪除
CREATE TRIGGER trg_chore_done_locked_insert BEFORE INSERT ON chore_done
WHEN EXISTS (SELECT 1 FROM settlement s JOIN chore_type c ON c.house_id = s.house_id
             WHERE c.chore_type_id = NEW.chore_type_id
               AND NEW.done_at >= s.start_ts AND NEW.done_at < s.end_ts)
BEGIN
    SELECT RAISE(ABORT, 'E50905:這個月已經結算過了，家事紀錄不能再改');
END;

CREATE TRIGGER trg_chore_done_locked_update BEFORE UPDATE ON chore_done
WHEN EXISTS (SELECT 1 FROM settlement s JOIN chore_type c ON c.house_id = s.house_id
             WHERE c.chore_type_id IN (NEW.chore_type_id, OLD.chore_type_id)
               AND ((NEW.done_at >= s.start_ts AND NEW.done_at < s.end_ts)
                 OR (OLD.done_at >= s.start_ts AND OLD.done_at < s.end_ts)))
BEGIN
    SELECT RAISE(ABORT, 'E50905:這個月已經結算過了，家事紀錄不能再改');
END;

CREATE TRIGGER trg_chore_done_locked_delete BEFORE DELETE ON chore_done
WHEN EXISTS (SELECT 1 FROM settlement s JOIN chore_type c ON c.house_id = s.house_id
             JOIN house h ON h.house_id = s.house_id
             WHERE c.chore_type_id = OLD.chore_type_id AND h.deleting = 0
               AND OLD.done_at >= s.start_ts AND OLD.done_at < s.end_ts)
BEGIN
    SELECT RAISE(ABORT, 'E50905:這個月已經結算過了，家事紀錄不能再改');
END;
