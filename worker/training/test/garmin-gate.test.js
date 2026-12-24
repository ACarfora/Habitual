// When a Garmin cron slot does work (design 2.7). Pure: the state is passed in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { garminDue } from '../src/garmin-sync.js';
import { GARMIN_CRON } from '../src/sync.js';

const HOUR = 3_600_000;
// 22 Dec 2026, 16:00 London (GMT), outside the morning window.
const AFTERNOON = Date.UTC(2026, 11, 22, 16);
const MORNING = Date.UTC(2026, 11, 22, 8);
const iso = ms => new Date(ms).toISOString();
const fresh = now => ({ last_success: iso(now - HOUR) });
const due = (state, now = AFTERNOON, extra = {}) => garminDue({ state, waitingEnd: null, sleptToday: true, ...extra }, now);

test('the cron in wrangler.toml is the one the Worker listens for', () => {
    const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
    assert.match(toml, /crons = \["7 \*\/3 \* \* \*", "37 1,4,7,10,13,16,19,22 \* \* \*"\]/);
    assert.equal(GARMIN_CRON, '37 1,4,7,10,13,16,19,22 * * *');
});

test('nothing to do: a recent success, no workout waiting, no history, sleep in', () => {
    assert.deepEqual(due(fresh(AFTERNOON)), { recent: false, history: false });
});

test('(a) twice a day: never succeeded, or not for 11 hours', () => {
    assert.deepEqual(due({}), { recent: true, history: false });
    assert.equal(due({ last_success: iso(AFTERNOON - 11 * HOUR - 1) }).recent, true);
    assert.equal(due({ last_success: iso(AFTERNOON - 10 * HOUR) }).recent, false);
});

test('(b) a workout waiting for its watch recording, until a run 2 hours after it ended succeeds', () => {
    const end = AFTERNOON - 3 * HOUR;
    assert.equal(due(fresh(AFTERNOON), AFTERNOON, { waitingEnd: iso(end) }).recent, false, 'last success was after end + 2 h');
    assert.equal(due({ last_success: iso(end + HOUR) }, AFTERNOON, { waitingEnd: iso(end) }).recent, true);
    assert.equal(due({ last_success: iso(end + 2 * HOUR + 1) }, AFTERNOON, { waitingEnd: iso(end) }).recent, false);
});

test('(c) history still loading runs the history unit, and only that', () => {
    assert.deepEqual(due({ ...fresh(AFTERNOON), history_start: '2025-06-01' }), { recent: false, history: true });
    assert.deepEqual(due({ ...fresh(AFTERNOON), history_start: '2025-06-01', history_done: 'yes' }), { recent: false, history: false });
    assert.deepEqual(due({ history_start: '2025-06-01' }), { recent: true, history: true });
});

test('(d) the last recent run was cut short', () => {
    assert.equal(due({ ...fresh(AFTERNOON), recent_incomplete: 'yes' }).recent, true);
});

test("(e) mornings from 07:00 to 14:00 London until last night's sleep is in", () => {
    assert.equal(due(fresh(MORNING), MORNING, { sleptToday: false }).recent, true);
    assert.equal(due(fresh(MORNING), MORNING, { sleptToday: true }).recent, false);
    assert.equal(due(fresh(AFTERNOON), AFTERNOON, { sleptToday: false }).recent, false);
    assert.equal(due(fresh(Date.UTC(2026, 11, 22, 6, 59)), Date.UTC(2026, 11, 22, 6, 59), { sleptToday: false }).recent, false);
    // Summer: 07:30 London is 06:30 UTC.
    const summer = Date.UTC(2026, 6, 1, 6, 30);
    assert.equal(due(fresh(summer), summer, { sleptToday: false }).recent, true);
});

test('a cooldown skips the slot whatever else is due', () => {
    const state = { cooldown_until: iso(AFTERNOON + HOUR), cooldown_reason: 'garmin_rate_limited', history_start: '2025-06-01' };
    assert.deepEqual(due(state, AFTERNOON, { sleptToday: false, waitingEnd: iso(AFTERNOON - 3 * HOUR) }), { recent: false, history: false });
    assert.deepEqual(due({ ...state, cooldown_until: iso(AFTERNOON - 1) }), { recent: true, history: true });
});

test('a pause for a missing key ends as soon as a key is set; other pauses stay', () => {
    const missing = { cooldown_until: iso(AFTERNOON + 10 * HOUR), cooldown_reason: 'garmin_key_missing' };
    assert.deepEqual(due(missing, AFTERNOON, { hasKey: false }), { recent: false, history: false });
    assert.deepEqual(due(missing, AFTERNOON, { hasKey: true }), { recent: true, history: false });
    const rejected = { cooldown_until: iso(AFTERNOON + 10 * HOUR), cooldown_reason: 'garmin_key_rejected' };
    assert.deepEqual(due(rejected, AFTERNOON, { hasKey: true }), { recent: false, history: false });
});
