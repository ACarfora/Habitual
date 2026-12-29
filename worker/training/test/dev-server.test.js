import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDevServer } from '../scripts/dev-server.mjs';

const WORKER = 'https://habitual-training.alessio-carfora.workers.dev';

// A pretend repo: the page's files and some that must never be served.
async function fixture() {
    const root = await mkdtemp(join(tmpdir(), 'habitual-dev-'));
    await mkdir(join(root, 'js'));
    await mkdir(join(root, 'css'));
    await mkdir(join(root, 'worker', 'training'), { recursive: true });
    await mkdir(join(root, 'node_modules'));
    await writeFile(join(root, 'index.html'), '<!DOCTYPE html><title>t</title>');
    await writeFile(join(root, 'css', 'style.css'), 'body { color: red; }');
    await writeFile(join(root, 'js', 'app.js'), `const elsewhere = '${WORKER}';`);
    await writeFile(join(root, 'js', 'training-data.js'), `const WORKER = '${WORKER}';\nconst other = 1;`);
    await writeFile(join(root, '.dev.vars'), 'TRAINING_READ_TOKEN=secret');
    await writeFile(join(root, 'worker', 'training', '.dev.vars'), 'TRAINING_READ_TOKEN=secret');
    await writeFile(join(root, 'node_modules', 'x.js'), 'x');
    return root;
}

// A stand-in for the Worker that records what reaches it.
function fakeUpstream() {
    const seen = [];
    const server = createServer((req, res) => {
        seen.push({ method: req.method, url: req.url, headers: req.headers });
        if (req.url.startsWith('/status')) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            return res.end('{"error":"unauthorized"}');
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'a=b' });
        res.end('{"sessions":[]}');
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () =>
        resolve({ seen, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) })));
}

// Raw requests, so paths like /../x reach the server as written.
async function raw(base, path, headers = {}) {
    const { request } = await import('node:http');
    const { port } = new URL(base);
    return new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path, headers }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
        });
        req.on('error', reject);
        req.end();
    });
}

describe('the local test server', () => {
    let root, upstream, dev;
    before(async () => {
        root = await fixture();
        upstream = await fakeUpstream();
        dev = await createDevServer({ root, target: 'local', port: 0, upstreamOverride: upstream.url });
    });
    after(async () => {
        await dev.close();
        await upstream.close();
        await rm(root, { recursive: true, force: true });
    });

    test('refuses to start without a worker choice', async () => {
        for (const target of [undefined, '', 'remote', 'LIVE']) {
            await assert.rejects(createDevServer({ root, target, port: 0 }), /choose --worker local or --worker live/);
        }
    });

    test('binds to loopback only', () => {
        assert.equal(dev.address().address, '127.0.0.1');
        assert.match(dev.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    });

    test('serves index.html', async () => {
        const r = await raw(dev.url, '/');
        assert.equal(r.status, 200);
        assert.match(r.headers['content-type'], /^text\/html/);
        assert.equal(r.body, '<!DOCTYPE html><title>t</title>');
    });

    test('ignores the version query', async () => {
        const r = await raw(dev.url, '/css/style.css?v=6');
        assert.equal(r.status, 200);
        assert.match(r.headers['content-type'], /^text\/css/);
    });

    test('refuses dotfiles, traversal and node_modules', async () => {
        for (const path of ['/.dev.vars', '/worker/training/.dev.vars', '/%2e%2e/etc/passwd', '/../x',
            '/js/../../etc/passwd', '/.git/config', '/node_modules/x.js', '/%2edev.vars', '/js%2f..%2f.dev.vars']) {
            const r = await raw(dev.url, path);
            assert.equal(r.status, 404, path);
            assert.ok(!r.body.includes('secret'), path);
        }
    });

    test('only reads', async () => {
        const { request } = await import('node:http');
        const status = await new Promise(resolve => {
            const req = request({ host: '127.0.0.1', port: new URL(dev.url).port, path: '/index.html', method: 'POST' }, res => {
                res.resume();
                resolve(res.statusCode);
            });
            req.end();
        });
        assert.equal(status, 405);
    });

    test('rewrites only training-data.js', async () => {
        const data = await raw(dev.url, '/js/training-data.js?v=7');
        assert.equal(data.status, 200);
        assert.ok(data.body.includes("const WORKER = '/api';"));
        assert.ok(!data.body.includes(WORKER));
        const app = await raw(dev.url, '/js/app.js');
        assert.equal(app.body, await readFile(join(root, 'js', 'app.js'), 'utf8'));
    });

    test('refuses to serve training-data.js unchanged', async () => {
        const original = await readFile(join(root, 'js', 'training-data.js'), 'utf8');
        try {
            await writeFile(join(root, 'js', 'training-data.js'), 'const WORKER = "somewhere else";');
            assert.equal((await raw(dev.url, '/js/training-data.js')).status, 500);
            await writeFile(join(root, 'js', 'training-data.js'), `'${WORKER}' '${WORKER}'`);
            assert.equal((await raw(dev.url, '/js/training-data.js')).status, 500);
        } finally {
            await writeFile(join(root, 'js', 'training-data.js'), original);
        }
    });

    test('forwards only Authorization', async () => {
        upstream.seen.length = 0;
        const r = await raw(dev.url, '/api/sessions?before=2026-12-01T00%3A00%3A00.000Z~h-a', {
            Authorization: 'Bearer test-token', Cookie: 'c=d', Origin: 'http://evil.example', 'X-Other': 'y',
        });
        assert.equal(r.status, 200);
        assert.equal(r.body, '{"sessions":[]}');
        assert.equal(r.headers['set-cookie'], undefined);
        const [seen] = upstream.seen;
        assert.equal(seen.method, 'GET');
        assert.equal(seen.url, '/sessions?before=2026-12-01T00%3A00%3A00.000Z~h-a');
        assert.equal(seen.headers.authorization, 'Bearer test-token');
        for (const name of ['cookie', 'origin', 'x-other', 'referer']) assert.equal(seen.headers[name], undefined, name);
    });

    test('forwards POST for refresh, without a body', async () => {
        upstream.seen.length = 0;
        const { request } = await import('node:http');
        await new Promise(resolve => {
            const req = request({ host: '127.0.0.1', port: new URL(dev.url).port, path: '/api/sync', method: 'POST',
                headers: { Authorization: 'Bearer test-token', 'Content-Type': 'text/plain' } }, res => { res.resume(); res.on('end', resolve); });
            req.end('ignored body');
        });
        assert.equal(upstream.seen[0].method, 'POST');
        assert.equal(upstream.seen[0].url, '/sync');
        assert.equal(upstream.seen[0].headers['content-length'] ?? '0', '0');
    });

    test('passes status and adds no-store', async () => {
        const r = await raw(dev.url, '/api/status', { Authorization: 'Bearer x' });
        assert.equal(r.status, 401);
        assert.equal(r.headers['cache-control'], 'no-store');
        assert.match(r.headers['content-type'], /^application\/json/);
    });

    test('upstream down gives 502', async () => {
        const down = await createDevServer({ root, target: 'local', port: 0, upstreamOverride: 'http://127.0.0.1:9' });
        try {
            const r = await raw(down.url, '/api/status');
            assert.equal(r.status, 502);
            assert.equal(r.body, '{"error":"upstream"}');
            assert.equal(r.headers['cache-control'], 'no-store');
        } finally {
            await down.close();
        }
    });
});
