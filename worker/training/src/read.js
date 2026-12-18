// What the Training page reads. Figures come from the database views, not from here.

import { toLocalDate } from './dates.js';
import { countWorkouts, readState } from './db.js';
import { RequestError } from './errors.js';

const SESSIONS_PER_PAGE = 20;
const TREND_WEEKS = ['4', '12', '52'];
const DEFAULT_WEEKS = '12';

export async function getStatus(env) {
    const count = sql => env.DB.prepare(sql).first('n');
    const [state, workouts, unreadable, pending] = await Promise.all([
        readState(env.DB, 'hevy'),
        countWorkouts(env.DB),
        count('SELECT COUNT(*) AS n FROM unreadable_workouts'),
        count('SELECT COUNT(*) AS n FROM exercise_templates WHERE fetched_at IS NULL'),
    ]);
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
    };
}

// Newest first. `before` is the last session of the previous page, as [start_time, id].
export function sessionList(db, before = ['9999', '']) {
    return db.prepare(`
        SELECT id, kind, title, start_time, end_time, local_date, duration_s,
               exercise_count, working_sets, volume_kg
        FROM v_sessions
        WHERE start_time <= ? AND (start_time, workout_id) < (?, ?)
        ORDER BY start_time DESC, workout_id DESC
        LIMIT ?
    `).bind(before[0], ...before, SESSIONS_PER_PAGE + 1);
}

export async function getSessions(env, query) {
    const marker = query.get('before');
    const before = marker?.match(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)~h-([\w-]{1,64})$/)?.slice(1);
    if (marker !== null && !before) throw new RequestError();

    const { results } = await sessionList(env.DB, before).all();
    const sessions = results.slice(0, SESSIONS_PER_PAGE);
    const last = sessions.at(-1);
    return { sessions, next: results.length > sessions.length ? `${last.start_time}~${last.id}` : null };
}

export function sessionDetail(db, workoutId) {
    return [
        db.prepare(`
            SELECT id, kind, title, notes, start_time, end_time, local_date, duration_s,
                   exercise_count, working_sets, volume_kg
            FROM v_sessions WHERE workout_id = ?
        `).bind(workoutId),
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
    ];
}

// Returns null when there is no such session.
export async function getSession(env, id) {
    const workoutId = id.match(/^h-([\w-]{1,64})$/)?.[1];
    if (!workoutId) return null;
    const [session, exercises, sets] = (await env.DB.batch(sessionDetail(env.DB, workoutId))).map(r => r.results);
    if (!session.length) return null;
    return {
        session: session[0],
        exercises: exercises.map(({ position, ...exercise }) => ({
            ...exercise,
            sets: sets.filter(s => s.exercise_position === position).map(({ exercise_position, ...set }) => set),
        })),
    };
}

// Starts on a Monday, so the first week is complete. Weeks with no sessions are left out.
export function trends(db, weeks) {
    const start = "date(?, 'weekday 0', '-6 days', ?)";
    const range = [toLocalDate(new Date().toISOString()), `-${(weeks - 1) * 7} days`];
    return [
        db.prepare(`
            SELECT template_id, title, local_date AS date, e1rm_kg
            FROM v_exercise_e1rm WHERE local_date >= ${start} ORDER BY start_time
        `).bind(...range),
        db.prepare(`
            SELECT week_start, sessions, duration_s, working_sets, volume_kg
            FROM v_weekly WHERE week_start >= ${start} ORDER BY week_start
        `).bind(...range),
    ];
}

export async function getTrends(env, query) {
    const weeks = query.get('weeks') ?? DEFAULT_WEEKS;
    if (!TREND_WEEKS.includes(weeks)) throw new RequestError();

    const [points, weekly] = (await env.DB.batch(trends(env.DB, Number(weeks)))).map(r => r.results);
    const exercises = new Map();
    for (const { template_id, title, date, e1rm_kg } of points) {
        const key = template_id ?? title;
        if (!exercises.has(key)) exercises.set(key, { template_id, title, points: [] });
        const exercise = exercises.get(key);
        exercise.title = title; // the most recent name wins
        exercise.points.push({ date, e1rm_kg });
    }
    return { exercises: [...exercises.values()], weeks: weekly };
}
