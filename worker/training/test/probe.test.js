import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describeShape, askHidden, failureMessage, main, londonToday, addDays, weightUnit, mentionsDate, hasDateBefore } from '../scripts/garmin-probe.mjs';

// Invented values, each with a marker that must never appear in the output.
const payload = {
    activityName: 'SECRET-NAME Push Day',
    averageHR: 131.7777,
    maxHR: 177,
    startTimeGMT: '2026-12-01 18:00:13',
    startTimeLocal: '2026-12-01T18:00:13.0',
    calendarDate: '2026-12-01',
    stamped: '2026-12-01T18:00:13Z',
    offsetTime: '2026-12-01T18:00:13+01:00',
    ownerDisplayName: 'SECRET-PERSON',
    locationName: 'SECRET-PLACE',
    empty: null,
    flags: [true, false],
    activityType: { typeKey: 'SECRET-TYPE', typeId: 13 },
    heartRateValues: [[1797000000123, 141], [1797000000456, null]],
    heartRateValueDescriptors: [{ key: 'timestamp', index: 0 }, { key: 'heartrate', index: 1 }],
    byDate: { '2026-12-01': { score: 81 }, '2026-12-02': { score: 79 } },
    byId: { 123456789: 'SECRET-ID-VALUE' },
    deep: { a: { b: { c: { d: { e: { f: { g: 'SECRET-DEEP' } } } } } } },
    list: [{ sleepScore: 88, note: 'SECRET-NOTE' }, { sleepScore: null, extra: 4.5 }],
};

const text = describeShape(payload).join('\n');

test('no value from the data appears in the output', () => {
    for (const secret of ['SECRET', '131.7', '177', '18:00', '1797000000', '141', '81', '79', '123456789', '88', '4.5', '13']) {
        assert.ok(!text.includes(secret), `"${secret}" leaked:\n${text}`);
    }
});

test('field names and types are shown, merged across list items', () => {
    assert.match(text, /averageHR: decimal/);
    assert.match(text, /maxHR: number/);
    assert.match(text, /empty: null/);
    assert.match(text, /flags: list \(a few\) of true\/false/);
    assert.match(text, /activityType:\n\s+typeKey: text\n\s+typeId: number/);
    assert.match(text, /list: list \(a few\) of\n\s+sleepScore: number \| null\n\s+note: text \(in some\)\n\s+extra: decimal \(in some\)/);
});

test('date and time formats are described, without the dates themselves', () => {
    assert.match(text, /startTimeGMT: date-time with no time zone \(YYYY-MM-DD hh:mm:ss\)/);
    assert.match(text, /startTimeLocal: date-time with no time zone \(YYYY-MM-DDThh:mm:ss\.s\)/);
    assert.match(text, /calendarDate: date \(YYYY-MM-DD\)/);
    assert.match(text, /stamped: date-time in UTC/);
    assert.match(text, /offsetTime: date-time with an offset/);
    assert.match(text, /heartRateValues: list \(a few\) of \[number, number \| null\]/);
});

test('label lists Garmin uses to explain sample columns are shown, since they are names', () => {
    assert.match(text, /heartRateValueDescriptors: columns timestamp, heartrate/);
});

test('keys that are really values (dates, IDs) are hidden', () => {
    assert.match(text, /byDate: keyed by date \(a few\) of\n\s+score: number/);
    assert.match(text, /byId: keyed by number \(one\) of text/);
});

test('very deep data is cut off rather than printed', () => {
    assert.match(text, /\(deeper levels not shown\)/);
});

const KEY = 'SECRET-KEY-abc123';
const CLAIMS = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 86_400, sub: 'SECRET-USER' })).toString('base64url');
const TOKEN = `eyJhbGciOiJIUzI1NiJ9.${CLAIMS}.SECRET-SIGNATURE`;

// Runs the whole probe against a fake Garmin. Replies can be swapped per test.
async function fakeRun(replies = {}, options) {
    const seen = [];
    const printed = [];
    const realFetch = globalThis.fetch;
    const realLog = console.log;
    globalThis.fetch = async (url, init) => {
        seen.push({ url: String(url), method: init.method, auth: init.headers.Authorization, redirect: init.redirect });
        const path = new URL(url).pathname;
        const routed = replies.route?.(new URL(url));
        if (routed) return routed;
        if (path.endsWith('/token')) return replies.token?.() ?? new Response(TOKEN, { headers: { 'content-type': 'text/plain' } });
        if (path.includes('activitylist')) return replies.activities?.() ?? Response.json([{ ...payload, activityId: 987654321, activityType: { typeKey: 'strength_training' } }]);
        if (path.includes('/hrv-service/')) return new Response(null, { status: 204 });
        if (path.includes('weight')) return new Response('SECRET-ERROR-TEXT', { status: 500 });
        return Response.json(payload);
    };
    console.log = (...args) => printed.push(args.join(' '));
    try {
        await main(KEY, undefined, options);
    } finally {
        globalThis.fetch = realFetch;
        console.log = realLog;
    }
    return { seen, output: printed.join('\n') };
}

test('a whole run against a fake Garmin prints no value, key or token', async () => {
    const { seen, output } = await fakeRun();
    for (const secret of ['SECRET', 'abc123', 'eyJ', '987654321', '131.7', '1797000000']) {
        assert.ok(!output.includes(secret), `"${secret}" leaked`);
    }
    assert.match(output, /a JWT\. Claim names: exp, sub/);
    assert.match(output, /lasts about 2[34] hours/);
    assert.match(output, /no data for these dates/);
    assert.match(output, /reply 500, .*\n\s+\(the reply itself is not shown\)/);
    assert.ok(seen.every(c => c.url.startsWith('https://personal.connectapi.garmin.com/')), 'only Garmin is contacted');
    assert.ok(seen.every(c => c.redirect === 'manual'), 'redirects are never followed');
    assert.deepEqual(seen.map(c => c.method), ['POST', ...Array(10).fill('GET')]);
    assert.equal(seen[0].auth, `ApiKey ${KEY}`);
    assert.ok(seen.slice(1).every(c => c.auth === `Bearer ${TOKEN}`));
});

// ---------------------------------------------------------------------------------------------
// Findings from the independent review. Each of these leaked before the fix.

test('keys that look like names but are really data are hidden', () => {
    const out = describeShape({
        Jane: 1, SECRET_123: 2, deadbeef: 3, user_98765: 4,
        BENCH_PRESS: { reps: 5 }, Nike_Pegasus_40: { km: 1 },
        normalField: 1, hrTimeInZone_1: 2, vo2MaxValue: 3, client_id: 4,
    }).join('\n');
    for (const secret of ['Jane', 'SECRET', 'deadbeef', '98765', 'BENCH', 'Nike', 'Pegasus']) {
        assert.ok(!out.includes(secret), `"${secret}" leaked:\n${out}`);
    }
    assert.match(out, /normalField: number/);
    assert.match(out, /hrTimeInZone_1: number/);
    assert.match(out, /vo2MaxValue: number/);
    assert.match(out, /client_id: number/);
});

test('an object keyed only by capitalised names is treated as keyed by values', () => {
    const out = describeShape({ sets: { BENCH_PRESS: { reps: 5 }, DEADLIFT: { reps: 3 } } }).join('\n');
    assert.ok(!/BENCH|DEADLIFT/.test(out), out);
    assert.match(out, /sets: keyed by value \(a few\) of\n\s+reps: number/);
});

test('a list of {key, value} pairs is not mistaken for column labels', () => {
    const out = describeShape([{ key: 'JaneDoe', value: 72 }, { key: 'homeGym', value: 1 }]).join('\n');
    assert.ok(!/Jane|homeGym|columns/.test(out), out);
    assert.match(out, /key: text/);
});

test('column labels need exactly key and index, with indexes 0 to n-1', () => {
    const out = describeShape({ odd: [{ key: 'bravo', index: 77 }, { key: 'alpha', index: 12 }] }).join('\n');
    assert.ok(!/columns|bravo|alpha/.test(out), out);
});

test('list and key counts are shown as rough sizes, not exact numbers', () => {
    const out = describeShape({ weighIns: [{ w: 80.1 }, { w: 80.4 }, { w: 79.9 }], one: [1], many: Array(150).fill(1) }).join('\n');
    assert.match(out, /weighIns: list \(a few\) of/);
    assert.match(out, /one: list \(one\) of number/);
    assert.match(out, /many: list \(hundreds or more\) of number/);
    assert.ok(!/\b(3|150)\b/.test(out), out);
});

// A fake terminal: records what is written and when typing is hidden.
function fakeTerminal() {
    const log = [];
    const stdin = new EventEmitter();
    Object.assign(stdin, {
        isTTY: true,
        setRawMode: on => log.push(`raw ${on}`),
        setEncoding: () => {},
        resume: () => { log.push('resume'); stdin.onResume?.(); },
        pause: () => {},
    });
    const stdout = { isTTY: true, write: text => log.push(`out ${text}`) };
    const proc = new EventEmitter();
    const exits = [];
    const exit = code => { log.push(`exit ${code}`); exits.push(code); };
    return {
        stdin, stdout, proc, exit, exits, log,
        io: settle => ({ stdin, stdout, proc, exit, settleMs: 20, quietMs: 60, ...settle }),
        written: () => log.filter(l => l.startsWith('out ')).join(''),
        rawNow: () => log.filter(l => l.startsWith('raw ')).at(-1) === 'raw true',
    };
}

test('typing is hidden before the prompt is shown, and the key is never written back', async () => {
    const term = fakeTerminal();
    const asked = askHidden('Key: ', term.io());
    setTimeout(() => term.stdin.emit('data', 'SECRET-KEY\r'), 60);
    const { key, release } = await asked;
    release();
    assert.equal(key, 'SECRET-KEY');
    assert.ok(term.log.indexOf('raw true') < term.log.indexOf('out Key: '), term.log.join('\n'));
    assert.ok(!term.written().includes('SECRET'));
});

test('a key pasted before the prompt is refused and the screen is cleared', async () => {
    const term = fakeTerminal();
    term.stdin.onResume = () => setImmediate(() => term.stdin.emit('data', 'SECRET-KEY\r'));
    await assert.rejects(askHidden('Key: ', term.io()), { name: 'TypedEarly' });
    assert.ok(term.written().includes('\x1b[3J'), 'scrollback is cleared');
    assert.ok(!term.written().includes('Key: '), 'the prompt is not shown');
    assert.ok(!term.written().includes('SECRET'));
    assert.ok(term.log.includes('raw false'), 'the terminal is put back');
});

test('every failure has a fixed message that never quotes the error', () => {
    const leaky = name => Object.assign(new Error('SECRET-UPSTREAM Bearer abc'), { name });
    for (const name of ['TimeoutError', 'TypeError', 'TypedEarly', 'NotTerminal', 'NoKey', 'Cancelled', 'Error', 'SyntaxError']) {
        const message = failureMessage(leaky(name));
        assert.ok(message && !/SECRET|Bearer/.test(message), `${name}: ${message}`);
    }
    assert.match(failureMessage(leaky('TypedEarly')), /before the prompt/);
    assert.match(failureMessage(undefined), /unexpected problem/);
});

test('the token reply type and sizes are described, never quoted', async () => {
    const claims = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 86_400, sub: 'x', Jane_Doe: 1 })).toString('base64url');
    const { output } = await fakeRun({
        token: () => new Response(`eyJhbGciOiJIUzI1NiJ9.${claims}.sig`, { headers: { 'content-type': 'text/plain; user=SECRET-CT' } }),
    });
    assert.ok(!/SECRET|Jane|bytes/.test(output), output);
    assert.match(output, /reply 200, plain text, under 1 KB, \d+ ms/);
    assert.match(output, /a JWT\. Claim names: exp, sub \(and 1 hidden\)/);
});

test('an activity date that is not a plain date is not sent to Garmin', async () => {
    const { seen } = await fakeRun({
        activities: () => Response.json([{ activityId: '12&x=SECRET', startTimeLocal: '2026&x=SECRET-DATE' }]),
    });
    assert.ok(seen.every(c => !c.url.includes('SECRET')), seen.map(c => c.url).join('\n'));
    assert.ok(seen.every(c => !c.url.includes('/activity-service/activity/')), 'a non-numeric activity ID is not used');
});

// ---------------------------------------------------------------------------------------------
// Findings from the second review.

test('a key typed across the end of the early window is all swallowed before the terminal is restored', async () => {
    const term = fakeTerminal();
    term.stdin.onResume = () => {
        setImmediate(() => term.stdin.emit('data', 'SECRET-'));
        setTimeout(() => { term.log.push('tail sent'); term.stdin.emit('data', 'TAIL\r'); }, 45);
    };
    await assert.rejects(askHidden('Key: ', term.io()), { name: 'TypedEarly' });
    assert.ok(term.log.includes('tail sent'), 'it waits for typing to stop before giving up');
    assert.ok(term.log.indexOf('raw false') > term.log.indexOf('tail sent'), term.log.join('\n'));
    assert.ok(term.log.indexOf(`out ${'\x1b[2J\x1b[3J\x1b[H'}`) > term.log.indexOf('tail sent'), 'cleared after the last of it');
    assert.equal(term.stdin.listenerCount('data'), 0);
});

test('Ctrl+C before the prompt cancels without claiming the key was shown', async () => {
    const term = fakeTerminal();
    term.stdin.onResume = () => setImmediate(() => term.stdin.emit('data', '\u0003'));
    await assert.rejects(askHidden('Key: ', term.io()), { name: 'Cancelled' });
    assert.ok(!term.written().includes('\x1b[3J'));
    assert.ok(term.log.includes('raw false'));
    assert.match(failureMessage({ name: 'Cancelled' }), /cancelled/);
});

test('typing stays hidden after Enter until the run releases the terminal', async () => {
    const term = fakeTerminal();
    const asked = askHidden('Key: ', term.io());
    setTimeout(() => term.stdin.emit('data', 'KEY\r'), 40);
    const { release } = await asked;
    term.stdin.emit('data', 'PASTED-AGAIN');
    assert.ok(term.rawNow(), 'typing is still hidden while Garmin is being asked');
    assert.ok(!term.written().includes('PASTED'));
    release();
    assert.ok(!term.rawNow(), 'the terminal is put back at the end');
    assert.equal(term.stdin.listenerCount('data'), 0);
    release();
    assert.equal(term.log.filter(l => l === 'raw false').length, 1, 'releasing twice is harmless');
});

test('Ctrl+C during the run puts the terminal back and stops', async () => {
    const term = fakeTerminal();
    const asked = askHidden('Key: ', term.io());
    setTimeout(() => term.stdin.emit('data', 'KEY\r'), 40);
    await asked;
    term.stdin.emit('data', '\u0003');
    assert.ok(!term.rawNow());
    assert.deepEqual(term.exits, [130]);
});

test('a hang-up or quit signal while typing puts the terminal back', async () => {
    for (const [signal, code] of [['SIGHUP', 129], ['SIGQUIT', 131], ['SIGTERM', 143]]) {
        const term = fakeTerminal();
        const asked = askHidden('Key: ', term.io());
        await new Promise(r => setTimeout(r, 40));
        term.proc.emit(signal);
        assert.ok(!term.rawNow(), signal);
        assert.deepEqual(term.exits, [code], signal);
        asked.catch(() => {});
    }
});

test('the terminal is put back if the process exits for any other reason', async () => {
    const term = fakeTerminal();
    askHidden('Key: ', term.io());
    await new Promise(r => setTimeout(r, 40));
    term.proc.emit('exit');
    assert.ok(!term.rawNow());
});

test('output that is not going to the terminal is refused before anything is typed', async () => {
    const term = fakeTerminal();
    term.stdout.isTTY = false;
    await assert.rejects(askHidden('Key: ', term.io()), { name: 'NotTerminal' });
    assert.ok(!term.log.some(l => l.startsWith('raw ')));
    assert.match(failureMessage({ name: 'NotTerminal' }), /without redirecting/);
});

test('paste markers, backspaces and arrow keys are not part of the key', async () => {
    const term = fakeTerminal();
    const asked = askHidden('Key: ', term.io());
    setTimeout(() => term.stdin.emit('data', '\x1b[200~KEYX\b\x1b[201~\x1b[D\x1bOC\t \r'), 40);
    const { key, release } = await asked;
    release();
    assert.equal(key, 'KEY');
});

test('numbers are shown as number or decimal, since Garmin may send 121.0', () => {
    const out = describeShape(JSON.parse('{"averageHR": 121.0, "bmi": 24.2}')).join('\n');
    assert.match(out, /averageHR: number$/m);
    assert.match(out, /bmi: decimal$/m);
});

test('mixed-case hex IDs used as keys are hidden', () => {
    const out = describeShape({ deadBEEF12ab: 1, aB3dE5fA7c: 2, calories: 3 }).join('\n');
    assert.ok(!/deadBEEF|aB3dE5/.test(out), out);
    assert.match(out, /calories: number/);
});

test('rows of different or large widths are shown as lists of lists, not counted cell by cell', () => {
    const out = describeShape({ s: [[1, 2, 3], Array(13).fill(4)], w: [Array(9).fill(1), Array(9).fill(2)] }).join('\n');
    assert.match(out, /s: list \(a few\) of\n\s+list \(tens\) of number/);
    assert.match(out, /w: list \(a few\) of\n\s+list \(a few\) of number/);
    assert.ok(!/number, number/.test(out), out);
});

test('a list mixing values, objects and lists mentions all of them', () => {
    const out = describeShape({ m: [1, 'x', null, { a: 1 }, [2, 3]] }).join('\n');
    assert.match(out, /m: list \(a few\) of \(some items are number \| text \| null\)\n\s+a: number/);
    assert.match(out, /\(some items are lists\) list \(a few\) of number/);
});

test('nested keyed objects keep their indentation', () => {
    const out = describeShape({ k: { '2026-12-01': { 123456: { Jane: 5 } } } }).join('\n');
    assert.equal(out, 'k: keyed by date (one) of\n  keyed by number (one) of\n    keyed by value (one) of number');
});

test('odd token claims are described sensibly', async () => {
    const jwt = claims => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
    const far = await fakeRun({ token: () => new Response(jwt({ exp: 1e300 }), { headers: { 'content-type': 'text/plain' } }) });
    assert.match(far.output, /lasts more than a year/);
    const days = await fakeRun({ token: () => new Response(jwt({ exp: Math.floor(Date.now() / 1000) + 30 * 86_400 }), { headers: { 'content-type': 'text/plain' } }) });
    assert.match(days.output, /lasts about 30 days/);
    const hour = await fakeRun({ token: () => new Response(jwt({ exp: Math.floor(Date.now() / 1000) + 3600 }), { headers: { 'content-type': 'text/plain' } }) });
    assert.match(hour.output, /lasts about 1 hour$/m);
    const list = await fakeRun({ token: () => new Response(jwt(['x']), { headers: { 'content-type': 'text/plain' } }) });
    assert.match(list.output, /not a JWT/);
});

// ---------------------------------------------------------------------------------------------
// Dates and the yes/no checks for Phase 3 (run with: npm run probe:checks).

// 23:30 UTC on 30 June is already 1 July in London (summer time).
const NOW = Date.UTC(2026, 5, 30, 23, 30);
const TODAY = '2026-07-01';

test('today is the London date, and days are counted on the calendar', () => {
    assert.equal(londonToday(NOW), TODAY);
    assert.equal(londonToday(Date.UTC(2026, 11, 31, 23, 30)), '2026-12-31');
    assert.equal(addDays('2026-10-25', 1), '2026-10-26');
    assert.equal(addDays('2026-03-29', -1), '2026-03-28');
    assert.equal(addDays('2026-03-01', -1), '2026-02-28');
    assert.equal(addDays('2026-01-01', -1), '2025-12-31');
    assert.equal(addDays(TODAY, -27), '2026-06-04');
});

test('the shape run asks for ranges that end today, not yesterday', async () => {
    const { seen } = await fakeRun({}, { now: NOW });
    const urls = seen.map(c => c.url);
    assert.ok(urls.some(u => u.endsWith(`/weight-service/weight/range/${addDays(TODAY, -29)}/${TODAY}`)), urls.join('\n'));
    assert.ok(urls.some(u => u.includes(`dailySleepSummariesByDate?startDate=${addDays(TODAY, -6)}&endDate=${TODAY}`)), urls.join('\n'));
    assert.ok(urls.some(u => u.endsWith(`/hrv-service/hrv/daily/${addDays(TODAY, -6)}/${TODAY}`)), urls.join('\n'));
});

test('weight unit is judged without showing the weight', () => {
    assert.equal(weightUnit({ dailyWeightSummaries: [{ latestWeight: { weight: 80500 } }], totalAverage: { weight: 80500 } }), 'grams');
    assert.equal(weightUnit({ nextDateWeight: { weight: 80.5 } }), 'kg');
    assert.equal(weightUnit({ dailyWeightSummaries: [], totalAverage: { weight: null } }), 'none');
    assert.equal(weightUnit({ a: { weight: 80500 }, b: { weight: 80.5 } }), 'unclear');
    assert.equal(weightUnit({ weight: '80500' }), 'none');
});

test('dates in a reply are compared, never shown', () => {
    const body = { hrvSummaries: [{ calendarDate: '2026-06-03' }, { calendarDate: TODAY }], other: { summaryDate: '2026-06-30' } };
    assert.equal(mentionsDate(body, TODAY), true);
    assert.equal(mentionsDate(body, '2026-06-29'), false);
    assert.equal(hasDateBefore(body, addDays(TODAY, -7)), true);
    assert.equal(hasDateBefore({ list: [{ calendarDate: TODAY }] }, addDays(TODAY, -7)), false);
    assert.equal(hasDateBefore({ calendarDate: 'not a date' }, TODAY), false);
});

// A fake Garmin for the checks run. Every value carries a marker that must not be printed.
function checksGarmin({ grams = true, longRanges = true, tomorrowOk = true, weightReply, ninetyStatus } = {}) {
    const today = TODAY;
    const old = addDays(today, -20);
    return url => {
        const path = url.pathname;
        const p = url.searchParams;
        const endOf = () => p.get('endDate') ?? path.split('/').at(-1);
        const startOf = () => p.get('startDate') ?? path.split('/').at(-2);
        if (path.endsWith('/token')) return new Response(TOKEN, { headers: { 'content-type': 'text/plain' } });
        if (startOf()?.startsWith('2010') || p.get('date')?.startsWith('2010') || p.get('calendarDate')?.startsWith('2010')) {
            return path.includes('/hrv-service/') || path.includes('/sleep-service/') ? new Response(null, { status: 204 }) : Response.json({});
        }
        if (endOf() > today && !tomorrowOk) return new Response('SECRET-ERROR', { status: 400 });
        if (path.includes('/weight-service/') && ninetyStatus && startOf() === addDays(today, -89)) return new Response(null, { status: ninetyStatus });
        if (path.includes('/weight-service/') && weightReply) return weightReply();
        if (path.includes('/weight-service/')) {
            const w = grams ? 80512 : 80.512;
            return Response.json({ dailyWeightSummaries: [{ summaryDate: today, numOfWeightEntries: 3, latestWeight: { weight: w, calendarDate: today, timestampGMT: 1782864000123 } }], totalAverage: { weight: w } });
        }
        if (path.includes('/sleep-service/')) {
            const nights = [{ calendarDate: today, sleepTimeSeconds: 27123 }];
            if (longRanges && startOf() < addDays(today, -7)) nights.push({ calendarDate: old, sleepTimeSeconds: 25321 });
            return Response.json(nights);
        }
        if (path.includes('/hrv-service/')) {
            const nights = [{ calendarDate: today, lastNightAvg: 61 }];
            if (longRanges && startOf() < addDays(today, -7)) nights.push({ calendarDate: old, lastNightAvg: 59 });
            return Response.json({ hrvSummaries: nights });
        }
        if (path.includes('activitylist')) {
            const limit = Number(p.get('limit'));
            return Response.json(Array.from({ length: limit }, (_, i) => ({ activityId: 900000 + i, activityName: 'SECRET-ACT' })));
        }
        return Response.json({ SECRET: 1 });
    };
}

test('the checks print yes/no answers and never a value, date or count', async () => {
    const { output } = await fakeRun({ route: checksGarmin() }, { now: NOW, mode: 'checks' });
    for (const secret of ['SECRET', '80512', '80.5', '2026-', '27123', '25321', '61', '59', '900000', '1782864000', 'abc123', 'eyJ']) {
        assert.ok(!output.includes(secret), `"${secret}" leaked:\n${output}`);
    }
    assert.match(output, /weight is in grams: yes/);
    assert.match(output, /today's weigh-in is in the range: yes/);
    assert.match(output, /Sleep over 14 days: reply 200, includes nights older than a week: yes/);
    assert.match(output, /Sleep over 28 days: reply 200, includes nights older than a week: yes/);
    assert.match(output, /HRV over 14 days: reply 200, includes nights older than a week: yes/);
    assert.match(output, /HRV over 28 days: reply 200, includes nights older than a week: yes/);
    assert.match(output, /Activity list with 20 per page: reply 200, more than 10 returned: yes/);
    assert.match(output, /Weight over 90 days: reply 200, accepted: yes/);
    assert.match(output, /Weight ending tomorrow: reply 200, accepted: yes/);
    assert.match(output, /Sleep ending tomorrow: reply 200, accepted: yes/);
    assert.match(output, /HRV ending tomorrow: reply 200, accepted: yes/);
    assert.match(output, /Sleep, a range with no data: reply 204/);
    assert.match(output, /HRV, a range with no data: reply 204/);
    assert.match(output, /Weight, a range with no data: reply 200/);
    assert.match(output, /Daily summary, a day with no data: reply 200/);
    assert.match(output, /Heart rate, a day with no data: reply 200/);
    assert.match(output, /dailyWeightSummaries: list \(one\) of/);
});

test('the checks report no when Garmin refuses longer or future ranges, or sends kg', async () => {
    const { output } = await fakeRun({ route: checksGarmin({ grams: false, longRanges: false, tomorrowOk: false }) }, { now: NOW, mode: 'checks' });
    assert.ok(!/SECRET|80\.5|2026-/.test(output), output);
    assert.match(output, /weight is in grams: no, it looks like kg/);
    assert.match(output, /Sleep over 28 days: reply 200, includes nights older than a week: no/);
    assert.match(output, /Weight ending tomorrow: reply 400, accepted: no/);
    assert.match(output, /HRV ending tomorrow: reply 400, accepted: no/);
});

test('the checks only read from Garmin, with dates the probe works out itself', async () => {
    const { seen } = await fakeRun({ route: checksGarmin() }, { now: NOW, mode: 'checks' });
    assert.equal(seen[0].method, 'POST');
    assert.ok(seen.slice(1).every(c => c.method === 'GET'));
    assert.ok(seen.every(c => c.url.startsWith('https://personal.connectapi.garmin.com/') && c.redirect === 'manual'));
    assert.equal(seen.length, 16, seen.map(c => c.url).join('\n'));
    const tomorrow = addDays(TODAY, 1);
    assert.ok(seen.some(c => c.url.endsWith(`/weight-service/weight/range/${addDays(TODAY, -29)}/${TODAY}`)));
    assert.ok(seen.some(c => c.url.endsWith(`/weight-service/weight/range/${addDays(TODAY, -89)}/${TODAY}`)));
    assert.ok(seen.some(c => c.url.endsWith(`/hrv-service/hrv/daily/${addDays(TODAY, -27)}/${TODAY}`)));
    assert.ok(seen.some(c => c.url.includes(`startDate=${addDays(TODAY, -13)}&endDate=${TODAY}`)));
    assert.ok(seen.some(c => c.url.endsWith(`/weight-service/weight/range/${addDays(TODAY, -6)}/${tomorrow}`)));
    assert.ok(seen.some(c => c.url.includes('start=0&limit=20')));
    for (const c of seen.slice(1)) {
        for (const date of c.url.match(/\d{4}-\d{2}-\d{2}/g) ?? []) assert.match(date, /^(2026-0[4-7]-\d{2}|2010-01-0\d)$/, c.url);
    }
});

// Findings from the review of the checks.

test('a weigh-in that Garmin lists only next to the range does not count as inside it', async () => {
    const weightReply = () => Response.json({
        dailyWeightSummaries: [],
        totalAverage: { weight: null },
        previousDateWeight: null,
        nextDateWeight: { calendarDate: TODAY, weight: 80512, timestampGMT: 1782864000123 },
    });
    const { output } = await fakeRun({ route: checksGarmin({ weightReply }) }, { now: NOW, mode: 'checks' });
    assert.ok(!/80512|2026-|1782864000/.test(output), output);
    assert.match(output, /weight is in grams: no weigh-ins found/);
    assert.match(output, /today's weigh-in is in the range: no/);
    assert.match(output, /today's weigh-in is only just after the range: yes/);
});

test('an average weight that is not a whole number still counts as grams', () => {
    assert.equal(weightUnit([{ latestWeight: { weight: 80500 } }, { latestWeight: { weight: 80601 }, average: { weight: 80550.5 } }]), 'grams');
});

test('answers are not given when the weight request failed', async () => {
    const weightReply = () => new Response('SECRET-ERROR', { status: 500 });
    const { output } = await fakeRun({ route: checksGarmin({ weightReply }) }, { now: NOW, mode: 'checks' });
    assert.ok(!/SECRET/.test(output), output);
    assert.match(output, /weight is in grams: not answered/);
    assert.match(output, /today's weigh-in is in the range: not answered/);
});

test('a 90-day weight range answered with no content counts as accepted, like the other ranges', async () => {
    const { output } = await fakeRun({ route: checksGarmin({ ninetyStatus: 204 }) }, { now: NOW, mode: 'checks' });
    assert.match(output, /Weight over 90 days: reply 204, accepted: yes/);
});
