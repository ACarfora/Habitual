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
