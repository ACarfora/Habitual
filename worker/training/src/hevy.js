// Reads Hevy. The API key can also write, so this file only ever sends GET requests.

import { toIso, toLocalDate } from './dates.js';
import {
    countWorkouts, deleteWorkouts, findCurrent, pendingTemplates,
    readState, saveTemplate, saveWorkouts, writeState,
} from './db.js';
import { SourceError } from './errors.js';

const ID_PATTERN = /^[\w-]{1,64}$/;
const SET_TYPES = ['normal', 'warmup', 'dropset', 'failure'];

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const number = v => (Number.isFinite(v) ? v : null);
const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const id = v => (typeof v === 'string' && ID_PATTERN.test(v) ? v : null);

// `notes` is Hevy's older field, used when the newer list is missing or empty.
function exerciseNotes(exercise) {
    const pinned = Array.isArray(exercise.pinned_notes) ? exercise.pinned_notes : [];
    const joined = pinned.map(note => text(note?.content, 2000)).filter(Boolean).join('\n');
    return text(joined, 2000) ?? text(exercise.notes, 2000);
}

// Copies the named fields out of a Hevy workout. Anything else Hevy sends (photos,
// routine IDs, future additions) is dropped here. Returns null if it cannot be stored.
export function cleanWorkout(raw) {
    if (!isObject(raw) || !id(raw.id) || !Array.isArray(raw.exercises)) return null;
    const start = toIso(raw.start_time);
    const updated = toIso(raw.updated_at);
    if (!start || !updated) return null;

    const end = toIso(raw.end_time);
    const seconds = end ? Math.round((Date.parse(end) - Date.parse(start)) / 1000) : -1;
    const exercises = [];
    const sets = [];

    raw.exercises.filter(isObject).forEach((exercise, position) => {
        exercises.push({
            workout_id: raw.id,
            position,
            title: text(exercise.title, 200) ?? 'Exercise',
            template_id: id(exercise.exercise_template_id),
            superset: number(exercise.superset_id),
            notes: exerciseNotes(exercise),
        });
        const rawSets = Array.isArray(exercise.sets) ? exercise.sets.filter(isObject) : [];
        rawSets.forEach((set, setPosition) => sets.push({
            workout_id: raw.id,
            exercise_position: position,
            position: setPosition,
            type: SET_TYPES.includes(set.type) ? set.type : 'normal',
            weight_kg: number(set.weight_kg),
            reps: number(set.reps),
            distance_m: number(set.distance_meters),
            duration_s: number(set.duration_seconds),
            rpe: number(set.rpe),
            custom_metric: number(set.custom_metric),
        }));
    });

    return {
        workout: {
            id: raw.id,
            title: text(raw.title, 200) ?? 'Workout',
            notes: text(raw.description, 2000),
            start_time: start,
            end_time: end,
            local_date: toLocalDate(start),
            duration_s: seconds >= 0 ? seconds : null,
            updated_at: updated,
        },
        exercises,
        sets,
    };
}

export function cleanTemplate(raw) {
    if (!isObject(raw)) return null;
    return {
        title: text(raw.title, 200),
        type: text(raw.type, 50),
        primary_muscle: text(raw.primary_muscle_group, 50),
    };
}

const API = 'https://api.hevyapp.com/v1';
const REQUEST_TIMEOUT_MS = 10_000;
// Re-reads a little before the marker, in case clocks differ or a change lands mid-run.
const OVERLAP_MS = 10 * 60_000;
const RECOUNT_AFTER_MS = 24 * 60 * 60_000;

// Per run. The free plan allows 50 outbound calls, 50 database queries and 10 ms of
// processing, and reading a page takes about half a millisecond.
const PAGE_SIZE = 10; // Hevy's maximum
const MAX_EVENT_PAGES = 5;
const MAX_HISTORY_PAGES = 3;
const MAX_TEMPLATES = 10;

const ago = ms => new Date(Date.now() - ms).toISOString();

// Returns parsed JSON, or null for a 404 that `isMissing` accepts.
// Failures become a fixed code: Hevy's own text never travels further.
async function request(key, path, isMissing) {
    let response;
    try {
        response = await fetch(API + path, {
            headers: { 'api-key': key },
            redirect: 'manual', // following one would send the key to another address
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
    } catch {
        throw new SourceError('hevy_unavailable');
    }
    const { status } = response;
    if (status === 401 || status === 403) throw new SourceError('hevy_key_rejected');
    if (status === 429) throw new SourceError('hevy_rate_limited');
    if (status >= 500) throw new SourceError('hevy_unavailable');

    let body;
    try {
        body = await response.json();
    } catch {
        throw new SourceError('hevy_bad_response');
    }
    if (status === 404 && isMissing(body)) return null;
    if (status !== 200 || !isObject(body)) throw new SourceError('hevy_bad_response');
    return body;
}

async function requestPage(key, path, name, page, query = {}) {
    const params = new URLSearchParams({ page, pageSize: PAGE_SIZE, ...query });
    // Hevy answers 404 when the page is past the end, for example on an empty account.
    const pastEnd = body => page > 1 || /page not found/i.test(body?.error ?? '');
    const body = await request(key, `${path}?${params}`, pastEnd);
    if (!body) return { items: [], isLast: true };
    if (!Array.isArray(body[name]) || !Number.isInteger(body.page_count)) throw new SourceError('hevy_bad_response');
    return { items: body[name], isLast: page >= body.page_count };
}

// Saves one page and the progress made by reading it together, so neither can happen alone.
async function savePage(db, rawWorkouts, { deletedIds = [], progress = {} } = {}) {
    const clean = rawWorkouts.map(cleanWorkout);
    const usable = [...new Map(clean.filter(Boolean).map(item => [item.workout.id, item])).values()];
    const current = usable.length ? await findCurrent(db, usable.map(item => item.workout)) : new Set();
    const changed = usable.filter(item => !current.has(item.workout.id));

    const statements = [];
    if (deletedIds.length) statements.push(deleteWorkouts(db, deletedIds));
    if (changed.length) statements.push(...saveWorkouts(db, changed));
    if (clean.includes(null)) progress = { ...progress, unreadable: 'yes' };
    if (Object.keys(progress).length) statements.push(writeState(db, 'hevy', progress));
    if (statements.length) await db.batch(statements);
}

async function readNewest(db, key) {
    const { items } = await requestPage(key, '/workouts', 'workouts', 1);
    await savePage(db, items);
}

// Edits and deletions since the marker, newest first. A list too long for one run carries
// on next time. The marker moves only after the last page.
async function readEvents(db, key, state, hasTime) {
    const startedAt = state.events_started ?? ago(0);
    const seen = new Set();
    let page = Number(state.events_page ?? 1);

    for (let n = 0; n < MAX_EVENT_PAGES && hasTime(); n++) {
        const { items, isLast } = await requestPage(key, '/workouts/events', 'events', page, { since: state.cursor });
        const updated = [];
        const deletedIds = [];
        for (const event of items) {
            const eventId = event?.type === 'deleted' ? event.id : event?.workout?.id;
            if (seen.has(eventId)) continue; // a newer event for this workout was already handled
            seen.add(eventId);
            if (event?.type === 'deleted') deletedIds.push(String(eventId));
            else if (event?.type === 'updated') updated.push(event.workout);
        }
        page += 1;
        await savePage(db, updated, {
            deletedIds,
            progress: isLast
                ? { cursor: new Date(Date.parse(startedAt) - OVERLAP_MS).toISOString(), events_page: null, events_started: null }
                : { events_page: page, events_started: startedAt },
        });
        if (isLast) return;
    }
}

async function readHistory(db, key, state, hasTime) {
    for (let n = 0; n < MAX_HISTORY_PAGES && state.history_page !== 'done' && hasTime(); n++) {
        const page = Number(state.history_page);
        const { items, isLast } = await requestPage(key, '/workouts', 'workouts', page);
        state.history_page = isLast ? 'done' : String(page + 1);
        await savePage(db, items, { progress: { history_page: state.history_page } });
    }
}

// Looks up the type of each exercise seen so far, which decides whether its weight counts.
async function readTemplates(db, key, hasTime) {
    const found = [];
    try {
        for (const templateId of await pendingTemplates(db, MAX_TEMPLATES)) {
            if (!hasTime()) break;
            const raw = await request(key, `/exercise_templates/${encodeURIComponent(templateId)}`, () => true);
            // A deleted exercise is saved blank, so it is not asked for again.
            found.push(saveTemplate(db, templateId, cleanTemplate(raw)));
        }
    } finally {
        if (found.length) await db.batch(found);
    }
}

// Compares totals. Deleting a workout during the import can shift another off the page being
// read, so a shortfall starts the history again, at most once a day.
async function checkCount(db, key, state) {
    const { workout_count: remote } = await request(key, '/workouts/count', () => false);
    if (!Number.isInteger(remote)) throw new SourceError('hevy_bad_response');
    const progress = { remote_count: remote };
    const restartedLately = state.history_restarted_at > ago(RECOUNT_AFTER_MS);
    if (state.history_page === 'done' && !restartedLately && await countWorkouts(db) < remote) {
        Object.assign(progress, { history_page: '1', history_restarted_at: ago(0) });
    }
    await writeState(db, 'hevy', progress).run();
}

// One run. `deadline` is when to stop starting new work; progress is saved after each page.
export async function syncHevy(db, key, deadline) {
    const hasTime = () => Date.now() < deadline;
    const state = await readState(db, 'hevy');
    if (!state.cursor) {
        state.cursor = ago(OVERLAP_MS);
        state.history_page = '1';
        await writeState(db, 'hevy', { cursor: state.cursor, history_page: '1' }).run();
    }
    await readNewest(db, key);
    await readEvents(db, key, state, hasTime);
    await readHistory(db, key, state, hasTime);
    await readTemplates(db, key, hasTime);
    await checkCount(db, key, state);
}

// The short version, for a webhook that arrived while a run was finishing.
export async function syncHevyNewest(db, key, deadline) {
    await readNewest(db, key);
    await readTemplates(db, key, () => Date.now() < deadline);
}
