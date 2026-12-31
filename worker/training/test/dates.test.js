import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addDays, gmtToIso, isDateKey, londonWallClockToIso, londonWeekStart, msToIso, todayLondon, weekRanges } from '../src/dates.js';

test('a date key is a real calendar date in YYYY-MM-DD form', () => {
    for (const good of ['2026-12-22', '2028-02-29', '2025-06-12']) assert.equal(isDateKey(good), true, good);
    for (const bad of ['2026-02-30', '2027-02-29', '2026-13-01', '2026-1-05', '26-01-05', '2026-01-05T00:00', '', null, 20260105, '2026-00-10', '2026-01-00']) {
        assert.equal(isDateKey(bad), false, String(bad));
    }
});

test('days are counted on the calendar, across clock changes, month and year ends', () => {
    assert.equal(addDays('2026-10-25', 1), '2026-10-26');
    assert.equal(addDays('2026-03-29', -1), '2026-03-28');
    assert.equal(addDays('2026-03-01', -1), '2026-02-28');
    assert.equal(addDays('2028-02-28', 1), '2028-02-29');
    assert.equal(addDays('2026-12-31', 1), '2027-01-01');
    assert.equal(addDays('2026-12-22', -27), '2026-11-25');
});

test("today is London's date, whatever the machine's time zone", () => {
    assert.equal(todayLondon(Date.UTC(2026, 5, 30, 23, 30)), '2026-07-01');
    assert.equal(todayLondon(Date.UTC(2026, 11, 31, 23, 59)), '2026-12-31');
    assert.equal(todayLondon(Date.UTC(2026, 9, 25, 0, 30)), '2026-10-25');
});

test('epoch milliseconds become a UTC time only when they are a sensible whole number', () => {
    assert.equal(msToIso(1796158813000), '2026-12-01T21:00:13.000Z');
    for (const bad of [0, -1, 1.5, '1796158813000', null, undefined, NaN, Infinity, 9e15, Number.MAX_SAFE_INTEGER + 2]) {
        assert.equal(msToIso(bad), null, String(bad));
    }
});

test("Garmin's zone-less GMT text becomes the same 24-character UTC form as every other time", () => {
    assert.equal(gmtToIso('2026-12-01 18:00:13'), '2026-12-01T18:00:13.000Z');
    assert.equal(gmtToIso('2026-12-01 18:00:13').length, msToIso(1796158813000).length);
    assert.equal(gmtToIso('2026-12-01T00:00:00.0'), '2026-12-01T00:00:00.000Z', "the heart-rate day's form");
    for (const bad of ['0999-06-01 00:00:00', '1969-12-31 23:59:59', '2100-01-01 00:00:00', '9999-12-31 23:00:00']) {
        assert.equal(gmtToIso(bad), null, `${bad}: outside the years msToIso accepts`);
    }
    for (const bad of ['2026-12-01T18:00:13Z', '2026-12-01 18:00:13+01:00', '2026-12-01 18:00', '2026-13-01 18:00:00', '2026-12-01 25:00:00', '', null, 5]) {
        assert.equal(gmtToIso(bad), null, String(bad));
    }
});

// ---- Weeks for the weekly view (Phase 5) ----

test('a week starts on the Monday on or before the date', () => {
    assert.equal(londonWeekStart('2026-12-30'), '2026-12-28'); // Wednesday
    assert.equal(londonWeekStart('2026-12-28'), '2026-12-28'); // Monday gives itself
    assert.equal(londonWeekStart('2027-01-03'), '2026-12-28'); // Sunday gives the Monday before
    assert.equal(londonWeekStart('2027-01-04'), '2027-01-04');
    assert.equal(londonWeekStart('2028-03-05'), '2028-02-28'); // across a leap day
});

test('a London wall-clock time becomes the right UTC moment, summer and winter', () => {
    assert.equal(londonWallClockToIso('2026-07-01', '18:00:00'), '2026-07-01T17:00:00.000Z');
    assert.equal(londonWallClockToIso('2026-12-01', '18:00:00'), '2026-12-01T18:00:00.000Z');
    assert.equal(londonWallClockToIso('2026-12-28', '00:00:00'), '2026-12-28T00:00:00.000Z');
    assert.equal(londonWallClockToIso('2026-06-01', '00:00:00'), '2026-05-31T23:00:00.000Z');
});

test('the repeated autumn hour uses its first occurrence; the missing spring hour moves to the next valid minute', () => {
    assert.equal(londonWallClockToIso('2026-10-25', '01:30:00'), '2026-10-25T00:30:00.000Z'); // 01:30 BST, the first one
    assert.equal(londonWallClockToIso('2026-03-29', '01:30:00'), '2026-03-29T01:00:00.000Z'); // 02:00 BST
});

test('cutoff keeps London wall-clock time across the March change', () => {
    const ranges = weekRanges(Date.parse('2026-03-30T14:00:00Z')); // Monday 30 Mar, 15:00 BST
    assert.equal(ranges.last.until, '2026-03-23T15:00:00.000Z'); // 15:00 GMT, not 14:00Z
    assert.equal(ranges.this.until, '2026-03-30T14:00:00.000Z');
});

test('cutoff keeps London wall-clock time across the October change', () => {
    const ranges = weekRanges(Date.parse('2026-10-26T15:00:00Z')); // Monday 26 Oct, 15:00 GMT
    assert.equal(ranges.last.until, '2026-10-19T14:00:00.000Z'); // 15:00 BST
});

test('week of a Sunday 23:30 London', () => {
    const ranges = weekRanges(Date.parse('2027-01-03T23:30:00Z'));
    assert.deepEqual(ranges.this, { from: '2026-12-28', to: '2027-01-03', until: '2027-01-03T23:30:00.000Z' });
    assert.deepEqual(ranges.last, { from: '2026-12-21', to: '2026-12-27', until: '2026-12-27T23:30:00.000Z' });
});

test('just after London midnight on a Monday starts a new week (in summer, still Sunday in UTC)', () => {
    const ranges = weekRanges(Date.parse('2026-06-28T23:15:00Z')); // Monday 29 Jun 00:15 BST
    assert.deepEqual(ranges.this, { from: '2026-06-29', to: '2026-06-29', until: '2026-06-28T23:15:00.000Z' });
    assert.deepEqual(ranges.last, { from: '2026-06-22', to: '2026-06-22', until: '2026-06-21T23:15:00.000Z' });
});
