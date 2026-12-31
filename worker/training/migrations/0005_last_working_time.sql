-- Migration 0005: "last time" means the last time with working sets (Phase 5).
-- Replaces the view from 0003 with the same columns: no table changes, so the Worker and the page
-- keep working either side of it.
DROP VIEW v_exercise_compare;

-- One row per exercise that can be compared: a known Hevy exercise of a weight or reps type with
-- at least one working set (warm-ups never count). Always read it filtered by workout: an exercise
-- done for the first time looks through every earlier workout, so reading all rows is very slow.
--
-- "Last time" is the most recent earlier workout with the same title (trimmed, any case) that has a
-- working set of the same exercise; failing that, the most recent on any day. A workout where it
-- was only warmed up is passed over (new in 0005). Within that workout, every row of the exercise
-- counts, so one done twice gives its heavier row.
--
-- basis 'weight' (weighted, not yet looked up, or weighted bodyweight, where the logged weight is
-- the added weight): top working weight, then working reps at it. basis 'reps' (reps only): all
-- working reps. Assisted, timed and distance exercises have no row.
CREATE VIEW v_exercise_compare AS
SELECT
    e.workout_id,
    e.position AS exercise_position,
    CASE WHEN COALESCE(t.type, 'weight_reps') = 'reps_only' THEN 'reps' ELSE 'weight' END AS basis,
    pw.id IS NULL AS first_time,
    pw.local_date AS prev_date,
    COALESCE(trim(w.title) <> '' AND lower(trim(pw.title)) = lower(trim(w.title)), 0) AS same_title,
    (SELECT MAX(s.weight_kg) FROM sets s
     WHERE s.workout_id = e.workout_id AND s.exercise_position = e.position AND s.type <> 'warmup') AS top_kg,
    (SELECT MAX(s.weight_kg) FROM exercises pe
     JOIN sets s ON s.workout_id = pe.workout_id AND s.exercise_position = pe.position
     WHERE pe.workout_id = pw.id AND pe.template_id = e.template_id AND s.type <> 'warmup') AS prev_top_kg,
    (SELECT SUM(s.reps) FROM sets s
     WHERE s.workout_id = e.workout_id AND s.exercise_position = e.position AND s.type <> 'warmup'
       AND s.weight_kg = (SELECT MAX(x.weight_kg) FROM sets x
                          WHERE x.workout_id = e.workout_id AND x.exercise_position = e.position AND x.type <> 'warmup')) AS reps_at_top,
    (SELECT SUM(s.reps) FROM exercises pe
     JOIN sets s ON s.workout_id = pe.workout_id AND s.exercise_position = pe.position
     WHERE pe.workout_id = pw.id AND pe.template_id = e.template_id AND s.type <> 'warmup'
       AND s.weight_kg = (SELECT MAX(x.weight_kg) FROM exercises xe
                          JOIN sets x ON x.workout_id = xe.workout_id AND x.exercise_position = xe.position
                          WHERE xe.workout_id = pw.id AND xe.template_id = e.template_id AND x.type <> 'warmup')) AS prev_reps_at_top,
    (SELECT SUM(s.reps) FROM sets s
     WHERE s.workout_id = e.workout_id AND s.exercise_position = e.position AND s.type <> 'warmup') AS reps_total,
    (SELECT SUM(s.reps) FROM exercises pe
     JOIN sets s ON s.workout_id = pe.workout_id AND s.exercise_position = pe.position
     WHERE pe.workout_id = pw.id AND pe.template_id = e.template_id AND s.type <> 'warmup') AS prev_reps_total
FROM exercises e
JOIN workouts w ON w.id = e.workout_id
LEFT JOIN exercise_templates t ON t.id = e.template_id
LEFT JOIN workouts pw ON pw.id = COALESCE(
    (SELECT x.id FROM workouts x
     WHERE (x.start_time, x.id) < (w.start_time, w.id)
       AND trim(w.title) <> '' AND lower(trim(x.title)) = lower(trim(w.title))
       AND EXISTS (SELECT 1 FROM exercises xe
                   JOIN sets xs ON xs.workout_id = xe.workout_id AND xs.exercise_position = xe.position AND xs.type <> 'warmup'
                   WHERE xe.workout_id = x.id AND xe.template_id = e.template_id)
     ORDER BY x.start_time DESC, x.id DESC LIMIT 1),
    (SELECT x.id FROM workouts x
     WHERE (x.start_time, x.id) < (w.start_time, w.id)
       AND EXISTS (SELECT 1 FROM exercises xe
                   JOIN sets xs ON xs.workout_id = xe.workout_id AND xs.exercise_position = xe.position AND xs.type <> 'warmup'
                   WHERE xe.workout_id = x.id AND xe.template_id = e.template_id)
     ORDER BY x.start_time DESC, x.id DESC LIMIT 1))
WHERE e.template_id IS NOT NULL
  AND COALESCE(t.type, 'weight_reps') IN ('weight_reps', 'bodyweight_reps', 'reps_only')
  AND EXISTS (SELECT 1 FROM sets s
              WHERE s.workout_id = e.workout_id AND s.exercise_position = e.position AND s.type <> 'warmup');
