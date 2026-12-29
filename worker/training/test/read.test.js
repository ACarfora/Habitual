import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startWorker, workout, template } from './helpers.js';
import { cleanWorkout } from '../src/hevy.js';
import { saveWorkouts } from '../src/db.js';

const DAY = 86_400_000;

describe('reading sessions and trends', () => {
    let w;
    before(async () => { w = await startWorker(); });
    beforeEach(() => w.clear());
    after(() => w.close());

    const save = (...workouts) => w.DB.batch(saveWorkouts(w.DB, workouts.map(cleanWorkout)));
    const read = async path => {
        const r = await w.get(path);
        assert.equal(r.headers.get('Cache-Control'), 'no-store');
        return { status: r.status, body: await r.json() };
    };
    const daysAgo = n => new Date(Date.now() - n * DAY).toISOString();

    test('lists sessions newest first with their totals', async () => {
        await save(workout({ id: 'old', start: '2026-03-01T10:00:00Z' }), workout({ id: 'new', start: '2026-03-03T10:00:00Z' }));
        const { status, body } = await read('/sessions');
        assert.equal(status, 200);
        assert.deepEqual(body.sessions.map(s => s.id), ['h-new', 'h-old']);
        assert.deepEqual(body.sessions[0], {
            id: 'h-new', kind: 'lift', title: 'Push Day', start_time: '2026-03-03T10:00:00.000Z',
            end_time: '2026-03-03T11:00:00.000Z', local_date: '2026-03-03', duration_s: 3600,
            exercise_count: 1, working_sets: 2, volume_kg: 880,
            // Filled in when the workout is paired with a Garmin recording (read-garmin.test.js).
            paired_id: null, activity_type: null, avg_hr: null, max_hr: null, calories: null, distance_m: null,
        });
        assert.equal(body.next, null);
    });

    test('pages through every session once, even when two start together', async () => {
        await save(...Array.from({ length: 45 }, (_, i) =>
            workout({ id: `s${i}`, start: new Date(Date.UTC(2026, 0, 1 + Math.floor(i / 2))).toISOString() })));
        const seen = [];
        let path = '/sessions';
        for (let i = 0; path && i < 10; i++) {
            const { body } = await read(path);
            assert.ok(body.sessions.length <= 20);
            seen.push(...body.sessions.map(s => s.id));
            path = body.next && `/sessions?before=${encodeURIComponent(body.next)}`;
        }
        assert.equal(seen.length, 45);
        assert.equal(new Set(seen).size, 45);
    });

    test('opens one session with its exercises and sets in order', async () => {
        await save(
            workout({ id: 'a', exercises: [
                { title: 'Bench', sets: [[40, 10, 'warmup'], [80, 6, 'normal', { rpe: 8 }]] },
                { title: 'Row', template: 'ROW', superset: 1, notes: 'Slow', sets: [[60, 1]] },
            ] }),
            workout({ id: 'b' }),
        );
        const { body } = await read('/sessions/h-a');
        assert.equal(body.session.id, 'h-a');
        assert.equal(body.session.notes, 'Felt good');
        assert.deepEqual(body.exercises.map(e => [e.title, e.type, e.superset, e.notes, e.e1rm_kg, e.sets.length]),
            [['Bench', null, null, null, 96, 2], ['Row', null, 1, 'Slow', 60, 1]]);
        assert.deepEqual(body.exercises[0].sets[1], {
            type: 'normal', weight_kg: 80, reps: 6, distance_m: null, duration_s: null, rpe: 8, custom_metric: null, e1rm_kg: 96,
        });
    });

    test('a looked-up exercise shows its type, and every kind of set value comes back', async () => {
        const extra = { distance_meters: 400, duration_seconds: 90, rpe: 8, custom_metric: 3 };
        await save(workout({ id: 'a', exercises: [{ template: 'DIP', sets: [[20, 8, 'normal', extra]] }] }));
        await w.DB.prepare("UPDATE exercise_templates SET type = 'bodyweight_assisted_reps' WHERE id = 'DIP'").run();
        const [exercise] = (await read('/sessions/h-a')).body.exercises;
        assert.equal(exercise.type, 'bodyweight_assisted_reps');
        assert.deepEqual(exercise.sets[0], {
            type: 'normal', weight_kg: 20, reps: 8, distance_m: 400, duration_s: 90, rpe: 8, custom_metric: 3, e1rm_kg: null,
        });
    });

    test('trends keep unnamed exercises apart, use the latest name, and cover the period asked for', async () => {
        const bench = (days, title) => workout({ start: daysAgo(days), exercises: [{ title, sets: [[80, 6]] }] });
        const custom = workout({ start: daysAgo(2), exercises: [{ title: 'One', sets: [[50, 1]] }, { title: 'Two', sets: [[60, 1]] }] });
        custom.exercises.forEach(e => { e.exercise_template_id = null; });
        await save(bench(280, 'Old name'), bench(56, 'Old name'), bench(1, 'New name'), custom);
        const points = async query => (await read(`/trends${query}`)).body.exercises.find(e => e.template_id === 'BENCH001').points.length;
        assert.deepEqual([await points('?weeks=52'), await points(''), await points('?weeks=4')], [3, 2, 1]);
        const { exercises } = (await read('/trends')).body;
        assert.deepEqual(exercises.map(e => e.title).sort(), ['New name', 'One', 'Two']);
    });

    test('an unknown or malformed session is simply not found', async () => {
        for (const id of ['h-missing', 'missing', 'h-', 'g-1', "h-'%20OR%201=1--", '%E0%A4%A']) {
            assert.equal((await read(`/sessions/${id}`)).status, 404, id);
        }
    });

    test('a bad page marker is refused', async () => {
        for (const bad of ['x', '2026', '~', "2026-03-01T10:00:00.000Z~' OR 1=1"]) {
            assert.equal((await read(`/sessions?before=${encodeURIComponent(bad)}`)).status, 400, bad);
        }
    });

    test('text from Hevy is returned exactly as typed, as JSON', async () => {
        const title = '<img src=x onerror=alert(1)> "quoted" 💪';
        await save(workout({ id: 'x', title }));
        const r = await w.get('/sessions');
        assert.equal(r.headers.get('Content-Type'), 'application/json');
        assert.equal(r.headers.get('X-Content-Type-Options'), 'nosniff');
        assert.equal((await r.json()).sessions[0].title, title);
    });

    test('trends give best 1RM per exercise over time, and weekly totals', async () => {
        await save(
            workout({ start: daysAgo(3), exercises: [{ sets: [[85, 6]] }] }),
            workout({ start: daysAgo(10), exercises: [{ sets: [[80, 6]] }, { template: 'ROW', title: 'Row', sets: [[60, 1]] }] }),
            workout({ start: daysAgo(60), exercises: [{ sets: [[70, 6]] }] }),
        );
        const { body } = await read('/trends?weeks=4');
        const bench = body.exercises.find(e => e.template_id === 'BENCH001');
        assert.deepEqual(bench.points.map(p => p.e1rm_kg), [96, 102]);
        assert.ok(bench.points[0].date < bench.points[1].date);
        assert.equal(body.exercises.length, 2);
        assert.equal(body.weeks.reduce((n, x) => n + x.sessions, 0), 2);
        assert.deepEqual(Object.keys(body.weeks[0]).sort(), ['duration_s', 'sessions', 'volume_kg', 'week_start', 'working_sets']);
        assert.equal((await read('/trends?weeks=12')).body.exercises.find(e => e.template_id === 'BENCH001').points.length, 3);
    });

    test('the oldest week shown is a whole week', async () => {
        await save(...Array.from({ length: 40 }, (_, i) => workout({ start: daysAgo(i) })));
        const { weeks } = (await read('/trends?weeks=4')).body;
        assert.equal(weeks.length, 4);
        for (const week of weeks.slice(0, 3)) assert.equal(week.sessions, 7, week.week_start);
    });

    test('only the offered trend lengths are accepted', async () => {
        assert.equal((await read('/trends')).status, 200);
        for (const bad of ['0', '5', '99999', 'x', '-4', '', 'constructor', '__proto__']) assert.equal((await read(`/trends?weeks=${bad}`)).status, 400, bad);
    });

    test('reading stays cheap with years of history', async () => {
        const exercises = Array.from({ length: 7 }, (_, i) => ({ template: `T${i}`, sets: Array(4).fill([80, 6]) }));
        for (let b = 0; b < 75; b++) {
            await save(...Array.from({ length: 10 }, (_, i) => workout({ id: `y${b * 10 + i}`, start: daysAgo((b * 10 + i) * 1.4), exercises })));
        }
        const { sessionList, sessionDetail, trends } = await import('../src/read.js');
        const cost = async statements => (await w.DB.batch(statements)).reduce((n, r) => n + r.meta.rows_read, 0);
        const list = await cost(sessionList(w.DB));
        const detail = await cost(sessionDetail(w.DB, { workoutId: 'y400', activityId: null }));
        const quarter = await cost(trends(w.DB, 12));
        const year = await cost(trends(w.DB, 52));
        assert.ok(list < 5_000, `list read ${list} rows`);
        // Comparing each exercise with last time (migration 0003) reads its sets a few times over:
        // about 60 rows an exercise, so this session of 7 reads about 950. Over 5,000 a day fit.
        assert.ok(detail < 1_500, `detail read ${detail} rows`);
        // The free plan allows 5 million rows a day: 250 loads at 20,000, 62 at 80,000.
        assert.ok(quarter < 20_000, `12 weeks of trends read ${quarter} rows`);
        assert.ok(year < 80_000, `a year of trends read ${year} rows`);
    });
});
