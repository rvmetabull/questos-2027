import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadCodeGsSandbox(overrides = {}) {
  const src = fs.readFileSync(path.join(ROOT, 'hc-webhook-bridge/Code.gs'), 'utf8');
  const cacheMap = new Map();
  const propsMap = new Map([
    ['WEBHOOK_SECRET', 'sec_test_123'],
    ['GH_OWNER', 'rvmetabull'],
    ['GH_REPO', 'questos-2027-data'],
    ['GH_TOKEN', 'github_pat_test'],
    ['GHEALTH_CLIENT_ID', 'cid_123'],
    ['GHEALTH_CLIENT_SECRET', 'csec_456'],
    ['GHEALTH_REFRESH_TOKEN', 'rtok_789'],
    ['WEBAPP_URL', 'https://script.google.com/macros/s/test/exec']
  ]);

  const sandbox = {
    Date,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    parseInt,
    parseFloat,
    isNaN,
    encodeURIComponent,
    Logger: { log() {} },
    LockService: {
      getScriptLock: () => ({
        waitLock() {},
        releaseLock() {}
      })
    },
    CacheService: {
      getScriptCache: () => ({
        put: (k, v) => cacheMap.set(k, String(v)),
        get: (k) => cacheMap.get(k) || null,
        remove: (k) => cacheMap.delete(k)
      })
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => propsMap.get(k) || null,
        setProperty: (k, v) => propsMap.set(k, String(v))
      })
    },
    Utilities: {
      getUuid: () => 'uuid-nonce-001',
      formatDate: (d, _tz, pat) => {
        const iso = d.toISOString();
        return pat === 'HH:mm' ? iso.slice(11, 16) : iso.slice(0, 10);
      },
      newBlob: (input) => ({
        getBytes: () => Buffer.from(String(input), 'utf8'),
        getDataAsString: () => Buffer.from(input).toString('utf8')
      }),
      base64Encode: (bytes) => Buffer.from(bytes).toString('base64'),
      base64Decode: (b64) => Buffer.from(b64, 'base64')
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (txt) => ({ text: txt, setMimeType() { return this; } })
    },
    HtmlService: {
      createHtmlOutput: (html) => ({ html })
    },
    UrlFetchApp: {
      fetch: overrides.fetch || (() => ({ getResponseCode: () => 500, getContentText: () => 'unmocked' }))
    },
    ...overrides
  };

  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return { sandbox, cacheMap, propsMap };
}

test('P1-2: Code.gs OAuth page includes target="_top", no-referrer, prompt=consent, and single-use CacheService state nonce', () => {
  const { sandbox } = loadCodeGsSandbox();
  const authPage = sandbox.doGet({ parameter: { secret: 'sec_test_123', action: 'auth' } });
  assert.match(authPage.html, /meta name="referrer" content="no-referrer"/);
  assert.match(authPage.html, /target="_top"/);
  assert.match(authPage.html, /prompt=consent/);
  // Secret MUST NOT appear in OAuth state query parameter!
  assert.equal(authPage.html.includes('state=sec_test_123'), false);
  assert.equal(authPage.html.includes('state=uuid-nonce-001'), true);

  // Nonce is strictly single-use
  assert.equal(sandbox.consumeOAuthStateNonce_('uuid-nonce-001'), true);
  assert.equal(sandbox.consumeOAuthStateNonce_('uuid-nonce-001'), false);
});

test('P0-2 & P1-3: mergeSnapshotsIntoQuestOS_ never touches data.updatedAt/log.updatedAt, respects PWA overrides, and throttles <500 step micro-commits', () => {
  const { sandbox } = loadCodeGsSandbox();

  const remoteDoc = {
    version: 2,
    updatedAt: '2027-01-02T08:00:00.000Z',
    lastHealthSyncAt: '2027-01-02T10:00:00.000Z',
    profile: { bedtimeCutoff: '22:45' },
    dailyLogs: {
      '2027-01-02': {
        adventure: 'Script Ep 2',
        sunlight: true,
        workout: 'None',
        workoutDismissed: true, // User explicitly unchecked workout in PWA
        weightKg: 86.2,
        weightUpdatedAt: '2027-01-02T09:30:00.000Z', // Newer manual weigh-in
        steps: 6000,
        manualUpdatedAt: '2027-01-02T09:30:00.000Z',
        updatedAt: '2027-01-02T09:30:00.000Z'
      }
    }
  };

  // 1. Step-only +120 delta 15 minutes later -> THROTTLED (changed: false)
  const throttled = sandbox.mergeSnapshotsIntoQuestOS_(
    JSON.parse(JSON.stringify(remoteDoc)),
    [{ date: '2027-01-02', steps: 6120 }],
    '2027-01-02T10:15:00.000Z',
    { forceCommit: false }
  );
  assert.equal(throttled.changed, false);
  assert.equal(throttled.throttled, true);

  // 2. Sleep + workout + older scale weight arrive -> commits immediately, preserves user updatedAt, manual weight, and workoutDismissed!
  const merged = sandbox.mergeSnapshotsIntoQuestOS_(
    JSON.parse(JSON.stringify(remoteDoc)),
    [{
      date: '2027-01-02',
      steps: 6120,
      sleepBedtime: '22:30',
      sleepWakeTime: '06:10',
      sleepHours: 7.7,
      weightKg: 87.9,
      weightSampleIso: '2027-01-02T07:00:00.000Z', // older than manual 09:30Z -> ignored!
      workoutMins: 28,
      workoutTypes: 'Walk'
    }],
    '2027-01-02T10:15:00.000Z',
    { forceCommit: false }
  );

  assert.equal(merged.changed, true);
  // Root updatedAt and log.updatedAt MUST remain untouched!
  assert.equal(merged.data.updatedAt, '2027-01-02T08:00:00.000Z');
  assert.equal(merged.data.lastHealthSyncAt, '2027-01-02T10:15:00.000Z');
  const day = merged.data.dailyLogs['2027-01-02'];
  assert.equal(day.updatedAt, '2027-01-02T09:30:00.000Z');
  assert.equal(day.healthSyncedAt, '2027-01-02T10:15:00.000Z');
  assert.equal(day.weightKg, 86.2); // manual weigh-in preserved
  assert.equal(day.workout, 'None'); // workoutDismissed preserved
  assert.equal(day.sleepHours, 7.7);
  assert.equal(day.bedOnTime, true);
});

test('P1-3 & Blind #5: Exercise overlap dedup, <180m daytime nap filter, 06:00-08:59 late bedtime, GitHub 404 bootstrap, and 5/5 endpoint failure error', () => {
  // 1. Overlapping watch + phone exercise intervals merge to 30m (not 58m!)
  const { sandbox } = loadCodeGsSandbox({
    fetch: (url) => {
      if (String(url).includes('oauth2.googleapis.com/token')) {
        return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ access_token: 'atok' }) };
      }
      if (String(url).includes('health.googleapis.com/v4')) {
        return { getResponseCode: () => 403, getContentText: () => 'Scope revoked' };
      }
      if (String(url).includes('api.github.com')) {
        return { getResponseCode: () => 404, getContentText: () => 'Not Found' };
      }
      return { getResponseCode: () => 500, getContentText: () => 'err' };
    }
  });

  const exAgg = sandbox.aggregateExercisesByDay_([
    {
      exercise: {
        exerciseType: 'EXERCISE_TYPE_WALKING',
        activeDuration: '1800s',
        interval: { startTime: '2027-01-02T07:00:00Z', endTime: '2027-01-02T07:30:00Z' }
      }
    },
    {
      exercise: {
        exerciseType: 'EXERCISE_TYPE_WALKING',
        activeDuration: '1680s',
        interval: { startTime: '2027-01-02T07:01:00Z', endTime: '2027-01-02T07:29:00Z' }
      }
    }
  ], 'UTC');
  assert.equal(exAgg['2027-01-02'].workoutMins, 30);

  // 2. Daytime 90m non-mainSleep nap at 14:00 is filtered out, while mainSleep overnight wins
  const sleepMap = sandbox.selectBestSleepByDate_([
    {
      sleep: {
        metadata: { mainSleep: true },
        summary: { minutesAsleep: 450 },
        interval: {
          civilStartTime: { date: { year: 2027, month: 1, day: 1 }, time: { hours: 22, minutes: 35 } },
          civilEndTime: { date: { year: 2027, month: 1, day: 2 }, time: { hours: 6, minutes: 5 } }
        }
      }
    },
    {
      sleep: {
        metadata: { mainSleep: false, nap: false },
        summary: { minutesAsleep: 90 },
        interval: {
          civilStartTime: { date: { year: 2027, month: 1, day: 2 }, time: { hours: 14, minutes: 0 } },
          civilEndTime: { date: { year: 2027, month: 1, day: 2 }, time: { hours: 15, minutes: 30 } }
        }
      }
    }
  ], 'Asia/Kolkata');
  assert.equal(sleepMap['2027-01-02'].sleepHours, 7.5);
  assert.equal(sleepMap['2027-01-02'].sleepBedtime, '22:35');

  // 07:15 bedtime is scored false (late), not null
  assert.equal(sandbox.isBedtimeOnTime_('07:15', '22:45'), false);

  // 3. GitHub 404 bootstraps clean v2 object
  const ghBoot = sandbox.githubGetFile_(sandbox.getConfig_());
  assert.equal(ghBoot.sha, null);
  assert.equal(ghBoot.data.version, 2);

  // 4. All 5 Google Health endpoints failing returns ok: false (so syncGoogleHealthNow throws!)
  assert.throws(() => sandbox.syncGoogleHealthNow(), /All 5 Google Health endpoints failed/);
});
