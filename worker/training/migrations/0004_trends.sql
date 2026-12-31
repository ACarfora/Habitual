-- Migration 0004: each lift's latest figures, for the Lifts tab (Phase 5).
-- A view only: no table changes, so code from before this migration keeps working.

-- One row per exercise: a Hevy library exercise by its template, a custom one (no template) by
-- its title, so a custom "Squat (Barbell)" never counts as the library one. The row is the
-- exercise's latest workout, with:
--   - the last working set at the heaviest weight in that workout (the set columns are null when
--     that workout had only warm-ups of it, never a set from an older workout);
--   - that workout's best estimated 1RM for it (v_set_metrics: weighted exercises, working sets).
-- An exercise done twice in its latest workout counts both times.
CREATE VIEW v_lift_latest AS
-- With a single MAX(), SQLite takes the other columns from the row holding it: one pass over the
-- exercises gives each lift's latest workout, its name there and its date.
WITH latest AS (
    SELECT COALESCE(e.template_id, 'title:' || e.title) AS lift_key, e.template_id, e.title,
           w.id AS workout_id, MAX(w.start_time) AS start_time, w.local_date
    FROM exercises e
    JOIN workouts w ON w.id = e.workout_id
    GROUP BY lift_key
),
top_set AS (
    SELECT l.lift_key, s.weight_kg, s.reps, s.duration_s, s.distance_m,
           ROW_NUMBER() OVER (PARTITION BY l.lift_key
                              ORDER BY s.weight_kg DESC, e.position DESC, s.position DESC) AS n
    -- CROSS JOIN keeps this order: from each latest workout to its own sets, never all sets.
    FROM latest l
    CROSS JOIN exercises e ON e.workout_id = l.workout_id AND COALESCE(e.template_id, 'title:' || e.title) = l.lift_key
    CROSS JOIN sets s ON s.workout_id = e.workout_id AND s.exercise_position = e.position AND s.type <> 'warmup'
)
SELECT
    l.template_id, l.title, t.type, l.workout_id, l.start_time, l.local_date,
    ts.weight_kg, ts.reps, ts.duration_s, ts.distance_m,
    (SELECT MAX(m.e1rm_kg) FROM exercises e
     JOIN v_set_metrics m ON m.workout_id = e.workout_id AND m.exercise_position = e.position
     WHERE e.workout_id = l.workout_id AND COALESCE(e.template_id, 'title:' || e.title) = l.lift_key) AS e1rm_kg
FROM latest l
LEFT JOIN exercise_templates t ON t.id = l.template_id
LEFT JOIN top_set ts ON ts.lift_key = l.lift_key AND ts.n = 1;
