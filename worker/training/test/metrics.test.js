import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startWorker, workout } from './helpers.js';
import { cleanWorkout } from '../src/hevy.js';
import { saveWorkouts } from '../src/db.js';

describe('figures worked out by the database', () => {
    let w;
    before(async () => { w = await startWorker(); });
    beforeEach(() => w.clear());
    after(() => w.close());

    const save = async (...workouts) => w.DB.batch(saveWorkouts(w.DB, workouts.map(cleanWorkout)));
    const setType = (id, type) => w.DB.prepare('UPDATE exercise_templates SET type = ? WHERE id = ?').bind(type, id).run();

    test('estimated 1RM: Epley for 2 to 12 reps, the weight itself for one, no warm-ups', async () => {
        await save(workout({ exercises: [{ sets: [[100, 1], [80, 6], [60, 12], [50, 13], [70, 5, 'warmup'], [90, 0], [null, 8], [80, null], [80, 3, 'dropset'], [80, 3, 'failure']] }] }));
        const rows = await w.rows('SELECT e1rm_kg FROM v_set_metrics ORDER BY position');
        assert.deepEqual(rows.map(r => r.e1rm_kg), [100, 96, 84, null, null, null, null, null, 88, 88]);
    });

    test('volume adds weight times reps and leaves out warm-ups', async () => {
        await save(workout());
        const [s] = await w.rows('SELECT * FROM v_sessions');
        assert.equal(s.volume_kg, 80 * 6 + 80 * 5);
        assert.equal(s.working_sets, 2);
        assert.equal(s.exercise_count, 1);
    });

    test('bodyweight and assisted exercises give no volume or 1RM', async () => {
        await save(workout({ exercises: [{ template: 'DIP', sets: [[20, 8]] }] }));
        for (const type of ['bodyweight_assisted_reps', 'bodyweight_reps', 'reps_only']) {
            await setType('DIP', type);
            const [m] = await w.rows('SELECT volume_kg, e1rm_kg FROM v_set_metrics');
            assert.deepEqual({ ...m }, { volume_kg: null, e1rm_kg: null }, type);
        }
        await setType('DIP', 'weight_reps');
        assert.equal((await w.rows('SELECT volume_kg FROM v_set_metrics'))[0].volume_kg, 160);
    });

    test('best 1RM is per exercise per workout, even if the exercise appears twice', async () => {
        await save(workout({ id: 'a', exercises: [{ sets: [[80, 6]] }, { sets: [[90, 6]] }, { template: 'ROW', title: 'Row', sets: [[60, 1]] }] }));
        const rows = await w.rows('SELECT template_id, e1rm_kg FROM v_exercise_e1rm ORDER BY template_id');
        assert.deepEqual(rows.map(r => [r.template_id, r.e1rm_kg]), [['BENCH001', 108], ['ROW', 60]]);
    });

    test('weeks run Monday to Sunday in London time', async () => {
        await save(
            workout({ start: '2026-07-05T22:30:00Z' }), // Sunday 23:30 in London
            workout({ start: '2026-07-05T23:30:00Z' }), // Monday 00:30 in London
            workout({ start: '2026-07-12T12:00:00Z' }), // the Sunday that ends that week
        );
        const rows = await w.rows('SELECT week_start, sessions, volume_kg, duration_s FROM v_weekly ORDER BY week_start');
        assert.deepEqual(rows.map(r => ({ ...r })), [
            { week_start: '2026-06-29', sessions: 1, volume_kg: 880, duration_s: 3600 },
            { week_start: '2026-07-06', sessions: 2, volume_kg: 1760, duration_s: 7200 },
        ]);
    });

    test('saving again replaces the sets, and deleting removes everything under a workout', async () => {
        await save(workout({ id: 'a' }), workout({ id: 'b' }));
        await save(workout({
            id: 'a', title: 'Renamed', description: 'Moved', start: '2026-07-05T23:30:00Z', minutes: 45,
            updated: '2026-07-07T00:00:00Z', exercises: [{ sets: [[50, 5]] }],
        }));
        assert.deepEqual({ ...(await w.rows('SELECT * FROM workouts WHERE id = ?', 'a'))[0] }, {
            id: 'a', title: 'Renamed', notes: 'Moved', start_time: '2026-07-05T23:30:00.000Z',
            end_time: '2026-07-06T00:15:00.000Z', local_date: '2026-07-06', duration_s: 2700, updated_at: '2026-07-07T00:00:00.000Z',
        });
        const count = async t => (await w.rows(`SELECT workout_id, COUNT(*) n FROM ${t} GROUP BY workout_id ORDER BY 1`)).map(r => [r.workout_id, r.n]);
        assert.deepEqual(await count('sets'), [['a', 1], ['b', 3]]);
        await w.DB.prepare('DELETE FROM workouts WHERE id = ?').bind('a').run();
        assert.deepEqual(await count('sets'), [['b', 3]]);
        assert.deepEqual(await count('exercises'), [['b', 1]]);
    });
});
