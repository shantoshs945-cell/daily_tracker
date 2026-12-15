const test = require('node:test');
const assert = require('node:assert/strict');

const IST = require('../js/ist.js');
const Routine = require('../js/routine.js');
const Metrics = require('../js/metrics.js');
const Storage = require('../js/storage.js');

test('IST date and time conversions handle UTC midnight boundaries accurately', () => {
  // 2026-11-10 20:00:00 UTC is 2026-11-11 01:30:00 IST
  const utcEvening = new Date('2026-11-10T20:00:00Z');
  assert.equal(IST.getTodayIST(utcEvening), '2026-11-11');
  assert.equal(IST.getNowTimeIST(utcEvening), '01:30');

  // 2026-11-10 18:29:00 UTC is 2026-11-10 23:59:00 IST
  const justBeforeMidnightIST = new Date('2026-11-10T18:29:00Z');
  assert.equal(IST.getTodayIST(justBeforeMidnightIST), '2026-11-10');
  assert.equal(IST.getNowTimeIST(justBeforeMidnightIST), '23:59');
});

test('IST week and month calendar utilities compute Mon-Sun ranges properly', () => {
  // 2026-11-10 is Tuesday
  assert.equal(IST.getDayOfWeekIST('2026-11-10'), 2);
  assert.equal(IST.isWeekendIST('2026-11-10'), false);
  assert.equal(IST.isWeekendIST('2026-11-14'), true); // Sat
  assert.equal(IST.isWeekendIST('2026-11-15'), true); // Sun

  const mon = IST.getWeekStartMonIST('2026-11-15'); // Sunday -> Monday of same week
  assert.equal(mon, '2026-11-09');
  const weekDates = IST.getWeekDatesIST(mon);
  assert.deepEqual(weekDates, [
    '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12',
    '2026-11-13', '2026-11-14', '2026-11-15',
  ]);

  const nov2026 = IST.getMonthRangeIST(2026, 11);
  assert.equal(nov2026.daysInMonth, 30);
  // Nov 1, 2026 is Sunday -> Mon-indexed 6
  assert.equal(nov2026.firstDayMonIndex, 6);
});

test('Routine templates & daily score calculate weekday vs weekend with 5 AM target and no US calls', () => {
  const weekday = Routine.getRoutineForDate('2026-11-10'); // Tue
  const weekend = Routine.getRoutineForDate('2026-11-14'); // Sat
  assert.equal(weekday.isWeekend, false);
  assert.equal(weekday.blocks.length, 11);
  assert.equal(weekday.blocks.some((b) => b.id === 'lead_calls'), false);
  assert.equal(weekday.blocks[0].timeLabel, '5:00 AM');
  assert.equal(weekend.isWeekend, true);
  assert.equal(weekend.blocks.length, 10);
  assert.equal(weekend.blocks.some((b) => b.id === 'lead_calls'), false);
  assert.equal(weekend.blocks[0].timeLabel, '5:00 AM');

  assert.equal(Routine.is5AMTargetHit('05:00'), true);
  assert.equal(Routine.is5AMTargetHit('05:05'), true);
  assert.equal(Routine.is5AMTargetHit('04:45'), true);
  assert.equal(Routine.is5AMTargetHit('05:06'), false);
  assert.equal(Routine.is5AMTargetHit(''), false);

  const day = Routine.createEmptyDay('2026-11-10');
  assert.equal(day.calls, undefined);
  assert.equal(day.minutes.calls, undefined);
  day.blocks.wake = { done: true, completedAt: '05:00' };
  day.blocks.workout = { done: true, completedAt: '06:00' };
  day.blocks.studies = { done: true, completedAt: '20:30' };
  day.wakeTime = '05:02';

  // Legacy lead_calls blocks are stripped on normalization
  const normalized = Routine.normalizeDayRecord('2026-11-10', {
    ...day,
    blocks: {
      ...day.blocks,
      lead_calls: { done: true, completedAt: '04:30' },
    },
  });
  assert.equal(normalized.blocks.lead_calls, undefined);

  const summary = Routine.computeDaySummary('2026-11-10', normalized);
  assert.equal(summary.completedBlocks, 3);
  assert.equal(summary.missedBlocks, 8);
  assert.equal(summary.dailyScore, 27);
  assert.equal(summary.hit5AM, true);
  assert.equal(summary.hasWorkout, true);
});

test('Metrics compute 5 AM streaks, period aggregates, and 6-metric comparison deltas accurately', () => {
  const today = '2026-11-10'; // Tue
  const days = {};

  // Build Last Week Mon-Wed (Nov 2,3,4) and This Week Mon-Tue (Nov 9,10)
  const makeFullDay = (dateStr, wakeTime, studyMin, buildMin) => {
    const routine = Routine.getRoutineForDate(dateStr);
    const blocks = {};
    for (const b of routine.blocks) {
      blocks[b.id] = { done: true, completedAt: '21:30' };
    }
    return {
      date: dateStr,
      wakeTime,
      sleepTime: '21:30',
      blocks,
      minutes: { workout: 45, studies: studyMin, build: buildMin },
      note: 'Tracked day',
    };
  };

  days['2026-11-02'] = makeFullDay('2026-11-02', '05:00', 30, 30);
  days['2026-11-03'] = makeFullDay('2026-11-03', '05:00', 30, 30);
  days['2026-11-04'] = makeFullDay('2026-11-04', '05:25', 30, 30); // missed 5AM
  days['2026-11-09'] = makeFullDay('2026-11-09', '05:00', 60, 60);
  days['2026-11-10'] = makeFullDay('2026-11-10', '05:03', 60, 60);

  const streaks = Metrics.computeStreaks(days, today);
  assert.equal(streaks.wake5AM.current, 2);
  assert.equal(streaks.wake5AM.best, 2);
  assert.equal(streaks.allBlocks.current, 2);
  assert.equal(streaks.allBlocks.best, 3);

  const thisWeekDates = IST.getWeekDatesIST('2026-11-09');
  const lastWeekDates = IST.getWeekDatesIST('2026-11-02');
  const cmp = Metrics.computeComparison(days, thisWeekDates, lastWeekDates, today);

  assert.equal(cmp.metrics.length, 6);
  const buildMetric = cmp.metrics.find((m) => m.key === 'hoursBuilt');
  assert.equal(buildMetric.prev, 1.5);
  assert.equal(buildMetric.curr, 2);
  assert.equal(buildMetric.delta, 0.5);
  assert.equal(buildMetric.direction, 'up');

  const avgScoreMetric = cmp.metrics.find((m) => m.key === 'avgDailyScore');
  assert.equal(avgScoreMetric.curr, 100);
  assert.ok(cmp.improvementScore > 0);
});

test('Storage starts empty, migrates legacy sample data, and validates export/import', () => {
  const store = new Map();
  const mockStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, v),
  };

  // Fresh storage starts completely empty
  const fresh = Storage.loadState(mockStorage);
  assert.deepEqual(fresh.days, {});

  // Legacy sample data from earlier session is automatically cleared
  mockStorage.setItem(Storage.STORAGE_KEY, JSON.stringify({
    version: 1,
    isSampleData: true,
    days: { '2026-11-10': Routine.createEmptyDay('2026-11-10') },
  }));
  const migrated = Storage.loadState(mockStorage);
  assert.deepEqual(migrated.days, {});

  // Real data export/import round-trip
  const realState = {
    version: 1,
    days: {
      '2026-11-10': {
        ...Routine.createEmptyDay('2026-11-10'),
        wakeTime: '05:00',
        minutes: { workout: 45, studies: 60, build: 30 },
        note: 'Strong 5 AM morning workout and study session',
      },
    },
  };
  const payload = Storage.buildExportPayload(realState, new Date('2026-11-10T10:00:00Z'));
  assert.equal(payload.app, '5am-ist-daily-tracker');
  const parsed = Storage.parseImportJson(JSON.stringify(payload));

  assert.equal(parsed.ok, true);
  assert.equal(parsed.importedCount, 1);
  assert.equal(parsed.state.days['2026-11-10'].minutes.build, 30);

  const badResult = Storage.parseImportJson('{ invalid json');
  assert.equal(badResult.ok, false);

  const emptyResult = Storage.parseImportJson('{}');
  assert.equal(emptyResult.ok, false);
});
