// The Training view (Training in js/training.js) drawn into a stand-in page. Invented data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPage, fakeDocument, fakeStorage, fakeFetch } from './page-helpers.js';

const IDS = [
    'view-training', 'training-status', 'training-token', 'training-token-input', 'training-token-message',
    'training-main', 'training-tab-session', 'training-tab-lifts', 'training-tab-week',
    'training-panel-session', 'training-panel-lifts', 'training-panel-week',
    'training-session', 'training-list', 'training-footer-text', 'training-forget', 'training-refresh',
];
const HOUR = 3_600_000;
const TOKEN = 'a'.repeat(40);
// Between figures: a wide gap, with a word joiner so a line never starts with the dot.
const D = '\u2002\u2060·\u2002';
// A fixed clock, well clear of a year change in every time zone the tests run in, so dates
// read the same whatever day the tests run.
const NOW = Date.parse('2026-12-15T12:00:00Z');
class FixedDate extends Date {
    constructor(...args) { if (args.length) super(...args); else super(NOW); }
    static now() { return NOW; }
}

function page({ storage = fakeStorage(), fetch = fakeFetch() } = {}) {
    const document = fakeDocument(IDS);
    const { Training, TrainingData } = loadPage(['js/training-data.js', 'js/training.js'], { document, localStorage: storage, fetch, Date: FixedDate });
    const $ = id => document.getElementById(id);
    const buttons = id => $(id).all().filter(n => n.tagName === 'BUTTON');
    return { Training, TrainingData, document, storage, fetch, $, buttons };
}

const ago = ms => new Date(NOW - ms).toISOString();
const ex = (position, title, type, sets, compare = null) => ({
    title, template_id: `T${position}`, type, superset: null, notes: null, e1rm_kg: null, compare,
    sets: sets.map(([kind, weight_kg, reps, duration_s = null]) => ({ type: kind, weight_kg, reps, distance_m: null, duration_s, rpe: null, custom_metric: null, e1rm_kg: null })),
});

function liftSession(over = {}) {
    return {
        id: 'h-w1', kind: 'lift', title: 'Strength A', start_time: ago(30 * 24 * HOUR), end_time: ago(30 * 24 * HOUR - 36 * 60_000),
        local_date: '2026-12-01', duration_s: 2160, exercise_count: 4, working_sets: 10, volume_kg: 3865, paired_id: 'g-1',
        activity_type: null, avg_hr: 122, max_hr: 162, calories: 294, distance_m: null, notes: null, ...over,
    };
}

function liftDetail(over = {}) {
    const session = liftSession(over.session);
    return {
        session,
        exercises: [
            ex(0, 'Warm Up', 'duration', [['normal', null, null, 300]]),
            ex(1, 'Squat (Barbell)', 'weight_reps',
                [['warmup', 40, 10], ['warmup', 60, 5], ['normal', 140, 5], ['normal', 140, 3]],
                { basis: 'weight', first_time: false, same_title: false, prev_date: '2026-11-27', top_kg: 140, prev_top_kg: 140, reps_at_top: 5, prev_reps_at_top: 4, reps_total: 8, prev_reps_total: 8 }),
            ex(2, 'Bent Over Row (Barbell)', 'weight_reps', [['normal', 75, 5], ['normal', 75, 5], ['normal', 75, 5]]),
        ],
        activity: 'activity' in over ? over.activity : {
            id: 'g-1', paired_with: 'h-w1', type: 'strength_training', start_time: session.start_time, end_time: session.end_time,
            elapsed_s: 2160, duration_s: 2100, moving_s: null, distance_m: null, avg_speed_mps: null, calories: 294,
            avg_hr: 122, max_hr: 162, zones_s: [60, 600, 720, 195, 0], aerobic_te: 2.1, anaerobic_te: 3.4,
            te_label: 'ANAEROBIC_CAPACITY', bb_change: -12, steps: null, total_sets: null, total_reps: null, is_manual: false, overlap_s: 2100,
        },
        hr: null,
        going_in: 'going_in' in over ? over.going_in : {
            night: '2026-12-01', sleep_s: 26100, deep_s: null, light_s: null, rem_s: null, awake_s: null, sleep_score: 78, sleep_label: 'FAIR',
            sleep_avg_hr: null, hrv_ms: 38, hrv_weekly_ms: null, hrv_status: 'UNBALANCED', hrv_baseline_low_ms: null, hrv_baseline_high_ms: null,
            resting_hr: 57, bb_at_wake: 67,
        },
    };
}

const STATUS = (garmin = {}) => ({
    hevy: { configured: true, last_attempt: null, last_success: ago(HOUR), last_error: null, history_complete: true,
        workouts: 10, workouts_in_hevy: 10, unreadable_workouts: 0, exercises_pending: 0 },
    garmin: { configured: true, last_attempt: null, last_success: ago(HOUR), last_error: null, step_errors: {}, cooldown_until: null,
        cooldown_reason: null, history_complete: true, history_error: null, pairing_error: null,
        activities: 5, sessions_paired: 5, days_pending: 0, days_skipped: 0, hr_pending: 0, ...garmin },
});

test('a lift session: heading, comparison, warm-up and working lines, set count and volume', () => {
    const { Training, $ } = page();
    Training.renderSession(liftDetail(), liftDetail().session, { isLatest: true, status: STATUS() });
    const text = $('training-session').textContent;
    assert.match(text, /Strength A/);
    assert.match(text, /·\u2002\d\d:\d\d–\d\d:\d\d \(36 min\)/);
    assert.match(text, /Squat \(Barbell\)/);
    assert.match(text, /\+1 rep \(27 Nov\)/);
    assert.match(text, /up 1 rep on last time, Friday 27 November/, 'the full sentence is there for screen readers');
    assert.match(text, /W 40×10\u2002\u2060·\u200260×5/);
    assert.match(text, /140×5\u2002\u2060·\u2002140×3/);
    assert.match(text, /4 sets \(2 warm-up\)/);
    assert.match(text, /5:00/);
    assert.match(text, /Working volume: 3,865 kg \(5 sets\)/);
    assert.doesNotMatch(text, /Back to latest/);
});

test('the Garmin card shows the recording and the night before', () => {
    const { Training, $ } = page();
    Training.renderSession(liftDetail(), liftDetail().session, { isLatest: true, status: STATUS() });
    const text = $('training-session').textContent.replace(/\u00a0/g, ' ');
    for (const part of ['Garmin metrics', 'Avg HR', '122 bpm', 'Max HR', '162 bpm', 'Training effect', `Anaerobic capacity (aerobic 2.1${D}anaerobic 3.4)`,
        'Calories burned', '294 kcal', 'Body Battery', '−12', 'HR zones', `Z1 1 min${D}Z2 10 min${D}Z3 12 min${D}Z4 3 min${D}Z5 0 min`,
        'Going in (last night)', 'Sleep', '7h 15 (78, Fair)', 'HRV', '38 ms (Unbalanced)', 'Resting HR', '57 bpm', 'Body Battery at wake', '67']) {
        assert.ok(text.includes(part), part);
    }
});

test('no recording: waiting within 24 hours, then none', () => {
    const { Training, $ } = page();
    const recent = liftDetail({ activity: null, session: { paired_id: null, start_time: ago(3 * HOUR), end_time: ago(2 * HOUR) } });
    Training.renderSession(recent, recent.session, { isLatest: true, status: STATUS() });
    assert.match($('training-session').textContent, /Waiting for your watch to sync/);
    const old = liftDetail({ activity: null, session: { paired_id: null } });
    Training.renderSession(old, old.session, { isLatest: true, status: STATUS() });
    assert.match($('training-session').textContent, /No watch recording/);
    assert.doesNotMatch($('training-session').textContent, /Waiting/);
});

test("Garmin not set up, or failing with no recording", () => {
    const { Training, $ } = page();
    const detail = liftDetail({ activity: null, going_in: null, session: { paired_id: null } });
    Training.renderSession(detail, detail.session, { isLatest: true, status: STATUS({ configured: false }) });
    assert.match($('training-session').textContent, /Garmin isn't set up/);
    Training.renderSession(detail, detail.session, { isLatest: true, status: STATUS({ last_error: 'garmin_unavailable' }) });
    const text = $('training-session').textContent;
    assert.equal(text.split('Garmin data unavailable right now').length - 1, 2, 'in the recording and in Going in');
});

test('Going in still shows its figures when Garmin is not set up', () => {
    const { Training, $ } = page();
    const detail = liftDetail({ activity: null, session: { paired_id: null } });
    Training.renderSession(detail, detail.session, { isLatest: true, status: STATUS({ configured: false }) });
    assert.match($('training-session').textContent, /Garmin isn't set up/);
    assert.match($('training-session').textContent, /7h 15 \(78, Fair\)/);
});

test('no recovery figures', () => {
    const { Training, $ } = page();
    const detail = liftDetail({ going_in: null });
    Training.renderSession(detail, detail.session, { isLatest: true, status: STATUS() });
    assert.match($('training-session').textContent, /No recovery data for this session/);
});

test('a run: its name, no lifts, distance and pace', () => {
    const { Training, $ } = page();
    const session = { ...liftSession(), id: 'g-9', kind: 'activity', title: null, activity_type: 'running', exercise_count: null, working_sets: null, volume_kg: null, paired_id: null, distance_m: 5000 };
    const detail = { session, exercises: [], hr: null, going_in: null,
        activity: { ...liftDetail().activity, id: 'g-9', paired_with: null, type: 'running', distance_m: 5000, duration_s: 1660 } };
    Training.renderSession(detail, session, { isLatest: true, status: STATUS() });
    const text = $('training-session').textContent;
    assert.match(text, /Running/);
    assert.match(text, /5 km/);
    assert.match(text, /5:32 \/km/);
    assert.doesNotMatch(text, /Working volume/);
});

test('notes and titles stay plain text', () => {
    const { Training, $ } = page();
    const detail = liftDetail({ session: { title: '<b>Push</b>', notes: '<img src=x onerror=alert(1)>' } });
    Training.renderSession(detail, detail.session, { isLatest: true, status: STATUS() });
    const text = $('training-session').textContent;
    assert.ok(text.includes('<b>Push</b>'));
    assert.ok(text.includes('<img src=x onerror=alert(1)>'));
});

test('an earlier session offers the way back to the latest', () => {
    const { Training, $, buttons } = page();
    Training.renderSession(liftDetail(), liftDetail().session, { isLatest: false, status: STATUS() });
    assert.ok(buttons('training-session').some(b => b.textContent === '← Back to latest'));
});

const rows = n => Array.from({ length: n }, (_, i) => liftSession({ id: `h-r${i}`, start_time: ago((i + 1) * 24 * HOUR), end_time: ago((i + 1) * 24 * HOUR - HOUR) }));

test('the history shows 10 sessions, then 10 more each time', () => {
    const { Training, buttons } = page();
    Training.renderList(rows(25), null);
    const sessionRows = () => buttons('training-list').filter(b => b.classList.contains('training-row'));
    const more = () => buttons('training-list').find(b => b.textContent === 'Show more');
    assert.equal(sessionRows().length, 10);
    more().click();
    assert.equal(sessionRows().length, 20);
    more().click();
    assert.equal(sessionRows().length, 25);
    assert.equal(more(), undefined);
});

test('the history leaves out the session shown above it', () => {
    const { Training, buttons } = page();
    const list = rows(3);
    Training.renderSession(liftDetail({ session: { id: 'h-r0' } }), list[0], { isLatest: true, status: STATUS() });
    Training.renderList(list, null);
    assert.equal(buttons('training-list').filter(b => b.classList.contains('training-row')).length, 2);
});

test('tabs: one panel at a time, remembered on this device, arrow keys move', () => {
    const { Training, $, storage } = page();
    Training.renderTokenBox(false); // any first draw sets the tabs up
    assert.equal($('training-tab-session').getAttribute('aria-selected'), 'true');
    assert.ok($('training-panel-lifts').classList.contains('hidden'));
    $('training-tab-lifts').click();
    assert.equal($('training-tab-lifts').getAttribute('aria-selected'), 'true');
    assert.equal($('training-tab-session').getAttribute('aria-selected'), 'false');
    assert.ok($('training-panel-session').classList.contains('hidden'));
    assert.ok(!$('training-panel-lifts').classList.contains('hidden'));
    assert.equal(storage.getItem('habitual_training_tab'), 'lifts');
    $('training-tab-lifts').dispatch('keydown', { key: 'ArrowRight' });
    assert.equal($('training-tab-week').getAttribute('aria-selected'), 'true');
    $('training-tab-week').dispatch('keydown', { key: 'ArrowRight' });
    assert.equal($('training-tab-session').getAttribute('aria-selected'), 'true', 'wraps round');

    const again = page({ storage: fakeStorage() });
    again.storage.setItem('habitual_training_tab', 'week');
    again.Training.renderTokenBox(false);
    assert.equal(again.$('training-tab-week').getAttribute('aria-selected'), 'true');
});

test('an unknown remembered tab falls back to Session', () => {
    const storage = fakeStorage();
    storage.setItem('habitual_training_tab', '<script>');
    const { Training, $ } = page({ storage });
    Training.renderTokenBox(false);
    assert.equal($('training-tab-session').getAttribute('aria-selected'), 'true');
});

test('the token box: refused message, bad input, then a saved token', () => {
    const fetch = fakeFetch(() => null); // requests stay open
    const { Training, TrainingData, $ } = page({ fetch });
    Training.renderTokenBox(true);
    assert.ok(!$('training-token').classList.contains('hidden'));
    assert.ok($('training-main').classList.contains('hidden'));
    assert.ok($('training-refresh').classList.contains('hidden'), 'nothing to refresh without a token');
    assert.equal($('training-token-message').textContent, 'That token was refused. Paste the current one.');

    $('training-token-input').value = 'short';
    assert.ok($('training-token').dispatch('submit').defaultPrevented);
    assert.equal($('training-token-message').textContent, "That doesn't look like a training token.");
    assert.equal(TrainingData.getToken(), null);

    $('training-token-input').value = `  ${TOKEN} `;
    $('training-token').dispatch('submit');
    assert.equal(TrainingData.getToken(), TOKEN);
    assert.equal($('training-token-input').value, '', 'the field is cleared');
    assert.ok($('training-token').classList.contains('hidden'));
    assert.ok(!$('training-main').classList.contains('hidden'));
    assert.ok(!$('training-refresh').classList.contains('hidden'));
    assert.ok(fetch.requests.length > 0, 'loading starts');
});

test('show without a token asks for one and requests nothing', () => {
    const fetch = fakeFetch(() => null);
    const { Training, $ } = page({ fetch });
    Training.show();
    assert.ok(!$('training-token').classList.contains('hidden'));
    assert.equal($('training-token-message').textContent, '');
    assert.equal(fetch.requests.length, 0);
});

test('show with a token loads the list and the latest session', async () => {
    const latest = liftDetail();
    const fetch = fakeFetch(({ url }) => {
        if (url.endsWith('/status')) return { status: 200, body: STATUS() };
        if (url.endsWith('/sessions')) return { status: 200, body: { sessions: [latest.session, ...rows(3)], next: null } };
        if (url.endsWith('/sessions/h-w1')) return { status: 200, body: latest };
        return { status: 404, body: {} };
    });
    const storage = fakeStorage();
    storage.setItem('habitual_training_token', TOKEN);
    const { Training, $ } = page({ fetch, storage });
    Training.show();
    for (let i = 0; i < 20 && !$('training-session').textContent.includes('Squat'); i++) await new Promise(r => setTimeout(r, 0));
    assert.match($('training-session').textContent, /Squat \(Barbell\)/);
    assert.match($('training-list').textContent, /Session history/);
    assert.match($('training-footer-text').textContent, /^Hevy updated .*\u2002\u2060·\u2002Garmin updated /);
});

test('renderStatus shows the lines and the history note', () => {
    const { Training, $ } = page();
    Training.renderStatus(['Offline · showing data from Tue 1 Dec, 20:00'], 'Garmin history loading', `Hevy updated 14:07${D}Garmin updated 14:07`);
    assert.match($('training-status').textContent, /Offline/);
    assert.match($('training-status').textContent, /Garmin history loading/);
    assert.equal($('training-footer-text').textContent, `Hevy updated 14:07${D}Garmin updated 14:07`);
    Training.renderStatus([], null, '');
    assert.equal($('training-status').textContent, '');
    assert.ok($('training-status').classList.contains('hidden'));
});
