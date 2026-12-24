// Reads Hevy. The API key can also write, so this file only ever sends GET requests.

import { toIso, toLocalDate } from './dates.js';
import {
    clearUnreadable, countWorkouts, deleteWorkouts, findCurrent, markUnreadable, pendingTemplates,
    readState, saveTemplate, saveWorkouts, templateFailed, unlinkMovedWorkouts, widenPairing, writeState,
} from './db.js';
import { SourceError } from './errors.js';

const ID_PATTERN = /^[\w-]{1,64}$/;
const SET_TYPES = ['normal', 'warmup', 'dropset', 'failure'];

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const number = v => (Number.isFinite(v) ? v : null);
// Cutting can split an emoji in two, so a leftover first half is dropped.
const text = (v, max) => (typeof v === 'string' && v.trim()
    ? v.trim().slice(0, max).replace(/[\uD800-\uDBFF]$/, '') : null);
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
// A request already going when time runs out gets this long to finish.
const GRACE_MS = 5_000;
// Re-reads a little before the marker, in case clocks differ or a change lands mid-run.
const OVERLAP_MS = 10 * 60_000;
const RECOUNT_AFTER_MS = 24 * 60 * 60_000;

// Per run. The free plan allows 50 outbound calls, 50 database queries and 10 ms of
// processing. A page takes about half a millisecond once warm, but the first one costs more.
const PAGE_SIZE = 10; // Hevy's maximum
const MAX_EVENT_PAGES = 5;
const MAX_HISTORY_PAGES = 3;
const MAX_TEMPLATES = 10;
const TEMPLATES_PER_SAVE = 5;
const MAX_TEMPLATE_FAILURES = 3;

const ago = ms => new Date(Date.now() - ms).toISOString();

// What every step of a run needs. `deadline` is when to stop starting new work. `counter`
// counts calls to Hevy, so a refresh can tell an ordinary pass from a catch-up.
function startRun(db, key, deadline, counter = { calls: 0 }) {
    return { db, key, deadline, counter, hasTime: () => Date.now() < deadline };
}

// Returns parsed JSON, or null for a 404 when `missingIsFine`.
// Failures become a fixed code: Hevy's own text never travels further.
async function request(run, path, missingIsFine = false) {
    const timeLeft = run.deadline + GRACE_MS - Date.now();
    run.counter.calls += 1;
    let response;
    try {
        response = await fetch(API + path, {
            headers: { 'api-key': run.key },
            redirect: 'manual', // following one would send the key to another address
            signal: AbortSignal.timeout(Math.max(1_000, Math.min(REQUEST_TIMEOUT_MS, timeLeft))),
        });
    } catch {
        throw new SourceError('hevy_unavailable');
    }
    const { status } = response;
    if (status === 401 || status === 403) throw new SourceError('hevy_key_rejected');
    if (status === 429) throw new SourceError('hevy_rate_limited');
    if (status >= 500) throw new SourceError('hevy_unavailable');
    if (status === 404 && missingIsFine) return null;

    let body;
    try {
        body = await response.json();
    } catch {
        throw new SourceError('hevy_bad_response');
    }
    // Hevy answers 404 to page 1 of an empty list. Any other 404 means the address has changed.
    if (status === 404 && /page not found/i.test(body?.error ?? '')) return null;
    if (status !== 200 || !isObject(body)) throw new SourceError('hevy_bad_response');
    return body;
}

async function requestPage(run, path, name, page, query = {}) {
    const params = new URLSearchParams({ page, pageSize: PAGE_SIZE, ...query });
    const body = await request(run, `${path}?${params}`, page > 1);
    if (!body) return { items: [], isLast: true }; // past the end
    if (!Array.isArray(body[name]) || !Number.isInteger(body.page_count)) throw new SourceError('hevy_bad_response');
    return { items: body[name], isLast: page >= body.page_count };
}

// Saves one page and the progress made by reading it together, so neither can happen alone.
async function savePage({ db }, rawWorkouts, { deletedIds = [], progress = {} } = {}) {
    const usable = new Map();
    const unreadable = [];
    for (const raw of rawWorkouts) {
        const item = cleanWorkout(raw);
        if (item) usable.set(item.workout.id, item);
        else if (id(raw?.id)) unreadable.push(raw.id);
    }
    const items = [...usable.values()];
    const current = items.length ? await findCurrent(db, items.map(item => item.workout)) : new Set();
    const changed = items.filter(item => !current.has(item.workout.id));

    const statements = [];
    if (deletedIds.length || changed.length) {
        // Pairing: the new times of changed workouts, and the stored times of changed and
        // deleted ones, read before this batch changes them.
        const times = changed.flatMap(({ workout }) => [workout.start_time, workout.end_time]).filter(Boolean).sort();
        statements.push(widenPairing(db, {
            from: times[0] ?? null, to: times.at(-1) ?? null,
            workoutIds: [...deletedIds, ...changed.map(item => item.workout.id)],
        }));
        if (changed.length) statements.push(unlinkMovedWorkouts(db, changed.map(item => item.workout)));
    }
    if (deletedIds.length) statements.push(deleteWorkouts(db, deletedIds));
    if (changed.length) statements.push(...saveWorkouts(db, changed));
    if (deletedIds.length || changed.length) statements.push(clearUnreadable(db, [...deletedIds, ...usable.keys()]));
    if (unreadable.length) statements.push(markUnreadable(db, unreadable));
    if (Object.keys(progress).length) statements.push(writeState(db, 'hevy', progress));
    if (statements.length) await db.batch(statements);
}

async function readNewest(run) {
    const { items } = await requestPage(run, '/workouts', 'workouts', 1);
    await savePage(run, items);
}

// Edits and deletions since the marker, newest first. A list too long for one run carries
// on next time. The marker moves only after the last page.
async function readEvents(run, state) {
    const startedAt = state.events_started ?? ago(0);
    // Deletions are remembered between runs, so an older edit on a later page cannot undo one.
    const deleted = new Set(JSON.parse(state.events_deleted ?? '[]'));
    const seen = new Set(deleted);
    let page = Number(state.events_page ?? 1);

    for (let n = 0; n < MAX_EVENT_PAGES && run.hasTime(); n++) {
        const { items, isLast } = await requestPage(run, '/workouts/events', 'events', page, { since: state.cursor });
        const updated = [];
        const deletedIds = [];
        for (const event of items) {
            const eventId = id(event?.type === 'deleted' ? event.id : event?.workout?.id);
            if (!eventId || seen.has(eventId)) continue; // a newer event was already handled
            seen.add(eventId);
            if (event.type === 'deleted') deletedIds.push(eventId);
            else updated.push(event.workout);
        }
        deletedIds.forEach(deletedId => deleted.add(deletedId));
        page += 1;
        await savePage(run, updated, {
            deletedIds,
            progress: isLast
                ? {
                    cursor: new Date(Date.parse(startedAt) - OVERLAP_MS).toISOString(),
                    events_page: null, events_started: null, events_deleted: null,
                }
                : { events_page: page, events_started: startedAt, events_deleted: JSON.stringify([...deleted]) },
        });
        if (isLast) return;
    }
}

async function readHistory(run, state) {
    for (let n = 0; n < MAX_HISTORY_PAGES && state.history_page !== 'done' && run.hasTime(); n++) {
        const page = Number(state.history_page);
        const { items, isLast } = await requestPage(run, '/workouts', 'workouts', page);
        state.history_page = isLast ? 'done' : String(page + 1);
        const progress = { history_page: state.history_page };
        if (isLast) progress.imported = 'yes'; // stays set while later re-checks run
        await savePage(run, items, { progress });
    }
}

// Compares totals. Deleting a workout during the import can shift another off the page being
// read, so a new shortfall reads the history again, at most once a day. A shortfall that
// survives a full re-read cannot be fixed that way, so it is accepted.
async function checkCount(run, state) {
    const { workout_count: remote } = await request(run, '/workouts/count');
    if (!Number.isInteger(remote)) throw new SourceError('hevy_bad_response');
    const progress = { remote_count: remote };

    if (state.history_page === 'done') {
        const shortfall = Math.max(0, remote - await countWorkouts(run.db));
        const accepted = Number(state.accepted_shortfall ?? 0);
        const restartedLately = state.history_restarted_at > ago(RECOUNT_AFTER_MS);
        if (state.rechecking === 'yes') {
            Object.assign(progress, { rechecking: null, accepted_shortfall: shortfall });
        } else if (shortfall < accepted) {
            progress.accepted_shortfall = shortfall;
        } else if (shortfall > accepted && !restartedLately) {
            Object.assign(progress, { history_page: '1', rechecking: 'yes', history_restarted_at: ago(0) });
        }
    }
    await writeState(run.db, 'hevy', progress).run();
}

// Looks up the type of each exercise seen so far, which decides whether its weight counts.
// A single failed lookup is tried again later rather than failing a run that saved its workouts.
async function readTemplates(run) {
    const ids = await pendingTemplates(run.db, MAX_TEMPLATES);
    let failures = 0;
    let statements = [];
    const save = async () => {
        if (statements.length) await run.db.batch(statements);
        statements = [];
    };
    try {
        for (const templateId of ids) {
            if (!run.hasTime() || failures >= MAX_TEMPLATE_FAILURES) break;
            try {
                const raw = await request(run, `/exercise_templates/${encodeURIComponent(templateId)}`, true);
                // A deleted exercise is saved blank, so it is not asked for again.
                statements.push(saveTemplate(run.db, templateId, cleanTemplate(raw)));
            } catch (error) {
                if (!['hevy_unavailable', 'hevy_bad_response'].includes(error.code)) throw error;
                failures += 1;
                statements.push(templateFailed(run.db, templateId));
            }
            if (statements.length >= TEMPLATES_PER_SAVE) await save();
        }
    } finally {
        await save();
    }
}

export async function syncHevy(db, key, deadline, counter) {
    const run = startRun(db, key, deadline, counter);
    const state = await readState(db, 'hevy');
    if (!state.cursor) {
        state.cursor = ago(OVERLAP_MS);
        state.history_page = '1';
        await writeState(db, 'hevy', { cursor: state.cursor, history_page: '1' }).run();
    }
    await readNewest(run);
    await readEvents(run, state);
    await readHistory(run, state);
    if (run.hasTime()) await checkCount(run, state);
    if (run.hasTime()) await readTemplates(run);
}

// The short version, for a webhook that arrived while a run was finishing.
export async function syncHevyNewest(db, key, deadline) {
    const run = startRun(db, key, deadline);
    await readNewest(run);
    if (run.hasTime()) await readTemplates(run);
}
