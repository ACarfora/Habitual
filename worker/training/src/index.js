// Cloudflare Worker: Habitual training API
// Collects finished workouts into a private D1 database and reads them back.
// Bindings and secrets are listed in wrangler.toml.

import { checkToken, tooManyFailures } from './auth.js';
import { RequestError } from './errors.js';
import { getSession, getSessions, getStatus, getTrends } from './read.js';
import { GARMIN_CRON, runSync } from './sync.js';

const ALLOWED_ORIGIN = 'https://habitual.themantraproject.com';

const ROUTES = [
    { method: 'GET', path: /^\/status$/, handle: ({ env }) => getStatus(env) },
    { method: 'GET', path: /^\/sessions$/, handle: ({ env, query }) => getSessions(env, query) },
    { method: 'GET', path: /^\/sessions\/([^/]+)$/, handle: ({ env, param }) => getSession(env, param) },
    { method: 'GET', path: /^\/trends$/, handle: ({ env, query }) => getTrends(env, query) },
    { method: 'POST', path: /^\/sync$/, handle: ({ env, ctx }) => refresh(env, ctx) },
];

// waitUntil lets the run finish, and free its lock, if the page is closed meanwhile.
async function refresh(env, ctx) {
    const run = runSync(env, 'manual');
    ctx.waitUntil(run.catch(() => {}));
    return { started: await run };
}

// DEV_ORIGIN exists only in the local .dev.vars file.
function isAllowedOrigin(origin, env) {
    return origin === ALLOWED_ORIGIN || (Boolean(env.DEV_ORIGIN) && origin === env.DEV_ORIGIN);
}

function reply(body, status, origin) {
    const headers = {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Vary': 'Origin',
    };
    if (origin) headers['Access-Control-Allow-Origin'] = origin;
    return new Response(JSON.stringify(body), { status, headers });
}

function preflight(origin) {
    const headers = { 'Cache-Control': 'no-store', 'Vary': 'Origin' };
    if (origin) {
        headers['Access-Control-Allow-Origin'] = origin;
        headers['Access-Control-Allow-Methods'] = 'GET, POST';
        headers['Access-Control-Allow-Headers'] = 'Authorization';
    }
    return new Response(null, { status: 204, headers });
}

// Returns an error response, or null when the caller may continue.
async function refuse(request, env, secret, origin) {
    const result = await checkToken(request, secret);
    if (result === 'ok') return null;
    if (result === 'not_configured') return reply({ error: 'not_configured' }, 503, origin);
    if (await tooManyFailures(request, env)) return reply({ error: 'too_many_attempts' }, 429, origin);
    return reply({ error: 'unauthorized' }, 401, origin);
}

// The body is ignored: a valid call only means "check Hevy now". Hevy needs a 200 within
// five seconds, so the work carries on after the reply.
async function handleHook(request, env, ctx) {
    if (request.method !== 'POST') return reply({ error: 'method_not_allowed' }, 405);
    const refused = await refuse(request, env, env.HEVY_WEBHOOK_SECRET);
    if (refused) return refused;
    ctx.waitUntil(runSync(env, 'webhook').catch(() => {}));
    return reply({ ok: true }, 200);
}

async function handleApi(request, env, ctx, url, origin) {
    const refused = await refuse(request, env, env.TRAINING_READ_TOKEN, origin);
    if (refused) return refused;

    const matches = ROUTES.filter(route => route.path.test(url.pathname));
    if (!matches.length) return reply({ error: 'not_found' }, 404, origin);
    const route = matches.find(r => r.method === request.method);
    if (!route) return reply({ error: 'method_not_allowed' }, 405, origin);

    const param = url.pathname.match(route.path)[1];
    const body = await route.handle({ env, ctx, param, query: url.searchParams });
    return body ? reply(body, 200, origin) : reply({ error: 'not_found' }, 404, origin);
}

export default {
    async fetch(request, env, ctx) {
        let origin;
        try {
            const url = new URL(request.url);
            // Hevy's webhook comes from a server, so browser origin rules do not apply to it.
            if (url.pathname === '/hooks/hevy') return await handleHook(request, env, ctx);

            const sent = request.headers.get('Origin');
            if (isAllowedOrigin(sent, env)) origin = sent;
            if (request.method === 'OPTIONS') return preflight(origin);
            if (sent && !origin) return reply({ error: 'forbidden_origin' }, 403);

            return await handleApi(request, env, ctx, url, origin);
        } catch (error) {
            if (error instanceof RequestError) return reply({ error: 'bad_request' }, 400, origin);
            // The error itself could hold health data, so it is never logged or returned.
            return reply({ error: 'internal_error' }, 500, origin);
        }
    },

    // Two schedules: Hevy's, and Garmin's, which first checks whether anything is due.
    async scheduled(event, env) {
        try {
            await runSync(env, event.cron === GARMIN_CRON ? 'garmin' : 'schedule');
        } catch {
            // Reached only if the database itself fails, so there is nowhere to record it.
        }
    },
};
