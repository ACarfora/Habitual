// Local test server for the Training page. Test tooling only: GitHub Pages never runs it.
//
//   npm run page -- --worker local    the page against `npm run dev` (invented data)
//   npm run page -- --worker live     the page against the live Worker (your real data)
//
// It serves the repo's static files on 127.0.0.1 and passes /api/* on to the chosen Worker, so
// the page talks to its own origin and nothing about localhost goes into the page's code or its
// security policy. Only js/training-data.js is changed as it is served: its Worker address
// becomes /api. Hidden files (.dev.vars, .git, .wrangler) and node_modules are never served.
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { resolve, sep, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKERS = {
    local: 'http://127.0.0.1:8787',
    live: 'https://habitual-training.alessio-carfora.workers.dev',
};
const WORKER_LITERAL = `'${WORKERS.live}'`;
const TYPES = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
    '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};
const UPSTREAM_TIMEOUT_MS = 90_000; // a refresh waits for the whole run

// The path as asked for, split and decoded, or null if any part could reach outside the page:
// hidden names (which also covers . and ..), node_modules, backslashes and NUL.
function safeParts(rawUrl) {
    const path = rawUrl.split('?')[0];
    let decoded;
    try {
        decoded = decodeURIComponent(path);
    } catch {
        return null;
    }
    if (!decoded.startsWith('/') || decoded.includes('\\') || decoded.includes('\0')) return null;
    const parts = decoded.split('/').filter(Boolean);
    if (parts.some(p => p.startsWith('.') || p === 'node_modules')) return null;
    return parts;
}

function reply(res, status, body, type = 'text/plain; charset=utf-8', extra = {}) {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...extra });
    res.end(body);
}

async function serveFile(req, res, root) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return reply(res, 405, 'Method not allowed', undefined, { Allow: 'GET, HEAD' });
    const parts = safeParts(req.url);
    if (!parts) return reply(res, 404, 'Not found');
    const file = resolve(root, ...(parts.length ? parts : ['index.html']));
    if (!file.startsWith(root + sep)) return reply(res, 404, 'Not found');
    let body;
    try {
        if (!(await stat(file)).isFile()) return reply(res, 404, 'Not found');
        body = await readFile(file);
    } catch {
        return reply(res, 404, 'Not found');
    }
    if (parts.join('/') === 'js/training-data.js') {
        const text = body.toString('utf8');
        // Exactly once, or the page could end up calling the live Worker from localhost.
        if (text.split(WORKER_LITERAL).length !== 2) return reply(res, 500, 'training-data.js: Worker address not found exactly once');
        body = text.replace(WORKER_LITERAL, "'/api'");
    }
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : body);
}

// Only the method and the token go on: no cookies, no Origin, no body (the API takes none).
async function passOn(req, res, upstream) {
    if (req.method !== 'GET' && req.method !== 'POST') return reply(res, 405, '{"error":"method_not_allowed"}', 'application/json');
    req.resume(); // drop any body
    const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    const path = req.url.split('?')[0].slice('/api'.length) || '/';
    const headers = req.headers.authorization ? { Authorization: req.headers.authorization } : {};
    let response;
    try {
        response = await fetch(upstream + path + query, {
            method: req.method, headers, redirect: 'manual', signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });
    } catch {
        return reply(res, 502, '{"error":"upstream"}', 'application/json');
    }
    const body = Buffer.from(await response.arrayBuffer());
    reply(res, response.status, body, response.headers.get('content-type') ?? 'application/json');
}

export async function createDevServer({ root, target, port = 0, upstreamOverride, log = false }) {
    if (!Object.hasOwn(WORKERS, target ?? '')) throw new Error('choose --worker local or --worker live');
    const upstream = upstreamOverride ?? WORKERS[target];
    const base = resolve(root);
    // Only its own address: another site could point a name of its own at 127.0.0.1 and read the
    // files here through the browser. The port is known once the server is listening.
    const ownHosts = () => ['127.0.0.1', 'localhost'].map(name => `${name}:${server.address().port}`);
    const server = createServer((req, res) => {
        if (!ownHosts().includes((req.headers.host ?? '').toLowerCase())) return reply(res, 403, 'Forbidden');
        const api = req.url === '/api' || req.url.startsWith('/api/') || req.url.startsWith('/api?');
        if (log) console.log(`${req.method} ${api ? req.url.split('?')[0] : req.url}`); // never headers or bodies
        (api ? passOn(req, res, upstream) : serveFile(req, res, base)).catch(() => {
            if (!res.headersSent) reply(res, 500, 'Server error');
            else res.end();
        });
    });
    await new Promise((ok, fail) => {
        server.once('error', fail);
        server.listen(port, '127.0.0.1', ok);
    });
    return {
        url: `http://127.0.0.1:${server.address().port}`,
        address: () => server.address(),
        close: () => new Promise(ok => { server.closeAllConnections?.(); server.close(() => ok()); }),
    };
}

// Command line: node scripts/dev-server.mjs --worker local|live [--port 8000]
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const args = process.argv.slice(2);
    const value = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
    const port = Number(value('--port') ?? 8000);
    try {
        const { url } = await createDevServer({ root, target: value('--worker'), port, log: true });
        const which = value('--worker') === 'live' ? 'the LIVE Worker (your real data)' : 'the local Worker (npm run dev)';
        console.log(`Training page test server: ${url}  (data from ${which}; Ctrl+C to stop)`);
    } catch (error) {
        console.error(error.message);
        process.exit(1);
    }
}
