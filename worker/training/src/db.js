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
