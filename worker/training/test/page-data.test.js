// The Training page's data module (js/training-data.js), run in Node with a fake browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPage, fakeFetch, fakeStorage, plain } from './page-helpers.js';

const WORKER = 'https://habitual-training.alessio-carfora.workers.dev';
const TOKEN = 'k'.repeat(40);
const TOKEN_KEY = 'habitual_training_token';
const CACHE_KEY = 'habitual_training_cache';

// Invented replies in the Worker's shapes.
const row = (over = {}) => ({
    id: 'h-abc-1', kind: 'lift', title: 'Monday Session', start_time: '2026-12-21T18:00:00.000Z',
    end_time: '2026-12-21T19:00:00.000Z', local_date: '2026-12-21', duration_s: 3600, exercise_count: 3,
    working_sets: 9, volume_kg: 3022.5, paired_id: 'g-9001', activity_type: 'strength_training',
    avg_hr: 120, max_hr: 160, calories: 400, distance_m: null, ...over,
});
const LIST = { sessions: [row(), row({ id: 'g-9004', kind: 'activity', title: null, paired_id: null, activity_type: 'running', distance_m: 5100 })], next: '2026-12-01T00:00:00.000Z~h-abc-2' };
const DETAIL = {
    session: { ...row(), notes: 'Felt strong' },
    exercises: [{
        title: 'Squat (Barbell)', template_id: 'D04AC939', type: 'weight_reps', superset: null, notes: null, e1rm_kg: 116.7,
        sets: [{ type: 'warmup', weight_kg: 60, reps: 5, distance_m: null, duration_s: null, rpe: null, custom_metric: null, e1rm_kg: null },
            { type: 'normal', weight_kg: 100, reps: 5, distance_m: null, duration_s: null, rpe: 8, custom_metric: null, e1rm_kg: 116.7 }],
        compare: { basis: 'weight', prev_date: '2026-12-14', top_kg: 100, prev_top_kg: 97.5, reps_at_top: 15, prev_reps_at_top: 15,
            reps_total: 15, prev_reps_total: 15, first_time: false, same_title: true },
    }],
    activity: {
        id: 'g-9001', paired_with: 'h-abc-1', type: 'strength_training', start_time: '2026-12-21T17:58:00.000Z',
        end_time: '2026-12-21T19:02:00.000Z', elapsed_s: 3840, duration_s: 3780, moving_s: null, distance_m: null,
        avg_speed_mps: null, calories: 400, avg_hr: 120, max_hr: 160, zones_s: [60, 600, 1500, 900, 0],
        aerobic_te: 2.6, anaerobic_te: 1, te_label: 'TEMPO', bb_change: -11, steps: 2000, total_sets: null,
        total_reps: null, is_manual: false, overlap_s: 3600,
    },
    hr: { samples: [[0, 95], [120, 130]], complete: true },
    going_in: { night: '2026-12-21', sleep_s: 25000, deep_s: 5400, light_s: 13000, rem_s: 6000, awake_s: 600,
        sleep_score: 80, sleep_label: 'GOOD', sleep_avg_hr: 52, hrv_ms: 60, hrv_weekly_ms: 58, hrv_status: 'BALANCED',
        hrv_baseline_low_ms: 50, hrv_baseline_high_ms: 70, resting_hr: 51, bb_at_wake: 78 },
};
const STATUS = {
    hevy: { configured: true, last_attempt: '2026-12-30T07:07:00.000Z', last_success: '2026-12-30T07:07:01.000Z', last_error: null,
        history_complete: true, workouts: 164, workouts_in_hevy: 164, unreadable_workouts: 0, exercises_pending: 0 },
    garmin: { configured: true, last_attempt: '2026-12-30T07:37:20.460Z', last_success: null, last_error: 'garmin_key',
        step_errors: { sleep: 'garmin_unavailable' }, cooldown_until: null, cooldown_reason: null, history_complete: false,
        history_error: null, activities: 272, sessions_paired: 147, days_pending: 538, days_skipped: 0, hr_pending: 3, pairing_error: null },
};

const WEEK = (over = {}) => ({
    from: '2026-12-28', to: '2026-12-30', until: '2026-12-30T15:00:00.000Z', sessions: 3, sleep_s: 25500, hrv_ms: 61.3,
    resting_hr: 51.6, weight_kg: null, weigh_ins: 0,
    compare: [{ template_id: 'D04AC939', title: 'Squat (Barbell)', date: '2026-12-29', ...DETAIL.exercises[0].compare }], ...over,
});
const LIFT = {
    template_id: 'D04AC939', title: 'Squat (Barbell)', type: 'weight_reps', date: '2026-12-29', weight_kg: 102.5, reps: 5,
    duration_s: null, distance_m: null, e1rm_kg: 119.6,
};
const TRENDS = {
    week: { this: WEEK(), last: WEEK({ from: '2026-12-21', to: '2026-12-23', until: '2026-12-23T15:00:00.000Z', compare: [] }) },
    lifts: [LIFT, { ...LIFT, template_id: null, title: 'My own lift', type: null, weight_kg: null, reps: null, e1rm_kg: null }],
};

function page({ token = TOKEN, handler, storage, online = true } = {}) {
    const localStorage = storage ?? fakeStorage();
    if (token) localStorage.setItem(TOKEN_KEY, token);
    const fetch = fakeFetch(handler);
    const navigator = { onLine: online };
    const { TrainingData } = loadPage(['js/training-data.js'], { localStorage, fetch, navigator });
    return { TrainingData, fetch, localStorage, navigator };
}
const ok = body => () => ({ status: 200, body });

test('setToken trims and enforces 32 to 512 characters', () => {
    const { TrainingData, localStorage } = page({ token: null });
    assert.equal(TrainingData.getToken(), null);
    assert.equal(TrainingData.setToken('x'.repeat(31)), false);
    assert.equal(TrainingData.setToken('x'.repeat(513)), false);
    assert.equal(TrainingData.setToken(`  ${'a b'.repeat(15)}  `), false, 'a space inside is refused');
    assert.equal(localStorage.getItem(TOKEN_KEY), null);
    assert.equal(TrainingData.setToken(`  ${'y'.repeat(32)}\n`), true);
    assert.equal(TrainingData.getToken(), 'y'.repeat(32));
    assert.equal(TrainingData.setToken('z'.repeat(512)), true);
    assert.equal(TrainingData.getToken(), 'z'.repeat(512));
});

test('no token means no request', async () => {
    const { TrainingData, fetch } = page({ token: null });
    for (const call of [() => TrainingData.fetchStatus(), () => TrainingData.fetchSessions(), () => TrainingData.fetchSession('h-a'), () => TrainingData.fetchTrends(), () => TrainingData.refresh()]) {
        assert.deepEqual(plain(await call()), { ok: false, reason: 'no_token' });
    }
    assert.equal(fetch.requests.length, 0);
});

test('requests carry the bearer token and safe options', async () => {
    const { TrainingData, fetch } = page({ handler: req => ({ status: 200, body: req.url.endsWith('/sync') ? { started: true } : req.url.includes('/sessions/') ? DETAIL : req.url.includes('/sessions') ? LIST : STATUS }) });
    assert.equal((await TrainingData.fetchStatus()).ok, true);
    assert.equal((await TrainingData.fetchSessions()).ok, true);
    assert.equal((await TrainingData.fetchSessions('2026-12-01T00:00:00.000Z~h-abc-2')).ok, true);
    assert.equal((await TrainingData.fetchSession('h-abc-1')).ok, true);
    assert.deepEqual(plain(await TrainingData.refresh()), { ok: true, data: { started: true } });
    assert.deepEqual(fetch.requests.map(r => [r.options.method ?? 'GET', r.url]), [
        ['GET', `${WORKER}/status`],
        ['GET', `${WORKER}/sessions`],
        ['GET', `${WORKER}/sessions?before=2026-12-01T00%3A00%3A00.000Z~h-abc-2`],
        ['GET', `${WORKER}/sessions/h-abc-1`],
        ['POST', `${WORKER}/sync`],
    ]);
    for (const { url, options } of fetch.requests) {
        assert.ok(url.startsWith(`${WORKER}/`));
        assert.deepEqual(plain(options.headers), { Authorization: `Bearer ${TOKEN}` });
        assert.equal(options.credentials, 'omit');
        assert.equal(options.cache, 'no-store');
        assert.equal(options.referrerPolicy, 'no-referrer');
        assert.ok(options.signal, 'each request can be cancelled');
    }
});

test('token is never put in a URL', async () => {
    const { TrainingData, fetch } = page({ handler: ok(STATUS) });
    await TrainingData.fetchStatus();
    await TrainingData.fetchSessions();
    await TrainingData.fetchSession('g-9001');
    await TrainingData.refresh();
    assert.equal(fetch.requests.length, 4);
    for (const { url } of fetch.requests) assert.ok(!url.includes(TOKEN));
});

test('a session id that is not ours is never requested', async () => {
    const { TrainingData, fetch } = page({ handler: ok(DETAIL) });
    for (const id of ['x', '../status', 'h-a/b', 'g-12a', '', 'h-' + 'a'.repeat(65)]) {
        assert.deepEqual(plain(await TrainingData.fetchSession(id)), { ok: false, reason: 'not_found' });
    }
    assert.equal(fetch.requests.length, 0);
});

test('a 401 forgets the token and the saved copy and aborts other requests', async () => {
    const { TrainingData, fetch, localStorage } = page();
    TrainingData.cacheStatus(STATUS);
    let calls = 0;
    TrainingData.onUnauthorized(() => { calls++; });
    const first = TrainingData.fetchStatus();
    const second = TrainingData.fetchSessions();
    assert.equal(fetch.requests.length, 2);
    fetch.requests[0].respond(401, { error: 'unauthorized' });
    assert.deepEqual(plain(await first), { ok: false, reason: 'unauthorized' });
    assert.deepEqual(plain(await second), { ok: false, reason: 'aborted' });
    assert.equal(fetch.requests[1].aborted, true);
    assert.equal(localStorage.getItem(TOKEN_KEY), null);
    assert.equal(localStorage.getItem(CACHE_KEY), null);
    assert.equal(TrainingData.loadCache(), null);
    assert.equal(calls, 1);
});

test('a 401 for an old token leaves a newer one alone', async () => {
    const { TrainingData, fetch, localStorage } = page();
    const pending = TrainingData.fetchStatus();
    TrainingData.setToken('n'.repeat(40));
    fetch.requests[0].respond(401, {});
    assert.equal((await pending).reason, 'unauthorized');
    assert.equal(localStorage.getItem(TOKEN_KEY), 'n'.repeat(40));
});

test('forget aborts in-flight requests', async () => {
    const { TrainingData, fetch, localStorage } = page();
    TrainingData.cacheList(LIST);
    const pending = [TrainingData.fetchStatus(), TrainingData.refresh()];
    TrainingData.forget();
    assert.deepEqual(plain(await Promise.all(pending)), [{ ok: false, reason: 'aborted' }, { ok: false, reason: 'aborted' }]);
    assert.ok(fetch.requests.every(r => r.aborted));
    assert.equal(localStorage.getItem(TOKEN_KEY), null);
    assert.equal(localStorage.getItem(CACHE_KEY), null);
    assert.equal(TrainingData.getToken(), null);
});

test('offline and unreachable are told apart', async () => {
    const down = () => { throw new Error('down'); };
    let p = page({ handler: down, online: false });
    assert.deepEqual(plain(await p.TrainingData.fetchStatus()), { ok: false, reason: 'offline' });
    p = page({ handler: down, online: true });
    assert.deepEqual(plain(await p.TrainingData.fetchStatus()), { ok: false, reason: 'unreachable' });
    for (const status of [429, 500, 503, 302]) {
        p = page({ handler: () => ({ status, body: { error: 'x' } }) });
        assert.deepEqual(plain(await p.TrainingData.fetchStatus()), { ok: false, reason: 'unreachable' }, String(status));
    }
    p = page({ handler: () => ({ status: 404, body: { error: 'not_found' } }) });
    assert.deepEqual(plain(await p.TrainingData.fetchSession('h-gone')), { ok: false, reason: 'not_found' });
});

test('a request that takes too long counts as unreachable', async () => {
    const timers = [];
    const localStorage = fakeStorage();
    localStorage.setItem(TOKEN_KEY, TOKEN);
    const fetch = fakeFetch();
    const { TrainingData } = loadPage(['js/training-data.js'], {
        localStorage, fetch,
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout: () => {},
    });
    const read = TrainingData.fetchStatus();
    const sync = TrainingData.refresh();
    assert.deepEqual(timers.map(t => t.ms), [15000, 60000]);
    timers.forEach(t => t.fn());
    assert.deepEqual(plain(await Promise.all([read, sync])), [{ ok: false, reason: 'unreachable' }, { ok: false, reason: 'unreachable' }]);
    assert.equal(localStorage.getItem(TOKEN_KEY), TOKEN, 'a timeout keeps the token');
});

test('bad replies are rejected', async () => {
    const bad = [
        ['list', { ...LIST, sessions: [row({ id: 'x' })] }],
        ['list', { ...LIST, sessions: [row({ start_time: '21/12/2026 18:00' })] }],
        ['list', { ...LIST, sessions: [row({ avg_hr: '120' })] }],
        ['list', { next: null }],
        ['list', { ...LIST, sessions: [row({ local_date: '2026-12-21T00:00' })] }],
        ['list', { ...LIST, sessions: [row({ volume_kg: '3022.5' })] }],
        ['list', { ...LIST, next: 5 }],
        ['list', 'not an object'],
        ['list', null],
        ['detail', { ...DETAIL, exercises: [{ ...DETAIL.exercises[0], sets: 'many' }] }],
        ['detail', { ...DETAIL, exercises: [{ ...DETAIL.exercises[0], compare: { ...DETAIL.exercises[0].compare, first_time: 'no' } }] }],
        ['detail', { ...DETAIL, session: { ...DETAIL.session, notes: 5 } }],
        ['detail', { ...DETAIL, hr: { samples: [[0, '95']], complete: true } }],
        ['detail', { ...DETAIL, activity: { ...DETAIL.activity, zones_s: 'none' } }],
        ['detail', { ...DETAIL, going_in: { ...DETAIL.going_in, night: 'yesterday' } }],
        ['status', { ...STATUS, garmin: { ...STATUS.garmin, last_success: 'today' } }],
        ['status', { ...STATUS, hevy: null }],
        ['sync', { started: 'yes' }],
        ['sync', {}],
    ];
    for (const [kind, body] of bad) {
        const { TrainingData } = page({ handler: ok(body) });
        const call = { list: () => TrainingData.fetchSessions(), detail: () => TrainingData.fetchSession('h-abc-1'), status: () => TrainingData.fetchStatus(), sync: () => TrainingData.refresh() }[kind];
        assert.deepEqual(plain(await call()), { ok: false, reason: 'bad_reply' }, `${kind}: ${JSON.stringify(body).slice(0, 80)}`);
    }
    const { TrainingData } = page({ handler: () => ({ status: 200, body: '{not json' }) });
    assert.deepEqual(plain(await TrainingData.fetchStatus()), { ok: false, reason: 'bad_reply' });
});

test('good replies pass, including empty and missing parts', async () => {
    const good = [
        ['list', LIST],
        ['list', { sessions: [], next: null }],
        ['detail', DETAIL],
        ['detail', { ...DETAIL, activity: null, hr: null, going_in: null, exercises: [{ ...DETAIL.exercises[0], compare: null }] }],
        ['detail', { session: row({ id: 'g-9004', kind: 'activity', title: null, end_time: null }), exercises: [], activity: { ...DETAIL.activity, paired_with: null, end_time: null }, hr: null, going_in: null }],
        ['status', STATUS],
        ['sync', { started: false }],
    ];
    for (const [kind, body] of good) {
        const { TrainingData } = page({ handler: ok(body) });
        const call = { list: () => TrainingData.fetchSessions(), detail: () => TrainingData.fetchSession('h-abc-1'), status: () => TrainingData.fetchStatus(), sync: () => TrainingData.refresh() }[kind];
        const result = await call();
        assert.equal(result.ok, true, `${kind}: ${JSON.stringify(body).slice(0, 80)}`);
        assert.deepEqual(plain(result.data), body);
    }
});

test('unknown fields are ignored', async () => {
    const extra = { ...LIST, added_later: [1, 2], sessions: [row({ new_field: { anything: true } })] };
    const { TrainingData } = page({ handler: ok(extra) });
    const result = await TrainingData.fetchSessions();
    assert.equal(result.ok, true);
    const detail = page({ handler: ok({ ...DETAIL, trends: 'x', exercises: [{ ...DETAIL.exercises[0], extra: 1 }] }) });
    assert.equal((await detail.TrainingData.fetchSession('h-abc-1')).ok, true);
});

test('saved copy round-trips', () => {
    const { TrainingData } = page();
    assert.equal(TrainingData.loadCache(), null);
    TrainingData.cacheList(LIST);
    TrainingData.cacheStatus(STATUS);
    TrainingData.cacheDetail('h-abc-1', DETAIL);
    const cache = plain(TrainingData.loadCache());
    assert.equal(cache.v, 1);
    assert.match(cache.saved_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.ok(Math.abs(Date.parse(cache.saved_at) - Date.now()) < 5000);
    assert.deepEqual(cache.list, LIST);
    assert.deepEqual(cache.status, STATUS);
    assert.deepEqual(cache.details, { 'h-abc-1': { ...DETAIL, hr: null } }, 'heart-rate curves are left out until a page draws them');
    assert.deepEqual(cache.order, ['h-abc-1']);
});

test('saved copy keeps at most 20 details, oldest out first', () => {
    const { TrainingData } = page();
    for (let i = 1; i <= 21; i++) TrainingData.cacheDetail(`h-w${i}`, DETAIL);
    let cache = plain(TrainingData.loadCache());
    assert.equal(cache.order.length, 20);
    assert.equal(cache.order[0], 'h-w2');
    assert.equal(cache.details['h-w1'], undefined);
    assert.equal(Object.keys(cache.details).length, 20);
    // Opening an older one again makes it the newest.
    TrainingData.cacheDetail('h-w2', DETAIL);
    TrainingData.cacheDetail('h-w22', DETAIL);
    cache = plain(TrainingData.loadCache());
    assert.equal(cache.order.at(-2), 'h-w2');
    assert.equal(cache.details['h-w3'], undefined);
    assert.ok(cache.details['h-w2']);
});

test('saved copy survives a full storage', () => {
    const big = { ...DETAIL, hr: null, exercises: Array(12).fill(DETAIL.exercises[0]) };
    const size = JSON.stringify(big).length;
    // Room for the token, the list and about three details.
    const storage = fakeStorage({ quota: TOKEN_KEY.length + TOKEN.length + CACHE_KEY.length + JSON.stringify(LIST).length + 3 * size + 400 });
    const { TrainingData } = page({ storage });
    TrainingData.cacheList(LIST);
    TrainingData.cacheDetail('h-w1', big);
    TrainingData.cacheDetail('h-w2', big);
    TrainingData.cacheDetail('h-w3', big);
    assert.deepEqual(plain(TrainingData.loadCache()).order, ['h-w1', 'h-w2', 'h-w3']);
    // The fourth does not fit: the oldest goes.
    TrainingData.cacheDetail('h-w4', big);
    const cache = plain(TrainingData.loadCache());
    assert.deepEqual(cache.order, ['h-w2', 'h-w3', 'h-w4']);
    assert.deepEqual(Object.keys(cache.details).sort(), ['h-w2', 'h-w3', 'h-w4']);
    assert.deepEqual(cache.list, LIST, 'the list is kept');
    // Something that cannot fit at all leaves the previous copy as it was.
    const before = storage.getItem(CACHE_KEY);
    TrainingData.cacheList({ sessions: Array.from({ length: 5000 }, () => row()), next: null });
    assert.equal(storage.getItem(CACHE_KEY), before);
    assert.equal(storage.getItem(TOKEN_KEY), TOKEN, 'the token is never dropped for space');
});

test('fetchTrends asks for the weekly view and checks the reply', async () => {
    const good = page({ handler: ok(TRENDS) });
    assert.deepEqual(plain(await good.TrainingData.fetchTrends()), { ok: true, data: TRENDS });
    assert.deepEqual(good.fetch.requests.map(r => [r.options.method, r.url]), [['GET', `${WORKER}/trends`]]);
    assert.equal((await page({ handler: ok({ ...TRENDS, lifts: [] }) }).TrainingData.fetchTrends()).ok, true, 'no lifts yet');

    const thisWeek = over => ({ ...TRENDS, week: { ...TRENDS.week, this: WEEK(over) } });
    const without = key => {
        const week = WEEK();
        delete week[key];
        return { ...TRENDS, week: { ...TRENDS.week, this: week } };
    };
    const bad = [
        thisWeek({ from: '28/12/2026' }), thisWeek({ to: null }), thisWeek({ until: '15:00' }), thisWeek({ sessions: null }),
        thisWeek({ sleep_s: '25500' }), thisWeek({ weigh_ins: null }), without('hrv_ms'), without('compare'),
        thisWeek({ compare: [{ ...TRENDS.week.this.compare[0], first_time: 1 }] }),
        thisWeek({ compare: [{ ...TRENDS.week.this.compare[0], template_id: 5 }] }),
        { ...TRENDS, week: { this: WEEK() } }, { week: TRENDS.week }, { lifts: TRENDS.lifts },
        { ...TRENDS, lifts: [{ ...LIFT, date: 'Tuesday' }] }, { ...TRENDS, lifts: [{ ...LIFT, weight_kg: '102.5' }] },
        { ...TRENDS, lifts: [{ ...LIFT, title: {} }] }, null, [],
    ];
    for (const body of bad) {
        assert.deepEqual(plain(await page({ handler: ok(body) }).TrainingData.fetchTrends()), { ok: false, reason: 'bad_reply' }, JSON.stringify(body)?.slice(0, 200));
    }
});

test('trends keep their own saved time', () => {
    const { TrainingData, localStorage } = page();
    const OLD = '2026-12-01T08:00:00.000Z';
    const age = over => localStorage.setItem(CACHE_KEY, JSON.stringify({ ...JSON.parse(localStorage.getItem(CACHE_KEY)), ...over }));
    const recent = iso => Math.abs(Date.parse(iso) - Date.now()) < 5000;
    TrainingData.cacheList(LIST);
    age({ saved_at: OLD });
    TrainingData.cacheTrends(TRENDS);
    let cache = plain(TrainingData.loadCache());
    assert.deepEqual(cache.trends, TRENDS);
    assert.ok(recent(cache.trends_saved_at));
    assert.equal(cache.saved_at, OLD, 'saving trends does not make old sessions look new');

    age({ trends_saved_at: OLD });
    for (const saveOther of [() => TrainingData.cacheList(LIST), () => TrainingData.cacheStatus(STATUS), () => TrainingData.cacheDetail('h-abc-1', DETAIL)]) {
        age({ saved_at: OLD });
        saveOther();
        cache = plain(TrainingData.loadCache());
        assert.equal(cache.trends_saved_at, OLD, 'saving sessions does not make old trends look new');
        assert.equal(cache.saved_at, OLD, 'one part saved does not make the rest look new');
        assert.deepEqual(cache.trends, TRENDS);
    }
    TrainingData.markRead();
    cache = plain(TrainingData.loadCache());
    assert.ok(recent(cache.saved_at), 'everything was read');
    assert.equal(cache.trends_saved_at, OLD);
});

test('a saved copy from before trends still loads, and damaged trends do not', () => {
    const old = { v: 1, saved_at: '2026-12-30T00:00:00.000Z', list: LIST, status: STATUS, details: {}, order: [] };
    const load = copy => {
        const storage = fakeStorage();
        storage.setItem(CACHE_KEY, JSON.stringify(copy));
        return page({ storage }).TrainingData.loadCache();
    };
    assert.deepEqual(plain(load(old)), old);
    assert.ok(load({ ...old, trends: TRENDS, trends_saved_at: old.saved_at }));
    assert.equal(load({ ...old, trends: { lifts: [] }, trends_saved_at: old.saved_at }), null);
    assert.equal(load({ ...old, trends: TRENDS }), null, 'trends without their date');
});

test('unreadable saved copy is ignored', () => {
    for (const raw of ['{not json', JSON.stringify({ v: 2, saved_at: '2026-12-30T00:00:00.000Z', list: null, status: null, details: {}, order: [] }),
        JSON.stringify({ v: 1, saved_at: '2026-12-30T00:00:00.000Z', list: null, status: null, details: 5, order: [] }),
        JSON.stringify({ v: 1, saved_at: '2026-12-30T00:00:00.000Z', list: { next: null }, status: null, details: {}, order: [] }),
        JSON.stringify({ v: 1, saved_at: 'soon', list: null, status: null, details: {}, order: [] }),
        JSON.stringify({ v: 1, saved_at: '2026-12-30T00:00:00.000Z', list: null, status: null, details: {}, order: 'h-a' }),
        'null', '[]']) {
        const storage = fakeStorage();
        storage.setItem(CACHE_KEY, raw);
        const { TrainingData } = page({ storage });
        assert.equal(TrainingData.loadCache(), null, raw);
        // Writing over an unreadable copy starts afresh.
        TrainingData.cacheStatus(STATUS);
        assert.deepEqual(plain(TrainingData.loadCache().status), STATUS);
    }
});

test('a storage that refuses access does not break the page', async () => {
    const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
    const { TrainingData } = loadPage(['js/training-data.js'], { localStorage: broken, fetch: fakeFetch() });
    assert.equal(TrainingData.getToken(), null);
    assert.equal(TrainingData.setToken(TOKEN), false);
    assert.equal(TrainingData.loadCache(), null);
    TrainingData.cacheStatus(STATUS);
    TrainingData.forget();
    assert.deepEqual(plain(await TrainingData.fetchStatus()), { ok: false, reason: 'no_token' });
});

test('exportAll never sees training keys', () => {
    const localStorage = fakeStorage();
    const { TrainingData, Storage } = loadPage(['js/storage.js', 'js/training-data.js'], { localStorage, fetch: fakeFetch() });
    assert.equal(TrainingData.setToken(TOKEN), true);
    TrainingData.cacheList(LIST);
    TrainingData.cacheDetail('h-abc-1', DETAIL);
    const exported = JSON.stringify(Storage.exportAll());
    for (const secret of [TOKEN_KEY, CACHE_KEY, TOKEN, 'Monday Session']) assert.ok(!exported.includes(secret), secret);
    // And importing a blob that carries them never writes them.
    Storage.importAll({ [TOKEN_KEY]: 'evil'.repeat(10), [CACHE_KEY]: '{}', habits: [] });
    assert.equal(localStorage.getItem(TOKEN_KEY), TOKEN);
});

test('the Worker address appears once and the module touches nothing else', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(new URL('../../../js/training-data.js', import.meta.url), 'utf8');
    assert.equal(source.split(`const WORKER = '${WORKER}';`).length, 2);
    assert.equal(source.split(WORKER).length, 2);
    assert.ok(!/innerHTML|location\.|document\.|eval\(|new Function/.test(source));
    assert.match(source, /^'use strict';|^\s*'use strict';/m);
});

test('marking a full read never creates a saved copy', () => {
    const { TrainingData, localStorage } = page();
    TrainingData.markRead();
    assert.equal(localStorage.getItem(CACHE_KEY), null);
});

test('nothing is saved once the token is gone', () => {
    const { TrainingData, localStorage } = page();
    assert.ok(TrainingData.getToken());
    TrainingData.forget();
    TrainingData.cacheList(LIST);
    TrainingData.cacheStatus(STATUS);
    TrainingData.cacheDetail('h-abc-1', DETAIL);
    TrainingData.cacheTrends(TRENDS);
    assert.equal(localStorage.getItem(CACHE_KEY), null);
});
