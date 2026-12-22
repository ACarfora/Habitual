// The Garmin tables and views from migrations/0002_garmin.sql. Invented data only.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { startWorker, workout } from './helpers.js';
import { cleanWorkout } from '../src/hevy.js';
import { saveWorkouts } from '../src/db.js';

const NOW = '2026-12-22T09:00:00.000Z';

// Adds an invented Garmin activity. Only `id` and `start` are needed.
function activitySql(DB, { id, start, minutes = 60, date = start.slice(0, 10), hr = 120, type = 'strength_training', ...rest }) {
    const end = minutes === null ? null : new Date(Date.parse(start) + minutes * 60_000).toISOString();
    const row = {
        id, type_key: type, start_time: start, end_time: end, local_date: date,
        elapsed_s: minutes === null ? null : minutes * 60 + 0.4, avg_hr: hr, max_hr: hr + 30, calories: 300,
        is_manual: 0, fetched_at: NOW, ...rest,
    };
    const columns = Object.keys(row);
    return DB.prepare(`INSERT INTO activities (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).bind(...Object.values(row));
}

describe('Garmin tables and views', () => {
    let w;
    before(async () => { w = await startWorker(); });
    beforeEach(() => w.clear());
    after(() => w.close());

    const run = (sql, ...args) => w.DB.prepare(sql).bind(...args).run();
    const columnsOf = async table => (await w.rows(`SELECT name FROM pragma_table_info(?) ORDER BY cid`, table)).map(r => r.name);
    const saveHevy = (...workouts) => w.DB.batch(saveWorkouts(w.DB, workouts.map(cleanWorkout)));
    const rejects = (promise, message) => assert.rejects(promise, /constraint|CHECK|UNIQUE|NOT NULL|FOREIGN KEY/i, message);

    test('the first migration, already applied to the live database, is never edited', async () => {
        const text = await readFile(new URL('../migrations/0001_init.sql', import.meta.url));
        assert.equal(createHash('sha256').update(text).digest('hex'), '8acb334b2ee1f07300bf7ad2dad73bd368f741633fff29bae9bbd9a2d74190dc');
    });

    test('each table holds exactly the named fields in the design', async () => {
        assert.deepEqual(await columnsOf('activities'), [
            'id', 'type_key', 'parent_type_id', 'start_time', 'end_time', 'local_date',
            'elapsed_s', 'duration_s', 'moving_s', 'distance_m', 'avg_speed_mps', 'calories',
            'avg_hr', 'max_hr', 'zone1_s', 'zone2_s', 'zone3_s', 'zone4_s', 'zone5_s',
            'aerobic_te', 'anaerobic_te', 'te_label', 'moderate_min', 'vigorous_min', 'bb_change',
            'steps', 'total_sets', 'total_reps', 'is_manual', 'fetched_at',
        ]);
        assert.deepEqual(await columnsOf('activity_hr'), ['activity_id', 'samples', 'sample_count', 'complete', 'fetched_at']);
        assert.deepEqual(await columnsOf('daily_summary'), ['date', 'resting_hr', 'bb_at_wake', 'stress_avg', 'steps', 'moderate_min', 'vigorous_min', 'fetched_at']);
        assert.deepEqual(await columnsOf('sleep_nights'), ['date', 'sleep_start', 'sleep_end', 'sleep_s', 'deep_s', 'light_s', 'rem_s', 'awake_s', 'avg_hr', 'score', 'score_label', 'fetched_at']);
        assert.deepEqual(await columnsOf('hrv_nights'), ['date', 'last_night_ms', 'last_night_high_ms', 'weekly_avg_ms', 'baseline_low_ms', 'baseline_high_ms', 'status', 'fetched_at']);
        assert.deepEqual(await columnsOf('weights'), ['date', 'weight_kg', 'measured_at', 'fetched_at']);
        assert.deepEqual(await columnsOf('session_links'), ['workout_id', 'activity_id', 'overlap_s']);
        assert.deepEqual(await columnsOf('garmin_days'), [
            'date', 'summary_at', 'sleep_at', 'hrv_at', 'summary_done', 'sleep_done', 'hrv_done',
            'summary_tries', 'sleep_tries', 'hrv_tries', 'hr_tries',
        ]);
    });

    test('no table has a column for names, places, IDs of people or devices, local times or Garmin text', async () => {
        const tables = (await w.rows(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'`)).map(r => r.name);
        const forbidden = /name|owner|profile|user|uuid|device|lat|lon|location|place|gps|local_time|_local$|feedback|insight|phrase|image|photo|url|temperature|timezone|time_zone/i;
        for (const table of tables) {
            if (['workouts', 'exercises', 'sets', 'exercise_templates', 'unreadable_workouts', 'sync_state', 'sync_lock'].includes(table)) continue;
            for (const column of await columnsOf(table)) assert.doesNotMatch(column, forbidden, `${table}.${column}`);
        }
    });

    test('activities refuse impossible rows', async () => {
        const start = '2026-12-01T18:00:00.000Z';
        await rejects(activitySql(w.DB, { id: 0, start }).run(), 'an ID of 0');
        await rejects(activitySql(w.DB, { id: -5, start }).run(), 'a negative ID');
        await rejects(activitySql(w.DB, { id: 1, start, end_time: '2026-12-01T17:00:00.000Z' }).run(), 'an end before the start');
        await rejects(activitySql(w.DB, { id: 2, start, date: '01/12/2026' }).run(), 'a date that is not YYYY-MM-DD');
        await rejects(activitySql(w.DB, { id: 3, start, is_manual: 2 }).run(), 'is_manual other than 0 or 1');
        await rejects(activitySql(w.DB, { id: 4, start, type: 'x'.repeat(41) }).run(), 'an over-long type');
        await rejects(activitySql(w.DB, { id: 5, start, te_label: 'Y'.repeat(41) }).run(), 'an over-long label');
        await activitySql(w.DB, { id: 6, start, minutes: null }).run();
        assert.equal((await w.rows('SELECT end_time FROM activities WHERE id = 6'))[0].end_time, null, 'no end time is allowed');
    });

    test('heart-rate curves must be valid JSON of bounded size', async () => {
        await activitySql(w.DB, { id: 10, start: '2026-12-01T18:00:00.000Z' }).run();
        const hr = (samples, complete = 1) => run('INSERT INTO activity_hr (activity_id, samples, sample_count, complete, fetched_at) VALUES (10, ?, 1, ?, ?)', samples, complete, NOW);
        await rejects(hr('not json'), 'text that is not JSON');
        await rejects(hr(JSON.stringify(Array(5000).fill([1200, 150]))), 'a curve over 40,000 characters');
        await rejects(hr('[[0,120]]', 3), 'complete other than 0 or 1');
        await hr('[[0,120],[120,131]]');
        await rejects(run(`INSERT INTO activity_hr (activity_id, samples, sample_count, complete, fetched_at) VALUES (999, '[]', 0, 0, ?)`, NOW), 'a curve for an unknown activity');
    });

    test('daily rows need a real date, and weights a sensible kg value', async () => {
        await rejects(run('INSERT INTO daily_summary (date, fetched_at) VALUES (?, ?)', '2026-1-5', NOW));
        await rejects(run('INSERT INTO sleep_nights (date, fetched_at) VALUES (?, ?)', 'yesterday', NOW));
        await rejects(run('INSERT INTO hrv_nights (date, fetched_at) VALUES (?, ?)', '', NOW));
        await rejects(run('INSERT INTO garmin_days (date) VALUES (?)', '2026-12-1'));
        await rejects(run('INSERT INTO sleep_nights (date, score_label, fetched_at) VALUES (?, ?, ?)', '2026-12-01', 'Z'.repeat(21), NOW));
        await rejects(run('INSERT INTO hrv_nights (date, status, fetched_at) VALUES (?, ?, ?)', '2026-12-01', 'Z'.repeat(21), NOW));
        await rejects(run('INSERT INTO weights (date, weight_kg, measured_at, fetched_at) VALUES (?, ?, ?, ?)', '2026-12-01', 80512, NOW, NOW), 'grams stored as kg');
        await rejects(run('INSERT INTO weights (date, weight_kg, measured_at, fetched_at) VALUES (?, ?, ?, ?)', '2026-12-01', 0.08, NOW, NOW), 'kg stored as tonnes');
        await rejects(run('INSERT INTO weights (date, weight_kg, measured_at, fetched_at) VALUES (?, ?, ?, ?)', '2026-12-01', null, NOW, NOW), 'no weight');
        await run('INSERT INTO weights (date, weight_kg, measured_at, fetched_at) VALUES (?, ?, ?, ?)', '2026-12-01', 80.51, NOW, NOW);
        await run('INSERT INTO garmin_days (date) VALUES (?)', '2026-12-01');
        assert.deepEqual((await w.rows('SELECT summary_done, sleep_done, hrv_done, summary_tries, sleep_tries, hrv_tries, hr_tries, summary_at FROM garmin_days'))[0],
            { summary_done: 0, sleep_done: 0, hrv_done: 0, summary_tries: 0, sleep_tries: 0, hrv_tries: 0, hr_tries: 0, summary_at: null });
    });

    test('each workout and each activity is paired at most once', async () => {
        await saveHevy(workout({ id: 'a', start: '2026-12-01T18:00:00+00:00' }), workout({ id: 'b', start: '2026-12-02T18:00:00+00:00' }));
        await w.DB.batch([activitySql(w.DB, { id: 20, start: '2026-12-01T18:01:00.000Z' }), activitySql(w.DB, { id: 21, start: '2026-12-02T18:01:00.000Z' })]);
        await run('INSERT INTO session_links (workout_id, activity_id, overlap_s) VALUES (?, ?, ?)', 'a', 20, 3540);
        await rejects(run('INSERT INTO session_links (workout_id, activity_id, overlap_s) VALUES (?, ?, ?)', 'a', 21, 100), 'a second activity for one workout');
        await rejects(run('INSERT INTO session_links (workout_id, activity_id, overlap_s) VALUES (?, ?, ?)', 'b', 20, 100), 'one activity for two workouts');
        await rejects(run('INSERT INTO session_links (workout_id, activity_id, overlap_s) VALUES (?, ?, ?)', 'b', 21, -1), 'a negative overlap');
        await rejects(run('INSERT INTO session_links (workout_id, activity_id, overlap_s) VALUES (?, ?, ?)', 'nope', 21, 10), 'an unknown workout');
        await rejects(run('INSERT INTO session_links (workout_id, activity_id, overlap_s) VALUES (?, ?, ?)', 'b', 999, 10), 'an unknown activity');
    });

    test('an overlap that rounds to 0 seconds can still be saved, so one odd recording cannot block pairing', async () => {
        await saveHevy(workout({ id: 'z', start: '2026-12-01T18:00:00+00:00' }));
        await activitySql(w.DB, { id: 25, start: '2026-12-01T18:10:00.000Z', minutes: 0.4 / 60 }).run();
        await run('INSERT INTO session_links (workout_id, activity_id, overlap_s) VALUES (?, ?, ?)', 'z', 25, Math.round(0.4));
        assert.equal((await w.rows('SELECT overlap_s FROM session_links'))[0].overlap_s, 0);
    });

    test('the indexes that keep lookups cheap exist', async () => {
        const names = (await w.rows(`SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL AND tbl_name IN ('activities', 'sleep_nights', 'garmin_days') ORDER BY name`)).map(r => r.name);
        assert.deepEqual(names, ['idx_activities_date', 'idx_activities_start', 'idx_days_hrv_new', 'idx_days_sleep_new', 'idx_days_summary_new', 'idx_sleep_end']);
    });

    test('deleting either side removes the pairing, and deleting an activity removes its curve', async () => {
        await saveHevy(workout({ id: 'a', start: '2026-12-01T18:00:00+00:00' }), workout({ id: 'b', start: '2026-12-02T18:00:00+00:00' }));
        await w.DB.batch([activitySql(w.DB, { id: 30, start: '2026-12-01T18:01:00.000Z' }), activitySql(w.DB, { id: 31, start: '2026-12-02T18:01:00.000Z' })]);
        await w.DB.batch([
            w.DB.prepare('INSERT INTO session_links (workout_id, activity_id, overlap_s) VALUES (?, ?, ?), (?, ?, ?)').bind('a', 30, 3540, 'b', 31, 3540),
            w.DB.prepare(`INSERT INTO activity_hr (activity_id, samples, sample_count, complete, fetched_at) VALUES (31, '[[0,120]]', 1, 1, ?)`).bind(NOW),
        ]);
        await run(`DELETE FROM workouts WHERE id = 'a'`);
        assert.deepEqual((await w.rows('SELECT workout_id FROM session_links')).map(r => r.workout_id), ['b']);
        assert.equal((await w.rows('SELECT id FROM activities WHERE id = 30')).length, 1, 'the activity itself stays');
        await run('DELETE FROM activities WHERE id = 31');
        assert.equal((await w.rows('SELECT * FROM session_links')).length, 0);
        assert.equal((await w.rows('SELECT * FROM activity_hr')).length, 0);
        assert.equal((await w.rows(`SELECT id FROM workouts WHERE id = 'b'`)).length, 1, 'the workout itself stays');
    });

    test('editing a workout in Hevy keeps its pairing', async () => {
        await saveHevy(workout({ id: 'a', start: '2026-12-01T18:00:00+00:00', updated: '2026-12-01T19:00:00Z' }));
        await activitySql(w.DB, { id: 40, start: '2026-12-01T18:01:00.000Z' }).run();
        await run('INSERT INTO session_links (workout_id, activity_id, overlap_s) VALUES (?, ?, ?)', 'a', 40, 3540);
        await saveHevy(workout({ id: 'a', start: '2026-12-01T18:00:00+00:00', updated: '2026-12-02T08:00:00Z', title: 'Edited' }));
        assert.equal((await w.rows('SELECT activity_id FROM session_links WHERE workout_id = ?', 'a'))[0]?.activity_id, 40);
    });

    test('a session shows its paired Garmin recording, and an unpaired one shows none', async () => {
        await saveHevy(workout({ id: 'a', start: '2026-12-01T18:00:00+00:00' }), workout({ id: 'b', start: '2026-12-02T18:00:00+00:00' }));
        await activitySql(w.DB, { id: 50, start: '2026-12-01T18:01:00.000Z', hr: 131 }).run();
        await run('INSERT INTO session_links (workout_id, activity_id, overlap_s) VALUES (?, ?, ?)', 'a', 50, 3540);
        const rows = await w.rows('SELECT id, kind, workout_id, exercise_count, paired_id, activity_type, avg_hr, max_hr, calories FROM v_sessions ORDER BY start_time');
        assert.deepEqual(rows[0], { id: 'h-a', kind: 'lift', workout_id: 'a', exercise_count: 1, paired_id: 'g-50', activity_type: 'strength_training', avg_hr: 131, max_hr: 161, calories: 300 });
        assert.deepEqual(rows[1], { id: 'h-b', kind: 'lift', workout_id: 'b', exercise_count: 1, paired_id: null, activity_type: null, avg_hr: null, max_hr: null, calories: null });
    });

    test('the weekly view is unchanged from the first migration', async () => {
        const original = (await readFile(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));
        const body = sql => sql.slice(sql.indexOf('SELECT')).replace(/;\s*$/, '').replace(/\s+/g, ' ').trim();
        const was = original.slice(original.indexOf('CREATE VIEW v_weekly'));
        const now = (await w.rows(`SELECT sql FROM sqlite_master WHERE name = 'v_weekly'`))[0].sql;
        assert.equal(body(now), body(was));
    });

    test('Garmin activities without a Hevy partner are listed on their own', async () => {
        await saveHevy(workout({ id: 'a', start: '2026-12-01T18:00:00+00:00' }));
        await w.DB.batch([
            activitySql(w.DB, { id: 60, start: '2026-12-01T18:01:00.000Z' }),
            activitySql(w.DB, { id: 61, start: '2026-12-03T07:00:00.000Z', type: 'running', minutes: 31, distance_m: 5012 }),
        ]);
        await run('INSERT INTO session_links (workout_id, activity_id, overlap_s) VALUES (?, ?, ?)', 'a', 60, 3540);
        const rows = await w.rows('SELECT * FROM v_activity_sessions');
        assert.deepEqual(rows, [{
            id: 'g-61', kind: 'activity', activity_id: 61, activity_type: 'running',
            start_time: '2026-12-03T07:00:00.000Z', end_time: '2026-12-03T07:31:00.000Z', local_date: '2026-12-03',
            duration_s: 1860, distance_m: 5012, avg_hr: 120, max_hr: 150, calories: 300,
        }]);
    });

    test('daily health joins each source by date', async () => {
        await w.DB.batch([
            w.DB.prepare(`INSERT INTO garmin_days (date) VALUES ('2026-12-01'), ('2026-12-02')`),
            w.DB.prepare(`INSERT INTO daily_summary (date, resting_hr, bb_at_wake, stress_avg, steps, fetched_at) VALUES ('2026-12-01', 51, 78, 30, 9000, ?)`).bind(NOW),
            w.DB.prepare(`INSERT INTO sleep_nights (date, sleep_s, deep_s, score, score_label, avg_hr, fetched_at) VALUES ('2026-12-01', 25200, 5400, 82, 'GOOD', 52.5, ?)`).bind(NOW),
            w.DB.prepare(`INSERT INTO hrv_nights (date, last_night_ms, weekly_avg_ms, status, fetched_at) VALUES ('2026-12-01', 62, 60, 'BALANCED', ?)`).bind(NOW),
            w.DB.prepare(`INSERT INTO weights (date, weight_kg, measured_at, fetched_at) VALUES ('2026-12-02', 80.5, ?, ?)`).bind(NOW, NOW),
        ]);
        const rows = await w.rows('SELECT date, resting_hr, bb_at_wake, sleep_s, sleep_score, sleep_label, hrv_ms, hrv_status, weight_kg FROM v_daily_health ORDER BY date');
        assert.deepEqual(rows, [
            { date: '2026-12-01', resting_hr: 51, bb_at_wake: 78, sleep_s: 25200, sleep_score: 82, sleep_label: 'GOOD', hrv_ms: 62, hrv_status: 'BALANCED', weight_kg: null },
            { date: '2026-12-02', resting_hr: null, bb_at_wake: null, sleep_s: null, sleep_score: null, sleep_label: null, hrv_ms: null, hrv_status: null, weight_kg: 80.5 },
        ]);
    });

    test('7-day averages cover 7 calendar days, not the last 7 weigh-ins', async () => {
        const days = Array.from({ length: 20 }, (_, i) => `2026-11-${String(10 + i).padStart(2, '0')}`);
        await w.DB.batch([
            w.DB.prepare(`INSERT INTO garmin_days (date) SELECT value FROM json_each(?)`).bind(JSON.stringify(days)),
            // Weigh-ins on the 10th, 11th and 27th only: on the 27th the 7 days hold just one.
            w.DB.prepare(`INSERT INTO weights (date, weight_kg, measured_at, fetched_at) VALUES ('2026-11-10', 82, ?, ?), ('2026-11-11', 81, ?, ?), ('2026-11-27', 80, ?, ?)`).bind(NOW, NOW, NOW, NOW, NOW, NOW),
            w.DB.prepare(`INSERT INTO daily_summary (date, resting_hr, fetched_at) VALUES ('2026-11-21', 50, ?), ('2026-11-27', 54, ?)`).bind(NOW, NOW),
        ]);
        const at = async date => (await w.rows('SELECT weight_avg_7d, weigh_ins_7d, resting_hr_avg_7d FROM v_daily_rolling WHERE date = ?', date))[0];
        assert.deepEqual(await at('2026-11-27'), { weight_avg_7d: 80, weigh_ins_7d: 1, resting_hr_avg_7d: 52 });
        assert.deepEqual(await at('2026-11-16'), { weight_avg_7d: 81.5, weigh_ins_7d: 2, resting_hr_avg_7d: null });
        assert.deepEqual(await at('2026-11-17'), { weight_avg_7d: 81, weigh_ins_7d: 1, resting_hr_avg_7d: null }, 'the 10th has dropped out');
        assert.deepEqual(await at('2026-11-18'), { weight_avg_7d: null, weigh_ins_7d: 0, resting_hr_avg_7d: null }, 'so has the 11th');
    });

    test('weekly health uses Monday weeks and counts weigh-ins and nights', async () => {
        // Monday 30 Nov to Sunday 6 Dec 2026, then Monday 7 Dec.
        await w.DB.batch([
            w.DB.prepare(`INSERT INTO garmin_days (date) VALUES ('2026-11-29'), ('2026-11-30'), ('2026-12-03'), ('2026-12-06'), ('2026-12-07')`),
            w.DB.prepare(`INSERT INTO weights (date, weight_kg, measured_at, fetched_at) VALUES ('2026-11-29', 90, ?, ?), ('2026-11-30', 80, ?, ?), ('2026-12-06', 81, ?, ?), ('2026-12-07', 70, ?, ?)`).bind(...Array(8).fill(NOW)),
            w.DB.prepare(`INSERT INTO sleep_nights (date, sleep_s, fetched_at) VALUES ('2026-11-30', 25000, ?), ('2026-12-03', 27000, ?)`).bind(NOW, NOW),
            w.DB.prepare(`INSERT INTO hrv_nights (date, last_night_ms, fetched_at) VALUES ('2026-12-03', 61, ?)`).bind(NOW),
        ]);
        const week = (await w.rows(`SELECT * FROM v_weekly_health WHERE week_start = '2026-11-30'`))[0];
        assert.deepEqual(week, { week_start: '2026-11-30', nights: 2, sleep_s: 26000, hrv_ms: 61, resting_hr: null, weigh_ins: 2, weight_kg: 80.5 });
        assert.deepEqual((await w.rows('SELECT week_start FROM v_weekly_health ORDER BY week_start')).map(r => r.week_start), ['2026-11-23', '2026-11-30', '2026-12-07']);
    });

    test('reading health views stays cheap with two years of data', async () => {
        const days = Array.from({ length: 730 }, (_, i) => new Date(Date.UTC(2025, 0, 1) + i * 86_400_000).toISOString().slice(0, 10));
        const rows = JSON.stringify(days);
        await w.DB.batch([
            w.DB.prepare('INSERT INTO garmin_days (date) SELECT value FROM json_each(?)').bind(rows),
            w.DB.prepare(`INSERT INTO daily_summary (date, resting_hr, steps, fetched_at) SELECT value, 52, 8000, ? FROM json_each(?)`).bind(NOW, rows),
            w.DB.prepare(`INSERT INTO sleep_nights (date, sleep_s, fetched_at) SELECT value, 26000, ? FROM json_each(?)`).bind(NOW, rows),
            w.DB.prepare(`INSERT INTO hrv_nights (date, last_night_ms, fetched_at) SELECT value, 60, ? FROM json_each(?)`).bind(NOW, rows),
            w.DB.prepare(`INSERT INTO weights (date, weight_kg, measured_at, fetched_at) SELECT value, 80, ?, ? FROM json_each(?)`).bind(NOW, NOW, rows),
        ]);
        const cost = async (sql, ...args) => (await w.DB.prepare(sql).bind(...args).all()).meta.rows_read;
        const rolling = await cost('SELECT * FROM v_daily_rolling WHERE date >= ? ORDER BY date', '2026-10-01');
        const daily = await cost('SELECT * FROM v_daily_health WHERE date >= ? ORDER BY date', '2026-10-01');
        const one = await cost('SELECT * FROM v_daily_health WHERE date = ?', '2026-12-01');
        const weekly = await cost('SELECT * FROM v_weekly_health WHERE week_start >= ? ORDER BY week_start', '2026-10-05');
        assert.ok(rolling < 5_000, `92 days of rolling averages read ${rolling} rows`);
        assert.ok(daily < 1_000, `92 days of daily health read ${daily} rows`);
        assert.ok(one < 20, `one day read ${one} rows`);
        assert.ok(weekly < 6_000, `13 weeks of weekly health read ${weekly} rows`);
    });

    test('listing sessions stays cheap now that each one looks up its pairing', async () => {
        const exercises = [{ template: 'T1', sets: Array(4).fill([80, 6]) }];
        const many = Array.from({ length: 300 }, (_, i) => workout({ id: `p${i}`, start: new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString(), exercises }));
        for (let i = 0; i < many.length; i += 50) await saveHevy(...many.slice(i, i + 50));
        await w.DB.batch(many.map((x, i) => activitySql(w.DB, { id: 1000 + i, start: new Date(Date.UTC(2026, 0, 1) + i * 86_400_000 + 60_000).toISOString() })));
        await w.DB.prepare('INSERT INTO session_links (workout_id, activity_id, overlap_s) SELECT ?1 || (value - 1000), value, 3500 FROM json_each(?2)').bind('p', JSON.stringify(many.map((_, i) => 1000 + i))).run();
        const page = await w.DB.prepare('SELECT * FROM v_sessions ORDER BY start_time DESC, workout_id DESC LIMIT 21').all();
        assert.equal(page.results.length, 21);
        assert.equal(page.results[0].paired_id, 'g-1299');
        assert.ok(page.meta.rows_read < 1_000, `a page of sessions read ${page.meta.rows_read} rows`);
    });
});
