// Training data: the read-only token, requests to the training Worker, checks on every reply,
// and the saved copy used offline. Never part of the habit sync (Storage.exportAll/importAll).
const TrainingData = (() => {
    'use strict';

    const WORKER = 'https://habitual-training.alessio-carfora.workers.dev';
    const TOKEN_KEY = 'habitual_training_token';
    const CACHE_KEY = 'habitual_training_cache';
    const TOKEN_PATTERN = /^[\x21-\x7e]{32,512}$/; // printable, no spaces
    const READ_TIMEOUT_MS = 15000;
    const REFRESH_TIMEOUT_MS = 60000;
    const MAX_DETAILS = 20;

    const inFlight = new Set();
    const unauthorizedCallbacks = [];

    // ---- Storage (any access can throw, e.g. in private browsing) ----

    function read(key) {
        try {
            return localStorage.getItem(key);
        } catch {
            return null;
        }
    }

    function remove(key) {
        try {
            localStorage.removeItem(key);
        } catch {
            // nothing more to do
        }
    }

    // ---- Token ----

    function getToken() {
        const token = read(TOKEN_KEY);
        return token && TOKEN_PATTERN.test(token) ? token : null;
    }

    function setToken(raw) {
        const token = String(raw ?? '').trim();
        if (!TOKEN_PATTERN.test(token)) return false;
        try {
            localStorage.setItem(TOKEN_KEY, token);
            return true;
        } catch {
            return false;
        }
    }

    // Removes the token and the saved copy, and cancels every request still running.
    function forget() {
        for (const controller of inFlight) controller.abort();
        inFlight.clear();
        remove(TOKEN_KEY);
        remove(CACHE_KEY);
    }

    function onUnauthorized(callback) {
        unauthorizedCallbacks.push(callback);
    }

    // ---- Reply checks: strict for the fields the page reads; other fields are ignored ----

    const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/;
    const LOCAL_DATE = /^\d{4}-\d\d-\d\d$/;
    const SESSION_ID = /^(h-[\w-]{1,64}|g-\d{1,20})$/;

    const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
    const orNull = check => v => v === null || check(v);
    const finite = v => typeof v === 'number' && Number.isFinite(v);
    const num = orNull(finite);
    const str = orNull(v => typeof v === 'string');
    const bool = v => typeof v === 'boolean';
    const time = v => typeof v === 'string' && ISO_TIME.test(v);
    const date = v => typeof v === 'string' && LOCAL_DATE.test(v);
    const id = v => typeof v === 'string' && SESSION_ID.test(v);
    const listOf = check => v => Array.isArray(v) && v.every(check);
    const shape = spec => v => isObject(v) && Object.keys(spec).every(key => spec[key](v[key]));
    const numbers = (...keys) => Object.fromEntries(keys.map(key => [key, num]));

    const SESSION_ROW = {
        id, kind: v => v === 'lift' || v === 'activity', title: str, start_time: time, end_time: orNull(time),
        local_date: date, paired_id: orNull(id), activity_type: str,
        ...numbers('duration_s', 'exercise_count', 'working_sets', 'volume_kg', 'avg_hr', 'max_hr', 'calories', 'distance_m'),
    };
    const validList = shape({ sessions: listOf(shape(SESSION_ROW)), next: str });

    const SET = shape({ type: str, ...numbers('weight_kg', 'reps', 'distance_m', 'duration_s', 'rpe', 'custom_metric', 'e1rm_kg') });
    const COMPARE_FIELDS = {
        basis: v => v === 'weight' || v === 'reps', prev_date: orNull(date), first_time: bool, same_title: bool,
        ...numbers('top_kg', 'prev_top_kg', 'reps_at_top', 'prev_reps_at_top', 'reps_total', 'prev_reps_total'),
    };
    const COMPARE = shape(COMPARE_FIELDS);
    const EXERCISE = shape({
        title: str, template_id: str, type: str, notes: str, superset: num, e1rm_kg: num,
        sets: listOf(SET), compare: orNull(COMPARE),
    });
    const ACTIVITY = shape({
        id, paired_with: orNull(id), type: str, start_time: time, end_time: orNull(time), te_label: str,
        zones_s: v => Array.isArray(v) && v.length === 5 && v.every(num), is_manual: bool,
        ...numbers('elapsed_s', 'duration_s', 'moving_s', 'distance_m', 'avg_speed_mps', 'calories', 'avg_hr', 'max_hr',
            'aerobic_te', 'anaerobic_te', 'bb_change', 'steps', 'total_sets', 'total_reps', 'overlap_s'),
    });
    const HR = shape({ samples: listOf(p => Array.isArray(p) && p.length === 2 && p.every(finite)), complete: bool });
    const GOING_IN = shape({
        night: date, sleep_label: str, hrv_status: str,
        ...numbers('sleep_s', 'deep_s', 'light_s', 'rem_s', 'awake_s', 'sleep_score', 'sleep_avg_hr', 'hrv_ms',
            'hrv_weekly_ms', 'hrv_baseline_low_ms', 'hrv_baseline_high_ms', 'resting_hr', 'bb_at_wake'),
    });
    const validDetail = shape({
        // Activities have no notes.
        session: shape({ ...SESSION_ROW, notes: v => v === undefined || str(v) }),
        exercises: listOf(EXERCISE),
        activity: orNull(ACTIVITY), hr: orNull(HR), going_in: orNull(GOING_IN),
    });

    const validStatus = shape({
        hevy: shape({
            configured: bool, last_attempt: orNull(time), last_success: orNull(time), last_error: str, history_complete: bool,
            ...numbers('workouts', 'workouts_in_hevy', 'unreadable_workouts', 'exercises_pending'),
        }),
        garmin: shape({
            configured: bool, last_attempt: orNull(time), last_success: orNull(time), last_error: str,
            step_errors: v => isObject(v) && Object.values(v).every(e => typeof e === 'string'),
            cooldown_until: orNull(time), cooldown_reason: str, history_complete: bool, history_error: str, pairing_error: str,
            ...numbers('activities', 'sessions_paired', 'days_pending', 'days_skipped', 'hr_pending'),
        }),
    });
    const validRefresh = shape({ started: bool });

    const WEEK = shape({
        from: date, to: date, until: time, sessions: finite, weigh_ins: finite,
        ...numbers('sleep_s', 'hrv_ms', 'resting_hr', 'weight_kg'),
        compare: listOf(shape({ template_id: str, title: str, date, ...COMPARE_FIELDS })),
    });
    const LIFT = shape({
        template_id: str, title: str, type: str, date,
        ...numbers('weight_kg', 'reps', 'duration_s', 'distance_m', 'e1rm_kg'),
    });
    const validTrends = shape({ week: shape({ this: WEEK, last: WEEK }), lifts: listOf(LIFT) });

    // ---- Requests ----

    const fail = reason => ({ ok: false, reason });

    async function request(path, check, { method = 'GET', timeout = READ_TIMEOUT_MS } = {}) {
        const token = getToken();
        if (!token) return fail('no_token');

        const controller = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, timeout);
        inFlight.add(controller);
        try {
            let response;
            try {
                response = await fetch(WORKER + path, {
                    method,
                    headers: { Authorization: `Bearer ${token}` },
                    credentials: 'omit',
                    cache: 'no-store',
                    referrerPolicy: 'no-referrer',
                    signal: controller.signal,
                });
            } catch {
                if (timedOut) return fail('unreachable');
                if (controller.signal.aborted) return fail('aborted');
                return fail(navigator.onLine === false ? 'offline' : 'unreachable');
            }

            if (response.status === 401) {
                // Only if this is still the stored token: a newer one is left alone.
                if (getToken() === token) {
                    forget();
                    for (const callback of unauthorizedCallbacks) {
                        try {
                            callback();
                        } catch {
                            // one failing listener must not stop the others
                        }
                    }
                }
                return fail('unauthorized');
            }
            if (response.status === 404) return fail('not_found');
            if (!response.ok) return fail('unreachable');

            let body;
            try {
                body = await response.json();
            } catch {
                if (timedOut) return fail('unreachable');
                return fail(controller.signal.aborted ? 'aborted' : 'bad_reply');
            }
            if (controller.signal.aborted) return fail(timedOut ? 'unreachable' : 'aborted');
            return check(body) ? { ok: true, data: body } : fail('bad_reply');
        } finally {
            clearTimeout(timer);
            inFlight.delete(controller);
        }
    }

    function fetchStatus() {
        return request('/status', validStatus);
    }

    function fetchSessions(next) {
        const query = next ? `?before=${encodeURIComponent(next)}` : '';
        return request(`/sessions${query}`, validList);
    }

    async function fetchSession(sessionId) {
        if (!id(sessionId)) return fail('not_found');
        return request(`/sessions/${encodeURIComponent(sessionId)}`, validDetail);
    }

    function fetchTrends() {
        return request('/trends', validTrends);
    }

    function refresh() {
        return request('/sync', validRefresh, { method: 'POST', timeout: REFRESH_TIMEOUT_MS });
    }

    // ---- Saved copy ----

    const validCache = c => isObject(c) && c.v === 1 && time(c.saved_at)
        && (c.list === null || validList(c.list))
        && (c.status === null || validStatus(c.status))
        // Copies saved before the weekly view have no trends.
        && (c.trends === undefined || (validTrends(c.trends) && time(c.trends_saved_at)))
        && isObject(c.details) && Object.values(c.details).every(validDetail)
        && listOf(key => typeof key === 'string' && Object.prototype.hasOwnProperty.call(c.details, key))(c.order);

    function loadCache() {
        try {
            const cache = JSON.parse(read(CACHE_KEY));
            return validCache(cache) ? cache : null;
        } catch {
            return null;
        }
    }

    const isQuotaError = e => e && (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED' || e.code === 22);

    // Writes the copy. When storage is full: drop the oldest details, then give up, leaving what was
    // there before. `stamp` names the saved time to update, if any: `saved_at` is when everything was
    // last read (markRead) and trends keep their own, so saving one part never makes the rest look new.
    function save(cache, stamp) {
        // Once the token is gone (Forget, or refused), a reply still arriving must not bring the copy back.
        if (!getToken()) return 'no token';
        const attempt = () => {
            try {
                if (stamp) cache[stamp] = new Date().toISOString();
                localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
                return 'saved';
            } catch (e) {
                return isQuotaError(e) ? 'full' : 'failed';
            }
        };
        let outcome = attempt();
        while (outcome === 'full' && cache.order.length) {
            delete cache.details[cache.order.shift()];
            outcome = attempt();
        }
    }

    const emptyCache = () => ({ v: 1, saved_at: new Date().toISOString(), list: null, status: null, details: {}, order: [] });

    function cacheList(list) {
        const cache = loadCache() ?? emptyCache();
        cache.list = list;
        save(cache);
    }

    function cacheStatus(status) {
        const cache = loadCache() ?? emptyCache();
        cache.status = status;
        save(cache);
    }

    function cacheTrends(trends) {
        const cache = loadCache() ?? emptyCache();
        cache.trends = trends;
        save(cache, 'trends_saved_at');
    }

    function cacheDetail(sessionId, detail) {
        if (!id(sessionId)) return;
        const cache = loadCache() ?? emptyCache();
        cache.details[sessionId] = { ...detail, hr: null }; // no page draws the heart-rate curve yet
        cache.order = cache.order.filter(key => key !== sessionId).concat(sessionId);
        while (cache.order.length > MAX_DETAILS) delete cache.details[cache.order.shift()];
        save(cache);
    }

    // Status, sessions and the newest session were all just read.
    function markRead() {
        const cache = loadCache();
        if (cache) save(cache, 'saved_at');
    }

    return {
        getToken,
        setToken,
        forget,
        onUnauthorized,
        fetchStatus,
        fetchSessions,
        fetchSession,
        fetchTrends,
        refresh,
        loadCache,
        cacheList,
        cacheStatus,
        cacheDetail,
        cacheTrends,
        markRead,
    };
})();
