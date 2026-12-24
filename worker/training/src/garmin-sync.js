// Garmin runs: when one is due (the gate), and the units that read Garmin and save what they
// find. Requests and cleaning are in garmin.js. The token stays inside garminSession(): it is
// passed to request() and never stored, logged or put on the run object, whose counts are saved.

import { addDays, todayLondon, toLocalDate } from './dates.js';
import {
    countTries, deleteHrvNotIn, deleteMissingActivities, deleteSleepNotIn, fillDays, gateReads, heartRateQueue,
    historyTodo, reopenHistory, markHrv, markSleep, markSummary, recentTodo, resetHeartRateTries, saveActivities, saveHeartRate,
    saveHrv, saveSleep, saveSummary, saveWeights, setHistoryStart, writeState,
} from './db.js';
import { SourceError } from './errors.js';
import { rePair } from './pairing.js';
import {
    OverBudget, cleanActivity, cleanHrv, cleanSleep, cleanSummary, cleanWeights, cutHeartRate, getToken, paths, request,
} from './garmin.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const KB = 1024;

// Per run. Cloudflare's free plan allows 50 calls and 50 queries per invocation; the rest is
// held back for the lock, the state writes and a Hevy read if a webhook arrives meanwhile.
// `bytes` is what a run plans to parse (CPU); `ceiling` is the most it will ever parse.
export const LIMITS = {
    cron: { calls: 30, queries: 28, bytes: 256 * KB, ceiling: 384 * KB },
    // Room for page 1, today's summary, a week of sleep and HRV and one day of heart rate.
    manual: { calls: 7, queries: 12, bytes: 192 * KB, ceiling: 192 * KB },
};
// Expected reply sizes, checked before each call. A starting guess, to tune from measurements.
const TYPICAL = { page10: 50 * KB, page20: 100 * KB, heartRate: 60 * KB, summary: 10 * KB, weight: 10 * KB };
const nightsSize = (nights, each) => Math.max(10 * KB, nights * each);

const RECENT_DAYS = 14;     // the recent unit re-reads days not yet done within this window
const RECENT_PAGE = 10;     // activities per page, recent unit
const HISTORY_PAGE = 20;    // activities per page, history unit (the probe confirmed 20 works)
const OVERLAP = 2;          // items shared by neighbouring pages, so a deletion cannot skip one
const MAX_TRIES = 3;
// A deletion leaves alone activities within a day of the oldest one read: Garmin may list by
// local time, so one just past the last page can start later than the last item (design 14).
const DELETE_MARGIN = DAY;
// Failures that say nothing about the page or date asked for, so its try is given back.
const NOT_ITS_FAULT = new Set(['garmin_rate_limited', 'garmin_access_denied']);

// ---- The gate (design 2.7) ----

const londonHour = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hourCycle: 'h23' });

// Which units a Garmin cron slot should run. Pure, for testing. A pause because no key was
// set ends as soon as one is (`hasKey`); every other pause runs its course.
export function garminDue({ state, waitingEnd, sleptToday, hasKey = false }, now) {
    const paused = state.cooldown_until && Date.parse(state.cooldown_until) > now
        && !(hasKey && state.cooldown_reason === 'garmin_key_missing');
    if (paused) return { recent: false, history: false };
    const lastSuccess = state.last_success ? Date.parse(state.last_success) : 0;
    const hour = Number(londonHour.format(new Date(now)));
    const recent = now - lastSuccess > 11 * HOUR                                          // (a) twice a day
        || (waitingEnd != null && lastSuccess < Date.parse(waitingEnd) + 2 * HOUR)        // (b) after a workout
        || state.recent_incomplete === 'yes'                                              // (d) cut short last time
        || (hour >= 7 && hour < 14 && !sleptToday);                                       // (e) last night's sleep
    const history = Boolean(state.history_start) && state.history_done !== 'yes';         // (c)
    return { recent, history };
}

// One query, no outbound call.
export async function garminGate(db, now = Date.now(), hasKey = false) {
    const [state, waiting, slept] = await db.batch(gateReads(db, now, todayLondon(now)));
    return garminDue({
        state: Object.fromEntries(state.results.map(row => [row.key, row.value])),
        waitingEnd: waiting.results[0]?.end_time ?? null,
        sleptToday: slept.results.length > 0,
        hasKey,
    }, now);
}

// ---- Running inside the limits ----

const SKIPPED = Symbol('skipped'); // out of budget: left for the next run
const FAILED = Symbol('failed');   // a bad reply: recorded for its step, the run carries on

function startRun(db, limits, stopAt) {
    return {
        db, limits, stopAt,
        used: { calls: 0, queries: 0, bytes: 0 },
        pending: [],  // saves waiting to go out with the next query
        out: null,    // the report the current unit writes its step results to
        skipped: false,
    };
}

async function query(run, statements) {
    run.used.queries += 1;
    return run.db.batch(statements);
}

// Sends the waiting saves together with `statements`, as one query. Returns the results of
// `statements` only.
async function flush(run, statements = []) {
    const all = [...run.pending, ...statements];
    const skip = run.pending.length;
    run.pending = [];
    if (!all.length) return [];
    return (await query(run, all)).slice(skip);
}

// A call may start if one is left, enough queries are left (by default two: the one before the
// call and the final save; an activity page saves at once, so it needs three), the reply is
// expected to fit the byte plan, and there is time.
const can = (run, typical, queries = 2) => run.used.calls < run.limits.calls && run.used.queries + queries <= run.limits.queries
    && run.used.bytes + typical <= run.limits.bytes && Date.now() < run.stopAt;
// A read of D1 alone, between calls: it and the final save.
const canQuery = run => run.used.queries + 2 <= run.limits.queries;

const ok = (run, step) => {
    if (run.out[`err_${step}`] === undefined) run.out[`err_${step}`] = null;
};
const fail = (run, step, code) => { run.out[`err_${step}`] = code; };

// A step's own failure is recorded and returns FAILED; anything that stops the run is rethrown.
function stepFailure(run, step, error) {
    if (error instanceof SourceError && !error.stopsRun) {
        fail(run, step, error.code);
        return FAILED;
    }
    throw error;
}

// One Garmin read. `tries` are counted before the call, in the same query as the waiting saves.
async function read(run, token, step, path, { typical, emptyOk = false, tries = null, queries = 2 }) {
    if (!can(run, typical, queries)) {
        run.skipped = true;
        return SKIPPED;
    }
    await flush(run, tries ? [countTries(run.db, tries.source, tries.dates, 1)] : []);
    run.used.calls += 1;
    try {
        const { data, bytes } = await request(token, path, {
            deadline: run.stopAt, emptyOk, maxBytes: run.limits.ceiling - run.used.bytes,
        });
        run.used.bytes += bytes;
        return data;
    } catch (error) {
        run.used.bytes += error.bytes ?? 0;
        if (error instanceof OverBudget || NOT_ITS_FAULT.has(error.code)) {
            if (tries) run.pending.push(countTries(run.db, tries.source, tries.dates, -1)); // not this date's fault
        }
        if (error instanceof OverBudget) {
            run.skipped = true;
            return SKIPPED;
        }
        return stepFailure(run, step, error);
    }
}

function datesBetween(from, to) {
    const dates = [];
    for (let date = from; date <= to; date = addDays(date, 1)) dates.push(date);
    return dates;
}
const later = (a, b) => (a > b ? a : b);
// Whether any item in a reply carries a date in [from, to]: an item without one is a shape we
// do not know.
const anyDated = (items, from, to) => items.some(item => typeof item?.calendarDate === 'string'
    && item.calendarDate >= from && item.calendarDate <= to);
const earlier = (a, b) => (a < b ? a : b);

// A date is done once read two or more days later and it had data, or once read 14 days later
// (a day the watch was not worn). Until then the recent unit reads it again.
const marks = (dates, withData, today) => dates.map(date => ({
    date, done: today >= addDays(date, 2) && (withData.has(date) || today >= addDays(date, RECENT_DAYS)) ? 1 : 0,
}));

// ---- Steps ----

// Reads and saves one page of activities. With `deletions`, the page is part of a read that
// started at offset 0: what it lists is noted, and deleteMissing() acts on it after the last page.
async function activityPage(run, token, offset, limit, { deletions = null } = {}) {
    const data = await read(run, token, 'activities', paths.activities(offset, limit), {
        typical: limit > 10 ? TYPICAL.page20 : TYPICAL.page10, queries: 3,
    });
    if (typeof data === 'symbol') return data;
    if (!Array.isArray(data)) return stepFailure(run, 'activities', new SourceError('garmin_bad_response', false));

    const now = new Date().toISOString();
    const rows = [];
    let sorted = true;
    for (const raw of data) {
        const row = cleanActivity(raw, now);
        if (!row) continue;
        if (rows.length && row.start_time > rows.at(-1).start_time) sorted = false;
        rows.push(row);
    }
    const ids = data.map(raw => raw?.activityId).filter(id => Number.isSafeInteger(id) && id > 0);
    const oldest = rows.length ? Date.parse(rows.at(-1).start_time) : null;

    const statements = saveActivities(run.db, rows);
    if (deletions) {
        deletions.keep.push(...ids);
        deletions.sorted &&= sorted && (deletions.oldest === null || oldest === null || oldest <= deletions.oldest);
        if (oldest !== null) deletions.oldest = Math.min(deletions.oldest ?? oldest, oldest);
    }
    const [unseen] = await flush(run, statements);
    ok(run, 'activities');
    return { count: data.length, oldest: rows.length ? Math.min(...rows.map(r => Date.parse(r.start_time))) : null, unseen: unseen.results[0].unseen };
}

// Activities Garmin no longer lists, from pages read in one run starting at offset 0. Only a
// sorted, non-empty read can say what is gone, and only for activities a day newer than the
// oldest one it reached. Sent with the final save, after every page has been checked.
function deleteMissing(run, deletions) {
    if (!deletions.sorted || deletions.oldest === null) return;
    run.pending.push(...deleteMissingActivities(run.db, new Date(deletions.oldest + DELETE_MARGIN).toISOString(), deletions.keep));
}

async function readSummary(run, token, date, today) {
    const data = await read(run, token, 'summary', paths.summary(date), { typical: TYPICAL.summary, tries: { source: 'summary', dates: [date] } });
    if (typeof data === 'symbol') return data;
    let row;
    try {
        row = cleanSummary(data, date, new Date().toISOString());
    } catch (error) {
        return stepFailure(run, 'summary', error);
    }
    ok(run, 'summary');
    if (row) run.pending.push(saveSummary(run.db, row));
    run.pending.push(markSummary(run.db, new Date().toISOString(), marks([date], new Set(row ? [date] : []), today)));
    return true;
}

async function readSleep(run, token, from, to, today) {
    const dates = datesBetween(from, to);
    const data = await read(run, token, 'sleep', paths.sleep(from, to), {
        typical: nightsSize(dates.length, 2 * KB), tries: { source: 'sleep', dates },
    });
    if (typeof data === 'symbol') return data;
    let rows;
    try {
        rows = cleanSleep(data, from, to, new Date().toISOString());
    } catch (error) {
        return stepFailure(run, 'sleep', error);
    }
    if (Array.isArray(data) && data.length && !anyDated(data, from, to)) return stepFailure(run, 'sleep', new SourceError('garmin_bad_response', false));
    ok(run, 'sleep');
    // A night is deleted only when the same reply gave at least one night we could read.
    if (rows.length) run.pending.push(saveSleep(run.db, rows), deleteSleepNotIn(run.db, from, to, rows.map(r => r.date)));
    run.pending.push(markSleep(run.db, new Date().toISOString(), marks(dates, new Set(rows.map(r => r.date)), today)));
    return true;
}

async function readHrv(run, token, from, to, today) {
    const dates = datesBetween(from, to);
    const data = await read(run, token, 'hrv', paths.hrv(from, to), {
        typical: nightsSize(dates.length, KB), emptyOk: true, tries: { source: 'hrv', dates },
    });
    if (typeof data === 'symbol') return data;
    let rows;
    try {
        rows = cleanHrv(data, from, to, new Date().toISOString());
    } catch (error) {
        return stepFailure(run, 'hrv', error);
    }
    if (data?.hrvSummaries?.length && !anyDated(data.hrvSummaries, from, to)) return stepFailure(run, 'hrv', new SourceError('garmin_bad_response', false));
    ok(run, 'hrv');
    if (rows.length) run.pending.push(saveHrv(run.db, rows), deleteHrvNotIn(run.db, from, to, rows.map(r => r.date)));
    run.pending.push(markHrv(run.db, new Date().toISOString(), marks(dates, new Set(rows.map(r => r.date)), today)));
    return true;
}

async function readWeights(run, token, from, to) {
    const data = await read(run, token, 'weight', paths.weights(from, to), { typical: TYPICAL.weight });
    if (typeof data === 'symbol') return data;
    let rows;
    try {
        ({ rows } = cleanWeights(data, from, to, new Date().toISOString()));
    } catch (error) {
        return stepFailure(run, 'weight', error);
    }
    ok(run, 'weight');
    if (rows.length) run.pending.push(saveWeights(run.db, rows));
    return true;
}

// Heart-rate curves for queued activities, reading at most `maxDates` London dates (plus up to
// two neighbouring device days when abroad). An activity is saved only once every day it
// touches has been read, so a curve split over two days is stored whole.
async function readHeartRates(run, token, queue, maxDates) {
    const wanted = [];
    const dates = [];
    for (const item of queue) {
        const need = [...new Set([toLocalDate(item.start_time), toLocalDate(item.end_time)])];
        const extra = need.filter(date => !dates.includes(date));
        if (dates.length + extra.length > maxDates) continue;
        dates.push(...extra);
        wanted.push({ ...item, need: new Set(need), got: new Set(), samples: [], failed: false });
    }
    const toRead = dates.sort().reverse();
    const read_ = new Set();
    let abroad = 0;
    while (toRead.length) {
        const date = toRead.shift();
        const waiting = wanted.filter(a => a.need.has(date) && !a.failed);
        if (!waiting.length || read_.has(date)) continue;
        // Read a day only if the budget also covers the rest of at least one activity's days:
        // a curve is saved whole or not at all, so a half-read one would waste the call.
        const fewest = Math.min(...waiting.map(a => [...a.need].filter(d => !a.got.has(d)).length));
        if (!can(run, fewest * TYPICAL.heartRate)) {
            run.skipped = true;
            break;
        }
        const data = await read(run, token, 'hr', paths.heartRate(date), { typical: TYPICAL.heartRate, tries: { source: 'hr', dates: [date] } });
        if (data === SKIPPED) break;
        let cut;
        if (data !== FAILED) {
            try {
                cut = cutHeartRate(data, waiting);
            } catch (error) {
                stepFailure(run, 'hr', error);
            }
        }
        if (!cut) {
            waiting.forEach(a => { a.failed = true; });
            continue;
        }
        ok(run, 'hr');
        read_.add(date);
        for (const a of waiting) {
            a.got.add(date);
            a.samples.push(...(cut.byActivity.get(a.id)?.samples ?? []));
            // The device's day for this date does not cover the whole activity: it was
            // recorded in another time zone, so the neighbouring day holds the rest.
            if (cut.spanStart && cut.spanEnd && abroad < 2) {
                const start = Date.parse(a.start_time);
                const end = Date.parse(a.end_time);
                for (const next of [start < cut.spanStart ? addDays(date, -1) : null, end >= cut.spanEnd ? addDays(date, 1) : null]) {
                    if (next && !a.need.has(next) && !read_.has(next)) {
                        a.need.add(next);
                        toRead.push(next);
                        abroad += 1;
                    }
                }
            }
        }
    }

    const now = new Date().toISOString();
    const rows = [];
    for (const a of wanted) {
        if (a.failed || [...a.need].some(date => !a.got.has(date))) continue;
        const byOffset = new Map(a.samples.map(([offset, bpm]) => [offset, bpm]));
        const samples = [...byOffset].sort((x, y) => x[0] - y[0]);
        const length = (Date.parse(a.end_time) - Date.parse(a.start_time)) / 1000;
        const last = samples.at(-1)?.[0];
        rows.push({
            activity_id: a.id, samples: JSON.stringify(samples), sample_count: samples.length,
            complete: last !== undefined && length - last <= 180 ? 1 : 0, fetched_at: now,
        });
    }
    if (rows.length) run.pending.push(saveHeartRate(run.db, rows));
    // Every day read without error gets its tries back, whether or not a curve could be saved.
    if (read_.size) run.pending.push(resetHeartRateTries(run.db, [...read_]));
}

// ---- Units ----

// Newest activities first, then recovery, heart rate, and the rest in order of importance, so
// a budget stop drops the least useful steps (design 2.4). `manual` is the refresh button's
// smaller unit: no extra pages, summaries or weight.
async function recentUnit(run, token, state, todo, manual) {
    const today = todayLondon();
    const last = addDays(today, 1); // ranges end tomorrow, so today is never missed abroad
    const deletions = { keep: [], oldest: null, sorted: true };

    const first = await activityPage(run, token, 0, RECENT_PAGE, { deletions });
    if (manual) deleteMissing(run, deletions);
    if (todo.summaries.includes(today)) await readSummary(run, token, today, today);
    const weekAgo = addDays(today, -6);
    await readSleep(run, token, manual ? weekAgo : earlier(todo.sleepFrom ?? weekAgo, weekAgo), last, today);
    await readHrv(run, token, manual ? weekAgo : earlier(todo.hrvFrom ?? weekAgo, weekAgo), last, today);

    if (!canQuery(run)) {
        run.skipped = true;
        return finishRecent(run, {}, manual);
    }
    await pairEarly(run);
    // The window's curves first. Once the history load is done, curves never fetched from before
    // the window come next: an activity that synced weeks late, or an old one newly paired.
    const recentFrom = state.history_start ? later(state.history_start, addDays(today, -RECENT_DAYS + 1)) : addDays(today, -RECENT_DAYS + 1);
    const older = state.history_start && state.history_done === 'yes';
    const [queue, late] = await flush(run, [
        heartRateQueue(run.db, recentFrom, last, false),
        ...(older ? [heartRateQueue(run.db, state.history_start, addDays(recentFrom, -1), true)] : []),
    ]);
    await readHeartRates(run, token, [...queue.results, ...(late?.results ?? [])], manual ? 2 : 3);
    if (manual) return finishRecent(run, {}, manual);

    // More pages while the newest page was all recent or held activities not seen before.
    const progress = {};
    let page = first;
    let offset = 0;
    for (let n = 1; n < 3 && typeof page === 'object' && page.count === RECENT_PAGE
        && (page.unseen > 0 || page.oldest > Date.now() - 3 * DAY); n++) {
        offset += page.count - OVERLAP;
        page = await activityPage(run, token, offset, RECENT_PAGE, { deletions });
    }
    deleteMissing(run, deletions);
    if (typeof page === 'object' && page.count === RECENT_PAGE && page.unseen > 0) {
        // A long gap (a holiday): carry on from here next time.
        Object.assign(progress, { act_resume: offset + page.count - OVERLAP });
    } else if (state.act_resume) {
        let resume = Number(state.act_resume);
        progress.act_resume = null;
        for (let n = 0; n < 2; n++) {
            const more = await activityPage(run, token, resume, RECENT_PAGE);
            if (typeof more !== 'object') {
                progress.act_resume = String(resume);
                break;
            }
            if (more.unseen === 0 || more.count < RECENT_PAGE) break;
            resume += more.count - OVERLAP;
            progress.act_resume = String(resume);
        }
    }

    // The newest day still open (usually yesterday) and the oldest, so no day with late data
    // leaves the 14-day window unread.
    const others = [...new Set([todo.summaries.find(d => d !== today), todo.oldestSummary])].filter(d => d && d !== today);
    for (const date of others) await readSummary(run, token, date, today);
    await readWeights(run, token, addDays(today, -RECENT_DAYS + 1), last);
    finishRecent(run, progress, manual);
}

// Pairs what this run has saved before the heart-rate queue is read, so a walk or a copy
// without heart rate that was just paired gets its curve in this run (the queue takes paired
// activities). Two queries, left out when they would not fit: the pass at the end of the run
// pairs it anyway, and records any failure. A failure is passed on only if the waiting saves,
// which go with the first query, may not have been made.
async function pairEarly(run) {
    if (run.used.queries + 4 > run.limits.queries) return;
    let saved = false;
    try {
        await rePair(run.db, async statements => {
            if (saved) return query(run, statements);
            const results = await flush(run, statements);
            saved = true;
            return results;
        });
    } catch (error) {
        if (!saved) throw error;
    }
}

// Whether the next slot must finish the job (gate rule d). Refresh only ever sets it: clearing
// it is for the full unit, which may have left pages to resume.
function finishRecent(run, progress, manual) {
    if (manual) {
        if (run.skipped) run.out.recent_incomplete = 'yes';
        return;
    }
    Object.assign(run.out, progress, { recent_incomplete: run.skipped || progress.act_resume ? 'yes' : null });
}

// Activities by offset, newest first, until history_start (design 2.5).
// Pages in a row that were not older than the last before the list counts as stuck.
const MAX_DRIFT = 10;

async function historyActivities(run, token, state, start) {
    const firstDay = Date.parse(`${start}T00:00:00Z`) - DAY;
    for (let n = 0; n < 3 && state.act_done !== 'yes'; n++) {
        const tries = Number(state.act_tries ?? 0);
        if (tries >= MAX_TRIES) {
            // The same page keeps failing: give up on older activities rather than loop.
            run.pending.push(writeState(run.db, 'garmin', { act_done: 'yes', act_tries: null }));
            state.act_done = 'yes';
            throw new SourceError('garmin_history_stuck');
        }
        const offset = Number(state.act_offset ?? 0);
        paths.activities(offset, HISTORY_PAGE); // checks the stored offset first: a bad one is garmin_history_stuck
        if (!can(run, TYPICAL.page20, 3)) return;
        run.pending.push(writeState(run.db, 'garmin', { act_tries: tries + 1 }));
        state.act_tries = tries + 1;
        let page;
        try {
            page = await activityPage(run, token, offset, HISTORY_PAGE);
        } catch (error) {
            if (NOT_ITS_FAULT.has(error.code)) run.pending.push(writeState(run.db, 'garmin', { act_tries: tries }));
            throw error;
        }
        if (page === SKIPPED) {
            run.pending.push(writeState(run.db, 'garmin', { act_tries: tries }));
            state.act_tries = tries;
            return;
        }
        if (page === FAILED) return;

        const previous = state.act_oldest ? Date.parse(state.act_oldest) : Infinity;
        const older = page.oldest !== null && page.oldest < previous;
        let progress;
        if (page.count === 0 || (page.oldest !== null && page.oldest < firstDay) || (page.count < HISTORY_PAGE && !older)) {
            progress = { act_done: 'yes', act_tries: null, act_drift: null };
        } else if (!older) {
            // A full page that is not older: new activities arrived above the offset and pushed
            // read ones down, so skip ahead. Many in a row means `start` is being ignored.
            const drift = Number(state.act_drift ?? 0) + 1;
            if (drift > MAX_DRIFT) throw new SourceError('garmin_history_stuck');
            progress = { act_offset: String(offset + Math.max(1, page.count - OVERLAP)), act_drift: String(drift), act_tries: null };
        } else {
            progress = {
                act_offset: String(offset + Math.max(1, page.count - OVERLAP)),
                act_oldest: new Date(page.oldest).toISOString(), act_drift: null, act_tries: null,
            };
        }
        run.pending.push(writeState(run.db, 'garmin', progress));
        Object.assign(state, progress);
    }
}

// Everything older than the recent window, back to history_start, newest first (design 2.5).
// Uses whatever budget the run has left. Sets history_done once a run finds nothing to do.
async function historyUnit(run, token, state) {
    const start = state.history_start;
    const today = todayLondon();
    let work = false;

    if (state.act_done !== 'yes') {
        work = true;
        await historyActivities(run, token, state, start);
    }
    if (!canQuery(run)) return;
    const [sleepTodo, hrvTodo, summaryTodo, queue] = await flush(run, [
        ...historyTodo(run.db, start, today), heartRateQueue(run.db, start, today, true),
    ]);
    if (queue.results.length) {
        work = true;
        await readHeartRates(run, token, queue.results, 3);
    }
    const sleepDate = sleepTodo.results[0]?.d;
    if (sleepDate) {
        work = true;
        await readSleep(run, token, later(start, addDays(sleepDate, -27)), sleepDate, today);
    }
    const hrvDate = hrvTodo.results[0]?.d;
    if (hrvDate) {
        work = true;
        await readHrv(run, token, later(start, addDays(hrvDate, -27)), hrvDate, today);
    }
    if (state.weight_done !== 'yes') {
        work = true;
        const to = state.weight_back_to ?? addDays(today, -RECENT_DAYS);
        const tries = Number(state.weight_tries ?? 0);
        if (to < start) {
            run.pending.push(writeState(run.db, 'garmin', { weight_done: 'yes', weight_tries: null }));
        } else {
            const from = later(start, addDays(to, -89));
            const next = { weight_back_to: addDays(from, -1), weight_done: from <= start ? 'yes' : null, weight_tries: null };
            if (tries >= MAX_TRIES) {
                // This range keeps failing: skip it rather than hold the history load open.
                run.pending.push(writeState(run.db, 'garmin', next));
            } else if (can(run, TYPICAL.weight)) {
                run.pending.push(writeState(run.db, 'garmin', { weight_tries: tries + 1 }));
                let result;
                try {
                    result = await readWeights(run, token, from, to);
                } catch (error) {
                    if (NOT_ITS_FAULT.has(error.code)) run.pending.push(writeState(run.db, 'garmin', { weight_tries: tries }));
                    throw error;
                }
                if (result === true) run.pending.push(writeState(run.db, 'garmin', next));
                else if (result === SKIPPED) run.pending.push(writeState(run.db, 'garmin', { weight_tries: tries }));
            }
        }
    }
    for (const { date } of summaryTodo.results) {
        work = true;
        if (await readSummary(run, token, date, today) === SKIPPED) break;
    }
    if (!work) run.pending.push(writeState(run.db, 'garmin', { history_done: 'yes' }));
}

// One Garmin invocation. `mode` is 'cron' or 'manual'. The units are run by sync.js inside its
// own record keeping; each fills its report, which sync.js writes to sync_state.
export function garminSession(db, key, mode, stopAt) {
    const run = startRun(db, LIMITS[mode], stopAt);
    const report = {};
    const historyReport = {};
    let token = null;
    let state = null;
    let todo = null;
    let tokenOk = false;

    // The first query: store history_start once Hevy's import is done, add progress rows up to
    // tomorrow, and read what is to do.
    async function begin() {
        if (state) return;
        const today = todayLondon();
        const from = addDays(today, -RECENT_DAYS + 1);
        const last = addDays(today, 1);
        const results = await query(run, [
            setHistoryStart(db), fillDays(db, from, last), reopenHistory(db, from),
            db.prepare("SELECT key, value FROM sync_state WHERE source = 'garmin'"),
            ...recentTodo(db, from, today, last),
        ]);
        state = Object.fromEntries(results[3].results.map(row => [row.key, row.value]));
        todo = {
            summaries: results[4].results.map(row => row.date),
            oldestSummary: results[5].results[0]?.date ?? null,
            sleepFrom: results[6].results[0]?.sleep_from ?? null,
            hrvFrom: results[7].results[0]?.hrv_from ?? null,
        };
    }

    async function signIn() {
        // Refresh can reach Garmin late, after a slow Hevy pass: no call is started past stopAt.
        if (!token && Date.now() >= stopAt) throw new SourceError('garmin_out_of_time');
        if (!token) {
            run.used.calls += 1;
            token = await getToken(key, stopAt);
            tokenOk = true;
        }
        return token;
    }

    async function unit(out, work) {
        run.out = out;
        try {
            await begin();
            await work();
        } finally {
            await flush(run); // what earlier steps read is saved even if a later one stopped the run
        }
    }

    return {
        report, historyReport,
        get tokenOk() { return tokenOk; },
        recent: () => unit(report, async () => {
            run.skipped = false;
            await recentUnit(run, await signIn(), state, todo, mode === 'manual');
        }),
        history: () => unit(historyReport, async () => {
            if (!state.history_start || state.history_done === 'yes') return;
            await historyUnit(run, await signIn(), state);
        }),
        counts: () => ({ run_calls: run.used.calls, run_queries: run.used.queries, run_bytes: run.used.bytes }),
    };
}
