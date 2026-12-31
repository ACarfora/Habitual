import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startWorker, SECRETS, READ_TOKEN, HOOK_SECRET, HEVY_KEY, ORIGIN } from './helpers.js';

// Without this header the browser hides the reply, and the page could not tell 'refused' from 'offline'.
const readable = r => assert.equal(r.headers.get('Access-Control-Allow-Origin'), ORIGIN);
const noStore = r => assert.equal(r.headers.get('Cache-Control'), 'no-store');

describe('access with all secrets set', () => {
    let w;
    before(async () => { w = await startWorker(); });
    after(() => w.close());
    // Each test uses its own address so failures in one do not rate-limit another.
    const from = ip => ({ 'CF-Connecting-IP': ip });

    test('the read token opens the read routes', async () => {
        const r = await w.get('/status');
        assert.equal(r.status, 200);
        noStore(r);
        assert.equal(r.headers.get('Access-Control-Allow-Origin'), ORIGIN);
    });

    test('a missing, wrong, or differently-cased token is refused on every route', async () => {
        let n = 0;
        for (const [method, path] of [['GET', '/status'], ['GET', '/sessions'], ['GET', '/sessions/h-x'], ['GET', '/trends'], ['POST', '/sync'], ['GET', '/nope']]) {
            for (const auth of [undefined, '', 'Bearer', 'Bearer ', 'Bearer undefined', 'Bearer wrong', `Bearer ${READ_TOKEN}x`, `Bearer ${READ_TOKEN.toUpperCase()}`, `Bearer ${HOOK_SECRET}`, `Bearer ${HEVY_KEY}`]) {
                n += 1;
                const headers = { ...from(`198.51.100.${n}`), Origin: ORIGIN };
                if (auth !== undefined) headers.Authorization = auth;
                const r = await w.server.fetch(path, { method, headers });
                assert.equal(r.status, 401, `${method} ${path} with ${auth}`);
                assert.deepEqual(await r.json(), { error: 'unauthorized' });
                readable(r);
                noStore(r);
            }
        }
        assert.deepEqual(w.hevy.calls, []);
    });

    test('a token in the address is ignored', async () => {
        const r = await w.server.fetch(`/status?token=${READ_TOKEN}`, { headers: from('203.0.113.1') });
        assert.equal(r.status, 401);
    });

    test('repeated failures from one address are slowed down', async () => {
        const statuses = [];
        let last;
        for (let i = 0; i < 14; i++) {
            last = await w.get('/status', { ...from('203.0.113.2'), Authorization: 'Bearer wrong' });
            statuses.push(last.status);
        }
        assert.equal(statuses[0], 401);
        assert.equal(statuses.at(-1), 429);
        readable(last);
    });

    test('another website is refused, even with the token', async () => {
        const r = await w.get('/status', { Origin: 'https://evil.example' });
        assert.equal(r.status, 403);
        assert.equal(r.headers.get('Access-Control-Allow-Origin'), null);
        noStore(r);
    });

    test('the browser pre-check is answered for the site only', async () => {
        const ask = origin => w.server.fetch('/status', {
            method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'GET' },
        });
        const ours = await ask(ORIGIN);
        assert.equal(ours.status, 204);
        assert.equal(ours.headers.get('Access-Control-Allow-Origin'), ORIGIN);
        assert.equal(ours.headers.get('Access-Control-Allow-Headers'), 'Authorization');
        assert.equal(ours.headers.get('Access-Control-Allow-Methods'), 'GET, POST');
        assert.equal((await ask('https://evil.example')).headers.get('Access-Control-Allow-Origin'), null);
    });

    test('unknown routes and wrong methods get plain errors', async () => {
        assert.equal((await w.get('/nope')).status, 404);
        assert.equal((await w.post('/sessions')).status, 405);
        assert.equal((await w.get('/sync')).status, 405);
        assert.equal((await w.get('/hooks/hevy')).status, 405);
    });

    test('the webhook takes its own secret only, with or without "Bearer"', async () => {
        const hook = (auth, ip) => w.server.fetch('/hooks/hevy', {
            method: 'POST', body: '{"workoutId":"x"}',
            headers: { ...from(ip), ...(auth === undefined ? {} : { Authorization: auth }) },
        });
        assert.equal((await hook(HOOK_SECRET, '203.0.113.10')).status, 200);
        assert.equal((await hook(`Bearer ${HOOK_SECRET}`, '203.0.113.10')).status, 200);
        for (const bad of [undefined, '', 'undefined', 'Bearer undefined', 'nope', `Bearer ${READ_TOKEN}`]) {
            assert.equal((await hook(bad, '203.0.113.11')).status, 401, String(bad));
        }
    });

    test('nothing was logged', () => assert.deepEqual(w.logs(), []));
});

describe('access when a secret is missing or too short', () => {
    for (const [name, readToken] of [['missing', undefined], ['empty', ''], ['short', 'too-short']]) {
        test(`read token ${name}: read routes are closed`, async () => {
            const { TRAINING_READ_TOKEN, ...rest } = SECRETS;
            const w = await startWorker(readToken === undefined ? rest : { ...rest, TRAINING_READ_TOKEN: readToken });
            try {
                for (const auth of [`Bearer ${readToken}`, 'Bearer undefined', 'Bearer ', `Bearer ${READ_TOKEN}`]) {
                    const r = await w.get('/status', { Authorization: auth });
                    assert.equal(r.status, 503, auth);
                    assert.deepEqual(await r.json(), { error: 'not_configured' });
                    readable(r);
                    noStore(r);
                }
            } finally { await w.close(); }
        });
    }

    test('webhook secret missing: the webhook is closed, reading still works', async () => {
        const { HEVY_WEBHOOK_SECRET, ...rest } = SECRETS;
        const w = await startWorker(rest);
        try {
            const r = await w.server.fetch('/hooks/hevy', { method: 'POST', headers: { Authorization: 'undefined' } });
            assert.equal(r.status, 503);
            assert.equal((await w.get('/status')).status, 200);
        } finally { await w.close(); }
    });
});

describe('when the database itself fails', () => {
    test('only a fixed code comes back, and nothing is logged', async () => {
        const w = await startWorker();
        try {
            await w.DB.prepare('DROP VIEW v_lift_latest').run();
            const r = await w.get('/trends');
            assert.equal(r.status, 500);
            assert.equal(await r.text(), '{"error":"internal_error"}');
            readable(r);
            noStore(r);
            await w.DB.prepare('DROP TABLE sync_lock').run();
            await w.cron();
            assert.equal((await w.post('/sync')).status, 500);
            assert.deepEqual(w.logs(), []);
        } finally { await w.close(); }
    });
});
