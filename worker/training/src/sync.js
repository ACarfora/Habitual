// Every run (schedule, webhook, refresh button) starts here, and only one runs at a time.

import { writeState } from './db.js';
import { SourceError } from './errors.js';
import { syncHevy, syncHevyNewest } from './hevy.js';

const LOCK_MS = 3 * 60_000;
// For the refresh button only. A webhook always runs, or a workout finished just after a
// scheduled run would wait up to three hours.
const MANUAL_GAP_MS = 60_000;
// Cloudflare stops work 30 seconds after a webhook has been answered.
const TIME_LIMIT_MS = { schedule: 2 * 60_000, manual: 25_000, webhook: 20_000 };

// Takes the lock in one conditional UPDATE, so two runs cannot both succeed.
async function takeLock(db, owner, trigger) {
    const now = Date.now();
    const latestStart = trigger === 'manual' ? now - MANUAL_GAP_MS : now;
    const statements = [];
    // Left set if a run is already going, which tells that run to look once more.
    if (trigger === 'webhook') statements.push(db.prepare('UPDATE sync_lock SET rerun = 1 WHERE id = 1'));
    statements.push(db.prepare(`
        UPDATE sync_lock SET locked_until = ?, started_at = ?, owner = ?, rerun = 0
        WHERE id = 1 AND locked_until <= ? AND started_at <= ?
    `).bind(now + LOCK_MS, now, owner, now, latestStart));
    const results = await db.batch(statements);
    return results.at(-1).meta.changes === 1;
}

// Frees the lock unless a webhook arrived meanwhile. Returns true if one did.
async function freeLockUnlessAsked(db, owner) {
    const [, asked] = await db.batch([
        db.prepare('UPDATE sync_lock SET locked_until = 0, owner = NULL WHERE id = 1 AND owner = ? AND rerun = 0').bind(owner),
        db.prepare('UPDATE sync_lock SET rerun = 0 WHERE id = 1 AND owner = ? AND rerun = 1').bind(owner),
    ]);
    return asked.meta.changes === 1;
}

async function freeLock(db, owner) {
    await db.prepare('UPDATE sync_lock SET locked_until = 0, owner = NULL WHERE id = 1 AND owner = ?').bind(owner).run();
}

// Runs one source and records how it went. Only fixed codes are stored. Returns true if it
// worked. `isExtra` is a second look after a failure: it must not make that failure look fixed.
async function collect(db, source, key, work, isExtra = false) {
    // Written first: if Cloudflare cuts a run off, an attempt with no result is the only trace.
    await writeState(db, source, { last_attempt: new Date().toISOString() }).run();
    const result = {};
    try {
        if (!key) throw new SourceError(`${source}_key_missing`);
        await work();
        if (!isExtra) Object.assign(result, { last_success: new Date().toISOString(), last_error: null });
    } catch (error) {
        result.last_error = error instanceof SourceError ? error.code : 'sync_failed';
    }
    if (Object.keys(result).length) await writeState(db, source, result).run();
    return !result.last_error;
}

// Returns false if another run is going, or a refresh was asked for too soon.
export async function runSync(env, trigger) {
    const db = env.DB;
    const key = (env.HEVY_API_KEY || '').trim();
    const owner = crypto.randomUUID();
    const deadline = Date.now() + TIME_LIMIT_MS[trigger];

    if (!await takeLock(db, owner, trigger)) return false;
    try {
        const worked = await collect(db, 'hevy', key, () => syncHevy(db, key, deadline));
        if (await freeLockUnlessAsked(db, owner) && Date.now() < deadline) {
            await collect(db, 'hevy', key, () => syncHevyNewest(db, key, deadline), !worked);
        }
    } finally {
        await freeLock(db, owner);
    }
    return true;
}
