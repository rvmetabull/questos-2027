import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyProposedAction,
  computeMetrics,
  createDefaultData,
  ensureDayLog,
  getDayLogView,
  isHabitDone,
  migrateData,
  rolloverToNextQuarter,
  setHabitDone
} from '../store.js';
import { assertNoHistoricalLogLoss, mergeData } from '../sync.js';

test('P0-1: Fresh second device Connect & Pull never wipes remote goals, habits, profile, or coachThread', () => {
  const freshMac2 = migrateData(createDefaultData());
  assert.equal(freshMac2.updatedAt, '');

  const populatedRemote = migrateData(createDefaultData());
  populatedRemote.updatedAt = '2027-01-01T10:00:00.000Z';
  populatedRemote.profileUpdatedAt = '2027-01-01T10:00:00.000Z';
  populatedRemote.profile.targetWeightKg = 78.5;
  populatedRemote.goals.push({
    id: 'g_custom',
    title: 'Learn Swimming',
    why: 'Stamina',
    category: 'health',
    status: 'green',
    quarter: '2027-Q1',
    metric: { type: 'milestones' },
    steps: [{ id: 's1', title: 'Book pool pass', done: true, completedAt: '2027-01-01T09:00:00Z', updatedAt: '2027-01-01T09:00:00Z' }],
    updatedAt: '2027-01-01T10:00:00.000Z'
  });
  populatedRemote.coachThread = [
    { id: 'm1', role: 'user', text: 'From Mac 1', createdAt: '2027-01-01T09:50:00Z' },
    { id: 'm2', role: 'coach', text: 'Synced reply', createdAt: '2027-01-01T09:50:05Z', status: 'pending' }
  ];
  populatedRemote.dailyLogs['2027-01-01'] = { weightKg: 87.0, steps: 8617, sunlight: true, updatedAt: '2027-01-01T10:00:00Z' };

  const merged = mergeData(freshMac2, populatedRemote);
  assert.equal(merged.profile.targetWeightKg, 78.5);
  assert.ok(merged.goals.some((g) => g.id === 'g_custom'));
  assert.equal(merged.coachThread.length, 2);
  assert.equal(merged.dailyLogs['2027-01-01'].steps, 8617);
});

test('P0-2 & P1-3a: Offline phone habit/goal edits survive 15-min Apps Script updatedAt bump while preserving Fitbit bedOnTime & steps', () => {
  // Base synced state at 09:00Z
  const base = migrateData(createDefaultData());
  base.updatedAt = '2027-01-02T09:00:00.000Z';
  base.profileUpdatedAt = '2027-01-02T09:00:00.000Z';

  // Phone goes offline at 10:00Z: checks habits, updates target weight, adds step
  const phone = structuredClone(base);
  const phoneLog = ensureDayLog(phone, '2027-01-02');
  setHabitDone(phoneLog, 'sunlight', true, '2027-01-02T10:00:00.000Z');
  setHabitDone(phoneLog, 'guitar', true, '2027-01-02T10:00:00.000Z');
  phoneLog.adventure = 'Record Episode 1 VO';
  applyProposedAction(phone, { type: 'update_profile', patch: { targetWeightKg: 79.0 } });
  applyProposedAction(phone, { type: 'add_goal_step', goalId: 'youtube', title: 'Export final MP4' });
  phone.updatedAt = '2027-01-02T10:00:00.000Z';

  // Meanwhile at 10:15Z, Apps Script syncs Fitbit sleep (22:30 -> bedOnTime: true) and +500 steps, bumping root & log updatedAt!
  const remoteFromGas = structuredClone(base);
  remoteFromGas.dailyLogs['2027-01-02'] = {
    adventure: '',
    sunlight: false,
    guitar: false,
    sleepBedtime: '22:30',
    sleepWakeTime: '06:15',
    sleepHours: 7.75,
    bedOnTime: true,
    steps: 6420,
    workoutMins: 29,
    workoutTypes: 'Walk',
    workout: 'Walk',
    healthSyncedAt: '2027-01-02T10:15:00.000Z',
    updatedAt: '2027-01-02T10:15:00.000Z'
  };
  remoteFromGas.lastHealthSyncAt = '2027-01-02T10:15:00.000Z';
  remoteFromGas.updatedAt = '2027-01-02T10:15:00.000Z';

  const merged = mergeData(phone, remoteFromGas);
  // Phone offline edits survived!
  assert.equal(merged.profile.targetWeightKg, 79.0);
  const yt = merged.goals.find((g) => g.id === 'youtube');
  assert.ok(yt.steps.some((s) => s.title === 'Export final MP4'));
  const day = merged.dailyLogs['2027-01-02'];
  assert.equal(day.sunlight, true);
  assert.equal(day.guitar, true);
  assert.equal(day.adventure, 'Record Episode 1 VO');
  // AND Fitbit telemetry + bedOnTime survived!
  assert.equal(day.steps, 6420);
  assert.equal(day.sleepHours, 7.75);
  assert.equal(day.bedOnTime, true);
  assert.equal(day.workout, 'Walk');
});

test('P2-1 & Coach Continuity: Concurrent disjoint edits on Mac 1 & Mac 2 merge losslessly', () => {
  const shared = migrateData(createDefaultData());
  shared.updatedAt = '2027-01-02T08:00:00.000Z';

  const mac1 = structuredClone(shared);
  mac1.goals.find((g) => g.id === 'youtube').metric.current = 2;
  mac1.goals.find((g) => g.id === 'youtube').updatedAt = '2027-01-02T09:00:00.000Z';
  mac1.coachThread.push({ id: 'm_a', role: 'user', text: 'Msg on Mac 1', createdAt: '2027-01-02T09:00:00Z' });

  const mac2 = structuredClone(shared);
  applyProposedAction(mac2, { type: 'add_habit', habitLabel: 'Stretch 10m', group: 'Evening' });
  mac2.coachThread.push({ id: 'm_b', role: 'coach', text: 'Reply on Mac 2', createdAt: '2027-01-02T09:05:00Z', status: 'accepted' });

  const merged = mergeData(mac1, mac2);
  assert.equal(merged.goals.find((g) => g.id === 'youtube').metric.current, 2);
  assert.ok(merged.habitDefs.some((h) => h.label === 'Stretch 10m'));
  assert.equal(merged.coachThread.length, 2);
});

test('P0-3: getDayLogView is pure read-only and ensureDayLog never injects phantom scale weights', () => {
  const d = migrateData(createDefaultData());
  d.dailyLogs['2027-01-01'] = { weightKg: 87.0, updatedAt: '2027-01-01T08:00:00Z' };

  const view = getDayLogView(d, '2027-01-02');
  assert.equal(view.adventure, '');
  assert.equal('2027-01-02' in d.dailyLogs, false);

  const created = ensureDayLog(d, '2027-01-02');
  assert.equal(created.weightKg, null);
});

test('Blind #6: Pre-PUT data-loss guard aborts if any historical YYYY-MM-DD key is dropped', () => {
  const remote = { dailyLogs: { '2027-01-01': { steps: 8000 }, '2027-01-02': { steps: 5000 } } };
  const badCandidate = { dailyLogs: { '2027-01-02': { steps: 5200 } } };
  assert.throws(() => assertNoHistoricalLogLoss(badCandidate, remote), /DATA_LOSS_GUARD/);
});

test('P0-7a & Blind #4: Q1 -> Q2 rollover resets episode counter & strips done steps while preserving core goals and Q1 snapshot', () => {
  const d = migrateData(createDefaultData());
  d.updatedAt = '2027-03-31T18:00:00Z';
  d.dailyLogs['2027-03-31'] = { weightKg: 81.2, sleepHours: 7.8, bedOnTime: true };
  const yt = d.goals.find((g) => g.id === 'youtube');
  yt.metric.current = 12;
  yt.steps[0].done = true;
  yt.steps[0].completedAt = '2027-01-07T12:00:00Z';

  // Even if user passes 'complete' on core 'health', core goals stay active; carried youtube starts Q2 at 0/12!
  rolloverToNextQuarter(d, {
    quarter: '2027-Q2',
    quarterStart: '2027-04-01',
    targetWeightKg: 76.0,
    goalActions: { health: 'complete', sleep: 'carry', youtube: 'carry', personal: 'complete' }
  });

  assert.equal(d.archivedQuarters.length, 1);
  assert.equal(d.archivedQuarters[0].summary.completedSteps.length, 1);
  assert.ok(d.goals.some((g) => g.id === 'health' && !g.deletedAt));
  const ytQ2 = d.goals.find((g) => g.id === 'youtube');
  assert.equal(ytQ2.metric.current, 0);
  assert.equal(ytQ2.steps.filter((s) => s.done).length, 0);
  assert.equal(ytQ2.steps.length, 1); // unfinished step carried forward
  assert.equal(computeMetrics(d, new Date(2027, 3, 1)).ytCompleted, 0);
  assert.equal(isHabitDone(d.dailyLogs['2027-03-31'], 'bedOnTime'), true);
});

test('Coach thread merge sorts legacy epoch IDs (no createdAt) and new ISO createdAt messages in strict chronological order', () => {
  const mac1 = migrateData(createDefaultData());
  mac1.updatedAt = '2027-01-02T05:00:00.000Z';
  mac1.coachThread = [
    // Legacy pre-V4 messages: NO createdAt, epoch embedded in id (u_ vs m_)
    { id: 'u_1798830000000', role: 'user', text: '1. First question' },
    { id: 'm_1798830005000', role: 'coach', text: '2. First reply', status: 'pending' },
    { id: 'u_1798830100000', role: 'user', text: '3. Second question' },
    { id: 'm_1798830105000', role: 'coach', text: '4. Second reply', status: 'pending' }
  ];

  const mac2 = migrateData(createDefaultData());
  mac2.updatedAt = '2027-01-02T05:35:00.000Z';
  mac2.coachThread = [
    // New V4 message with ISO createdAt — previously sorted FIRST because '2' < 'm' < 'u'!
    { id: 'u_1798867800000', role: 'user', text: '5. Latest from Mac 2', createdAt: new Date(1798867800000).toISOString() }
  ];

  const merged = mergeData(mac1, mac2);
  assert.deepEqual(
    merged.coachThread.map((m) => m.text),
    [
      '1. First question',
      '2. First reply',
      '3. Second question',
      '4. Second reply',
      '5. Latest from Mac 2'
    ]
  );
  // Every legacy message got createdAt backfilled cleanly
  assert.ok(merged.coachThread.every((m) => Boolean(m.createdAt)));
});
