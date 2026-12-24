// Database reads and writes. All values are bound, never built into the SQL.
// Lists travel as one JSON parameter through json_each, because D1 allows only
// 100 parameters per query. Functions returning statements are run by the caller in one
// batch(), which is all-or-nothing and counts as a single query.

// Adds or updates workouts and replaces their exercises and sets.
// Never use INSERT OR REPLACE here: it would delete the workout, and every set with it.
export function saveWorkouts(db, items) {
    const workouts = JSON.stringify(items.map(item => item.workout));
    const exercises = JSON.stringify(items.flatMap(item => item.exercises));
    const sets = JSON.stringify(items.flatMap(item => item.sets));
    return [
        db.prepare(`
            INSERT INTO workouts (id, title, notes, start_time, end_time, local_date, duration_s, updated_at)
            SELECT value ->> 'id', value ->> 'title', value ->> 'notes', value ->> 'start_time',
                   value ->> 'end_time', value ->> 'local_date', value ->> 'duration_s', value ->> 'updated_at'
            FROM json_each(?) WHERE true
            ON CONFLICT (id) DO UPDATE SET
                title = excluded.title, notes = excluded.notes, start_time = excluded.start_time,
                end_time = excluded.end_time, local_date = excluded.local_date,
                duration_s = excluded.duration_s, updated_at = excluded.updated_at
        `).bind(workouts),
        db.prepare(`
            DELETE FROM exercises WHERE workout_id IN (SELECT value ->> 'id' FROM json_each(?))
        `).bind(workouts),
        db.prepare(`
            INSERT INTO exercise_templates (id)
            SELECT DISTINCT value ->> 'template_id' FROM json_each(?)
            WHERE value ->> 'template_id' IS NOT NULL
            ON CONFLICT (id) DO NOTHING
        `).bind(exercises),
        db.prepare(`
            INSERT INTO exercises (workout_id, position, title, template_id, superset, notes)
            SELECT value ->> 'workout_id', value ->> 'position', value ->> 'title',
                   value ->> 'template_id', value ->> 'superset', value ->> 'notes'
            FROM json_each(?)
        `).bind(exercises),
        db.prepare(`
            INSERT INTO sets (workout_id, exercise_position, position, type, weight_kg, reps,
                              distance_m, duration_s, rpe, custom_metric)
            SELECT value ->> 'workout_id', value ->> 'exercise_position', value ->> 'position',
                   value ->> 'type', value ->> 'weight_kg', value ->> 'reps', value ->> 'distance_m',
                   value ->> 'duration_s', value ->> 'rpe', value ->> 'custom_metric'
            FROM json_each(?)
        `).bind(sets),
    ];
}

// The IDs, out of the given workouts, whose stored copy is already as new or newer.
export async function findCurrent(db, workouts) {
    const { results } = await db.prepare(`
        SELECT w.id FROM json_each(?) AS incoming
        JOIN workouts w ON w.id = incoming.value ->> 'id'
        WHERE w.updated_at >= incoming.value ->> 'updated_at'
    `).bind(JSON.stringify(workouts.map(({ id, updated_at }) => ({ id, updated_at })))).all();
    return new Set(results.map(row => row.id));
}

export function deleteWorkouts(db, ids) {
    return db.prepare('DELETE FROM workouts WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids));
}

export function markUnreadable(db, ids) {
    return db.prepare(`
        INSERT INTO unreadable_workouts (id) SELECT value FROM json_each(?) WHERE true ON CONFLICT DO NOTHING
    `).bind(JSON.stringify(ids));
}

export function clearUnreadable(db, ids) {
    return db.prepare('DELETE FROM unreadable_workouts WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids));
}

export async function countWorkouts(db) {
    return db.prepare('SELECT COUNT(*) AS n FROM workouts').first('n');
}

export async function pendingTemplates(db, limit) {
    const { results } = await db.prepare(
        'SELECT id FROM exercise_templates WHERE fetched_at IS NULL ORDER BY attempts, id LIMIT ?'
    ).bind(limit).all();
    return results.map(row => row.id);
}

export function saveTemplate(db, id, fields) {
    return db.prepare(`
        UPDATE exercise_templates SET title = ?, type = ?, primary_muscle = ?, fetched_at = ? WHERE id = ?
    `).bind(fields?.title ?? null, fields?.type ?? null, fields?.primary_muscle ?? null, Date.now(), id);
}

export function templateFailed(db, id) {
    return db.prepare('UPDATE exercise_templates SET attempts = attempts + 1 WHERE id = ?').bind(id);
}

export async function readState(db, source) {
    const { results } = await db.prepare('SELECT key, value FROM sync_state WHERE source = ?').bind(source).all();
    return Object.fromEntries(results.map(row => [row.key, row.value]));
}

export function writeState(db, source, values) {
    return db.prepare(`
        INSERT INTO sync_state (source, key, value)
        SELECT ?, key, value FROM json_each(?) WHERE true
        ON CONFLICT (source, key) DO UPDATE SET value = excluded.value
    `).bind(source, JSON.stringify(values));
}

// ---- Pairing range ----
// Workouts and activities whose times changed must be paired again (pairing.js). Each save
// widens one pending range in its own batch, so the range can never miss a change that was
// saved. MIN and MAX in the upsert mean two saves in one run never overwrite each other.
const WIDEN = `
    INSERT INTO sync_state (source, key, value)
    SELECT 'pairing', 'from', min(f) FROM span WHERE f IS NOT NULL HAVING min(f) IS NOT NULL
    UNION ALL
    SELECT 'pairing', 'to', max(t) FROM span WHERE t IS NOT NULL HAVING max(t) IS NOT NULL
    ON CONFLICT (source, key) DO UPDATE SET
        value = CASE WHEN key = 'from' THEN min(value, excluded.value) ELSE max(value, excluded.value) END`;

// Covers [from, to] (new times) and the stored times of the given workouts and activities
// (old times, read before the change in the same batch).
export function widenPairing(db, { from = null, to = null, workoutIds = [], activityIds = [] }) {
    return db.prepare(`
        WITH span(f, t) AS (
            SELECT start_time, coalesce(end_time, start_time) FROM workouts WHERE id IN (SELECT value FROM json_each(?1))
            UNION ALL
            SELECT start_time, coalesce(end_time, start_time) FROM activities WHERE id IN (SELECT value FROM json_each(?2))
            UNION ALL
            SELECT ?3, coalesce(?4, ?3) WHERE ?3 IS NOT NULL)
        ${WIDEN}
    `).bind(JSON.stringify(workoutIds), JSON.stringify(activityIds), from, to);
}

// A workout or activity whose times changed loses its link in the same batch that widens the
// range, before the new times are saved. A kept link (pairing.js) is then always one whose
// sides have not moved since it was made, so it still overlaps; the freed partner is re-paired
// in its own part of the range (a range over 120 days is done in parts).
export function unlinkMovedWorkouts(db, workouts) {
    return db.prepare(`
        DELETE FROM session_links WHERE workout_id IN (
            SELECT w.id FROM json_each(?) i JOIN workouts w ON w.id = i.value ->> 'id'
            WHERE w.start_time IS NOT i.value ->> 'start_time' OR w.end_time IS NOT i.value ->> 'end_time')
    `).bind(JSON.stringify(workouts.map(({ id, start_time, end_time }) => ({ id, start_time, end_time }))));
}

// ---- Garmin (migration 0002) ----
// Rows arrive already cleaned by garmin.js. Every SQL text below is fixed; values are bound.

// What the gate needs, in one batch: Garmin's state, the latest workout still waiting for its
// watch recording, and whether last night's sleep is in.
export function gateReads(db, now, today) {
    return [
        db.prepare("SELECT key, value FROM sync_state WHERE source = 'garmin'"),
        db.prepare(`
            SELECT MAX(w.end_time) AS end_time FROM workouts w
            WHERE w.start_time >= ? AND w.end_time BETWEEN ? AND ?
              AND NOT EXISTS (
                  SELECT 1 FROM session_links l
                  JOIN activities a ON a.id = l.activity_id
                  JOIN activity_hr h ON h.activity_id = a.id
                  WHERE l.workout_id = w.id AND a.avg_hr IS NOT NULL AND h.complete = 1)
        `).bind(new Date(now - 36 * 3_600_000).toISOString(), new Date(now - 12 * 3_600_000).toISOString(),
            new Date(now - 30 * 60_000).toISOString()),
        db.prepare('SELECT 1 AS slept FROM sleep_nights WHERE date = ?').bind(today),
    ];
}

// Stores history_start once, from the first Hevy workout, after Hevy's import has finished.
// INSERT OR IGNORE is safe here: sync_state is not a parent table.
export function setHistoryStart(db) {
    return db.prepare(`
        INSERT OR IGNORE INTO sync_state (source, key, value)
        SELECT 'garmin', 'history_start', first FROM (SELECT MIN(local_date) AS first FROM workouts)
        WHERE first IS NOT NULL
          AND EXISTS (SELECT 1 FROM sync_state WHERE source = 'hevy' AND key = 'imported' AND value = 'yes')
    `);
}

// Adds a progress row for every date from the earliest still missing to `last`: history_start
// if its row is missing, the day after the newest row if days were skipped, else `recentFrom`.
export function fillDays(db, recentFrom, last) {
    return db.prepare(`
        WITH RECURSIVE
            hs(d) AS (SELECT value FROM sync_state WHERE source = 'garmin' AND key = 'history_start'
                      AND NOT EXISTS (SELECT 1 FROM garmin_days WHERE date = value)),
            nx(d) AS (SELECT date(MAX(date), '+1 day') FROM garmin_days),
            first(d) AS (SELECT min(?1, coalesce((SELECT d FROM hs), ?1), coalesce((SELECT d FROM nx), ?1))),
            days(date) AS (SELECT d FROM first UNION ALL SELECT date(date, '+1 day') FROM days WHERE date < ?2)
        INSERT INTO garmin_days (date) SELECT date FROM days WHERE true ON CONFLICT (date) DO NOTHING
    `).bind(recentFrom, last);
}

// What the recent unit has to do: day sources not done in the window. Summaries come newest
// first, plus the oldest open one on its own.
export function recentTodo(db, from, today, last) {
    return [
        db.prepare(`
            SELECT date FROM garmin_days WHERE date BETWEEN ? AND ? AND summary_done = 0 AND summary_tries < 3
            ORDER BY date DESC LIMIT 3
        `).bind(from, today),
        db.prepare(`
            SELECT date FROM garmin_days WHERE date BETWEEN ? AND ? AND summary_done = 0 AND summary_tries < 3
            ORDER BY date LIMIT 1
        `).bind(from, today),
        db.prepare(`
            SELECT MIN(date) AS sleep_from FROM garmin_days WHERE date BETWEEN ? AND ? AND sleep_done = 0 AND sleep_tries < 3
        `).bind(from, last),
        db.prepare(`
            SELECT MIN(date) AS hrv_from FROM garmin_days WHERE date BETWEEN ? AND ? AND hrv_done = 0 AND hrv_tries < 3
        `).bind(from, last),
    ];
}

// After a gap longer than the recent window (an expired key, say), days older than the window
// were added but never read. The history unit reads them, so it is switched back on, and weight
// is read again from the top. During the first load (history_done not yet 'yes') nothing changes.
export function reopenHistory(db, recentFrom) {
    return db.prepare(`
        DELETE FROM sync_state WHERE source = 'garmin' AND key IN ('history_done', 'weight_done', 'weight_back_to', 'weight_tries')
          AND EXISTS (SELECT 1 FROM sync_state WHERE source = 'garmin' AND key = 'history_done' AND value = 'yes')
          AND EXISTS (SELECT 1 FROM garmin_days WHERE date < ?
                      AND date >= (SELECT value FROM sync_state WHERE source = 'garmin' AND key = 'history_start')
                      AND ((summary_at IS NULL AND summary_tries < 3) OR (sleep_at IS NULL AND sleep_tries < 3)
                           OR (hrv_at IS NULL AND hrv_tries < 3)))
    `).bind(recentFrom);
}

// Activities whose curve is still wanted: every activity paired with a workout, and unpaired
// ones with heart rate that are not walks (auto-detected walks would add hundreds of calls for
// curves nobody asked for, design Q2). A curve fetched two or more days after the day the
// activity ended is final. The end's London date is taken as UTC plus an hour: right in summer,
// and in winter at worst a day late for a session ending after 23:00, which only means one more
// read. An activity is given up once any day it touches has failed three times: the end's day
// is read first, so a session across midnight whose second day keeps failing would otherwise
// never raise its first day's count. `lo`, `hi` and `onlyNew` are SQL expressions (placeholders or columns), never values.
// `onlyNew` (the history unit) leaves out curves already fetched once: re-reading a recent,
// unfinished curve is the recent unit's job, and must not hold the history load open.
const hrQueue = (lo, hi, onlyNew) => `
    FROM activities a
    JOIN garmin_days g ON g.date = a.local_date
    LEFT JOIN activity_hr h ON h.activity_id = a.id
    WHERE a.local_date BETWEEN ${lo} AND ${hi} AND a.end_time IS NOT NULL
      AND (EXISTS (SELECT 1 FROM session_links l WHERE l.activity_id = a.id)
           OR (a.avg_hr IS NOT NULL AND coalesce(a.type_key, '') <> 'walking'))
      AND (h.activity_id IS NULL OR (${onlyNew} = 0 AND h.complete = 0
           AND substr(h.fetched_at, 1, 10) < date(max(a.local_date, date(a.end_time, '+1 hour')), '+2 days')))
      AND g.hr_tries < 3
      AND NOT EXISTS (SELECT 1 FROM garmin_days e WHERE e.date = date(a.end_time, '+1 hour') AND e.date > a.local_date AND e.hr_tries >= 3)`;

export function heartRateQueue(db, from, to, onlyNew) {
    return db.prepare(`
        SELECT a.id, a.start_time, a.end_time, a.local_date ${hrQueue('?1', '?2', '?3')}
        ORDER BY a.start_time DESC LIMIT 12
    `).bind(from, to, onlyNew ? 1 : 0);
}

// How many curves the collector will still read, for /status: the recent unit's window (the
// last 14 days from history_start, up to tomorrow), which re-reads unfinished curves, and before
// it the history unit's, which reads only curves never fetched.
export function countHeartRateQueue(db, today) {
    return db.prepare(`
        WITH h(start) AS (SELECT (SELECT value FROM sync_state WHERE source = 'garmin' AND key = 'history_start')),
        b(hs, rf, hi) AS (SELECT start, CASE WHEN start IS NULL THEN date(?1, '-13 days') ELSE max(start, date(?1, '-13 days')) END,
                                 date(?1, '+1 day') FROM h)
        SELECT (SELECT COUNT(*) ${hrQueue('(SELECT rf FROM b)', '(SELECT hi FROM b)', '0')})
             + (SELECT COUNT(*) ${hrQueue('(SELECT hs FROM b)', "(SELECT date(rf, '-1 day') FROM b)", '1')}) AS n
    `).bind(today);
}

// What the history unit has to do, newest first, from history_start to `today`.
export function historyTodo(db, from, today) {
    return [
        db.prepare('SELECT MAX(date) AS d FROM garmin_days WHERE sleep_at IS NULL AND date BETWEEN ? AND ? AND sleep_tries < 3').bind(from, today),
        db.prepare('SELECT MAX(date) AS d FROM garmin_days WHERE hrv_at IS NULL AND date BETWEEN ? AND ? AND hrv_tries < 3').bind(from, today),
        db.prepare(`
            SELECT date FROM garmin_days WHERE summary_at IS NULL AND date BETWEEN ? AND ? AND summary_tries < 3
            ORDER BY date DESC LIMIT 30
        `).bind(from, today),
    ];
}

// The first statement counts activities not stored before, for the recent unit's paging.
// A new activity's date gets its heart-rate tries back, so earlier failures cannot block it.
// The id filter matters: SQLite would make up an id for a NULL one.
export function saveActivities(db, rows) {
    const json = JSON.stringify(rows);
    return [
        db.prepare(`
            SELECT COUNT(*) AS unseen FROM json_each(?)
            WHERE (value ->> 'id') > 0 AND (value ->> 'id') NOT IN (SELECT id FROM activities)
        `).bind(json),
        db.prepare(`
            UPDATE garmin_days SET hr_tries = 0
            WHERE date IN (SELECT value ->> 'local_date' FROM json_each(?)
                           WHERE (value ->> 'id') > 0 AND (value ->> 'id') NOT IN (SELECT id FROM activities))
        `).bind(json),
        // Pairing: activities that are new, moved, or gained or lost heart rate; old and new times.
        db.prepare(`
            WITH incoming AS (
                SELECT value ->> 'id' AS id, value ->> 'start_time' AS s, value ->> 'end_time' AS e, value ->> 'avg_hr' AS hr
                FROM json_each(?) WHERE (value ->> 'id') > 0),
            changed AS (
                SELECT i.s, i.e, a.start_time AS os, a.end_time AS oe FROM incoming i LEFT JOIN activities a ON a.id = i.id
                WHERE a.id IS NULL OR a.start_time IS NOT i.s OR a.end_time IS NOT i.e OR (a.avg_hr IS NULL) <> (i.hr IS NULL)),
            span(f, t) AS (
                SELECT s, coalesce(e, s) FROM changed
                UNION ALL SELECT os, coalesce(oe, os) FROM changed WHERE os IS NOT NULL)
            ${WIDEN}
        `).bind(json),
        // A moved or trimmed activity loses its link and its curve, which was cut to the old
        // times: the heart-rate queue then reads it again.
        db.prepare(`
            DELETE FROM session_links WHERE activity_id IN (
                SELECT a.id FROM json_each(?) i JOIN activities a ON a.id = i.value ->> 'id'
                WHERE a.start_time IS NOT i.value ->> 'start_time' OR a.end_time IS NOT i.value ->> 'end_time')
        `).bind(json),
        db.prepare(`
            DELETE FROM activity_hr WHERE activity_id IN (
                SELECT a.id FROM json_each(?) i JOIN activities a ON a.id = i.value ->> 'id'
                WHERE a.start_time IS NOT i.value ->> 'start_time' OR a.end_time IS NOT i.value ->> 'end_time')
        `).bind(json),
        db.prepare(`
            INSERT INTO activities (id, type_key, parent_type_id, start_time, end_time, local_date, elapsed_s,
                duration_s, moving_s, distance_m, avg_speed_mps, calories, avg_hr, max_hr,
                zone1_s, zone2_s, zone3_s, zone4_s, zone5_s, aerobic_te, anaerobic_te, te_label,
                moderate_min, vigorous_min, bb_change, steps, total_sets, total_reps, is_manual, fetched_at)
            SELECT value ->> 'id', value ->> 'type_key', value ->> 'parent_type_id', value ->> 'start_time',
                value ->> 'end_time', value ->> 'local_date', value ->> 'elapsed_s', value ->> 'duration_s',
                value ->> 'moving_s', value ->> 'distance_m', value ->> 'avg_speed_mps', value ->> 'calories',
                value ->> 'avg_hr', value ->> 'max_hr', value ->> 'zone1_s', value ->> 'zone2_s', value ->> 'zone3_s',
                value ->> 'zone4_s', value ->> 'zone5_s', value ->> 'aerobic_te', value ->> 'anaerobic_te',
                value ->> 'te_label', value ->> 'moderate_min', value ->> 'vigorous_min', value ->> 'bb_change',
                value ->> 'steps', value ->> 'total_sets', value ->> 'total_reps', value ->> 'is_manual', value ->> 'fetched_at'
            FROM json_each(?) WHERE (value ->> 'id') > 0
            ON CONFLICT (id) DO UPDATE SET
                type_key = excluded.type_key, parent_type_id = excluded.parent_type_id,
                start_time = excluded.start_time, end_time = excluded.end_time, local_date = excluded.local_date,
                elapsed_s = excluded.elapsed_s, duration_s = excluded.duration_s, moving_s = excluded.moving_s,
                distance_m = excluded.distance_m, avg_speed_mps = excluded.avg_speed_mps, calories = excluded.calories,
                avg_hr = excluded.avg_hr, max_hr = excluded.max_hr, zone1_s = excluded.zone1_s,
                zone2_s = excluded.zone2_s, zone3_s = excluded.zone3_s, zone4_s = excluded.zone4_s,
                zone5_s = excluded.zone5_s, aerobic_te = excluded.aerobic_te, anaerobic_te = excluded.anaerobic_te,
                te_label = excluded.te_label, moderate_min = excluded.moderate_min,
                vigorous_min = excluded.vigorous_min, bb_change = excluded.bb_change, steps = excluded.steps,
                total_sets = excluded.total_sets, total_reps = excluded.total_reps, is_manual = excluded.is_manual,
                fetched_at = excluded.fetched_at
        `).bind(json),
    ];
}

// Activities newer than `after` that Garmin no longer lists. `keep` holds every ID Garmin sent,
// cleaned or not, so an item that failed cleaning never loses its stored row.
// Returns two statements: the pairing range is widened by what is about to go.
export function deleteMissingActivities(db, after, keep) {
    const ids = JSON.stringify(keep);
    return [
        db.prepare(`
            WITH span(f, t) AS (
                SELECT start_time, coalesce(end_time, start_time) FROM activities
                WHERE start_time > ? AND id NOT IN (SELECT value FROM json_each(?)))
            ${WIDEN}
        `).bind(after, ids),
        db.prepare('DELETE FROM activities WHERE start_time > ? AND id NOT IN (SELECT value FROM json_each(?))').bind(after, ids),
    ];
}

export function saveSummary(db, row) {
    return db.prepare(`
        INSERT INTO daily_summary (date, resting_hr, bb_at_wake, stress_avg, steps, moderate_min, vigorous_min, fetched_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (date) DO UPDATE SET
            resting_hr = excluded.resting_hr, bb_at_wake = excluded.bb_at_wake, stress_avg = excluded.stress_avg,
            steps = excluded.steps, moderate_min = excluded.moderate_min, vigorous_min = excluded.vigorous_min,
            fetched_at = excluded.fetched_at
    `).bind(row.date, row.resting_hr, row.bb_at_wake, row.stress_avg, row.steps, row.moderate_min, row.vigorous_min, row.fetched_at);
}

export function saveSleep(db, rows) {
    return db.prepare(`
        INSERT INTO sleep_nights (date, sleep_start, sleep_end, sleep_s, deep_s, light_s, rem_s, awake_s, avg_hr, score, score_label, fetched_at)
        SELECT value ->> 'date', value ->> 'sleep_start', value ->> 'sleep_end', value ->> 'sleep_s', value ->> 'deep_s',
            value ->> 'light_s', value ->> 'rem_s', value ->> 'awake_s', value ->> 'avg_hr', value ->> 'score',
            value ->> 'score_label', value ->> 'fetched_at'
        FROM json_each(?) WHERE true
        ON CONFLICT (date) DO UPDATE SET
            sleep_start = excluded.sleep_start, sleep_end = excluded.sleep_end, sleep_s = excluded.sleep_s,
            deep_s = excluded.deep_s, light_s = excluded.light_s, rem_s = excluded.rem_s, awake_s = excluded.awake_s,
            avg_hr = excluded.avg_hr, score = excluded.score, score_label = excluded.score_label, fetched_at = excluded.fetched_at
    `).bind(JSON.stringify(rows));
}

export function saveHrv(db, rows) {
    return db.prepare(`
        INSERT INTO hrv_nights (date, last_night_ms, last_night_high_ms, weekly_avg_ms, baseline_low_ms, baseline_high_ms, status, fetched_at)
        SELECT value ->> 'date', value ->> 'last_night_ms', value ->> 'last_night_high_ms', value ->> 'weekly_avg_ms',
            value ->> 'baseline_low_ms', value ->> 'baseline_high_ms', value ->> 'status', value ->> 'fetched_at'
        FROM json_each(?) WHERE true
        ON CONFLICT (date) DO UPDATE SET
            last_night_ms = excluded.last_night_ms, last_night_high_ms = excluded.last_night_high_ms,
            weekly_avg_ms = excluded.weekly_avg_ms, baseline_low_ms = excluded.baseline_low_ms,
            baseline_high_ms = excluded.baseline_high_ms, status = excluded.status, fetched_at = excluded.fetched_at
    `).bind(JSON.stringify(rows));
}

// Nights in [from, to] that Garmin no longer has. Only called when its reply held at least one
// night, so an empty reply or a 204 never deletes anything.
export function deleteSleepNotIn(db, from, to, kept) {
    return db.prepare('DELETE FROM sleep_nights WHERE date BETWEEN ? AND ? AND date NOT IN (SELECT value FROM json_each(?))')
        .bind(from, to, JSON.stringify(kept));
}

export function deleteHrvNotIn(db, from, to, kept) {
    return db.prepare('DELETE FROM hrv_nights WHERE date BETWEEN ? AND ? AND date NOT IN (SELECT value FROM json_each(?))')
        .bind(from, to, JSON.stringify(kept));
}

// Weights are only added or updated: deletes stay off (design 1.6).
export function saveWeights(db, rows) {
    return db.prepare(`
        INSERT INTO weights (date, weight_kg, measured_at, fetched_at)
        SELECT value ->> 'date', value ->> 'weight_kg', value ->> 'measured_at', value ->> 'fetched_at'
        FROM json_each(?) WHERE true
        ON CONFLICT (date) DO UPDATE SET
            weight_kg = excluded.weight_kg, measured_at = excluded.measured_at, fetched_at = excluded.fetched_at
    `).bind(JSON.stringify(rows));
}

export function saveHeartRate(db, rows) {
    return db.prepare(`
        INSERT INTO activity_hr (activity_id, samples, sample_count, complete, fetched_at)
        SELECT value ->> 'activity_id', value ->> 'samples', value ->> 'sample_count', value ->> 'complete', value ->> 'fetched_at'
        FROM json_each(?) WHERE (value ->> 'activity_id') IN (SELECT id FROM activities)
        ON CONFLICT (activity_id) DO UPDATE SET
            samples = excluded.samples, sample_count = excluded.sample_count, complete = excluded.complete,
            fetched_at = excluded.fetched_at
    `).bind(JSON.stringify(rows));
}

// Progress per date. `marks` is [{ date, done }]; done never goes back from 1 to 0, and a
// successful read gives the date its tries back.
export function markSummary(db, now, marks) {
    return db.prepare(`
        UPDATE garmin_days SET summary_at = ?, summary_tries = 0, summary_done = max(summary_done, j.value ->> 'done')
        FROM json_each(?) AS j WHERE garmin_days.date = j.value ->> 'date'
    `).bind(now, JSON.stringify(marks));
}

export function markSleep(db, now, marks) {
    return db.prepare(`
        UPDATE garmin_days SET sleep_at = ?, sleep_tries = 0, sleep_done = max(sleep_done, j.value ->> 'done')
        FROM json_each(?) AS j WHERE garmin_days.date = j.value ->> 'date'
    `).bind(now, JSON.stringify(marks));
}

export function markHrv(db, now, marks) {
    return db.prepare(`
        UPDATE garmin_days SET hrv_at = ?, hrv_tries = 0, hrv_done = max(hrv_done, j.value ->> 'done')
        FROM json_each(?) AS j WHERE garmin_days.date = j.value ->> 'date'
    `).bind(now, JSON.stringify(marks));
}

export function resetHeartRateTries(db, dates) {
    return db.prepare('UPDATE garmin_days SET hr_tries = 0 WHERE date IN (SELECT value FROM json_each(?))').bind(JSON.stringify(dates));
}

// Tries are counted before a read, so a date that keeps failing, or keeps getting a run cut
// off, is given up after 3. `step` is +1 before a read and -1 to undo it.
export function countTries(db, source, dates, step) {
    const json = JSON.stringify(dates);
    if (source === 'summary') return db.prepare('UPDATE garmin_days SET summary_tries = max(0, summary_tries + ?) WHERE date IN (SELECT value FROM json_each(?))').bind(step, json);
    if (source === 'sleep') return db.prepare('UPDATE garmin_days SET sleep_tries = max(0, sleep_tries + ?) WHERE date IN (SELECT value FROM json_each(?))').bind(step, json);
    if (source === 'hrv') return db.prepare('UPDATE garmin_days SET hrv_tries = max(0, hrv_tries + ?) WHERE date IN (SELECT value FROM json_each(?))').bind(step, json);
    if (source === 'hr') return db.prepare('UPDATE garmin_days SET hr_tries = max(0, hr_tries + ?) WHERE date IN (SELECT value FROM json_each(?))').bind(step, json);
    throw new Error('unknown_source');
}
