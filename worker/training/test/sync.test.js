import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startWorker, workout, template, json, SECRETS, HOOK_SECRET, HEVY_KEY } from './helpers.js';
import { syncHevy } from '../src/hevy.js';

const MINUTE = 60_000;
const LEAK = 'LEAKMARKER';
const ago = ms => new Date(Date.now() - ms).toISOString();
// n invented workouts, newest first, one a day, all safely in the past.
const history = (n, options = {}) => Array.from({ length: n }, (_, i) =>
    workout({ id: `w${String(i).padStart(3, '0')}`, start: ago((i + 1) * 24 * 60 * MINUTE), ...options }));

describe('collecting from Hevy', () => {
    let w;
    before(async () => { w = await startWorker(); });
    beforeEach(() => w.clear());
    after(() => w.close());

    const ids = async () => (await w.rows('SELECT id FROM workouts ORDER BY id')).map(r => r.id);
    const state = async key => (await w.rows('SELECT value FROM sync_state WHERE source = ? AND key = ?', 'hevy', key))[0]?.value ?? null;
    const setState = (key, value) => w.DB.prepare('INSERT INTO sync_state VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET value = excluded.value').bind('hevy', key, value).run();
    const status = async () => (await (await w.get('/status')).json()).hevy;
    const called = part => w.hevy.calls.filter(c => c.includes(part)).length;
    const runUntilImported = async (limit = 20) => {
        for (let i = 1; i <= limit; i++) {
            await w.cron();
            if ((await status()).history_complete) return i;
        }
        assert.fail('history never completed');
    };

    test('loads the full history over several runs and matches the count in Hevy', async () => {
        w.hevy.workouts = history(75);
        w.hevy.templates.BENCH001 = template('BENCH001');
        await w.cron();
        assert.equal((await ids()).length, 30);
        assert.equal((await status()).history_complete, false);
        assert.equal(await runUntilImported(), 2);
        const s = await status();
        assert.equal((await ids()).length, 75);
        assert.deepEqual([s.workouts, s.workouts_in_hevy, s.last_error], [75, 75, null]);
        assert.ok(Date.now() - Date.parse(s.last_success) < MINUTE);
    });

    test('an account with no workouts finishes cleanly', async () => {
        await w.cron();
        const s = await status();
        assert.deepEqual([s.history_complete, s.workouts, s.last_error], [true, 0, null]);
    });

    test('exactly one full page does not loop or fail', async () => {
        w.hevy.workouts = history(10);
        await w.cron();
        const s = await status();
        assert.deepEqual([s.history_complete, s.workouts, s.last_error], [true, 10, null]);
    });

    test('an interrupted import carries on from where it stopped', async () => {
        w.hevy.workouts = history(60);
        w.hevy.intercept = url => (url.searchParams.get('page') === '3' ? json({ error: LEAK }, 500) : null);
        await w.cron();
        assert.equal((await ids()).length, 20);
        assert.equal((await status()).last_error, 'hevy_unavailable');
        assert.equal(await state('history_page'), '3');
        w.hevy.intercept = null;
        await runUntilImported();
        assert.equal((await ids()).length, 60);
        assert.equal((await status()).last_error, null);
    });

    test('a new workout arrives on the next run', async () => {
        w.hevy.workouts = history(3);
        await runUntilImported();
        w.hevy.workouts.unshift(workout({ id: 'new', start: ago(90 * MINUTE) }));
        await w.cron();
        assert.ok((await ids()).includes('new'));
    });

    test('an edit to an old workout carries through', async () => {
        w.hevy.workouts = history(25);
        await runUntilImported();
        const old = w.hevy.workouts[20];
        const edited = workout({ id: old.id, start: old.start_time, title: 'Edited', updated: ago(0), exercises: [{ sets: [[99, 1]] }] });
        w.hevy.workouts[20] = edited;
        w.hevy.events = [{ type: 'updated', workout: edited }];
        await w.cron();
        assert.equal((await w.rows('SELECT title FROM workouts WHERE id = ?', old.id))[0].title, 'Edited');
        assert.deepEqual((await w.rows('SELECT weight_kg FROM sets WHERE workout_id = ?', old.id)).map(r => r.weight_kg), [99]);
    });

    test('a deletion carries through, and an older edit of it cannot bring it back', async () => {
        w.hevy.workouts = history(5);
        await runUntilImported();
        const [gone] = w.hevy.workouts.splice(2, 1);
        w.hevy.events = [
            { type: 'updated', workout: { ...gone, updated_at: ago(2000) } },
            { type: 'deleted', id: gone.id, deleted_at: ago(1000) },
        ];
        await w.cron();
        assert.ok(!(await ids()).includes(gone.id));
        assert.equal((await w.rows('SELECT COUNT(*) n FROM sets WHERE workout_id = ?', gone.id))[0].n, 0);
        await w.cron();
        assert.ok(!(await ids()).includes(gone.id));
    });

    test('unchanged workouts are not written again', async () => {
        w.hevy.workouts = history(5);
        await runUntilImported();
        await w.DB.prepare("UPDATE workouts SET title = 'untouched'").run();
        await w.cron();
        assert.equal((await w.rows("SELECT COUNT(*) n FROM workouts WHERE title = 'untouched'"))[0].n, 5);
    });

    test('an older copy never overwrites a newer one', async () => {
        w.hevy.workouts = [workout({ id: 'a', title: 'New', updated: ago(1000) })];
        await w.cron();
        w.hevy.workouts = [workout({ id: 'a', title: 'Old', updated: ago(100_000) })];
        await w.cron();
        assert.equal((await w.rows('SELECT title FROM workouts'))[0].title, 'New');
    });

    test('the edit marker moves only after every page of edits is read', async () => {
        w.hevy.workouts = history(2);
        await runUntilImported();
        const before = ago(60 * MINUTE);
        await setState('cursor', before);
        w.hevy.events = history(25).map((x, i) => ({ type: 'updated', workout: { ...x, updated_at: ago((i + 1) * 1000) } }));
        w.hevy.intercept = url => (url.pathname.endsWith('/events') && url.searchParams.get('page') === '3' ? json({}, 503) : null);
        await w.cron();
        assert.equal(await state('cursor'), before);
        w.hevy.intercept = null;
        await w.cron();
        assert.ok(await state('cursor') > before);
        assert.equal((await ids()).length, 25);
    });

    test('a long list of edits is read over several runs, then the marker moves', async () => {
        w.hevy.workouts = history(1);
        await runUntilImported();
        const before = ago(60 * MINUTE);
        await setState('cursor', before);
        w.hevy.events = history(120).map((x, i) => ({ type: 'updated', workout: { ...x, updated_at: ago((i + 1) * 1000) } }));
        await w.cron();
        await w.cron();
        assert.equal(await state('cursor'), before);
        await w.cron();
        assert.ok(await state('cursor') > before);
        assert.equal((await ids()).length, 120);
    });

    test('the first marker is the time the import started', async () => {
        w.hevy.workouts = history(75);
        const start = Date.now();
        await w.cron();
        const cursor = Date.parse(await state('cursor'));
        assert.ok(cursor <= start && cursor > start - 30 * MINUTE);
    });

    test('a workout missed while pages shifted is found by going round again', async () => {
        w.hevy.workouts = history(45);
        await w.cron();
        const [gone] = w.hevy.workouts.splice(3, 1); // later pages shift up by one
        w.hevy.events = [{ type: 'deleted', id: gone.id, deleted_at: ago(0) }];
        for (let i = 0; i < 6; i++) await w.cron();
        assert.ok((await ids()).includes('w030'));
        assert.equal((await ids()).length, 44);
    });

    test('a count that never matches does not restart the import on every run', async () => {
        w.hevy.workouts = [...history(12), { ...workout({ id: 'broken', start: ago(MINUTE) }), updated_at: null }];
        await runUntilImported();
        w.hevy.calls.length = 0;
        for (let i = 0; i < 4; i++) await w.cron();
        assert.ok(called('/v1/workouts?page=2') <= 1);
        assert.deepEqual([(await status()).unreadable_workouts, (await status()).workouts], [1, 12]);

        // A day later it is still short by the same one, so there is nothing new to look for.
        await setState('history_restarted_at', ago(25 * 60 * MINUTE));
        w.hevy.calls.length = 0;
        for (let i = 0; i < 4; i++) {
            await w.cron();
            assert.equal((await status()).history_complete, true);
        }
        assert.equal(called('/v1/workouts?page=2'), 0);

        // One more goes missing: now it looks again.
        await w.DB.prepare("DELETE FROM workouts WHERE id = 'w011'").run();
        for (let i = 0; i < 3; i++) await w.cron();
        assert.ok((await ids()).includes('w011'));
    });

    test('the unreadable warning clears once Hevy sends a good copy, or the workout is deleted', async () => {
        const broken = id => ({ ...workout({ id, start: ago(MINUTE) }), updated_at: null });
        w.hevy.workouts = [broken('a'), broken('b')];
        await w.cron();
        assert.equal((await status()).unreadable_workouts, 2);
        w.hevy.workouts = [workout({ id: 'a' })];
        w.hevy.events = [{ type: 'deleted', id: 'b', deleted_at: ago(0) }];
        await w.cron();
        assert.equal((await status()).unreadable_workouts, 0);
    });

    test('a deletion holds even if the list of edits is read over two runs', async () => {
        w.hevy.workouts = history(12);
        await runUntilImported();
        const [gone] = w.hevy.workouts.splice(5, 1);
        await setState('cursor', ago(60 * MINUTE));
        const edit = (x, seconds) => ({ type: 'updated', workout: { ...x, updated_at: ago(seconds * 1000) } });
        w.hevy.events = [
            { type: 'deleted', id: gone.id, deleted_at: ago(20 * MINUTE) },
            ...w.hevy.workouts.map((x, i) => edit(x, 1300 + i)),
            edit(gone, 1400),
        ];
        w.hevy.intercept = url => (url.pathname.endsWith('/events') && url.searchParams.get('page') === '2' ? json({}, 503) : null);
        await w.cron();
        w.hevy.intercept = null;
        await w.cron();
        await w.cron();
        assert.ok(!(await ids()).includes(gone.id));
    });

    test('exercise details are looked up once, including ones Hevy no longer has', async () => {
        w.hevy.templates.DIP = template('DIP', 'bodyweight_assisted_reps', 'Dip');
        w.hevy.workouts = [workout({ exercises: [{ template: 'DIP', sets: [[20, 8]] }, { template: 'GONE', sets: [[20, 8]] }] })];
        await w.cron();
        await w.cron();
        assert.equal(called('/exercise_templates/'), 2);
        assert.equal((await w.rows("SELECT type FROM exercise_templates WHERE id = 'DIP'"))[0].type, 'bodyweight_assisted_reps');
    });

    for (const [name, respond] of [
        ['a plain-text "not found"', () => new Response('Exercise template not found', { status: 404 })],
        ['an empty "not found"', () => new Response(null, { status: 404 })],
    ]) {
        test(`${name} for an exercise is saved blank and not asked for again`, async () => {
            w.hevy.intercept = url => (url.pathname.endsWith('/GONE') ? respond() : null);
            w.hevy.workouts = [workout({ exercises: [{ template: 'GONE', sets: [[20, 8]] }] })];
            await w.cron();
            await w.cron();
            assert.equal(called('/exercise_templates/'), 1);
            assert.equal((await status()).last_error, null);
        });
    }

    test('exercises that always fail do not hold up the others or the rest of the run', async () => {
        w.hevy.templates.ZZ = template('ZZ', 'bodyweight_assisted_reps');
        w.hevy.intercept = url => (/\/(A1|A2|A3)$/.test(url.pathname) ? json({ error: LEAK }, 500) : null);
        w.hevy.workouts = [workout({ exercises: ['A1', 'A2', 'A3', 'ZZ'].map(id => ({ template: id, sets: [[20, 8]] })) })];
        await w.cron();
        await w.cron();
        const s = await status();
        assert.deepEqual([s.last_error, s.workouts_in_hevy, s.exercises_pending], [null, 1, 3]);
        assert.equal((await w.rows("SELECT type FROM exercise_templates WHERE id = 'ZZ'"))[0].type, 'bodyweight_assisted_reps');
    });

    test('once out of time, only the newest page is read and progress is kept', async () => {
        w.hevy.workouts = history(40);
        await syncHevy(w.DB, HEVY_KEY, Date.now() - 1);
        assert.deepEqual(w.hevy.calls, ['/v1/workouts?page=1&pageSize=10']);
        assert.equal(await state('history_page'), '1');
        assert.equal((await ids()).length, 10);
    });

    test('a reply that never comes is given up on', async () => {
        w.hevy.intercept = () => new Promise(() => {});
        const start = Date.now();
        await assert.rejects(syncHevy(w.DB, HEVY_KEY, start - 4000), { code: 'hevy_unavailable' });
        assert.ok(Date.now() - start < 3000);
    });

    test('never sends anything but reads, and stays inside the free plan limits', async () => {
        w.hevy.workouts = history(100, { exercises: Array.from({ length: 12 }, (_, i) => ({ template: `T${i}`, sets: [[80, 5]] })) });
        w.hevy.events = history(200).map(x => ({ type: 'updated', workout: { ...x, updated_at: ago(1000) } }));
        const methods = new Set();
        w.hevy.intercept = (url, request) => { methods.add(request.method); return null; };
        await w.cron();
        assert.deepEqual([...methods], ['GET']);
        assert.ok(w.hevy.calls.length <= 40, `${w.hevy.calls.length} calls`);
        assert.equal((await status()).last_error, null);
    });

    for (const [name, respond, code] of [
        ['key refused', () => json({ error: LEAK }, 401), 'hevy_key_rejected'],
        ['too many requests, empty reply', () => new Response(null, { status: 429 }), 'hevy_rate_limited'],
        ['server error', () => new Response(LEAK, { status: 502 }), 'hevy_unavailable'],
        ['no connection', () => { throw new Error(LEAK); }, 'hevy_unavailable'],
        ['redirect', () => new Response(null, { status: 302, headers: { Location: `https://evil.example/${LEAK}` } }), 'hevy_bad_response'],
        ['not JSON', () => new Response(`<html>${LEAK}`), 'hevy_bad_response'],
        ['wrong shape', () => json({ workouts: LEAK, page_count: LEAK }), 'hevy_bad_response'],
        ['moved address', () => json({ error: LEAK }, 404), 'hevy_bad_response'],
    ]) {
        test(`${name}: recorded as a fixed code, nothing leaks, the lock is freed`, async () => {
            w.hevy.workouts = history(1);
            w.hevy.intercept = respond;
            await w.cron();
            const r = await w.get('/status');
            const body = await r.text();
            assert.equal(JSON.parse(body).hevy.last_error, code);
            const dump = JSON.stringify([await w.rows('SELECT * FROM sync_state'), w.logs()]);
            assert.doesNotMatch(body + dump, new RegExp(LEAK));
            w.hevy.intercept = null;
            await w.cron();
            assert.equal((await status()).last_error, null);
            assert.equal((await ids()).length, 1);
        });
    }

    test('a run that is cut off still leaves a record that it started', async () => {
        let during;
        w.hevy.intercept = async () => { during ??= await state('last_attempt'); return null; };
        await w.cron();
        assert.ok(Date.now() - Date.parse(during) < MINUTE);
    });

    test('one broken workout does not block the others', async () => {
        w.hevy.workouts = [...history(3), { id: 'broken', start_time: LEAK, updated_at: ago(0), exercises: [] }];
        await w.cron();
        assert.equal((await ids()).length, 3);
        assert.equal((await status()).unreadable_workouts, 1);
        assert.doesNotMatch(JSON.stringify(w.logs()), new RegExp(LEAK));
    });

    describe('what starts a run', () => {
        const hook = () => w.server.fetch('/hooks/hevy', { method: 'POST', body: '{"workoutId":"ignored"}', headers: { Authorization: HOOK_SECRET } });
        const eventually = async check => {
            for (let i = 0; i < 100; i++) { if (await check()) return true; await new Promise(r => setTimeout(r, 30)); }
            return false;
        };

        test('a webhook collects the new workout', async () => {
            w.hevy.workouts = [workout({ id: 'hooked' })];
            const r = await hook();
            assert.equal(r.status, 200);
            assert.ok(await eventually(async () => (await ids()).includes('hooked')));
            assert.ok(!w.hevy.calls.some(c => c.includes('ignored')));
        });

        test('a webhook answers before Hevy has replied', async () => {
            let release;
            const gate = new Promise(r => { release = r; });
            w.hevy.intercept = async () => { await gate; return null; };
            const r = await hook();
            assert.equal(r.status, 200);
            release();
            assert.ok(await eventually(async () => Boolean((await status()).last_success)));
        });

        test('a webhook straight after a run still collects at once', async () => {
            await w.cron();
            w.hevy.workouts = [workout({ id: 'soon' })];
            await hook();
            assert.ok(await eventually(async () => (await ids()).includes('soon')));
        });

        test('a second look does not hide that the main run failed', async () => {
            w.hevy.intercept = async url => {
                if (!url.pathname.endsWith('/events')) return null;
                w.hevy.workouts = [workout({ id: 'late' })];
                await hook();
                return json({}, 500);
            };
            await w.cron();
            assert.ok((await ids()).includes('late'));
            const s = await status();
            assert.deepEqual([s.last_error, s.last_success], ['hevy_unavailable', null]);
        });

        test('a webhook during a run makes that run look again', async () => {
            let first = true;
            w.hevy.intercept = async url => {
                if (first && url.pathname === '/v1/workouts/count') {
                    first = false;
                    w.hevy.workouts = [workout({ id: 'late' })];
                    await hook();
                    await new Promise(r => setTimeout(r, 200));
                }
                return null;
            };
            await w.cron();
            assert.ok((await ids()).includes('late'));
        });

        test('refresh runs at most once a minute', async () => {
            assert.deepEqual(await (await w.post('/sync')).json(), { started: true });
            const calls = w.hevy.calls.length;
            assert.deepEqual(await (await w.post('/sync')).json(), { started: false });
            assert.equal(w.hevy.calls.length, calls);
            await w.DB.prepare('UPDATE sync_lock SET started_at = ?').bind(Date.now() - 61_000).run();
            assert.deepEqual(await (await w.post('/sync')).json(), { started: true });
        });

        test('runs never overlap', async () => {
            let running = 0, most = 0;
            w.hevy.intercept = async () => {
                running += 1; most = Math.max(most, running);
                await new Promise(r => setTimeout(r, 20));
                running -= 1;
                return null;
            };
            await Promise.all([w.cron(), w.cron(), w.post('/sync'), w.post('/sync')]);
            assert.equal(most, 1);
        });

        test('a lock left by a crashed run expires', async () => {
            w.hevy.workouts = history(1);
            await w.DB.prepare("UPDATE sync_lock SET locked_until = ?, owner = 'crashed'").bind(Date.now() + MINUTE).run();
            await w.cron();
            assert.deepEqual(await ids(), []);
            await w.DB.prepare('UPDATE sync_lock SET locked_until = ?').bind(Date.now() - 1).run();
            await w.cron();
            assert.deepEqual(await ids(), ['w000']);
        });
    });
});

describe('without a Hevy key', () => {
    test('the run is skipped with a clear code and Hevy is never called', async () => {
        const { HEVY_API_KEY, ...rest } = SECRETS;
        const w = await startWorker(rest);
        try {
            await w.cron();
            const { hevy } = await (await w.get('/status')).json();
            assert.deepEqual([hevy.configured, hevy.last_error, hevy.last_success], [false, 'hevy_key_missing', null]);
            assert.deepEqual(w.hevy.calls, []);
        } finally { await w.close(); }
    });
});
