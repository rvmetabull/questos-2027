import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyProposedAction,
  computeCompassGeometry,
  computeMetrics,
  computeQuarterWeeklyRollup,
  createDefaultData,
  dateKey,
  diffCalendarDays,
  getLatestKnownWeight,
  getProactiveRecommendation,
  getQuarterProgress,
  getWorkoutLabel,
  hasWorkout,
  isBedtimeOnTime,
  isHabitDone,
  migrateData,
  scoreToCompassY
} from '../store.js';

test('P0-4a/b/c: Adversarial LLM action fuzzing never crashes, freezes weight sort, or corrupts schema types', () => {
  const d = migrateData(createDefaultData());
  d.dailyLogs['2027-01-01'] = { weightKg: 87.2, updatedAt: '2027-01-01T08:00:00Z' };

  // Add a custom habit first
  applyProposedAction(d, { type: 'add_habit', habitLabel: 'Read 20 Pages', group: 'Evening' }, '2027-01-02T08:00:00Z');
  const customHabit = d.habitDefs.find((h) => h.label === 'Read 20 Pages');
  assert.ok(customHabit);

  // Adversarial update_today: date: "yesterday", workout: true, string weight "86.4 kg", boolean string "false", custom habit by label
  applyProposedAction(d, {
    type: 'update_today',
    date: 'yesterday',
    patch: {
      workout: true,
      weightKg: '86.4 kg',
      sleepHours: '7.8h',
      sleepBedtime: '22:35',
      meditation: 'false',
      sunlight: 'true',
      'Read 20 Pages': 'yes'
    }
  }, '2027-01-02T09:00:00Z');

  // "yesterday" MUST NOT exist as a key in dailyLogs (otherwise lexicographic sort > "2027-*" freezes weight forever!)
  assert.equal('yesterday' in d.dailyLogs, false);
  const todayStr = dateKey();
  const todayLog = d.dailyLogs[todayStr];
  assert.ok(todayLog);
  assert.equal(typeof todayLog.workout, 'string');
  assert.equal(getWorkoutLabel(todayLog), 'Workout');
  assert.equal(hasWorkout(todayLog), true);
  assert.equal(todayLog.weightKg, 86.4);
  assert.equal(todayLog.sleepHours, 7.8);
  assert.equal(todayLog.bedOnTime, true);
  assert.equal(todayLog.meditation, false);
  assert.equal(todayLog.sunlight, true);
  assert.equal(isHabitDone(todayLog, customHabit.id), true);

  // getLatestKnownWeight must return finite number (safe for .toFixed(1))
  const lw = getLatestKnownWeight(d);
  assert.equal(typeof lw, 'number');
  assert.equal(lw.toFixed(1), '86.4');

  // Adversarial update_profile: string numbers, invalid quarter attempt, out-of-range garbage
  const origQuarter = d.profile.quarter;
  applyProposedAction(d, {
    type: 'update_profile',
    patch: {
      quarter: '2099-Q9',
      quarterStart: 'not-a-date',
      startWeightKg: '87.2',
      targetWeightKg: '78.5 kg',
      sleepTargetHours: '7.5',
      workoutsPerWeekTarget: '999' // out of range 1..7 -> ignored
    }
  }, '2027-01-02T09:05:00Z');
  assert.equal(d.profile.quarter, origQuarter);
  assert.equal(d.profile.startWeightKg, 87.2);
  assert.equal(d.profile.targetWeightKg, 78.5);
  assert.equal(d.profile.sleepTargetHours, 7.5);
  assert.equal(d.profile.workoutsPerWeekTarget, 5);

  // Adversarial update_goal: invalid status, unknown ID does NOT create duplicate goal
  const countBefore = d.goals.length;
  applyProposedAction(d, { type: 'update_goal', goalId: 'nonexistent_hallucination', patch: { title: 'Ghost' } });
  assert.equal(d.goals.length, countBefore);
  applyProposedAction(d, { type: 'update_goal', goalId: 'YouTube', patch: { status: 'purple' } });
  assert.equal(d.goals.find((g) => g.id === 'youtube').status, 'green');
});

test('P1-5: complete_goal_step prefers open steps, update_memory is additive/deduped, save_review keys Monday/1st to completed period', () => {
  const d = migrateData(createDefaultData());
  const yt = d.goals.find((g) => g.id === 'youtube');
  yt.steps = [
    { id: 's1', title: 'Publish episode', done: true, completedAt: '2027-01-01T10:00:00Z', updatedAt: '2027-01-01T10:00:00Z' },
    { id: 's2', title: 'Publish episode #2', done: false, completedAt: null, updatedAt: '2027-01-02T10:00:00Z' }
  ];

  applyProposedAction(d, { type: 'complete_goal_step', goalId: 'youtube', matchTitle: 'publish episode' }, '2027-01-03T10:00:00Z');
  assert.equal(yt.steps[1].done, true);

  applyProposedAction(d, { type: 'update_memory', bullets: ['Prefers 6 AM walks', 'Tracks work in Asana'] }, '2027-01-03T10:01:00Z');
  applyProposedAction(d, { type: 'update_memory', note: 'Prefers 6 AM walks' }, '2027-01-03T10:02:00Z');
  applyProposedAction(d, { type: 'update_memory', note: 'Target sleep >= 7.5h' }, '2027-01-03T10:03:00Z');
  assert.deepEqual(d.coachMemory, ['Prefers 6 AM walks', 'Tracks work in Asana', 'Target sleep >= 7.5h']);

  // Monday morning weekly review -> keys to previous ISO week (2027-01-11 Mon -> 2027-W01)
  applyProposedAction(d, { type: 'save_review', cadence: 'weekly', summary: 'Strong week 1' }, '2027-01-11T08:00:00.000Z');
  assert.ok(d.reviews.weekly['2027-W01']);

  // 1st of Feb monthly review -> keys to 2027-01
  applyProposedAction(d, { type: 'save_review', cadence: 'monthly', summary: 'Solid Jan' }, '2027-02-01T08:00:00.000Z');
  assert.ok(d.reviews.monthly['2027-01']);
});

test('P1-4: DST spring-forward week math, W1..W13 7-day rollup buckets, sleep hours + bedtime %, and maintenance weight %', () => {
  // US DST spring-forward 2027-03-14 (23-hour local day): diffCalendarDays must still be exact integer days
  assert.equal(diffCalendarDays('2027-01-01', '2027-03-15'), 73);
  assert.equal(diffCalendarDays('2027-03-14', '2027-03-21'), 7);

  // Bedtime window checks: 22:35 on time, 23:10 late, 07:15 ultra-late (false), 14:00 daytime nap (null)
  assert.equal(isBedtimeOnTime('22:35', '22:45'), true);
  assert.equal(isBedtimeOnTime('23:10', '22:45'), false);
  assert.equal(isBedtimeOnTime('07:15', '22:45'), false);
  assert.equal(isBedtimeOnTime('14:00', '22:45'), null);

  const d = migrateData(createDefaultData());
  d.profile.quarterStart = '2027-01-01';
  d.profile.quarterDays = 90;

  // Populate day 1 (W1), day 78 (W12), day 86 (W13), and out-of-quarter day 95 (excluded)
  d.dailyLogs['2027-01-01'] = { weightKg: 87.0, sleepHours: 7.6, bedOnTime: true, workout: 'Walk', workoutMins: 30 };
  d.dailyLogs['2027-03-20'] = { weightKg: 81.0, sleepHours: 7.4, bedOnTime: true, workout: 'Run', workoutMins: 35 };
  d.dailyLogs['2027-03-28'] = { weightKg: 80.2, sleepHours: 7.8, bedOnTime: true, workout: 'Gym', workoutMins: 45 };
  d.dailyLogs['2027-04-06'] = { weightKg: 79.9, sleepHours: 8.0, bedOnTime: true };

  const rollup = computeQuarterWeeklyRollup(d, new Date(2027, 2, 29));
  assert.deepEqual(rollup.map((r) => r.week), ['W1', 'W12', 'W13']);
  assert.equal(rollup[2].avgSleepHours, 7.8);

  // Sleep hours recommendation triggers when avgSleepHours7d < 7.5 - 0.4 even if bedOnTime
  const lowSleep = migrateData(createDefaultData());
  lowSleep.dailyLogs['2027-01-01'] = { sleepHours: 6.2, bedOnTime: true };
  lowSleep.dailyLogs['2027-01-02'] = { sleepHours: 6.4, bedOnTime: true };
  const lowMetrics = computeMetrics(lowSleep, new Date(2027, 0, 2, 12));
  assert.equal(lowMetrics.avgSleepHours7d, 6.3);
  const rec = getProactiveRecommendation(lowSleep, lowMetrics);
  assert.equal(rec?.id, 'rec_sleep_winddown');

  // Maintenance weight mode (startWeight == targetWeight == 78.0): 78.3 kg -> 100%, 79.5 kg -> 50%
  const maint = migrateData(createDefaultData());
  maint.profile.startWeightKg = 78.0;
  maint.profile.targetWeightKg = 78.0;
  maint.dailyLogs['2027-01-02'] = { weightKg: 78.3 };
  assert.equal(computeMetrics(maint, new Date(2027, 0, 2)).weightPct, 100);
  maint.dailyLogs['2027-01-02'] = { weightKg: 79.5 };
  assert.equal(computeMetrics(maint, new Date(2027, 0, 2)).weightPct, 50);
});

test('P1-4: Compass SVG geometry clears left zone labels (x >= 62) and maps piecewise Y bands accurately across W1..W13', () => {
  // Verify exact piecewise band alignment:
  // On track [65..100] -> y in [9..31]; Adjust [40..64] -> y in [34..59]; Off track [0..39] -> y in [62..82]
  assert.ok(scoreToCompassY(100) >= 9 && scoreToCompassY(100) <= 31);
  assert.ok(scoreToCompassY(65) >= 9 && scoreToCompassY(65) <= 31);
  assert.ok(scoreToCompassY(64) >= 34 && scoreToCompassY(64) <= 59);
  assert.ok(scoreToCompassY(40) >= 34 && scoreToCompassY(40) <= 59);
  assert.ok(scoreToCompassY(39) >= 62 && scoreToCompassY(39) <= 82);
  assert.ok(scoreToCompassY(0) >= 62 && scoreToCompassY(0) <= 82);

  const geo = computeCompassGeometry(
    { weekNum: 4, totalWeeks: 13 },
    { compassScore: 72 },
    [
      { weekNum: 1, weekScore: 52 },
      { weekNum: 2, weekScore: 60 },
      { weekNum: 3, weekScore: 68 }
    ]
  );
  assert.equal(geo.points.length, 4);
  for (const pt of geo.points) {
    assert.ok(pt.x >= 62 && pt.x <= 268, `point x=${pt.x} must stay in [62, 268] away from zone labels`);
  }
  assert.equal(geo.ticks[0].label, 'W1');
  assert.equal(geo.ticks[3].label, 'W13');
  assert.ok(geo.projectionPath.length > 0);
});
