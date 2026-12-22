import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addDays, gmtToIso, isDateKey, msToIso, todayLondon } from '../src/dates.js';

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
