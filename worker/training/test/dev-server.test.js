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

    // Another site could point its own name at 127.0.0.1 and read the files through the browser.
    test('answers only to its own address', async () => {
        const { port } = new URL(dev.url);
        for (const host of ['evil.example', `evil.example:${port}`, '127.0.0.1', '127.0.0.1:1', `localhost.evil.example:${port}`]) {
            upstream.seen.length = 0;
            for (const path of ['/', '/js/app.js', '/api/sessions']) {
                const r = await raw(dev.url, path, { Host: host, Authorization: 'Bearer test-token' });
                assert.equal(r.status, 403, `${host} ${path}`);
                assert.equal(r.body, 'Forbidden');
            }
            assert.equal(upstream.seen.length, 0, 'nothing is passed on');
        }
        // No Host at all, which only HTTP/1.0 allows.
        const { connect } = await import('node:net');
        const answer = await new Promise((resolve, reject) => {
            let text = '';
            const socket = connect(Number(port), '127.0.0.1', () => socket.write('GET / HTTP/1.0\r\n\r\n'));
            socket.on('data', d => { text += d; }).on('end', () => resolve(text)).on('error', reject);
        });
        assert.match(answer, /^HTTP\/1\.1 403 /);
        for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `LOCALHOST:${port}`]) {
            assert.equal((await raw(dev.url, '/', { Host: host })).status, 200, host);
        }
    });

    // In `wrangler dev`, the l key switches to the live database and t opens a public address.
    test('npm run dev stays local, with the keyboard shortcuts off', async () => {
        const { scripts } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
        assert.match(scripts.dev, /^wrangler dev --local /);
        assert.match(scripts.dev, / --show-interactive-dev-session=false( |$)/);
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
