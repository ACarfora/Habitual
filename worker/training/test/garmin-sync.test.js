// Garmin runs end to end: the real Worker and a local D1 against the fake Garmin in helpers.js.
// All data is invented.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
    startWorker, workout, json, activity, night, hrvNight, summary, weighIn,
    londonDate, londonMidnight, shiftDate, GARMIN_KEY, GARMIN_TOKEN, HOOK_SECRET, SECRETS,
} from './helpers.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const LEAK = 'LEAKMARKER';
const NEVER = /SHOULD-NOT-BE-STORED|PROFILE|PLACE|R0FSTUlOVE9LRU5MRUFL|LEAKMARKER|test-garmin-key/;
const today = () => londonDate(Date.now());
// Heart rate every 2 minutes from `from` to `to`.
const beats = (from, to, bpm = 120) => Array.from({ length: Math.floor((to - from) / 120_000) + 1 }, (_, i) => [from + i * 120_000, bpm]);

describe('collecting from Garmin', () => {
    let w;
    before(async () => { w = await startWorker(); });
    beforeEach(() => w.clear());
    after(() => w.close());

    const state = async (key, source = 'garmin') => (await w.rows('SELECT value FROM sync_state WHERE source = ? AND key = ?', source, key))[0]?.value ?? null;
    const setState = (key, value, source = 'garmin') => w.DB.prepare('INSERT INTO sync_state VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET value = excluded.value').bind(source, key, value).run();
    const makeDue = () => w.DB.prepare("DELETE FROM sync_state WHERE source = 'garmin' AND key IN ('last_success', 'cooldown_until', 'cooldown_reason')").run();
    const count = async table => (await w.rows(`SELECT COUNT(*) AS n FROM ${table}`))[0].n;
    const everything = async () => JSON.stringify(await Promise.all(
        ['activities', 'activity_hr', 'daily_summary', 'sleep_nights', 'hrv_nights', 'weights', 'garmin_days', 'sync_state'].map(t => w.rows(`SELECT * FROM ${t}`)),
    )) + JSON.stringify(w.logs());
    // A typical day: a session this afternoon with its heart rate, and last night's recovery.
    function typicalDay() {
        const start = Date.now() - 5 * HOUR;
        w.garmin.activities = [activity({ id: 101, start }), activity({ id: 102, start: start - 2 * DAY, type: 'walking' })];
        w.garmin.hr = beats(start - 10 * MINUTE, start + HOUR + 10 * MINUTE);
        w.garmin.summaries[today()] = summary(today());
        w.garmin.sleep = [night(today()), night(shiftDate(today(), -1))];
        w.garmin.hrv = [hrvNight(today())];
        w.garmin.weights = [weighIn(today(), 80_512)];
        return start;
    }

    test('a first run collects activities, heart rate, recovery and weight, and stores named fields only', async () => {
        typicalDay();
        await w.garminCron();
        assert.equal(await state('last_error'), null);
        assert.ok(Date.now() - Date.parse(await state('last_success')) < MINUTE);

        assert.deepEqual((await w.rows('SELECT id, type_key, avg_hr FROM activities ORDER BY id')).map(r => [r.id, r.type_key, r.avg_hr]),
            [[101, 'strength_training', 120], [102, 'walking', 120]]);
        const [curve] = await w.rows('SELECT activity_id, sample_count, complete, samples FROM activity_hr');
        assert.equal(curve.activity_id, 101, 'walks get no curve');
        assert.equal(curve.complete, 1);
        assert.ok(curve.sample_count >= 30 && curve.sample_count <= 31, String(curve.sample_count));
        assert.deepEqual(JSON.parse(curve.samples)[0], [0, 120]);
        assert.deepEqual(await w.rows('SELECT date, resting_hr, bb_at_wake FROM daily_summary'), [{ date: today(), resting_hr: 52, bb_at_wake: 75 }]);
        assert.equal(await count('sleep_nights'), 2);
        assert.equal(await count('hrv_nights'), 1);
        assert.deepEqual(await w.rows('SELECT date, weight_kg FROM weights'), [{ date: today(), weight_kg: 80.51 }]);
        assert.equal(await count('garmin_days'), 15, 'the last 14 days, today and tomorrow');

        assert.doesNotMatch(await everything(), NEVER);
        const posts = w.garmin.calls.filter(c => c.method !== 'GET');
        assert.deepEqual(posts.map(c => c.path), ['/personalapitoken-service/personal-api/personal-api-key/token']);
        assert.ok(w.garmin.calls.filter(c => c.method === 'GET').every(c => c.auth === `Bearer ${GARMIN_TOKEN}`));
        assert.ok(Number(await state('run_calls')) <= 30);
        assert.ok(Number(await state('run_queries')) <= 28);
    });

    test('what the page reads holds none of what Garmin sent beyond the named fields', async () => {
        const start = typicalDay();
        w.hevy.workouts = [workout({ id: 'lift', start: new Date(start + 60_000).toISOString() })];
        await w.cron();
        await w.garminCron();
        const replies = [];
        for (const path of ['/status', '/sessions']) replies.push(await (await w.get(path)).text());
        const { sessions } = JSON.parse(replies[1]);
        assert.deepEqual(sessions.map(s => [s.id, s.paired_id]), [['h-lift', 'g-101'], ['g-102', null]]);
        for (const id of ['h-lift', 'g-101', 'g-102']) {
            const r = await w.get(`/sessions/${id}`);
            assert.equal(r.status, 200, id);
            replies.push(await r.text());
        }
        assert.doesNotMatch(replies.join('\n'), NEVER);
        assert.doesNotMatch(replies.join('\n'), /TimeLocal|Latitude|Longitude|locationName|ownerDisplay|ownerFull|userProfile|activityName/); // Garmin's own field names
        assert.doesNotMatch(await everything(), NEVER);
    });

    test('a slot with nothing due calls nothing', async () => {
        typicalDay();
        await w.garminCron();
        const calls = w.garmin.calls.length;
        const attempt = await state('last_attempt');
        await w.garminCron();
        assert.equal(w.garmin.calls.length, calls);
        assert.equal(await state('last_attempt'), attempt);
    });

    test('a key set after a slot found none is used at the next slot, not 12 hours later', async () => {
        typicalDay();
        await w.DB.prepare(`INSERT INTO sync_state VALUES ('garmin', 'cooldown_until', ?), ('garmin', 'cooldown_reason', 'garmin_key_missing'),
            ('garmin', 'last_error', 'garmin_key_missing')`).bind(new Date(Date.now() + 11 * 3_600_000).toISOString()).run();
        await w.garminCron();
        assert.ok(w.garmin.calls.length > 0, 'the slot ran');
        assert.equal(await state('cooldown_reason'), null);
        assert.equal(await state('last_error'), null);
    });

    test('Hevy runs never call Garmin', async () => {
        typicalDay();
        await w.cron();
        await w.server.fetch('/hooks/hevy', { method: 'POST', headers: { Authorization: HOOK_SECRET } });
        await w.clear();
        assert.equal(w.garmin.calls.length, 0);
    });

    test('a day with nothing recorded is a gap, not a row of zeros', async () => {
        await w.garminCron();
        assert.equal(await state('last_error'), null);
        for (const table of ['daily_summary', 'sleep_nights', 'hrv_nights', 'weights', 'activities']) assert.equal(await count(table), 0, table);
        const [row] = await w.rows('SELECT summary_at, summary_done, sleep_done FROM garmin_days WHERE date = ?', today());
        assert.ok(row.summary_at, 'checked');
        assert.deepEqual([row.summary_done, row.sleep_done], [0, 0], 'checked again later');
    });

    for (const [name, respond, code, hours] of [
        ['key refused', (url, req) => (req.method === 'POST' ? json({ error: LEAK }, 401) : null), 'garmin_key_rejected', 12],
        ['data refused', (url, req) => (req.method === 'GET' ? json({ error: LEAK }, 403) : null), 'garmin_access_denied', 4],
        ['too many requests', () => new Response(LEAK, { status: 429 }), 'garmin_rate_limited', 1],
        ['server error', () => new Response(LEAK, { status: 503 }), 'garmin_unavailable', 0],
        ['no connection', () => { throw new Error(LEAK); }, 'garmin_unavailable', 0],
    ]) {
        test(`${name}: a fixed code, a ${hours} h pause, nothing leaks`, async () => {
            typicalDay();
            w.garmin.intercept = respond;
            await w.garminCron();
            assert.equal(await state('last_error'), code);
            if (hours) {
                assert.equal(await state('cooldown_reason'), code);
                const left = Date.parse(await state('cooldown_until')) - Date.now();
                assert.ok(left > (hours - 0.1) * HOUR && left <= hours * HOUR, String(left));
                const calls = w.garmin.calls.length;
                await w.garminCron();
                assert.equal(w.garmin.calls.length, calls, 'the pause holds');
            }
            assert.doesNotMatch(await everything(), NEVER);
            w.garmin.intercept = null;
            await makeDue();
            await w.garminCron();
            assert.equal(await state('last_error'), null);
            assert.equal(await state('cooldown_reason'), null);
        });
    }

    test('one bad reply spoils only its own step', async () => {
        typicalDay();
        w.garmin.intercept = url => (url.pathname.startsWith('/weight-service') ? new Response(`<html>${LEAK}`) : null);
        await w.garminCron();
        assert.equal(await state('last_error'), null);
        assert.equal(await state('err_weight'), 'garmin_bad_response');
        assert.equal(await count('weights'), 0);
        assert.equal(await count('sleep_nights'), 2);
        assert.equal(await count('activity_hr'), 1);
        w.garmin.intercept = null;
        await makeDue();
        await w.garminCron();
        assert.equal(await state('err_weight'), null);
        assert.equal(await count('weights'), 1);
    });

    test('an activity deleted in Garmin is deleted here, but an empty or unsorted list deletes nothing', async () => {
        // A day and a half apart: deletions leave alone anything within a day of the oldest read.
        const start = Date.now() - 6 * DAY;
        w.garmin.activities = [1, 2, 3].map(i => activity({ id: i, start: start + i * 1.5 * DAY, avgHr: null }));
        await w.garminCron();
        w.garmin.activities = w.garmin.activities.filter(a => a.activityId !== 2);
        await makeDue();
        await w.garminCron();
        assert.deepEqual((await w.rows('SELECT id FROM activities ORDER BY id')).map(r => r.id), [1, 3]);

        w.garmin.activities = [];
        await makeDue();
        await w.garminCron();
        assert.equal(await count('activities'), 2, 'an empty list is never taken as "all deleted"');

        // Out of order in the middle, oldest last: taken at face value it would cover activity 3.
        w.garmin.intercept = url => (url.pathname.startsWith('/activitylist')
            ? json([1, 9, 10].map(i => activity({ id: i, start: start + { 1: 1.5, 9: 5, 10: 0 }[i] * DAY, avgHr: null }))) : null);
        await makeDue();
        await w.garminCron();
        assert.deepEqual((await w.rows('SELECT id FROM activities ORDER BY id')).map(r => r.id), [1, 3, 9, 10], 'out of order: no deletions');
    });

    test('an activity without a usable ID is never stored', async () => {
        w.garmin.activities = [activity({ id: null, start: Date.now() - DAY }), activity({ id: 'x', start: Date.now() - DAY }), activity({ id: 5, start: Date.now() - DAY })];
        await w.garminCron();
        assert.deepEqual((await w.rows('SELECT id FROM activities')).map(r => r.id), [5]);
    });

    test('a session across London midnight has its heart rate from both days', async () => {
        const midnight = londonMidnight(today());
        w.garmin.activities = [activity({ id: 7, start: midnight - 30 * MINUTE })];
        w.garmin.hr = beats(midnight - 40 * MINUTE, midnight + 40 * MINUTE);
        await w.garminCron();
        const [curve] = await w.rows('SELECT samples, complete FROM activity_hr');
        const samples = JSON.parse(curve.samples);
        assert.equal(samples[0][0], 0);
        assert.ok(samples.at(-1)[0] >= 3480, 'reaches the end');
        assert.equal(curve.complete, 1);
        assert.equal(new Set(samples.map(s => s[0])).size, samples.length, 'no sample twice');
    });

    test('a curve split over two days is not saved until both days have been read', async () => {
        const midnight = londonMidnight(today());
        w.garmin.activities = [activity({ id: 7, start: midnight - 30 * MINUTE })];
        w.garmin.hr = beats(midnight - 40 * MINUTE, midnight + 40 * MINUTE);
        w.garmin.intercept = url => (url.search === `?date=${today()}` ? new Response(`<html>${LEAK}`) : null);
        await w.garminCron();
        assert.equal(await count('activity_hr'), 0, 'half a curve is never stored');
        assert.equal(await state('err_hr'), 'garmin_bad_response');
        w.garmin.intercept = null;
        await makeDue();
        await w.garminCron();
        const [curve] = await w.rows('SELECT complete FROM activity_hr');
        assert.equal(curve.complete, 1);
    });

    test('abroad, the heart rate is found on the device day next to the London day', async () => {
        // A device five hours behind London: its day runs from 05:00 to 05:00 London time.
        w.garmin.daySpan = date => [londonMidnight(date) + 5 * HOUR, londonMidnight(shiftDate(date, 1)) + 5 * HOUR];
        const start = londonMidnight(shiftDate(today(), -1)) + 2 * HOUR; // 02:00 London, the device's previous day
        w.garmin.activities = [activity({ id: 8, start })];
        w.garmin.hr = beats(start - 10 * MINUTE, start + 70 * MINUTE);
        await w.garminCron();
        const [curve] = await w.rows('SELECT sample_count, complete FROM activity_hr');
        assert.equal(curve.complete, 1);
        assert.ok(curve.sample_count >= 30);
        assert.ok(w.garmin.called(`dailyHeartRate?date=${shiftDate(today(), -2)}`) >= 1, 'asked for the adjacent day');
    });

    test('a night removed in Garmin is removed here, but an empty reply removes nothing', async () => {
        w.garmin.sleep = [night(today()), night(shiftDate(today(), -1))];
        await w.garminCron();
        w.garmin.sleep = [night(today())];
        await makeDue();
        await w.garminCron();
        assert.deepEqual((await w.rows('SELECT date FROM sleep_nights')).map(r => r.date), [today()]);
        w.garmin.sleep = [];
        await makeDue();
        await w.garminCron();
        assert.equal(await count('sleep_nights'), 1);
    });

    test('a run that has parsed its share stops starting calls, and the next slot finishes the job', async () => {
        typicalDay();
        const pad = 'x'.repeat(120 * 1024);
        w.garmin.intercept = url => (url.pathname.startsWith('/activitylist')
            ? json([...w.garmin.activities.map(a => ({ ...a, pad }))]) : null);
        await w.garminCron();
        assert.ok(Number(await state('run_bytes')) <= 384 * 1024, await state('run_bytes'));
        assert.equal(await state('recent_incomplete'), 'yes');
        const calls = w.garmin.calls.length;
        w.garmin.intercept = null;
        await w.garminCron(); // due again because the last run was cut short
        assert.ok(w.garmin.calls.length > calls);
        assert.equal(await state('recent_incomplete'), null);
        assert.equal(await count('weights'), 1);
    });

    test('a reply that fails to parse still counts against the byte plan', async () => {
        typicalDay();
        w.garmin.intercept = url => (url.pathname.startsWith('/weight-service') ? new Response(`[${'1,'.repeat(100 * 1024)}`) : null);
        await w.garminCron();
        assert.equal(await state('err_weight'), 'garmin_bad_response');
        assert.ok(Number(await state('run_bytes')) >= 200 * 1024, await state('run_bytes'));
    });

    test('older days with late data are read before they leave the 14-day window', async () => {
        await w.garminCron(); // every day in the window read once, all empty
        const edge = shiftDate(today(), -13);
        await w.DB.prepare('UPDATE garmin_days SET summary_at = ? WHERE date <= ?').bind(new Date().toISOString(), today()).run();
        for (let d = 0; d <= 13; d++) w.garmin.summaries[shiftDate(today(), -d)] = summary(shiftDate(today(), -d));
        await makeDue();
        await w.garminCron();
        assert.ok((await w.rows('SELECT date FROM daily_summary')).some(r => r.date === edge), 'the oldest day in the window comes first');
    });

    test("today's summary is read again until it is two days old", async () => {
        w.garmin.summaries[today()] = summary(today(), { totalSteps: 1000 });
        await w.garminCron();
        w.garmin.summaries[today()] = summary(today(), { totalSteps: 9000 });
        await makeDue();
        await w.garminCron();
        assert.deepEqual(await w.rows('SELECT steps FROM daily_summary'), [{ steps: 9000 }]);
        assert.equal((await w.rows('SELECT summary_done FROM garmin_days WHERE date = ?', today()))[0].summary_done, 0);
    });

    test('an HRV reply with nothing in it deletes nothing', async () => {
        w.garmin.hrv = [hrvNight(today()), hrvNight(shiftDate(today(), -1))];
        await w.garminCron();
        w.garmin.hrv = [];
        await makeDue();
        await w.garminCron();
        assert.equal(await count('hrv_nights'), 2);
    });

    test('nights are never deleted on the strength of items that could not be read', async () => {
        w.garmin.sleep = [night(today()), night(shiftDate(today(), -1))];
        w.garmin.hrv = [hrvNight(today())];
        await w.garminCron();
        w.garmin.intercept = url => {
            if (url.pathname.startsWith('/sleep-service')) return json([{ calendarDate: today(), totalSleepSecondsRenamed: 27_000 }]);
            if (url.pathname.startsWith('/hrv-service')) return json({ hrvSummaries: [{ calendarDate: today(), lastNightAverageRenamed: 60 }] });
            return null;
        };
        await makeDue();
        await w.garminCron();
        assert.equal(await count('sleep_nights'), 2);
        assert.equal(await count('hrv_nights'), 1);
    });

    test('an activity just past the first page survives when Garmin lists it out of time order', async () => {
        const base = Date.now() - 10 * DAY;
        // Garmin's own order: ids 1..12. Id 11 (11th) starts four hours after id 10 (10th).
        const listed = Array.from({ length: 12 }, (_, i) => activity({ id: i + 1, start: base - i * HOUR + (i === 10 ? 4.5 * HOUR : 0), avgHr: null }));
        w.garmin.intercept = url => (url.pathname.startsWith('/activitylist')
            ? json(listed.slice(Number(url.searchParams.get('start')), Number(url.searchParams.get('start')) + Number(url.searchParams.get('limit')))) : null);
        await w.garminCron();
        assert.equal(await count('activities'), 12);
        await makeDue();
        await w.garminCron();
        assert.equal(await count('activities'), 12);
    });

    test('after a long gap, activities beyond three pages are collected on the next runs', async () => {
        w.garmin.activities = Array.from({ length: 40 }, (_, i) => activity({ id: 500 + i, start: Date.now() - (i + 1) * 6 * HOUR, avgHr: null }));
        for (let i = 0; i < 4 && await count('activities') < 40; i++) {
            await makeDue();
            await w.garminCron();
        }
        assert.equal(await count('activities'), 40);
    });

    test('a curve across midnight stays wanted until two days after the day it ended', async () => {
        const end = londonMidnight(shiftDate(today(), -1)) + 45 * MINUTE; // ended 00:45 yesterday
        w.garmin.activities = [activity({ id: 77, start: end - 75 * MINUTE, minutes: 75 })];
        await w.garminCron();
        // Pretend the first read happened today and was partial.
        await w.DB.prepare("UPDATE activity_hr SET complete = 0, fetched_at = ? WHERE activity_id = 77").bind(new Date().toISOString()).run();
        const before = w.garmin.called('dailyHeartRate');
        await makeDue();
        await w.garminCron();
        assert.ok(w.garmin.called('dailyHeartRate') > before, 'read again: the end day was only yesterday');
    });

    test('a curve split over two days is not saved when the budget cuts off the second day, and that day keeps its tries', async () => {
        const midnight = londonMidnight(today());
        w.garmin.activities = [activity({ id: 7, start: midnight - 30 * MINUTE })];
        w.garmin.hr = beats(midnight - 40 * MINUTE, midnight + 40 * MINUTE);
        const yesterday = shiftDate(today(), -1);
        w.garmin.intercept = async (url, req) => {
            const pad = url.pathname.startsWith('/activitylist') ? 100 : url.search === `?date=${yesterday}` ? 295 : 0; // under the 300 KB cap, over what is left
            if (!pad) return null;
            const saved = w.garmin.intercept;
            w.garmin.intercept = null;
            const body = await (await w.garmin.handle(req)).json();
            w.garmin.calls.pop(); // the fake recorded this inner call too
            w.garmin.intercept = saved;
            return json(Array.isArray(body) ? body.map((x, i) => (i ? x : { ...x, pad: 'x'.repeat(pad * 1024) })) : { ...body, pad: 'x'.repeat(pad * 1024) });
        };
        await w.garminCron();
        assert.equal(w.garmin.called(`dailyHeartRate?date=${yesterday}`), 1, 'asked, but the reply was over budget');
        assert.equal(await count('activity_hr'), 0);
        assert.equal((await w.rows('SELECT hr_tries FROM garmin_days WHERE date = ?', yesterday))[0].hr_tries, 0);
        assert.equal(await state('recent_incomplete'), 'yes');
    });

    test('a heart-rate day that always fails is given up after three tries', async () => {
        typicalDay();
        w.garmin.intercept = url => (url.pathname.startsWith('/wellness-service') ? json({ error: LEAK }, 404) : null);
        for (let i = 0; i < 5; i++) {
            await makeDue();
            await w.garminCron();
        }
        assert.equal(w.garmin.called('dailyHeartRate'), 3);
    });

    test('sleep or HRV items without a date we know are a bad reply, and mark nothing', async () => {
        w.garmin.intercept = url => {
            if (url.pathname.startsWith('/sleep-service')) return json([{ calendarDateRenamed: today(), sleepTimeSeconds: 27_000 }]);
            if (url.pathname.startsWith('/hrv-service')) return json({ hrvSummaries: [{ calendarDateRenamed: today(), lastNightAvg: 60 }] });
            return null;
        };
        await w.garminCron();
        assert.equal(await state('err_sleep'), 'garmin_bad_response');
        assert.equal(await state('err_hrv'), 'garmin_bad_response');
        assert.deepEqual(await w.rows('SELECT date FROM garmin_days WHERE sleep_at IS NOT NULL OR hrv_at IS NOT NULL'), []);
    });

    test('a heart-rate reply in a shape not understood saves no curve', async () => {
        typicalDay();
        w.garmin.intercept = url => (url.pathname.startsWith('/wellness-service') ? json({ heartRateValuesRenamed: [] }) : null);
        await w.garminCron();
        assert.equal(await count('activity_hr'), 0);
        assert.equal(await state('err_hr'), 'garmin_bad_response');
    });

    test('a Hevy read owed by a cut-off run happens while the lock is still held', async () => {
        await w.DB.prepare('UPDATE sync_lock SET rerun = 1, locked_until = 0').run();
        w.hevy.workouts = [workout({ id: 'owed', start: new Date(Date.now() - 2 * HOUR).toISOString() })];
        let lockedDuring = null;
        w.hevy.intercept = async () => {
            lockedDuring ??= (await w.rows('SELECT locked_until FROM sync_lock'))[0].locked_until > Date.now();
            return null;
        };
        await w.garminCron();
        assert.deepEqual((await w.rows('SELECT id FROM workouts')).map(r => r.id), ['owed']);
        assert.equal(lockedDuring, true);
    });

    describe('the history load', () => {
        // Hevy has finished importing: the first workout was 60 days ago.
        async function hevyImported(days = 60) {
            const first = londonMidnight(shiftDate(today(), -days)) + 18 * HOUR;
            await w.DB.batch([
                w.DB.prepare("INSERT INTO sync_state VALUES ('hevy', 'imported', 'yes')"),
                w.DB.prepare(`INSERT INTO workouts (id, title, start_time, end_time, local_date, updated_at)
                              VALUES ('w1', 'Push', ?, ?, ?, ?)`).bind(new Date(first).toISOString(), new Date(first + HOUR).toISOString(), londonDate(first), new Date(first).toISOString()),
            ]);
            return shiftDate(today(), -days);
        }

        test('loads two months over several slots, within the limits of each, then stops', async () => {
            const first = await hevyImported(60);
            for (let d = 0; d <= 60; d++) {
                const date = shiftDate(today(), -d);
                w.garmin.sleep.push(night(date));
                w.garmin.hrv.push(hrvNight(date));
                w.garmin.summaries[date] = summary(date);
                if (d % 3 === 0) w.garmin.weights.push(weighIn(date));
                w.garmin.activities.push(activity({ id: 1000 + d, start: londonMidnight(date) + 18 * HOUR, avgHr: d % 2 ? 110 : null }));
            }
            await w.garminCron(); // the first run stores history_start
            assert.equal(await state('history_start'), first);

            let runs = 1;
            while ((await state('history_done')) !== 'yes') {
                const before = w.garmin.calls.length;
                await w.garminCron();
                runs += 1;
                assert.ok(w.garmin.calls.length - before <= 30, `run ${runs}: ${w.garmin.calls.length - before} calls`);
                assert.ok(Number(await state('run_queries')) <= 28, `run ${runs}: ${await state('run_queries')} queries`);
                assert.ok(runs < 40, 'the history load never finished');
            }
            assert.equal(await count('activities'), 61);
            assert.equal(await count('sleep_nights'), 61);
            assert.equal(await count('hrv_nights'), 61);
            assert.equal(await count('daily_summary'), 61);
            assert.equal(await count('weights'), 21);
            // Every activity with heart rate, plus the one paired with the Hevy workout (day 60).
            assert.equal(await count('activity_hr'), 31, 'every activity with heart rate, and every paired one');
            assert.deepEqual(await w.rows('SELECT workout_id, activity_id FROM session_links'), [{ workout_id: 'w1', activity_id: 1060 }]);
            assert.equal((await w.rows(`SELECT COUNT(*) AS n FROM garmin_days WHERE date BETWEEN ? AND ? AND (summary_at IS NULL OR sleep_at IS NULL OR hrv_at IS NULL)`, first, today()))[0].n, 0);
            assert.equal(await state('last_error', 'garmin_history'), null);

            const calls = w.garmin.calls.length;
            await w.garminCron();
            assert.equal(w.garmin.calls.length, calls, 'once loaded, history no longer makes a slot due');
        });

        test('history waits for Hevy to finish importing', async () => {
            await w.DB.prepare(`INSERT INTO workouts (id, title, start_time, local_date, updated_at) VALUES ('p', 'x', ?, ?, ?)`)
                .bind(new Date().toISOString(), today(), new Date().toISOString()).run();
            await w.garminCron();
            assert.equal(await state('history_start'), null);
        });

        test('a weight range that keeps failing is given up, so history still finishes', async () => {
            const first = await hevyImported(60);
            w.garmin.weights = [weighIn(shiftDate(today(), -40), 15_000)]; // a mistyped weigh-in, outside 30-300 kg
            let runs = 0;
            while ((await state('history_done')) !== 'yes' && runs < 30) {
                await w.garminCron();
                runs += 1;
            }
            assert.equal(await state('history_done'), 'yes');
            assert.ok(first);
        });

        test('a day that always fails is given up after three tries, so history still finishes', async () => {
            await hevyImported(30);
            const bad = shiftDate(today(), -20);
            w.garmin.intercept = url => (url.search === `?calendarDate=${bad}` ? json({ error: LEAK }, 404) : null);
            let runs = 0;
            while ((await state('history_done')) !== 'yes' && runs < 30) {
                await w.garminCron();
                runs += 1;
            }
            assert.equal(await state('history_done'), 'yes');
            assert.equal(w.garmin.called(`calendarDate=${bad}`), 3);
        });

        test('a rate limit is not counted as a failed try at the history pages', async () => {
            await hevyImported(60);
            for (let d = 0; d < 30; d++) w.garmin.activities.push(activity({ id: 3000 + d, start: Date.now() - (d + 1) * 2 * DAY, avgHr: null }));
            await w.garminCron(); // sets history_start
            // History pages only (20 a page): the recent unit's page of 10 still works.
            w.garmin.intercept = url => (url.pathname.startsWith('/activitylist') && url.searchParams.get('limit') === '20' ? new Response(null, { status: 429 }) : null);
            for (let i = 0; i < 4; i++) {
                await makeDue();
                await w.garminCron();
            }
            assert.notEqual(await state('act_done'), 'yes');
            w.garmin.intercept = null;
            for (let i = 0; i < 6 && (await state('act_done')) !== 'yes'; i++) {
                await makeDue();
                await w.garminCron();
            }
            assert.equal(await count('activities'), 30);
        });

        test('paging stops at history_start, without errors on the way', async () => {
            const first = await hevyImported(30);
            for (let d = 0; d < 200; d++) w.garmin.activities.push(activity({ id: 4000 + d, start: Date.now() - d * 12 * HOUR, avgHr: null }));
            while ((await state('act_done')) !== 'yes') {
                await w.garminCron();
                assert.equal(await state('last_error', 'garmin_history'), null);
                assert.ok(Number(await state('run_queries')) <= 28, await state('run_queries'));
            }
            const older = (await w.rows('SELECT COUNT(*) AS n FROM activities WHERE local_date < ?', shiftDate(first, -1)))[0].n;
            assert.ok(older <= 20, `${older} activities before history_start were read`);
        });

        test('paging stops when Garmin has nothing older, without errors on the way', async () => {
            await hevyImported(60);
            for (let d = 0; d < 25; d++) w.garmin.activities.push(activity({ id: 5000 + d, start: Date.now() - (d + 1) * DAY, avgHr: null }));
            while ((await state('act_done')) !== 'yes') {
                await w.garminCron();
                assert.equal(await state('last_error', 'garmin_history'), null);
            }
            assert.equal(await count('activities'), 25);
        });

        test('after a gap of more than 14 days, the missed days are read again', async () => {
            const first = await hevyImported(20);
            while ((await state('history_done')) !== 'yes') await w.garminCron();
            // The Worker did not run for three weeks: those days have no rows yet.
            await w.DB.prepare('DELETE FROM garmin_days WHERE date > ?').bind(shiftDate(today(), -21)).run();
            for (let i = 0; i < 15 && ((await state('history_done')) !== 'yes' || i === 0); i++) {
                await makeDue();
                await w.garminCron();
            }
            const unread = await w.rows('SELECT date FROM garmin_days WHERE date BETWEEN ? AND ? AND (summary_at IS NULL OR sleep_at IS NULL OR hrv_at IS NULL)', first, today());
            assert.deepEqual(unread, []);
        });

        test('history_start never moves once set', async () => {
            await hevyImported(60);
            await w.garminCron();
            const first = await state('history_start');
            await w.DB.prepare("INSERT INTO workouts (id, title, start_time, local_date, updated_at) VALUES ('old', 'x', '2020-01-01T00:00:00.000Z', '2020-01-01', '2020-01-01T00:00:00.000Z')").run();
            await makeDue();
            await w.garminCron();
            assert.equal(await state('history_start'), first);
        });

        test('if Garmin ignores the page offset, paging gives up instead of looping', async () => {
            await hevyImported(60);
            for (let d = 0; d < 40; d++) w.garmin.activities.push(activity({ id: 2000 + d, start: Date.now() - (d + 1) * DAY, avgHr: null }));
            w.garmin.ignoreStart = true;
            for (let i = 0; i < 8 && (await state('act_done')) !== 'yes'; i++) await w.garminCron();
            assert.equal(await state('act_done'), 'yes');
            assert.equal(await state('last_error', 'garmin_history'), 'garmin_history_stuck');
        });
    });

    describe('refresh', () => {
        const refresh = () => w.post('/sync');
        const unlockRefresh = () => w.DB.prepare('UPDATE sync_lock SET started_at = 0').run();

        test('runs a small Garmin unit after Hevy, at most once every 10 minutes', async () => {
            typicalDay();
            assert.deepEqual(await (await refresh()).json(), { started: true });
            const first = w.garmin.calls.length;
            assert.ok(first >= 2 && first <= 7, `${first} calls`);
            assert.ok(w.hevy.calls.length >= 1);
            assert.equal(await count('sleep_nights'), 2);

            await unlockRefresh();
            await refresh();
            assert.equal(w.garmin.calls.length, first, 'within 10 minutes');

            await setState('last_manual', new Date(Date.now() - 11 * MINUTE).toISOString());
            await unlockRefresh();
            await refresh();
            assert.ok(w.garmin.calls.length > first);
        });

        test('reaches the heart rate of a session even with replies of typical size', async () => {
            typicalDay();
            const pad = n => 'x'.repeat(n * 1024);
            w.garmin.intercept = async (url, req) => {
                const sizes = { '/activitylist': 48, '/usersummary': 9, '/sleep-service': 15, '/hrv-service': 9, '/wellness-service': 58 };
                const key = Object.keys(sizes).find(k => url.pathname.startsWith(k));
                if (!key) return null;
                const saved = w.garmin.intercept;
                w.garmin.intercept = null;
                const real = await w.garmin.handle(req);
                w.garmin.intercept = saved;
                if (real.status !== 200) return real;
                const body = await real.json();
                const padded = Array.isArray(body) ? body.map((x, i) => (i ? x : { ...x, pad: pad(sizes[key]) })) : { ...body, pad: pad(sizes[key]) };
                return json(padded);
            };
            await refresh();
            assert.equal(await count('activity_hr'), 1);
        });

        test('a refresh that runs out of room leaves the rest to the next slot without wasting a call', async () => {
            const end = londonMidnight(today()) + 30 * MINUTE; // a session across midnight: two days of heart rate
            w.garmin.activities = [activity({ id: 88, start: end - 75 * MINUTE, minutes: 75 })];
            w.garmin.hr = beats(end - 80 * MINUTE, end + 5 * MINUTE);
            w.garmin.intercept = async (url, req) => {
                if (!url.pathname.startsWith('/activitylist')) return null;
                const saved = w.garmin.intercept;
                w.garmin.intercept = null;
                const body = await (await w.garmin.handle(req)).json();
                w.garmin.intercept = saved;
                return json(body.map((x, i) => (i ? x : { ...x, pad: 'x'.repeat(95 * 1024) })));
            };
            await refresh();
            assert.equal(w.garmin.called('dailyHeartRate'), 0, 'both days do not fit, so neither is read');
            assert.equal(await state('recent_incomplete'), 'yes');
        });

        test('leaves Garmin to the schedule after a Hevy catch-up', async () => {
            typicalDay();
            w.hevy.workouts = Array.from({ length: 40 }, (_, i) => workout({ id: `c${i}`, start: new Date(Date.now() - (i + 1) * DAY).toISOString() }));
            await refresh();
            assert.ok(w.hevy.calls.length > 6);
            assert.equal(w.garmin.calls.length, 0);
        });

        test('runs Garmin at most 24 times a day, and waits out an access refusal', async () => {
            typicalDay();
            await setState('manual_day', today());
            await setState('manual_count', '24');
            await refresh();
            assert.equal(w.garmin.calls.length, 0);
            await setState('manual_count', '0');
            await setState('cooldown_until', new Date(Date.now() + HOUR).toISOString());
            await setState('cooldown_reason', 'garmin_access_denied');
            await unlockRefresh();
            await refresh();
            assert.equal(w.garmin.calls.length, 0);
        });

        test('waits out a rate limit, but tries a key again at once', async () => {
            typicalDay();
            await setState('cooldown_until', new Date(Date.now() + HOUR).toISOString());
            await setState('cooldown_reason', 'garmin_rate_limited');
            await refresh();
            assert.equal(w.garmin.calls.length, 0);
            await setState('cooldown_reason', 'garmin_key_rejected');
            await unlockRefresh();
            await refresh();
            assert.ok(w.garmin.calls.length > 0);
            assert.equal(await state('cooldown_reason'), null, 'a working key clears the pause');
        });
    });

    test('a webhook during a Garmin run is answered by a Hevy read afterwards', async () => {
        typicalDay();
        w.hevy.workouts = [workout({ id: 'during', start: new Date(Date.now() - 2 * HOUR).toISOString() })];
        let sent = false;
        w.garmin.intercept = async () => {
            if (!sent) {
                sent = true;
                await w.server.fetch('/hooks/hevy', { method: 'POST', headers: { Authorization: HOOK_SECRET } });
            }
            return null;
        };
        await w.garminCron();
        assert.deepEqual((await w.rows('SELECT id FROM workouts')).map(r => r.id), ['during']);
        assert.equal((await w.rows("SELECT value FROM sync_state WHERE source = 'hevy' AND key = 'last_success'")).length, 0,
            'a newest-page read is not a full pass, so it does not count as Hevy succeeding');
    });

    test('the key goes only to the token address and the token is never stored', async () => {
        typicalDay();
        await w.garminCron();
        const withKey = w.garmin.calls.filter(c => (c.auth ?? '').includes(GARMIN_KEY));
        assert.equal(withKey.length, 1);
        assert.doesNotMatch(await everything(), NEVER);
    });
});

describe('without a Garmin key', () => {
    test('nothing is called, Hevy is unaffected, and the slot pauses for 12 hours', async () => {
        const v = await startWorker({ ...SECRETS, GARMIN_API_KEY: '  ' });
        try {
            await v.garminCron();
            const value = async key => (await v.rows("SELECT value FROM sync_state WHERE source = 'garmin' AND key = ?", key))[0]?.value;
            assert.equal(await value('last_error'), 'garmin_key_missing');
            assert.equal(await value('cooldown_reason'), 'garmin_key_missing');
            assert.equal(v.garmin.calls.length, 0);
            await v.cron();
            assert.equal((await v.rows("SELECT value FROM sync_state WHERE source = 'hevy' AND key = 'last_error'"))[0]?.value ?? null, null);
        } finally {
            await v.close();
        }
    });
});

// Invented data only.
describe('curves that change or arrive late', () => {
    let w;
    before(async () => { w = await startWorker(); });
    beforeEach(() => w.clear());
    after(() => w.close());

    const state = async (key, source = 'garmin') => (await w.rows('SELECT value FROM sync_state WHERE source = ? AND key = ?', source, key))[0]?.value ?? null;
    const makeDue = () => w.DB.prepare("DELETE FROM sync_state WHERE source = 'garmin' AND key IN ('last_success', 'cooldown_until', 'cooldown_reason')").run();

    test('an activity trimmed in Garmin gets its curve cut again to its new length', async () => {
        const start = Date.now() - 6 * HOUR;
        w.garmin.activities = [activity({ id: 101, start, minutes: 90 })];
        w.garmin.hr = beats(start - 10 * MINUTE, start + 100 * MINUTE);
        await w.garminCron();
        const [first] = await w.rows('SELECT samples, complete FROM activity_hr WHERE activity_id = 101');
        assert.equal(first.complete, 1);
        assert.ok(JSON.parse(first.samples).at(-1)[0] > 85 * 60);

        // The owner trims the forgotten last 30 minutes in Garmin Connect.
        w.garmin.activities = [activity({ id: 101, start, minutes: 60 })];
        await makeDue();
        await w.garminCron();
        const [a] = await w.rows('SELECT elapsed_s, end_time FROM activities WHERE id = 101');
        assert.equal(a.elapsed_s, 3600, 'the trim reached D1');
        const [curve] = await w.rows('SELECT samples, sample_count FROM activity_hr WHERE activity_id = 101');
        const last = JSON.parse(curve.samples).at(-1)[0];
        assert.ok(last <= 3600, `curve still runs to ${last} s for a 3600 s activity (${curve.sample_count} samples)`);
    });

    test('an activity whose start is trimmed gets offsets measured from the new start', async () => {
        const start = Date.now() - 6 * HOUR;
        w.garmin.activities = [activity({ id: 102, start, minutes: 70 })];
        w.garmin.hr = beats(start, start + 70 * MINUTE).map(([ms], i) => [ms, 80 + i]);
        await w.garminCron();
        // Trim the first 10 minutes: start moves 10 min later, elapsed shrinks.
        w.garmin.activities = [activity({ id: 102, start: start + 10 * MINUTE, minutes: 60 })];
        await makeDue();
        await w.garminCron();
        const [curve] = await w.rows('SELECT samples FROM activity_hr WHERE activity_id = 102');
        const samples = JSON.parse(curve.samples);
        // The sample at the new start (old offset 600 s, bpm 85) should now be at offset 0.
        assert.deepEqual(samples[0], [0, 85], `first sample is ${JSON.stringify(samples[0])}`);
    });

    test('an activity that syncs more than 14 days late still gets its curve once history is loaded', async () => {
        const days = 40;
        const firstMs = londonMidnight(shiftDate(today(), -days)) + 18 * HOUR;
        await w.DB.batch([
            w.DB.prepare("INSERT INTO sync_state VALUES ('hevy', 'imported', 'yes')"),
            w.DB.prepare(`INSERT INTO workouts (id, title, start_time, end_time, local_date, updated_at) VALUES ('w1', 'Push', ?, ?, ?, ?)`)
                .bind(new Date(firstMs).toISOString(), new Date(firstMs + HOUR).toISOString(), londonDate(firstMs), new Date(firstMs).toISOString()),
        ]);
        for (let d = 0; d <= days; d++) {
            const date = shiftDate(today(), -d);
            w.garmin.sleep.push(night(date));
            w.garmin.hrv.push(hrvNight(date));
            w.garmin.summaries[date] = summary(date);
        }
        let runs = 0;
        while ((await state('history_done')) !== 'yes' && runs < 40) {
            await makeDue();
            await w.garminCron();
            runs += 1;
        }
        assert.equal(await state('history_done'), 'yes');

        // The watch had not synced for three weeks (a trip): a strength session from 20 days ago arrives now.
        const lateStart = londonMidnight(shiftDate(today(), -20)) + 18 * HOUR;
        w.garmin.activities = [activity({ id: 777, start: lateStart })];
        w.garmin.hr = beats(lateStart - 10 * MINUTE, lateStart + 70 * MINUTE);
        for (let i = 0; i < 4; i++) {
            await makeDue();
            await w.garminCron();
        }
        assert.equal((await w.rows('SELECT COUNT(*) AS n FROM activities WHERE id = 777'))[0].n, 1, 'the activity was saved');
        const status = await (await w.get('/status')).json();
        const curves = await w.rows('SELECT sample_count FROM activity_hr WHERE activity_id = 777');
        assert.equal(curves.length, 1, `no curve after 4 runs; /status hr_pending = ${status.garmin.hr_pending}, history_complete = ${status.garmin.history_complete}`);
    });
});

describe('activities arriving while history loads', () => {
    let w;
    before(async () => { w = await startWorker(); });
    beforeEach(() => w.clear());
    after(() => w.close());

    test('20 new activities mid-load shift the pages; the load skips ahead instead of giving up', async () => {
        const now = Date.now();
        w.hevy.workouts = [workout({ id: 'first', start: new Date(now - 200 * DAY).toISOString() })];
        await w.cron(); // the Hevy import: history_start is 200 days ago
        w.garmin.activities = Array.from({ length: 190 }, (_, i) => activity({ id: 5000 + i, start: now - (i + 3) * DAY, type: 'walking', avgHr: null }));
        await w.garminCron(); // stores history_start
        await w.garminCron(); // the first history unit
        // A watch that had not synced for a while uploads 20 new activities at the top of the list.
        for (let i = 0; i < 20; i++) w.garmin.activities.push(activity({ id: 9000 + i, start: now - 2 * DAY + i * HOUR, type: 'walking', avgHr: null }));
        for (let run = 0; run < 8; run++) await w.garminCron();
        assert.equal((await w.rows('SELECT COUNT(*) AS n FROM activities'))[0].n, 210, 'every activity since history_start is loaded');
        const history = (await w.rows("SELECT value FROM sync_state WHERE source = 'garmin_history' AND key = 'last_error'"))[0]?.value ?? null;
        assert.equal(history, null);
    });

    test('a list that ignores the page offset is still given up, not read forever', async () => {
        const now = Date.now();
        w.hevy.workouts = [workout({ id: 'first', start: new Date(now - 200 * DAY).toISOString() })];
        await w.cron();
        w.garmin.activities = Array.from({ length: 60 }, (_, i) => activity({ id: 5000 + i, start: now - (i + 3) * DAY, type: 'walking', avgHr: null }));
        w.garmin.ignoreStart = true; // the same newest page whatever was asked
        await w.garminCron();
        for (let run = 0; run < 12; run++) await w.garminCron();
        const done = (await w.rows("SELECT value FROM sync_state WHERE source = 'garmin' AND key = 'act_done'"))[0]?.value;
        assert.equal(done, 'yes');
    });
});
