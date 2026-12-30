// Runs the site's page scripts in Node for testing, with stand-ins for the browser parts they use.
// Test tooling only: the site itself never needs Node.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

// localStorage backed by a Map. With `quota` (characters of keys plus values), a write that would
// go over it throws an error named QuotaExceededError and changes nothing, as browsers do.
export function fakeStorage({ quota = Infinity } = {}) {
    const items = new Map();
    const size = () => [...items].reduce((n, [k, v]) => n + k.length + v.length, 0);
    return {
        items,
        get length() { return items.size; },
        key: i => [...items.keys()][i] ?? null,
        getItem: key => (items.has(key) ? items.get(key) : null),
        setItem(key, value) {
            const text = String(value);
            const old = items.get(key);
            const after = size() - (old === undefined ? 0 : key.length + old.length) + key.length + text.length;
            if (after > quota) {
                const error = new Error('quota');
                error.name = 'QuotaExceededError';
                error.code = 22;
                throw error;
            }
            items.set(key, text);
        },
        removeItem: key => { items.delete(key); },
        clear: () => items.clear(),
    };
}

// fetch that records every request and leaves it open until the test answers it, unless
// `handler(request)` returns { status, body } (answered at once) or throws (a network error).
export function fakeFetch(handler) {
    const requests = [];
    const fetch = (url, options = {}) => new Promise((resolve, reject) => {
        const request = { url: String(url), options, aborted: false };
        const respond = (status, body) => resolve({
            status,
            ok: status >= 200 && status < 300,
            json: async () => (typeof body === 'string' ? JSON.parse(body) : JSON.parse(JSON.stringify(body))),
        });
        request.respond = respond;
        request.fail = () => reject(new TypeError('Failed to fetch'));
        options.signal?.addEventListener('abort', () => {
            request.aborted = true;
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
        });
        requests.push(request);
        if (handler) {
            try {
                const answer = handler(request);
                if (answer) respond(answer.status, answer.body);
            } catch {
                request.fail();
            }
        }
    });
    fetch.requests = requests;
    return fetch;
}

// Runs the given repo files, in order, in one context and returns the page modules they define.
export function loadPage(files, globals = {}) {
    const context = vm.createContext({
        localStorage: fakeStorage(),
        fetch: fakeFetch(),
        navigator: { onLine: true },
        AbortController, setTimeout, clearTimeout, console, URLSearchParams,
        ...globals,
    });
    let modules;
    files.forEach((file, i) => {
        let code = readFileSync(join(REPO, file), 'utf8');
        if (i === files.length - 1) {
            code += `\n;({ TrainingData: typeof TrainingData !== 'undefined' ? TrainingData : undefined,
                Training: typeof Training !== 'undefined' ? Training : undefined,
                Storage: typeof Storage !== 'undefined' ? Storage : undefined })`;
        }
        const result = vm.runInContext(code, context, { filename: file });
        if (i === files.length - 1) modules = result;
    });
    return { context, ...modules };
}

// Objects made inside the context have its own prototypes; this makes them comparable.
export const plain = value => JSON.parse(JSON.stringify(value));
