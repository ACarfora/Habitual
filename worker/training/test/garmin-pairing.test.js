// Pairing through the real Worker: saves widen the pending range, and every run re-pairs it at
// the end. Invented data only.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startWorker, workout, activity, night, hrvNight, summary, londonDate, londonMidnight, shiftDate, json, HOOK_SECRET } from './helpers.js';
import { widenPairing } from '../src/db.js';
import { rePair } from '../src/pairing.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const iso = ms => new Date(ms).toISOString();

describe('pairing workouts with Garmin recordings', () => {
    let w;
    before(async () => { w = await startWorker(); });
    beforeEach(() => w.clear());
    after(() => w.close());

    const links = async () => (await w.rows('SELECT workout_id, activity_id FROM session_links ORDER BY workout_id'))
        .map(r => `${r.workout_id}:${r.activity_id}`);
    const range = async () => Object.fromEntries((await w.rows("SELECT key, value FROM sync_state WHERE source = 'pairing'")).map(r => [r.key, r.value]));
    const makeDue = () => w.DB.prepare("DELETE FROM sync_state WHERE source = 'garmin' AND key IN ('last_success', 'cooldown_until', 'cooldown_reason')").run();
    const hevyWorkout = (id, start, minutes = 60, extra = {}) => workout({ id, start: iso(start), minutes, ...extra });
    const edit = (old, changes) => workout({ id: old.id, start: old.start_time, updated: iso(Date.now()), ...changes });

    test('a Garmin run pairs a workout with its watch recording, and the range is then cleared', async () => {
        const start = Date.now() - 5 * HOUR;
        w.hevy.workouts = [hevyWorkout('w1', start)];
        await w.cron();
        w.garmin.activities = [activity({ id: 101, start: start + 2 * MINUTE }), activity({ id: 102, start: start - 2 * DAY, type: 'walking' })];
        await w.garminCron();
        assert.deepEqual(await links(), ['w1:101']);
        assert.deepEqual(await range(), {});
    });

    test('a workout saved after its recording is paired by the Hevy run that saves it', async () => {
        const start = Date.now() - 5 * HOUR;
        w.garmin.activities = [activity({ id: 101, start })];
        await w.garminCron();
        w.hevy.workouts = [hevyWorkout('w1', start + MINUTE)];
        await w.cron();
        assert.deepEqual(await links(), ['w1:101']);
    });

    test('a recording with a long pause pairs by its elapsed time, not its timer', async () => {
        const start = Date.now() - 5 * HOUR;
        w.hevy.workouts = [hevyWorkout('w1', start)];
        await w.cron();
        // 101: an hour on the clock, 20 minutes on the timer. 102: 35 minutes without a pause.
        w.garmin.activities = [activity({ id: 101, start, duration: 1200 }), activity({ id: 102, start: start + 25 * MINUTE, minutes: 35 })];
        await w.garminCron();
        assert.deepEqual(await links(), ['w1:101']);
    });

    test('moving a workout in Hevy re-pairs its old day and its new one', async () => {
        const day3 = Date.now() - 3 * DAY;
        const day1 = Date.now() - DAY;
        w.hevy.workouts = [hevyWorkout('w0', day3 + 30 * MINUTE), hevyWorkout('w1', day3)];
        await w.cron();
        w.garmin.activities = [activity({ id: 102, start: day1 }), activity({ id: 101, start: day3 })];
        await w.garminCron();
        assert.deepEqual(await links(), ['w1:101']);

        const moved = edit(w.hevy.workouts[1], { start: iso(day1) });
        w.hevy.workouts[1] = moved;
        w.hevy.events = [{ type: 'updated', workout: moved }];
        await w.cron();
        assert.deepEqual(await links(), ['w0:101', 'w1:102']);
    });

    test('deleting a workout in Hevy frees its recording for another workout', async () => {
        const start = Date.now() - 2 * DAY;
        w.hevy.workouts = [hevyWorkout('w0', start + 30 * MINUTE), hevyWorkout('w1', start)];
        await w.cron();
        w.garmin.activities = [activity({ id: 101, start })];
        await w.garminCron();
        assert.deepEqual(await links(), ['w1:101']);

        const [gone] = w.hevy.workouts.splice(1, 1);
        w.hevy.events = [{ type: 'deleted', id: gone.id, deleted_at: iso(Date.now()) }];
        await w.cron();
        assert.deepEqual(await links(), ['w0:101']);
    });

    test('a recording deleted in Garmin frees its workout for the next best one', async () => {
        const start = Date.now() - 2 * DAY;
        w.hevy.workouts = [hevyWorkout('w1', start)];
        await w.cron();
        w.garmin.activities = [
            activity({ id: 102, start: start + 25 * MINUTE }), activity({ id: 101, start }),
            activity({ id: 50, start: start - 5 * DAY, type: 'walking' }), // older, so the deletion is past its margin
        ];
        await w.garminCron();
        assert.deepEqual(await links(), ['w1:101']);

        w.garmin.activities = w.garmin.activities.filter(a => a.activityId !== 101);
        await makeDue();
        await w.garminCron();
        assert.deepEqual(await links(), ['w1:102']);
    });

    test('a run stopped by Garmin still pairs what it saved', async () => {
        const start = Date.now() - 5 * HOUR;
        w.hevy.workouts = [hevyWorkout('w1', start)];
        await w.cron();
        w.garmin.activities = [activity({ id: 101, start })];
        w.garmin.intercept = url => (url.pathname.startsWith('/usersummary') ? new Response(null, { status: 429 }) : null);
        await w.garminCron();
        assert.equal((await w.rows("SELECT value FROM sync_state WHERE source = 'garmin' AND key = 'last_error'"))[0].value, 'garmin_rate_limited');
        assert.deepEqual(await links(), ['w1:101']);
    });

    test('a link across the edge of the window is kept, even when a closer match sits inside it', async () => {
        const edge = Date.now() - 10 * DAY;
        await w.DB.batch([
            w.DB.prepare(`INSERT INTO workouts (id, title, start_time, end_time, local_date, updated_at) VALUES
                ('outside', 'x', ?1, ?2, '2026-01-01', ?1), ('inside', 'x', ?3, ?4, '2026-01-01', ?3)`)
                .bind(iso(edge - 2 * MINUTE), iso(edge + 58 * MINUTE), iso(edge + MINUTE), iso(edge + 61 * MINUTE)),
            w.DB.prepare(`INSERT INTO activities (id, start_time, end_time, local_date, avg_hr, fetched_at) VALUES
                (7, ?1, ?2, '2026-01-01', 120, ?1)`).bind(iso(edge + MINUTE), iso(edge + 61 * MINUTE)),
            w.DB.prepare("INSERT INTO session_links VALUES ('outside', 7, 3420)"),
            // The window starts a day before the range: just after 'outside' starts.
            w.DB.prepare("INSERT INTO sync_state VALUES ('pairing', 'from', ?1), ('pairing', 'to', ?1)").bind(iso(edge + DAY)),
        ]);
        await w.cron();
        assert.deepEqual(await links(), ['outside:7']);
        assert.deepEqual(await range(), {});
    });

    test('a range longer than 120 days is paired over several runs, newest first', async () => {
        const rows = [];
        for (let d = 10; d <= 310; d += 30) {
            const start = Date.now() - d * DAY;
            rows.push(
                w.DB.prepare(`INSERT INTO workouts (id, title, start_time, end_time, local_date, updated_at) VALUES (?1, 'x', ?2, ?3, '2026-01-01', ?2)`)
                    .bind(`d${d}`, iso(start), iso(start + HOUR)),
                w.DB.prepare(`INSERT INTO activities (id, start_time, end_time, local_date, avg_hr, fetched_at) VALUES (?1, ?2, ?3, '2026-01-01', 120, ?2)`)
                    .bind(d, iso(start), iso(start + HOUR)),
            );
        }
        rows.push(w.DB.prepare("INSERT INTO sync_state VALUES ('pairing', 'from', ?), ('pairing', 'to', ?)").bind(iso(Date.now() - 320 * DAY), iso(Date.now())));
        await w.DB.batch(rows);

        await w.cron();
        assert.deepEqual((await links()).length, 4, 'the newest 120 days: days 10, 40, 70 and 100');
        assert.ok((await range()).to < iso(Date.now() - 110 * DAY));
        await w.cron();
        await w.cron();
        assert.equal((await links()).length, 11);
        assert.deepEqual(await range(), {});
    });

    test('two saves in one batch both widen the range', async () => {
        await w.DB.batch([
            widenPairing(w.DB, { from: '2026-03-05T10:00:00.000Z', to: '2026-03-05T11:00:00.000Z' }),
            widenPairing(w.DB, { from: '2026-03-01T10:00:00.000Z', to: '2026-03-02T11:00:00.000Z' }),
            widenPairing(w.DB, { from: '2026-03-03T10:00:00.000Z', to: '2026-03-09T11:00:00.000Z' }),
        ]);
        assert.deepEqual(await range(), { from: '2026-03-01T10:00:00.000Z', to: '2026-03-09T11:00:00.000Z' });
    });

    test('a paired walk gets its heart-rate curve; an unpaired one does not', async () => {
        const start = Date.now() - 90 * MINUTE;
        w.hevy.workouts = [hevyWorkout('w1', start)];
        await w.cron();
        w.garmin.activities = [
            activity({ id: 101, start, type: 'walking' }),
            activity({ id: 102, start: start - DAY, type: 'walking' }),
        ];
        const beats = [];
        for (let t = start - DAY - 10 * MINUTE; t <= start + 70 * MINUTE; t += 2 * MINUTE) beats.push([t, 110]);
        w.garmin.hr = beats;
        await w.garminCron();
        assert.deepEqual(await links(), ['w1:101']);
        // Paired before the run reads its heart-rate queue, so the curve comes in the same run.
        assert.deepEqual((await w.rows('SELECT activity_id FROM activity_hr')).map(r => r.activity_id), [101]);
    });

    test('an activity saved again unchanged does not widen the range', async () => {
        w.garmin.activities = [activity({ id: 101, start: Date.now() - 3 * DAY })];
        await w.garminCron();
        assert.deepEqual(await range(), {});
        // Today's summary is read after the activity page is saved and before re-pairing.
        let during = null;
        w.garmin.intercept = async url => {
            if (url.pathname.startsWith('/usersummary')) during = await range();
            return null;
        };
        await makeDue();
        await w.garminCron();
        assert.deepEqual(during, {}, 'nothing changed, so nothing to re-pair');
    });

    test('a Garmin recording edited to start elsewhere is re-paired', async () => {
        const start = Date.now() - 2 * DAY;
        w.hevy.workouts = [hevyWorkout('a', start), hevyWorkout('b', start + 3 * HOUR)];
        await w.cron();
        w.garmin.activities = [activity({ id: 101, start }), activity({ id: 50, start: start - 5 * DAY, type: 'walking' })];
        await w.garminCron();
        assert.deepEqual(await links(), ['a:101']);
        w.garmin.activities[0] = activity({ id: 101, start: start + 3 * HOUR });
        await makeDue();
        await w.garminCron();
        assert.deepEqual(await links(), ['b:101']);
    });

    test('a webhook run pairs the workout it saves', async () => {
        const start = Date.now() - 5 * HOUR;
        w.garmin.activities = [activity({ id: 101, start })];
        await w.garminCron();
        w.hevy.workouts = [hevyWorkout('w1', start)];
        const r = await w.server.fetch('/hooks/hevy', { method: 'POST', body: '{}', headers: { Authorization: HOOK_SECRET } });
        assert.equal(r.status, 200);
        for (let i = 0; i < 100 && !(await links()).length; i++) await new Promise(res => setTimeout(res, 30));
        assert.deepEqual(await links(), ['w1:101']);
    });

    // ---- Review of step 4 ----

    test('a workout moved by months in Hevy leaves its old recording for the one it now overlaps', async () => {
        const old = Date.now() - 200 * DAY;
        const now = Date.now() - 5 * HOUR;
        w.hevy.workouts = [hevyWorkout('w1', old, 60, { updated: iso(Date.now() - DAY) })];
        await w.cron();
        await w.DB.batch([
            w.DB.prepare(`INSERT INTO activities (id, start_time, end_time, local_date, avg_hr, fetched_at)
                          VALUES (1, ?1, ?2, '2026-01-01', 120, ?1), (2, ?3, ?4, '2026-01-01', 120, ?3)`)
                .bind(iso(old), iso(old + HOUR), iso(now), iso(now + HOUR)),
            w.DB.prepare("INSERT INTO session_links VALUES ('w1', 1, 3600)"),
        ]);
        const moved = hevyWorkout('w1', now, 60, { updated: iso(Date.now()) });
        w.hevy.workouts = [moved];
        w.hevy.events = [{ type: 'updated', workout: moved }];
        for (let i = 0; i < 4; i++) await w.cron();
        assert.deepEqual(await links(), ['w1:2']);
        assert.deepEqual(await range(), {});
    });

    test('a small move across the edge of a chunk, while a long range is pending, re-pairs', async () => {
        const recent = Date.now() - 5 * HOUR;
        const before = Date.now() - 122 * DAY;
        const after = Date.now() - 118 * DAY;
        w.hevy.workouts = [hevyWorkout('w1', before, 60, { updated: iso(Date.now() - DAY) }), hevyWorkout('w9', recent)];
        await w.cron();
        await w.DB.batch([
            w.DB.prepare(`INSERT INTO activities (id, start_time, end_time, local_date, avg_hr, fetched_at)
                          VALUES (101, ?1, ?2, '2026-01-01', 120, ?1), (102, ?3, ?4, '2026-01-01', 120, ?3)`)
                .bind(iso(before), iso(before + HOUR), iso(after), iso(after + HOUR)),
            w.DB.prepare("INSERT INTO session_links VALUES ('w1', 101, 3600)"),
            w.DB.prepare("DELETE FROM sync_state WHERE source = 'pairing'"),
            // A history load is pending: from 300 days ago to the newest workout.
            w.DB.prepare("INSERT INTO sync_state VALUES ('pairing', 'from', ?1), ('pairing', 'to', ?2)").bind(iso(Date.now() - 300 * DAY), iso(recent + HOUR)),
        ]);
        const moved = hevyWorkout('w1', after, 60, { updated: iso(Date.now()) });
        w.hevy.workouts[0] = moved;
        w.hevy.events = [{ type: 'updated', workout: moved }];
        for (let i = 0; i < 4; i++) await w.cron();
        assert.deepEqual(await links(), ['w1:102']);
    });

    test('a recording moved by months in Garmin leaves its old workout for the one it now overlaps', async () => {
        const old = Date.now() - 130 * DAY;
        const now = Date.now() - 5 * HOUR;
        w.hevy.workouts = [hevyWorkout('was', old), hevyWorkout('is', now)];
        await w.cron();
        await w.DB.batch([
            w.DB.prepare(`INSERT INTO activities (id, type_key, start_time, end_time, local_date, elapsed_s, avg_hr, fetched_at)
                          VALUES (101, 'strength_training', ?1, ?2, ?3, 3600, 120, ?1)`).bind(iso(old), iso(old + HOUR), londonDate(old)),
            w.DB.prepare("INSERT INTO session_links VALUES ('was', 101, 3600)"),
            w.DB.prepare("DELETE FROM sync_state WHERE source = 'pairing'"),
        ]);
        w.garmin.activities = [activity({ id: 101, start: now })];
        for (let i = 0; i < 3; i++) {
            await makeDue();
            await w.garminCron();
        }
        assert.deepEqual(await links(), ['is:101']);
    });

    test('the watch recording beats a copy without heart rate, through the Worker', async () => {
        const start = Date.now() - 5 * HOUR;
        w.hevy.workouts = [hevyWorkout('w1', start)];
        await w.cron();
        w.garmin.activities = [activity({ id: 101, start, avgHr: null }), activity({ id: 102, start: start + 3 * MINUTE })];
        await w.garminCron();
        assert.deepEqual(await links(), ['w1:102']);
    });

    test('a recording moved by days in Garmin is re-paired at its new day', async () => {
        const start = Date.now() - 4 * DAY;
        w.hevy.workouts = [hevyWorkout('a', start), hevyWorkout('b', start + 3 * DAY)];
        await w.cron();
        w.garmin.activities = [activity({ id: 101, start }), activity({ id: 50, start: start - 5 * DAY, type: 'walking' })];
        await w.garminCron();
        assert.deepEqual(await links(), ['a:101']);
        w.garmin.activities[0] = activity({ id: 101, start: start + 3 * DAY });
        await makeDue();
        await w.garminCron();
        assert.deepEqual(await links(), ['b:101']);
    });

    test('a recording trimmed in Garmin (same start, earlier end) is re-paired', async () => {
        const start = Date.now() - 2 * DAY;
        w.hevy.workouts = [hevyWorkout('w1', start)];
        await w.cron();
        w.garmin.activities = [activity({ id: 101, start }), activity({ id: 102, start: start + 5 * MINUTE, minutes: 55 })];
        await w.garminCron();
        assert.deepEqual(await links(), ['w1:101']);
        w.garmin.activities[0] = activity({ id: 101, start, minutes: 20 });
        await makeDue();
        await w.garminCron();
        assert.deepEqual(await links(), ['w1:102']);
    });

    test('a recording that gains heart rate is re-paired', async () => {
        const start = Date.now() - 2 * DAY;
        w.hevy.workouts = [hevyWorkout('w1', start)];
        await w.cron();
        w.garmin.activities = [activity({ id: 101, start, avgHr: null }), activity({ id: 102, start: start + 2 * MINUTE, minutes: 58, avgHr: null })];
        await w.garminCron();
        assert.deepEqual(await links(), ['w1:101']);
        w.garmin.activities[1] = activity({ id: 102, start: start + 2 * MINUTE, minutes: 58 });
        await makeDue();
        await w.garminCron();
        assert.deepEqual(await links(), ['w1:102']);
    });

    test('a Garmin run that owes a Hevy read pairs what that read saved', async () => {
        const start = Date.now() - 5 * HOUR;
        w.garmin.activities = [activity({ id: 101, start })];
        w.hevy.workouts = [hevyWorkout('w1', start)];
        await w.DB.prepare('UPDATE sync_lock SET rerun = 1, locked_until = 0 WHERE id = 1').run();
        await w.garminCron();
        assert.ok(w.hevy.calls.length > 0, 'the owed Hevy read ran');
        assert.deepEqual(await links(), ['w1:101']);
    });

    test('a webhook during a Hevy run: what the second look saves is paired in the same run', async () => {
        const start = Date.now() - 5 * HOUR;
        w.garmin.activities = [activity({ id: 101, start })];
        await w.garminCron();
        w.hevy.workouts = [hevyWorkout('old', start - 3 * DAY)];
        let fired = false;
        w.hevy.intercept = async url => {
            // The full pass's last step: a webhook arrives now, for a workout saved just now.
            if (!url.pathname.startsWith('/v1/exercise_templates') || fired) return null;
            fired = true;
            w.hevy.workouts.push(hevyWorkout('w1', start));
            await w.DB.prepare('UPDATE sync_lock SET rerun = 1 WHERE id = 1').run();
            return null;
        };
        await w.cron();
        assert.ok(fired, 'the webhook arrived during the run');
        assert.equal((await w.rows("SELECT id FROM workouts WHERE id = 'w1'")).length, 1, 'the second look saved it');
        assert.deepEqual(await links(), ['w1:101']);
    });

    test('a pairing failure is recorded, does not stop the run, and clears once pairing works', async () => {
        const start = Date.now() - 5 * HOUR;
        w.garmin.activities = [activity({ id: 101, start })];
        await w.garminCron();
        w.hevy.workouts = [hevyWorkout('w1', start)];
        await w.DB.prepare("CREATE TRIGGER no_links BEFORE INSERT ON session_links BEGIN SELECT RAISE(ABORT, 'x'); END").run();
        try {
            await w.cron();
        } finally {
            await w.DB.prepare('DROP TRIGGER no_links').run();
        }
        let status = await (await w.get('/status')).json();
        assert.equal(status.garmin.pairing_error, 'pairing_failed');
        assert.ok(status.hevy.last_success, 'Hevy still succeeded');
        assert.equal(status.hevy.last_error, null);
        assert.deepEqual(await links(), []);
        w.hevy.workouts.push(hevyWorkout('w2', start - 3 * DAY));
        await w.cron();
        status = await (await w.get('/status')).json();
        assert.equal(status.garmin.pairing_error, null);
        assert.deepEqual(await links(), ['w1:101']);
    });

    test('a paired copy across midnight whose second day never reads is given up, and history finishes', async () => {
        const today = londonDate(Date.now());
        const first = londonMidnight(shiftDate(today, -30)) + 18 * HOUR;
        const dayA = shiftDate(today, -20);
        const dayB = shiftDate(dayA, 1);
        const late = londonMidnight(dayA) + 23 * HOUR + 30 * MINUTE;
        await w.DB.batch([
            w.DB.prepare("INSERT INTO sync_state VALUES ('hevy', 'imported', 'yes')"),
            w.DB.prepare(`INSERT INTO workouts (id, title, start_time, end_time, local_date, updated_at) VALUES ('w1', 'Push', ?, ?, ?, ?)`)
                .bind(iso(first), iso(first + HOUR), londonDate(first), iso(first)),
            w.DB.prepare(`INSERT INTO workouts (id, title, start_time, end_time, local_date, updated_at) VALUES ('late', 'Late', ?, ?, ?, ?)`)
                .bind(iso(late), iso(late + HOUR), dayA, iso(late)),
        ]);
        for (let d = 0; d <= 30; d++) {
            const date = shiftDate(today, -d);
            w.garmin.sleep.push(night(date));
            w.garmin.hrv.push(hrvNight(date));
            w.garmin.summaries[date] = summary(date);
        }
        // Hevy's own copy in Garmin Connect, without heart rate: paired in the second pass.
        w.garmin.activities = [activity({ id: 500, start: late, avgHr: null })];
        w.garmin.intercept = url => (url.pathname === '/wellness-service/wellness/dailyHeartRate' && url.searchParams.get('date') === dayB
            ? json({ calendarDate: dayB }) // a shape we do not know: a bad reply
            : null);
        const done = async () => (await w.rows("SELECT value FROM sync_state WHERE source = 'garmin' AND key = 'history_done'"))[0]?.value;
        for (let runs = 0; runs < 12 && (await done()) !== 'yes'; runs++) await w.garminCron();
        assert.deepEqual(await links(), ['late:500']);
        assert.equal(await done(), 'yes');
        const reads = w.garmin.calls.filter(c => c.path.includes('dailyHeartRate') && c.path.includes(dayB)).length;
        assert.ok(reads <= 3, `the failing day was read ${reads} times`);
    });

    test('a pairing failure during a Garmin run does not stop it', async () => {
        const start = Date.now() - 5 * HOUR;
        w.hevy.workouts = [hevyWorkout('w1', start)];
        await w.cron();
        w.garmin.activities = [activity({ id: 101, start })];
        await w.DB.prepare("CREATE TRIGGER no_links BEFORE INSERT ON session_links BEGIN SELECT RAISE(ABORT, 'x'); END").run();
        try {
            await w.garminCron();
        } finally {
            await w.DB.prepare('DROP TRIGGER no_links').run();
        }
        const { garmin } = await (await w.get('/status')).json();
        assert.equal(garmin.last_error, null);
        assert.ok(garmin.last_success, 'the Garmin run succeeded');
        assert.equal(garmin.pairing_error, 'pairing_failed');
        assert.equal(garmin.activities, 1);
        await makeDue();
        await w.garminCron();
        assert.deepEqual(await links(), ['w1:101']);
    });

    test('a long backlog still finishes when new saves keep arriving', async () => {
        const now = Date.now();
        const workouts = [];
        const recordings = [];
        for (let i = 0, t = now - 3 * 365 * DAY; t < now - 2 * DAY; i++, t += 1.5 * DAY) {
            workouts.push({ id: `w${i}`, start_time: iso(t), end_time: iso(t + HOUR), local_date: iso(t).slice(0, 10) });
            recordings.push({ id: 1000 + i, start_time: iso(t - MINUTE), end_time: iso(t + HOUR + MINUTE), local_date: iso(t).slice(0, 10) });
        }
        await w.DB.batch([
            w.DB.prepare(`INSERT INTO workouts (id, title, start_time, end_time, local_date, duration_s, updated_at)
                SELECT value ->> 'id', 'x', value ->> 'start_time', value ->> 'end_time', value ->> 'local_date', 3600, value ->> 'end_time' FROM json_each(?)`).bind(JSON.stringify(workouts)),
            w.DB.prepare(`INSERT INTO activities (id, start_time, end_time, local_date, avg_hr, fetched_at)
                SELECT value ->> 'id', value ->> 'start_time', value ->> 'end_time', value ->> 'local_date', 120, 'x' FROM json_each(?)`).bind(JSON.stringify(recordings)),
            widenPairing(w.DB, { from: recordings[0].start_time, to: recordings.at(-1).end_time }), // what a history load leaves pending
        ]);
        // Eight passes, then a new save today, over and over.
        for (let cycle = 1; cycle <= 6; cycle++) {
            for (let pass = 0; pass < 8; pass++) await rePair(w.DB);
            const t = now - cycle * 10 * MINUTE;
            await w.DB.batch([widenPairing(w.DB, { from: iso(t), to: iso(t + 5 * MINUTE) })]);
        }
        const linked = (await w.rows('SELECT COUNT(*) AS n FROM session_links'))[0].n;
        assert.equal(linked, workouts.length, 'every workout is paired, the oldest included');
    });
});
