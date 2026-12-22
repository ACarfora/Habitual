// Test support. Every workout, ID and secret here is invented: never put real data in this folder.
import { createTestHarness } from 'wrangler';

export const ORIGIN = 'https://habitual.themantraproject.com';
export const READ_TOKEN = 'test-read-token-0123456789-0123456789';
export const HOOK_SECRET = 'test-hook-secret-0123456789-0123456789';
export const HEVY_KEY = 'test-hevy-key';
export const SECRETS = {
    TRAINING_READ_TOKEN: READ_TOKEN,
    HEVY_WEBHOOK_SECRET: HOOK_SECRET,
    HEVY_API_KEY: HEVY_KEY,
};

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

export function json(body, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

// Blank by default, so a developer's real .dev.vars can never reach a test.
const NO_SECRETS = { TRAINING_READ_TOKEN: '', HEVY_WEBHOOK_SECRET: '', HEVY_API_KEY: '', DEV_ORIGIN: '' };

// Rejects when the caller's time limit passes, as a real fetch would.
const aborted = signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));

export async function startWorker(secrets = SECRETS) {
    const hevy = new FakeHevy();
    globalThis.fetch = async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const host = new URL(request.url).hostname;
        if (host === 'api.hevyapp.com') return Promise.race([hevy.handle(request), aborted(request.signal)]);
        if (host === 'localhost' || host === '127.0.0.1') return realFetch(input, init);
        throw new Error(`Test tried to reach ${host}`);
    };
    const server = createTestHarness({ root, workers: [{ configPath: 'wrangler.toml', secrets: { ...NO_SECRETS, ...secrets } }] });
    await server.listen();
    const worker = server.getWorker();
    await worker.applyD1Migrations('DB');
    const { DB } = await worker.getEnv();

    return {
        hevy, DB, server,
        logs: () => server.getLogs(),
        get: (path, headers = {}) => server.fetch(path, {
            headers: { Origin: ORIGIN, Authorization: `Bearer ${READ_TOKEN}`, ...headers },
        }),
        post: (path, headers = {}, body) => server.fetch(path, {
            method: 'POST', body,
            headers: { Origin: ORIGIN, Authorization: `Bearer ${READ_TOKEN}`, ...headers },
        }),
        cron: () => worker.scheduled({ cron: '7 */3 * * *' }),
        rows: async (sql, ...args) => (await DB.prepare(sql).bind(...args).all()).results,
        async clear() {
            // A webhook's work carries on after its reply: let it finish before the next test.
            for (let i = 0; i < 200 && await DB.prepare('SELECT locked_until FROM sync_lock').first('locked_until') > Date.now(); i++) {
                await new Promise(r => setTimeout(r, 10));
            }
            hevy.reset();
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
