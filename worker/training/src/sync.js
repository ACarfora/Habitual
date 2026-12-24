// Every run (Hevy schedule, Garmin schedule, webhook, refresh button) starts here, and only one
// runs at a time.

import { todayLondon } from './dates.js';
import { readState, writeState } from './db.js';
import { SourceError } from './errors.js';
import { LIMITS, garminGate, garminSession } from './garmin-sync.js';
import { syncHevy, syncHevyNewest } from './hevy.js';
import { rePair } from './pairing.js';

// The Garmin schedule, 90 minutes after Hevy's so the two never race for the lock. Must match
// wrangler.toml; a test checks that it does.
export const GARMIN_CRON = '37 1,4,7,10,13,16,19,22 * * *';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const LOCK_MS = 3 * MINUTE;
// For the refresh button only. A webhook always runs, or a workout finished just after a
// scheduled run would wait up to three hours.
const MANUAL_GAP_MS = MINUTE;
// Cloudflare stops work 30 seconds after a webhook has been answered.
const TIME_LIMIT_MS = { schedule: 2 * MINUTE, garmin: 2 * MINUTE, manual: 45_000, webhook: 20_000 };
// Refresh: Hevy stops starting work at 25 s and Garmin at 35 s, leaving time for a second look.
const MANUAL_HEVY_MS = 25_000;
const MANUAL_GARMIN_MS = 35_000;
// A Garmin cron run stops starting calls this long before its deadline, so a webhook that
// arrived meanwhile still gets its Hevy read.
const GARMIN_RESERVE_MS = 20_000;
// Refresh runs Garmin at most this often, and only after an ordinary Hevy pass.
const MANUAL_GARMIN_GAP_MS = 10 * MINUTE;
const MANUAL_GARMIN_PER_DAY = 24;
const ORDINARY_HEVY_CALLS = 6;
// How long Garmin is left alone after each kind of failure.
const COOLDOWN_MS = {
    garmin_rate_limited: HOUR,
    garmin_access_denied: 4 * HOUR,
    garmin_key_rejected: 12 * HOUR,
    garmin_key_missing: 12 * HOUR,
};
// Refresh waits these out, but tries a key again at once, so a renewed key works straight away.
const REFRESH_RESPECTS = ['garmin_rate_limited', 'garmin_access_denied'];

// Cloudflare's free plan allows 50 D1 queries per run, a batch counting as one. Every query a
// run makes goes through this count, so a step starts only if what is left covers it and what
// must follow (design 2.2). Statements reach D1 as D1 made them.
const QUERY_LIMIT = 50;
// What each later step can use at most. The lock's final release (one) is always kept back.
const PAIR_QUERIES = 3;                                       // read, write, and a failure's code
const SECOND_LOOK_QUERIES = 7 + PAIR_QUERIES;                 // two records, the newest page, its exercises; then pairing
const MANUAL_GARMIN_QUERIES = 1 + 2 + LIMITS.manual.queries + 1; // the gap check, two records, the unit, its counts
export function countQueries(db) {
    const original = new WeakMap();
    let used = 0;
    const wrap = statement => {
        const proxy = new Proxy(statement, {
            get(target, prop) {
                if (prop === 'bind') return (...args) => wrap(target.bind(...args));
                if (prop === 'run' || prop === 'all' || prop === 'first' || prop === 'raw') {
                    return (...args) => {
                        used += 1;
                        return target[prop](...args);
                    };
                }
                const value = Reflect.get(target, prop, target);
                return typeof value === 'function' ? value.bind(target) : value;
            },
        });
        original.set(proxy, statement);
        return proxy;
    };
    return {
        prepare: sql => wrap(db.prepare(sql)),
        batch: statements => {
            used += 1;
            return db.batch(statements.map(statement => original.get(statement) ?? statement));
        },
        left: () => QUERY_LIMIT - used,
    };
}

// Takes the lock in one conditional UPDATE, so two runs cannot both succeed. `owed` is true when
// a webhook asked for a second look during a run that ended without giving it (one Cloudflare
// cut off, for instance): a Garmin run then reads Hevy's newest page as well.
async function takeLock(db, owner, trigger) {
    const now = Date.now();
    const latestStart = trigger === 'manual' ? now - MANUAL_GAP_MS : now;
    const statements = [db.prepare('SELECT rerun, locked_until FROM sync_lock WHERE id = 1')];
    // Left set if a run is already going, which tells that run to look once more.
    if (trigger === 'webhook') statements.push(db.prepare('UPDATE sync_lock SET rerun = 1 WHERE id = 1'));
    statements.push(db.prepare(`
        UPDATE sync_lock SET locked_until = ?, started_at = ?, owner = ?, rerun = 0
        WHERE id = 1 AND locked_until <= ? AND started_at <= ?
    `).bind(now + LOCK_MS, now, owner, now, latestStart));
    const results = await db.batch(statements);
    const before = results[0].results[0];
    return { taken: results.at(-1).meta.changes === 1, owed: before?.rerun === 1 && before.locked_until <= now };
}

// A second look owed from an earlier run (taking the lock cleared its request): taken if there
// is time and the queries left cover it, otherwise asked for again, for the next run. Returns
// true if it is to be taken now.
async function owedLook(db, owner, inTime) {
    if (inTime && db.left() >= SECOND_LOOK_QUERIES + 1) return true;
    if (db.left() >= 2) await db.prepare('UPDATE sync_lock SET rerun = 1 WHERE id = 1 AND owner = ?').bind(owner).run();
    return false;
}

// Clears a webhook's request without freeing the lock. Returns true if there was one.
async function takeRerun(db, owner) {
    const result = await db.prepare('UPDATE sync_lock SET rerun = 0 WHERE id = 1 AND owner = ? AND rerun = 1').bind(owner).run();
    return result.meta.changes === 1;
}

// Frees the lock unless a webhook arrived meanwhile. Returns true if one did. When the queries
// left would not cover a second look, the request is left in place for the next run (the lock
// is freed by the caller's last step).
async function freeLockUnlessAsked(db, owner) {
    if (db.left() < 1 + SECOND_LOOK_QUERIES + 1) return false;
    const [, asked] = await db.batch([
        db.prepare('UPDATE sync_lock SET locked_until = 0, owner = NULL WHERE id = 1 AND owner = ? AND rerun = 0').bind(owner),
        db.prepare('UPDATE sync_lock SET rerun = 0 WHERE id = 1 AND owner = ? AND rerun = 1').bind(owner),
    ]);
    return asked.meta.changes === 1;
}

// Re-pairs whatever this run's saves put in the pending range. Run while holding the lock,
// after the run's work and again after any second look, whatever stopped the work. A failure
// is recorded with a fixed code and does not stop the run.
async function pairUp(db) {
    if (db.left() < PAIR_QUERIES + 1) return; // the range stays pending for the next run
    try {
        await rePair(db);
    } catch {
        await writeState(db, 'pairing', { last_error: 'pairing_failed' }).run().catch(() => {});
    }
}

async function freeLock(db, owner) {
    await db.prepare('UPDATE sync_lock SET locked_until = 0, owner = NULL WHERE id = 1 AND owner = ?').bind(owner).run();
}

// Runs one source and records how it went. Only fixed codes are stored. Returns the error code,
// or null if it worked. `isExtra` is a second look after a failure: it must not make that
// failure look fixed. `report` is written with the result; `start` with the first write.
async function collect(db, source, key, work, { isExtra = false, report = {}, start = {} } = {}) {
    // Written first: if Cloudflare cuts a run off, an attempt with no result is the only trace.
    await writeState(db, source, { ...start, last_attempt: new Date().toISOString() }).run();
    let code = null;
    try {
        if (!key) throw new SourceError(`${source}_key_missing`);
        await work();
    } catch (error) {
        code = error instanceof SourceError ? error.code : 'sync_failed';
    }
    const result = { ...report };
    if (code) result.last_error = code;
    else if (!isExtra) Object.assign(result, { last_success: new Date().toISOString(), last_error: null });
    if (Object.keys(result).length) await writeState(db, source, result).run();
    return code;
}

// The recent unit (and, on the schedule, the history unit) in one Garmin session, then one write
// with the run's counts and any pause its failure calls for.
async function runGarmin(db, key, mode, stopAt, due, start = {}) {
    const session = garminSession(db, key, mode, stopAt);
    let stopped = null;
    // Without a key the recent unit is always "run", so the missing key is recorded and paused.
    if (due.recent || !key) {
        stopped = await collect(db, 'garmin', key, () => session.recent(), { report: session.report, start });
    }
    if (due.history && key && !stopped) {
        stopped = await collect(db, 'garmin_history', key, () => session.history(), { report: session.historyReport });
    }
    const after = session.counts();
    if (COOLDOWN_MS[stopped]) {
        Object.assign(after, { cooldown_until: new Date(Date.now() + COOLDOWN_MS[stopped]).toISOString(), cooldown_reason: stopped });
    } else if (session.tokenOk) {
        Object.assign(after, { cooldown_until: null, cooldown_reason: null });
    }
    await writeState(db, 'garmin', after).run();
}

// Whether refresh may run its Garmin unit now. Returns the counters to record with the
// attempt, or null.
async function refreshGarmin(db, hevyCalls, now) {
    if (hevyCalls > ORDINARY_HEVY_CALLS) return null; // Hevy was catching up: leave Garmin to the schedule
    const state = await readState(db, 'garmin');
    if (REFRESH_RESPECTS.includes(state.cooldown_reason) && Date.parse(state.cooldown_until) > now) return null;
    if (state.last_manual && now - Date.parse(state.last_manual) < MANUAL_GARMIN_GAP_MS) return null;
    const day = todayLondon(now);
    const count = state.manual_day === day ? Number(state.manual_count) : 0;
    if (count >= MANUAL_GARMIN_PER_DAY) return null;
    return { last_manual: new Date(now).toISOString(), manual_day: day, manual_count: count + 1 };
}

// Returns false if nothing ran: another run is going, a refresh came too soon, or the Garmin
// schedule found nothing due.
export async function runSync(env, trigger) {
    const db = countQueries(env.DB);
    const hevyKey = (env.HEVY_API_KEY || '').trim();
    const garminKey = (env.GARMIN_API_KEY || '').trim();
    const owner = crypto.randomUUID();
    const started = Date.now();
    const deadline = started + TIME_LIMIT_MS[trigger];

    // One query and no outbound call when nothing is due, which is most slots.
    const due = trigger === 'garmin' ? await garminGate(db, started, Boolean(garminKey)) : null;
    if (due && !due.recent && !due.history) return false;

    const lock = await takeLock(db, owner, trigger);
    if (!lock.taken) return false;
    const hevyNewest = isExtra => collect(db, 'hevy', hevyKey, () => syncHevyNewest(db, hevyKey, deadline), { isExtra });
    try {
        if (trigger === 'garmin') {
            await runGarmin(db, garminKey, 'cron', deadline - GARMIN_RESERVE_MS, due);
            await pairUp(db);
            // A webhook owed from a cut-off run, or one that arrived meanwhile, gets Hevy's newest
            // page, read while the lock is still held. A newest-page read is not a full pass, so
            // it never counts as Hevy succeeding.
            // Past the deadline the request is left in place: the lock's last step frees the lock,
            // and the next run takes the look.
            const inTime = Date.now() < deadline;
            const asked = lock.owed ? await owedLook(db, owner, inTime) : inTime && await freeLockUnlessAsked(db, owner);
            if (asked) {
                await hevyNewest(true);
                await pairUp(db);
            }
            return true;
        }

        const counter = { calls: 0 };
        const hevyDeadline = trigger === 'manual' ? started + MANUAL_HEVY_MS : deadline;
        const hevyError = await collect(db, 'hevy', hevyKey, () => syncHevy(db, hevyKey, hevyDeadline, counter));
        if (trigger === 'manual') {
            // A webhook during the Hevy pass: looked at now if that leaves room to pair and free.
            if (Date.now() < deadline && db.left() >= 1 + SECOND_LOOK_QUERIES + 1 && await takeRerun(db, owner)) {
                await hevyNewest(Boolean(hevyError));
            }
            const garminStop = started + MANUAL_GARMIN_MS;
            const start = Date.now() < garminStop && db.left() >= MANUAL_GARMIN_QUERIES + PAIR_QUERIES + 1
                && await refreshGarmin(db, counter.calls, Date.now());
            if (start) await runGarmin(db, garminKey, 'manual', garminStop, { recent: true, history: false }, start);
        }
        await pairUp(db);
        if (Date.now() < deadline && await freeLockUnlessAsked(db, owner)) {
            await hevyNewest(Boolean(hevyError));
            await pairUp(db);
        }
    } finally {
        await freeLock(db, owner);
    }
    return true;
}
