// The Training page's wording and decisions (Training.text in js/training.js). Runs under
// several time zones (npm run test:tz), so local times are built with the device's own clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadPage, plain } from './page-helpers.js';

const { Training } = loadPage(['js/training.js']);
const t = Training.text;
const local = (...parts) => new Date(...parts).toISOString(); // a moment at that local wall-clock time
const HOUR = 3_600_000;
const sp = value => value.replace(/\u00a0/g, ' '); // no-break spaces read as spaces
// Between figures: a wide gap, with a word joiner so a line never starts with the dot.
const D = '\u2002\u2060·\u2002';
const NOW = new Date(2026, 11, 30, 9, 0).getTime(); // a fixed 'now' in 2026

const cmp = (over = {}) => ({
    basis: 'weight', first_time: false, same_title: true, prev_date: null, top_kg: 100, prev_top_kg: 100,
    reps_at_top: 15, prev_reps_at_top: 15, reps_total: 15, prev_reps_total: 15, ...over,
});

test('compare', () => {
    const cases = [
        [cmp({ first_time: true, prev_top_kg: null, prev_reps_at_top: null, prev_reps_total: null }), { text: 'First time', spoken: 'first time' }],
        [cmp({ top_kg: 102.5 }), { text: '+2.5 kg', spoken: 'up 2.5 kg on last time' }],
        [cmp({ top_kg: 95 }), { text: '−5 kg', spoken: 'down 5 kg on last time' }],
        [cmp({ top_kg: 101.25 }), { text: '+1.25 kg', spoken: 'up 1.25 kg on last time' }],
        [cmp({ top_kg: 61, prev_top_kg: 60 }), { text: '+1 kg', spoken: 'up 1 kg on last time' }],
        [cmp({ top_kg: 60.3, prev_top_kg: 60.1 }), { text: '+0.2 kg', spoken: 'up 0.2 kg on last time' }],
        [cmp({ reps_at_top: 17 }), { text: '+2 reps', spoken: 'up 2 reps on last time' }],
        [cmp({ reps_at_top: 16 }), { text: '+1 rep', spoken: 'up 1 rep on last time' }],
        [cmp({ reps_at_top: 13 }), { text: '−2 reps', spoken: '2 reps short of last time' }],
        [cmp({ reps_at_top: 14 }), { text: '−1 rep', spoken: '1 rep short of last time' }],
        [cmp(), { text: '= same', spoken: 'same as last time' }],
        // Reps at the top weight decide, not reps across lighter working sets.
        [cmp({ reps_total: 25, prev_reps_total: 20 }), { text: '= same', spoken: 'same as last time' }],
        // Reps-only lifts compare total working reps.
        [cmp({ basis: 'reps', top_kg: null, prev_top_kg: null, reps_total: 30, prev_reps_total: 27 }), { text: '+3 reps', spoken: 'up 3 reps on last time' }],
        [cmp({ basis: 'reps', top_kg: null, prev_top_kg: null, reps_total: 26, prev_reps_total: 27 }), { text: '−1 rep', spoken: '1 rep short of last time' }],
        [cmp({ top_kg: 102.5, prev_date: '2026-12-23' }), { text: '+2.5 kg (23 Dec)', spoken: 'up 2.5 kg on last time, Wednesday 23 December' }],
        [cmp({ prev_date: '2026-12-23' }), { text: '= same (23 Dec)', spoken: 'same as last time, Wednesday 23 December' }],
    ];
    for (const [input, expected] of cases) assert.deepEqual(plain(t.compare(input, NOW)), expected, JSON.stringify(input));
    assert.equal(t.compare(cmp({ prev_date: '2025-12-23' }), NOW).text, '= same (23 Dec 2025)');
    assert.equal(t.compare(cmp({ prev_date: '2025-12-23' }), NOW).spoken, 'same as last time, Tuesday 23 December 2025');
    assert.equal(t.compare(null), null);
    assert.equal(t.compare(cmp({ top_kg: null })), null);
    assert.equal(t.compare(cmp({ prev_top_kg: null })), null, 'an earlier time with no figure cannot be compared');
    assert.equal(t.compare(cmp({ reps_at_top: null })), null);
});

test('compare dates do not move with the time zone', () => {
    assert.equal(t.compare(cmp({ prev_date: '2026-01-01' }), NOW).text, '= same (1 Jan)');
    assert.equal(t.compare(cmp({ prev_date: '2026-12-31' }), NOW).text, '= same (31 Dec)');
});

test('set', () => {
    const s = (over = {}) => ({ type: 'normal', weight_kg: null, reps: null, distance_m: null, duration_s: null, rpe: null, custom_metric: null, ...over });
    const cases = [
        [s({ weight_kg: 102.5, reps: 5 }), 'weight_reps', '102.5×5'],
        [s({ weight_kg: 100.0, reps: 5 }), 'weight_reps', '100×5'],
        [s({ weight_kg: 60, reps: 5 }), null, '60×5'],
        [s({ type: 'warmup', weight_kg: 60, reps: 5 }), 'weight_reps', '60×5'],
        [s({ weight_kg: 102.5, reps: 5, rpe: 8 }), 'weight_reps', '102.5×5 @8'],
        [s({ weight_kg: 102.5, reps: 5, rpe: 8.5 }), 'weight_reps', '102.5×5 @8.5'],
        [s({ weight_kg: 10, reps: 8 }), 'bodyweight_reps', '+10×8'],
        [s({ weight_kg: 0, reps: 8 }), 'bodyweight_reps', '+0×8'],
        [s({ weight_kg: 20, reps: 8 }), 'bodyweight_assisted_reps', '−20×8'],
        [s({ weight_kg: -20, reps: 8 }), 'bodyweight_assisted_reps', '−20×8'],
        [s({ reps: 12 }), 'reps_only', '×12'],
        [s({ type: 'warmup', reps: 12 }), 'reps_only', '×12'],
        [s({ distance_m: 400 }), 'distance_duration', '400 m'],
        [s({ distance_m: 1200 }), 'distance_duration', '1.2 km'],
        [s({ distance_m: 1000 }), 'distance_duration', '1 km'],
        [s({ duration_s: 90 }), 'duration', '1:30'],
        [s({ duration_s: 3725 }), 'duration', '1:02:05'],
        [s({ duration_s: 45 }), 'duration', '0:45'],
        [s({ distance_m: 400, duration_s: 90 }), 'distance_duration', '400 m, 1:30'],
        [s({ weight_kg: 24, duration_s: 60 }), 'weight_duration', '24 kg, 1:00'],
        [s({ weight_kg: 24, distance_m: 40 }), 'short_distance_weight', '24 kg, 40 m'],
        [s({ reps: 8 }), null, '×8'],
        [s(), 'weight_reps', '–'],
    ];
    for (const [input, type, expected] of cases) assert.equal(t.set(input, type), expected, `${JSON.stringify(input)} ${type}`);
});

test('setLines: warm-ups on one line marked W, working sets on the next', () => {
    const w = (kg, reps) => ({ type: 'warmup', weight_kg: kg, reps, rpe: null });
    const n = (kg, reps) => ({ type: 'normal', weight_kg: kg, reps, rpe: null });
    assert.deepEqual(plain(t.setLines([w(40, 10), w(60, 5), w(80, 3), n(140, 5), n(140, 5), n(140, 3)], 'weight_reps')),
        { warmup: `W 40×10${D}60×5${D}80×3`, working: `140×5${D}140×5${D}140×3` });
    assert.deepEqual(plain(t.setLines([n(75, 5), n(75, 5)], 'weight_reps')), { warmup: null, working: `75×5${D}75×5` });
    assert.deepEqual(plain(t.setLines([w(20, 10)], 'weight_reps')), { warmup: 'W 20×10', working: null });
    assert.deepEqual(plain(t.setLines([{ type: 'normal', duration_s: 300 }], 'duration')), { warmup: null, working: '5:00' });
    assert.deepEqual(plain(t.setLines([], 'weight_reps')), { warmup: null, working: null });
    // Drop and failure sets are working sets.
    assert.equal(t.setLines([{ type: 'dropset', weight_kg: 50, reps: 8 }, { type: 'failure', weight_kg: 50, reps: 6 }], 'weight_reps').working, `50×8${D}50×6`);
});

test('setCount', () => {
    const w = { type: 'warmup' }, n = { type: 'normal' };
    assert.equal(t.setCount([w, w, w, w, w, n, n, n]), '8 sets (5 warm-up)');
    assert.equal(t.setCount([n, n]), '2 sets');
    assert.equal(t.setCount([n]), '1 set');
    assert.equal(t.setCount([w]), '1 set (1 warm-up)');
    assert.equal(t.setCount([]), '0 sets');
});

test('kg', () => {
    assert.equal(t.kg(3022.5), '3,022.5 kg');
    assert.equal(t.kg(9200), '9,200 kg');
    assert.equal(t.kg(9200.0), '9,200 kg');
    assert.equal(t.kg(0), '0 kg');
    assert.equal(t.kg(12345.67), '12,345.7 kg');
    assert.equal(t.kg(102.5), '102.5 kg');
});

test('duration', () => {
    assert.equal(t.duration(3720), '62 min');
    assert.equal(t.duration(59), '1 min');
    assert.equal(t.duration(0), '0 min');
    assert.equal(t.duration(7140), '119 min');
    assert.equal(t.duration(7200), '2h 00');
    assert.equal(t.duration(7500), '2h 05');
    assert.equal(t.duration(25800), '7h 10');
});

test('activityName', () => {
    assert.equal(t.activityName('running'), 'Running');
    assert.equal(t.activityName('walking'), 'Walking');
    assert.equal(t.activityName('hiit'), 'HIIT');
    assert.equal(t.activityName('strength_training'), 'Strength training');
    assert.equal(t.activityName('indoor_cycling'), 'Indoor cycling');
    assert.equal(t.activityName('lap_swimming'), 'Lap swimming');
    assert.equal(t.activityName(null), 'Activity');
    assert.equal(t.activityName(''), 'Activity');
});

test('dateLabel and timeLabel', () => {
    const now = new Date(2026, 11, 30, 9, 0).getTime();
    assert.equal(t.dateLabel(local(2026, 11, 29, 18, 2), now), 'Tue 29 Dec');
    assert.equal(t.dateLabel(local(2025, 11, 29, 18, 2), now), 'Mon 29 Dec 2025');
    assert.equal(t.dateLabel(local(2026, 0, 1, 0, 5), now), 'Thu 1 Jan');
    assert.equal(t.dateLabel('2026-12-23', now), 'Wed 23 Dec');
    assert.equal(t.dateLabel('2025-12-23', now), 'Tue 23 Dec 2025');
    assert.equal(t.timeLabel(local(2026, 11, 29, 18, 2)), '18:02');
    assert.equal(t.timeLabel(local(2026, 11, 29, 7, 5)), '07:05');
    assert.equal(t.timeLabel(local(2026, 11, 29, 0, 0)), '00:00');
});

test('bodyState', () => {
    const end = local(2026, 11, 29, 19, 0);
    const lift = { kind: 'lift', end_time: end };
    const now = Date.parse(end);
    assert.equal(t.bodyState(lift, { activity: { id: 'g-1' } }, now + 30 * HOUR), 'recording');
    assert.equal(t.bodyState(lift, { activity: null }, now + 2 * HOUR), 'waiting');
    assert.equal(t.bodyState(lift, { activity: null }, now + 25 * HOUR), 'none');
    assert.equal(t.bodyState({ kind: 'activity', end_time: end }, { activity: null }, now + HOUR), 'none');
    assert.equal(t.bodyState(lift, null, now + HOUR), 'waiting');
});

test('bodyState at exactly 24 hours is none', () => {
    const end = local(2026, 11, 29, 19, 0);
    assert.equal(t.bodyState({ kind: 'lift', end_time: end }, { activity: null }, Date.parse(end) + 24 * HOUR), 'none');
    assert.equal(t.bodyState({ kind: 'lift', end_time: end }, { activity: null }, Date.parse(end) + 24 * HOUR - 1), 'waiting');
});

test('bodyState for a session ending 00:30 local is waiting at 10:00 next day', () => {
    const end = local(2026, 11, 30, 0, 30);
    const now = new Date(2026, 11, 30, 10, 0).getTime();
    assert.equal(t.bodyState({ kind: 'lift', end_time: end }, { activity: null }, now), 'waiting');
    // Across the clocks going forward (29 Mar 2026 in London) it is still 24 real hours.
    const spring = local(2026, 2, 28, 23, 30);
    assert.equal(t.bodyState({ kind: 'lift', end_time: spring }, { activity: null }, Date.parse(spring) + 23.9 * HOUR), 'waiting');
});

test('needsRefresh', () => {
    const now = new Date(2026, 11, 30, 12, 0).getTime();
    const lift = (over = {}) => ({ kind: 'lift', paired_id: null, end_time: new Date(now - 2 * HOUR).toISOString(), ...over });
    assert.equal(t.needsRefresh([lift()], now, null), true);
    assert.equal(t.needsRefresh([], now, null), false);
    assert.equal(t.needsRefresh([lift({ end_time: new Date(now - 24 * HOUR).toISOString() })], now, null), false);
    assert.equal(t.needsRefresh([lift({ end_time: new Date(now - 24 * HOUR + 1).toISOString() })], now, null), true);
});

test('needsRefresh ignores walks, runs and paired lifts', () => {
    const now = new Date(2026, 11, 30, 12, 0).getTime();
    const end = new Date(now - HOUR).toISOString();
    assert.equal(t.needsRefresh([
        { kind: 'activity', activity_type: 'walking', paired_id: null, end_time: end },
        { kind: 'activity', activity_type: 'running', paired_id: null, end_time: end },
        { kind: 'lift', paired_id: 'g-1', end_time: end },
    ], now, null), false);
});

test('needsRefresh respects 60 seconds', () => {
    const now = new Date(2026, 11, 30, 12, 0).getTime();
    const sessions = [{ kind: 'lift', paired_id: null, end_time: new Date(now - HOUR).toISOString() }];
    assert.equal(t.needsRefresh(sessions, now, now - 59_999), false);
    assert.equal(t.needsRefresh(sessions, now, now - 60_000), true);
    assert.equal(t.needsRefresh(sessions, now, now - 5 * 60_000), true);
});

const status = (over = {}) => ({
    hevy: { configured: true, last_success: local(2026, 11, 30, 7, 7), last_error: null, ...over.hevy },
    garmin: { configured: true, last_success: local(2026, 11, 29, 22, 37), last_error: null, cooldown_reason: null, history_complete: true, ...over.garmin },
});

test('statusLines', () => {
    const saved = local(2026, 11, 29, 18, 2);
    const savedText = `${t.dateLabel(saved)}, 18:02`;
    assert.deepEqual(plain(t.statusLines({ online: true, failed: false, savedAt: saved, status: status() })), []);
    assert.deepEqual(plain(t.statusLines({ online: true, failed: false, savedAt: null, status: null })), []);
    assert.deepEqual(plain(t.statusLines({ online: false, failed: true, savedAt: saved, status: null })), [`Offline · showing data from ${savedText}`]);
    assert.deepEqual(plain(t.statusLines({ online: true, failed: true, savedAt: saved, status: null })), [`Couldn't reach the training service · showing data from ${savedText}`]);
    assert.deepEqual(plain(t.statusLines({ online: true, failed: true, savedAt: null, status: null })), ["Couldn't reach the training service."]);
    assert.deepEqual(plain(t.statusLines({ online: false, failed: true, savedAt: null, status: null })), ["Couldn't reach the training service."]);
    const key = 'Garmin key needs renewing — set a new one in your terminal.';
    assert.deepEqual(plain(t.statusLines({ online: true, failed: false, savedAt: null, status: status({ garmin: { last_error: 'garmin_key_rejected' } }) })), [key]);
    assert.deepEqual(plain(t.statusLines({ online: true, failed: false, savedAt: null, status: status({ garmin: { cooldown_reason: 'garmin_key_rejected' } }) })), [key]);
    assert.deepEqual(plain(t.statusLines({ online: true, failed: false, savedAt: null, status: status({ garmin: { last_error: 'garmin_unavailable' } }) })), []);
    const hevy = `Hevy hasn't updated since ${t.dateLabel(local(2026, 11, 30, 7, 7))}, 07:07`;
    assert.deepEqual(plain(t.statusLines({ online: true, failed: false, savedAt: null, status: status({ hevy: { last_error: 'hevy_unavailable' } }) })), [hevy]);
    assert.deepEqual(plain(t.statusLines({ online: true, failed: false, savedAt: null, status: status({ hevy: { last_error: 'hevy_unavailable', last_success: null } }) })), []);
    // All at once, in order.
    assert.deepEqual(plain(t.statusLines({ online: false, failed: true, savedAt: saved, status: status({ hevy: { last_error: 'hevy_unavailable' }, garmin: { last_error: 'garmin_key_rejected' } }) })),
        [key, `Offline · showing data from ${savedText}`, hevy]);
});

test('statusLines never includes upstream text', () => {
    const lines = t.statusLines({ online: true, failed: true, savedAt: local(2026, 11, 29, 18, 2), status: status({ hevy: { last_error: '<b>x</b>' }, garmin: { last_error: '<b>x</b>', cooldown_reason: '<b>x</b>' } }) });
    assert.ok(lines.length > 0);
    for (const line of lines) assert.ok(!line.includes('<b>') && !line.includes('x</b>'), line);
});

test('historyLine', () => {
    assert.equal(t.historyLine(status({ garmin: { history_complete: false } })), 'Garmin history loading');
    assert.equal(t.historyLine(status()), null);
    assert.equal(t.historyLine(status({ garmin: { configured: false, history_complete: false } })), null);
    assert.equal(t.historyLine(null), null);
});

test('footer', () => {
    const now = new Date(2026, 11, 30, 9, 0).getTime();
    assert.equal(t.footer(status(), now), `Hevy updated 07:07${D}Garmin updated ${t.dateLabel(local(2026, 11, 29, 22, 37), now)}, 22:37`);
    assert.equal(t.footer(status({ hevy: { last_success: null }, garmin: { last_success: null } }), now), `Hevy updated never${D}Garmin updated never`);
});

test('figures never break across lines: each zone and each list figure keeps its spaces', () => {
    assert.equal(t.zones([60, 600, 720, 195, 0]), `Z1\u00a01\u00a0min${D}Z2\u00a010\u00a0min${D}Z3\u00a012\u00a0min${D}Z4\u00a03\u00a0min${D}Z5\u00a00\u00a0min`);
    assert.equal(t.listRow(lift(), NOW).summary, `Strength A${D}36\u00a0min${D}3\u00a0exercises${D}3,865\u00a0kg${D}avg\u00a0HR\u00a0122`,
        'the title may wrap; the figures may not');
});

test('zones: minutes in each heart-rate zone, separated by pipes', () => {
    assert.equal(sp(t.zones([60, 600, 720, 195, 0])), `Z1 1 min${D}Z2 10 min${D}Z3 12 min${D}Z4 3 min${D}Z5 0 min`);
    assert.equal(sp(t.zones([null, 600, null, null, null])), `Z1 –${D}Z2 10 min${D}Z3 –${D}Z4 –${D}Z5 –`);
    assert.equal(t.zones([null, null, null, null, null]), null);
    assert.equal(t.zones(undefined), null);
});

test('code: Garmin codes in sentence case', () => {
    assert.equal(t.code('FAIR'), 'Fair');
    assert.equal(t.code('UNBALANCED'), 'Unbalanced');
    assert.equal(t.code('ANAEROBIC_CAPACITY'), 'Anaerobic capacity');
    assert.equal(t.code('VO2MAX'), 'VO2 max');
    assert.equal(t.code(null), null);
    assert.equal(t.code(''), null);
});

test('trainingEffect: the label with both values', () => {
    const a = (over = {}) => ({ aerobic_te: 2.1, anaerobic_te: 3.4, te_label: 'ANAEROBIC_CAPACITY', ...over });
    assert.equal(t.trainingEffect(a()), `Anaerobic capacity (aerobic 2.1${D}anaerobic 3.4)`);
    assert.equal(t.trainingEffect(a({ aerobic_te: 3 })), `Anaerobic capacity (aerobic 3.0${D}anaerobic 3.4)`);
    assert.equal(t.trainingEffect(a({ te_label: null })), `aerobic 2.1${D}anaerobic 3.4`);
    assert.equal(t.trainingEffect(a({ anaerobic_te: null })), 'Anaerobic capacity (aerobic 2.1)');
    assert.equal(t.trainingEffect(a({ aerobic_te: null, anaerobic_te: null })), 'Anaerobic capacity');
    assert.equal(t.trainingEffect(a({ aerobic_te: null, anaerobic_te: null, te_label: null })), null);
});

test('sleep and hrv lines', () => {
    const g = (over = {}) => ({ sleep_s: 26100, sleep_score: 78, sleep_label: 'FAIR', hrv_ms: 38, hrv_status: 'UNBALANCED', ...over });
    assert.equal(t.sleep(g()), '7h 15 (78, Fair)');
    assert.equal(t.sleep(g({ sleep_label: null })), '7h 15 (78)');
    assert.equal(t.sleep(g({ sleep_score: null, sleep_label: null })), '7h 15');
    assert.equal(t.sleep(g({ sleep_s: null })), null);
    assert.equal(t.hrv(g()), '38 ms (Unbalanced)');
    assert.equal(t.hrv(g({ hrv_status: null })), '38 ms');
    assert.equal(t.hrv(g({ hrv_ms: null })), null);
});

test('goingInHeading: last night when the night ended on the session day', () => {
    const session = { local_date: '2026-12-01' };
    assert.equal(t.goingInHeading({ night: '2026-12-01' }, session, NOW), 'Going in (last night)');
    assert.equal(t.goingInHeading({ night: '2026-11-30' }, session, NOW), 'Going in (Mon 30 Nov)');
    assert.equal(t.goingInHeading(null, session, NOW), 'Going in');
});

const lift = (over = {}) => ({
    id: 'h-w1', kind: 'lift', title: 'Strength A', start_time: local(2026, 11, 1, 13, 54), end_time: local(2026, 11, 1, 14, 30),
    local_date: '2026-12-01', duration_s: 2160, exercise_count: 3, working_sets: 10, volume_kg: 3865, paired_id: 'g-1',
    activity_type: null, avg_hr: 122, max_hr: 162, calories: 294, distance_m: null, ...over,
});

test('sessionWhen: date, times and length', () => {
    assert.equal(t.sessionWhen(lift(), NOW), `Tue 1 Dec${D}13:54–14:30 (36 min)`);
});

test('sessionTitle: the Hevy title, or the activity name', () => {
    assert.equal(t.sessionTitle(lift()), 'Strength A');
    assert.equal(t.sessionTitle({ kind: 'activity', title: null, activity_type: 'running' }), 'Running');
    assert.equal(t.sessionTitle({ kind: 'lift', title: '', activity_type: null }), 'Workout');
});

test('volumeLine counts working sets of weighted lifts only', () => {
    const ex = (type, sets) => ({ type, sets: sets.map(k => ({ type: k })) });
    const exercises = [
        ex('duration', ['normal']), // a timed warm-up is not part of volume
        ex('weight_reps', ['warmup', 'warmup', 'warmup', 'warmup', 'warmup', 'normal', 'normal', 'normal']),
        ex('weight_reps', ['warmup', 'normal', 'failure', 'dropset']),
        ex('reps_only', ['normal']),
    ];
    assert.equal(t.volumeLine(lift(), exercises), 'Working volume: 3,865 kg (6 sets)');
    assert.equal(t.volumeLine(lift({ volume_kg: 50 }), [ex('weight_reps', ['normal'])]), 'Working volume: 50 kg (1 set)');
    assert.equal(t.volumeLine(lift({ volume_kg: null }), exercises), null);
    assert.equal(t.volumeLine(lift({ volume_kg: 0 }), [ex('reps_only', ['normal'])]), null);
});

test('pace per kilometre', () => {
    assert.equal(t.pace(5000, 1660), '5:32 /km');
    assert.equal(t.pace(10000, 3600), '6:00 /km');
    assert.equal(t.pace(50, 600), null, 'too short to give a pace');
    assert.equal(t.pace(null, 600), null);
    assert.equal(t.pace(5000, null), null);
});

test('listRow', () => {
    assert.deepEqual(plain({ ...t.listRow(lift({ start_time: local(2026, 10, 27, 13, 0), title: 'Strength C', duration_s: 3180, exercise_count: 4, volume_kg: 4040, avg_hr: 128 }), NOW), summary: sp(t.listRow(lift({ start_time: local(2026, 10, 27, 13, 0), title: 'Strength C', duration_s: 3180, exercise_count: 4, volume_kg: 4040, avg_hr: 128 }), NOW).summary) }),
        { date: 'Fri 27 Nov', summary: `Strength C${D}53 min${D}4 exercises${D}4,040 kg${D}avg HR 128` });
    assert.equal(sp(t.listRow(lift({ paired_id: null, avg_hr: null }), NOW).summary), `Strength A${D}36 min${D}3 exercises${D}3,865 kg${D}no watch`);
    assert.equal(sp(t.listRow(lift({ exercise_count: 1, volume_kg: 0 }), NOW).summary), `Strength A${D}36 min${D}1 exercise${D}avg HR 122`);
    assert.equal(sp(t.listRow({ kind: 'activity', title: null, activity_type: 'running', start_time: local(2026, 10, 28, 9, 0), duration_s: 1920, distance_m: 5210, avg_hr: 150 }, NOW).summary),
        `Running${D}32 min${D}5.21 km${D}avg HR 150`);
    assert.equal(sp(t.listRow({ kind: 'activity', title: null, activity_type: 'walking', start_time: local(2026, 10, 28, 9, 0), duration_s: 1920, distance_m: null, avg_hr: null }, NOW).summary),
        `Walking${D}32 min`);
});

test('new page files never use innerHTML or insertAdjacentHTML or document.write', () => {
    const files = ['js/training.js', 'js/training-data.js'];
    for (const file of files) {
        const code = readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');
        assert.doesNotMatch(code, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, file);
    }
});
