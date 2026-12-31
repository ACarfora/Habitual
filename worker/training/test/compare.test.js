import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startWorker, workout } from './helpers.js';
import { cleanWorkout } from '../src/hevy.js';
import { saveWorkouts } from '../src/db.js';

// "Compared with last time" (Phase 4 design §6): each exercise of a workout against the last
// earlier workout with the same title that has it, or failing that the last on any day.
describe('comparing each exercise with last time', () => {
    let w;
    before(async () => { w = await startWorker(); });
    beforeEach(() => w.clear());
    after(() => w.close());

    const save = (...workouts) => w.DB.batch(saveWorkouts(w.DB, workouts.map(cleanWorkout)));
    const squat = (sets, extra = {}) => ({ template: 'SQUAT01', title: 'Squat (Barbell)', sets, ...extra });
    const lift = (id, start, sets, title = 'Leg Day') => workout({ id, start, title, exercises: [squat(sets)] });
    const compare = async (id, position = 0) => {
        const r = await w.get(`/sessions/h-${id}`);
        assert.equal(r.status, 200);
        return (await r.json()).exercises[position].compare;
    };

    test('heavier top weight', async () => {
        await save(lift('a', '2026-12-23T18:00:00Z', [[100, 5], [100, 5], [100, 5]]),
            lift('b', '2026-12-30T18:00:00Z', [[102.5, 5], [102.5, 5], [102.5, 5]]));
        assert.deepEqual(await compare('b'), {
            basis: 'weight', first_time: false, prev_date: '2026-12-23', same_title: true,
            top_kg: 102.5, prev_top_kg: 100, reps_at_top: 15, prev_reps_at_top: 15, reps_total: 15, prev_reps_total: 15,
        });
    });

    test('lighter top weight', async () => {
        await save(lift('a', '2026-12-23T18:00:00Z', [[100, 5]]), lift('b', '2026-12-30T18:00:00Z', [[95, 5]]));
        const c = await compare('b');
        assert.equal(c.top_kg, 95);
        assert.equal(c.prev_top_kg, 100);
    });

    for (const [name, now, expected] of [
        ['same weight more reps', [[100, 5], [100, 5], [100, 5]], 15],
        ['same weight fewer reps', [[100, 5], [100, 4], [100, 3]], 12],
        ['same weight equal reps', [[100, 5], [100, 4], [100, 4]], 13],
    ]) {
        test(name, async () => {
            await save(lift('a', '2026-12-23T18:00:00Z', [[100, 5], [100, 4], [100, 4]]), lift('b', '2026-12-30T18:00:00Z', now));
            const c = await compare('b');
            assert.equal(c.top_kg, c.prev_top_kg);
            assert.equal(c.prev_reps_at_top, 13);
            assert.equal(c.reps_at_top, expected);
        });
    }

    test('reps at the top weight leave out lighter working sets', async () => {
        await save(lift('a', '2026-12-23T18:00:00Z', [[100, 5], [90, 8]]), lift('b', '2026-12-30T18:00:00Z', [[100, 3], [90, 10]]));
        const c = await compare('b');
        assert.equal(c.reps_at_top, 3);
        assert.equal(c.prev_reps_at_top, 5);
        assert.equal(c.reps_total, 13);
    });

    test('warm-ups are ignored', async () => {
        await save(lift('a', '2026-12-23T18:00:00Z', [[120, 1, 'warmup'], [100, 5]]),
            lift('b', '2026-12-30T18:00:00Z', [[130, 1, 'warmup'], [100, 5]]));
        const c = await compare('b');
        assert.equal(c.top_kg, 100);
        assert.equal(c.prev_top_kg, 100);
        assert.equal(c.reps_total, 5);
    });

    test('a session with only warm-ups of the lift is not "last time": look further back', async () => {
        await save(lift('a', '2026-12-16T18:00:00Z', [[100, 5]]),
            lift('t', '2026-12-22T18:00:00Z', [[80, 5]], 'Tuesday'),
            lift('m', '2026-12-23T18:00:00Z', [[60, 5, 'warmup']]),
            lift('b', '2026-12-30T18:00:00Z', [[102.5, 5]]));
        const c = await compare('b');
        assert.equal(c.first_time, false);
        assert.equal(c.prev_date, '2026-12-16', 'the same title still comes before a more recent other day');
        assert.equal(c.prev_top_kg, 100);
        assert.equal(c.same_title, true);
    });

    test('on other days too, warm-up-only sessions are skipped', async () => {
        await save(lift('a', '2026-12-21T18:00:00Z', [[95, 5]], 'Monday'), lift('t', '2026-12-29T18:00:00Z', [[60, 5, 'warmup']], 'Tuesday'),
            lift('b', '2026-12-30T18:00:00Z', [[100, 5]], 'Wednesday Legs'));
        const c = await compare('b');
        assert.equal(c.prev_date, '2026-12-21');
        assert.equal(c.same_title, false);
    });

    test('warm-ups in one row and working sets in another still count as done', async () => {
        await save(workout({ id: 'a', start: '2026-12-23T18:00:00Z', title: 'Leg Day', exercises: [squat([[60, 5, 'warmup']]), squat([[100, 5]])] }),
            lift('b', '2026-12-30T18:00:00Z', [[100, 5]]));
        assert.equal((await compare('b')).prev_date, '2026-12-23');
    });

    test('only ever warmed up before: the first working sets are the first time', async () => {
        await save(lift('a', '2026-12-23T18:00:00Z', [[60, 5, 'warmup']]), lift('b', '2026-12-30T18:00:00Z', [[100, 5]]));
        const c = await compare('b');
        assert.equal(c.first_time, true);
        assert.equal(c.prev_date, null);
        assert.equal(c.prev_top_kg, null);
    });

    test('first time', async () => {
        await save(lift('b', '2026-12-30T18:00:00Z', [[100, 5]]));
        const c = await compare('b');
        assert.equal(c.first_time, true);
        assert.equal(c.same_title, false);
        for (const key of ['prev_date', 'prev_top_kg', 'prev_reps_at_top', 'prev_reps_total']) assert.equal(c[key], null, key);
        assert.equal(c.top_kg, 100);
    });

    test('previous occurrence months back', async () => {
        const other = id => workout({ id, start: `2026-${id.slice(1)}T18:00:00Z`, title: 'Leg Day', exercises: [{ template: 'BENCH001', sets: [[60, 5]] }] });
        await save(lift('a', '2026-06-13T18:00:00Z', [[90, 5]]), other('x08-01'), other('x10-01'), other('x12-01'),
            lift('b', '2026-12-30T18:00:00Z', [[100, 5]]));
        const c = await compare('b');
        assert.equal(c.prev_date, '2026-06-13');
        assert.equal(c.prev_top_kg, 90);
    });

    test('same exercise twice in the previous workout: the heavier row wins', async () => {
        await save(workout({ id: 'a', start: '2026-12-23T18:00:00Z', title: 'Leg Day', exercises: [squat([[80, 8]]), squat([[100, 5], [100, 4]])] }),
            lift('b', '2026-12-30T18:00:00Z', [[100, 5]]));
        const c = await compare('b');
        assert.equal(c.prev_top_kg, 100);
        assert.equal(c.prev_reps_at_top, 9);
        assert.equal(c.prev_reps_total, 17);
    });

    test('same start time uses the id order', async () => {
        await save(lift('m', '2026-12-30T18:00:00Z', [[90, 5]]), lift('n', '2026-12-30T18:00:00Z', [[100, 5]]));
        assert.equal((await compare('n')).prev_top_kg, 90);
        assert.equal((await compare('m')).first_time, true);
    });

    test('same title wins over a more recent other day', async () => {
        await save(lift('a', '2026-12-23T18:00:00Z', [[100, 5]], 'Wednesday Legs'),
            lift('t', '2026-12-29T18:00:00Z', [[80, 5]], 'Tuesday'),
            lift('b', '2026-12-30T18:00:00Z', [[102.5, 5]], 'Wednesday Legs'));
        const c = await compare('b');
        assert.equal(c.prev_date, '2026-12-23');
        assert.equal(c.prev_top_kg, 100);
        assert.equal(c.same_title, true);
    });

    test('title match ignores case and spaces', async () => {
        await save(lift('a', '2026-12-23T18:00:00Z', [[100, 5]], 'wednesday legs'),
            lift('t', '2026-12-29T18:00:00Z', [[80, 5]], 'Tuesday'),
            lift('b', '2026-12-30T18:00:00Z', [[102.5, 5]], 'Wednesday Legs'));
        // Titles are trimmed when saved; spaces put back in the table must still match.
        await w.DB.prepare("UPDATE workouts SET title = ' wednesday legs ' WHERE id = 'a'").run();
        const c = await compare('b');
        assert.equal(c.prev_date, '2026-12-23');
        assert.equal(c.same_title, true);
    });

    test('falls back to any day when no same-title workout has the lift', async () => {
        await save(lift('a', '2026-12-22T18:00:00Z', [[95, 5]], 'Tuesday'),
            workout({ id: 'o', start: '2026-12-23T18:00:00Z', title: 'Wednesday Legs', exercises: [{ template: 'BENCH001', sets: [[60, 5]] }] }),
            lift('t', '2026-12-29T18:00:00Z', [[97.5, 5]], 'Tuesday'),
            lift('b', '2026-12-30T18:00:00Z', [[100, 5]], 'Wednesday Legs'));
        const c = await compare('b');
        assert.equal(c.same_title, false);
        assert.equal(c.prev_date, '2026-12-29');
        assert.equal(c.prev_top_kg, 97.5);
    });

    test('untitled workout uses the fallback', async () => {
        await save(lift('a', '2026-12-23T18:00:00Z', [[100, 5]]), lift('b', '2026-12-30T18:00:00Z', [[102.5, 5]]));
        // The cleaner names an untitled workout "Workout"; an empty title can only come from the table.
        await w.DB.prepare("UPDATE workouts SET title = '' WHERE id IN ('a', 'b')").run();
        const c = await compare('b');
        assert.equal(c.same_title, false);
        assert.equal(c.prev_top_kg, 100);
    });

    test('reps-only exercise compares total working reps', async () => {
        const dips = (id, start, sets) => workout({ id, start, title: 'Leg Day', exercises: [{ template: 'DIP0001', title: 'Dip', sets }] });
        await save(dips('a', '2026-12-23T18:00:00Z', [[null, 10], [null, 8]]), dips('b', '2026-12-30T18:00:00Z', [[null, 12], [null, 10]]));
        await w.DB.prepare("UPDATE exercise_templates SET type = 'reps_only' WHERE id = 'DIP0001'").run();
        const c = await compare('b');
        assert.equal(c.basis, 'reps');
        assert.equal(c.reps_total, 22);
        assert.equal(c.prev_reps_total, 18);
    });

    test('weighted bodyweight compares the added weight', async () => {
        const pulls = (id, start, sets) => workout({ id, start, title: 'Leg Day', exercises: [{ template: 'PULL001', title: 'Pull Up (Weighted)', sets }] });
        await save(pulls('a', '2026-12-23T18:00:00Z', [[10, 8]]), pulls('b', '2026-12-30T18:00:00Z', [[12.5, 8]]));
        await w.DB.prepare("UPDATE exercise_templates SET type = 'bodyweight_reps' WHERE id = 'PULL001'").run();
        const c = await compare('b');
        assert.equal(c.basis, 'weight');
        assert.equal(c.top_kg, 12.5);
        assert.equal(c.prev_top_kg, 10);
    });

    test('assisted exercise has no comparison', async () => {
        const dips = (id, start) => workout({ id, start, title: 'Leg Day', exercises: [{ template: 'DIP0001', title: 'Dip', sets: [[20, 8]] }] });
        await save(dips('a', '2026-12-23T18:00:00Z'), dips('b', '2026-12-30T18:00:00Z'));
        await w.DB.prepare("UPDATE exercise_templates SET type = 'bodyweight_assisted_reps' WHERE id = 'DIP0001'").run();
        assert.equal(await compare('b'), null);
    });

    test('exercise without template has no comparison', async () => {
        const custom = (id, start) => workout({ id, start, title: 'Leg Day', exercises: [{ template: '', title: 'Odd Lift', sets: [[50, 5]] }] });
        await save(custom('a', '2026-12-23T18:00:00Z'), custom('b', '2026-12-30T18:00:00Z'));
        assert.equal(await compare('b'), null);
    });

    test('an exercise with only warm-ups has no comparison', async () => {
        await save(lift('a', '2026-12-23T18:00:00Z', [[100, 5]]), lift('b', '2026-12-30T18:00:00Z', [[60, 5, 'warmup']]));
        assert.equal(await compare('b'), null);
    });

    test('editing the previous workout carries through', async () => {
        await save(lift('a', '2026-12-23T18:00:00Z', [[100, 5]]), lift('b', '2026-12-30T18:00:00Z', [[102.5, 5]]));
        // Hevy sends the edit with a newer updated_at, or the save would skip it as unchanged.
        await save(workout({ id: 'a', start: '2026-12-23T18:00:00Z', title: 'Leg Day', updated: '2026-12-31T10:00:00Z', exercises: [squat([[97.5, 5]])] }));
        assert.equal((await compare('b')).prev_top_kg, 97.5);
    });

    test('deleting the previous workout carries through', async () => {
        await save(lift('a', '2026-12-16T18:00:00Z', [[95, 5]]), lift('m', '2026-12-23T18:00:00Z', [[100, 5]]),
            lift('b', '2026-12-30T18:00:00Z', [[102.5, 5]]));
        await w.DB.prepare("DELETE FROM workouts WHERE id = 'm'").run();
        const c = await compare('b');
        assert.equal(c.prev_date, '2026-12-16');
        assert.equal(c.prev_top_kg, 95);
    });

    test('activity details are unchanged', async () => {
        const r = await w.get('/sessions/g-123');
        assert.equal(r.status, 404);
    });

    test('detail stays cheap', async () => {
        const exercises = Array.from({ length: 6 }, (_, i) => ({ template: `T${i}`, sets: Array(4).fill([80, 6]) }));
        const DAY = 86_400_000;
        for (let b = 0; b < 45; b++) {
            await save(...Array.from({ length: 10 }, (_, i) => workout({
                id: `y${b * 10 + i}`, title: ['Monday', 'Tuesday', 'Wednesday', 'Friday'][(b * 10 + i) % 4],
                start: new Date(Date.UTC(2026, 11, 30) - (b * 10 + i) * 1.75 * DAY).toISOString(), exercises,
            })));
        }
        const { sessionDetail } = await import('../src/read.js');
        const statements = sessionDetail(w.DB, { workoutId: 'y200', activityId: null });
        const rows = async list => (await w.DB.batch(list)).reduce((n, r) => n + r.meta.rows_read, 0);
        const all = await rows(statements);
        const without = await rows(statements.slice(0, -1));
        assert.ok(all < 3_000, `detail read ${all} rows`);
        assert.ok(all - without <= 1_000, `the comparison read ${all - without} rows`);

        // The dearest case: an exercise never done before looks through every earlier workout, twice.
        await save(workout({ id: 'new', title: 'Monday', start: '2026-12-31T18:00:00Z', exercises: [{ template: 'NEVER01', sets: [[50, 5]] }] }));
        const first = sessionDetail(w.DB, { workoutId: 'new', activityId: null });
        const [{ results: [row], meta }] = await w.DB.batch(first.slice(-1));
        assert.equal(row.first_time, 1);
        assert.ok(meta.rows_read <= 10_000, `a first-time exercise read ${meta.rows_read} rows over 450 workouts`);
    });
});
