-- Garmin data: activities, their heart rate, daily recovery figures, weigh-ins, and which
-- Garmin activity pairs with which Hevy workout.
-- Once applied remotely, never edit this file: add a new numbered one.
--
-- Only named fields are stored. Never: names, places, GPS, account, profile or device IDs,
-- image URLs, local times (with the UTC time they reveal the time zone), or Garmin's text.
-- Times are UTC ISO text, as in 0001. Dates are YYYY-MM-DD in Europe/London.

-- Every Garmin activity, of any type. A parent table: never INSERT OR REPLACE into it, which
-- would delete the row first and cascade away its curve and pairing.
CREATE TABLE activities (
    id              INTEGER PRIMARY KEY CHECK (id > 0),   -- Garmin's activityId
    type_key        TEXT CHECK (type_key IS NULL OR length(type_key) <= 40),
    parent_type_id  INTEGER,
    start_time      TEXT NOT NULL,
    end_time        TEXT CHECK (end_time IS NULL OR end_time >= start_time),  -- start + elapsed time
    local_date      TEXT NOT NULL CHECK (local_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    elapsed_s       REAL,       -- including pauses
    duration_s      REAL,       -- timer time
    moving_s        REAL,
    distance_m      REAL,
    avg_speed_mps   REAL,
    calories        REAL,
    avg_hr          INTEGER,
    max_hr          INTEGER,
    zone1_s         REAL,
    zone2_s         REAL,
    zone3_s         REAL,
    zone4_s         REAL,
    zone5_s         REAL,
    aerobic_te      REAL,
    anaerobic_te    REAL,
    te_label        TEXT CHECK (te_label IS NULL OR length(te_label) <= 40),  -- an enum code
    moderate_min    INTEGER,
    vigorous_min    INTEGER,
    bb_change       INTEGER,    -- Body Battery change during the activity
    steps           INTEGER,
    total_sets      INTEGER,
    total_reps      INTEGER,
    is_manual       INTEGER NOT NULL DEFAULT 0 CHECK (is_manual IN (0, 1)),
    fetched_at      TEXT NOT NULL
);
CREATE INDEX idx_activities_start ON activities (start_time);
CREATE INDEX idx_activities_date ON activities (local_date);

-- Heart rate through each activity, cut to its start and end: a JSON list of
-- [seconds from the start, beats per minute], about one point every 2 minutes.
CREATE TABLE activity_hr (
    activity_id   INTEGER PRIMARY KEY REFERENCES activities (id) ON DELETE CASCADE,
    samples       TEXT NOT NULL CHECK (json_valid(samples) AND length(samples) <= 40000),
    sample_count  INTEGER NOT NULL,
    complete      INTEGER NOT NULL CHECK (complete IN (0, 1)),  -- the samples reach the end
    fetched_at    TEXT NOT NULL
);

-- One row per day from Garmin's daily summary.
CREATE TABLE daily_summary (
    date          TEXT PRIMARY KEY CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    resting_hr    INTEGER,
    bb_at_wake    INTEGER,      -- Body Battery when you woke
    stress_avg    INTEGER,
    steps         INTEGER,
    moderate_min  INTEGER,
    vigorous_min  INTEGER,
    fetched_at    TEXT NOT NULL
) WITHOUT ROWID;

-- One row per night, filed under the day you woke up.
CREATE TABLE sleep_nights (
    date         TEXT PRIMARY KEY CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    sleep_start  TEXT,
    sleep_end    TEXT,
    sleep_s      INTEGER,
    deep_s       INTEGER,
    light_s      INTEGER,
    rem_s        INTEGER,
    awake_s      INTEGER,
    avg_hr       REAL,
    score        INTEGER,
    score_label  TEXT CHECK (score_label IS NULL OR length(score_label) <= 20),  -- an enum code
    fetched_at   TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX idx_sleep_end ON sleep_nights (sleep_end);

-- One row per night, filed under the day you woke up. Values in milliseconds.
CREATE TABLE hrv_nights (
    date                TEXT PRIMARY KEY CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    last_night_ms       INTEGER,
    last_night_high_ms  INTEGER,
    weekly_avg_ms       INTEGER,
    baseline_low_ms     INTEGER,
    baseline_high_ms    INTEGER,
    status              TEXT CHECK (status IS NULL OR length(status) <= 20),  -- an enum code
    fetched_at          TEXT NOT NULL
) WITHOUT ROWID;

-- The latest weigh-in of each day, entered in Garmin Connect. Garmin sends grams.
CREATE TABLE weights (
    date         TEXT PRIMARY KEY CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    weight_kg    REAL NOT NULL CHECK (weight_kg BETWEEN 20 AND 400),
    measured_at  TEXT NOT NULL,
    fetched_at   TEXT NOT NULL
) WITHOUT ROWID;

-- Which Garmin activity records which Hevy workout. Each side is used at most once, and the
-- link goes when either side is deleted.
CREATE TABLE session_links (
    workout_id   TEXT PRIMARY KEY REFERENCES workouts (id) ON DELETE CASCADE,
    activity_id  INTEGER NOT NULL UNIQUE REFERENCES activities (id) ON DELETE CASCADE,
    overlap_s    INTEGER NOT NULL CHECK (overlap_s >= 0)  -- 0 is allowed: rounding must never block a save
) WITHOUT ROWID;

-- Progress per date for the day-based sources: when each was last checked, whether it is
-- final, and failed tries, so one bad day cannot block the rest.
CREATE TABLE garmin_days (
    date           TEXT PRIMARY KEY CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    summary_at     TEXT,
    sleep_at       TEXT,
    hrv_at         TEXT,
    summary_done   INTEGER NOT NULL DEFAULT 0,
    sleep_done     INTEGER NOT NULL DEFAULT 0,
    hrv_done       INTEGER NOT NULL DEFAULT 0,
    summary_tries  INTEGER NOT NULL DEFAULT 0,
    sleep_tries    INTEGER NOT NULL DEFAULT 0,
    hrv_tries      INTEGER NOT NULL DEFAULT 0,
    hr_tries       INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX idx_days_summary_new ON garmin_days (date) WHERE summary_at IS NULL;
CREATE INDEX idx_days_sleep_new ON garmin_days (date) WHERE sleep_at IS NULL;
CREATE INDEX idx_days_hrv_new ON garmin_days (date) WHERE hrv_at IS NULL;

-- v_weekly reads v_sessions, so both are dropped and made again. v_weekly is unchanged.
DROP VIEW v_weekly;
DROP VIEW v_sessions;

-- As in 0001, plus the paired Garmin activity: two primary-key lookups per session.
CREATE VIEW v_sessions AS
SELECT
    'h-' || w.id AS id, 'lift' AS kind, w.id AS workout_id,
    w.title, w.notes, w.start_time, w.end_time, w.local_date, w.duration_s,
    (SELECT COUNT(*) FROM exercises e WHERE e.workout_id = w.id) AS exercise_count,
    (SELECT COUNT(*) FROM sets s WHERE s.workout_id = w.id AND s.type <> 'warmup') AS working_sets,
    (SELECT ROUND(SUM(m.volume_kg), 1) FROM v_set_metrics m WHERE m.workout_id = w.id) AS volume_kg,
    'g-' || l.activity_id AS paired_id,
    a.type_key AS activity_type, a.avg_hr, a.max_hr, a.calories
FROM workouts w
LEFT JOIN session_links l ON l.workout_id = w.id
LEFT JOIN activities a ON a.id = l.activity_id;

-- Weeks start on Monday.
CREATE VIEW v_weekly AS
SELECT
    date(local_date, 'weekday 0', '-6 days') AS week_start,
    COUNT(*) AS sessions,
    SUM(duration_s) AS duration_s,
    SUM(working_sets) AS working_sets,
    ROUND(SUM(volume_kg), 1) AS volume_kg
FROM v_sessions
GROUP BY week_start;

-- Garmin activities with no Hevy workout, such as runs and walks. Not a UNION with
-- v_sessions: SQLite would then work out every workout's sets for each page.
CREATE VIEW v_activity_sessions AS
SELECT
    'g-' || a.id AS id, 'activity' AS kind, a.id AS activity_id, a.type_key AS activity_type,
    a.start_time, a.end_time, a.local_date, CAST(ROUND(a.elapsed_s) AS INTEGER) AS duration_s,
    a.distance_m, a.avg_hr, a.max_hr, a.calories
FROM activities a
WHERE NOT EXISTS (SELECT 1 FROM session_links l WHERE l.activity_id = a.id);

-- One row per date. A date filter reaches garmin_days' primary key.
CREATE VIEW v_daily_health AS
SELECT g.date,
    d.resting_hr, d.bb_at_wake, d.stress_avg, d.steps,
    n.sleep_s, n.deep_s, n.light_s, n.rem_s, n.awake_s, n.score AS sleep_score,
    n.score_label AS sleep_label, n.avg_hr AS sleep_avg_hr, n.sleep_start, n.sleep_end,
    h.last_night_ms AS hrv_ms, h.weekly_avg_ms AS hrv_weekly_ms, h.status AS hrv_status,
    h.baseline_low_ms AS hrv_baseline_low_ms, h.baseline_high_ms AS hrv_baseline_high_ms,
    wt.weight_kg
FROM garmin_days g
LEFT JOIN daily_summary d ON d.date = g.date
LEFT JOIN sleep_nights n ON n.date = g.date
LEFT JOIN hrv_nights h ON h.date = g.date
LEFT JOIN weights wt ON wt.date = g.date;

-- Averages over the 7 calendar days up to each date, however many have data. Subqueries
-- rather than window functions, so a date filter still reaches the tables.
CREATE VIEW v_daily_rolling AS
SELECT g.date,
    (SELECT ROUND(AVG(x.weight_kg), 2) FROM weights x WHERE x.date BETWEEN date(g.date, '-6 days') AND g.date) AS weight_avg_7d,
    (SELECT COUNT(*) FROM weights x WHERE x.date BETWEEN date(g.date, '-6 days') AND g.date) AS weigh_ins_7d,
    (SELECT ROUND(AVG(x.resting_hr), 1) FROM daily_summary x WHERE x.date BETWEEN date(g.date, '-6 days') AND g.date) AS resting_hr_avg_7d,
    (SELECT ROUND(AVG(x.last_night_ms), 1) FROM hrv_nights x WHERE x.date BETWEEN date(g.date, '-6 days') AND g.date) AS hrv_avg_7d,
    (SELECT ROUND(AVG(x.sleep_s)) FROM sleep_nights x WHERE x.date BETWEEN date(g.date, '-6 days') AND g.date) AS sleep_avg_7d
FROM garmin_days g;

-- Weeks start on Monday, as in v_weekly. Counts show how much each average rests on.
CREATE VIEW v_weekly_health AS
SELECT date(date, 'weekday 0', '-6 days') AS week_start,
    COUNT(sleep_s) AS nights, ROUND(AVG(sleep_s)) AS sleep_s,
    ROUND(AVG(hrv_ms), 1) AS hrv_ms, ROUND(AVG(resting_hr), 1) AS resting_hr,
    COUNT(weight_kg) AS weigh_ins, ROUND(AVG(weight_kg), 2) AS weight_kg
FROM v_daily_health
GROUP BY week_start;
