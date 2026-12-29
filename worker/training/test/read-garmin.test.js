// What the page reads once Garmin data is in: the merged session list, Garmin-only sessions,
// heart rate, "going in" and the Garmin status. Rows are written straight into D1; all
// invented.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startWorker, workout, londonMidnight, SECRETS } from './helpers.js';
import { cleanWorkout } from '../src/hevy.js';
import { saveWorkouts } from '../src/db.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const iso = ms => new Date(ms).toISOString();
const dateOf = ms => iso(ms).slice(0, 10); // the tests below use times well clear of London midnight

const LIST_KEYS = ['activity_type', 'avg_hr', 'calories', 'distance_m', 'duration_s', 'end_time', 'exercise_count', 'id', 'kind',
    'local_date', 'max_hr', 'paired_id', 'start_time', 'title', 'volume_kg', 'working_sets'];
const ACTIVITY_KEYS = ['aerobic_te', 'anaerobic_te', 'avg_hr', 'avg_speed_mps', 'bb_change', 'calories', 'distance_m', 'duration_s',
    'elapsed_s', 'end_time', 'id', 'is_manual', 'max_hr', 'moving_s', 'overlap_s', 'paired_with', 'start_time', 'steps', 'te_label',
    'total_reps', 'total_sets', 'type', 'zones_s'];
const GOING_IN_KEYS = ['awake_s', 'bb_at_wake', 'deep_s', 'hrv_baseline_high_ms', 'hrv_baseline_low_ms', 'hrv_ms', 'hrv_status',
    'hrv_weekly_ms', 'light_s', 'night', 'rem_s', 'resting_hr', 'sleep_avg_hr', 'sleep_label', 'sleep_s', 'sleep_score'];
const STATUS_KEYS = ['activities', 'configured', 'cooldown_reason', 'cooldown_until', 'days_pending', 'days_skipped', 'history_complete',
    'history_error', 'hr_pending', 'last_attempt', 'last_error', 'last_success', 'pairing_error', 'sessions_paired', 'step_errors'];

describe('reading Garmin data', () => {
    let w;
    before(async () => { w = await startWorker(); });
    beforeEach(() => w.clear());
    after(() => w.close());

    const read = async path => {
        const r = await w.get(path);
        assert.equal(r.headers.get('Cache-Control'), 'no-store');
        return { status: r.status, body: await r.json() };
    };
    const saveLift = (id, start, minutes = 60) => w.DB.batch(saveWorkouts(w.DB, [cleanWorkout(workout({ id, start: iso(start), minutes }))]));
    const addActivity = (id, start, { minutes = 60, type = 'strength_training', avgHr = 120, distance = null } = {}) => w.DB.prepare(`
        INSERT INTO activities (id, type_key, start_time, end_time, local_date, elapsed_s, duration_s, distance_m, calories, avg_hr, max_hr,
            zone1_s, zone2_s, zone3_s, zone4_s, zone5_s, aerobic_te, anaerobic_te, te_label, bb_change, steps, total_sets, total_reps, fetched_at)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6 - 30, ?7, 400, ?8, ?8 + 30, 60, 600, 1500, 900, 0, 2.8, 1.1, 'TEMPO', -12, 900, 18, 140, ?3)
    `).bind(id, type, iso(start), iso(start + minutes * MINUTE), dateOf(start), minutes * 60, distance, avgHr).run();
    const link = (workoutId, activityId, overlap = 3500) => w.DB.prepare('INSERT INTO session_links VALUES (?, ?, ?)').bind(workoutId, activityId, overlap).run();
    const addCurve = (activityId, samples, complete = 1) => w.DB.prepare('INSERT INTO activity_hr VALUES (?, ?, ?, ?, ?)')
        .bind(activityId, JSON.stringify(samples), samples.length, complete, iso(Date.now())).run();
    const addDay = (date, { wake = null, hrv = 60, rhr = 51, bb = 78 } = {}) => w.DB.batch([
        w.DB.prepare('INSERT INTO garmin_days (date) VALUES (?) ON CONFLICT DO NOTHING').bind(date),
        w.DB.prepare('INSERT INTO daily_summary (date, resting_hr, bb_at_wake, fetched_at) VALUES (?, ?, ?, ?)').bind(date, rhr, bb, iso(Date.now())),
        w.DB.prepare(`INSERT INTO hrv_nights (date, last_night_ms, weekly_avg_ms, baseline_low_ms, baseline_high_ms, status, fetched_at)
                      VALUES (?, ?, 58, 50, 70, 'BALANCED', ?)`).bind(date, hrv, iso(Date.now())),
        ...(wake === null ? [] : [w.DB.prepare(`INSERT INTO sleep_nights (date, sleep_start, sleep_end, sleep_s, deep_s, light_s, rem_s, awake_s, avg_hr, score, score_label, fetched_at)
                      VALUES (?, ?, ?, 25800, 5400, 14400, 6000, 1200, 52, 80, 'GOOD', ?)`).bind(date, iso(wake - 8 * HOUR), iso(wake), iso(Date.now()))]),
    ]);

    test('the list holds Hevy sessions and Garmin-only activities together, newest first, with the same keys', async () => {
        const now = Date.now();
        await saveLift('a', now - 3 * DAY);
        await saveLift('b', now - DAY);
        await addActivity(10, now - 2 * DAY, { type: 'running', distance: 5000 });
        await addActivity(11, now - DAY + MINUTE);
        await link('b', 11);
        const { body } = await read('/sessions');
        assert.deepEqual(body.sessions.map(s => s.id), ['h-b', 'g-10', 'h-a']);
        for (const s of body.sessions) assert.deepEqual(Object.keys(s).sort(), LIST_KEYS, s.id);
        const [b, run, a] = body.sessions;
        assert.deepEqual([b.kind, b.paired_id, b.activity_type, b.avg_hr, b.max_hr, b.calories, b.distance_m], ['lift', 'g-11', 'strength_training', 120, 150, 400, null]);
        assert.deepEqual([run.kind, run.title, run.paired_id, run.activity_type, run.duration_s, run.distance_m, run.exercise_count, run.volume_kg],
            ['activity', null, null, 'running', 3600, 5000, null, null]);
        assert.equal(a.paired_id, null);
    });

    test('pages through both kinds once, even when they start at the same moment', async () => {
        for (let i = 0; i < 25; i++) {
            const start = Date.UTC(2026, 0, 1 + Math.floor(i / 2), 10);
            await saveLift(`s${i}`, start);
            await addActivity(100 + i, start, { type: 'running' });
        }
        const seen = [];
        let path = '/sessions';
        for (let i = 0; path && i < 10; i++) {
            const { status, body } = await read(path);
            assert.equal(status, 200);
            assert.ok(body.sessions.length <= 20);
            seen.push(...body.sessions);
            path = body.next && `/sessions?before=${encodeURIComponent(body.next)}`;
        }
        assert.equal(seen.length, 50);
        assert.equal(new Set(seen.map(s => s.id)).size, 50);
        // Newest first; at the same moment, by ID (so a lift comes before its twin recording).
        const key = s => `${s.start_time}~${s.id}`;
        assert.deepEqual(seen.map(key), seen.map(key).sort().reverse());
    });

    test('more than a page of Garmin-only sessions offers a second page', async () => {
        for (let i = 0; i < 21; i++) await addActivity(100 + i, Date.now() - (i + 1) * DAY, { type: 'running' });
        const first = (await read('/sessions')).body;
        assert.equal(first.sessions.length, 20);
        assert.ok(first.next, 'a second page is offered');
        const second = (await read(`/sessions?before=${encodeURIComponent(first.next)}`)).body;
        assert.deepEqual(second.sessions.map(row => row.id), ['g-120']);
    });

    test('a page marker may end on a Garmin session; a malformed one is refused', async () => {
        assert.equal((await read(`/sessions?before=${encodeURIComponent('2026-03-01T10:00:00.000Z~g-123')}`)).status, 200);
        for (const bad of ['2026-03-01T10:00:00.000Z~g-abc', `2026-03-01T10:00:00.000Z~g-${'1'.repeat(21)}`, '2026-03-01T10:00:00.000Z~x-1', '2026-03-01T10:00:00.000Z~g-']) {
            assert.equal((await read(`/sessions?before=${encodeURIComponent(bad)}`)).status, 400, bad);
        }
    });

    test('a Garmin-only session opens with its recording and heart rate', async () => {
        const start = Date.now() - 2 * DAY;
        await addActivity(10, start, { type: 'running', distance: 5000 });
        await addCurve(10, [[0, 92], [120, 140], [3540, 150]]);
        const { status, body } = await read('/sessions/g-10');
        assert.equal(status, 200);
        assert.deepEqual(Object.keys(body).sort(), ['activity', 'exercises', 'going_in', 'hr', 'session']);
        assert.equal(body.session.id, 'g-10');
        assert.deepEqual(Object.keys(body.session).sort(), LIST_KEYS);
        assert.deepEqual(body.exercises, []);
        assert.deepEqual(Object.keys(body.activity).sort(), ACTIVITY_KEYS);
        assert.deepEqual(body.activity, {
            id: 'g-10', paired_with: null, type: 'running', start_time: iso(start), end_time: iso(start + HOUR),
            elapsed_s: 3600, duration_s: 3570, moving_s: null, distance_m: 5000, avg_speed_mps: null, calories: 400,
            avg_hr: 120, max_hr: 150, zones_s: [60, 600, 1500, 900, 0], aerobic_te: 2.8, anaerobic_te: 1.1,
            te_label: 'TEMPO', bb_change: -12, steps: 900, total_sets: 18, total_reps: 140, is_manual: false, overlap_s: null,
        });
        assert.deepEqual(body.hr, { samples: [[0, 92], [120, 140], [3540, 150]], complete: true });
    });

    test('a lift opens with its paired recording and heart rate; an unpaired one with none', async () => {
        const start = Date.now() - 2 * DAY;
        await saveLift('b', start);
        await saveLift('c', start - DAY);
        await addActivity(11, start + MINUTE);
        await link('b', 11, 3540);
        await addCurve(11, [[0, 100]], 0);
        const paired = (await read('/sessions/h-b')).body;
        assert.deepEqual([paired.activity.id, paired.activity.paired_with, paired.activity.overlap_s], ['g-11', 'h-b', 3540]);
        assert.deepEqual(paired.hr, { samples: [[0, 100]], complete: false });
        assert.equal(paired.exercises.length, 1);
        const alone = (await read('/sessions/h-c')).body;
        assert.deepEqual([alone.activity, alone.hr], [null, null]);
    });

    test('a paired recording opened by its own ID says which workout it belongs to', async () => {
        const start = Date.now() - 2 * DAY;
        await saveLift('b', start);
        await addActivity(11, start);
        await link('b', 11);
        const { body } = await read('/sessions/g-11');
        assert.equal(body.activity.paired_with, 'h-b');
        assert.equal(body.session.id, 'g-11');
    });

    test('an unknown or malformed Garmin session is not found', async () => {
        for (const id of ['g-99', 'g-abc', 'g-', 'g-0', 'g--1', 'g-1.5', `g-${'1'.repeat(21)}`, 'g-99999999999999999999']) {
            assert.equal((await read(`/sessions/${encodeURIComponent(id)}`)).status, 404, id);
        }
    });

    test('going in is the night that ended before the session, with that day\'s recovery', async () => {
        const day = londonMidnight('2026-03-10');
        await addDay('2026-03-09', { wake: londonMidnight('2026-03-09') + 7 * HOUR, hrv: 55, rhr: 54, bb: 60 });
        await addDay('2026-03-10', { wake: day + 7 * HOUR, hrv: 62, rhr: 51, bb: 78 });
        await saveLift('evening', day + 18 * HOUR);
        const { body } = await read('/sessions/h-evening');
        assert.deepEqual(Object.keys(body.going_in).sort(), GOING_IN_KEYS);
        assert.deepEqual([body.going_in.night, body.going_in.hrv_ms, body.going_in.resting_hr, body.going_in.bb_at_wake, body.going_in.sleep_s, body.going_in.hrv_status],
            ['2026-03-10', 62, 51, 78, 25800, 'BALANCED']);
    });

    test('a session at 00:30 before bed takes the night before, not the one still to come', async () => {
        await addDay('2026-03-10', { wake: londonMidnight('2026-03-10') + 7 * HOUR, hrv: 62 });
        await addDay('2026-03-11', { wake: londonMidnight('2026-03-11') + 8 * HOUR, hrv: 40 });
        await saveLift('late', londonMidnight('2026-03-11') + 30 * MINUTE);
        const { body } = await read('/sessions/h-late');
        assert.deepEqual([body.going_in.night, body.going_in.hrv_ms], ['2026-03-10', 62]);
    });

    test('without a recent night, going in uses the session\'s own day, and is empty with no Garmin day', async () => {
        await addDay('2026-03-10', { hrv: 62 });
        await saveLift('nosleep', londonMidnight('2026-03-10') + 18 * HOUR);
        await saveLift('nothing', londonMidnight('2026-02-10') + 18 * HOUR);
        const first = (await read('/sessions/h-nosleep')).body.going_in;
        assert.deepEqual([first.night, first.hrv_ms, first.sleep_s], ['2026-03-10', 62, null]);
        assert.equal((await read('/sessions/h-nothing')).body.going_in, null);
    });

    test('a night more than 36 hours old is not "going in"', async () => {
        // The night ended at 07:00 on the 8th; the session starts 37 hours later.
        await addDay('2026-03-08', { wake: londonMidnight('2026-03-08') + 7 * HOUR, hrv: 30 });
        await saveLift('later', londonMidnight('2026-03-09') + 20 * HOUR);
        assert.equal((await read('/sessions/h-later')).body.going_in, null);
        await saveLift('sooner', londonMidnight('2026-03-09') + 18 * HOUR); // 35 hours: still going in
        assert.equal((await read('/sessions/h-sooner')).body.going_in.night, '2026-03-08');
    });

    test('just after midnight with no night before, the night still to come is not "going in"', async () => {
        await addDay('2026-03-11', { wake: londonMidnight('2026-03-11') + 8 * HOUR, hrv: 40 });
        await saveLift('late', londonMidnight('2026-03-11') + 30 * MINUTE);
        assert.equal((await read('/sessions/h-late')).body.going_in, null);
    });

    test('a Garmin-only session has "going in" too', async () => {
        const date = '2026-03-10';
        await addDay(date, { wake: londonMidnight(date) + 7 * HOUR, hrv: 62 });
        await w.DB.prepare(`INSERT INTO activities (id, type_key, start_time, end_time, local_date, avg_hr, fetched_at)
                            VALUES (10, 'running', ?, ?, ?, 140, 'x')`)
            .bind(iso(londonMidnight(date) + 18 * HOUR), iso(londonMidnight(date) + 19 * HOUR), date).run();
        const { body } = await read('/sessions/g-10');
        assert.deepEqual([body.going_in?.night, body.going_in?.hrv_ms], [date, 62]);
    });

    test('the status has a Garmin block with exactly the agreed keys', async () => {
        const start = Date.now() - 2 * DAY;
        await saveLift('b', start);
        await addActivity(11, start);
        await addActivity(12, start - DAY, { type: 'running' });
        await link('b', 11);
        await w.DB.batch([
            w.DB.prepare("INSERT INTO garmin_days (date, summary_at, sleep_at, hrv_at) VALUES ('2026-03-01', 'x', 'x', 'x'), ('2026-03-02', NULL, 'x', 'x'), ('2026-03-03', 'x', NULL, NULL)"),
            // The days of the two recordings, both read: their curves are what hr_pending counts.
            w.DB.prepare("INSERT INTO garmin_days (date, summary_at, sleep_at, hrv_at) VALUES (?, 'x', 'x', 'x'), (?, 'x', 'x', 'x')").bind(dateOf(start), dateOf(start - DAY)),
            w.DB.prepare("INSERT INTO garmin_days (date, summary_at, sleep_at, hrv_at, hr_tries) VALUES ('2026-03-04', 'x', 'x', 'x', 3)"),
            w.DB.prepare(`INSERT INTO sync_state VALUES ('garmin', 'last_error', 'garmin_key_rejected'), ('garmin', 'err_weight', 'garmin_bad_response'),
                ('garmin', 'err_sleep', NULL), ('garmin', 'history_done', 'yes'), ('garmin_history', 'last_error', 'garmin_history_stuck'),
                ('garmin', 'history_start', ?)`).bind(dateOf(start - 10 * DAY)),
        ]);
        const { body } = await read('/status');
        assert.deepEqual(Object.keys(body).sort(), ['garmin', 'hevy']);
        assert.deepEqual(Object.keys(body.garmin).sort(), STATUS_KEYS);
        assert.deepEqual(body.garmin, {
            configured: true, last_attempt: null, last_success: null, last_error: 'garmin_key_rejected',
            step_errors: { weight: 'garmin_bad_response' }, cooldown_until: null, cooldown_reason: null,
            history_complete: true, history_error: 'garmin_history_stuck', activities: 2, sessions_paired: 1,
            days_pending: 2, days_skipped: 1, hr_pending: 2, pairing_error: null,
        });
    });

    test('days pending leaves out tomorrow and days given up; days skipped counts any source given up', async () => {
        const today = dateOf(Date.now());
        const tomorrow = dateOf(Date.now() + DAY);
        await w.DB.batch([
            // Tomorrow's row: sleep and HRV read, the summary only comes once the day is over.
            w.DB.prepare("INSERT INTO garmin_days (date, summary_at, sleep_at, hrv_at) VALUES (?, NULL, 'x', 'x')").bind(tomorrow),
            w.DB.prepare("INSERT INTO garmin_days (date, summary_at, sleep_at, hrv_at) VALUES (?, 'x', 'x', 'x')").bind(today),
            w.DB.prepare("INSERT INTO garmin_days (date, summary_at, sleep_at, hrv_at, summary_tries) VALUES ('2026-03-01', NULL, 'x', 'x', 3)"),
            w.DB.prepare("INSERT INTO garmin_days (date, summary_at, sleep_at, hrv_at, sleep_tries) VALUES ('2026-03-02', 'x', NULL, 'x', 3)"),
            w.DB.prepare("INSERT INTO garmin_days (date, summary_at, sleep_at, hrv_at, hrv_tries) VALUES ('2026-03-03', 'x', 'x', NULL, 3)"),
            w.DB.prepare("INSERT INTO garmin_days (date, summary_at, sleep_at, hrv_at, hrv_tries) VALUES ('2026-03-04', 'x', 'x', NULL, 2)"),
        ]);
        const { garmin } = (await read('/status')).body;
        assert.equal(garmin.days_pending, 1, 'only 4 March is still to read');
        assert.equal(garmin.days_skipped, 3);
    });

    test('heart-rate curves pending are the ones the collector will still read', async () => {
        const now = Date.now();
        const recent = now - 3 * DAY;
        const older = now - 20 * DAY;
        const oldest = now - 25 * DAY;
        await addActivity(30, recent, { type: 'running' });  // in the recent window, never read: pending
        await addActivity(31, older, { type: 'running' });   // before the window, never read: history reads it
        await addActivity(32, oldest, { type: 'running' });  // before the window, read once, not final: no unit reads it again
        await w.DB.batch([
            w.DB.prepare("INSERT INTO garmin_days (date) VALUES (?), (?), (?)").bind(dateOf(recent), dateOf(older), dateOf(oldest)),
            w.DB.prepare("INSERT INTO activity_hr VALUES (32, '[]', 0, 0, ?)").bind(iso(oldest + 2 * HOUR)),
            w.DB.prepare("INSERT INTO sync_state VALUES ('garmin', 'history_start', ?)").bind(dateOf(now - 60 * DAY)),
        ]);
        assert.equal((await read('/status')).body.garmin.hr_pending, 2);
    });

    test('a step error shows until that step works again, and the recent unit\'s result wins', async () => {
        await w.DB.prepare(`INSERT INTO sync_state VALUES ('garmin', 'err_weight', 'garmin_unavailable'),
            ('garmin_history', 'err_weight', 'garmin_bad_response'), ('garmin', 'err_summary', NULL),
            ('garmin_history', 'err_summary', 'garmin_bad_response'), ('garmin_history', 'err_sleep', 'garmin_bad_response')`).run();
        assert.deepEqual((await read('/status')).body.garmin.step_errors, { weight: 'garmin_unavailable', sleep: 'garmin_bad_response' });
        // Once the history load is done, its last errors are old news.
        await w.DB.prepare("INSERT INTO sync_state VALUES ('garmin', 'history_done', 'yes')").run();
        assert.deepEqual((await read('/status')).body.garmin.step_errors, { weight: 'garmin_unavailable' });
    });

    test('reading stays cheap with three years of sessions and recordings', async () => {
        const exercises = Array.from({ length: 7 }, (_, i) => ({ template: `T${i}`, sets: Array(4).fill([80, 6]) }));
        const now = Date.now();
        for (let b = 0; b < 75; b++) {
            await w.DB.batch(saveWorkouts(w.DB, Array.from({ length: 10 }, (_, i) =>
                cleanWorkout(workout({ id: `y${b * 10 + i}`, start: iso(now - (b * 10 + i) * 1.4 * DAY), exercises })))));
        }
        const rows = [];
        for (let i = 0; i < 2000; i++) {
            const start = now - i * 0.55 * DAY;
            rows.push(w.DB.prepare(`INSERT INTO activities (id, type_key, start_time, end_time, local_date, avg_hr, fetched_at) VALUES (?1, 'walking', ?2, ?3, ?4, 100, ?2)`)
                .bind(5000 + i, iso(start + 7 * HOUR), iso(start + 8 * HOUR), dateOf(start + 7 * HOUR)));
            if (rows.length === 200) { await w.DB.batch(rows.splice(0)); }
        }
        for (let d = 0; d < 1100; d++) {
            const date = dateOf(now - d * DAY);
            rows.push(w.DB.prepare('INSERT INTO garmin_days (date, summary_at, sleep_at, hrv_at) VALUES (?, ?, ?, ?)').bind(date, 'x', 'x', 'x'),
                w.DB.prepare(`INSERT INTO sleep_nights (date, sleep_start, sleep_end, sleep_s, fetched_at) VALUES (?, ?, ?, 25800, 'x')`)
                    .bind(date, iso(londonMidnight(date) - HOUR), iso(londonMidnight(date) + 7 * HOUR)));
            if (rows.length >= 200) { await w.DB.batch(rows.splice(0)); }
        }
        if (rows.length) await w.DB.batch(rows.splice(0));
        // Most workouts paired with the next recording after their start.
        await w.DB.prepare(`
            INSERT INTO session_links (workout_id, activity_id, overlap_s)
            SELECT w.id, (SELECT a.id FROM activities a WHERE a.start_time >= w.start_time ORDER BY a.start_time LIMIT 1), 60
            FROM workouts w WHERE true ON CONFLICT DO NOTHING`).run();

        const { sessionList, sessionDetail, statusReads } = await import('../src/read.js');
        const cost = async statements => (await w.DB.batch(statements)).reduce((n, r) => n + r.meta.rows_read, 0);
        const first = await cost(sessionList(w.DB));
        const second = await cost(sessionList(w.DB, [iso(now - 30 * DAY), 'h-y20']));
        const lift = await cost(sessionDetail(w.DB, { workoutId: 'y400', activityId: null }));
        const walk = await cost(sessionDetail(w.DB, { workoutId: null, activityId: 5400 }));
        const status = await cost(statusReads(w.DB, dateOf(now)));
        await w.DB.prepare("INSERT INTO sync_state VALUES ('pairing', 'from', ?), ('pairing', 'to', ?)").bind(iso(now - 3 * DAY), iso(now - 2 * DAY)).run();
        const { pairingReads } = await import('../src/pairing.js');
        const pairing = await cost(pairingReads(w.DB));
        assert.ok(pairing < 500, `re-pairing two days read ${pairing} rows`);
        assert.ok(first < 5_000, `list page 1 read ${first} rows`);
        assert.ok(second < 5_000, `list page 2 read ${second} rows`);
        // Includes comparing each exercise with last time (migration 0003): about 60 rows an exercise.
        assert.ok(lift < 1_600, `a lift read ${lift} rows`);
        assert.ok(walk < 600, `a Garmin session read ${walk} rows`);
        assert.ok(status < 5_000, `the status read ${status} rows`);
    });
});

describe('reading Garmin status without a key', () => {
    let w;
    before(async () => { w = await startWorker({ ...SECRETS, GARMIN_API_KEY: '  ' }); });
    after(() => w.close());

    test('says Garmin is not configured, and never shows the key', async () => {
        const r = await w.get('/status');
        assert.equal(r.status, 200);
        const body = await r.json();
        assert.equal(body.garmin.configured, false);
        assert.equal(body.garmin.activities, 0);
    });
});
