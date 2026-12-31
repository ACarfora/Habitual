// Creating a formatter is slow, so one is shared.
const london = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
});

// Any ISO 8601 time to the single UTC format stored in the database, or null.
export function toIso(value) {
    if (typeof value !== 'string') return null;
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

// The London calendar day as YYYY-MM-DD, matching Storage.formatDateKey() on the site.
export function toLocalDate(iso) {
    const part = {};
    for (const { type, value } of london.formatToParts(new Date(iso))) part[type] = value;
    return `${part.year}-${part.month}-${part.day}`;
}

const DATE_KEY = /^(\d{4})-(\d{2})-(\d{2})$/;
const GMT_TEXT = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?$/;

// A real calendar date written as YYYY-MM-DD. 2026-02-30 is not one.
export function isDateKey(value) {
    const m = typeof value === 'string' ? DATE_KEY.exec(value) : null;
    if (!m) return false;
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

// Counts on the calendar, never in 24-hour steps, so clock changes cannot skip or repeat a day.
export function addDays(dateKey, days) {
    const [y, m, d] = dateKey.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export const todayLondon = (now = Date.now()) => toLocalDate(new Date(now).toISOString());

// Epoch milliseconds to the stored UTC format, or null unless a sensible whole number
// (after 1970, before the year 2100). Four-digit years keep London dates and text order right.
export function msToIso(ms) {
    return Number.isSafeInteger(ms) && ms > 0 && ms < 4_102_444_800_000 ? new Date(ms).toISOString() : null;
}

// Garmin's GMT times come as text with no zone ('2026-12-01 18:00:13' or
// '2026-12-01T00:00:00.0'). They are UTC; Date.parse would read them as local time.
export function gmtToIso(text) {
    const m = typeof text === 'string' ? GMT_TEXT.exec(text) : null;
    if (!m || !isDateKey(`${m[1]}-${m[2]}-${m[3]}`) || +m[4] > 23 || +m[5] > 59 || +m[6] > 59) return null;
    // Same years as msToIso, so a far-off date can never make a row the database refuses.
    return msToIso(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
}

// ---- Weeks for the weekly view ----

const londonClock = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
});

// The London date and time of a moment, as { date: 'YYYY-MM-DD', time: 'HH:MM:SS' }.
function londonParts(ms) {
    const part = {};
    for (const { type, value } of londonClock.formatToParts(new Date(ms))) part[type] = value;
    return { date: `${part.year}-${part.month}-${part.day}`, time: `${part.hour}:${part.minute}:${part.second}` };
}

// Weeks start on Monday.
export function londonWeekStart(dateKey) {
    const [y, m, d] = dateKey.split('-').map(Number);
    const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 is Sunday
    return addDays(dateKey, -((weekday + 6) % 7));
}

// The UTC moment of a London wall-clock time. London is UTC or one hour ahead, so one of
// those two readings is right. In the repeated autumn hour the earlier (summer-time) one is
// used; a time in the missing spring hour moves on to the first valid minute.
export function londonWallClockToIso(dateKey, hhmmss) {
    const [y, m, d] = dateKey.split('-').map(Number);
    const [h, min, sec] = hhmmss.split(':').map(Number);
    for (let extra = 0; extra <= 60; extra++) {
        // The wall-clock time written as if it were UTC, to compare with London's reading.
        const wall = new Date(Date.UTC(y, m - 1, d, h, min + extra, extra ? 0 : sec)).toISOString();
        for (const offsetHours of [1, 0]) {
            const ms = Date.parse(wall) - offsetHours * 3_600_000;
            const london = londonParts(ms);
            if (london.date === wall.slice(0, 10) && london.time === wall.slice(11, 19)) return new Date(ms).toISOString();
        }
    }
    return new Date(Date.UTC(y, m - 1, d, h, min, sec)).toISOString(); // never reached: no gap is longer than an hour
}

// This week (Monday 00:00 London until now) and last week (Monday 00:00 until the same London
// wall-clock time seven days ago). `to` is the last date of each, for figures kept by date.
export function weekRanges(now) {
    const today = todayLondon(now);
    const from = londonWeekStart(today);
    const lastTo = addDays(today, -7);
    return {
        this: { from, to: today, until: new Date(now).toISOString() },
        last: { from: addDays(from, -7), to: lastTo, until: londonWallClockToIso(lastTo, londonParts(now).time) },
    };
}
