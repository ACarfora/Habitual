// Cloudflare's free plan allows 50 D1 queries per run, a batch counting as one. These runs go
// through a database that refuses the 51st, as Cloudflare does. Invented data only.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startWorker, workout, activity, night, hrvNight, summary, weighIn, londonDate, shiftDate, template, SECRETS } from './helpers.js';
import { runSync, countQueries } from '../src/sync.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const iso = ms => new Date(ms).toISOString();
const beats = (from, to) => Array.from({ length: Math.floor((to - from) / 120_000) + 1 }, (_, i) => [from + i * 120_000, 120]);

// The real database, refusing every query after `limit`.
function capped(db, limit) {
    const original = new WeakMap();
    const seen = { used: 0, refused: 0 };
    const spend = () => {
        seen.used += 1;
        if (seen.used > limit) {
            seen.refused += 1;
            throw new Error('Too many API requests by single worker invocation');
        }
    };
    const wrap = statement => {
        const proxy = new Proxy(statement, {
            get(target, prop) {
                if (prop === 'bind') return (...args) => wrap(target.bind(...args));
                if (['run', 'all', 'first', 'raw'].includes(prop)) return (...args) => { spend(); return target[prop](...args); };
                const value = Reflect.get(target, prop, target);
                return typeof value === 'function' ? value.bind(target) : value;
            },
        });
        original.set(proxy, statement);
        return proxy;
    };
    return {
        seen,
        prepare: sql => wrap(db.prepare(sql)),
        batch: async statements => { spend(); return db.batch(statements.map(s => original.get(s) ?? s)); },
    };
}

describe('queries per run', () => {
    let w;
    before(async () => { w = await startWorker(); });
    beforeEach(() => w.clear());
    after(() => w.close());

    test('the count goes through to D1 unchanged and counts each call and batch once', async () => {
        const db = countQueries(w.DB);
        assert.equal(db.left(), 50);
        await db.prepare("INSERT INTO sync_state VALUES ('t', 'a', '1')").run();
        assert.equal(await db.prepare("SELECT value FROM sync_state WHERE source = ? AND key = 'a'").bind('t').first('value'), '1');
        const [one, two] = await db.batch([db.prepare('SELECT 1 AS n'), db.prepare('SELECT ? AS n').bind(2)]);
        assert.deepEqual([one.results[0].n, two.results[0].n], [1, 2]);
        assert.equal((await db.prepare('SELECT 3 AS n').all()).results[0].n, 3);
        assert.equal(db.left(), 46);
    });

    test('a refresh at its busiest stays within 50 queries and frees the lock', async () => {
        w.hevy.templates = { BENCH001: template('BENCH001') };
        const base = Date.now() - 20 * DAY;
        w.hevy.workouts = Array.from({ length: 5 }, (_, i) => workout({ id: `old${i}`, start: iso(base + i * DAY) }));
        await w.cron(); // the import
        await w.cron();
        // 40 edits since the marker: four pages of events.
        w.hevy.events = Array.from({ length: 40 }, (_, i) => ({
            type: 'updated', workout: workout({ id: `e${i}`, start: iso(base - (i + 1) * DAY), updated: iso(Date.now()) }),
        }));
        const start = Date.now() - 5 * HOUR;
        const today = londonDate(Date.now());
        w.garmin.activities = [activity({ id: 101, start }), activity({ id: 103, start: start - DAY })];
        w.garmin.hr = [...beats(start - DAY - 10 * MINUTE, start - DAY + 70 * MINUTE), ...beats(start - 10 * MINUTE, start + 70 * MINUTE)];
        w.garmin.summaries[today] = summary(today);
        w.garmin.sleep = [night(today), night(shiftDate(today, -1))];
        w.garmin.hrv = [hrvNight(today)];
        w.garmin.weights = [weighIn(today)];
        // A webhook during the Hevy pass and another during Garmin, each for a new workout with six
        // new exercises; and pairing fails, so each pass also writes its error.
        let hooks = 0;
        const newWorkout = k => {
            const exercises = Array.from({ length: 6 }, (_, j) => ({ template: `T${k}${j}`, sets: [[50, 5]] }));
            for (let j = 0; j < 6; j++) w.hevy.templates[`T${k}${j}`] = template(`T${k}${j}`);
            w.hevy.workouts.push(workout({ id: `new${k}`, start: iso(Date.now() - (k + 1) * HOUR), exercises }));
        };
        w.hevy.intercept = async url => {
            if (url.pathname === '/v1/workouts/count' && hooks === 0) {
                hooks += 1;
                newWorkout(1);
                await w.DB.prepare('UPDATE sync_lock SET rerun = 1').run();
            }
            return null;
        };
        w.garmin.intercept = async url => {
            if (url.pathname.startsWith('/usersummary') && hooks === 1) {
                hooks += 1;
                newWorkout(2);
                await w.DB.prepare('UPDATE sync_lock SET rerun = 1').run();
            }
            return null;
        };
        await w.DB.prepare("CREATE TRIGGER no_links BEFORE INSERT ON session_links BEGIN SELECT RAISE(ABORT, 'x'); END").run();
        await w.DB.prepare('UPDATE sync_lock SET started_at = 0').run(); // the last run was more than a minute ago
        const db = capped(w.DB, 50);
        try {
            await runSync({ ...SECRETS, DB: db }, 'manual');
        } finally {
            await w.DB.prepare('DROP TRIGGER no_links').run();
        }
        assert.equal(hooks, 2, 'both webhooks arrived');
        assert.equal(db.seen.refused, 0, `the run asked for ${db.seen.used} queries`);
        assert.equal(await w.DB.prepare('SELECT locked_until FROM sync_lock').first('locked_until'), 0, 'the lock is free');
        // The second webhook's workout is saved, or its read is left for the next run.
        const saved = (await w.rows("SELECT id FROM workouts WHERE id = 'new2'")).length === 1;
        const owed = await w.DB.prepare('SELECT rerun FROM sync_lock').first('rerun') === 1;
        assert.ok(saved || owed, 'the second webhook is not lost');
    });

    test('a webhook that arrives as a run passes its deadline is left for the next run, not dropped', async t => {
        w.hevy.workouts = [workout({ id: 'a', start: iso(Date.now() - 30 * HOUR) })];
        await w.cron();
        await w.cron();
        t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
        w.hevy.intercept = async url => {
            if (url.pathname !== '/v1/workouts/count') return null;
            w.hevy.workouts.push(workout({ id: 'late', start: iso(Date.now() - HOUR) }));
            await w.DB.prepare('UPDATE sync_lock SET rerun = 1').run(); // its webhook finds the lock held
            t.mock.timers.tick(25_000); // Hevy was slow: the run is now past its 20-second limit
            return null;
        };
        await runSync({ ...SECRETS, DB: w.DB }, 'webhook');
        t.mock.timers.reset();
        const saved = (await w.rows("SELECT id FROM workouts WHERE id = 'late'")).length === 1;
        const owed = await w.DB.prepare('SELECT rerun FROM sync_lock').first('rerun') === 1;
        assert.ok(saved || owed, 'the second webhook is not lost');
        assert.equal(await w.DB.prepare('SELECT locked_until FROM sync_lock').first('locked_until'), 0, 'the lock is free');
    });

    test('a look owed from an earlier run stays owed when the Garmin run ends past its deadline', async t => {
        w.garmin.activities = [activity({ id: 101, start: Date.now() - 5 * HOUR })];
        await w.DB.prepare('UPDATE sync_lock SET rerun = 1, locked_until = 0 WHERE id = 1').run();
        t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
        w.garmin.intercept = async url => {
            if (url.pathname.startsWith('/activitylist-service')) t.mock.timers.tick(150_000); // Garmin was slow
            return null;
        };
        await runSync({ ...SECRETS, DB: w.DB }, 'garmin');
        t.mock.timers.reset();
        assert.equal(w.hevy.calls.length, 0, 'no time was left for the look');
        assert.equal(await w.DB.prepare('SELECT rerun FROM sync_lock').first('rerun'), 1, 'still owed');
        assert.equal(await w.DB.prepare('SELECT locked_until FROM sync_lock').first('locked_until'), 0, 'the lock is free');
    });
});
