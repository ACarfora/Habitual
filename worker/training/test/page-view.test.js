// The Training view (Training in js/training.js) drawn into a stand-in page. Invented data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPage, fakeDocument, fakeStorage, fakeFetch } from './page-helpers.js';

const IDS = [
    'view-training', 'training-status', 'training-token', 'training-token-input', 'training-token-message',
    'training-main', 'training-tab-session', 'training-tab-lifts', 'training-tab-week',
    'training-panel-session', 'training-panel-lifts', 'training-panel-week',
    'training-session', 'training-list', 'training-lifts', 'training-week',
    'training-footer-text', 'training-forget', 'training-refresh',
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

function page({ storage = fakeStorage(), fetch = fakeFetch(), navigator = { onLine: true }, confirm = () => true } = {}) {
    const document = fakeDocument(IDS);
    const { Training, TrainingData } = loadPage(['js/training-data.js', 'js/training.js'], { document, localStorage: storage, fetch, navigator, confirm, Date: FixedDate });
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

// ---- Week and Lifts tabs ----

const SQUAT = 'D04AC939';
const ROW = '55E6546F';
const compared = (template_id, over = {}) => ({
    template_id, title: 'x', date: '2026-12-14', basis: 'weight', first_time: false, same_title: true, prev_date: '2026-12-07',
    top_kg: 100, prev_top_kg: 100, reps_at_top: 15, prev_reps_at_top: 15, reps_total: 15, prev_reps_total: 15, ...over,
});
const weekOf = (over = {}) => ({
    from: '2026-12-14', to: '2026-12-15', until: '2026-12-15T12:00:00.000Z', sessions: 2, sleep_s: 25500, hrv_ms: 61.3,
    resting_hr: 51.6, weight_kg: null, weigh_ins: 0, compare: [compared(SQUAT, { top_kg: 102.5 })], ...over,
});
const liftOf = (over = {}) => ({
    template_id: SQUAT, title: 'Squat (Barbell)', type: 'weight_reps', date: '2026-12-14', weight_kg: 102.5, reps: 5,
    duration_s: null, distance_m: null, e1rm_kg: 119.6, ...over,
});
const TRENDS = (over = {}) => ({
    week: {
        this: weekOf(),
        last: weekOf({ from: '2026-12-07', to: '2026-12-08', until: '2026-12-08T12:00:00.000Z', sessions: 1, compare: [compared(ROW)] }),
    },
    lifts: [liftOf(), liftOf({ template_id: 'PULL0001', title: 'Pull Up (Weighted)', type: 'bodyweight_reps', weight_kg: 10, reps: 6, e1rm_kg: null })],
    ...over,
});
const tables = root => root.all().filter(n => n.tagName === 'TABLE')
    .map(table => table.all().filter(n => n.tagName === 'TR').map(tr => tr.children.map(c => c.textContent.replace(/\u00a0/g, ' '))));
const headings = root => root.all().filter(n => n.tagName === 'H3').map(n => n.textContent);

test('the Week tab: two tables, this week beside last week', () => {
    const { Training, $ } = page();
    Training.renderWeek(TRENDS().week);
    assert.deepEqual(headings($('training-week')), ['Week on week', 'Lift comparison']);
    const [week, lifts] = tables($('training-week'));
    assert.deepEqual(week, [
        ['', 'This weekMon 14 – Tue 15 Dec', 'Last weekMon 7 – Tue 8 Dec, to 12:00'],
        ['Sessions', '2', '1'],
        ['Sleep (avg)', '7h 05', '7h 05'],
        ['HRV (avg)', '61 ms', '61 ms'],
        ['Resting HR (avg)', '52 bpm', '52 bpm'],
        ['Weight (avg)', '–no data', '–no data'],
    ]);
    // The short text is what is seen; the sentence after it is only read aloud.
    assert.deepEqual(lifts, [
        ['', 'This week', 'Last week'],
        ['Squat (Barbell)', '+2.5 kgup 2.5 kg on last time', 'Not donenot done'],
        ['Bench Press (Barbell)', 'Not donenot done', 'Not donenot done'],
        ['Deadlift (Barbell)', 'Not donenot done', 'Not donenot done'],
        ['Bent Over Row (Barbell)', 'Not donenot done', '= samesame as last time'],
        ['Overhead Press (Barbell)', 'Not donenot done', 'Not donenot done'],
    ]);
});

test('the Week tables are labelled for screen readers', () => {
    const { Training, $, document } = page();
    Training.renderWeek(TRENDS().week);
    for (const table of $('training-week').all().filter(n => n.tagName === 'TABLE')) {
        assert.equal(document.getElementById(table.getAttribute('aria-labelledby')).tagName, 'H3');
        const cells = table.all().filter(n => n.tagName === 'TH');
        assert.equal(cells.filter(c => c.getAttribute('scope') === 'col').length, 2);
        assert.equal(cells.filter(c => c.getAttribute('scope') === 'row').length, table.all().filter(n => n.tagName === 'TR').length - 1);
    }
    const spoken = $('training-week').all().filter(n => n.classList.contains('visually-hidden')).map(n => n.textContent);
    assert.ok(spoken.includes('up 2.5 kg on last time') && spoken.includes('no data'));
    assert.ok($('training-week').all().some(n => n.getAttribute('aria-hidden') === 'true' && n.textContent === '+2.5 kg'));
});

test('the Lifts tab: five main lifts in order, each with its set, 1RM and date', () => {
    const { Training, $ } = page();
    Training.renderLifts(TRENDS().lifts);
    const names = $('training-lifts').all().filter(n => n.tagName === 'H3').map(n => n.textContent);
    assert.deepEqual(names.slice(0, 5), ['Squat (Barbell)', 'Bench Press (Barbell)', 'Deadlift (Barbell)', 'Bent Over Row (Barbell)', 'Overhead Press (Barbell)']);
    const [squat, bench] = $('training-lifts').all().filter(n => n.classList.contains('training-lift'))
        .map(n => n.children.map(c => c.textContent.replace(/\u00a0/g, ' ')));
    assert.deepEqual(squat, ['Squat (Barbell)', '102.5 kg × 5', 'est. 1RM 119.6 kg', 'Mon 14 Dec']);
    assert.deepEqual(bench, ['Bench Press (Barbell)', 'Not done yet']);
});

test('all three tabs use the same card and title', () => {
    const { Training, $ } = page();
    Training.renderSession(liftDetail(), liftDetail().session, { isLatest: true, status: STATUS() });
    Training.renderLifts(TRENDS().lifts);
    Training.renderWeek(TRENDS().week, TRENDS().lifts);
    const sections = id => $(id).all().filter(n => n.tagName === 'SECTION');
    for (const [id, count] of [['training-session', 2], ['training-lifts', 1], ['training-week', 2]]) {
        assert.deepEqual(sections(id).map(n => n.className), Array(count).fill('training-card'), id);
    }
    for (const card of sections('training-week')) assert.ok(card.children[0].classList.contains('training-card-title'));
});

test('the Lifts tab says what it shows, once, above the first lift', () => {
    const { Training, $ } = page();
    const intro = 'Latest lifts and estimated 1 rep maxes';
    for (const savedAt of [null, new Date(NOW).toISOString()]) {
        Training.renderLifts(TRENDS().lifts, savedAt);
        const [card] = $('training-lifts').all().filter(n => n.classList.contains('training-card'));
        assert.equal(card.children[0].textContent, intro);
        assert.equal($('training-lifts').textContent.split(intro).length, 2);
    }
});

test('Show other lifts opens and closes the rest', () => {
    const { Training, $, buttons, document } = page();
    Training.renderLifts(TRENDS().lifts);
    const [toggle] = buttons('training-lifts');
    const others = () => document.getElementById(toggle.getAttribute('aria-controls'));
    assert.deepEqual([toggle.textContent, toggle.getAttribute('aria-expanded'), others().classList.contains('hidden')], ['Show other lifts', 'false', true]);
    toggle.click();
    assert.deepEqual([toggle.textContent, toggle.getAttribute('aria-expanded'), others().classList.contains('hidden')], ['Hide other lifts', 'true', false]);
    assert.equal(others().textContent.replace(/\u00a0/g, ' '), `Pull Up (Weighted)+10 kg × 6${D}Mon 14 Dec`);
    toggle.click();
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    assert.ok(others().classList.contains('hidden'));
});

test('no other lifts, no button', () => {
    const { Training, buttons } = page();
    Training.renderLifts([liftOf()]);
    assert.equal(buttons('training-lifts').length, 0);
});

test('lift names stay plain text', () => {
    const { Training, $ } = page();
    const title = '<img src=x onerror=alert(1)>';
    Training.renderLifts([liftOf({ title }), liftOf({ template_id: 'X', title })]);
    Training.renderWeek(TRENDS().week, [liftOf({ title })]);
    assert.equal($('training-lifts').textContent.split(title).length, 3);
    assert.ok(tables($('training-week'))[1].some(row => row[0] === title), "the comparison uses Hevy's current name");
    assert.ok(![...$('training-lifts').all(), ...$('training-week').all()].some(n => n.tagName === 'IMG'));
});

// ---- Opening the view: cache first, then the Worker, then a refresh only when a lift is waiting ----

const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(r => setTimeout(r, 0)); };
const answer = (request, handler) => { const a = handler(request); request.respond(a.status, a.body); };
const pending = fetch => fetch.requests.filter(r => !r.answered);
const answerAll = (fetch, handler) => { for (const r of pending(fetch)) { r.answered = true; answer(r, handler); } };
const count = (fetch, path) => fetch.requests.filter(r => new URL(r.url).pathname === path).length;

// A stand-in Worker. `sync` is the reply to POST /sync.
function worker({ sessions, details = {}, status = STATUS(), trends = TRENDS(), sync = { started: true }, code = 200 } = {}) {
    return ({ url }) => {
        if (code !== 200) return { status: code, body: { error: 'x' } };
        const path = new URL(url).pathname;
        if (path === '/sync') return { status: 200, body: sync };
        if (path === '/status') return { status: 200, body: status };
        if (path === '/trends') return trends ? { status: 200, body: trends } : { status: 500, body: { error: 'internal_error' } };
        if (path === '/sessions') return { status: 200, body: { sessions, next: null } };
        const id = path.split('/sessions/')[1];
        return details[id] ? { status: 200, body: details[id] } : { status: 404, body: {} };
    };
}

const paired = () => { const d = liftDetail(); return { sessions: [d.session], details: { [d.session.id]: d } }; };
const waitingLift = () => {
    const d = liftDetail({ session: { paired_id: null, start_time: ago(2 * HOUR), end_time: ago(HOUR) }, activity: null });
    return { sessions: [d.session], details: { [d.session.id]: d } };
};

function opened(server, options = {}) {
    const storage = options.storage || fakeStorage();
    storage.setItem('habitual_training_token', TOKEN);
    const fetch = fakeFetch(options.manual ? null : server);
    return { fetch, storage, ...page({ fetch, storage, navigator: options.navigator }) };
}

test('no token shows the token box and makes no request', () => {
    const fetch = fakeFetch(() => null);
    const { Training, $ } = page({ fetch });
    Training.resume();
    assert.ok(!$('training-token').classList.contains('hidden'));
    assert.equal(fetch.requests.length, 0);
});

test('cache renders before the network replies', async () => {
    const first = opened(worker(paired()));
    first.Training.show();
    await settle();
    const { Training, $, fetch } = opened(worker(paired()), { storage: first.storage, manual: true });
    Training.show();
    assert.match($('training-session').textContent, /Squat \(Barbell\)/);
    while (pending(fetch).length) { answerAll(fetch, worker(paired())); await settle(); }
});

test('with no saved copy the panel says Loading… until the Worker replies', async () => {
    const { Training, $, fetch } = opened(worker(paired()), { manual: true });
    Training.show();
    assert.equal($('training-session').textContent, 'Loading…');
    while (pending(fetch).length) { answerAll(fetch, worker(paired())); await settle(); }
    assert.match($('training-session').textContent, /Squat/);
});

test('refreshes once when a lift is waiting, then re-reads', async () => {
    const { Training, fetch } = opened(worker(waitingLift()));
    Training.show();
    await settle();
    assert.equal(count(fetch, '/sync'), 1);
    assert.equal(fetch.requests.find(r => new URL(r.url).pathname === '/sync').options.method, 'POST');
    assert.equal(count(fetch, '/status'), 2);
    assert.equal(count(fetch, '/sessions'), 2);
});

test('does not refresh when nothing is waiting', async () => {
    const { Training, fetch } = opened(worker(paired()));
    Training.show();
    await settle();
    assert.equal(count(fetch, '/sync'), 0);
    assert.equal(count(fetch, '/status'), 1);
});

test('a second show within 60 seconds does not refresh again', async () => {
    const { Training, fetch } = opened(worker(waitingLift()));
    Training.show();
    await settle();
    Training.resume();
    await settle();
    assert.equal(count(fetch, '/sync'), 1);
    assert.equal(count(fetch, '/status'), 3);
});

test('a late reply from an older generation is not rendered', async () => {
    const older = liftDetail({ session: { id: 'h-old', title: 'Older reply' } });
    const newer = liftDetail({ session: { id: 'h-new', title: 'Newer reply' } });
    const oldServer = worker({ sessions: [older.session], details: { 'h-old': older } });
    const newServer = worker({ sessions: [newer.session], details: { 'h-new': newer } });
    const { Training, $, fetch } = opened(null, { manual: true });
    Training.show();
    const firstBatch = pending(fetch);
    firstBatch.forEach(r => { r.answered = true; });
    Training.resume();
    while (pending(fetch).length) { answerAll(fetch, newServer); await settle(); }
    firstBatch.forEach(r => answer(r, oldServer));
    await settle();
    while (pending(fetch).length) { answerAll(fetch, oldServer); await settle(); }
    assert.match($('training-session').textContent, /Newer reply/);
    assert.doesNotMatch($('training-session').textContent + $('training-list').textContent, /Older reply/);
});

test('a reply arriving while the view is hidden is not rendered', async () => {
    const { Training, $, fetch } = opened(null, { manual: true });
    Training.show();
    $('view-training').classList.add('hidden');
    while (pending(fetch).length) { answerAll(fetch, worker(paired())); await settle(); }
    assert.doesNotMatch($('training-session').textContent, /Squat/);
});

test('a refused token shows the refused copy', async () => {
    const { Training, $ } = opened(worker({ code: 401 }));
    Training.show();
    await settle();
    assert.ok(!$('training-token').classList.contains('hidden'));
    assert.equal($('training-token-message').textContent, 'That token was refused. Paste the current one.');
});

test('an exception shows the fixed error line', async () => {
    const { Training, TrainingData, $ } = opened(worker(paired()));
    TrainingData.fetchStatus = () => { throw new Error('upstream secret text'); };
    Training.show();
    await settle();
    assert.equal($('training-status').textContent, 'Something went wrong showing your training');
    assert.doesNotMatch($('training-status').textContent, /secret/);
});

test('the refresh button asks the Worker to check, then re-reads', async () => {
    const { Training, $, fetch } = opened(worker(paired()));
    Training.show();
    await settle();
    $('training-refresh').click();
    assert.equal($('training-refresh').disabled, true);
    await settle();
    assert.equal($('training-refresh').disabled, false);
    assert.equal(count(fetch, '/sync'), 1);
    assert.equal(count(fetch, '/status'), 2);
});

test('within 60 seconds of asking, the refresh button only re-reads', async () => {
    const { Training, $, fetch } = opened(worker(waitingLift()));
    Training.show();
    await settle();
    $('training-refresh').click();
    await settle();
    assert.equal(count(fetch, '/sync'), 1);
    assert.equal(count(fetch, '/status'), 3);
});

test('when the Worker had already just checked, the footer says when it checked', async () => {
    const { Training, $ } = opened(worker({ ...paired(), sync: { started: false } }));
    Training.show();
    await settle();
    $('training-refresh').click();
    await settle();
    assert.match($('training-footer-text').textContent, new RegExp(`Garmin updated .*${D}Checked \\d\\d:\\d\\d$`));
});

test('the refresh button is disabled offline', async () => {
    const { Training, $, fetch } = opened(worker(paired()), { navigator: { onLine: false } });
    Training.show();
    await settle();
    assert.equal($('training-refresh').disabled, true);
    assert.equal(count(fetch, '/sync'), 0);
});

test('coming back to the app keeps an earlier session open', async () => {
    const newest = liftDetail({ session: { id: 'h-a', title: 'Newest' } });
    const earlier = liftDetail({ session: { id: 'h-b', title: 'Earlier', start_time: ago(48 * HOUR), end_time: ago(47 * HOUR) } });
    const server = worker({ sessions: [newest.session, earlier.session], details: { 'h-a': newest, 'h-b': earlier } });
    const { Training, $, buttons } = opened(server);
    Training.show();
    await settle();
    buttons('training-list').find(b => b.textContent.includes('Earlier')).click();
    await settle();
    Training.resume();
    await settle();
    assert.match($('training-session').textContent, /^← Back to latestEarlier/);
});

test('Forget this device leaves no training key behind, and asks first', async () => {
    const storage = fakeStorage();
    storage.setItem('habitual_training_token', TOKEN);
    let asked = 0;
    const { Training, $ } = page({ fetch: fakeFetch(worker(paired())), storage, confirm: () => { asked += 1; return true; } });
    Training.show();
    await settle();
    $('training-tab-week').click();
    assert.ok(storage.getItem('habitual_training_tab'));
    $('training-forget').click();
    assert.equal(asked, 1);
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter(k => k.startsWith('habitual_training'));
    assert.deepEqual(keys, []);
    assert.ok(!$('training-token').classList.contains('hidden'));
    assert.equal($('training-session').textContent, '');
});

test('cancelling Forget keeps everything', async () => {
    const storage = fakeStorage();
    storage.setItem('habitual_training_token', TOKEN);
    const { Training, $ } = page({ fetch: fakeFetch(worker(paired())), storage, confirm: () => false });
    Training.show();
    await settle();
    $('training-forget').click();
    assert.equal(storage.getItem('habitual_training_token'), TOKEN);
    assert.match($('training-session').textContent, /Squat/);
});

// ---- Fixes from the Phase 4 review ----

test('Forget while one read is still running leaves no saved copy', async () => {
    const { Training, $, fetch, storage } = opened(null, { manual: true });
    Training.show();
    const status = fetch.requests.find(r => new URL(r.url).pathname === '/status');
    status.answered = true;
    answer(status, worker(paired()));
    await settle();
    $('training-forget').click();
    await settle();
    assert.equal(storage.getItem('habitual_training_cache'), null);
    assert.equal(storage.getItem('habitual_training_token'), null);
});

test('a refused token on one read, after the other succeeded, leaves no saved copy', async () => {
    const { Training, $, fetch, storage } = opened(null, { manual: true });
    Training.show();
    const list = fetch.requests.find(r => new URL(r.url).pathname === '/sessions');
    const status = fetch.requests.find(r => new URL(r.url).pathname === '/status');
    list.answered = true;
    answer(list, worker(paired()));
    await settle();
    status.answered = true;
    answer(status, worker({ code: 401 }));
    await settle();
    while (pending(fetch).length) { answerAll(fetch, worker({ code: 401 })); await settle(); }
    assert.equal(storage.getItem('habitual_training_cache'), null);
    assert.equal($('training-token-message').textContent, 'That token was refused. Paste the current one.');
});

test('a rejected Garmin key says Garmin data is unavailable, not that there was no recording', () => {
    const { Training, $ } = page();
    const detail = liftDetail({ activity: null, going_in: null, session: { paired_id: null, start_time: ago(50 * HOUR), end_time: ago(49 * HOUR) } });
    for (const garmin of [{ last_error: 'garmin_key_rejected' }, { cooldown_reason: 'garmin_key_rejected' }]) {
        Training.renderSession(detail, detail.session, { isLatest: true, status: STATUS(garmin) });
        const text = $('training-session').textContent;
        assert.equal(text.split('Garmin data unavailable right now').length - 1, 2, JSON.stringify(garmin));
        assert.doesNotMatch(text, /No watch recording|No recovery data/);
    }
});

test('coming back to the app keeps the refused message until a new token is given', async () => {
    const { Training, $ } = opened(worker({ code: 401 }));
    const refused = 'That token was refused. Paste the current one.';
    Training.show();
    await settle();
    Training.resume();
    assert.equal($('training-token-message').textContent, refused);
    Training.show();
    assert.equal($('training-token-message').textContent, refused);
    // Forgetting afterwards is the user's own doing, not a refusal.
    $('training-token-input').value = TOKEN;
    $('training-token').dispatch('submit', { preventDefault() {} });
    $('training-forget').click();
    assert.equal($('training-token-message').textContent, '');
    Training.resume();
    assert.equal($('training-token-message').textContent, '');
});

test('after Forget, nothing of the old status is left for the next token', async () => {
    let server = worker({ ...paired(), sync: { started: false } });
    const { Training, $ } = opened(request => server(request));
    Training.show();
    await settle();
    $('training-refresh').click();
    await settle();
    assert.match($('training-footer-text').textContent, /Checked/);
    $('training-forget').click();
    assert.equal($('training-footer-text').textContent, '');
    server = () => ({ status: 500, body: {} });
    $('training-token-input').value = TOKEN;
    $('training-token').dispatch('submit', { preventDefault() {} });
    await settle();
    assert.equal($('training-footer-text').textContent, '');
    assert.equal($('training-status').textContent, "Couldn't reach the training service.");
});

test('a saved copy that cannot be drawn shows the fixed error line, and the page still loads', async () => {
    const { Training, TrainingData, $ } = opened(worker(paired()));
    const loadCache = TrainingData.loadCache;
    TrainingData.loadCache = () => { throw new Error('upstream secret text'); };
    assert.doesNotThrow(() => Training.show());
    assert.equal($('training-status').textContent, 'Something went wrong showing your training');
    TrainingData.loadCache = loadCache;
    await settle();
    assert.match($('training-session').textContent, /Squat/);
    assert.equal($('training-status').textContent, '');
});

test('an exception while opening a session or showing more shows the fixed error line', async () => {
    const newest = liftDetail({ session: { id: 'h-a', title: 'Newest' } });
    const earlier = liftDetail({ session: { id: 'h-b', title: 'Earlier' } });
    const base = worker({ sessions: [newest.session, earlier.session], details: { 'h-a': newest, 'h-b': earlier } });
    // One more page to ask for.
    const server = request => {
        const reply = base(request);
        return new URL(request.url).pathname === '/sessions' ? { ...reply, body: { ...reply.body, next: '2026-12-01T00:00:00.000Z~h-b' } } : reply;
    };
    for (const [method, press] of [['fetchSession', 'Earlier'], ['fetchSessions', 'Show more']]) {
        const { Training, TrainingData, $, buttons } = opened(server);
        Training.show();
        await settle();
        TrainingData[method] = () => { throw new Error('upstream secret text'); };
        buttons('training-list').find(b => b.textContent.includes(press)).click();
        await settle();
        assert.equal($('training-status').textContent, 'Something went wrong showing your training', press);
    }
});

test('Back to latest reads again when the newest session never loaded', async () => {
    const newest = liftDetail({ session: { id: 'h-a', title: 'Newest' } });
    const earlier = liftDetail({ session: { id: 'h-b', title: 'Earlier' } });
    const details = { 'h-b': earlier };
    const { Training, $, buttons } = opened(worker({ sessions: [newest.session, earlier.session], details }));
    Training.show();
    await settle();
    buttons('training-list').find(b => b.textContent.includes('Earlier')).click();
    await settle();
    details['h-a'] = newest;
    buttons('training-session').find(b => b.textContent.includes('Back to latest')).click();
    await settle();
    assert.match($('training-session').textContent, /^Newest/);
});

test('"showing data from" is the last time everything was read, not a part of it', async () => {
    const first = opened(worker(paired()));
    first.Training.show();
    await settle();
    const cache = JSON.parse(first.storage.getItem('habitual_training_cache'));
    assert.equal(cache.saved_at, new Date(NOW).toISOString());
    cache.saved_at = new Date(2026, 11, 13, 8, 5).toISOString();
    first.storage.setItem('habitual_training_cache', JSON.stringify(cache));
    // The list still answers; the status does not.
    const base = worker(paired());
    const partial = r => (new URL(r.url).pathname === '/status' ? { status: 500, body: {} } : base(r));
    const { Training, $ } = opened(partial, { storage: first.storage });
    Training.show();
    await settle();
    assert.match($('training-status').textContent, /showing data from Sun 13 Dec, 08:05/);
});

// ---- Keyboard focus: a redraw never leaves it on something no longer on the page ----

const twelve = () => {
    const all = Array.from({ length: 12 }, (_, i) => liftDetail({ session: { id: `h-${i}`, title: `Session ${i}`, start_time: ago((48 + i) * HOUR), end_time: ago((47 + i) * HOUR) } }));
    return { sessions: all.map(d => d.session), details: Object.fromEntries(all.map(d => [d.session.id, d])) };
};
const row = (buttons, name) => buttons('training-list').find(b => b.textContent.includes(`${name}${D}`));
const heading = $ => $('training-session').all().find(n => n.classList.contains('training-session-title'));

test('opening a session and going back both move focus to the heading', async () => {
    const { Training, $, buttons, document } = opened(worker(twelve()));
    Training.show();
    await settle();
    // Twice: the second time it is drawn from the saved copy, then again from the reply.
    for (let i = 0; i < 2; i++) {
        row(buttons, 'Session 3').focus();
        row(buttons, 'Session 3').click();
        await settle();
        assert.match(heading($).textContent, /^Session 3/);
        assert.equal(document.activeElement, heading($), `opened, time ${i + 1}`);
        const back = buttons('training-session')[0];
        back.focus();
        back.click();
        assert.match(heading($).textContent, /^Session 0/);
        assert.equal(document.activeElement, heading($), `back, time ${i + 1}`);
    }
});

test('a re-read keeps focus on the back button and on a history row', async () => {
    const { Training, $, buttons, document } = opened(worker(twelve()));
    Training.show();
    await settle();
    row(buttons, 'Session 3').focus();
    Training.resume();
    await settle();
    assert.equal(document.activeElement, row(buttons, 'Session 3'));
    row(buttons, 'Session 3').click();
    await settle();
    buttons('training-session')[0].focus();
    Training.renderSession(twelve().details['h-3'], twelve().sessions[3], { isLatest: false });
    assert.equal(document.activeElement, buttons('training-session')[0]);
    assert.equal(document.activeElement.textContent, '← Back to latest');
});

test('Show more moves focus to the first row it added', async () => {
    const { Training, buttons, document } = opened(worker(twelve()));
    Training.show();
    await settle();
    const more = buttons('training-list').at(-1);
    assert.equal(more.textContent, 'Show more');
    more.focus();
    more.click();
    await settle();
    assert.equal(document.activeElement, row(buttons, 'Session 11'));
});

test('a redraw never takes focus from somewhere else', async () => {
    const { Training, $, document } = opened(worker(twelve()));
    Training.show();
    await settle();
    $('training-forget').focus();
    Training.resume();
    await settle();
    assert.equal(document.activeElement, $('training-forget'));
});

test('the refresh button gets its focus back when it is ready again', async () => {
    const { Training, $, document } = opened(worker(paired()));
    Training.show();
    await settle();
    $('training-refresh').focus();
    $('training-refresh').click();
    document.activeElement = null; // browsers drop focus from a button that is switched off
    await settle();
    assert.equal(document.activeElement, $('training-refresh'));
});

// ---- Loading the Week and Lifts tabs ----

const both = $ => [$('training-week').textContent, $('training-lifts').textContent];
const opensTrends = async (server, options) => {
    const view = opened(server, options);
    view.Training.show();
    await settle();
    return view;
};

test('trends load with the sessions, and again after a refresh', async () => {
    const { $, fetch } = await opensTrends(worker(paired()));
    assert.match($('training-week').textContent, /Week on week.*Lift comparison/);
    assert.match($('training-lifts').textContent, /Squat \(Barbell\)102\.5/);
    assert.equal(count(fetch, '/trends'), 1);
    assert.doesNotMatch(both($).join(), /Saved/, 'fresh figures carry no saved date');
    $('training-refresh').click();
    await settle();
    assert.equal(count(fetch, '/trends'), 2);
});

test('trends render from the saved copy first', async () => {
    const first = await opensTrends(worker(paired()));
    const { Training, $ } = opened(null, { storage: first.storage, manual: true });
    Training.show();
    assert.match($('training-week').textContent, /Week on week/);
    assert.match($('training-lifts').textContent, /102\.5/);
});

test('with no saved trends both tabs say Loading…, also when only sessions were saved before', async () => {
    const fresh = opened(null, { manual: true });
    fresh.Training.show();
    assert.deepEqual(both(fresh.$), ['Loading…', 'Loading…']);

    const old = await opensTrends(worker({ ...paired(), trends: null }));
    const { Training, $ } = opened(null, { storage: old.storage, manual: true });
    Training.show();
    assert.match($('training-session').textContent, /Squat/);
    assert.deepEqual(both($), ['Loading…', 'Loading…']);
});

test('a failed trends read keeps the saved figures with their own date', async () => {
    const first = await opensTrends(worker(paired()));
    const cache = JSON.parse(first.storage.getItem('habitual_training_cache'));
    cache.trends_saved_at = new Date(2026, 11, 13, 8, 5).toISOString();
    first.storage.setItem('habitual_training_cache', JSON.stringify(cache));
    const { $ } = await opensTrends(worker({ ...paired(), trends: null }), { storage: first.storage });
    for (const content of both($)) assert.match(content, /^Saved Sun 13 Dec, 08:05/);
    assert.match($('training-week').textContent, /Week on week/);
    assert.doesNotMatch($('training-status').textContent, /Couldn't reach/, 'the sessions did load');
});

test('offline, saved trends show their date at once', async () => {
    const first = await opensTrends(worker(paired()));
    const { Training, $ } = opened(null, { storage: first.storage, manual: true, navigator: { onLine: false } });
    Training.show();
    // "Saved" is in the device's own time, so the day depends on where the test runs.
    const d = new Date(NOW);
    const saved = `Saved ${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()]} ${d.getDate()} Dec, ${[d.getHours(), d.getMinutes()].map(n => String(n).padStart(2, '0')).join(':')}`;
    for (const content of both($)) assert.ok(content.startsWith(saved), content.slice(0, 40));
});

test('failed trends with nothing saved say so, and the sessions are unaffected', async () => {
    const { $ } = await opensTrends(worker({ ...paired(), trends: null }));
    assert.deepEqual(both($), ["Couldn't load this right now.", "Couldn't load this right now."]);
    assert.match($('training-session').textContent, /Squat \(Barbell\)/);
    assert.ok($('training-status').classList.contains('hidden'));
});

test('sessions do not wait for a slow trends reply', async () => {
    const { Training, $, fetch } = opened(null, { manual: true });
    Training.show();
    const server = worker(paired());
    const isTrends = r => new URL(r.url).pathname === '/trends';
    for (let i = 0; i < 3; i++) {
        for (const r of pending(fetch).filter(r => !isTrends(r))) { r.answered = true; answer(r, server); }
        await settle();
    }
    assert.match($('training-session').textContent, /Squat/);
    assert.equal($('training-week').textContent, 'Loading…');
    answerAll(fetch, server);
    await settle();
    assert.match($('training-week').textContent, /Week on week/);
});

test('a problem drawing trends leaves the sessions and shows a fixed line', async () => {
    const { Training, TrainingData, $ } = opened(worker(paired()));
    TrainingData.fetchTrends = async () => { throw new Error('upstream secret text'); };
    Training.show();
    await settle();
    assert.match($('training-session').textContent, /Squat/);
    assert.ok($('training-status').classList.contains('hidden'));
    for (const content of both($)) assert.equal(content, "Couldn't load this right now.");
});

test('a late trends reply from an older opening is not drawn', async () => {
    const { Training, $, fetch } = opened(null, { manual: true });
    Training.show();
    const late = pending(fetch);
    late.forEach(r => { r.answered = true; });
    Training.resume();
    while (pending(fetch).length) { answerAll(fetch, worker(paired())); await settle(); }
    const older = TRENDS();
    older.week.this.sessions = 99;
    late.forEach(r => answer(r, worker({ ...paired(), trends: older })));
    await settle();
    assert.doesNotMatch($('training-week').textContent, /99/);
});

test('other lifts stay open, with the keyboard still on the button, when new figures arrive', async () => {
    const { Training, $, buttons, document } = await opensTrends(worker(paired()));
    const [toggle] = buttons('training-lifts');
    toggle.click();
    toggle.focus();
    Training.resume();
    await settle();
    const [after] = buttons('training-lifts');
    assert.notEqual(after, toggle, 'the tab was drawn again');
    assert.equal(after.getAttribute('aria-expanded'), 'true');
    assert.equal(document.activeElement, after);
});

test('Forget and a refused token clear both tabs', async () => {
    const forgotten = await opensTrends(worker(paired()));
    forgotten.$('training-forget').click();
    assert.deepEqual(both(forgotten.$), ['', '']);

    let code = 200;
    const refused = await opensTrends(request => worker({ ...paired(), code })(request));
    assert.match(refused.$('training-week').textContent, /Week on week/);
    code = 401;
    refused.Training.resume();
    await settle();
    assert.deepEqual(both(refused.$), ['', '']);
});
