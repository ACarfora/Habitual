// Training page: wording, formats and the small decisions behind them (text), and the view
// itself (show, resume). Figures come only from TrainingData; untrusted text reaches the page
// through textContent only.
const Training = (() => {
    'use strict';

    const DAY_MS = 86_400_000;
    const REFRESH_GAP_MS = 60_000;
    const MINUS = '−';
    const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const LOCAL_DATE = /^(\d{4})-(\d\d)-(\d\d)$/;
    // The five main lifts, in the order shown, by Hevy's exercise id. The title is only used until
    // the lift has been done; after that Hevy's own name is shown.
    const MAIN_LIFTS = [
        { template_id: 'D04AC939', title: 'Squat (Barbell)' },
        { template_id: '79D0BB3A', title: 'Bench Press (Barbell)' },
        { template_id: 'C6272009', title: 'Deadlift (Barbell)' },
        { template_id: '55E6546F', title: 'Bent Over Row (Barbell)' },
        { template_id: '7B8D84E8', title: 'Overhead Press (Barbell)' },
    ];

    // ---- Small formats ----

    // Up to two decimals, no trailing zeros: 102.5, 100, 1.25.
    const plainNumber = n => String(Math.round(n * 100) / 100);
    const pad = n => String(n).padStart(2, '0');

    // A calendar date (YYYY-MM-DD) stays that date in every time zone; a moment uses local time.
    function dateParts(value) {
        const match = LOCAL_DATE.exec(value);
        if (match) {
            const [year, month, day] = match.slice(1).map(Number);
            return { year, month: month - 1, day, weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay() };
        }
        const d = new Date(value);
        return { year: d.getFullYear(), month: d.getMonth(), day: d.getDate(), weekday: d.getDay() };
    }

    // Between figures and sets: a wide gap either side of a middle dot. The word joiner keeps the
    // dot on the same line as the figure before it, so a wrapped line never starts with a dot.
    const SEP = '\u2002\u2060·\u2002';

    function dateLabel(value, now = Date.now()) {
        const p = dateParts(value);
        const year = p.year === new Date(now).getFullYear() ? '' : ` ${p.year}`;
        return `${DAYS[p.weekday].slice(0, 3)} ${p.day} ${MONTHS[p.month].slice(0, 3)}${year}`;
    }

    // '23 Dec', with the year when it isn't this year.
    function shortDate(value, now = Date.now()) {
        const p = dateParts(value);
        const year = p.year === new Date(now).getFullYear() ? '' : ` ${p.year}`;
        return `${p.day} ${MONTHS[p.month].slice(0, 3)}${year}`;
    }

    function spokenDate(value, now = Date.now()) {
        const p = dateParts(value);
        const year = p.year === new Date(now).getFullYear() ? '' : ` ${p.year}`;
        return `${DAYS[p.weekday]} ${p.day} ${MONTHS[p.month]}${year}`;
    }

    function timeLabel(iso) {
        const d = new Date(iso);
        return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    function kg(n) {
        return `${n.toLocaleString('en-GB', { maximumFractionDigits: 1 })} kg`;
    }

    // Minutes under two hours, then hours and minutes: '62 min', '2h 05', '7h 15'.
    function duration(seconds) {
        const minutes = Math.round(seconds / 60);
        if (minutes < 120) return `${minutes} min`;
        return `${Math.floor(minutes / 60)}h ${pad(minutes % 60)}`;
    }

    function clock(seconds) {
        const s = Math.round(seconds);
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
    }

    function distance(metres) {
        return metres < 1000 ? `${Math.round(metres)} m` : `${plainNumber(metres / 1000)} km`;
    }

    const ACTIVITY_NAMES = { running: 'Running', walking: 'Walking', hiit: 'HIIT', strength_training: 'Strength training' };

    function activityName(typeKey) {
        if (!typeKey) return 'Activity';
        if (ACTIVITY_NAMES[typeKey]) return ACTIVITY_NAMES[typeKey];
        const words = typeKey.replace(/_/g, ' ').trim();
        return words ? words[0].toUpperCase() + words.slice(1) : 'Activity';
    }

    // ---- Sets ----

    // One set as written in Hevy: '102.5×5', '+10×8', '−20×8', '×12', '400 m, 1:30', ' @8'.
    function set(s, templateType) {
        const w = s.weight_kg;
        let body;
        if (templateType === 'bodyweight_reps' && s.reps != null) {
            body = w ? `+${plainNumber(w)}×${s.reps}` : `×${s.reps}`;
        } else if (templateType === 'bodyweight_assisted_reps' && s.reps != null) {
            body = `${MINUS}${plainNumber(Math.abs(w ?? 0))}×${s.reps}`;
        } else if (templateType === 'reps_only' && s.reps != null) {
            body = `×${s.reps}`;
        } else if ((templateType === 'weight_reps' || templateType == null) && w != null && s.reps != null) {
            body = `${plainNumber(w)}×${s.reps}`;
        } else {
            const parts = [];
            if (w != null) parts.push(`${plainNumber(w)} kg`);
            if (s.distance_m != null) parts.push(distance(s.distance_m));
            if (s.duration_s != null) parts.push(clock(s.duration_s));
            if (s.reps != null) parts.push(`×${s.reps}`);
            body = parts.join(', ') || '–';
        }
        const rpe = s.rpe != null ? ` @${plainNumber(s.rpe)}` : '';
        return `${body}${rpe}`;
    }

    // Warm-ups on one line marked W, working sets on the next: 'W 40×10 · 60×5', '140×5 · 140×3'.
    function setLines(sets, templateType) {
        const line = list => (list.length ? list.map(s => set(s, templateType)).join(SEP) : null);
        const warmup = line(sets.filter(s => s.type === 'warmup'));
        return { warmup: warmup && `W ${warmup}`, working: line(sets.filter(s => s.type !== 'warmup')) };
    }

    function setCount(sets) {
        const warmups = sets.filter(s => s.type === 'warmup').length;
        const count = `${sets.length} ${sets.length === 1 ? 'set' : 'sets'}`;
        return warmups ? `${count} (${warmups} warm-up)` : count;
    }

    // ---- Compared with last time ----

    const reps = n => `${n} ${n === 1 ? 'rep' : 'reps'}`;

    // Visible text is short ('+2.5 kg'); `spoken` is the full sentence for screen readers. Null
    // when there is nothing to compare.
    function change(c) {
        if (c.first_time) return { text: 'First time', spoken: 'first time' };
        let result;
        let repsNow;
        let repsBefore;
        if (c.basis === 'weight') {
            if (c.top_kg == null || c.prev_top_kg == null) return null;
            const more = Math.round((c.top_kg - c.prev_top_kg) * 100) / 100;
            if (more > 0) result = { text: `+${plainNumber(more)} kg`, spoken: `up ${plainNumber(more)} kg on last time` };
            if (more < 0) result = { text: `${MINUS}${plainNumber(-more)} kg`, spoken: `down ${plainNumber(-more)} kg on last time` };
            repsNow = c.reps_at_top;
            repsBefore = c.prev_reps_at_top;
        } else {
            repsNow = c.reps_total;
            repsBefore = c.prev_reps_total;
        }
        if (!result) {
            if (repsNow == null || repsBefore == null) return null;
            const more = repsNow - repsBefore;
            if (more > 0) result = { text: `+${reps(more)}`, spoken: `up ${reps(more)} on last time` };
            else if (more < 0) result = { text: `${MINUS}${reps(-more)}`, spoken: `${reps(-more)} short of last time` };
            else result = { text: '= same', spoken: 'same as last time' };
        }
        return result;
    }

    // The same with the day it is compared with: '+2.5 kg (23 Dec)'.
    function compare(c, now = Date.now()) {
        const result = c ? change(c) : null;
        if (!result || c.first_time || !c.prev_date) return result;
        return {
            text: `${result.text} (${shortDate(c.prev_date, now)})`,
            spoken: `${result.spoken}, ${spokenDate(c.prev_date, now)}`,
        };
    }

    // ---- Decisions ----

    // A lift with no watch recording is "waiting" for 24 real hours after it ended.
    function waiting(endTime, now) {
        const end = Date.parse(endTime);
        return Number.isFinite(end) && now - end < DAY_MS;
    }

    function bodyState(session, detail, now) {
        if (detail && detail.activity) return 'recording';
        return session.kind === 'lift' && waiting(session.end_time, now) ? 'waiting' : 'none';
    }

    // Ask the Worker to check again only while a recent lift is still waiting for Garmin, and at
    // most once a minute.
    function needsRefresh(sessions, now, lastAskedAt) {
        if (lastAskedAt != null && now - lastAskedAt < REFRESH_GAP_MS) return false;
        return sessions.some(s => s.kind === 'lift' && s.paired_id === null && waiting(s.end_time, now));
    }

    const whenLabel = iso => `${dateLabel(iso)}, ${timeLabel(iso)}`;

    // Fixed wording only: codes from the Worker are compared, never shown.
    function statusLines({ online, failed, savedAt, status }) {
        const lines = [];
        const garmin = status && status.garmin;
        const hevy = status && status.hevy;
        if (garmin && (garmin.last_error === 'garmin_key_rejected' || garmin.cooldown_reason === 'garmin_key_rejected')) {
            lines.push('Garmin key needs renewing — set a new one in your terminal.');
        }
        if (!online && savedAt) lines.push(`Offline · showing data from ${whenLabel(savedAt)}`);
        else if (failed && online && savedAt) lines.push(`Couldn't reach the training service · showing data from ${whenLabel(savedAt)}`);
        if (failed && !savedAt) lines.push("Couldn't reach the training service.");
        if (hevy && hevy.last_error) lines.push(hevy.last_success ? `Hevy last updated at ${whenLabel(hevy.last_success)}` : "Hevy hasn't updated yet");
        return lines;
    }

    function historyLine(status) {
        const garmin = status && status.garmin;
        return garmin && garmin.configured && !garmin.history_complete ? 'Garmin history loading' : null;
    }

    function footer(status, now = Date.now()) {
        const when = iso => {
            if (!iso) return 'never';
            const sameDay = new Date(iso).toDateString() === new Date(now).toDateString();
            return sameDay ? timeLabel(iso) : `${dateLabel(iso, now)}, ${timeLabel(iso)}`;
        };
        return `Hevy updated ${when(status.hevy.last_success)}${SEP}Garmin updated ${when(status.garmin.last_success)}`;
    }

    // ---- Session figures ----

    const ZONE_COUNT = 5;
    const NBSP = '\u00a0';
    const together = value => value.replace(/ /g, NBSP); // one figure, never split across lines

    function zones(seconds) {
        if (!Array.isArray(seconds) || seconds.every(s => s == null)) return null;
        return Array.from({ length: ZONE_COUNT }, (_, i) => {
            const s = seconds[i];
            return together(`Z${i + 1} ${s == null ? '–' : `${Math.round(s / 60)} min`}`);
        }).join(SEP);
    }

    // Garmin's codes in sentence case: 'UNBALANCED' → 'Unbalanced'.
    function code(value) {
        if (!value) return null;
        if (value === 'VO2MAX') return 'VO2 max';
        const words = value.replace(/_/g, ' ').trim().toLowerCase();
        return words ? words[0].toUpperCase() + words.slice(1) : null;
    }

    function trainingEffect(a) {
        const values = [
            a.aerobic_te != null ? `aerobic ${a.aerobic_te.toFixed(1)}` : null,
            a.anaerobic_te != null ? `anaerobic ${a.anaerobic_te.toFixed(1)}` : null,
        ].filter(Boolean).join(SEP);
        const label = code(a.te_label);
        if (label && values) return `${label} (${values})`;
        return label || values || null;
    }

    function sleep(g) {
        if (g.sleep_s == null) return null;
        const extra = [g.sleep_score, code(g.sleep_label)].filter(v => v != null).join(', ');
        return extra ? `${duration(g.sleep_s)} (${extra})` : duration(g.sleep_s);
    }

    function hrv(g) {
        if (g.hrv_ms == null) return null;
        const status = code(g.hrv_status);
        return status ? `${g.hrv_ms} ms (${status})` : `${g.hrv_ms} ms`;
    }

    // Garmin dates a night by the day you woke up.
    function goingInHeading(goingIn, session, now = Date.now()) {
        if (!goingIn || !goingIn.night) return 'Going in';
        return goingIn.night === session.local_date ? 'Going in (last night)' : `Going in (${dateLabel(goingIn.night, now)})`;
    }

    function sessionTitle(session) {
        if (session.kind === 'activity') return activityName(session.activity_type);
        return session.title || 'Workout';
    }

    function sessionWhen(session, now = Date.now()) {
        const end = session.end_time ? `–${timeLabel(session.end_time)}` : '';
        const length = session.duration_s != null ? ` (${duration(session.duration_s)})` : '';
        return `${dateLabel(session.start_time, now)}${SEP}${timeLabel(session.start_time)}${end}${length}`;
    }

    // Volume counts working sets of weighted lifts only (a timed warm-up is not part of it).
    function volumeLine(session, exercises) {
        const sets = exercises.filter(e => e.type === 'weight_reps')
            .reduce((n, e) => n + e.sets.filter(s => s.type !== 'warmup').length, 0);
        if (!session.volume_kg || !sets) return null;
        return `Working volume: ${kg(session.volume_kg)} (${sets} ${sets === 1 ? 'set' : 'sets'})`;
    }

    function pace(metres, seconds) {
        if (metres == null || seconds == null || metres < 100) return null;
        const perKm = Math.round(seconds / (metres / 1000));
        return `${Math.floor(perKm / 60)}:${pad(perKm % 60)} /km`;
    }

    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

    function listRow(session, now = Date.now()) {
        const parts = [session.duration_s != null ? duration(session.duration_s) : null];
        if (session.kind === 'lift') {
            if (session.exercise_count) parts.push(plural(session.exercise_count, 'exercise'));
            if (session.volume_kg) parts.push(kg(session.volume_kg));
            if (session.paired_id === null) parts.push(waiting(session.end_time, now) ? 'waiting for watch' : 'no watch');
        } else if (session.distance_m != null) {
            parts.push(distance(session.distance_m));
        }
        if (session.avg_hr != null) parts.push(`avg HR ${session.avg_hr}`);
        const figures = parts.filter(Boolean).map(together);
        return { date: dateLabel(session.start_time, now), summary: [sessionTitle(session), ...figures].join(SEP) };
    }

    // ---- Week tab ----

    const DASH = '–';
    const NOT_DONE = 'Not done';
    const londonTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });

    // 'Mon 28 – Wed 30 Dec', 'Mon 30 Nov – Tue 1 Dec', or one day on a Monday. No years: the
    // ranges are always this week and last.
    function dayRange(from, to) {
        const day = (value, withMonth) => {
            const p = dateParts(value);
            return together(`${DAYS[p.weekday].slice(0, 3)} ${p.day}${withMonth ? ` ${MONTHS[p.month].slice(0, 3)}` : ''}`);
        };
        if (from === to) return day(to, true);
        return `${day(from, dateParts(from).month !== dateParts(to).month)}${NBSP}– ${day(to, true)}`;
    }

    // Weeks and the cutoff are London's, straight from the reply, whatever the device's clock says.
    function weekHeading(which, range) {
        const days = dayRange(range.from, range.to);
        return which === 'this'
            ? { label: 'This week', range: days }
            : { label: 'Last week', range: `${days}, ${together(`to ${londonTime.format(new Date(range.until))}`)}` };
    }

    // Averages are whole numbers, as on the Session tab. The number of weigh-ins follows the weight.
    function weekRows(week) {
        const row = (label, value) => ({ label, this: together(value(week.this)), last: together(value(week.last)) });
        const average = (key, format) => w => (w[key] == null ? DASH : format(w[key], w));
        return [
            row('Sessions', w => String(w.sessions)),
            row('Sleep (avg)', average('sleep_s', duration)),
            row('HRV (avg)', average('hrv_ms', n => `${Math.round(n)} ms`)),
            row('Resting HR (avg)', average('resting_hr', n => `${Math.round(n)} bpm`)),
            row('Weight (avg)', average('weight_kg', (n, w) => `${kg(n)} (${w.weigh_ins})`)),
        ];
    }

    // How each main lift went against the time before, in its latest session of each week.
    function liftRows(week, mainLifts) {
        const cell = (range, lift) => {
            const c = range.compare.find(row => row.template_id === lift.template_id);
            if (!c) return { text: NOT_DONE, spoken: 'not done' };
            return change(c) ?? { text: DASH, spoken: 'nothing to compare with' };
        };
        return mainLifts.map(lift => ({ name: lift.title, this: cell(week.this, lift), last: cell(week.last, lift) }));
    }

    // ---- Lifts tab ----

    // Matched by Hevy's id only, so a custom exercise with the same name stays among the others.
    function pickLifts(lifts, mainLifts = MAIN_LIFTS) {
        const isMain = lift => mainLifts.some(m => m.template_id === lift.template_id);
        return {
            main: mainLifts.map(m => lifts.find(lift => lift.template_id === m.template_id) ?? { ...m, missing: true }),
            other: lifts.filter(lift => !isMain(lift)),
        };
    }

    // The heaviest last working set in full: '102.5 kg × 5', '+10 kg × 8', '× 12', '400 m, 1:30'.
    function heaviestSet(lift) {
        const sign = { bodyweight_reps: '+', bodyweight_assisted_reps: MINUS }[lift.type] ?? '';
        const bodyweight = sign !== '';
        const load = lift.weight_kg == null || (bodyweight && lift.weight_kg === 0)
            ? null : `${sign}${plainNumber(bodyweight ? Math.abs(lift.weight_kg) : lift.weight_kg)} kg`;
        if (lift.reps != null) return [load, `× ${lift.reps}`].filter(Boolean).join(' ');
        const parts = [
            load,
            lift.distance_m != null ? distance(lift.distance_m) : null,
            lift.duration_s != null ? clock(lift.duration_s) : null,
        ].filter(Boolean);
        return parts.join(', ') || 'no working sets';
    }

    function liftLine(lift, now = Date.now()) {
        const name = lift.title || 'Exercise';
        if (lift.missing) return { name, set: 'Not done yet', e1rm: '', date: '' };
        return {
            name,
            set: together(heaviestSet(lift)),
            e1rm: lift.e1rm_kg != null ? together(`est. 1RM ${kg(lift.e1rm_kg)}`) : '',
            date: dateLabel(lift.date, now),
        };
    }

    const text = {
        compare, set, setLines, setCount, kg, duration, activityName, dateLabel, timeLabel,
        bodyState, needsRefresh, statusLines, historyLine, footer,
        zones, code, trainingEffect, sleep, hrv, goingInHeading, sessionTitle, sessionWhen, volumeLine, pace, listRow,
        weekHeading, weekRows, liftRows, pickLifts, liftLine,
    };

    // ---- The view ----
    // Static containers are found by id; everything inside them is built here with
    // createElement and textContent.

    const TABS = ['session', 'lifts', 'week'];
    const TAB_KEY = 'habitual_training_tab'; // this device only, never synced
    const LIST_STEP = 10;
    const $ = id => document.getElementById(id);

    let ready = false;
    let status = null; // the last status the Worker sent
    let latest = null; // { detail, session } of the newest session
    let shownId = null; // the session in the panel
    let list = []; // sessions loaded so far, newest first
    let next = null; // marker for the next page of sessions
    let listShown = LIST_STEP;
    let loadingMore = false;
    let sessionHeading = null; // focused when an earlier session opens, and on going back
    let backButton = null;
    let rowButtons = new Map(); // session id → its button in the history list
    let moreButton = null;
    let generation = 0; // each opening counts up; replies for an older one are not drawn
    let lastAskedAt = null; // when this page last asked the Worker to check Hevy and Garmin (memory only)
    let checkedAt = null; // set when the Worker had already just checked, for the footer
    let refreshing = false;
    let trends = null; // the weekly view and lift list last drawn
    let trendsSavedAt = null; // when they were read, shown when they can't be read again
    let otherLiftsOpen = false;
    let tokenRefused = false; // the last token was refused: say so until a new one is saved

    function el(tag, className, content) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (content != null) node.textContent = content;
        return node;
    }

    // Short text for the eye, with the full wording read aloud in its place.
    function readAs(className, visibleText, spoken) {
        const node = el('span', className);
        const visible = el('span', null, visibleText);
        visible.setAttribute('aria-hidden', 'true');
        node.append(visible, el('span', 'visually-hidden', spoken));
        return node;
    }

    // Redrawing replaces the buttons, so whichever had the keyboard focus must be given it again.
    const hasFocus = node => node !== null && document.activeElement === node;
    const refocus = node => node.focus({ preventScroll: true });

    function button(className, label, onClick) {
        const node = el('button', className, label);
        node.type = 'button';
        node.addEventListener('click', onClick);
        return node;
    }

    function savedTab() {
        try {
            const tab = localStorage.getItem(TAB_KEY);
            return TABS.includes(tab) ? tab : 'session';
        } catch {
            return 'session';
        }
    }

    function selectTab(name, moveFocus) {
        for (const tab of TABS) {
            const on = tab === name;
            const control = $(`training-tab-${tab}`);
            control.classList.toggle('active', on);
            control.setAttribute('aria-selected', String(on));
            control.setAttribute('tabindex', on ? '0' : '-1');
            $(`training-panel-${tab}`).classList.toggle('hidden', !on);
            if (on && moveFocus) control.focus();
        }
        try {
            localStorage.setItem(TAB_KEY, name);
        } catch {
            // remembering the tab is optional
        }
    }

    function setUp() {
        if (ready) return;
        ready = true;
        TABS.forEach((name, i) => {
            const control = $(`training-tab-${name}`);
            control.addEventListener('click', () => selectTab(name, false));
            control.addEventListener('keydown', event => {
                const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
                if (!step) return;
                event.preventDefault();
                selectTab(TABS[(i + step + TABS.length) % TABS.length], true);
            });
        });
        $('training-token').addEventListener('submit', saveToken);
        $('training-forget').addEventListener('click', forgetDevice);
        $('training-refresh').addEventListener('click', refreshNow);
        TrainingData.onUnauthorized(() => {
            generation += 1;
            tokenRefused = true;
            clearView();
            renderTokenBox(tokenRefused);
        });
        if (typeof window !== 'undefined' && window.addEventListener) {
            window.addEventListener('online', () => showStatus());
            window.addEventListener('offline', () => showStatus());
        }
        selectTab(savedTab(), false);
    }

    function clearView() {
        status = null;
        checkedAt = null;
        latest = null;
        shownId = null;
        list = [];
        next = null;
        sessionHeading = null;
        backButton = null;
        rowButtons = new Map();
        moreButton = null;
        $('training-session').replaceChildren();
        $('training-list').replaceChildren();
        trends = null;
        trendsSavedAt = null;
        otherLiftsOpen = false;
        $('training-week').replaceChildren();
        $('training-lifts').replaceChildren();
        renderStatus([], null, '');
    }

    // ---- Token ----

    function renderTokenBox(refused) {
        setUp();
        $('training-token').classList.remove('hidden');
        $('training-main').classList.add('hidden');
        $('training-refresh').classList.add('hidden');
        $('training-token-message').textContent = refused ? 'That token was refused. Paste the current one.' : '';
    }

    function saveToken(event) {
        event.preventDefault();
        const input = $('training-token-input');
        if (!TrainingData.setToken(input.value)) {
            $('training-token-message').textContent = "That doesn't look like a training token.";
            return;
        }
        input.value = '';
        tokenRefused = false;
        show();
    }

    function forgetDevice() {
        if (!confirm('Forget the training token and saved data on this device?')) return;
        generation += 1;
        TrainingData.forget();
        try {
            localStorage.removeItem(TAB_KEY);
        } catch {
            // nothing more to forget
        }
        tokenRefused = false;
        clearView();
        renderTokenBox(false);
    }

    // ---- Status and footer ----

    function renderStatus(lines, history, footerText) {
        const box = $('training-status');
        const all = history ? [...lines, history] : lines;
        box.replaceChildren(...all.map(line => el('p', 'training-status-line', line)));
        box.classList.toggle('hidden', all.length === 0);
        $('training-footer-text').textContent = footerText;
    }

    const isOnline = () => typeof navigator === 'undefined' || navigator.onLine !== false;

    function showStatus({ failed = false } = {}) {
        const cache = TrainingData.loadCache();
        const online = isOnline();
        const lines = text.statusLines({ online, failed, savedAt: cache && cache.saved_at, status });
        const checked = checkedAt == null ? '' : `${SEP}Checked ${timeLabel(new Date(checkedAt).toISOString())}`;
        renderStatus(lines, text.historyLine(status), status ? footer(status) + checked : '');
        updateRefreshButton();
    }

    function updateRefreshButton() {
        $('training-refresh').disabled = refreshing || !isOnline();
    }

    // ---- One session ----

    function metric(label, value) {
        if (value == null) return null;
        const row = el('p', 'training-metric');
        row.append(el('span', 'training-metric-label', `${label}: `), value);
        return row;
    }

    const note = message => el('p', 'training-note', message);
    const signed = n => (n > 0 ? `+${n}` : n < 0 ? `${MINUS}${-n}` : '0');

    function exerciseBlock(exercise) {
        const block = el('div', 'training-exercise');
        const title = el('h4', 'training-exercise-title');
        title.append(el('span', 'training-exercise-name', exercise.title || 'Exercise'));
        const change = text.compare(exercise.compare);
        if (change) title.append(' ', readAs('training-compare', change.text, change.spoken));
        block.append(title);
        const lines = text.setLines(exercise.sets, exercise.type);
        if (lines.warmup) block.append(el('p', 'training-sets training-warmups', lines.warmup));
        if (lines.working) block.append(el('p', 'training-sets', lines.working));
        block.append(el('p', 'training-set-count', text.setCount(exercise.sets)));
        return block;
    }

    function sessionCard(detail, session) {
        const card = el('section', 'training-card');
        const heading = el('h3', 'training-card-title training-session-title');
        heading.setAttribute('tabindex', '-1');
        sessionHeading = heading;
        heading.append(el('span', 'training-session-name', text.sessionTitle(session)), ' ',
            el('span', 'training-session-when', text.sessionWhen(session)));
        card.append(heading);
        if (session.notes) card.append(el('p', 'training-notes', session.notes));
        for (const exercise of detail.exercises) card.append(exerciseBlock(exercise));
        const volume = text.volumeLine(session, detail.exercises);
        if (volume) card.append(el('p', 'training-volume', volume));
        return card;
    }

    function garminCard(detail, session, current) {
        const card = el('section', 'training-card');
        card.append(el('h3', 'training-card-title', 'Garmin metrics'));
        const garmin = current && current.garmin;
        const notSetUp = Boolean(garmin && !garmin.configured);
        // A rejected key is Garmin failing too: the status line above names the cause.
        const failing = Boolean(garmin && (garmin.last_error || garmin.cooldown_reason === 'garmin_key_rejected'));
        const a = detail.activity;
        if (a) {
            const distanceShown = a.distance_m != null && a.distance_m >= 100;
            card.append(...[
                metric('Avg HR', a.avg_hr != null ? `${a.avg_hr} bpm` : null),
                metric('Max HR', a.max_hr != null ? `${a.max_hr} bpm` : null),
                distanceShown ? metric('Distance', distance(a.distance_m)) : null,
                distanceShown ? metric('Pace', pace(a.distance_m, a.duration_s)) : null,
                metric('Training effect', trainingEffect(a)),
                metric('Calories burned', a.calories != null ? `${Math.round(a.calories)} kcal` : null),
                metric('Body Battery', a.bb_change != null ? signed(a.bb_change) : null),
                metric('HR zones', zones(a.zones_s)),
            ].filter(Boolean));
        } else if (notSetUp) {
            card.append(note("Garmin isn't set up"));
        } else if (failing) {
            card.append(note('Garmin data unavailable right now'));
        } else {
            const state = bodyState(session, detail, Date.now());
            card.append(note(state === 'waiting' ? 'Waiting for your watch to sync' : 'No watch recording'));
        }
        const g = detail.going_in;
        const figures = g && [g.sleep_s, g.hrv_ms, g.resting_hr, g.bb_at_wake].some(v => v != null);
        if (notSetUp && !figures) return card;

        card.append(el('h4', 'training-subtitle', goingInHeading(g, session)));
        if (figures) {
            card.append(...[
                metric('Sleep', sleep(g)),
                metric('HRV', hrv(g)),
                metric('Resting HR', g.resting_hr != null ? `${g.resting_hr} bpm` : null),
                metric('Body Battery at wake', g.bb_at_wake != null ? String(g.bb_at_wake) : null),
            ].filter(Boolean));
        } else {
            card.append(note(failing ? 'Garmin data unavailable right now' : 'No recovery data for this session'));
        }
        return card;
    }

    function renderSession(detail, session, { isLatest, status: current = status } = {}) {
        setUp();
        shownId = session.id;
        if (isLatest) latest = { detail, session };
        const onHeading = hasFocus(sessionHeading);
        const onBack = hasFocus(backButton);
        const parts = isLatest ? [] : [backControl()];
        parts.push(sessionCard(detail, session), garminCard(detail, session, current));
        $('training-session').replaceChildren(...parts);
        if (onHeading) refocus(sessionHeading);
        else if (onBack && !isLatest) refocus(backButton);
        if (list.length) drawList();
    }

    function backControl() {
        backButton = button('training-back', '← Back to latest', backToLatest);
        return backButton;
    }

    function backToLatest() {
        if (latest) {
            renderSession(latest.detail, latest.session, { isLatest: true });
            focusSession(latest.session);
            return;
        }
        // The newest session never loaded: try again.
        shownId = null;
        $('training-session').replaceChildren(note('Loading…'));
        load(++generation);
    }

    const openSession = session => run(generation, () => readSession(session));

    async function readSession(session) {
        const cached = (TrainingData.loadCache() || { details: {} }).details[session.id];
        if (cached) {
            renderSession(cached, session, { isLatest: false });
            focusSession(session);
        } else {
            shownId = session.id;
            sessionHeading = null;
            $('training-session').replaceChildren(backControl(), note('Loading…'));
            focusSession(session);
        }
        const reply = await TrainingData.fetchSession(session.id);
        if (reply.ok) {
            TrainingData.cacheDetail(session.id, reply.data);
            if (shownId === session.id) {
                renderSession(reply.data, session, { isLatest: false });
                if (!cached) focusSession(session);
            }
        } else if (!cached && shownId === session.id && reply.reason !== 'unauthorized') {
            $('training-session').replaceChildren(backControl(),
                note("Couldn't open that session. Try again when you're online."));
        }
    }

    function focusSession(session) {
        const root = $('training-session');
        if (root.scrollIntoView) root.scrollIntoView({ block: 'start' });
        if (sessionHeading && shownId === session.id) sessionHeading.focus();
    }

    // ---- Earlier sessions ----

    function renderList(sessions, nextMarker) {
        setUp();
        list = sessions;
        next = nextMarker;
        listShown = LIST_STEP;
        drawList();
    }

    function drawList() {
        const root = $('training-list');
        const rows = list.filter(s => s.id !== shownId);
        const [focusedRow] = [...rowButtons].find(([, control]) => hasFocus(control)) ?? [];
        const onMore = hasFocus(moreButton);
        rowButtons = new Map();
        moreButton = null;
        if (!rows.length) {
            root.replaceChildren();
            return;
        }
        const items = el('ul', 'training-rows');
        for (const session of rows.slice(0, listShown)) {
            const row = listRow(session);
            const control = button('training-row', null, () => openSession(session));
            control.append(el('span', 'training-row-date', row.date), el('span', 'training-row-summary', row.summary));
            const item = el('li');
            item.append(control);
            items.append(item);
            rowButtons.set(session.id, control);
        }
        root.replaceChildren(el('h3', 'training-section-title', 'Session history'), items);
        if (rows.length > listShown || next) {
            moreButton = button('training-more', 'Show more', showMore);
            root.append(moreButton);
        }
        if (rowButtons.has(focusedRow)) refocus(rowButtons.get(focusedRow));
        else if (onMore && moreButton) refocus(moreButton);
    }

    const showMore = () => run(generation, readMore);

    async function readMore() {
        // The first new row takes the place of the button, so focus goes there.
        const redraw = () => {
            const shown = rowButtons.size;
            const onMore = hasFocus(moreButton);
            drawList();
            const added = [...rowButtons.values()][shown];
            if (onMore && added) refocus(added);
        };
        listShown += LIST_STEP;
        if (list.filter(s => s.id !== shownId).length >= listShown || !next) {
            redraw();
            return;
        }
        if (loadingMore) return;
        loadingMore = true;
        try {
            const reply = await TrainingData.fetchSessions(next);
            if (reply.ok) {
                list = list.concat(reply.data.sessions);
                next = reply.data.next;
            }
        } finally {
            loadingMore = false;
            redraw();
        }
    }

    // ---- Week tab ----

    // A titled table with this week beside last week. Each row is [name, cell, cell].
    function weekTable(id, title, columns, rows, className = '') {
        const card = el('section', 'training-table-card');
        const heading = el('h3', 'training-table-title', title);
        heading.id = id;
        const table = el('table', `training-table ${className}`);
        table.setAttribute('aria-labelledby', id);
        const head = el('tr');
        head.append(el('td'), ...columns.map(({ label, range }) => {
            const cell = el('th', null, label);
            cell.setAttribute('scope', 'col');
            if (range) cell.append(el('span', 'training-table-range', range));
            return cell;
        }));
        const thead = el('thead');
        thead.append(head);
        const tbody = el('tbody');
        for (const [name, ...cells] of rows) {
            const row = el('tr');
            const label = el('th', null, name);
            label.setAttribute('scope', 'row');
            row.append(label, ...cells.map(content => {
                const cell = el('td');
                cell.append(content);
                return cell;
            }));
            tbody.append(row);
        }
        table.append(thead, tbody);
        card.append(heading, table);
        return card;
    }

    const savedNote = savedAt => (savedAt ? [note(`Saved ${whenLabel(savedAt)}`)] : []);

    // `lifts` gives the main lifts their current Hevy names; `savedAt` marks figures that couldn't
    // be read again.
    function renderWeek(week, lifts = [], savedAt = null) {
        const figure = value => (value === DASH ? readAs('training-quiet', DASH, 'no data') : value);
        const outcome = ({ text: short, spoken }) => readAs(short === NOT_DONE || short === DASH ? 'training-quiet' : null, short, spoken);
        $('training-week').replaceChildren(
            ...savedNote(savedAt),
            weekTable('training-week-figures', 'Week on week', [weekHeading('this', week.this), weekHeading('last', week.last)],
                weekRows(week).map(row => [row.label, figure(row.this), figure(row.last)])),
            weekTable('training-week-lifts', 'Lift comparison', [{ label: 'This week' }, { label: 'Last week' }],
                liftRows(week, pickLifts(lifts).main).map(row => [row.name, outcome(row.this), outcome(row.last)]),
                'training-lift-table'),
        );
    }

    // ---- Lifts tab ----

    function renderLifts(lifts, savedAt = null) {
        const root = $('training-lifts');
        const { main, other } = pickLifts(lifts);
        const card = el('section', 'training-card');
        card.append(el('p', 'training-note training-lifts-intro', 'Latest lifts and estimated 1 rep maxes'));
        for (const lift of main) {
            const line = liftLine(lift);
            const block = el('div', 'training-lift');
            block.append(el('h3', 'training-exercise-title', line.name));
            for (const figure of [line.set, line.e1rm, line.date]) if (figure) block.append(el('p', 'training-sets', figure));
            card.append(block);
        }
        const hadFocus = document.activeElement !== null && document.activeElement === $('training-other-toggle');
        root.replaceChildren(...savedNote(savedAt), card);
        if (!other.length) return;

        // The rest are one line each: there can be dozens.
        const rest = el('div', 'training-other');
        rest.id = 'training-other';
        for (const lift of other) {
            const line = liftLine(lift);
            const block = el('div', 'training-other-lift');
            block.append(el('h3', 'training-exercise-title', line.name),
                el('p', 'training-sets', [line.set, line.e1rm, line.date].filter(Boolean).join(SEP)));
            rest.append(block);
        }
        const toggle = button('training-button', '', () => {
            otherLiftsOpen = !otherLiftsOpen;
            showOther();
        });
        toggle.id = 'training-other-toggle';
        toggle.setAttribute('aria-controls', 'training-other');
        const showOther = () => {
            toggle.textContent = otherLiftsOpen ? 'Hide other lifts' : 'Show other lifts';
            toggle.setAttribute('aria-expanded', String(otherLiftsOpen));
            rest.classList.toggle('hidden', !otherLiftsOpen);
        };
        showOther();
        card.append(toggle, rest);
        if (hadFocus) toggle.focus();
    }

    // Both tabs from the figures in hand, dated when they are not fresh.
    function drawTrends({ fresh }) {
        const savedAt = fresh ? null : trendsSavedAt;
        renderWeek(trends.week, trends.lifts, savedAt);
        renderLifts(trends.lifts, savedAt);
    }

    function trendsNote(message) {
        for (const id of ['training-week', 'training-lifts']) $(id).replaceChildren(note(message));
    }

    // ---- Loading ----

    // A reply is drawn only if it belongs to the latest opening and the view is on screen.
    const current = gen => gen === generation && !$('view-training').classList.contains('hidden');

    function renderCache() {
        const cache = TrainingData.loadCache();
        if (!cache) return false;
        status = cache.status || status;
        if (cache.list) {
            list = cache.list.sessions;
            next = cache.list.next;
            const first = list[0];
            if (first && cache.details[first.id]) renderSession(cache.details[first.id], first, { isLatest: true });
            drawList();
        }
        if (cache.trends) {
            trends = cache.trends;
            trendsSavedAt = cache.trends_saved_at;
        }
        showStatus();
        return Boolean(cache.list);
    }

    // The Week and Lifts tabs load beside the sessions: a slow or failed read here never holds up
    // or changes the Session tab, so nothing is thrown.
    async function readTrends(gen, token) {
        let drawn = false;
        try {
            const reply = await TrainingData.fetchTrends();
            if (reply.reason === 'unauthorized' || TrainingData.getToken() !== token) return;
            if (reply.ok) TrainingData.cacheTrends(reply.data);
            if (!current(gen)) return;
            if (reply.ok) {
                trends = reply.data;
                trendsSavedAt = new Date().toISOString();
            }
            if (trends) {
                drawTrends({ fresh: reply.ok });
                drawn = true;
            }
        } catch {
            // the note below says so
        }
        if (!drawn && current(gen)) trendsNote("Couldn't load this right now.");
    }

    // Reads status, the list and the newest session; saves each, and draws them if still current.
    // Returns the sessions read (or null), or { unauthorized } / { stale }.
    async function read(gen) {
        const token = TrainingData.getToken();
        const trendsRead = readTrends(gen, token);
        const [statusReply, listReply] = await Promise.all([TrainingData.fetchStatus(), TrainingData.fetchSessions()]);
        if (statusReply.reason === 'unauthorized' || listReply.reason === 'unauthorized') return { unauthorized: true };
        if (TrainingData.getToken() !== token) return { stale: true }; // forgotten or replaced while reading
        if (statusReply.ok) TrainingData.cacheStatus(statusReply.data);
        if (listReply.ok) TrainingData.cacheList(listReply.data);
        const sessions = listReply.ok ? listReply.data.sessions : null;
        const first = sessions && sessions[0];
        let detailReply = null;
        if (first) {
            detailReply = await TrainingData.fetchSession(first.id);
            if (detailReply.reason === 'unauthorized') return { unauthorized: true };
            if (TrainingData.getToken() !== token) return { stale: true };
            if (detailReply.ok) TrainingData.cacheDetail(first.id, detailReply.data);
        }
        const failed = !statusReply.ok || !listReply.ok || Boolean(detailReply && !detailReply.ok);
        if (!failed) TrainingData.markRead();
        if (!current(gen)) return { stale: true };

        if (statusReply.ok) status = statusReply.data;
        if (listReply.ok) {
            const viewingLatest = shownId === null || (latest && shownId === latest.session.id);
            list = sessions;
            next = listReply.data.next;
            listShown = LIST_STEP;
            if (!first) {
                latest = null;
                $('training-session').replaceChildren(note('No sessions yet. They appear here after Hevy or your watch syncs.'));
            } else if (detailReply.ok) {
                if (viewingLatest) renderSession(detailReply.data, first, { isLatest: true });
                else latest = { detail: detailReply.data, session: first };
            }
            drawList();
        }
        // Nothing to show and nothing coming: clear 'Loading…' and let the status line explain.
        if (failed && !latest && shownId === null) $('training-session').replaceChildren();
        showStatus({ failed });
        await trendsRead; // so a second read never overlaps this one
        return { sessions };
    }

    // Asks the Worker to check Hevy and Garmin now, then reads again whatever it answers.
    async function askAndRead(gen) {
        lastAskedAt = Date.now();
        const reply = await TrainingData.refresh();
        if (reply.reason === 'unauthorized') return;
        checkedAt = reply.ok && reply.data.started === false ? Date.now() : null;
        await read(gen);
    }

    function showError() {
        renderStatus(['Something went wrong showing your training'], null, $('training-footer-text').textContent);
    }

    async function run(gen, work) {
        try {
            await work();
        } catch {
            if (current(gen)) showError();
        }
    }

    // Opening: read, and if a lift from the last 24 hours is still waiting for the watch, ask once.
    function load(gen) {
        return run(gen, async () => {
            const result = await read(gen);
            if (!result.sessions) return;
            if (text.needsRefresh(result.sessions, Date.now(), lastAskedAt)) await askAndRead(gen);
        });
    }

    // The refresh button: ask the Worker, unless this page asked in the last minute; then only read.
    async function refreshNow() {
        if (refreshing || !isOnline()) return;
        const gen = ++generation;
        const hadFocus = hasFocus($('training-refresh')); // lost while the button is switched off
        refreshing = true;
        updateRefreshButton();
        try {
            await run(gen, async () => {
                const recent = lastAskedAt != null && Date.now() - lastAskedAt < REFRESH_GAP_MS;
                if (recent) await read(gen);
                else await askAndRead(gen);
            });
        } finally {
            refreshing = false;
            updateRefreshButton();
            if (hadFocus && (!document.activeElement || document.activeElement === document.body)) refocus($('training-refresh'));
        }
    }

    // Switching to the Training view: the saved copy at once, then the Worker.
    function show() {
        setUp();
        const gen = ++generation;
        if (!TrainingData.getToken()) {
            renderTokenBox(tokenRefused);
            return;
        }
        $('training-token').classList.add('hidden');
        $('training-main').classList.remove('hidden');
        $('training-refresh').classList.remove('hidden');
        // A saved copy that can't be drawn must not stop the Worker being asked.
        try {
            if (!renderCache()) {
                $('training-session').replaceChildren(note('Loading…'));
                updateRefreshButton();
            }
            if (trends) drawTrends({ fresh: isOnline() });
            else trendsNote('Loading…');
        } catch {
            showError();
        }
        load(gen);
    }

    // Coming back to the app while on Training: read again, keeping whatever session is open.
    function resume() {
        const onScreen = latest !== null || list.length > 0;
        if (!TrainingData.getToken() || !onScreen) {
            show();
            return;
        }
        load(++generation);
    }

    return { text, show, resume, renderSession, renderList, renderWeek, renderLifts, renderTokenBox, renderStatus };
})();
