// Garmin probe: shows the SHAPE of the data the Garmin Personal API returns, never the values.
//
// Run on your own Mac, from worker/training:   npm run probe
//                                   or:        npm run probe:checks  (yes/no answers for Phase 3)
//
// It asks for your Garmin Personal API key (typing hidden), swaps it for a short-lived access
// token, then reads one recent sample of each kind of data the dashboard needs. For each, it
// prints field names, types and date formats. Numbers, names, dates and IDs are never printed,
// so the output is safe to paste into a chat. Only Garmin is contacted: one POST swaps the key
// for the token, and every other request is a GET.

const HOST = 'https://personal.connectapi.garmin.com';
const TOKEN_PATH = '/personalapitoken-service/personal-api/personal-api-key/token';
const TIMEOUT_MS = 20_000;
const MAX_DEPTH = 6;

// ---------------------------------------------------------------------------------------------
// Shape description. Everything printed comes from here, so this is where values must not leak.

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_DATE_TIME = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;
const UTC_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/;
const OFFSET_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?[+-]\d{2}:?\d{2}$/;

// A field name as Garmin writes them: lower case first, then letters, digits and underscores.
// Anything else (capitals first, three or more digits in a row, or what could be a hex ID) is
// treated as data, because names, gear, exercise categories and IDs are sometimes used as keys.
function isFieldName(key) {
    return /^[a-z][A-Za-z0-9_]{0,49}$/.test(key) && !/\d{3}/.test(key) && !/^[0-9a-f]{6,}$/i.test(key);
}

// Counts are shown as rough sizes, since an exact count can itself be personal (say, weigh-ins).
function roughly(n) {
    if (n === 0) return 'empty';
    if (n === 1) return 'one';
    if (n < 10) return 'a few';
    if (n < 100) return 'tens';
    return 'hundreds or more';
}

// The layout of a date-time, with every digit replaced by what it stands for.
function layout(text) {
    const [date, time] = text.split(/[ T]/);
    const separator = text[10];
    const [clock, fraction] = time.split('.');
    const parts = ['hh', 'mm', 'ss'].slice(0, clock.split(':').length).join(':');
    return `YYYY-MM-DD${separator}${parts}${fraction === undefined ? '' : '.s'}`;
}

function describeText(text) {
    if (DATE.test(text)) return 'date (YYYY-MM-DD)';
    if (LOCAL_DATE_TIME.test(text)) return `date-time with no time zone (${layout(text)})`;
    if (UTC_DATE_TIME.test(text)) return 'date-time in UTC';
    if (OFFSET_DATE_TIME.test(text)) return 'date-time with an offset';
    return 'text';
}

// What kind of value a key would be, if an object uses data as its keys.
function keyKind(key) {
    if (DATE.test(key)) return 'date';
    if (/^-?\d+$/.test(key)) return 'number';
    if (/^[0-9a-f-]{16,}$/i.test(key)) return 'ID';
    return isFieldName(key) ? null : 'value';
}

const empty = () => ({ scalars: new Set(), seen: 0 });

// Folds one value into a running summary, so list items are merged into one description.
function absorb(summary, value, depth) {
    summary.seen += 1;
    if (depth > MAX_DEPTH) {
        summary.truncated = true;
        return summary;
    }
    if (value === null || value === undefined) summary.scalars.add('null');
    else if (typeof value === 'boolean') summary.scalars.add('true/false');
    // JSON loses the difference between 121 and 121.0, so a whole number may still be a decimal field.
    else if (typeof value === 'number') summary.scalars.add(Number.isInteger(value) ? 'number' : 'decimal');
    else if (typeof value === 'string') summary.scalars.add(describeText(value));
    else if (Array.isArray(value)) absorbList(summary, value, depth);
    else absorbObject(summary, value, depth);
    return summary;
}

function absorbList(summary, list, depth) {
    summary.list ??= { most: 0, item: empty(), tuple: null, columns: null };
    const target = summary.list;
    target.most = Math.max(target.most, list.length);
    // Garmin explains its sample columns with lists of exactly { key, index }. Those keys are names.
    if (isColumnList(list)) {
        target.columns = [...list].sort((a, b) => a.index - b.index).map(x => x.key);
        return;
    }
    // Rows of one short, fixed width (such as [timestamp, heart rate]) are shown cell by cell.
    // Anything else is a list of lists, so a row's length is never shown exactly.
    const width = list.length && list.every(Array.isArray) ? list[0].length : 0;
    if (width > 0 && width <= 8 && list.every(row => row.length === width)) {
        target.tuple ??= [];
        for (const row of list) row.forEach((cell, i) => absorb(target.tuple[i] ??= empty(), cell, depth + 1));
        return;
    }
    for (const item of list) absorb(target.item, item, depth + 1);
}

// True only for lists like [{ key: 'timestamp', index: 0 }, { key: 'heartrate', index: 1 }].
function isColumnList(list) {
    if (!list.length) return false;
    const indexes = new Set();
    for (const item of list) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
        const fields = Object.keys(item).sort().join(',');
        if (fields !== 'index,key' || typeof item.key !== 'string' || !isFieldName(item.key)) return false;
        if (!Number.isInteger(item.index) || item.index < 0 || item.index >= list.length) return false;
        indexes.add(item.index);
    }
    return indexes.size === list.length;
}

function absorbObject(summary, object, depth) {
    const keys = Object.keys(object);
    const kinds = keys.map(keyKind);
    if (keys.length && kinds.every(Boolean) && new Set(kinds).size === 1) {
        summary.keyed ??= { by: kinds[0], most: 0, item: empty() };
        summary.keyed.most = Math.max(summary.keyed.most, keys.length);
        for (const key of keys) absorb(summary.keyed.item, object[key], depth + 1);
        return;
    }
    summary.object ??= { count: 0, fields: new Map() };
    summary.object.count += 1;
    keys.forEach((key, i) => {
        const name = kinds[i] ? `(a key that is a ${kinds[i]})` : key;
        if (!summary.object.fields.has(name)) summary.object.fields.set(name, empty());
        absorb(summary.object.fields.get(name), object[key], depth + 1);
    });
}

const ORDER = ['number', 'decimal', 'text', 'true/false'];
function scalarText(set) {
    const rank = s => (s === 'null' ? 99 : ORDER.includes(s) ? ORDER.indexOf(s) : 10);
    return [...set].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)).join(' | ');
}

// Renders a summary as indented lines. `label` is the field name, or '' for an unnamed level.
function render(summary, label, indent, lines) {
    const pad = '  '.repeat(indent);
    const lead = label ? `${pad}${label}: ` : pad;
    const scalars = scalarText(summary.scalars);
    const orAlso = scalars ? ` (or ${scalars})` : '';
    const nested = item => item.object || item.list || item.keyed || item.truncated;
    const someAre = item => (item.scalars.size ? ` (some items are ${scalarText(item.scalars)})` : '');

    if (summary.truncated) {
        lines.push(`${lead}(deeper levels not shown)`);
        return;
    }
    if (summary.list) {
        const { most, item, tuple, columns } = summary.list;
        const size = `list (${roughly(most)}) of`;
        if (columns) {
            lines.push(`${lead}columns ${columns.join(', ')}`);
        } else if (tuple) {
            lines.push(`${lead}${size} [${tuple.map(t => scalarText(t.scalars) || 'something nested').join(', ')}]${orAlso}`);
        } else if (nested(item)) {
            lines.push(`${lead}${size}${someAre(item)}${orAlso}`);
            renderItems(item, indent + 1, lines);
        } else {
            lines.push(`${lead}${size} ${scalarText(item.scalars) || 'nothing'}${orAlso}`);
        }
        return;
    }
    if (summary.keyed) {
        const { by, most, item } = summary.keyed;
        const size = `keyed by ${by} (${roughly(most)}) of`;
        if (nested(item)) {
            lines.push(`${lead}${size}${someAre(item)}${orAlso}`);
            renderItems(item, indent + 1, lines);
        } else {
            lines.push(`${lead}${size} ${scalarText(item.scalars)}${orAlso}`);
        }
        return;
    }
    if (summary.object) {
        if (label) lines.push(`${pad}${label}:${orAlso}`);
        renderFields(summary, label ? indent + 1 : indent, lines);
        return;
    }
    lines.push(`${lead}${scalars}`);
}

// The fields of an object, each marked "(in some)" if not every copy of the object has it.
function renderFields(summary, indent, lines) {
    for (const [name, child] of summary.object.fields) {
        const before = lines.length;
        render(child, name, indent, lines);
        if (child.seen < summary.object.count) lines[before] += ' (in some)';
    }
}

// What the items of a list (or the values of a keyed object) are: objects, lists, keyed objects
// or a mix. When they are a mix, each kind after the first says so.
function renderItems(item, indent, lines) {
    const pad = '  '.repeat(indent);
    const kinds = ['object', 'list', 'keyed'].filter(kind => item[kind]);
    if (item.object) renderFields(item, indent, lines);
    for (const kind of ['list', 'keyed']) {
        if (!item[kind]) continue;
        const part = [];
        render({ scalars: new Set(), seen: item.seen, [kind]: item[kind] }, '', indent, part);
        if (kinds.length > 1) part[0] = `${pad}(some items are ${kind === 'list' ? 'lists' : 'keyed'}) ${part[0].slice(pad.length)}`;
        lines.push(...part);
    }
    if (item.truncated) lines.push(`${pad}(deeper levels not shown)`);
}

export function describeShape(value) {
    const lines = [];
    const summary = absorb(empty(), value, 0);
    if (summary.object) renderFields(summary, 0, lines);
    else render(summary, '(whole reply)', 0, lines);
    return lines;
}

// ---------------------------------------------------------------------------------------------
// Talking to Garmin.

// An error whose name says what went wrong. Its message is never printed.
function failure(name) {
    return Object.assign(new Error(name), { name });
}

// Clears the screen and the scrollback, in macOS Terminal, iTerm and VS Code's terminal.
const CLEAR_SCREEN = '\x1b[2J\x1b[3J\x1b[H';

const SIGNALS = { SIGHUP: 129, SIGQUIT: 131, SIGTERM: 143 };

// Takes out what a terminal can add to a paste: bracketed-paste markers, arrow keys and other
// escape sequences, and control characters.
function cleanKey(typed) {
    return typed
        .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
        .replace(/\x1bO./g, '')
        .replace(/[\x00-\x1f\x7f]/g, '')
        .trim();
}

// Reads the key from the terminal without showing it, and keeps typing hidden until the run ends.
//
// 1. Typing is hidden first. Anything typed before that (say, the key pasted while npm was still
//    starting) was shown on screen. If anything arrives in the first moment, the probe waits for
//    typing to stop, throws all of it away, clears the screen and stops.
// 2. Then the prompt is shown and the key is read.
// 3. After Enter, typing stays hidden and is thrown away until `release` is called, so a key
//    pasted again while Garmin is answering cannot land in the output or reach the shell.
// The terminal is put back on release, Ctrl+C, a hang-up, quit or terminate signal, or exit.
export function askHidden(question, io = {}) {
    const {
        stdin = process.stdin, stdout = process.stdout, proc = process,
        exit = code => process.exit(code), settleMs = 250, quietMs = 500,
    } = io;
    return new Promise((resolve, reject) => {
        if (!stdin.isTTY || !stdout.isTTY) return reject(failure('NotTerminal'));

        let listener = null;
        const listen = next => {
            if (listener) stdin.off('data', listener);
            listener = next;
            if (next) stdin.on('data', next);
        };
        const onSignal = Object.fromEntries(Object.entries(SIGNALS).map(([name, code]) => [name, () => { restore(); exit(code); }]));
        let restored = false;
        function restore() {
            if (restored) return;
            restored = true;
            listen(null);
            stdin.setRawMode(false);
            stdin.pause();
            for (const [name, handler] of Object.entries(onSignal)) proc.off(name, handler);
            proc.off('exit', restore);
        }
        for (const [name, handler] of Object.entries(onSignal)) proc.on(name, handler);
        proc.on('exit', restore);

        stdin.setRawMode(true);
        stdin.setEncoding('utf8');
        let early = false;
        let cancelled = false;
        listen(chunk => {
            if (chunk.includes('\u0003')) cancelled = true;
            if (chunk.replaceAll('\u0003', '')) early = true;
        });
        stdin.resume();

        const giveUp = () => {
            stdout.write(CLEAR_SCREEN);
            restore();
            reject(failure('TypedEarly'));
        };
        const drain = () => {
            let timer = setTimeout(giveUp, quietMs);
            listen(() => {
                clearTimeout(timer);
                timer = setTimeout(giveUp, quietMs);
            });
        };
        const ask = () => {
            stdout.write(question);
            let typed = '';
            listen(chunk => {
                for (const char of chunk) {
                    if (char === '\u0003') {
                        restore();
                        stdout.write('\n');
                        return reject(failure('Cancelled'));
                    }
                    if (char === '\r' || char === '\n') {
                        stdout.write('\n');
                        listen(rest => {
                            if (!rest.includes('\u0003')) return;
                            restore();
                            stdout.write('\n');
                            exit(130);
                        });
                        return resolve({ key: cleanKey(typed), release: restore });
                    }
                    if (char === '\u007f' || char === '\b') typed = typed.slice(0, -1);
                    else typed += char;
                }
            });
        };

        setTimeout(() => {
            if (early) return drain();
            if (cancelled) {
                restore();
                return reject(failure('Cancelled'));
            }
            ask();
        }, settleMs);
    });
}

const london = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' });

// Today's date in London, and calendar arithmetic on YYYY-MM-DD dates. Steps of 24 hours would
// skip or repeat a day when the clocks change.
export function londonToday(now = Date.now()) {
    return london.format(new Date(now));
}

export function addDays(date, days) {
    const [year, month, day] = date.split('-').map(Number);
    return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

// Every value stored under `key`, at any depth. Used for yes/no answers only, never printed.
function valuesOf(value, key, found = [], depth = 0) {
    if (depth > 8 || !value || typeof value !== 'object') return found;
    for (const [name, child] of Object.entries(value)) {
        if (name === key) found.push(child);
        valuesOf(child, key, found, depth + 1);
    }
    return found;
}

// Whether the weights in a reply are grams (80.5 kg sent as 80500) or kg. The weights themselves
// are never shown. Averages need not be whole numbers, so only the size is checked.
export function weightUnit(body) {
    const weights = valuesOf(body, 'weight').filter(w => typeof w === 'number' && Number.isFinite(w));
    if (!weights.length) return 'none';
    if (weights.every(w => w >= 20_000 && w <= 400_000)) return 'grams';
    if (weights.every(w => w >= 20 && w <= 400)) return 'kg';
    return 'unclear';
}

const datesIn = body => ['calendarDate', 'summaryDate', 'date']
    .flatMap(key => valuesOf(body, key))
    .filter(value => typeof value === 'string' && DATE.test(value));

export function mentionsDate(body, date) {
    return datesIn(body).includes(date);
}

export function hasDateBefore(body, date) {
    return datesIn(body).some(found => found < date);
}

const yes = answer => (answer ? 'yes' : 'no');

async function call(path, headers, method = 'GET') {
    const started = Date.now();
    const response = await fetch(HOST + path, {
        method, headers, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await response.text();
    return {
        status: response.status,
        type: mediaKind(response.headers.get('content-type')),
        size: roughSize(Buffer.byteLength(text)),
        ms: Date.now() - started,
        text,
    };
}

// Garmin's own header text is never printed, only which kind it is.
function mediaKind(type) {
    if (!type) return 'no type';
    if (/^application\/([a-z0-9.-]+\+)?json\s*(;|$)/i.test(type)) return 'JSON';
    if (/^text\/plain\s*(;|$)/i.test(type)) return 'plain text';
    return 'other type';
}

function roughSize(bytes) {
    if (bytes === 0) return 'empty';
    if (bytes < 1_000) return 'under 1 KB';
    if (bytes < 10_000) return '1 to 10 KB';
    if (bytes < 100_000) return '10 to 100 KB';
    if (bytes < 1_000_000) return '100 KB to 1 MB';
    return 'over 1 MB';
}

function parse(text) {
    try { return JSON.parse(text); } catch { return undefined; }
}

function report(title, result) {
    console.log(`\n== ${title}`);
    console.log(`   reply ${result.status}, ${result.size}, ${result.ms} ms`);
    if (result.status === 204) return console.log('   no data for these dates');
    if (result.status !== 200) return console.log('   (the reply itself is not shown)');
    const body = parse(result.text);
    if (body === undefined) return console.log('   not JSON (not shown)');
    for (const line of describeShape(body)) console.log(`   ${line}`);
}

function lifetime(hours) {
    if (hours <= 0) return 'no longer: it has already expired';
    if (hours <= 72) return Math.round(hours) <= 1 ? 'about 1 hour' : `about ${Math.round(hours)} hours`;
    if (hours <= 366 * 24) return `about ${Math.round(hours / 24)} days`;
    return 'more than a year';
}

// Describes the token reply without revealing the token.
function reportToken(result) {
    console.log('\n== Access token');
    console.log(`   reply ${result.status}, ${result.type}, ${result.size}, ${result.ms} ms`);
    if (result.status !== 200) {
        const hint = result.status === 401 || result.status === 403 ? ' Garmin refused the key: check it was copied whole.' : '';
        console.log(`   no token.${hint}`);
        return null;
    }
    const body = parse(result.text);
    let token = typeof body === 'string' ? body : body === undefined ? result.text.trim() : null;
    if (body && typeof body === 'object') {
        console.log('   JSON with these fields:');
        for (const line of describeShape(body)) console.log(`     ${line}`);
        token = body.access_token ?? body.accessToken ?? body.token ?? null;
    } else {
        console.log('   plain text');
    }
    if (typeof token !== 'string' || !token) {
        console.log('   could not find the token in the reply');
        return null;
    }
    const parts = token.split('.');
    const claims = parts.length === 3 ? parse(Buffer.from(parts[1], 'base64url').toString()) : undefined;
    if (claims && typeof claims === 'object' && !Array.isArray(claims)) {
        const names = Object.keys(claims);
        const shown = names.filter(isFieldName);
        const hidden = names.length - shown.length;
        console.log(`   a JWT. Claim names: ${shown.join(', ')}${hidden ? ` (and ${hidden} hidden)` : ''}`);
        if (Number.isFinite(claims.exp)) console.log(`   lasts ${lifetime((claims.exp * 1000 - Date.now()) / 3_600_000)}`);
    } else {
        console.log('   not a JWT');
    }
    return token;
}

// `key` is passed in only by the tests; normally it is typed.
// `options.mode` is 'shapes' (npm run probe) or 'checks' (npm run probe:checks). `options.now`
// is set only by the tests.
export async function main(key, io, { mode = 'shapes', now = Date.now() } = {}) {
    console.log('Garmin probe: prints field names and types only, never your values.\n');
    let release = () => {};
    try {
        if (key === undefined) ({ key, release } = await askHidden('Garmin Personal API key (typing is hidden): ', io));
        if (!key) throw failure('NoKey');
        await probe(key, mode, londonToday(now));
    } finally {
        release();
    }
}

async function probe(key, mode, today) {
    const token = reportToken(await call(TOKEN_PATH, { Authorization: `ApiKey ${key}` }, 'POST'));
    if (!token) return;
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    if (mode === 'checks') await checks(headers, today);
    else await shapes(headers, today);
    console.log('\nDone. Nothing above contains your values. Copy from the "Garmin probe" line down.');
}

async function shapes(headers, today) {
    const yesterday = addDays(today, -1);
    const week = [addDays(today, -6), today];

    const activities = await call('/activitylist-service/activities/search/activities?start=0&limit=10', headers);
    report('Recent activities (10)', activities);

    // One activity is picked for the detail and heart-rate calls. Its ID and date stay in memory.
    const list = parse(activities.text);
    const picked = Array.isArray(list)
        ? list.find(a => a?.activityType?.typeKey === 'strength_training') ?? list[0]
        : null;
    // Both are checked before they go into a URL: a plain date, and an ID made of digits only.
    const start = typeof picked?.startTimeLocal === 'string' ? picked.startTimeLocal.slice(0, 10) : '';
    const pickedDate = DATE.test(start) ? start : yesterday;
    const pickedId = /^\d{1,20}$/.test(String(picked?.activityId ?? '')) ? String(picked.activityId) : null;
    if (pickedId) {
        const kind = picked.activityType?.typeKey === 'strength_training' ? 'strength activity' : 'activity';
        console.log(`\n   (using your most recent ${kind} for the next two calls)`);
        report('One activity in detail', await call(`/activity-service/activity/${pickedId}`, headers));
    }
    report('Heart rate through that day', await call(`/wellness-service/wellness/dailyHeartRate?date=${pickedDate}`, headers));
    report('Daily summary, one day', await call(`/usersummary-service/usersummary/daily?calendarDate=${yesterday}`, headers));
    report('Daily summaries, one week', await call(`/usersummary-service/v2/dailysummaries?startDate=${week[0]}&endDate=${week[1]}`, headers));
    report('Sleep, one week', await call(`/sleep-service/sleep/dailySleepSummariesByDate?startDate=${week[0]}&endDate=${week[1]}`, headers));
    report('HRV, one week', await call(`/hrv-service/hrv/daily/${week[0]}/${week[1]}`, headers));
    report('Body Battery, one week', await call(`/wellness-service/wellness/bodyBattery/reports/daily?startDate=${week[0]}&endDate=${week[1]}`, headers));
    report('VO2 max, one week', await call(`/metrics-service/metrics/maxmet/daily/${week[0]}/${week[1]}`, headers));
    report('Weight, 30 days', await call(`/weight-service/weight/range/${addDays(today, -29)}/${today}`, headers));
}

// Yes/no answers the Phase 3 design needs, plus the shape of the weight reply. Every date is
// worked out here from today's London date; nothing from a reply goes into a URL.
async function checks(headers, today) {
    const tomorrow = addDays(today, 1);
    const weekAgo = addDays(today, -7);
    const parsed = result => (result.status === 200 ? parse(result.text) : undefined);

    const weight = await call(`/weight-service/weight/range/${addDays(today, -29)}/${today}`, headers);
    report('Weight, 30 days up to today', weight);
    // Only the list of days counts. Garmin also names the weigh-ins just before and after the
    // range (previousDateWeight, nextDateWeight), and those are outside it by definition.
    const body = parsed(weight);
    const days = body && typeof body === 'object' ? body.dailyWeightSummaries : undefined;
    const answered = answer => (body === undefined ? 'not answered' : answer);
    const unit = { grams: 'yes', kg: 'no, it looks like kg', none: 'no weigh-ins found', unclear: 'unclear' }[weightUnit(days)];
    console.log(`   weight is in grams: ${answered(unit)}`);
    console.log(`   today's weigh-in is in the range: ${answered(yes(mentionsDate(days, today)))}`);
    console.log(`   today's weigh-in is only just after the range: ${answered(yes(mentionsDate(body?.nextDateWeight, today)))}`);

    console.log('\n== Yes/no checks');
    const check = async (label, path, answer) => {
        const result = await call(path, headers);
        console.log(`   ${label}: reply ${result.status}${answer ? `, ${answer(result)}` : ''}`);
    };
    const olderNights = result => `includes nights older than a week: ${yes(hasDateBefore(parsed(result), weekAgo))}`;
    const accepted = result => `accepted: ${yes(result.status === 200 || result.status === 204)}`;
    const sleep = (from, to) => `/sleep-service/sleep/dailySleepSummariesByDate?startDate=${from}&endDate=${to}`;
    const hrv = (from, to) => `/hrv-service/hrv/daily/${from}/${to}`;
    const weights = (from, to) => `/weight-service/weight/range/${from}/${to}`;

    await check('Sleep over 14 days', sleep(addDays(today, -13), today), olderNights);
    await check('Sleep over 28 days', sleep(addDays(today, -27), today), olderNights);
    await check('HRV over 14 days', hrv(addDays(today, -13), today), olderNights);
    await check('HRV over 28 days', hrv(addDays(today, -27), today), olderNights);
    await check('Activity list with 20 per page', '/activitylist-service/activities/search/activities?start=0&limit=20',
        result => { const list = parsed(result); return `more than 10 returned: ${yes(Array.isArray(list) && list.length > 10)}`; });
    await check('Weight over 90 days', weights(addDays(today, -89), today), accepted);
    await check('Weight ending tomorrow', weights(addDays(today, -6), tomorrow), accepted);
    await check('Sleep ending tomorrow', sleep(addDays(today, -6), tomorrow), accepted);
    await check('HRV ending tomorrow', hrv(addDays(today, -6), tomorrow), accepted);
    // Dates long before any data, to learn how each endpoint says "nothing here".
    await check('Sleep, a range with no data', sleep('2010-01-01', '2010-01-07'));
    await check('HRV, a range with no data', hrv('2010-01-01', '2010-01-07'));
    await check('Weight, a range with no data', weights('2010-01-01', '2010-01-07'));
    await check('Daily summary, a day with no data', '/usersummary-service/usersummary/daily?calendarDate=2010-01-04');
    await check('Heart rate, a day with no data', '/wellness-service/wellness/dailyHeartRate?date=2010-01-04');
}

// Only the kind of failure is shown: an error message could quote a reply, the key or the token.
const FAILURES = {
    TimeoutError: 'Garmin did not answer in time.',
    TypeError: 'could not reach Garmin.',
    NotTerminal: 'run this in a terminal, without redirecting its output, so the key can be typed hidden.',
    Cancelled: 'cancelled.',
    NoKey: 'no key entered.',
    TypedEarly: 'the key was typed before the prompt appeared, so it was shown on screen. '
        + 'The screen has been cleared; if you can still see the key, clear the terminal. '
        + 'Then run again and paste the key only after the prompt.',
};

export function failureMessage(error) {
    return `Stopped: ${Object.hasOwn(FAILURES, error?.name) ? FAILURES[error.name] : 'unexpected problem.'}`;
}

if (import.meta.main) {
    main(undefined, undefined, { mode: process.argv.includes('--checks') ? 'checks' : 'shapes' }).catch(error => {
        console.error(`\n${failureMessage(error)}`);
        process.exit(1);
    });
}
