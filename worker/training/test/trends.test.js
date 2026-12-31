// GET /trends (Phase 5): this week against last week up to the same London time, and the
// latest figures for each lift. Invented data only. The reply is built in Node with a fixed
// clock (getTrends(env, now)); the route itself is checked over HTTP.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startWorker, workout } from './helpers.js';
import { cleanWorkout } from '../src/hevy.js';
import { saveWorkouts } from '../src/db.js';
import { toLocalDate, weekRanges } from '../src/dates.js';
import { getTrends, trends } from '../src/read.js';
import { fakeFetch, loadPage, plain } from './page-helpers.js';

// Wednesday 30 Dec 2026, 15:00 in London (GMT). This week: Mon 28 Dec 00:00 until now.
// Last week: Mon 21 Dec 00:00 until Wed 23 Dec 15:00.
const NOW = Date.parse('2026-12-30T15:00:00Z');
const SQUAT = 'D04AC939';
const BENCH = '79D0BB3A';

const WEEK_KEYS = ['compare', 'from', 'hrv_ms', 'resting_hr', 'sessions', 'sleep_s', 'to', 'until', 'weigh_ins', 'weight_kg'];
const COMPARE_KEYS = ['basis', 'date', 'first_time', 'prev_date', 'prev_reps_at_top', 'prev_reps_total', 'prev_top_kg', 'reps_at_top',
    'reps_total', 'same_title', 'template_id', 'title', 'top_kg'];
const LIFT_KEYS = ['date', 'distance_m', 'duration_s', 'e1rm_kg', 'reps', 'template_id', 'title', 'type', 'weight_kg'];

describe('the weekly view and lift list', () => {
    let w;
    before(async () => { w = await startWorker(); });
    beforeEach(() => w.clear());
    after(() => w.close());

    const save = (...workouts) => w.DB.batch(saveWorkouts(w.DB, workouts.map(cleanWorkout)));
    const squat = (sets, title = 'Squat (Barbell)') => ({ template: SQUAT, title, sets });
    const bench = sets => ({ template: BENCH, title: 'Bench Press (Barbell)', sets });
    const lift = (id, start, exercises = [squat([[100, 5]])], title = 'Leg Day') => workout({ id, start, title, exercises });
    const at = (now = NOW) => getTrends({ DB: w.DB }, now);
    const addActivity = (id, start, type = 'strength_training', minutes = 45) => w.DB.prepare(`
        INSERT INTO activities (id, type_key, start_time, end_time, local_date, elapsed_s, fetched_at)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?3)
    `).bind(id, type, new Date(Date.parse(start)).toISOString(), new Date(Date.parse(start) + minutes * 60_000).toISOString(),
        toLocalDate(start), minutes * 60).run();
    const link = (workoutId, activityId) => w.DB.prepare('INSERT INTO session_links VALUES (?, ?, 0)').bind(workoutId, activityId).run();
    const addDay = (date, { sleep = null, hrv = null, rhr = null, kg = null } = {}) => w.DB.batch([
        w.DB.prepare('INSERT INTO garmin_days (date) VALUES (?) ON CONFLICT DO NOTHING').bind(date),
        ...(sleep === null ? [] : [w.DB.prepare("INSERT INTO sleep_nights (date, sleep_s, fetched_at) VALUES (?, ?, 'x')").bind(date, sleep)]),
        ...(hrv === null ? [] : [w.DB.prepare("INSERT INTO hrv_nights (date, last_night_ms, fetched_at) VALUES (?, ?, 'x')").bind(date, hrv)]),
        ...(rhr === null ? [] : [w.DB.prepare("INSERT INTO daily_summary (date, resting_hr, fetched_at) VALUES (?, ?, 'x')").bind(date, rhr)]),
        ...(kg === null ? [] : [w.DB.prepare("INSERT INTO weights (date, weight_kg, measured_at, fetched_at) VALUES (?, ?, 'x', 'x')").bind(date, kg)]),
    ]);
    const setType = (id, type) => w.DB.prepare('UPDATE exercise_templates SET type = ? WHERE id = ?').bind(type, id).run();

    test('reply shape, over HTTP, with no-store', async () => {
        await save(lift('a', new Date(Date.now() - 1000).toISOString())); // just now, so always this week
        const r = await w.get('/trends');
        assert.equal(r.status, 200);
        assert.equal(r.headers.get('Cache-Control'), 'no-store');
        const body = await r.json();
        assert.deepEqual(Object.keys(body).sort(), ['lifts', 'week']);
        assert.deepEqual(Object.keys(body.week).sort(), ['last', 'this']);
        for (const week of [body.week.this, body.week.last]) assert.deepEqual(Object.keys(week).sort(), WEEK_KEYS);
        assert.deepEqual(Object.keys(body.lifts[0]).sort(), LIFT_KEYS);
        assert.equal(body.week.this.sessions, 1);
        assert.deepEqual(Object.keys(body.week.this.compare[0]).sort(), COMPARE_KEYS);
        assert.equal(typeof body.week.this.compare[0].first_time, 'boolean');
        assert.equal(typeof body.week.this.compare[0].same_title, 'boolean');
    });

    test('the page accepts the reply as sent, with and without data', async () => {
        const accepted = body => {
            const { TrainingData } = loadPage(['js/training-data.js'], { fetch: fakeFetch(() => ({ status: 200, body })) });
            TrainingData.setToken('k'.repeat(40));
            return TrainingData.fetchTrends();
        };
        const read = async () => (await w.get('/trends')).json();
        const empty = await read();
        assert.deepEqual(plain(await accepted(empty)), { ok: true, data: empty });
        await save(lift('a', new Date(Date.now() - 1000).toISOString())); // just now, so always this week
        const body = await read();
        assert.ok(body.week.this.compare.length && body.lifts.length, 'something to check');
        assert.deepEqual(plain(await accepted(body)), { ok: true, data: body });
    });

    test('ignores query parameters', async () => {
        await save(lift('a', '2026-12-01T18:00:00Z'));
        // This week runs until now, which moves between the two requests; everything else matches.
        const withoutNow = body => ({ ...body, week: { ...body.week, this: { ...body.week.this, until: null } } });
        const plain = await (await w.get('/trends')).json();
        const r = await w.get('/trends?weeks=12');
        assert.equal(r.status, 200);
        assert.deepEqual(withoutNow(await r.json()), withoutNow(plain));
    });

    test('needs the read token', async () => {
        assert.equal((await w.get('/trends', { Authorization: 'Bearer wrong-token-wrong-token-wrong-token' })).status, 401);
    });

    test('the week ranges are the ones for now', async () => {
        const { week } = await at();
        assert.deepEqual({ from: week.this.from, to: week.this.to, until: week.this.until },
            { from: '2026-12-28', to: '2026-12-30', until: '2026-12-30T15:00:00.000Z' });
        assert.deepEqual({ from: week.last.from, to: week.last.to, until: week.last.until },
            { from: '2026-12-21', to: '2026-12-23', until: '2026-12-23T15:00:00.000Z' });
    });

    test('sessions count everything except walks', async () => {
        await save(lift('a', '2026-12-28T18:00:00Z'), lift('b', '2026-12-29T18:00:00Z'), lift('c', '2026-12-29T07:00:00Z'));
        await addActivity(1, '2026-12-28T07:00:00Z', 'running');
        await addActivity(2, '2026-12-29T12:00:00Z', 'hiit');
        await addActivity(3, '2026-12-29T13:00:00Z', 'walking');
        await addActivity(4, '2026-12-29T14:00:00Z', 'casual_walking');
        await addActivity(5, '2026-12-29T07:00:00Z', 'strength_training');
        await link('c', 5); // counts once, as the workout
        assert.equal((await at()).week.this.sessions, 5);
        await addActivity(6, '2026-12-30T08:00:00Z', 'strength_training'); // no workout logged
        assert.equal((await at()).week.this.sessions, 6);
    });

    test('last week stops at the same time a week ago', async () => {
        await save(
            lift('mon', '2026-12-28T10:00:00Z'), lift('tue', '2026-12-29T10:00:00Z'),
            lift('lastTue', '2026-12-22T18:00:00Z'), lift('lastWed', '2026-12-23T18:00:00Z'),
            lift('lastWedMorning', '2026-12-23T14:59:00Z'), lift('beforeLast', '2026-12-20T23:59:00Z'),
        );
        await addActivity(7, '2026-12-23T15:00:00Z', 'running'); // exactly at the cutoff: out
        const { week } = await at();
        assert.equal(week.this.sessions, 2);
        assert.equal(week.last.sessions, 2); // Tue 18:00 and Wed 14:59
    });

    test('a session later today is not counted before it happens', async () => {
        await save(lift('later', '2026-12-30T18:00:00Z'));
        assert.equal((await at()).week.this.sessions, 0);
    });

    test('health rows use whole dates, averages skip missing days, and no data is null', async () => {
        await addDay('2026-12-21', { sleep: 25_000, hrv: 50, rhr: 50, kg: 80 });
        await addDay('2026-12-23', { sleep: 26_001, hrv: 55, kg: 80.333 }); // Wednesday, after 15:00 or not: whole date
        await addDay('2026-12-24', { sleep: 1, hrv: 1, rhr: 1, kg: 50 }); // Thursday: beyond last week's same day
        const { week } = await at();
        assert.equal(week.last.sleep_s, 25_501); // ROUND(25 500.5)
        assert.equal(week.last.hrv_ms, 52.5);
        assert.equal(week.last.resting_hr, 50);
        assert.equal(week.last.weight_kg, 80.17);
        assert.equal(week.last.weigh_ins, 2);
        assert.deepEqual([week.this.sleep_s, week.this.hrv_ms, week.this.resting_hr, week.this.weight_kg, week.this.weigh_ins],
            [null, null, null, null, 0]);
    });

    test("each week holds each lift's latest comparison in that range", async () => {
        await save(
            lift('w1', '2026-12-14T18:00:00Z', [squat([[100, 5]]), bench([[70, 5]])]),
            lift('w2', '2026-12-21T18:00:00Z', [squat([[100, 5], [100, 4]])]), // last week: reps short
            lift('w3', '2026-12-28T18:00:00Z', [squat([[100, 5], [100, 5]]), bench([[72.5, 5]])]), // this week
            lift('w4', '2026-12-29T18:00:00Z', [squat([[102.5, 5]])]), // this week again: the later one wins
        );
        const { week } = await at();
        const thisSquat = week.this.compare.filter(c => c.template_id === SQUAT);
        assert.equal(thisSquat.length, 1);
        assert.deepEqual(thisSquat[0], {
            template_id: SQUAT, title: 'Squat (Barbell)', date: '2026-12-29', basis: 'weight', first_time: false, same_title: true,
            prev_date: '2026-12-28', top_kg: 102.5, prev_top_kg: 100, reps_at_top: 5, prev_reps_at_top: 10, reps_total: 5, prev_reps_total: 10,
        });
        assert.equal(week.this.compare.find(c => c.template_id === BENCH).prev_top_kg, 70);
        assert.equal(week.last.compare.find(c => c.template_id === SQUAT).reps_at_top, 9);
        assert.equal(week.last.compare.find(c => c.template_id === BENCH), undefined); // not done last week
    });

    test('a first-time lift comes through as first time', async () => {
        await save(lift('w1', '2026-12-28T18:00:00Z', [bench([[60, 5]])]));
        const c = (await at()).week.this.compare.find(x => x.template_id === BENCH);
        assert.equal(c.first_time, true);
        assert.equal(c.prev_date, null);
    });

    test('lift line is the last working set at the heaviest weight, with that day\'s best 1RM', async () => {
        await save(lift('a', '2026-12-29T18:00:00Z', [squat([[40, 5, 'warmup'], [45, 5], [45, 4], [45, 4], [42.5, 6]])]));
        const squatLine = (await at()).lifts.find(l => l.template_id === SQUAT);
        assert.deepEqual(squatLine, {
            template_id: SQUAT, title: 'Squat (Barbell)', type: null, date: '2026-12-29',
            weight_kg: 45, reps: 4, duration_s: null, distance_m: null, e1rm_kg: 52.5, // ROUND(45 × (1 + 5/30), 1)
        });
    });

    test('latest workout wins, even when an older one was heavier', async () => {
        await save(lift('old', '2026-11-01T18:00:00Z', [squat([[140, 5]], 'Old name')]), lift('new', '2026-12-29T18:00:00Z', [squat([[100, 3]])]));
        const lines = (await at()).lifts.filter(l => l.template_id === SQUAT);
        assert.equal(lines.length, 1);
        assert.equal(lines[0].weight_kg, 100);
        assert.equal(lines[0].title, 'Squat (Barbell)'); // the latest name
        assert.equal(lines[0].date, '2026-12-29');
    });

    test('latest workout with only warm-ups gives a null set, with its date', async () => {
        await save(lift('old', '2026-11-01T18:00:00Z', [squat([[140, 5]])]), lift('new', '2026-12-29T18:00:00Z', [squat([[60, 5, 'warmup']])]));
        const line = (await at()).lifts.find(l => l.template_id === SQUAT);
        assert.deepEqual([line.date, line.weight_kg, line.reps, line.e1rm_kg], ['2026-12-29', null, null, null]);
    });

    test('an exercise done twice in its latest workout uses both', async () => {
        await save(lift('a', '2026-12-29T18:00:00Z', [squat([[100, 5]]), bench([[60, 5]]), squat([[110, 2], [105, 3]])]));
        const line = (await at()).lifts.find(l => l.template_id === SQUAT);
        assert.deepEqual([line.weight_kg, line.reps, line.e1rm_kg], [110, 2, 117.3]);
    });

    test('custom exercise with a main-lift title is not a main lift', async () => {
        const custom = workout({ id: 'c', start: '2026-12-29T18:00:00Z', exercises: [{ title: 'Squat (Barbell)', sets: [[50, 5]] }] });
        custom.exercises[0].exercise_template_id = null;
        await save(custom, lift('a', '2026-12-28T18:00:00Z'));
        const lines = (await at()).lifts.filter(l => l.title === 'Squat (Barbell)');
        assert.deepEqual(lines.map(l => [l.template_id, l.weight_kg]), [[null, 50], [SQUAT, 100]]);
    });

    test('reps-only, weighted bodyweight and timed lifts carry their own fields', async () => {
        await save(lift('a', '2026-12-29T18:00:00Z', [
            { template: 'DIP0001', title: 'Dips', sets: [[null, 12], [null, 10]] },
            { template: 'PULL001', title: 'Pull Up (Weighted)', sets: [[10, 8], [10, 6]] },
            { template: 'PLANK01', title: 'Plank', sets: [[null, null, 'normal', { duration_seconds: 60 }]] },
        ]));
        await setType('DIP0001', 'reps_only');
        await setType('PULL001', 'bodyweight_reps');
        await setType('PLANK01', 'duration');
        const byId = Object.fromEntries((await at()).lifts.map(l => [l.template_id, l]));
        assert.deepEqual([byId.DIP0001.type, byId.DIP0001.weight_kg, byId.DIP0001.reps, byId.DIP0001.e1rm_kg], ['reps_only', null, 10, null]);
        assert.deepEqual([byId.PULL001.type, byId.PULL001.weight_kg, byId.PULL001.reps, byId.PULL001.e1rm_kg], ['bodyweight_reps', 10, 6, null]);
        assert.deepEqual([byId.PLANK01.type, byId.PLANK01.duration_s, byId.PLANK01.reps], ['duration', 60, null]);
    });

    test('lifts are newest first by date, then by title', async () => {
        await save(
            lift('a', '2026-12-20T18:00:00Z', [squat([[100, 5]])]),
            lift('b', '2026-12-29T18:00:00Z', [{ template: 'ROW0001', title: 'Row', sets: [[60, 5]] }, bench([[70, 5]])]),
        );
        assert.deepEqual((await at()).lifts.map(l => l.title), ['Bench Press (Barbell)', 'Row', 'Squat (Barbell)']);
    });

    test('stays cheap with three years of history', async () => {
        const exercises = Array.from({ length: 5 }, (_, i) => ({ template: `T${i}`, title: `Lift ${i}`, sets: [[40, 5, 'warmup'], ...Array(4).fill([80, 6])] }));
        for (let b = 0; b < 70; b++) {
            await save(...Array.from({ length: 10 }, (_, i) => workout({
                id: `y${b * 10 + i}`, title: `Day ${i % 4}`, exercises, start: new Date(NOW - ((b * 10 + i) * 1.56 + 0.3) * 86_400_000).toISOString(),
            })));
        }
        const results = await w.DB.batch(trends(w.DB, weekRanges(NOW)));
        const rows = results.reduce((n, r) => n + r.meta.rows_read, 0);
        // The free plan allows 5 million rows a day.
        assert.ok(rows < 20_000, `trends read ${rows} rows`);
    });
});
