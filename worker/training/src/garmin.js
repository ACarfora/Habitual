// Reads Garmin. POSTs only to the token path; every other request is a GET. Only the fields
// named below are copied out of a reply: names, profile IDs, GPS, places, device and photo
// fields, and any *Local time (with its GMT twin it gives away the time zone) are never read.

import { gmtToIso, isDateKey, msToIso, toLocalDate } from './dates.js';
import { SourceError } from './errors.js';

export const HOST = 'https://personal.connectapi.garmin.com';
const TOKEN_PATH = '/personalapitoken-service/personal-api/personal-api-key/token';
const TOKEN_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const REQUEST_TIMEOUT_MS = 10_000;
const GRACE_MS = 5_000; // as in hevy.js: a call already going when time runs out gets this long
const MAX_REPLY_BYTES = 300 * 1024;
const MAX_TOKEN_BYTES = 8 * 1024;

// A reply larger than the bytes this run has left to parse. Not an error: the step is skipped
// and tried again next run. A separate class so it can never be mistaken for "no data".
export class OverBudget extends Error {
    constructor() {
        super('over_budget');
    }
}

// A failure that spoils only the step it happened in. Fixed text: nothing from Garmin.
const badReply = () => new SourceError('garmin_bad_response', false);
const stopRun = code => new SourceError(code, true);

// ---- Addresses: fixed paths, and only dates and numbers the Worker worked out itself ----

function day(value) {
    if (!isDateKey(value)) throw new Error('bad_date');
    return value;
}
const query = params => new URLSearchParams(params).toString();

export const paths = {
    activities(offset, limit) {
        // The offset is read back from the database as text, so it is checked here.
        if (!Number.isSafeInteger(offset) || offset < 0) throw new SourceError('garmin_history_stuck');
        if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('bad_limit');
        return `/activitylist-service/activities/search/activities?${query({ start: offset, limit })}`;
    },
    heartRate: date => `/wellness-service/wellness/dailyHeartRate?${query({ date: day(date) })}`,
    summary: date => `/usersummary-service/usersummary/daily?${query({ calendarDate: day(date) })}`,
    sleep: (from, to) => `/sleep-service/sleep/dailySleepSummariesByDate?${query({ startDate: day(from), endDate: day(to) })}`,
    hrv: (from, to) => `/hrv-service/hrv/daily/${day(from)}/${day(to)}`,
    weights: (from, to) => `/weight-service/weight/range/${day(from)}/${day(to)}`,
};

// ---- Requests ----

async function send(path, init, deadline) {
    const timeLeft = deadline + GRACE_MS - Date.now();
    try {
        return await fetch(HOST + path, {
            ...init,
            redirect: 'manual', // following one would send the key or token to another address
            signal: AbortSignal.timeout(Math.max(1_000, Math.min(REQUEST_TIMEOUT_MS, timeLeft))),
        });
    } catch {
        throw stopRun('garmin_unavailable');
    }
}

function discard(response) {
    response.body?.cancel().catch(() => {});
}

// The body as text, or null if it is larger than `max` bytes. Stops reading as soon as it
// knows, so an oversized reply costs no parsing time. `stated` is the size the reply claims.
async function readText(response, max, stated = Number(response.headers.get('Content-Length'))) {
    if (stated > max) {
        discard(response);
        return null;
    }
    if (!response.body) return { text: '', bytes: 0 };
    const reader = response.body.getReader();
    const chunks = [];
    let bytes = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > max) {
                reader.cancel().catch(() => {});
                return null;
            }
            chunks.push(value);
        }
    } catch {
        throw stopRun('garmin_unavailable'); // the connection broke or timed out mid-reply
    }
    const decoder = new TextDecoder();
    let text = '';
    for (const chunk of chunks) text += decoder.decode(chunk, { stream: true });
    return { text: text + decoder.decode(), bytes };
}

// One token per run. The caller keeps it in a local variable and passes it only to request().
export async function getToken(key, deadline) {
    if (!key) throw stopRun('garmin_key_missing');
    const response = await send(TOKEN_PATH, { method: 'POST', headers: { Authorization: `ApiKey ${key}` } }, deadline);
    const { status } = response;
    if (status !== 200) discard(response);
    if (status === 401 || status === 403) throw stopRun('garmin_key_rejected');
    if (status === 429) throw stopRun('garmin_rate_limited');
    if (status >= 500) throw stopRun('garmin_unavailable');
    if (status !== 200) throw stopRun('garmin_bad_response');
    const body = await readText(response, MAX_TOKEN_BYTES);
    const token = body?.text.trim() ?? '';
    if (token.length < 20 || token.length > 4096 || !TOKEN_PATTERN.test(token)) throw stopRun('garmin_bad_response');
    return token;
}

// Returns { data, bytes }. `emptyOk` is for the one address where Garmin answers 204 for
// "nothing in this range" (HRV); data is then null. `maxBytes` is what the run has left to
// parse: a larger reply throws OverBudget without being parsed.
export async function request(token, path, { deadline, emptyOk = false, maxBytes = MAX_REPLY_BYTES }) {
    const response = await send(path, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } }, deadline);
    const { status } = response;
    if (status !== 200) discard(response);
    if (status === 204 && emptyOk) return { data: null, bytes: 0 };
    if (status >= 300 && status < 400) throw stopRun('garmin_bad_response');
    if (status === 401 || status === 403) throw stopRun('garmin_access_denied'); // not the key: see getToken
    if (status === 429) throw stopRun('garmin_rate_limited');
    if (status >= 500) throw stopRun('garmin_unavailable');
    if (status !== 200) throw badReply();

    const stated = Number(response.headers.get('Content-Length'));
    if (stated > MAX_REPLY_BYTES) {
        discard(response);
        throw badReply();
    }
    const limit = Math.min(MAX_REPLY_BYTES, maxBytes);
    const body = await readText(response, limit, stated);
    if (!body) throw limit < MAX_REPLY_BYTES ? new OverBudget() : badReply();
    try {
        return { data: JSON.parse(body.text), bytes: body.bytes };
    } catch {
        const error = badReply(); // the parser's message quotes the reply, so it is dropped
        error.bytes = body.bytes; // parsing it cost CPU all the same
        throw error;
    }
}

// ---- Cleaners: Garmin reply in, rows for migration 0002 out ----

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
// A number within [min, max], else null. Strings are never read as numbers.
const within = (v, min, max) => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null);
const whole = (v, min, max) => {
    const n = within(v, min, max);
    return n === null ? null : Math.round(n);
};
const code = (v, pattern) => (typeof v === 'string' && pattern.test(v) ? v : null);
const inRange = (date, from, to) => isDateKey(date) && date >= from && date <= to;

const TWO_DAYS = 172_800;
const DAY = 86_400;
const HR = [20, 250];
const TYPE_KEY = /^[a-z0-9_]{1,40}$/;
const TE_LABEL = /^[A-Z0-9_]{1,40}$/;
const STATUS = /^[A-Z_]{1,20}$/;

// An item of the activity list. Returns null if it has no usable ID or start.
export function cleanActivity(raw, now) {
    if (!isObject(raw)) return null;
    const id = raw.activityId;
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const start = msToIso(raw.beginTimestamp) ?? gmtToIso(raw.startTimeGMT);
    if (!start) return null;

    const elapsed = within(raw.elapsedDuration, Number.MIN_VALUE, TWO_DAYS - 1);
    const seconds = v => within(v, Number.MIN_VALUE, TWO_DAYS - 1);
    const zone = v => within(v, 0, TWO_DAYS - 1);
    const type = isObject(raw.activityType) ? raw.activityType : {};
    return {
        id,
        type_key: code(type.typeKey, TYPE_KEY),
        parent_type_id: Number.isSafeInteger(type.parentTypeId) ? type.parentTypeId : null,
        start_time: start,
        // End is start plus elapsed time (pauses included), never Garmin's endTimeGMT.
        end_time: elapsed === null ? null : new Date(Date.parse(start) + Math.round(elapsed * 1000)).toISOString(),
        local_date: toLocalDate(start),
        elapsed_s: elapsed,
        duration_s: seconds(raw.duration),
        moving_s: seconds(raw.movingDuration),
        distance_m: within(raw.distance, 0, 1_000_000),
        avg_speed_mps: within(raw.averageSpeed, 0, 100),
        calories: within(raw.calories, 0, 20_000),
        avg_hr: whole(raw.averageHR, ...HR),
        max_hr: whole(raw.maxHR, ...HR),
        zone1_s: zone(raw.hrTimeInZone_1),
        zone2_s: zone(raw.hrTimeInZone_2),
        zone3_s: zone(raw.hrTimeInZone_3),
        zone4_s: zone(raw.hrTimeInZone_4),
        zone5_s: zone(raw.hrTimeInZone_5),
        aerobic_te: within(raw.aerobicTrainingEffect, 0, 5),
        anaerobic_te: within(raw.anaerobicTrainingEffect, 0, 5),
        te_label: code(raw.trainingEffectLabel, TE_LABEL),
        moderate_min: whole(raw.moderateIntensityMinutes, 0, 2 * 1440),
        vigorous_min: whole(raw.vigorousIntensityMinutes, 0, 2 * 1440),
        bb_change: whole(raw.differenceBodyBattery, -100, 100),
        steps: whole(raw.steps, 0, 1_000_000),
        total_sets: whole(raw.totalSets, 0, 10_000),
        total_reps: whole(raw.totalReps, 0, 100_000),
        is_manual: raw.isManualActivity === true ? 1 : 0,
        fetched_at: now,
    };
}

// One day's usersummary. Null when the watch recorded nothing that day.
export function cleanSummary(raw, date, now) {
    if (!isObject(raw)) throw badReply();
    if (raw.calendarDate != null && raw.calendarDate !== date) throw badReply();
    const row = {
        date,
        resting_hr: whole(raw.restingHeartRate, ...HR),
        bb_at_wake: whole(raw.bodyBatteryAtWakeTime, 0, 100),
        stress_avg: whole(raw.averageStressLevel, 0, 100), // Garmin's negatives mean "not enough data"
        steps: whole(raw.totalSteps, 0, 1_000_000),
        moderate_min: whole(raw.moderateIntensityMinutes, 0, 1440),
        vigorous_min: whole(raw.vigorousIntensityMinutes, 0, 1440),
        fetched_at: now,
    };
    return row.resting_hr === null && row.steps === null && row.bb_at_wake === null ? null : row;
}

// An empty range has come back as 200 with no nights; its exact form was not recorded by the
// probe, so an empty list, empty object or nothing all count as "no nights".
const isEmpty = raw => raw == null || raw === '' || (isObject(raw) && Object.keys(raw).length === 0);

// A range of nights, each filed under the day Garmin gives (the wake day).
export function cleanSleep(raw, from, to, now) {
    if (isEmpty(raw)) return [];
    if (!Array.isArray(raw)) throw badReply();
    const nights = new Map();
    for (const item of raw) {
        if (!isObject(item) || !inRange(item.calendarDate, from, to)) continue;
        const sleep = whole(item.sleepTimeSeconds, 1, DAY);
        if (sleep === null) continue; // no sleep recorded
        const overall = isObject(item.sleepScores) && isObject(item.sleepScores.overall) ? item.sleepScores.overall : {};
        const row = {
            date: item.calendarDate,
            sleep_start: msToIso(item.sleepStartTimestampGMT),
            sleep_end: msToIso(item.sleepEndTimestampGMT),
            sleep_s: sleep,
            deep_s: whole(item.deepSleepSeconds, 0, DAY),
            light_s: whole(item.lightSleepSeconds, 0, DAY),
            rem_s: whole(item.remSleepSeconds, 0, DAY),
            awake_s: whole(item.awakeSleepSeconds, 0, DAY),
            avg_hr: within(item.avgHeartRate, ...HR),
            score: whole(overall.value, 0, 100),
            score_label: code(overall.qualifierKey, STATUS),
            fetched_at: now,
        };
        const kept = nights.get(row.date);
        if (!kept || row.sleep_s > kept.sleep_s) nights.set(row.date, row);
    }
    return [...nights.values()];
}

// A range of HRV nights. `raw` is null when Garmin answered 204 (nothing in the range).
export function cleanHrv(raw, from, to, now) {
    if (raw === null) return [];
    if (!isObject(raw) || !Array.isArray(raw.hrvSummaries)) throw badReply();
    const ms = v => whole(v, 1, 500);
    const rows = [];
    for (const item of raw.hrvSummaries) {
        if (!isObject(item) || !inRange(item.calendarDate, from, to)) continue;
        const lastNight = ms(item.lastNightAvg);
        if (lastNight === null) continue;
        const baseline = isObject(item.baseline) ? item.baseline : {};
        rows.push({
            date: item.calendarDate,
            last_night_ms: lastNight,
            last_night_high_ms: ms(item.lastNight5MinHigh),
            weekly_avg_ms: ms(item.weeklyAvg),
            baseline_low_ms: ms(baseline.balancedLow),
            baseline_high_ms: ms(baseline.balancedUpper),
            status: code(item.status, STATUS),
            fetched_at: now,
        });
    }
    return rows;
}

// Weights from each day's latest weigh-in. Garmin sends grams; only 30-300 kg is accepted,
// so a value in another unit is dropped rather than stored wrongly. `allParsed` says whether
// every entry was understood, which a later step needs before it may delete anything.
export function cleanWeights(raw, from, to, now) {
    if (!isObject(raw) || !Array.isArray(raw.dailyWeightSummaries)) throw badReply();
    const items = raw.dailyWeightSummaries;
    const byDate = new Map();
    let bad = 0;
    for (const item of items) {
        const entry = isObject(item) && isObject(item.latestWeight) ? item.latestWeight : null;
        const date = isObject(item) ? item.summaryDate : null;
        const grams = within(entry?.weight, 30_000, 300_000);
        const measured = msToIso(entry?.timestampGMT);
        const sameDay = entry?.calendarDate == null || entry.calendarDate === date;
        if (!isDateKey(date) || grams === null || !measured || !sameDay) {
            bad++;
            continue;
        }
        if (date < from || date > to) continue; // understood, but not asked for
        const kept = byDate.get(date);
        if (kept && kept.measured_at >= measured) continue;
        byDate.set(date, { date, weight_kg: Math.round(grams / 10) / 100, measured_at: measured, fetched_at: now });
    }
    if (items.length > 0 && bad === items.length) throw badReply(); // the shape has changed
    return { rows: [...byDate.values()], allParsed: bad === 0 };
}

// Cuts one day's heart rate to each activity: [seconds from its start, bpm] pairs.
// `activities` are { id, start_time, end_time }. spanStart/spanEnd (epoch ms, or null) are the
// UTC span the day covers, which differs from London's day while travelling.
export function cutHeartRate(raw, activities) {
    if (!isObject(raw)) throw badReply();
    const spanStart = Date.parse(gmtToIso(raw.startTimestampGMT) ?? '') || null;
    const spanEnd = Date.parse(gmtToIso(raw.endTimestampGMT) ?? '') || null;
    // A day long ago comes back as {}. Any other reply without the key is a shape we do not
    // know, and reading it as "no data" would save empty curves as final.
    if (!('heartRateValues' in raw) && Object.keys(raw).length) throw badReply();
    const values = raw.heartRateValues;
    const byActivity = new Map();
    if (values == null || (Array.isArray(values) && values.length === 0)) {
        return { byActivity, hasData: false, spanStart, spanEnd };
    }
    if (!Array.isArray(values) || !Array.isArray(raw.heartRateValueDescriptors)) throw badReply();

    const column = name => raw.heartRateValueDescriptors.find(d => isObject(d) && d.key === name)?.index;
    const at = column('timestamp');
    const hr = column('heartrate');
    if (!Number.isInteger(at) || !Number.isInteger(hr) || at < 0 || hr < 0 || at === hr) throw badReply();

    const windows = activities
        .map(a => ({ id: a.id, start: Date.parse(a.start_time), end: Date.parse(a.end_time) }))
        .filter(w => Number.isFinite(w.start) && Number.isFinite(w.end) && w.end >= w.start);
    for (const w of windows) byActivity.set(w.id, []);

    let usable = 0;
    for (const row of values) {
        if (!Array.isArray(row)) continue;
        const ts = row[at];
        const bpm = whole(row[hr], ...HR);
        if (bpm === null || !Number.isSafeInteger(ts) || ts <= 0) continue;
        usable++;
        for (const w of windows) {
            if (ts >= w.start && ts <= w.end) byActivity.get(w.id).push([Math.round((ts - w.start) / 1000), bpm]);
        }
    }

    const out = new Map();
    if (usable === 0) return { byActivity: out, hasData: false, spanStart, spanEnd }; // watch not worn
    for (const w of windows) {
        const samples = byActivity.get(w.id).sort((a, b) => a[0] - b[0]);
        const last = samples.at(-1)?.[0];
        out.set(w.id, {
            samples,
            sample_count: samples.length,
            complete: last !== undefined && (w.end - w.start) / 1000 - last <= 180 ? 1 : 0,
        });
    }
    return { byActivity: out, hasData: true, spanStart, spanEnd };
}
