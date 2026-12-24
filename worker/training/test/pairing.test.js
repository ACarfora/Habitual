// Pairing rules on their own: which Garmin activity records which Hevy workout. Invented times.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pairSessions } from '../src/pairing.js';

const MINUTE = 60_000;
const BASE = Date.UTC(2026, 2, 2, 18, 0); // 2 March 2026, 18:00 UTC
const at = minutes => new Date(BASE + minutes * MINUTE).toISOString();
// The window the run looks at: wide enough for every case below unless a test narrows it.
const WINDOW = { from: at(-24 * 60), to: at(24 * 60) };

const workout = (id, from, to, extra = {}) => ({ id, start_time: at(from), end_time: to === null ? null : at(to), linked: null, partner_start: null, ...extra });
const activity = (id, from, to, extra = {}) => ({ id, start_time: at(from), end_time: to === null ? null : at(to), has_hr: 1, linked: null, partner_start: null, ...extra });
const pairs = (workouts, activities, window = WINDOW) => pairSessions(workouts, activities, window).links
    .map(l => `${l.workout_id}:${l.activity_id}`).sort();

test('the activity that overlaps a workout most is its pair', () => {
    assert.deepEqual(pairs([workout('w', 0, 60)], [activity(1, 30, 90), activity(2, 5, 60)]), ['w:2']);
});

test('an overlap of exactly half the shorter session pairs, and just under does not', () => {
    // Activity of 40 minutes, 20 inside the workout: exactly half.
    assert.deepEqual(pairs([workout('w', 0, 60)], [activity(1, 40, 80)]), ['w:1']);
    assert.deepEqual(pairs([workout('w', 0, 60)], [activity(1, 40.1, 80.1)]), []);
});

test('the overlap is stored in whole seconds', () => {
    const [link] = pairSessions([workout('w', 0, 60)], [activity(1, 0.0123, 60)], WINDOW).links;
    assert.equal(link.overlap_s, 3599);
});

test('an overlap under a minute never pairs, however short the activity', () => {
    // Half a second recorded by accident inside a workout.
    const blip = { ...activity(1, 0, 0), start_time: at(10), end_time: new Date(BASE + 10 * MINUTE + 500).toISOString() };
    assert.deepEqual(pairs([workout('w', 0, 60)], [blip]), []);
    assert.deepEqual(pairs([workout('w', 0, 60)], [activity(1, 10, 10.99)]), []);
    assert.deepEqual(pairs([workout('w', 0, 60)], [activity(1, 10, 11)]), ['w:1']);
});

test('a workout or activity with no end, or no length, is never paired', () => {
    assert.deepEqual(pairs([workout('w', 0, null)], [activity(1, 0, 60)]), []);
    assert.deepEqual(pairs([workout('w', 0, 60)], [activity(1, 0, null)]), []);
    assert.deepEqual(pairs([workout('w', 10, 10)], [activity(1, 0, 60)]), []);
    assert.deepEqual(pairs([workout('w', 0, 60)], [activity(1, 30, 20)]), []);
});

test('two Hevy logs inside one recording: the one with more overlap gets it', () => {
    assert.deepEqual(pairs([workout('a', 0, 25), workout('b', 30, 60)], [activity(1, 0, 60)]), ['b:1']);
});

test('one workout holding two recordings: the longer overlap wins, and the other stays free', () => {
    assert.deepEqual(pairs([workout('w', 0, 60)], [activity(1, 0, 15), activity(2, 15, 60)]), ['w:2']);
});

test('the best overlaps are taken first across all workouts, not workout by workout', () => {
    // Taking workout w1 first would give it activity 1 (40 min) and leave w2 with nothing.
    const workouts = [workout('w1', 0, 60), workout('w2', 30, 90)];
    const activities = [activity(1, 20, 80), activity(2, 0, 35)];
    assert.deepEqual(pairs(workouts, activities), ['w1:2', 'w2:1']);
});

test('ties go to the closer start, then the earlier workout and lower IDs, whatever the input order', () => {
    // Same overlap (30 min); activity 2 starts 20 minutes from the workout, activity 1 thirty.
    // The closer start wins even with the higher ID.
    assert.deepEqual(pairs([workout('w', 0, 60)], [activity(1, 30, 90), activity(2, -20, 30)]), ['w:2']);
    const forward = pairs([workout('a', 0, 60), workout('b', 0, 60)], [activity(1, 0, 60), activity(2, 0, 60)]);
    const backward = pairs([workout('b', 0, 60), workout('a', 0, 60)], [activity(2, 0, 60), activity(1, 0, 60)]);
    assert.deepEqual(forward, ['a:1', 'b:2']);
    assert.deepEqual(backward, forward);
});

test('a recording with heart rate beats a full-overlap copy without it, which still pairs when alone', () => {
    const copy = activity(1, 0, 60, { has_hr: 0 });
    assert.deepEqual(pairs([workout('w', 0, 60)], [copy, activity(2, 5, 60)]), ['w:2']);
    assert.deepEqual(pairs([workout('w', 0, 60)], [copy]), ['w:1']);
    // Two workouts, one watch recording and one copy: each gets one.
    assert.deepEqual(pairs([workout('a', 0, 60), workout('b', 120, 180)], [copy, activity(2, 120, 180)]), ['a:1', 'b:2']);
});

test('a session across midnight pairs by its instants, not its dates', () => {
    // 23:30 to 00:30 London in summer is 22:30 to 23:30 UTC, all one UTC date.
    const w = { id: 'w', start_time: '2026-06-01T22:30:00.000Z', end_time: '2026-06-01T23:30:00.000Z', linked: null, partner_start: null };
    const a = { id: 1, start_time: '2026-06-01T22:31:00.000Z', end_time: '2026-06-01T23:31:00.000Z', has_hr: 1, linked: null, partner_start: null };
    assert.deepEqual(pairs([w], [a], { from: '2026-05-31T00:00:00.000Z', to: '2026-06-03T00:00:00.000Z' }), ['w:1']);
});

test('a link whose partner lies outside the window is kept, and both sides stay taken', () => {
    const window = { from: at(-60), to: at(24 * 60) };
    // Workout w is paired with activity 9, which started before the window.
    const kept = workout('w', 0, 60, { linked: 9, partner_start: at(-90) });
    const result = pairSessions([kept, workout('v', 0, 60)], [activity(1, 0, 60), activity(5, 10, 60, { linked: 'old', partner_start: at(-2000) })], window);
    assert.deepEqual(result.links.map(l => `${l.workout_id}:${l.activity_id}`), ['v:1']);
    assert.deepEqual(result.replace, { workouts: ['v'], activities: [1] });
});

test('links with both sides inside the window are worked out again', () => {
    const result = pairSessions(
        [workout('w', 0, 60, { linked: 2, partner_start: at(30) })],
        [activity(1, 0, 60), activity(2, 30, 90, { linked: 'w', partner_start: at(0) })],
        WINDOW,
    );
    assert.deepEqual(result.links, [{ workout_id: 'w', activity_id: 1, overlap_s: 3600 }]);
    assert.deepEqual(result.replace, { workouts: ['w'], activities: [1, 2] });
});
