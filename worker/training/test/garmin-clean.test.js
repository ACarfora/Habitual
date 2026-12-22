// Cleaning Garmin replies into the columns of migration 0002. Invented data only: every field
// that must never be stored carries a SECRET marker, and no cleaned row may contain one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanActivity, cleanHrv, cleanSleep, cleanSummary, cleanWeights, cutHeartRate } from '../src/garmin.js';

const NOW = '2026-12-22T09:00:00.000Z';
const leaks = value => JSON.stringify(value).match(/SECRET[\w-]*/g) ?? [];
const codeOf = fn => { try { fn(); } catch (error) { return { code: error.code, stops: error.stopsRun, message: error.message }; } return null; };

// An activity-list item in the shape the probe saw, with an outdoor run's GPS and place
// fields added (absent from the indoor sample, present on outdoor runs).
const listItem = (over = {}) => ({
    activityId: 21234567890,
    activityName: 'SECRET-NAME London Running',
    startTimeLocal: '2026-12-01 19:00:13',
    startTimeGMT: '2026-12-01 18:00:13',
    endTimeGMT: '2026-12-01 19:02:13',
    beginTimestamp: 1796148013000,
    activityType: { typeId: 13, typeKey: 'strength_training', parentTypeId: 29 },
    eventType: { typeId: 9, typeKey: 'SECRET-EVENT' },
    distance: 0.0,
    duration: 3601.4,
    elapsedDuration: 3720.6,
    movingDuration: 3500.2,
    averageSpeed: 0.0,
    calories: 410.0,
    bmrCalories: 90.0,
    averageHR: 124.0,
    maxHR: 158.0,
    steps: 1200,
    aerobicTrainingEffect: 2.8,
    anaerobicTrainingEffect: 1.1,
    trainingEffectLabel: 'AEROBIC_BASE',
    aerobicTrainingEffectMessage: 'SECRET-COACHING',
    hrTimeInZone_1: 600.5, hrTimeInZone_2: 1200.0, hrTimeInZone_3: 900.25, hrTimeInZone_4: 300, hrTimeInZone_5: 0,
    moderateIntensityMinutes: 20, vigorousIntensityMinutes: 15,
    differenceBodyBattery: -12,
    totalSets: 18, activeSets: 16, totalReps: 140,
    summarizedExerciseSets: [{ category: 'SECRET-BENCH', reps: 40 }],
    isManualActivity: false,
    ownerId: 'SECRET-OWNER-ID', ownerDisplayName: 'SECRET-OWNER', ownerFullName: 'SECRET-FULL-NAME',
    ownerProfileImageUrlSmall: 'https://example.invalid/SECRET-IMG.jpg',
    activityUUID: 'SECRET-UUID', deviceId: 'SECRET-DEVICE',
    startLatitude: 'SECRET-LAT', startLongitude: 'SECRET-LON', endLatitude: 'SECRET-LAT2', locationName: 'SECRET-PLACE',
    minTemperature: 'SECRET-TEMP', timeZoneUnitDTO: { timeZone: 'SECRET-ZONE' },
    privacy: { typeKey: 'SECRET-PRIVACY' },
    ...over,
});

test('an activity keeps only named fields, in UTC, ending at start plus elapsed time', () => {
    const row = cleanActivity(listItem(), NOW);
    assert.deepEqual(leaks(row), []);
    assert.deepEqual(row, {
        id: 21234567890, type_key: 'strength_training', parent_type_id: 29,
        start_time: '2026-12-01T18:00:13.000Z', end_time: '2026-12-01T19:02:13.600Z', local_date: '2026-12-01',
        elapsed_s: 3720.6, duration_s: 3601.4, moving_s: 3500.2, distance_m: 0, avg_speed_mps: 0, calories: 410,
        avg_hr: 124, max_hr: 158,
        zone1_s: 600.5, zone2_s: 1200, zone3_s: 900.25, zone4_s: 300, zone5_s: 0,
        aerobic_te: 2.8, anaerobic_te: 1.1, te_label: 'AEROBIC_BASE',
        moderate_min: 20, vigorous_min: 15, bb_change: -12, steps: 1200, total_sets: 18, total_reps: 140,
        is_manual: 0, fetched_at: NOW,
    });
});

test('an activity without a usable ID or start is dropped', () => {
    for (const id of [0, -4, 1.5, '21234567890', null, undefined, Number.MAX_SAFE_INTEGER + 2]) {
        assert.equal(cleanActivity(listItem({ activityId: id }), NOW), null, String(id));
    }
    assert.equal(cleanActivity(listItem({ beginTimestamp: null, startTimeGMT: 'SECRET' }), NOW), null);
    for (const raw of [null, [], 'x', 5]) assert.equal(cleanActivity(raw, NOW), null);
});

test("Garmin's GMT text is the fallback start, read as UTC, in the same format", () => {
    const row = cleanActivity(listItem({ beginTimestamp: 'SECRET' }), NOW);
    assert.equal(row.start_time, '2026-12-01T18:00:13.000Z');
    assert.equal(row.local_date, '2026-12-01');
});

test('the London date of an evening session in summer is the next day when it starts after 23:00 UTC', () => {
    const row = cleanActivity(listItem({ beginTimestamp: Date.UTC(2026, 6, 1, 23, 30) }), NOW);
    assert.equal(row.local_date, '2026-07-02');
});

test('impossible figures become empty, not stored', () => {
    const row = cleanActivity(listItem({
        averageHR: 400, maxHR: 5, calories: -1, distance: 5e9, elapsedDuration: 0, duration: 200_000, movingDuration: -3,
        hrTimeInZone_1: -5, aerobicTrainingEffect: 7, anaerobicTrainingEffect: 'x', differenceBodyBattery: 300,
        steps: -1, totalSets: 1.5e9, totalReps: '12', moderateIntensityMinutes: 5000,
        activityType: { typeKey: 'SECRET Type With Spaces', parentTypeId: 'x' }, trainingEffectLabel: 'secret free text',
        isManualActivity: 'yes',
    }), NOW);
    assert.deepEqual(leaks(row), []);
    for (const key of ['avg_hr', 'max_hr', 'calories', 'distance_m', 'elapsed_s', 'duration_s', 'moving_s', 'zone1_s', 'aerobic_te',
        'anaerobic_te', 'bb_change', 'steps', 'total_sets', 'total_reps', 'moderate_min', 'type_key', 'parent_type_id', 'te_label', 'end_time']) {
        assert.equal(row[key], null, key);
    }
    assert.equal(row.is_manual, 0);
    assert.equal(cleanActivity(listItem({ isManualActivity: true }), NOW).is_manual, 1);
});

test('heart rates are whole beats per minute', () => {
    assert.equal(cleanActivity(listItem({ averageHR: 123.6 }), NOW).avg_hr, 124);
});

test('a daily summary keeps resting HR, Body Battery at wake, stress, steps and intensity minutes', () => {
    const raw = {
        userProfileId: 'SECRET-PROFILE', uuid: 'SECRET-UUID', calendarDate: '2026-12-21',
        restingHeartRate: 51, bodyBatteryAtWakeTime: 78, averageStressLevel: 30, maxStressLevel: 'SECRET-MAX',
        totalSteps: 9012, moderateIntensityMinutes: 22, vigorousIntensityMinutes: 4,
        averageSpo2: 'SECRET-SPO2', wellnessDescription: 'SECRET-TEXT',
        bodyBatteryDynamicFeedbackEvent: { feedbackLongType: 'SECRET-FEEDBACK' },
    };
    const row = cleanSummary(raw, '2026-12-21', NOW);
    assert.deepEqual(leaks(row), []);
    assert.deepEqual(row, { date: '2026-12-21', resting_hr: 51, bb_at_wake: 78, stress_avg: 30, steps: 9012, moderate_min: 22, vigorous_min: 4, fetched_at: NOW });
    assert.equal(cleanSummary({ ...raw, averageStressLevel: -1 }, '2026-12-21', NOW).stress_avg, null, "Garmin's 'not enough data' is not a stress level");
});

test('a day the watch was not worn is no data, never a row of zeros', () => {
    assert.equal(cleanSummary({ calendarDate: '2026-12-21', restingHeartRate: null, totalSteps: null, bodyBatteryAtWakeTime: null, averageStressLevel: -2 }, '2026-12-21', NOW), null);
    assert.equal(cleanSummary({}, '2010-01-04', NOW), null);
});

test('a summary for a different day than the one asked for is a bad reply for that step only', () => {
    assert.deepEqual(codeOf(() => cleanSummary({ calendarDate: '2026-12-20', restingHeartRate: 51 }, '2026-12-21', NOW)),
        { code: 'garmin_bad_response', stops: false, message: 'garmin_bad_response' });
    assert.equal(codeOf(() => cleanSummary('SECRET', '2026-12-21', NOW)).code, 'garmin_bad_response');
});

const night = (over = {}) => ({
    id: 'SECRET-SLEEP-ID', userProfilePK: 'SECRET-PROFILE', calendarDate: '2026-12-21',
    sleepTimeSeconds: 27000, napTimeSeconds: 'SECRET-NAP',
    sleepStartTimestampGMT: 1797800000000, sleepEndTimestampGMT: 1797827000000,
    sleepStartTimestampLocal: 'SECRET-LOCAL', sleepEndTimestampLocal: 'SECRET-LOCAL',
    deepSleepSeconds: 5400, lightSleepSeconds: 14400, remSleepSeconds: 6000, awakeSleepSeconds: 1200,
    avgHeartRate: 52.5, averageSpO2Value: 'SECRET-SPO2', averageRespirationValue: 'SECRET-RESP',
    sleepScoreFeedback: 'SECRET-FEEDBACK', sleepScoreInsight: 'SECRET-INSIGHT',
    sleepScores: { overall: { value: 82, qualifierKey: 'GOOD' }, stress: { qualifierKey: 'SECRET-Q' } },
    sleepNeed: { feedback: 'SECRET-NEED' }, dailyNapDTOS: [{ napFeedback: 'SECRET-NAP' }],
    ...over,
});

test('a night keeps its times in UTC, stages, overnight HR and score, filed under the wake day', () => {
    const rows = cleanSleep([night()], '2026-12-15', '2026-12-23', NOW);
    assert.deepEqual(leaks(rows), []);
    assert.deepEqual(rows, [{
        date: '2026-12-21', sleep_start: '2026-12-20T20:53:20.000Z', sleep_end: '2026-12-21T04:23:20.000Z',
        sleep_s: 27000, deep_s: 5400, light_s: 14400, rem_s: 6000, awake_s: 1200, avg_hr: 52.5,
        score: 82, score_label: 'GOOD', fetched_at: NOW,
    }]);
});

test('nights with no sleep, or outside the dates asked for, are left out', () => {
    const rows = cleanSleep([
        night({ calendarDate: '2026-12-20', sleepTimeSeconds: 0 }),
        night({ calendarDate: '2026-12-19', sleepTimeSeconds: null }),
        night({ calendarDate: '2026-11-01' }),
        night({ calendarDate: 'SECRET-DATE' }),
        night({ calendarDate: '2026-12-22', sleepScores: { overall: { value: 140, qualifierKey: 'secret text' } }, sleepEndTimestampGMT: 'SECRET' }),
        null, 'SECRET',
    ], '2026-12-15', '2026-12-23', NOW);
    assert.deepEqual(leaks(rows), []);
    assert.deepEqual(rows.map(r => [r.date, r.score, r.score_label, r.sleep_end]), [['2026-12-22', null, null, null]]);
    assert.deepEqual(cleanSleep([], '2010-01-01', '2010-01-07', NOW), [], 'an empty range is no data');
    assert.equal(codeOf(() => cleanSleep({ SECRET: 1 }, '2026-12-15', '2026-12-23', NOW)).code, 'garmin_bad_response');
});

test('two items for the same night keep the longer sleep', () => {
    const rows = cleanSleep([night({ sleepTimeSeconds: 3600 }), night({ sleepTimeSeconds: 27000 }), night({ sleepTimeSeconds: 7200 })], '2026-12-15', '2026-12-23', NOW);
    assert.deepEqual(rows.map(r => r.sleep_s), [27000]);
});

test('HRV keeps last night, the 5-minute high, the weekly average, baseline and status', () => {
    const body = {
        userProfilePk: 'SECRET-PROFILE',
        hrvSummaries: [
            { calendarDate: '2026-12-21', weeklyAvg: 60, lastNightAvg: 62, lastNight5MinHigh: 80, status: 'BALANCED',
              baseline: { lowUpper: 'SECRET-LOW', balancedLow: 52, balancedUpper: 70, markerValue: 'SECRET-MARKER' },
              feedbackPhrase: 'SECRET-PHRASE', createTimeStamp: 'SECRET-CREATED' },
            { calendarDate: '2026-12-20', weeklyAvg: null, lastNightAvg: null, status: 'NONE' },
            { calendarDate: '2026-10-01', lastNightAvg: 61 },
            { calendarDate: '2026-12-19', lastNightAvg: 900, status: 'SECRET free text' },
        ],
    };
    const rows = cleanHrv(body, '2026-12-15', '2026-12-23', NOW);
    assert.deepEqual(leaks(rows), []);
    assert.deepEqual(rows, [{
        date: '2026-12-21', last_night_ms: 62, last_night_high_ms: 80, weekly_avg_ms: 60,
        baseline_low_ms: 52, baseline_high_ms: 70, status: 'BALANCED', fetched_at: NOW,
    }]);
    assert.deepEqual(cleanHrv(null, '2026-12-15', '2026-12-23', NOW), [], 'a 204 is no data');
    assert.equal(codeOf(() => cleanHrv([], '2026-12-15', '2026-12-23', NOW)).code, 'garmin_bad_response');
});

test('weights come from each day\'s latest weigh-in, in grams, converted to kg', () => {
    const body = {
        dailyWeightSummaries: [
            { summaryDate: '2026-12-21', numOfWeightEntries: 2, minWeight: 'SECRET-MIN', maxWeight: 'SECRET-MAX',
              latestWeight: { samplePk: 'SECRET-PK', date: 1797840000000, calendarDate: '2026-12-21', weight: 80512, bmi: 'SECRET-BMI', timestampGMT: 1797840000000, sourceType: 'SECRET-SOURCE' },
              allWeightMetrics: [] },
            { summaryDate: '2026-12-10', latestWeight: { calendarDate: '2026-12-10', weight: 81000, timestampGMT: 1796900000000 } },
        ],
        totalAverage: { weight: 'SECRET-AVG' },
        previousDateWeight: { calendarDate: '2026-11-01', weight: 82000, timestampGMT: 1793500000000 },
        nextDateWeight: { calendarDate: '2026-12-24', weight: 79000, timestampGMT: 1798100000000 },
    };
    const { rows, allParsed } = cleanWeights(body, '2026-12-01', '2026-12-23', NOW);
    assert.deepEqual(leaks(rows), []);
    assert.deepEqual(rows, [
        { date: '2026-12-21', weight_kg: 80.51, measured_at: '2026-12-21T08:00:00.000Z', fetched_at: NOW },
        { date: '2026-12-10', weight_kg: 81, measured_at: '2026-12-10T10:53:20.000Z', fetched_at: NOW },
    ]);
    assert.equal(allParsed, true);
});

test('a weight that is not plausible grams is dropped, so kg can never be stored as grams or the other way round', () => {
    const item = (weight, { date = '2026-12-21', ...extra } = {}) => ({ summaryDate: date, latestWeight: { calendarDate: date, weight, timestampGMT: 1797840000000, ...extra } });
    for (const bad of [80.5, 80, 500_000, 10_000, 25_000, 29_999, 300_001, 350_000, '80512', null]) {
        const { rows, allParsed } = cleanWeights({ dailyWeightSummaries: [item(bad), item(80_000, { date: '2026-12-20' })] }, '2026-12-01', '2026-12-23', NOW);
        assert.deepEqual(rows.map(r => r.weight_kg), [80], String(bad));
        assert.equal(allParsed, false);
    }
    const noTime = cleanWeights({ dailyWeightSummaries: [item(80_000, { timestampGMT: 'SECRET' }), item(80_000, { date: '2026-12-20' })] }, '2026-12-01', '2026-12-23', NOW);
    assert.deepEqual(noTime.rows.map(r => r.date), ['2026-12-20'], 'no weigh-in time, no row');
    assert.equal(noTime.allParsed, false);
    const mismatched = cleanWeights({ dailyWeightSummaries: [item(80_000, { calendarDate: '2026-12-19' }), item(80_000, { date: '2026-12-20' })] }, '2026-12-01', '2026-12-23', NOW);
    assert.deepEqual(mismatched.rows.map(r => r.date), ['2026-12-20'], "an entry filed under another day than its summary's is not trusted");
});

test('weights outside the dates asked for, or a reply with no list, are handled', () => {
    const out = cleanWeights({ dailyWeightSummaries: [{ summaryDate: '2026-11-01', latestWeight: { calendarDate: '2026-11-01', weight: 80_000, timestampGMT: 1793500000000 } }] }, '2026-12-01', '2026-12-23', NOW);
    assert.deepEqual(out.rows, []);
    assert.deepEqual(cleanWeights({ dailyWeightSummaries: [], totalAverage: { weight: null } }, '2010-01-01', '2010-01-07', NOW), { rows: [], allParsed: true });
    assert.equal(codeOf(() => cleanWeights({ SECRET: [] }, '2026-12-01', '2026-12-23', NOW)).code, 'garmin_bad_response');
    assert.equal(codeOf(() => cleanWeights({ dailyWeightSummaries: [{ latestWeight: { weight: 'SECRET' } }] }, '2026-12-01', '2026-12-23', NOW)).code, 'garmin_bad_response',
        'a list where nothing parses means the shape has changed');
});

// A day's heart rate in the probe's shape: [epoch ms, bpm or null], about every 2 minutes.
function hrDay({ from = Date.UTC(2026, 11, 1, 0, 0), every = 120_000, count = 720, descriptors = [{ key: 'timestamp', index: 0 }, { key: 'heartrate', index: 1 }], swap = false } = {}) {
    const values = Array.from({ length: count }, (_, i) => {
        const ts = from + i * every;
        const bpm = i % 50 === 7 ? null : 60 + (i % 70);
        return swap ? [bpm, ts] : [ts, bpm];
    });
    return {
        userProfilePK: 'SECRET-PROFILE', calendarDate: '2026-12-01',
        startTimestampGMT: '2026-12-01T00:00:00.0', endTimestampGMT: '2026-12-02T00:00:00.0',
        startTimestampLocal: 'SECRET-LOCAL', endTimestampLocal: 'SECRET-LOCAL',
        restingHeartRate: 'SECRET-RHR', heartRateValues: values, heartRateValueDescriptors: descriptors,
    };
}

const session = (id, startHour, minutes) => {
    const start = Date.UTC(2026, 11, 1, startHour, 0);
    return { id, start_time: new Date(start).toISOString(), end_time: new Date(start + minutes * 60_000).toISOString() };
};

test('heart rate is cut to each session as [seconds from the start, bpm], skipping gaps', () => {
    const { byActivity, hasData, spanStart, spanEnd } = cutHeartRate(hrDay(), [session(1, 18, 60), session(2, 20, 30)]);
    assert.equal(hasData, true);
    assert.equal(spanStart, Date.UTC(2026, 11, 1));
    assert.equal(spanEnd, Date.UTC(2026, 11, 2));
    const one = byActivity.get(1);
    assert.equal(one.samples[0][0], 0);
    assert.ok(one.samples.every(([offset, bpm]) => Number.isInteger(offset) && offset >= 0 && offset <= 3600 && Number.isInteger(bpm)));
    assert.equal(one.sample_count, one.samples.length);
    assert.ok(one.sample_count >= 29 && one.sample_count <= 31, String(one.sample_count));
    assert.equal(one.complete, 1);
    assert.equal(byActivity.get(2).samples.at(-1)[0] <= 1800, true);
    assert.deepEqual(leaks([...byActivity.values()]), []);
});

test('columns are found by their labels, not by position', () => {
    const swapped = hrDay({ swap: true, descriptors: [{ key: 'heartrate', index: 0 }, { key: 'timestamp', index: 1 }] });
    assert.deepEqual(cutHeartRate(swapped, [session(1, 18, 60)]).byActivity.get(1).samples, cutHeartRate(hrDay(), [session(1, 18, 60)]).byActivity.get(1).samples);
});

test('a curve that stops before the session ends is marked incomplete', () => {
    const partial = hrDay({ count: 560 }); // samples stop at about 18:40
    const out = cutHeartRate(partial, [session(1, 18, 60)]).byActivity.get(1);
    assert.equal(out.complete, 0);
});

test('a day with no heart-rate values is no data, and a reply without the column labels is a bad reply', () => {
    for (const values of [null, []]) {
        const out = cutHeartRate({ ...hrDay(), heartRateValues: values }, [session(1, 18, 60)]);
        assert.equal(out.hasData, false);
        assert.equal(out.byActivity.size, 0);
    }
    assert.equal(cutHeartRate({}, [session(1, 18, 60)]).hasData, false, 'the empty reply for a day long ago');
    const { heartRateValues, ...renamed } = hrDay();
    assert.equal(codeOf(() => cutHeartRate({ ...renamed, heartRateValuesRenamed: heartRateValues }, [session(1, 18, 60)])).code, 'garmin_bad_response',
        'a reply without the values key, other than {}, is a shape not known');
    assert.equal(codeOf(() => cutHeartRate({ ...hrDay(), heartRateValueDescriptors: [{ key: 'SECRET', index: 0 }] }, [session(1, 18, 60)])).code, 'garmin_bad_response');
    assert.equal(codeOf(() => cutHeartRate('SECRET', [session(1, 18, 60)])).code, 'garmin_bad_response');
});

test('a day whose readings are all empty is no data, like a day with none', () => {
    const day = hrDay();
    day.heartRateValues = day.heartRateValues.map(([ts]) => [ts, null]);
    const out = cutHeartRate(day, [session(1, 18, 60)]);
    assert.equal(out.hasData, false);
    assert.equal(out.byActivity.size, 0);
});

test('weights at the edges of 30 and 300 kg are kept', () => {
    const at = grams => cleanWeights({ dailyWeightSummaries: [{ summaryDate: '2026-12-21', latestWeight: { weight: grams, timestampGMT: 1797840000000 } }] }, '2026-12-01', '2026-12-23', NOW).rows[0]?.weight_kg;
    assert.equal(at(30_000), 30);
    assert.equal(at(300_000), 300);
});

test('an activity whose fallback start is outside 1970-2099 is dropped, never stored with a broken date', () => {
    for (const startTimeGMT of ['0999-06-01 00:00:00', '9999-12-31 23:00:00']) {
        assert.equal(cleanActivity(listItem({ beginTimestamp: null, startTimeGMT }), NOW), null, startTimeGMT);
    }
});

test('odd samples are skipped rather than stored', () => {
    const day = hrDay();
    day.heartRateValues.splice(545, 0, ['SECRET', 120], [Date.UTC(2026, 11, 1, 18, 10, 30), 400], [Date.UTC(2026, 11, 1, 18, 11), 'SECRET'], null, 'SECRET');
    const out = cutHeartRate(day, [session(1, 18, 60)]).byActivity.get(1);
    assert.deepEqual(leaks(out), []);
    assert.ok(out.samples.every(([, bpm]) => bpm >= 20 && bpm <= 250));
});
