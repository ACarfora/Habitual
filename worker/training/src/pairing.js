// Which Garmin activity recorded which Hevy workout. The answer is a link, stored in
// session_links; it is worked out here because the rule (best overlaps first, each side once)
// does not fit a view. Saves widen a pending time range in the same batch as their change
// (db.js, widenPairing); rePair() then re-pairs that range at the end of a run, in two queries.

const MIN_OVERLAP_MS = 60_000; // less than a minute together is an accidental start, not a recording
const CHUNK_DAYS = 120;        // a wider range (the history load) is done newest first over several runs

const ms = iso => (iso ? Date.parse(iso) : NaN);

// Pairs workouts with activities that start inside `window` ({ from, to }, ISO). Each row
// carries its current link (`linked`) and that partner's start (`partner_start`).
// A link whose partner starts outside the window is kept: both sides stay taken. Every other
// link in the window is worked out again: `replace` lists the sides whose links the caller
// deletes before saving `links`.
// The rule: a pair needs an overlap of at least half the shorter session (and a minute).
// The largest overlaps are taken first across everything, recordings with heart rate before
// copies without, and ties go to the closer start, then the earlier workout, then the IDs.
export function pairSessions(workouts, activities, window) {
    const from = ms(window.from);
    const to = ms(window.to);
    const outside = start => {
        const t = ms(start);
        return !(t >= from && t <= to);
    };
    const keptWorkouts = new Set(workouts.filter(w => w.linked != null && outside(w.partner_start)).map(w => w.id));
    const keptActivities = new Set(activities.filter(a => a.linked != null && outside(a.partner_start)).map(a => a.id));
    const span = x => ({ ...x, start: ms(x.start_time), end: ms(x.end_time) });
    const usable = x => Number.isFinite(x.start) && Number.isFinite(x.end) && x.end > x.start;
    const freeWorkouts = workouts.filter(w => !keptWorkouts.has(w.id)).map(span);
    const freeActivities = activities.filter(a => !keptActivities.has(a.id)).map(span);

    const pairableWorkouts = freeWorkouts.filter(usable);
    const pairableActivities = freeActivities.filter(usable);

    const used = { workouts: new Set(), activities: new Set() };
    const links = [];
    for (const withHr of [true, false]) {
        const candidates = [];
        for (const w of pairableWorkouts) {
            for (const a of pairableActivities) {
                if (Boolean(a.has_hr) !== withHr) continue;
                const overlap = Math.min(w.end, a.end) - Math.max(w.start, a.start);
                const shorter = Math.min(w.end - w.start, a.end - a.start);
                if (overlap >= MIN_OVERLAP_MS && overlap >= shorter / 2) candidates.push({ w, a, overlap, gap: Math.abs(w.start - a.start) });
            }
        }
        candidates.sort((x, y) => y.overlap - x.overlap || x.gap - y.gap || x.w.start - y.w.start
            || compare(x.w.id, y.w.id) || x.a.id - y.a.id);
        for (const { w, a, overlap } of candidates) {
            if (used.workouts.has(w.id) || used.activities.has(a.id)) continue;
            used.workouts.add(w.id);
            used.activities.add(a.id);
            links.push({ workout_id: w.id, activity_id: a.id, overlap_s: Math.round(overlap / 1000) });
        }
    }
    return {
        links,
        replace: {
            workouts: freeWorkouts.map(w => w.id).sort(compare),
            activities: freeActivities.map(a => a.id).sort((x, y) => x - y),
        },
    };
}

const compare = (x, y) => (x < y ? -1 : x > y ? 1 : 0);

// The pending range, the chunk of it done this run (its newest 120 days) and the window read
// around that chunk (a day either side), all worked out in SQL from sync_state. Fixed text.
const ISO = "'%Y-%m-%dT%H:%M:%fZ'";
const RANGE = `
    WITH r(f, t) AS (
        SELECT (SELECT value FROM sync_state WHERE source = 'pairing' AND key = 'from'),
               (SELECT value FROM sync_state WHERE source = 'pairing' AND key = 'to')),
    c(f, t, cf) AS (SELECT f, t, max(f, strftime(${ISO}, t, '-${CHUNK_DAYS} days')) FROM r WHERE f IS NOT NULL AND t IS NOT NULL),
    e(lo, hi) AS (SELECT strftime(${ISO}, cf, '-1 day'), strftime(${ISO}, t, '+1 day') FROM c)`;

export function pairingReads(db) {
    return [
        db.prepare(`${RANGE} SELECT c.f, c.t, c.cf, e.lo, e.hi FROM c, e`),
        db.prepare(`${RANGE}
            SELECT w.id, w.start_time, w.end_time, l.activity_id AS linked, a.start_time AS partner_start
            FROM e JOIN workouts w ON w.start_time BETWEEN e.lo AND e.hi
            LEFT JOIN session_links l ON l.workout_id = w.id
            LEFT JOIN activities a ON a.id = l.activity_id`),
        db.prepare(`${RANGE}
            SELECT a.id, a.start_time, a.end_time, a.avg_hr IS NOT NULL AS has_hr, l.workout_id AS linked, w.start_time AS partner_start
            FROM e JOIN activities a ON a.start_time BETWEEN e.lo AND e.hi
            LEFT JOIN session_links l ON l.activity_id = a.id
            LEFT JOIN workouts w ON w.id = l.workout_id`),
    ];
}

// Re-pairs the pending range, if there is one: one query to read, one to write. The caller
// holds the lock, so nothing can widen the range between the two. `batch` runs statements; the
// Garmin unit passes its own, which counts the queries and sends its waiting saves first.
export async function rePair(db, batch = statements => db.batch(statements)) {
    const [range, workouts, activities] = await batch(pairingReads(db));
    const span = range.results[0];
    if (!span) return false;
    const { links, replace } = pairSessions(workouts.results, activities.results, { from: span.lo, to: span.hi });
    const done = span.cf <= span.f;
    await batch([
        db.prepare(`
            DELETE FROM session_links
            WHERE workout_id IN (SELECT value FROM json_each(?)) AND activity_id IN (SELECT value FROM json_each(?))
        `).bind(JSON.stringify(replace.workouts), JSON.stringify(replace.activities)),
        db.prepare(`
            INSERT INTO session_links (workout_id, activity_id, overlap_s)
            SELECT value ->> 'workout_id', value ->> 'activity_id', value ->> 'overlap_s' FROM json_each(?) WHERE true
            ON CONFLICT DO NOTHING
        `).bind(JSON.stringify(links)),
        db.prepare("DELETE FROM sync_state WHERE source = 'pairing' AND key = 'last_error'"),
        done
            ? db.prepare("DELETE FROM sync_state WHERE source = 'pairing' AND key IN ('from', 'to')")
            : db.prepare("UPDATE sync_state SET value = ? WHERE source = 'pairing' AND key = 'to'").bind(span.cf),
    ]);
    return true;
}
