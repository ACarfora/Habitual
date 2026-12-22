// Test support. Every workout, ID and secret here is invented: never put real data in this folder.
import { createTestHarness } from 'wrangler';

export const ORIGIN = 'https://habitual.themantraproject.com';
export const READ_TOKEN = 'test-read-token-0123456789-0123456789';
export const HOOK_SECRET = 'test-hook-secret-0123456789-0123456789';
export const HEVY_KEY = 'test-hevy-key';
export const GARMIN_KEY = 'test-garmin-key';
export const SECRETS = {
    TRAINING_READ_TOKEN: READ_TOKEN,
    HEVY_WEBHOOK_SECRET: HOOK_SECRET,
    HEVY_API_KEY: HEVY_KEY,
    GARMIN_API_KEY: GARMIN_KEY,
};
export const GARMIN_CRON = '37 1,4,7,10,13,16,19,22 * * *';

const realFetch = globalThis.fetch;
const root = new URL('..', import.meta.url).pathname;

// Stands in for api.hevyapp.com. Tests change its fields to change what Hevy "has".
export class FakeHevy {
    constructor() { this.reset(); }

    reset() {
        this.workouts = [];
        this.events = [];
        this.templates = {};
        this.calls = [];
        this.intercept = null;
    }

    async handle(request) {
        const url = new URL(request.url);
        this.calls.push(url.pathname + url.search);
        const custom = this.intercept && await this.intercept(url, request);
        if (custom) return custom;
        if (request.method !== 'GET') return json({ error: 'writes are not allowed' }, 405);
        if (request.headers.get('api-key') !== HEVY_KEY) return json({ error: 'InvalidApiKey' }, 401);

        if (url.pathname === '/v1/workouts/count') return json({ workout_count: this.workouts.length });
        if (url.pathname === '/v1/workouts') {
            const newestFirst = [...this.workouts].sort((a, b) => b.start_time.localeCompare(a.start_time));
            return this.page(url, newestFirst, 'workouts');
        }
        if (url.pathname === '/v1/workouts/events') {
            const since = Date.parse(url.searchParams.get('since'));
            const at = e => Date.parse(e.deleted_at ?? e.workout.updated_at);
            const events = this.events.filter(e => at(e) >= since).sort((a, b) => at(b) - at(a));
            return this.page(url, events, 'events');
        }
        const template = url.pathname.match(/^\/v1\/exercise_templates\/(.+)$/);
        if (template) {
            const found = this.templates[decodeURIComponent(template[1])];
            return found ? json(found) : json({ error: 'not found' }, 404);
        }
        return json({ error: 'unexpected path' }, 500);
    }

    page(url, items, name) {
        const page = Number(url.searchParams.get('page'));
        const size = Number(url.searchParams.get('pageSize'));
        const pageCount = Math.ceil(items.length / size);
        if (page > Math.max(pageCount, 1)) return json({ error: 'Page not found' }, 404);
        return json({ page, page_count: pageCount, [name]: items.slice((page - 1) * size, page * size) });
    }
}

// Stands in for Garmin's personal API. Tests change its fields to change what Garmin "has".
// The token's middle part carries a marker, so a test can prove it is never stored.
export const GARMIN_TOKEN = 'eyJhbGciOiJub25lIn0.R0FSTUlOVE9LRU5MRUFL.c2lnbmF0dXJl';
const londonDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' });
export const londonDate = ms => londonDay.format(new Date(ms));
// The UTC instant at which a London date starts.
export function londonMidnight(date) {
    const [y, m, d] = date.split('-').map(Number);
    return [Date.UTC(y, m - 1, d), Date.UTC(y, m - 1, d) - 3_600_000].find(ms => londonDate(ms) === date && londonDate(ms - 1) !== date);
}
export const shiftDate = (date, n) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export class FakeGarmin {
    constructor() { this.reset(); }

    reset() {
        this.activities = []; // raw activity-list items, in any order
        this.hr = [];         // [epoch ms, bpm] across all days
        this.summaries = {};  // date -> raw usersummary
        this.sleep = [];      // raw nights
        this.hrv = [];        // raw hrvSummaries items
        this.weights = [];    // raw dailyWeightSummaries items
        this.calls = [];
        this.intercept = null;
        this.ignoreStart = false; // pretend Garmin ignores ?start=
        // The UTC span a device day covers. At home that is the London day.
        this.daySpan = date => [londonMidnight(date), londonMidnight(shiftDate(date, 1))];
    }

    called(part) { return this.calls.filter(c => c.path.includes(part)).length; }

    async handle(request) {
        const url = new URL(request.url);
        const path = url.pathname + url.search;
        this.calls.push({ method: request.method, path, auth: request.headers.get('Authorization') });
        const custom = this.intercept && await this.intercept(url, request);
        if (custom) return custom;

        if (url.pathname === '/personalapitoken-service/personal-api/personal-api-key/token') {
            if (request.method !== 'POST') return json({ error: 'method' }, 405);
            if (request.headers.get('Authorization') !== `ApiKey ${GARMIN_KEY}`) return json({ error: 'bad key' }, 401);
            return new Response(GARMIN_TOKEN, { headers: { 'Content-Type': 'text/plain' } });
        }
        if (request.method !== 'GET') return json({ error: 'writes are not allowed' }, 405);
        if (request.headers.get('Authorization') !== `Bearer ${GARMIN_TOKEN}`) return json({ error: 'bad token' }, 401);
        const q = name => url.searchParams.get(name);
        const between = (date, from, to) => date >= from && date <= to;

        if (url.pathname === '/activitylist-service/activities/search/activities') {
            const newestFirst = [...this.activities].sort((a, b) => b.beginTimestamp - a.beginTimestamp);
            const start = this.ignoreStart ? 0 : Number(q('start'));
            return json(newestFirst.slice(start, start + Number(q('limit'))));
        }
        if (url.pathname === '/wellness-service/wellness/dailyHeartRate') {
            const date = q('date');
            const [from, to] = this.daySpan(date);
            const values = this.hr.filter(([ms]) => ms >= from && ms < to);
            const gmt = ms => new Date(ms).toISOString().slice(0, 21).replace('Z', '');
            return json({
                userProfilePK: 'PROFILE-SHOULD-NOT-BE-STORED', calendarDate: date,
                startTimestampGMT: gmt(from), endTimestampGMT: gmt(to),
                heartRateValues: values.length ? values : null,
                heartRateValueDescriptors: [{ key: 'timestamp', index: 0 }, { key: 'heartrate', index: 1 }],
            });
        }
        if (url.pathname === '/usersummary-service/usersummary/daily') {
            const date = q('calendarDate');
            return json(this.summaries[date] ?? { calendarDate: date, restingHeartRate: null, totalSteps: null, bodyBatteryAtWakeTime: null });
        }
        if (url.pathname === '/sleep-service/sleep/dailySleepSummariesByDate') {
            return json(this.sleep.filter(n => between(n.calendarDate, q('startDate'), q('endDate'))));
        }
        const hrv = url.pathname.match(/^\/hrv-service\/hrv\/daily\/([\d-]+)\/([\d-]+)$/);
        if (hrv) {
            const items = this.hrv.filter(n => between(n.calendarDate, hrv[1], hrv[2]));
            return items.length ? json({ userProfilePk: 'PROFILE', hrvSummaries: items }) : new Response(null, { status: 204 });
        }
        const weight = url.pathname.match(/^\/weight-service\/weight\/range\/([\d-]+)\/([\d-]+)$/);
        if (weight) {
            return json({ dailyWeightSummaries: this.weights.filter(w => between(w.summaryDate, weight[1], weight[2])), totalAverage: { weight: null } });
        }
        return json({ error: 'unexpected path' }, 500);
    }
}

// Invented Garmin data in the shapes the probe saw.
export function activity({ id, start, minutes = 60, type = 'strength_training', avgHr = 120, ...rest }) {
    return {
        activityId: id, activityName: 'NAME-SHOULD-NOT-BE-STORED', ownerDisplayName: 'OWNER-SHOULD-NOT-BE-STORED',
        startTimeGMT: new Date(start).toISOString().slice(0, 19).replace('T', ' '), beginTimestamp: start,
        activityType: { typeId: 13, typeKey: type, parentTypeId: 29 },
        duration: minutes * 60 - 30, elapsedDuration: minutes * 60, movingDuration: minutes * 60 - 60,
        averageHR: avgHr, maxHR: avgHr === null ? null : avgHr + 30, calories: 400, distance: 0,
        startLatitude: 51.5, locationName: 'PLACE-SHOULD-NOT-BE-STORED', isManualActivity: false, ...rest,
    };
}
export const night = (date, over = {}) => ({
    id: 99, userProfilePK: 'PROFILE', calendarDate: date, sleepTimeSeconds: 27_000,
    sleepStartTimestampGMT: londonMidnight(date) - 3_600_000, sleepEndTimestampGMT: londonMidnight(date) + 25_200_000,
    deepSleepSeconds: 5400, lightSleepSeconds: 14_400, remSleepSeconds: 6000, awakeSleepSeconds: 1200, avgHeartRate: 52,
    sleepScores: { overall: { value: 80, qualifierKey: 'GOOD' } }, ...over,
});
export const hrvNight = (date, ms = 60) => ({
    calendarDate: date, weeklyAvg: ms, lastNightAvg: ms, lastNight5MinHigh: ms + 15, status: 'BALANCED',
    baseline: { balancedLow: 50, balancedUpper: 70, markerValue: 0.5 }, feedbackPhrase: 'PHRASE',
});
export const summary = (date, over = {}) => ({
    calendarDate: date, userProfileId: 'PROFILE', restingHeartRate: 52, bodyBatteryAtWakeTime: 75,
    averageStressLevel: 30, totalSteps: 8000, moderateIntensityMinutes: 20, vigorousIntensityMinutes: 5, ...over,
});
export const weighIn = (date, grams = 80_000) => ({
    summaryDate: date, numOfWeightEntries: 1,
    latestWeight: { date: londonMidnight(date) + 28_800_000, calendarDate: date, weight: grams, bmi: 24.1, timestampGMT: londonMidnight(date) + 28_800_000 },
    allWeightMetrics: [],
});

export function json(body, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

// Blank by default, so a developer's real .dev.vars can never reach a test.
const NO_SECRETS = { TRAINING_READ_TOKEN: '', HEVY_WEBHOOK_SECRET: '', HEVY_API_KEY: '', GARMIN_API_KEY: '', DEV_ORIGIN: '' };

// Rejects when the caller's time limit passes, as a real fetch would.
const aborted = signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));

export async function startWorker(secrets = SECRETS) {
    const hevy = new FakeHevy();
    const garmin = new FakeGarmin();
    globalThis.fetch = async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const host = new URL(request.url).hostname;
        if (host === 'api.hevyapp.com') return Promise.race([hevy.handle(request), aborted(request.signal)]);
        if (host === 'personal.connectapi.garmin.com') return Promise.race([garmin.handle(request), aborted(request.signal)]);
        if (host === 'localhost' || host === '127.0.0.1') return realFetch(input, init);
        throw new Error(`Test tried to reach ${host}`);
    };
    const server = createTestHarness({ root, workers: [{ configPath: 'wrangler.toml', secrets: { ...NO_SECRETS, ...secrets } }] });
    await server.listen();
    const worker = server.getWorker();
    await worker.applyD1Migrations('DB');
    const { DB } = await worker.getEnv();

    return {
        hevy, garmin, DB, server,
        logs: () => server.getLogs(),
        get: (path, headers = {}) => server.fetch(path, {
            headers: { Origin: ORIGIN, Authorization: `Bearer ${READ_TOKEN}`, ...headers },
        }),
        post: (path, headers = {}, body) => server.fetch(path, {
            method: 'POST', body,
            headers: { Origin: ORIGIN, Authorization: `Bearer ${READ_TOKEN}`, ...headers },
        }),
        cron: () => worker.scheduled({ cron: '7 */3 * * *' }),
        garminCron: () => worker.scheduled({ cron: GARMIN_CRON }),
        rows: async (sql, ...args) => (await DB.prepare(sql).bind(...args).all()).results,
        async clear() {
            // A webhook's work carries on after its reply: let it finish before the next test.
            for (let i = 0; i < 200 && await DB.prepare('SELECT locked_until FROM sync_lock').first('locked_until') > Date.now(); i++) {
                await new Promise(r => setTimeout(r, 10));
            }
            hevy.reset();
            garmin.reset();
            server.clearLogs();
            await DB.batch([
                'DELETE FROM workouts', 'DELETE FROM exercise_templates', 'DELETE FROM sync_state', 'DELETE FROM unreadable_workouts',
                // Garmin (migration 0002). Deleting activities also removes their curves and pairings.
                'DELETE FROM activities', 'DELETE FROM daily_summary', 'DELETE FROM sleep_nights', 'DELETE FROM hrv_nights',
                'DELETE FROM weights', 'DELETE FROM garmin_days',
                'UPDATE sync_lock SET locked_until = 0, started_at = 0, owner = NULL, rerun = 0',
            ].map(sql => DB.prepare(sql)));
        },
        async close() {
            globalThis.fetch = realFetch;
            await server.close();
        },
    };
}

let serial = 0;

// An invented workout in Hevy's documented shape. `sets` are [weight, reps, type?].
export function workout({ id, start = '2026-03-02T18:00:00+00:00', minutes = 60, updated, title = 'Push Day', exercises, ...rest } = {}) {
    serial += 1;
    const startMs = Date.parse(start);
    return {
        id: id ?? `00000000-0000-4000-8000-${String(serial).padStart(12, '0')}`,
        title,
        routine_id: 'routine-should-not-be-stored',
        description: 'Felt good',
        start_time: start,
        end_time: new Date(startMs + minutes * 60000).toISOString(),
        updated_at: updated ?? new Date(startMs + minutes * 60000).toISOString(),
        created_at: new Date(startMs + minutes * 60000).toISOString(),
        media: [{ url: 'https://example.invalid/photo-should-not-be-stored.jpg' }],
        exercises: (exercises ?? [{ sets: [[40, 10, 'warmup'], [80, 6], [80, 5]] }]).map((e, index) => ({
            index,
            title: e.title ?? 'Bench Press (Barbell)',
            notes: e.notes ?? null,
            pinned_notes: e.pinned_notes ?? [],
            exercise_template_id: e.template ?? 'BENCH001',
            superset_id: e.superset ?? null,
            sets: e.sets.map(([weight_kg, reps, type = 'normal', extra = {}], i) => ({
                index: i, type, weight_kg, reps, distance_meters: null, duration_seconds: null,
                rpe: null, custom_metric: null, ...extra,
            })),
        })),
        ...rest,
    };
}

export const template = (id, type = 'weight_reps', title = 'Bench Press (Barbell)') => ({
    id, title, type, primary_muscle_group: 'chest', secondary_muscle_groups: ['triceps'],
    equipment: 'barbell', is_custom: false, thumbnail_url: 'https://example.invalid/thumb.jpg',
});
