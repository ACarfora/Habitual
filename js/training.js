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

    function dateLabel(value, now = Date.now()) {
        const p = dateParts(value);
        const year = p.year === new Date(now).getFullYear() ? '' : ` ${p.year}`;
        return `${DAYS[p.weekday].slice(0, 3)} ${p.day} ${MONTHS[p.month].slice(0, 3)}${year}`;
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

    // Minutes under two hours, then hours and minutes: '62 min', '2 h 05', '7 h 10'.
    function duration(seconds) {
        const minutes = Math.round(seconds / 60);
        if (minutes < 120) return `${minutes} min`;
        return `${Math.floor(minutes / 60)} h ${pad(minutes % 60)}`;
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

    // One set as written in Hevy: '102.5×5', 'W 60×5', '+10×8', '−20×8', '×12', '400 m · 1:30', ' @8'.
    function set(s, templateType) {
        const w = s.weight_kg;
        let body;
        if (templateType === 'bodyweight_reps' && s.reps != null) {
            body = `+${plainNumber(w ?? 0)}×${s.reps}`;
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
            body = parts.join(' · ') || '–';
        }
        const rpe = s.rpe != null ? ` @${plainNumber(s.rpe)}` : '';
        return `${s.type === 'warmup' ? 'W ' : ''}${body}${rpe}`;
    }

    function setCount(sets) {
        const warmups = sets.filter(s => s.type === 'warmup').length;
        const count = `${sets.length} ${sets.length === 1 ? 'set' : 'sets'}`;
        return warmups ? `${count} (${warmups} warm-up)` : count;
    }

    // ---- Compared with last time ----

    const reps = n => `${n} ${n === 1 ? 'rep' : 'reps'}`;

    function compare(c, now = Date.now()) {
        if (!c) return null;
        let result;
        if (c.first_time) {
            result = { arrow: '', text: 'First time', spoken: 'first time' };
        } else {
            let repsNow;
            let repsBefore;
            if (c.basis === 'weight') {
                if (c.top_kg == null || c.prev_top_kg == null) return null;
                const change = Math.round((c.top_kg - c.prev_top_kg) * 100) / 100;
                if (change > 0) result = { arrow: '↑', text: `+${plainNumber(change)} kg on last time`, spoken: `up ${plainNumber(change)} kg on last time` };
                if (change < 0) result = { arrow: '↓', text: `${MINUS}${plainNumber(-change)} kg on last time`, spoken: `down ${plainNumber(-change)} kg on last time` };
                repsNow = c.reps_at_top;
                repsBefore = c.prev_reps_at_top;
            } else {
                repsNow = c.reps_total;
                repsBefore = c.prev_reps_total;
            }
            if (!result) {
                if (repsNow == null || repsBefore == null) return null;
                const more = repsNow - repsBefore;
                if (more > 0) result = { arrow: '↑', text: `+${reps(more)} on last time`, spoken: `up ${reps(more)} on last time` };
                else if (more < 0) result = { arrow: '↓', text: `${reps(-more)} short of last time`, spoken: `${reps(-more)} short of last time` };
                else result = { arrow: '=', text: 'same as last time', spoken: 'same as last time' };
            }
            if (c.prev_date) {
                result.text += ` (${dateLabel(c.prev_date, now)})`;
                result.spoken += ` on ${spokenDate(c.prev_date, now)}`;
            }
        }
        return result;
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
        if (hevy && hevy.last_error && hevy.last_success) lines.push(`Hevy hasn't updated since ${whenLabel(hevy.last_success)}`);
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
        return `Hevy updated ${when(status.hevy.last_success)} · Garmin updated ${when(status.garmin.last_success)}`;
    }

    const text = {
        compare, set, setCount, kg, duration, activityName, dateLabel, timeLabel,
        bodyState, needsRefresh, statusLines, historyLine, footer,
    };

    // The view comes in the next step.
    function show() {}
    function resume() {}

    return { text, show, resume };
})();
