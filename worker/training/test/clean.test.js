import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { toIso, toLocalDate } from '../src/dates.js';
import { cleanWorkout, cleanTemplate } from '../src/hevy.js';
import { workout, template } from './helpers.js';

describe('London dates', () => {
    for (const [iso, expected, why] of [
        ['2026-01-15T23:30:00Z', '2026-01-15', 'winter matches UTC'],
        ['2026-07-15T23:30:00Z', '2026-07-16', 'summer is an hour ahead'],
        ['2026-03-29T00:59:00Z', '2026-03-29', 'just before clocks go forward'],
        ['2026-10-24T23:30:00Z', '2026-10-25', 'the night clocks go back'],
        ['2026-10-25T23:30:00Z', '2026-10-25', 'the evening after clocks go back'],
        ['2026-12-31T23:59:59Z', '2026-12-31', 'year end'],
    ]) test(`${iso}: ${why}`, () => assert.equal(toLocalDate(iso), expected));

    test('times are stored in one format', () => {
        assert.equal(toIso('2026-03-02T18:00:00+00:00'), '2026-03-02T18:00:00.000Z');
        assert.equal(toIso('2026-07-02T19:00:00+01:00'), '2026-07-02T18:00:00.000Z');
        for (const bad of [null, undefined, '', 'soon', 5, {}]) assert.equal(toIso(bad), null);
    });
});

describe('field filter for workouts', () => {
    test('keeps only the named fields', () => {
        const clean = cleanWorkout(workout({
            id: 'abc-1', extra: 'x', location: { lat: 1 },
            exercises: [{ title: 'Row', template: 'ROW1', superset: 2, pinned_notes: [{ id: 'n1', content: 'Slow' }, { id: 'n2', content: 'Straps' }], sets: [[60, 8, 'failure', { rpe: 9.5, secret: 'x' }]] }],
        }));
        assert.deepEqual(clean, {
            workout: {
                id: 'abc-1', title: 'Push Day', notes: 'Felt good',
                start_time: '2026-03-02T18:00:00.000Z', end_time: '2026-03-02T19:00:00.000Z',
                local_date: '2026-03-02', duration_s: 3600, updated_at: '2026-03-02T19:00:00.000Z',
            },
            exercises: [{ workout_id: 'abc-1', position: 0, title: 'Row', template_id: 'ROW1', superset: 2, notes: 'Slow\nStraps' }],
            sets: [{
                workout_id: 'abc-1', exercise_position: 0, position: 0, type: 'failure', weight_kg: 60, reps: 8,
                distance_m: null, duration_s: null, rpe: 9.5, custom_metric: null,
            }],
        });
        assert.doesNotMatch(JSON.stringify(clean), /should-not-be-stored/);
    });

    test('falls back to the older notes field', () => {
        const raw = workout({ exercises: [{ notes: 'Old style', sets: [] }] });
        delete raw.exercises[0].pinned_notes;
        assert.equal(cleanWorkout(raw).exercises[0].notes, 'Old style');
    });

    test('refuses a workout it cannot identify or date', () => {
        for (const bad of [null, 'x', [], {}, workout({ id: '' }), workout({ id: 'a b' }), { ...workout(), start_time: 'soon' }, { ...workout(), updated_at: null }, { ...workout(), exercises: null }]) {
            assert.equal(cleanWorkout(bad), null);
        }
    });

    test('turns wrong types into blanks instead of storing them', () => {
        const raw = workout({ title: { a: 1 }, description: 7, exercises: [{ title: 9, sets: [['80', { n: 1 }, 'mystery', { rpe: true }]] }] });
        raw.exercises[0].exercise_template_id = 12;
        raw.end_time = 'later';
        raw.exercises.push('junk');
        const { workout: w, exercises, sets } = cleanWorkout(raw);
        assert.deepEqual([w.title, w.notes, w.end_time, w.duration_s], ['Workout', null, null, null]);
        assert.equal(exercises.length, 1);
        assert.deepEqual([exercises[0].title, exercises[0].template_id], ['Exercise', null]);
        assert.deepEqual([sets[0].weight_kg, sets[0].reps, sets[0].type, sets[0].rpe], [null, null, 'normal', null]);
    });

    test('an end before the start gives no duration', () => {
        assert.equal(cleanWorkout(workout({ minutes: -5 })).workout.duration_s, null);
    });

    test('very long text is cut', () => {
        const { workout: w } = cleanWorkout(workout({ title: 'a'.repeat(5000), description: 'b'.repeat(50000) }));
        assert.equal(w.title.length, 200);
        assert.equal(w.notes.length, 2000);
    });

    test('cutting text never splits an emoji', () => {
        const { workout: w } = cleanWorkout(workout({ title: 'a'.repeat(199) + '💪', description: 'b'.repeat(1999) + '💪' }));
        assert.equal(w.title, 'a'.repeat(199));
        assert.equal(w.notes, 'b'.repeat(1999));
    });

    test('distance, time, effort and custom counts each keep their own place', () => {
        const extra = { distance_meters: 400, duration_seconds: 90, rpe: 8, custom_metric: 3 };
        const [set] = cleanWorkout(workout({ exercises: [{ sets: [[null, null, 'normal', extra]] }] })).sets;
        assert.deepEqual([set.distance_m, set.duration_s, set.rpe, set.custom_metric], [400, 90, 8, 3]);
    });

    test('templates keep their name, type and muscle only', () => {
        assert.deepEqual(cleanTemplate(template('BENCH001')), {
            title: 'Bench Press (Barbell)', type: 'weight_reps', primary_muscle: 'chest',
        });
        assert.equal(cleanTemplate('junk'), null);
    });
});
