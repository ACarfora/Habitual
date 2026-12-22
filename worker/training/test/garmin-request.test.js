// Talking to Garmin: the token call, data calls, and what each reply turns into. fetch is
// replaced for each test, so nothing leaves the machine. Bodies carry a LEAK marker that must
// never appear in an error.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { HOST, OverBudget, getToken, paths, request } from '../src/garmin.js';

const realFetch = globalThis.fetch;
const realTimeout = AbortSignal.timeout;
afterEach(() => { globalThis.fetch = realFetch; AbortSignal.timeout = realTimeout; });

const KEY = 'test-garmin-key';
const TOKEN = 'eyJhbGciOiJub25lIn0.eyJMRUFLIjoiTEVBSyJ9.c2lnLUxFQUs';
const LATER = () => Date.now() + 60_000;

// Replaces fetch with one that answers from `reply(url, init)` and records every call.
function fakeFetch(reply) {
    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
        calls.push({ url: String(url), init });
        return reply(String(url), init);
    };
    return calls;
}
const answer = (status, body = '', headers = {}) => () => new Response(status === 204 || status === 304 ? null : body, { status, headers });

async function failure(promise) {
    try {
        await promise;
    } catch (error) {
        assert.equal(JSON.stringify({ m: error.message, c: error.code, s: String(error.stack) }).includes('LEAK'), false, 'upstream text in an error');
        return { code: error.code, stops: error.stopsRun };
    }
    assert.fail('expected a failure');
}

test('the token call POSTs the key to the one token address and returns the token', async () => {
    const calls = fakeFetch(answer(200, `  ${TOKEN}\n`, { 'Content-Type': 'text/plain' }));
    assert.equal(await getToken(KEY, LATER()), TOKEN);
    assert.equal(calls.length, 1);
    const [{ url, init }] = calls;
    assert.equal(url, `${HOST}/personalapitoken-service/personal-api/personal-api-key/token`);
    assert.equal(init.method, 'POST');
    assert.equal(new Headers(init.headers).get('Authorization'), `ApiKey ${KEY}`);
    assert.equal(init.redirect, 'manual');
    assert.ok(init.signal instanceof AbortSignal);
});

test('no key, no call', async () => {
    const calls = fakeFetch(answer(200, TOKEN));
    for (const key of ['', undefined, null]) {
        assert.deepEqual(await failure(getToken(key, LATER())), { code: 'garmin_key_missing', stops: true });
    }
    assert.equal(calls.length, 0);
});

test('a token reply of the wrong shape is refused and never used', async () => {
    const long = `${'a'.repeat(2000)}.${'b'.repeat(2000)}.${'c'.repeat(100)}`; // 4102 characters, a valid pattern
    for (const body of ['LEAK not a token', '{"access_token":"LEAK.a.b"}', 'a.b', 'a.b.c', 'abcdef.ghijkl.mnopq', long, `${TOKEN}.extra`, 'x'.repeat(5000), '', `${TOKEN} LEAK`]) {
        fakeFetch(answer(200, body));
        assert.deepEqual(await failure(getToken(KEY, LATER())), { code: 'garmin_bad_response', stops: true }, body.slice(0, 30));
    }
});

test('a refused key is "key rejected"; every other failure of the token call stops the run', async () => {
    const cases = [
        [401, 'garmin_key_rejected'], [403, 'garmin_key_rejected'], [429, 'garmin_rate_limited'],
        [500, 'garmin_unavailable'], [503, 'garmin_unavailable'], [204, 'garmin_bad_response'], [404, 'garmin_bad_response'],
        [400, 'garmin_bad_response'], [302, 'garmin_bad_response'],
    ];
    for (const [status, code] of cases) {
        fakeFetch(answer(status, 'LEAK', status === 302 ? { Location: 'https://example.invalid/LEAK' } : {}));
        assert.deepEqual(await failure(getToken(KEY, LATER())), { code, stops: true }, String(status));
    }
    globalThis.fetch = async () => { throw new TypeError('LEAK network'); };
    assert.deepEqual(await failure(getToken(KEY, LATER())), { code: 'garmin_unavailable', stops: true });
});

test('a data call is a GET with the token, JSON accepted, redirects not followed', async () => {
    const calls = fakeFetch(answer(200, '[{"a":1}]'));
    const out = await request(TOKEN, paths.activities(20, 20), { deadline: LATER() });
    assert.deepEqual(out.data, [{ a: 1 }]);
    assert.equal(out.bytes, 9);
    const [{ url, init }] = calls;
    assert.equal(url, `${HOST}/activitylist-service/activities/search/activities?start=20&limit=20`);
    assert.equal(init.method ?? 'GET', 'GET');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('Authorization'), `Bearer ${TOKEN}`);
    assert.equal(headers.get('Accept'), 'application/json');
    assert.equal(JSON.stringify(init).includes(KEY), false, 'the API key goes only to the token call');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.body, undefined);
});

test('every data address is built from fixed paths and checked dates', () => {
    assert.equal(paths.heartRate('2026-12-01'), '/wellness-service/wellness/dailyHeartRate?date=2026-12-01');
    assert.equal(paths.summary('2026-12-01'), '/usersummary-service/usersummary/daily?calendarDate=2026-12-01');
    assert.equal(paths.sleep('2026-11-24', '2026-12-22'), '/sleep-service/sleep/dailySleepSummariesByDate?startDate=2026-11-24&endDate=2026-12-22');
    assert.equal(paths.hrv('2026-11-24', '2026-12-22'), '/hrv-service/hrv/daily/2026-11-24/2026-12-22');
    assert.equal(paths.weights('2026-09-24', '2026-12-22'), '/weight-service/weight/range/2026-09-24/2026-12-22');
    for (const bad of ['2026-12-01/../../x', '2026-12-01&x=1', '2026-02-30', '', null, '2026-12-1']) {
        assert.throws(() => paths.heartRate(bad), String(bad));
        assert.throws(() => paths.hrv(bad, '2026-12-22'), String(bad));
        assert.throws(() => paths.weights('2026-12-01', bad), String(bad));
    }
    for (const bad of [-1, 1.5, '20', NaN, Number.MAX_SAFE_INTEGER + 2]) {
        assert.equal(codeOf(() => paths.activities(bad, 20)), 'garmin_history_stuck', String(bad));
    }
    assert.throws(() => paths.activities(0, 0));
    assert.throws(() => paths.activities(0, 21));
});

const codeOf = fn => { try { fn(); } catch (error) { return error.code; } return null; };

test('each data reply status has a fixed outcome', async () => {
    const cases = [
        [401, 'garmin_access_denied', true], [403, 'garmin_access_denied', true], [429, 'garmin_rate_limited', true],
        [500, 'garmin_unavailable', true], [502, 'garmin_unavailable', true],
        [301, 'garmin_bad_response', true], [302, 'garmin_bad_response', true], [307, 'garmin_bad_response', true],
        [404, 'garmin_bad_response', false], [400, 'garmin_bad_response', false], [410, 'garmin_bad_response', false],
        [204, 'garmin_bad_response', false], [202, 'garmin_bad_response', false],
    ];
    for (const [status, code, stops] of cases) {
        fakeFetch(answer(status, '{"LEAK":1}', status >= 300 && status < 400 ? { Location: 'https://example.invalid/LEAK' } : {}));
        assert.deepEqual(await failure(request(TOKEN, paths.summary('2026-12-01'), { deadline: LATER() })), { code, stops }, String(status));
    }
});

test('a 204 means "no data" only where Garmin uses it (HRV)', async () => {
    fakeFetch(answer(204));
    assert.deepEqual(await request(TOKEN, paths.hrv('2026-12-01', '2026-12-07'), { deadline: LATER(), emptyOk: true }), { data: null, bytes: 0 });
});

test('a reply that is not JSON is a bad reply for that step, without the parser\'s message', async () => {
    for (const body of ['LEAK <html>', '{"LEAK": ', '']) {
        fakeFetch(answer(200, body));
        assert.deepEqual(await failure(request(TOKEN, paths.summary('2026-12-01'), { deadline: LATER() })), { code: 'garmin_bad_response', stops: false });
    }
});

test('a reply over 300 KB is not parsed, whether or not it says its size', async () => {
    const big = JSON.stringify({ LEAK: 'x'.repeat(300 * 1024) });
    fakeFetch(answer(200, big));
    assert.deepEqual(await failure(request(TOKEN, paths.heartRate('2026-12-01'), { deadline: LATER() })), { code: 'garmin_bad_response', stops: false });

    let read = false;
    globalThis.fetch = async () => {
        const body = new ReadableStream({ pull() { read = true; } }, { highWaterMark: 0 });
        return new Response(body, { status: 200, headers: { 'Content-Length': String(400 * 1024) } });
    };
    assert.deepEqual(await failure(request(TOKEN, paths.heartRate('2026-12-01'), { deadline: LATER() })), { code: 'garmin_bad_response', stops: false });
    assert.equal(read, false, 'the body was read despite its stated size');
});

test('tokens at the length limits are accepted', async () => {
    for (const token of ['abcdef.ghijkl.mnopqr', `${'a'.repeat(2000)}.${'b'.repeat(2000)}.${'c'.repeat(94)}`]) {
        fakeFetch(answer(200, token));
        assert.equal(await getToken(KEY, LATER()), token);
    }
});

test('a reply just under 300 KB is read and parsed', async () => {
    const body = JSON.stringify({ v: 'x'.repeat(300 * 1024 - 20) });
    assert.ok(body.length <= 300 * 1024 && body.length > 299 * 1024);
    fakeFetch(answer(200, body));
    const out = await request(TOKEN, paths.heartRate('2026-12-01'), { deadline: LATER() });
    assert.equal(out.bytes, body.length);
});

test('a reply larger than the bytes the run has left is not parsed, and is not an error', async () => {
    let parsed = false;
    const realParse = JSON.parse;
    JSON.parse = (...args) => { parsed = true; return realParse(...args); };
    try {
        fakeFetch(answer(200, JSON.stringify({ v: 'x'.repeat(50 * 1024) })));
        await assert.rejects(request(TOKEN, paths.heartRate('2026-12-01'), { deadline: LATER(), maxBytes: 40 * 1024 }), OverBudget);
        assert.equal(parsed, false);
        fakeFetch(answer(200, '{}', { 'Content-Length': String(60 * 1024) }));
        await assert.rejects(request(TOKEN, paths.heartRate('2026-12-01'), { deadline: LATER(), maxBytes: 40 * 1024 }), OverBudget);
    } finally {
        JSON.parse = realParse;
    }
    fakeFetch(answer(200, '{"a":1}'));
    assert.deepEqual((await request(TOKEN, paths.summary('2026-12-01'), { deadline: LATER(), maxBytes: 7 })).data, { a: 1 }, 'exactly the bytes left');
    fakeFetch(answer(200, JSON.stringify({ v: 'x'.repeat(301 * 1024) })));
    assert.deepEqual(await failure(request(TOKEN, paths.heartRate('2026-12-01'), { deadline: LATER(), maxBytes: 400 * 1024 })),
        { code: 'garmin_bad_response', stops: false }, 'the 300 KB limit still applies when more is left');
});

test('timeouts are 10 s at most, shorten towards the deadline plus 5 s, and never fall below 1 s', async () => {
    const seen = [];
    AbortSignal.timeout = ms => { seen.push(ms); return realTimeout.call(AbortSignal, ms); };
    fakeFetch(answer(200, TOKEN));
    const now = Date.now();
    await getToken(KEY, now + 60_000);
    await getToken(KEY, now + 1_000);
    fakeFetch(answer(200, '{}'));
    await request(TOKEN, paths.summary('2026-12-01'), { deadline: now + 60_000 });
    await request(TOKEN, paths.summary('2026-12-01'), { deadline: now + 2_000 });
    await request(TOKEN, paths.summary('2026-12-01'), { deadline: now - 60_000 });
    assert.equal(seen.length, 5);
    assert.equal(seen[0], 10_000);
    assert.ok(seen[1] > 5_000 && seen[1] <= 6_000, String(seen[1]));
    assert.equal(seen[2], 10_000);
    assert.ok(seen[3] > 6_000 && seen[3] <= 7_000, String(seen[3]));
    assert.equal(seen[4], 1_000);
});

test('a network failure or timeout stops the run as "unavailable"', async () => {
    globalThis.fetch = async () => { throw new TypeError('LEAK fetch failed'); };
    assert.deepEqual(await failure(request(TOKEN, paths.summary('2026-12-01'), { deadline: LATER() })), { code: 'garmin_unavailable', stops: true });
    globalThis.fetch = async () => { throw new DOMException('LEAK', 'TimeoutError'); };
    assert.deepEqual(await failure(request(TOKEN, paths.summary('2026-12-01'), { deadline: LATER() })), { code: 'garmin_unavailable', stops: true });
    globalThis.fetch = async () => new Response(new ReadableStream({ pull() { throw new TypeError('LEAK body cut'); } }), { status: 200 });
    assert.deepEqual(await failure(request(TOKEN, paths.summary('2026-12-01'), { deadline: LATER() })), { code: 'garmin_unavailable', stops: true });
});

