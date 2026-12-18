-- Hevy data and the shared sync state. Garmin tables come in a later migration.
-- Once applied remotely, never edit this file: add a new numbered one.

CREATE TABLE workouts (
    id          TEXT PRIMARY KEY,
    title       TEXT NOT NULL,
    notes       TEXT,
    start_time  TEXT NOT NULL,      -- UTC, ISO 8601
    end_time    TEXT,
    local_date  TEXT NOT NULL,      -- YYYY-MM-DD in Europe/London
    duration_s  INTEGER,
    updated_at  TEXT NOT NULL       -- Hevy's own timestamp, used to skip unchanged workouts
);
CREATE INDEX idx_workouts_start ON workouts (start_time);
CREATE INDEX idx_workouts_date ON workouts (local_date);

-- A row with fetched_at NULL has been seen in a workout but not yet looked up.
CREATE TABLE exercise_templates (
    id              TEXT PRIMARY KEY,
    title           TEXT,
    type            TEXT,
    primary_muscle  TEXT,
    fetched_at      INTEGER,
    attempts        INTEGER NOT NULL DEFAULT 0  -- failed lookups, so one bad ID cannot block the rest
);
CREATE INDEX idx_templates_pending ON exercise_templates (id) WHERE fetched_at IS NULL;

-- WITHOUT ROWID: the primary key is also the index that finds a workout's children.
CREATE TABLE exercises (
    workout_id   TEXT NOT NULL REFERENCES workouts (id) ON DELETE CASCADE,
    position     INTEGER NOT NULL,
    title        TEXT NOT NULL,
    template_id  TEXT REFERENCES exercise_templates (id),
    superset     INTEGER,
    notes        TEXT,
    PRIMARY KEY (workout_id, position)
) WITHOUT ROWID;
CREATE INDEX idx_exercises_template ON exercises (template_id);

CREATE TABLE sets (
    workout_id         TEXT NOT NULL,
    exercise_position  INTEGER NOT NULL,
    position           INTEGER NOT NULL,
    type               TEXT NOT NULL CHECK (type IN ('normal', 'warmup', 'dropset', 'failure')),
    weight_kg          REAL,
    reps               REAL,
    distance_m         REAL,
    duration_s         REAL,
    rpe                REAL,
    custom_metric      REAL,
    PRIMARY KEY (workout_id, exercise_position, position),
    FOREIGN KEY (workout_id, exercise_position)
        REFERENCES exercises (workout_id, position) ON DELETE CASCADE
) WITHOUT ROWID;

-- Workouts Hevy sent without a usable date or exercise list. Cleared once a good copy arrives.
CREATE TABLE unreadable_workouts (id TEXT PRIMARY KEY) WITHOUT ROWID;

-- Progress and results per source, e.g. ('hevy', 'cursor', '2026-...').
CREATE TABLE sync_state (
    source  TEXT NOT NULL,
    key     TEXT NOT NULL,
    value   TEXT,
    PRIMARY KEY (source, key)
) WITHOUT ROWID;

-- One row. Times are milliseconds since 1970.
CREATE TABLE sync_lock (
    id            INTEGER PRIMARY KEY CHECK (id = 1),
    locked_until  INTEGER NOT NULL DEFAULT 0,
    started_at    INTEGER NOT NULL DEFAULT 0,
    owner         TEXT,
    rerun         INTEGER NOT NULL DEFAULT 0
);
INSERT INTO sync_lock (id) VALUES (1);

-- Volume and estimated 1RM per set. Only plain weighted exercises count: for assisted or
-- weighted bodyweight moves the logged weight is not the weight lifted. An exercise that is
-- not looked up yet is treated as weighted.
CREATE VIEW v_set_metrics AS
SELECT
    s.workout_id, s.exercise_position, s.position, s.type,
    s.weight_kg, s.reps, s.distance_m, s.duration_s, s.rpe, s.custom_metric,
    CASE WHEN s.type <> 'warmup' AND COALESCE(t.type, 'weight_reps') = 'weight_reps'
        THEN s.weight_kg * s.reps
    END AS volume_kg,
    CASE WHEN s.type <> 'warmup' AND COALESCE(t.type, 'weight_reps') = 'weight_reps' AND s.weight_kg > 0
        THEN CASE
            WHEN s.reps = 1 THEN s.weight_kg
            WHEN s.reps BETWEEN 2 AND 12 THEN ROUND(s.weight_kg * (1 + s.reps / 30.0), 1)
        END
    END AS e1rm_kg
FROM sets s
JOIN exercises e ON e.workout_id = s.workout_id AND e.position = s.exercise_position
LEFT JOIN exercise_templates t ON t.id = e.template_id;

-- Subqueries, not joins, so reading the newest 20 sessions touches only their own sets.
CREATE VIEW v_sessions AS
SELECT
    'h-' || w.id AS id, 'lift' AS kind, w.id AS workout_id,
    w.title, w.notes, w.start_time, w.end_time, w.local_date, w.duration_s,
    (SELECT COUNT(*) FROM exercises e WHERE e.workout_id = w.id) AS exercise_count,
    (SELECT COUNT(*) FROM sets s WHERE s.workout_id = w.id AND s.type <> 'warmup') AS working_sets,
    (SELECT ROUND(SUM(m.volume_kg), 1) FROM v_set_metrics m WHERE m.workout_id = w.id) AS volume_kg
FROM workouts w;

-- Best 1RM per exercise per workout. CROSS JOIN makes SQLite start from the workouts, and
-- grouping by local_date lets a date filter reach them; otherwise every set ever is read.
CREATE VIEW v_exercise_e1rm AS
SELECT
    w.local_date, w.start_time, w.id AS workout_id, e.template_id, MAX(e.title) AS title,
    MAX((SELECT MAX(m.e1rm_kg) FROM v_set_metrics m
         WHERE m.workout_id = e.workout_id AND m.exercise_position = e.position)) AS e1rm_kg
FROM workouts w
CROSS JOIN exercises e ON e.workout_id = w.id
GROUP BY w.local_date, w.start_time, w.id, COALESCE(e.template_id, e.title)
HAVING e1rm_kg IS NOT NULL;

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
