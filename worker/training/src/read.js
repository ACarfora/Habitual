// What the Training page reads. Figures come from the database views, not from here.

import { londonWallClockToIso, todayLondon, toLocalDate, weekRanges } from './dates.js';
import { countHeartRateQueue, countWorkouts, readState } from './db.js';
import { RequestError } from './errors.js';

const SESSIONS_PER_PAGE = 20;

// What /status shows about Garmin, in one batch: its state, then counts over small tables.
export function statusReads(db, today) {
    return [
        db.prepare("SELECT source, key, value FROM sync_state WHERE source IN ('garmin', 'garmin_history', 'pairing')"),
        db.prepare('SELECT COUNT(*) AS n FROM activities'),
        db.prepare('SELECT COUNT(*) AS n FROM session_links'),
        // Days the collector will still read: up to today (tomorrow's summary is only read once
        // the day is over) and not given up. A union of three single-column checks, so each
        // uses its partial index.
        db.prepare(`
            SELECT COUNT(*) AS n FROM (
                SELECT date FROM garmin_days WHERE summary_at IS NULL AND date <= ?1 AND summary_tries < 3
                UNION SELECT date FROM garmin_days WHERE sleep_at IS NULL AND date <= ?1 AND sleep_tries < 3
                UNION SELECT date FROM garmin_days WHERE hrv_at IS NULL AND date <= ?1 AND hrv_tries < 3)
        `).bind(today),
        db.prepare('SELECT COUNT(*) AS n FROM garmin_days WHERE summary_tries >= 3 OR sleep_tries >= 3 OR hrv_tries >= 3 OR hr_tries >= 3'),
        countHeartRateQueue(db, today),
    ];
}

export async function getStatus(env) {
    const count = sql => env.DB.prepare(sql).first('n');
    const [state, workouts, unreadable, pending, garminReads] = await Promise.all([
        readState(env.DB, 'hevy'),
        countWorkouts(env.DB),
        count('SELECT COUNT(*) AS n FROM unreadable_workouts'),
        count('SELECT COUNT(*) AS n FROM exercise_templates WHERE fetched_at IS NULL'),
        env.DB.batch(statusReads(env.DB, todayLondon())),
    ]);
    const [stateRows, activities, paired, daysPending, daysSkipped, hrPending] = garminReads.map(r => r.results);
    const garmin = {};
    const history = {};
    const pairing = {};
    for (const { source, key, value } of stateRows) ({ garmin, garmin_history: history, pairing })[source][key] = value;
    // Steps whose last run gave a code. The recent unit's result wins over the history unit's,
    // a success included; once the history load is done, its last codes no longer apply.
    const steps = {};
    for (const source of garmin.history_done === 'yes' ? [garmin] : [history, garmin]) {
        for (const [key, value] of Object.entries(source)) {
            if (key.startsWith('err_')) steps[key.slice(4)] = value;
        }
    }
    const stepErrors = Object.fromEntries(Object.entries(steps).filter(([, value]) => value));
    return {
        hevy: {
            configured: Boolean((env.HEVY_API_KEY || '').trim()),
            last_attempt: state.last_attempt ?? null,
            last_success: state.last_success ?? null,
            last_error: state.last_error ?? null,
            history_complete: state.imported === 'yes',
            workouts,
            workouts_in_hevy: state.remote_count == null ? null : Number(state.remote_count),
            unreadable_workouts: unreadable,
            exercises_pending: pending, // not looked up yet, so counted as ordinary weights
        },
        // Fixed codes and counts only. The key itself is never read here beyond "is it set".
        garmin: {
            configured: Boolean((env.GARMIN_API_KEY || '').trim()),
            last_attempt: garmin.last_attempt ?? null,
            last_success: garmin.last_success ?? null,
            last_error: garmin.last_error ?? null,
            step_errors: stepErrors,
            cooldown_until: garmin.cooldown_until ?? null,
            cooldown_reason: garmin.cooldown_reason ?? null,
            history_complete: garmin.history_done === 'yes',
            history_error: history.last_error ?? null,
            activities: activities[0].n,
            sessions_paired: paired[0].n,
            days_pending: daysPending[0].n,
            days_skipped: daysSkipped[0].n,
            hr_pending: hrPending[0].n,
            pairing_error: pairing.last_error ?? null,
        },
    };
}

// Every row of the list has the same keys: a Hevy session (with its paired recording's figures)
// or a Garmin activity that no workout claimed. NULL where a key does not apply.
const LIFT_ROW = `id, kind, title, start_time, end_time, local_date, duration_s, exercise_count, working_sets,
    volume_kg, paired_id, activity_type, avg_hr, max_hr, calories, NULL AS distance_m`;
const ACTIVITY_ROW = `id, kind, NULL AS title, start_time, end_time, local_date, duration_s, NULL AS exercise_count,
    NULL AS working_sets, NULL AS volume_kg, NULL AS paired_id, activity_type, avg_hr, max_hr, calories, distance_m`;
const newestFirst = (x, y) => (x.start_time === y.start_time ? (x.id < y.id) - (x.id > y.id) : (x.start_time < y.start_time ? 1 : -1));

// Newest first. `before` is the last session of the previous page, as [start_time, id]. Two
// statements with the same keyset, merged by the caller: a UNION would work out every
// workout's sets before the LIMIT.
export function sessionList(db, before = ['9999', '']) {
    const page = `WHERE start_time <= ? AND (start_time, id) < (?, ?) ORDER BY start_time DESC, id DESC LIMIT ?`;
    return [
        db.prepare(`SELECT ${LIFT_ROW} FROM v_sessions ${page}`).bind(before[0], ...before, SESSIONS_PER_PAGE + 1),
        db.prepare(`SELECT ${ACTIVITY_ROW} FROM v_activity_sessions ${page}`).bind(before[0], ...before, SESSIONS_PER_PAGE + 1),
    ];
}

export async function getSessions(env, query) {
    const marker = query.get('before');
    const before = marker?.match(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)~(h-[\w-]{1,64}|g-\d{1,20})$/)?.slice(1);
    if (marker !== null && !before) throw new RequestError();

    const [lifts, activities] = (await env.DB.batch(sessionList(env.DB, before))).map(r => r.results);
    const merged = [...lifts, ...activities].sort(newestFirst);
    const sessions = merged.slice(0, SESSIONS_PER_PAGE);
    const last = sessions.at(-1);
    return { sessions, next: merged.length > sessions.length ? `${last.start_time}~${last.id}` : null };
}

// One session: a workout (`workoutId`) or a Garmin activity (`activityId`), the other null.
// The recording is the activity itself, or the one paired with the workout.
const RECORDING = 'coalesce(?2, (SELECT activity_id FROM session_links WHERE workout_id = ?1))';

export function sessionDetail(db, { workoutId, activityId }) {
    const ids = [workoutId, activityId];
    const lift = workoutId !== null;
    return [
        lift
            ? db.prepare(`SELECT ${LIFT_ROW}, notes FROM v_sessions WHERE workout_id = ?`).bind(workoutId)
            : db.prepare(`
                SELECT 'g-' || a.id AS id, 'activity' AS kind, NULL AS title, a.start_time, a.end_time, a.local_date,
                    CAST(ROUND(a.elapsed_s) AS INTEGER) AS duration_s, NULL AS exercise_count, NULL AS working_sets,
                    NULL AS volume_kg, NULL AS paired_id, a.type_key AS activity_type, a.avg_hr, a.max_hr, a.calories, a.distance_m
                FROM activities a WHERE a.id = ?`).bind(activityId),
        db.prepare(`
            SELECT e.position, e.title, e.template_id, t.type, e.superset, e.notes,
                   (SELECT MAX(m.e1rm_kg) FROM v_set_metrics m
                    WHERE m.workout_id = e.workout_id AND m.exercise_position = e.position) AS e1rm_kg
            FROM exercises e LEFT JOIN exercise_templates t ON t.id = e.template_id
            WHERE e.workout_id = ? ORDER BY e.position
        `).bind(workoutId),
        db.prepare(`
            SELECT exercise_position, type, weight_kg, reps, distance_m, duration_s, rpe, custom_metric, e1rm_kg
            FROM v_set_metrics WHERE workout_id = ? ORDER BY exercise_position, position
        `).bind(workoutId),
        db.prepare(`
            SELECT a.*, l.workout_id, l.overlap_s FROM activities a LEFT JOIN session_links l ON l.activity_id = a.id
            WHERE a.id = ${RECORDING}
        `).bind(...ids),
        db.prepare(`SELECT samples, complete FROM activity_hr WHERE activity_id = ${RECORDING}`).bind(...ids),
        // Going in: the latest night that ended before the session started, at most 36 hours
        // before (so a session at 00:30 before bed takes the night before); without one, the
        // session's own day, unless that day's night ended after the session (a session just
        // after midnight): then nothing. Sleep, HRV, resting HR and Body Battery at wake all
        // come from that day.
        db.prepare(`
            WITH s(start, day) AS (
                SELECT start_time, local_date FROM workouts WHERE id = ?1
                UNION ALL SELECT start_time, local_date FROM activities WHERE id = ?2),
            n(date) AS (SELECT coalesce(
                (SELECT date FROM sleep_nights
                 WHERE sleep_end <= (SELECT start FROM s)
                   AND sleep_end > (SELECT strftime('%Y-%m-%dT%H:%M:%fZ', start, '-36 hours') FROM s)
                 ORDER BY sleep_end DESC LIMIT 1),
                (SELECT day FROM s WHERE NOT EXISTS (
                    SELECT 1 FROM sleep_nights x WHERE x.date = s.day AND x.sleep_end > s.start))))
            SELECT v.date AS night, v.sleep_s, v.deep_s, v.light_s, v.rem_s, v.awake_s, v.sleep_score, v.sleep_label,
                v.sleep_avg_hr, v.hrv_ms, v.hrv_weekly_ms, v.hrv_status, v.hrv_baseline_low_ms, v.hrv_baseline_high_ms,
                v.resting_hr, v.bb_at_wake
            FROM n JOIN v_daily_health v ON v.date = n.date
        `).bind(...ids),
        // Each exercise against the last time it was done (migration 0003). Last, so the read
        // costs above can be measured without it.
        db.prepare(`
            SELECT exercise_position, basis, first_time, prev_date, same_title, top_kg, prev_top_kg,
                   reps_at_top, prev_reps_at_top, reps_total, prev_reps_total
            FROM v_exercise_compare WHERE workout_id = ?
        `).bind(workoutId),
    ];
}

// Our own columns only, under the names the page uses. Codes (type, te_label) passed a
// pattern when they were saved.
function recording(row) {
    if (!row) return null;
    return {
        id: `g-${row.id}`,
        paired_with: row.workout_id ? `h-${row.workout_id}` : null,
        type: row.type_key,
        start_time: row.start_time, end_time: row.end_time,
        elapsed_s: row.elapsed_s, duration_s: row.duration_s, moving_s: row.moving_s,
        distance_m: row.distance_m, avg_speed_mps: row.avg_speed_mps, calories: row.calories,
        avg_hr: row.avg_hr, max_hr: row.max_hr,
        zones_s: [row.zone1_s, row.zone2_s, row.zone3_s, row.zone4_s, row.zone5_s],
        aerobic_te: row.aerobic_te, anaerobic_te: row.anaerobic_te, te_label: row.te_label,
        bb_change: row.bb_change, steps: row.steps, total_sets: row.total_sets, total_reps: row.total_reps,
        is_manual: row.is_manual === 1,
        overlap_s: row.overlap_s ?? null,
    };
}

// SQLite gives 0 and 1 for true and false.
function comparison(row) {
    if (!row) return null;
    const { exercise_position, first_time, same_title, ...figures } = row;
    return { ...figures, first_time: first_time === 1, same_title: same_title === 1 };
}

// Returns null when there is no such session.
export async function getSession(env, id) {
    const workoutId = id.match(/^h-([\w-]{1,64})$/)?.[1] ?? null;
    const digits = id.match(/^g-(\d{1,20})$/)?.[1];
    const activityId = digits ? Number(digits) : null;
    if (!workoutId && !(Number.isSafeInteger(activityId) && activityId > 0)) return null;

    const ids = { workoutId, activityId: workoutId ? null : activityId };
    const [session, exercises, sets, activity, hr, goingIn, compared] = (await env.DB.batch(sessionDetail(env.DB, ids))).map(r => r.results);
    if (!session.length) return null;
    return {
        session: session[0],
        exercises: exercises.map(({ position, ...exercise }) => ({
            ...exercise,
            sets: sets.filter(s => s.exercise_position === position).map(({ exercise_position, ...set }) => set),
            compare: comparison(compared.find(c => c.exercise_position === position)),
        })),
        activity: recording(activity[0]),
        // Parsed from our own stored JSON: [seconds from the start, beats per minute] pairs.
        hr: hr.length ? { samples: JSON.parse(hr[0].samples), complete: hr[0].complete === 1 } : null,
        going_in: goingIn[0] ?? null,
    };
}

// The weekly view and lift list in one batch. For each week: sessions (everything but walks,
// a paired workout once) and each lift's comparisons between Monday 00:00 London and the cutoff;
// health averages by whole date. Then each lift's latest figures (migration 0004).
export function trends(db, ranges) {
    const week = ({ from, to, until }) => {
        const start = londonWallClockToIso(from, '00:00:00');
        return [
            db.prepare(`
                SELECT (SELECT COUNT(*) FROM workouts WHERE start_time >= ?1 AND start_time < ?2)
                     + (SELECT COUNT(*) FROM v_activity_sessions
                        WHERE start_time >= ?1 AND start_time < ?2 AND COALESCE(activity_type, '') NOT LIKE '%walking%') AS sessions
            `).bind(start, until),
            db.prepare(`
                SELECT ROUND(AVG(sleep_s)) AS sleep_s, ROUND(AVG(hrv_ms), 1) AS hrv_ms, ROUND(AVG(resting_hr), 1) AS resting_hr,
                       ROUND(AVG(weight_kg), 2) AS weight_kg, COUNT(weight_kg) AS weigh_ins
                FROM v_daily_health WHERE date BETWEEN ?1 AND ?2
            `).bind(from, to),
            // CROSS JOIN starts from the week's workouts, so only their comparisons are worked out.
            db.prepare(`
                SELECT e.template_id, e.title, w.local_date AS date, c.basis, c.first_time, c.same_title, c.prev_date,
                       c.top_kg, c.prev_top_kg, c.reps_at_top, c.prev_reps_at_top, c.reps_total, c.prev_reps_total
                FROM workouts w
                CROSS JOIN v_exercise_compare c ON c.workout_id = w.id
                JOIN exercises e ON e.workout_id = c.workout_id AND e.position = c.exercise_position
                WHERE w.start_time >= ?1 AND w.start_time < ?2
                ORDER BY w.start_time DESC, w.id DESC, c.exercise_position DESC
            `).bind(start, until),
        ];
    };
    return [
        ...week(ranges.this),
        ...week(ranges.last),
        db.prepare(`
            SELECT template_id, title, type, local_date AS date, weight_kg, reps, duration_s, distance_m, e1rm_kg
            FROM v_lift_latest ORDER BY local_date DESC, title
        `),
    ];
}

// Newest first, so the first row of each lift is its latest in the range.
function latestPerLift(rows) {
    const seen = new Set();
    const out = [];
    for (const { first_time, same_title, ...row } of rows) {
        if (seen.has(row.template_id)) continue;
        seen.add(row.template_id);
        out.push({ ...row, first_time: first_time === 1, same_title: same_title === 1 });
    }
    return out;
}

export async function getTrends(env, now = Date.now()) {
    const ranges = weekRanges(now);
    const [thisSessions, thisHealth, thisCompare, lastSessions, lastHealth, lastCompare, lifts] =
        (await env.DB.batch(trends(env.DB, ranges))).map(r => r.results);
    const week = (range, sessions, health, compare) => ({
        ...range,
        sessions: sessions[0].sessions,
        ...health[0],
        compare: latestPerLift(compare),
    });
    return {
        week: { this: week(ranges.this, thisSessions, thisHealth, thisCompare), last: week(ranges.last, lastSessions, lastHealth, lastCompare) },
        lifts,
    };
}
