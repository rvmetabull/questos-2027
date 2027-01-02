// Superfocus (internal: QuestOS 2027) — IndexedDB Primary Store, V2/V4 Personal Schema & Derived Metrics
// Public repo contains ZERO personal data; private data syncs from your private GitHub repo.
// 100% backwards-compatible with the live 15-minute Fitbit / Google Health API v4 Apps Script bridge.

const DB_NAME = 'questos_2027_db';
const DB_VERSION = 1;
const STORE_NAME = 'kv';
const FALLBACK_PREFIX = 'questos_kv_';

export const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const BUILTIN_HABIT_IDS = ['sunlight', 'meditation', 'workout', 'sonTime', 'guitar', 'audioChores', 'bedOnTime'];
export const CORE_GOAL_IDS = ['health', 'sleep'];

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(null);
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

export async function idbGet(key) {
  const db = await openDB();
  if (!db) {
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(FALLBACK_PREFIX + key) : null;
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(key);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => resolve(null);
  });
}

export async function idbSet(key, value) {
  const db = await openDB();
  if (!db) {
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(FALLBACK_PREFIX + key, JSON.stringify(value));
    } catch {}
    return;
  }
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

export async function requestPersistence() {
  if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.persist) {
    try { return await navigator.storage.persist(); } catch { return false; }
  }
  return false;
}

// Local calendar date YYYY-MM-DD (never UTC-shifted)
export function dateKey(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function isValidDateKey(str) {
  if (!DATE_KEY_RE.test(String(str || ''))) return false;
  const [y, m, d] = String(str).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function parseDateKey(str) {
  if (!isValidDateKey(str)) return new Date(2027, 0, 1);
  const [y, m, d] = String(str).split('-').map(Number);
  return new Date(y, m - 1, d);
}

// DST-immune calendar day difference (endDate - startDate in whole days)
export function diffCalendarDays(startYmd, endYmd) {
  const [sy, sm, sd] = String(startYmd).split('-').map(Number);
  const [ey, em, ed] = String(endYmd).split('-').map(Number);
  const utcStart = Date.UTC(sy || 2027, (sm || 1) - 1, sd || 1);
  const utcEnd = Date.UTC(ey || 2027, (em || 1) - 1, ed || 1);
  return Math.round((utcEnd - utcStart) / 86400000);
}

export function getRecentDateKeys(count = 7, endDate = new Date()) {
  const out = [];
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate() - i);
    out.push(dateKey(d));
  }
  return out;
}

export function isoWeekKey(d = new Date()) {
  const target = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNr = (target.getUTCDay() + 6) % 7;
  target.setUTCDate(target.getUTCDate() - dayNr + 3);
  const firstThursday = new Date(Date.UTC(target.getUTCFullYear(), 0, 4));
  const wk = 1 + Math.round((target - firstThursday) / 604800000);
  return `${target.getUTCFullYear()}-W${String(wk).padStart(2, '0')}`;
}

export function shortDayName(d = new Date()) {
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()];
}

// Evaluate HH:mm bedtime against cutoff (e.g. "22:45"); 18:00..05:59 window, 06:00..08:59 treated as late
export function isBedtimeOnTime(bedtimeHHmm, cutoffHHmm = '22:45') {
  const parse = (s) => {
    const parts = String(s || '').trim().split(':');
    if (parts.length < 2) return null;
    const h = parseInt(parts[0], 10);
    const m = parseInt(parts[1], 10);
    if (Number.isNaN(h) || Number.isNaN(m) || h < 0 || h > 23 || m < 0 || m > 59) return null;
    return h * 60 + m;
  };
  const bed = parse(bedtimeHHmm);
  if (bed === null) return null;
  if (bed >= 9 * 60 && bed < 18 * 60) return null; // daytime nap
  if (bed >= 6 * 60 && bed < 9 * 60) return false; // ultra-late morning sleep
  const cut = parse(cutoffHHmm) ?? (22 * 60 + 45);
  const shift = (m) => (m >= 18 * 60 ? m - 18 * 60 : m + 6 * 60);
  return shift(bed) <= shift(cut);
}

export function defaultHabitDefs(stamp = '') {
  return [
    { id: 'bedOnTime', label: "Last Night's Sleep Goal", group: 'Morning', goalId: 'sleep', builtin: true, active: true, updatedAt: stamp },
    { id: 'sunlight', label: 'Sunlight 6 AM', group: 'Morning', goalId: 'health', builtin: true, active: true, updatedAt: stamp },
    { id: 'meditation', label: 'Meditation', group: 'Morning', goalId: 'personal', builtin: true, active: true, updatedAt: stamp },
    { id: 'workout', label: 'Daily Workout', group: 'Anytime', goalId: 'health', autoWorkout: true, builtin: true, active: true, updatedAt: stamp },
    { id: 'sonTime', label: 'Son Time', group: 'Anytime', goalId: 'personal', builtin: true, active: true, updatedAt: stamp },
    { id: 'guitar', label: 'Guitar 15m', group: 'Anytime', goalId: 'personal', builtin: true, active: true, updatedAt: stamp },
    { id: 'audioChores', label: 'Audio Chores (Wind-Down)', group: 'Evening', goalId: 'sleep', builtin: true, active: true, updatedAt: stamp }
  ];
}

export function defaultPersonalGoals(quarter = '2027-Q1', stamp = '') {
  return [
    {
      id: 'health',
      title: 'Lose Weight & Stay Fit',
      why: 'Feel lighter & protect long-term energy',
      category: 'health',
      status: 'green',
      manualStatus: false,
      quarter,
      metric: { type: 'health_weight_workouts' },
      steps: [],
      updatedAt: stamp
    },
    {
      id: 'sleep',
      title: 'Sleep ≥7.5h & Bed ≤10:45 PM',
      why: 'Wake up sharp without alarm fatigue',
      category: 'sleep',
      status: 'yellow',
      manualStatus: false,
      quarter,
      metric: { type: 'sleep_consistency' },
      steps: [],
      updatedAt: stamp
    },
    {
      id: 'youtube',
      title: 'YouTube: 1 Episode / Week',
      why: 'Build consistent creative output',
      category: 'creative',
      status: 'green',
      manualStatus: false,
      quarter,
      metric: { type: 'counter', current: 0, target: 12, unit: 'episodes' },
      steps: [
        { id: 'yt_1', title: 'Publish Week 1 episode', targetQuarter: quarter, targetWhen: 'Jan W1', done: false, completedAt: null, updatedAt: stamp },
        { id: 'yt_2', title: 'Batch 2 weekend voiceovers', targetQuarter: quarter, targetWhen: 'Jan W2', done: false, completedAt: null, updatedAt: stamp }
      ],
      updatedAt: stamp
    },
    {
      id: 'personal',
      title: 'Family, Guitar & Reading',
      why: 'Stay present & enjoy life outside work',
      category: 'personal',
      status: 'green',
      manualStatus: false,
      quarter,
      metric: { type: 'milestones' },
      steps: [
        { id: 'per_1', title: 'Unplugged weekend outing with son', targetQuarter: quarter, targetWhen: 'Jan', done: false, completedAt: null, updatedAt: stamp },
        { id: 'per_2', title: 'Learn 2 new fingerstyle songs', targetQuarter: quarter, targetWhen: 'Feb', done: false, completedAt: null, updatedAt: stamp }
      ],
      updatedAt: stamp
    }
  ];
}

// Never bake fake carry-forward weight into storage; weightKg stays null until weighed/synced
export function emptyDailyLog(defaultWeight = null) {
  return {
    adventure: '',
    focusDone: false,
    bedOnTime: false,
    audioChores: false,
    sunlight: false,
    meditation: false,
    workout: 'None',
    workoutDismissed: false,
    sonTime: false,
    guitar: false,
    customHabits: {},
    weightKg: defaultWeight,
    sleepExcuse: '',
    manualUpdatedAt: '',
    updatedAt: ''
  };
}

const READONLY_EMPTY_LOG = Object.freeze({
  ...emptyDailyLog(null),
  customHabits: Object.freeze({})
});

// Pure read-only accessor for UI renderers — NEVER mutates data.dailyLogs
export function getDayLogView(data, dk = dateKey()) {
  if (!isValidDateKey(dk)) return READONLY_EMPTY_LOG;
  return data?.dailyLogs?.[dk] || READONLY_EMPTY_LOG;
}

// Generic zero-PII starter template — updatedAt is '' until user mutates state (prevents P0-1 fresh-device wipe!)
export function createDefaultData() {
  const now = new Date();
  const isLateDec = now.getMonth() === 11 && now.getDate() >= 15;
  const year = isLateDec ? now.getFullYear() + 1 : now.getFullYear();
  const qNum = isLateDec ? 1 : Math.floor(now.getMonth() / 3) + 1;
  const qStartMonth = String((qNum - 1) * 3 + 1).padStart(2, '0');
  const quarter = `${year}-Q${qNum}`;

  return {
    version: 2,
    updatedAt: '',
    profileUpdatedAt: '',
    coachMemoryUpdatedAt: '',
    profile: {
      quarter,
      quarterStart: `${year}-${qStartMonth}-01`,
      quarterDays: 90,
      startWeightKg: 87.0,
      targetWeightKg: 80.0,
      q1TargetWeightKg: 80.0,
      bedtimeCutoff: '22:45',
      windDownTime: '22:15',
      sleepTargetPct: 80,
      sleepTargetHours: 7.5,
      workoutsPerWeekTarget: 5
    },
    goals: defaultPersonalGoals(quarter, ''),
    habitDefs: defaultHabitDefs(''),
    dailyLogs: {},
    coachMemory: [],
    coachThread: [],
    reviews: { weekly: {}, monthly: {}, quarterly: {} },
    weeklyReviews: {},
    archivedQuarters: []
  };
}

export function isUninitializedTemplate(doc) {
  if (!doc || typeof doc !== 'object') return true;
  if (doc.updatedAt) return false;
  if (Object.keys(doc.dailyLogs || {}).length > 0) return false;
  if (Array.isArray(doc.coachThread) && doc.coachThread.length > 0) return false;
  if (Array.isArray(doc.coachMemory) && doc.coachMemory.length > 0) return false;
  return true;
}

// Type-safe workout label helper (immune to non-string log.workout)
export function getWorkoutLabel(log) {
  if (!log || log.workoutDismissed) return 'None';
  const rawType = typeof log.workoutTypes === 'string' ? log.workoutTypes.trim() : '';
  const rawManual = typeof log.workout === 'string' ? log.workout.trim() : '';
  const mins = Number(log.workoutMins) || 0;
  const label = rawType || (rawManual && rawManual !== 'None' && rawManual !== 'Rest' ? rawManual : '');
  if (label && mins > 0) return `${label} ${mins}m`;
  if (label) return label;
  if (mins > 0) return `Workout ${mins}m`;
  return 'None';
}

export function hasWorkout(log) {
  if (!log || log.workoutDismissed) return false;
  const w = typeof log.workout === 'string' ? log.workout.trim() : '';
  if (w && w !== 'None' && w !== 'Rest') return true;
  const mins = Number(log.workoutMins) || 0;
  if (mins >= 15) return true;
  return false;
}

export function isHabitDone(log, habitId) {
  if (!log) return false;
  if (habitId === 'workout') return hasWorkout(log);
  if (habitId in log && typeof log[habitId] === 'boolean') return Boolean(log[habitId]);
  return Boolean(log.customHabits && log.customHabits[habitId] === true);
}

export function nextMonoIso(prevIso = '', candidateIso = new Date().toISOString()) {
  if (!prevIso) return candidateIso;
  const p = Date.parse(prevIso);
  const c = Date.parse(candidateIso);
  if (Number.isFinite(p) && Number.isFinite(c) && p >= c) {
    return new Date(p + 1).toISOString();
  }
  return candidateIso >= prevIso ? candidateIso : prevIso;
}

export function setHabitDone(log, habitId, value, nowIso = new Date().toISOString()) {
  const stamp = nextMonoIso(log.manualUpdatedAt || log.updatedAt, nowIso);
  const boolVal = Boolean(value);
  if (habitId === 'workout') {
    if (boolVal) {
      log.workoutDismissed = false;
      if (!hasWorkout(log)) log.workout = 'Workout';
    } else {
      log.workout = 'None';
      if (Number(log.workoutMins) > 0 || log.workoutTypes) {
        log.workoutDismissed = true;
      }
    }
  } else if (habitId === 'bedOnTime') {
    log.bedOnTime = boolVal;
    log.bedOnTimeManual = true;
  } else if (['sunlight', 'meditation', 'sonTime', 'guitar', 'audioChores'].includes(habitId)) {
    log[habitId] = boolVal;
  } else {
    if (!log.customHabits || typeof log.customHabits !== 'object') log.customHabits = {};
    log.customHabits[habitId] = boolVal;
  }
  log.manualUpdatedAt = stamp;
  log.updatedAt = nextMonoIso(log.updatedAt, stamp);
}

function coerceFiniteNumber(val, min, max, fallback) {
  const n = typeof val === 'number' ? val : parseFloat(String(val ?? '').replace(/[^\d.-]/g, ''));
  if (!Number.isFinite(n) || n < min || n > max) return fallback;
  return Math.round(n * 10) / 10;
}

export function getLatestKnownWeight(data) {
  const keys = Object.keys(data?.dailyLogs || {}).filter(isValidDateKey).sort().reverse();
  for (const k of keys) {
    const w = coerceFiniteNumber(data.dailyLogs[k]?.weightKg, 25, 300, null);
    if (w !== null) return w;
  }
  return coerceFiniteNumber(data?.profile?.startWeightKg, 25, 300, 87.0);
}

// Strictly for mutating handlers — never copies stale scale weight into storage
export function ensureDayLog(data, dk = dateKey()) {
  const safeKey = isValidDateKey(dk) ? dk : dateKey();
  if (!data.dailyLogs) data.dailyLogs = {};
  if (!data.dailyLogs[safeKey]) {
    data.dailyLogs[safeKey] = emptyDailyLog(null);
  }
  if (!data.dailyLogs[safeKey].customHabits || typeof data.dailyLogs[safeKey].customHabits !== 'object') {
    data.dailyLogs[safeKey].customHabits = {};
  }
  return data.dailyLogs[safeKey];
}

export const ensureTodayLog = ensureDayLog;

// Seamless v1 -> v2/v4 migration & strict type normalization
export function migrateData(raw) {
  if (!raw || typeof raw !== 'object') return createDefaultData();
  const base = structuredClone(raw);
  const defaults = createDefaultData();
  const wasFresh = isUninitializedTemplate(base);

  if (!base.profile || typeof base.profile !== 'object') base.profile = defaults.profile;
  if (!base.dailyLogs || typeof base.dailyLogs !== 'object') base.dailyLogs = {};
  if (!Array.isArray(base.coachMemory)) base.coachMemory = [];
  else base.coachMemory = base.coachMemory.map((b) => String(b || '').trim()).filter(Boolean).slice(0, 8);
  if (!Array.isArray(base.coachThread)) base.coachThread = [];
  else base.coachThread = base.coachThread.filter((m) => m && typeof m === 'object' && m.id && m.text).slice(-16);
  if (!Array.isArray(base.archivedQuarters)) base.archivedQuarters = [];
  if (!base.reviews || typeof base.reviews !== 'object') {
    base.reviews = {
      weekly: base.weeklyReviews && typeof base.weeklyReviews === 'object' ? structuredClone(base.weeklyReviews) : {},
      monthly: {},
      quarterly: {}
    };
  } else {
    for (const cad of ['weekly', 'monthly', 'quarterly']) {
      if (!base.reviews[cad] || typeof base.reviews[cad] !== 'object') base.reviews[cad] = {};
    }
  }

  // Strip invalid non-YYYY-MM-DD keys from dailyLogs & sanitize field types
  const cleanLogs = {};
  for (const dk of Object.keys(base.dailyLogs)) {
    if (!isValidDateKey(dk)) continue;
    const l = base.dailyLogs[dk];
    if (!l || typeof l !== 'object') continue;
    if (typeof l.workout === 'boolean') l.workout = l.workout ? 'Workout' : 'None';
    else if (typeof l.workout !== 'string') l.workout = 'None';
    if (!l.workoutDismissed && (!l.workout || l.workout === 'None') && (l.workoutTypes || Number(l.workoutMins) >= 15)) {
      l.workout = String(l.workoutTypes || 'Workout').trim();
    }
    if (l.weightKg !== null && l.weightKg !== undefined) {
      l.weightKg = coerceFiniteNumber(l.weightKg, 25, 300, null);
    }
    if (l.sleepHours !== null && l.sleepHours !== undefined) {
      l.sleepHours = coerceFiniteNumber(l.sleepHours, 0.5, 20, null);
    }
    for (const bk of ['focusDone', 'bedOnTime', 'audioChores', 'sunlight', 'meditation', 'sonTime', 'guitar', 'workoutDismissed']) {
      if (bk in l) l[bk] = l[bk] === true || l[bk] === 'true';
    }
    if (!l.customHabits || typeof l.customHabits !== 'object') l.customHabits = {};
    cleanLogs[dk] = l;
  }
  base.dailyLogs = cleanLogs;

  const quarter = String(base.profile.quarter || defaults.profile.quarter);
  base.profile.quarter = quarter;
  base.profile.quarterStart = isValidDateKey(base.profile.quarterStart) ? base.profile.quarterStart : defaults.profile.quarterStart;
  base.profile.quarterDays = Math.round(coerceFiniteNumber(base.profile.quarterDays, 30, 120, 90));
  base.profile.windDownTime = String(base.profile.windDownTime || '22:15');
  base.profile.bedtimeCutoff = String(base.profile.bedtimeCutoff || '22:45');
  base.profile.sleepTargetPct = Math.round(coerceFiniteNumber(base.profile.sleepTargetPct, 50, 100, 80));
  base.profile.sleepTargetHours = coerceFiniteNumber(base.profile.sleepTargetHours, 4, 12, 7.5);
  base.profile.workoutsPerWeekTarget = Math.round(coerceFiniteNumber(base.profile.workoutsPerWeekTarget, 1, 7, 5));

  const realWeight = getLatestKnownWeight(base);
  const rawStart = coerceFiniteNumber(base.profile.startWeightKg, 25, 300, null);
  const rawTarget = coerceFiniteNumber(base.profile.targetWeightKg ?? base.profile.q1TargetWeightKg, 25, 300, null);

  if (
    base.profile.targetWeightKg === undefined &&
    rawStart === 75 &&
    (rawTarget === 72 || rawTarget === null) &&
    realWeight >= 79
  ) {
    base.profile.startWeightKg = realWeight;
    base.profile.targetWeightKg = Math.round(realWeight - 7);
  } else {
    base.profile.startWeightKg = rawStart ?? realWeight;
    base.profile.targetWeightKg = rawTarget ?? Math.round(realWeight - 7);
  }
  base.profile.q1TargetWeightKg = base.profile.targetWeightKg;

  const fallbackStamp = wasFresh ? '' : (base.updatedAt && base.updatedAt !== base.lastHealthSyncAt ? base.updatedAt : '');
  if (typeof base.profileUpdatedAt !== 'string') base.profileUpdatedAt = fallbackStamp;
  if (typeof base.coachMemoryUpdatedAt !== 'string') base.coachMemoryUpdatedAt = fallbackStamp;

  if (!Array.isArray(base.goals) || !base.goals.length) {
    base.goals = defaultPersonalGoals(quarter, fallbackStamp);
  } else {
    base.goals = base.goals
      .filter((g) => g && typeof g === 'object' && g.id)
      .map((g) => {
        const steps = Array.isArray(g.steps)
          ? g.steps.filter((s) => s && typeof s === 'object' && s.id && s.title).map((s) => ({
              ...s,
              done: Boolean(s.done),
              updatedAt: typeof s.updatedAt === 'string' ? s.updatedAt : fallbackStamp
            }))
          : [];
        const validStatus = ['green', 'yellow', 'red'].includes(g.status) ? g.status : 'green';
        const metric = g.metric && typeof g.metric === 'object' ? { ...g.metric } : { type: 'milestones' };
        if (metric.type === 'counter' || g.id === 'youtube') {
          metric.type = 'counter';
          metric.target = Math.round(coerceFiniteNumber(metric.target, 1, 500, 12));
          metric.current = Math.round(coerceFiniteNumber(metric.current, 0, 500, 0));
          metric.unit = String(metric.unit || 'episodes');
        }
        if (g.id === 'sleep' && g.title === 'In Bed by 10:45 PM') {
          g.title = 'Sleep ≥7.5h & Bed ≤10:45 PM';
        }
        return {
          ...g,
          quarter: g.quarter || quarter,
          status: validStatus,
          manualStatus: Boolean(g.manualStatus),
          metric,
          steps,
          updatedAt: typeof g.updatedAt === 'string' ? g.updatedAt : fallbackStamp
        };
      });
  }

  if (!Array.isArray(base.habitDefs) || !base.habitDefs.length) {
    base.habitDefs = defaultHabitDefs(fallbackStamp);
  } else {
    base.habitDefs = base.habitDefs
      .filter((h) => h && typeof h === 'object' && h.id && h.label)
      .map((h) => ({
        ...h,
        builtin: BUILTIN_HABIT_IDS.includes(h.id),
        active: h.active !== false,
        updatedAt: typeof h.updatedAt === 'string' ? h.updatedAt : fallbackStamp
      }));
  }

  base.version = 2;
  if (wasFresh) base.updatedAt = '';
  return base;
}

// Quarter progress (DST-immune W1..W13)
export function getQuarterProgress(data, now = new Date()) {
  const startStr = isValidDateKey(data?.profile?.quarterStart) ? data.profile.quarterStart : `${now.getFullYear()}-01-01`;
  const totalDays = Math.round(coerceFiniteNumber(data?.profile?.quarterDays, 30, 120, 90));
  const rawDiff = diffCalendarDays(startStr, dateKey(now));
  const rawDay = rawDiff + 1;
  const dayNum = Math.max(1, Math.min(totalDays, rawDay));
  const daysLeft = Math.max(0, totalDays - dayNum);
  const totalWeeks = Math.ceil(totalDays / 7); // 13 for 90d
  const weekNum = Math.max(1, Math.min(totalWeeks, Math.floor(Math.max(0, dayNum - 1) / 7) + 1));
  const startsInDays = rawDay < 1 ? 1 - rawDay : 0;

  return { dayNum, totalDays, daysLeft, weekNum, totalWeeks, startsInDays };
}

export function computeMetrics(data, now = new Date()) {
  const todayStr = dateKey(now);
  const last7 = getRecentDateKeys(7, now);
  const logs7 = last7.map((k) => ({ dk: k, log: data?.dailyLogs?.[k] })).filter((x) => Boolean(x.log));

  // Sleep consistency & duration over rolling 7 days
  // Once any day in the last 7 days exists, past days without sleep count as misses unless today hasn't ended yet
  const earliestKey = Object.keys(data?.dailyLogs || {}).filter(isValidDateKey).sort()[0];
  let sleepWindowDays = 0;
  let sleepHits = 0;
  const sleepHoursList = [];

  for (const dk of last7) {
    const l = data?.dailyLogs?.[dk];
    if (l && typeof l.sleepHours === 'number' && l.sleepHours > 0) {
      sleepHoursList.push(l.sleepHours);
    }
    const hasSleepSignal = Boolean(l && (l.bedOnTime || l.sleepBedtime || l.sleepHours || l.sleepExcuse));
    const isElapsedPastDay = Boolean(earliestKey && dk >= earliestKey && dk < todayStr);
    if (hasSleepSignal || isElapsedPastDay) {
      sleepWindowDays += 1;
      if (l?.bedOnTime) sleepHits += 1;
    }
  }

  const sleepPct = sleepWindowDays ? Math.round((sleepHits / sleepWindowDays) * 100) : 0;
  const sleepMisses = Math.max(0, sleepWindowDays - sleepHits);
  const avgSleepHours7d = sleepHoursList.length
    ? Math.round((sleepHoursList.reduce((a, b) => a + b, 0) / sleepHoursList.length) * 10) / 10
    : null;
  const sleepTargetHours = coerceFiniteNumber(data?.profile?.sleepTargetHours, 4, 12, 7.5);

  // Rolling 7-day workouts (prevents Monday morning 0/5 reset whiplash) + current Mon-Sun workouts
  const workouts7d = logs7.filter((x) => hasWorkout(x.log)).length;
  const dow = (now.getDay() + 6) % 7;
  const weekKeys = [];
  for (let i = 0; i <= 6; i++) {
    const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dow + i);
    weekKeys.push(dateKey(dt));
  }
  const weekLogs = weekKeys.map((k) => data?.dailyLogs?.[k]).filter(Boolean);
  const workoutsWeek = weekLogs.filter((l) => hasWorkout(l)).length;

  const latestWeight = getLatestKnownWeight(data);
  const startWeight = coerceFiniteNumber(data?.profile?.startWeightKg, 25, 300, latestWeight);
  const targetWeight = coerceFiniteNumber(data?.profile?.targetWeightKg ?? data?.profile?.q1TargetWeightKg, 25, 300, Math.round(startWeight - 7));
  const deltaTarget = startWeight - targetWeight;
  let weightPct = 0;
  if (Math.abs(deltaTarget) <= 0.2) {
    // Weight maintenance mode: 100% within ±0.5 kg, linear taper to 0% at ±2.5 kg
    const drift = Math.abs(latestWeight - targetWeight);
    weightPct = drift <= 0.5 ? 100 : Math.max(0, Math.min(100, Math.round((1 - (drift - 0.5) / 2.0) * 100)));
  } else {
    weightPct = Math.round(((startWeight - latestWeight) / deltaTarget) * 100);
    weightPct = Math.max(0, Math.min(100, weightPct));
  }

  const wkTarget = Math.round(coerceFiniteNumber(data?.profile?.workoutsPerWeekTarget, 1, 7, 5));
  const workoutScore = Math.min(100, Math.round((Math.max(workouts7d, workoutsWeek) / wkTarget) * 100));

  const activeGoals = (data?.goals || []).filter((g) => !g.deletedAt);
  const todayLog = data?.dailyLogs?.[todayStr];
  const activeHabits = (data?.habitDefs || []).filter((h) => h.active !== false);
  const habitsDoneToday = activeHabits.filter((h) => isHabitDone(todayLog, h.id)).length;

  // Rolling 7-day habit score (excludes unelapsed today if 0 done so mornings never tank Compass!)
  const pastHabitDays = last7.filter((dk) => dk < todayStr && data?.dailyLogs?.[dk]);
  let rollingHabitScore = 60;
  if (pastHabitDays.length && activeHabits.length) {
    const ratios = pastHabitDays.map((dk) => {
      const l = data.dailyLogs[dk];
      return activeHabits.filter((h) => isHabitDone(l, h.id)).length / activeHabits.length;
    });
    rollingHabitScore = Math.round((ratios.reduce((a, b) => a + b, 0) / ratios.length) * 100);
  } else if (habitsDoneToday > 0 && activeHabits.length) {
    rollingHabitScore = Math.round((habitsDoneToday / activeHabits.length) * 100);
  }

  // Pace-adjusted goal progress across active goals
  const qp = getQuarterProgress(data, now);
  const expectedPace = Math.max(0.08, qp.dayNum / qp.totalDays);
  const ytGoal = activeGoals.find((g) => g.id === 'youtube' || g.metric?.type === 'counter');
  const ytCompleted = ytGoal ? Math.round(coerceFiniteNumber(ytGoal.metric?.current, 0, 500, 0)) : 0;
  const ytTarget = ytGoal ? Math.round(coerceFiniteNumber(ytGoal.metric?.target, 1, 500, 12)) : 12;
  const ytPaceScore = Math.min(100, Math.round(((ytCompleted / ytTarget) / expectedPace) * 100));

  const components = [workoutScore, rollingHabitScore];
  if (sleepWindowDays > 0) {
    const hrsScore = avgSleepHours7d !== null ? Math.min(100, Math.round((avgSleepHours7d / sleepTargetHours) * 100)) : sleepPct;
    components.push(Math.round((sleepPct + hrsScore) / 2));
  }
  if (ytGoal) components.push(Math.max(40, ytPaceScore));
  const compassScore = Math.round(components.reduce((a, b) => a + b, 0) / components.length);
  const compassBand = compassScore >= 65 ? 'green' : compassScore >= 40 ? 'yellow' : 'red';

  return {
    sleepPct,
    sleepHits,
    sleepLogged: sleepWindowDays,
    sleepMisses,
    sleepHits7d: sleepHits,
    avgSleepHours7d,
    sleepTargetHours,
    workoutsWeek,
    workouts7d,
    wkTarget,
    latestWeight,
    startWeight,
    targetWeight,
    weightPct,
    habitsDoneToday,
    activeHabitCount: activeHabits.length,
    compassScore,
    compassBand,
    ytCompleted,
    ytTarget
  };
}

// DST-immune 13-week rollup (W1..W13, strict 7-day buckets within quarterDays)
export function computeQuarterWeeklyRollup(data, now = new Date()) {
  const startStr = isValidDateKey(data?.profile?.quarterStart) ? data.profile.quarterStart : `${now.getFullYear()}-01-01`;
  const totalDays = Math.round(coerceFiniteNumber(data?.profile?.quarterDays, 30, 120, 90));
  const totalWeeks = Math.ceil(totalDays / 7);
  const wkTarget = Math.round(coerceFiniteNumber(data?.profile?.workoutsPerWeekTarget, 1, 7, 5));
  const sleepTargetHours = coerceFiniteNumber(data?.profile?.sleepTargetHours, 4, 12, 7.5);
  const activeHabits = (data?.habitDefs || []).filter((h) => h.active !== false);
  const buckets = new Map();

  for (const dk of Object.keys(data?.dailyLogs || {}).filter(isValidDateKey).sort()) {
    const diffDays = diffCalendarDays(startStr, dk);
    if (diffDays < 0 || diffDays >= totalDays) continue;
    const wkNum = Math.min(totalWeeks, Math.floor(diffDays / 7) + 1);
    const wkKey = `W${wkNum}`;
    if (!buckets.has(wkKey)) {
      buckets.set(wkKey, { week: wkKey, weekNum: wkNum, days: 0, weights: [], workouts: 0, steps: [], sleepHours: [], sleepLogged: 0, sleepHits: 0, habitRatios: [] });
    }
    const b = buckets.get(wkKey);
    const l = data.dailyLogs[dk];
    b.days += 1;
    const w = coerceFiniteNumber(l.weightKg, 25, 300, null);
    if (w !== null) b.weights.push(w);
    if (hasWorkout(l)) b.workouts += 1;
    if (typeof l.steps === 'number' && l.steps > 0) b.steps.push(l.steps);
    if (typeof l.sleepHours === 'number' && l.sleepHours > 0) b.sleepHours.push(l.sleepHours);
    if (l.bedOnTime || l.sleepBedtime || l.sleepHours || l.sleepExcuse) {
      b.sleepLogged += 1;
      if (l.bedOnTime) b.sleepHits += 1;
    }
    if (activeHabits.length) {
      b.habitRatios.push(activeHabits.filter((h) => isHabitDone(l, h.id)).length / activeHabits.length);
    }
  }

  return Array.from(buckets.values()).map((b) => {
    const sleepPct = b.sleepLogged ? Math.round((b.sleepHits / b.sleepLogged) * 100) : null;
    const avgSleepHours = b.sleepHours.length ? Math.round((b.sleepHours.reduce((a, c) => a + c, 0) / b.sleepHours.length) * 10) / 10 : null;
    const wkScore = Math.min(100, Math.round((b.workouts / Math.max(1, Math.min(wkTarget, b.days))) * 100));
    const habScore = b.habitRatios.length ? Math.round((b.habitRatios.reduce((a, c) => a + c, 0) / b.habitRatios.length) * 100) : 50;
    const slpScore = avgSleepHours !== null
      ? Math.min(100, Math.round((avgSleepHours / sleepTargetHours) * 100))
      : (sleepPct ?? habScore);
    const weekScore = Math.round((wkScore + habScore + slpScore) / 3);

    return {
      week: b.week,
      weekNum: b.weekNum,
      daysLogged: b.days,
      avgWeightKg: b.weights.length ? Math.round((b.weights.reduce((a, c) => a + c, 0) / b.weights.length) * 10) / 10 : null,
      workouts: b.workouts,
      avgSteps: b.steps.length ? Math.round(b.steps.reduce((a, c) => a + c, 0) / b.steps.length) : 0,
      avgSleepHours,
      sleepPct,
      weekScore
    };
  });
}

// Piecewise Y coordinate mapping matching exact SVG band rects:
// On track (65..100) -> y 9..31 | Adjust (40..64) -> y 34..59 | Off track (0..39) -> y 62..82
export function scoreToCompassY(score) {
  const s = Math.max(0, Math.min(100, Number(score) || 0));
  let y;
  if (s >= 65) {
    y = 31 - ((s - 65) / 35) * 22;
  } else if (s >= 40) {
    y = 59 - ((s - 40) / 25) * 25;
  } else {
    y = 82 - (s / 40) * 20;
  }
  return Math.round(y * 10) / 10;
}

// Pure Compass geometry builder (x = 62..268 clears left zone labels completely; W1..W13 real rollup points)
export function computeCompassGeometry(qp, metrics, rollup = []) {
  const xMin = 62;
  const xMax = 268;
  const totalWeeks = Math.max(4, Number(qp?.totalWeeks) || 13);
  const currWeek = Math.max(1, Math.min(totalWeeks, Number(qp?.weekNum) || 1));
  const weekToX = (w) => Math.round((xMin + ((w - 1) / (totalWeeks - 1)) * (xMax - xMin)) * 10) / 10;

  const byWeek = new Map((rollup || []).map((r) => [r.weekNum, r]));
  const points = [];
  for (let w = 1; w < currWeek; w++) {
    const r = byWeek.get(w);
    if (r && typeof r.weekScore === 'number') {
      points.push({ weekNum: w, score: r.weekScore, x: weekToX(w), y: scoreToCompassY(r.weekScore) });
    }
  }
  const currScore = Math.max(0, Math.min(100, Number(metrics?.compassScore) || 0));
  const currPoint = { weekNum: currWeek, score: currScore, x: weekToX(currWeek), y: scoreToCompassY(currScore) };
  points.push(currPoint);

  let historyPath = '';
  if (points.length === 1) {
    // Single-week anchor segment (6px subtle lead-in still >= xMin - 4 = 58, clearing left labels)
    historyPath = `M ${Math.max(58, currPoint.x - 6)} ${currPoint.y} L ${currPoint.x} ${currPoint.y}`;
  } else {
    historyPath = `M ${points[0].x} ${points[0].y}`;
    for (let i = 1; i < points.length; i++) {
      const prev = points[i - 1];
      const pt = points[i];
      const midX = Math.round(((prev.x + pt.x) / 2) * 10) / 10;
      historyPath += ` C ${midX} ${prev.y}, ${midX} ${pt.y}, ${pt.x} ${pt.y}`;
    }
  }

  const projScore = Math.min(100, Math.max(currScore + 6, 72));
  const projY = scoreToCompassY(projScore);
  const projectionPath = currWeek < totalWeeks
    ? `M ${currPoint.x} ${currPoint.y} Q ${Math.round(((currPoint.x + xMax) / 2) * 10) / 10} ${Math.round(((currPoint.y + projY) / 2) * 10) / 10}, ${xMax} ${projY}`
    : '';

  const tickWeeks = [1, 5, 9, totalWeeks];
  const ticks = tickWeeks.map((w) => ({ label: `W${w}`, weekNum: w, x: weekToX(w) }));

  return { xMin, xMax, totalWeeks, currWeek, currPoint, points, historyPath, projectionPath, ticks };
}

export function getProactiveRecommendation(data, metrics = computeMetrics(data)) {
  const cutoff = data?.profile?.bedtimeCutoff || '22:45';
  const windDown = data?.profile?.windDownTime || '22:15';
  if ((metrics.sleepMisses >= 2 || (metrics.avgSleepHours7d !== null && metrics.avgSleepHours7d < metrics.sleepTargetHours - 0.4)) && windDown !== '22:00') {
    const reason = metrics.avgSleepHours7d !== null && metrics.avgSleepHours7d < metrics.sleepTargetHours - 0.4
      ? `Sleep averaged ${metrics.avgSleepHours7d}h (target ≥${metrics.sleepTargetHours}h).`
      : `Bedtime slipped past ${cutoff} on ${metrics.sleepMisses} recent nights.`;
    return {
      id: 'rec_sleep_winddown',
      tag: 'Sleep',
      tone: 'warn',
      text: `${reason} Shift evening audio wind-down earlier to 22:00?`,
      applyLabel: 'Apply 22:00 Wind-Down',
      action: { type: 'update_profile', label: 'Set wind-down to 22:00', patch: { windDownTime: '22:00' } }
    };
  }
  if (metrics.workoutsWeek < Math.ceil(metrics.wkTarget / 2)) {
    const todayLog = data?.dailyLogs?.[dateKey()];
    if (!hasWorkout(todayLog)) {
      return {
        id: 'rec_workout_walk',
        tag: 'Fitness',
        tone: 'accent',
        text: `You have ${metrics.workoutsWeek}/${metrics.wkTarget} workouts this week. Pin a 30-min brisk walk as Today's Focus?`,
        applyLabel: 'Pin to Today',
        action: { type: 'set_focus', label: "Set Today's Focus -> 30-min brisk walk", value: '30-min brisk walk' }
      };
    }
  }
  return null;
}

function parseStrictBool(v) {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'true' || s === 'yes' || s === '1') return true;
    if (s === 'false' || s === 'no' || s === '0' || s === '') return false;
  }
  return null;
}

// Type-safe, schema-validated action mutator (immune to LLM type hallucinations & cross-device clock skew)
export function applyProposedAction(data, action, nowIso = new Date().toISOString()) {
  if (!action || typeof action !== 'object') return;
  const now = nextMonoIso(data?.updatedAt, nowIso);
  const today = dateKey();
  const targetDate = isValidDateKey(action.date) ? action.date : today;

  if (action.type === 'update_today' && action.patch && typeof action.patch === 'object') {
    const log = ensureDayLog(data, targetDate);
    const p = action.patch;

    if (typeof p.adventure === 'string') log.adventure = p.adventure.trim();
    if (typeof p.sleepExcuse === 'string') log.sleepExcuse = p.sleepExcuse.trim();

    if ('workout' in p) {
      if (typeof p.workout === 'boolean') {
        setHabitDone(log, 'workout', p.workout, now);
      } else if (typeof p.workout === 'string') {
        const w = p.workout.trim();
        log.workout = w || 'None';
        if (w && w !== 'None' && w !== 'Rest') log.workoutDismissed = false;
      }
    }

    for (const bk of ['focusDone', 'bedOnTime', 'audioChores', 'sunlight', 'meditation', 'sonTime', 'guitar']) {
      if (bk in p) {
        const b = parseStrictBool(p[bk]);
        if (b !== null) {
          log[bk] = b;
          if (bk === 'bedOnTime') log.bedOnTimeManual = true;
        }
      }
    }

    if ('weightKg' in p) {
      const w = coerceFiniteNumber(p.weightKg, 25, 300, null);
      if (w !== null) {
        log.weightKg = w;
        log.weightUpdatedAt = now;
      }
    }
    if ('sleepHours' in p) {
      const sh = coerceFiniteNumber(p.sleepHours, 0.5, 20, null);
      if (sh !== null) {
        log.sleepHours = sh;
        log.sleepHoursManual = now;
      }
    }
    if (typeof p.sleepBedtime === 'string' && /^\d{1,2}:\d{2}$/.test(p.sleepBedtime.trim())) {
      log.sleepBedtime = p.sleepBedtime.trim().padStart(5, '0');
      log.sleepHoursManual = now;
      const autoOn = isBedtimeOnTime(log.sleepBedtime, data.profile?.bedtimeCutoff || '22:45');
      if (autoOn !== null && !('bedOnTime' in p)) log.bedOnTime = autoOn;
    }

    // Custom habits: match either patch.customHabits or top-level custom habit ID / label
    const customDefs = (data.habitDefs || []).filter((h) => !BUILTIN_HABIT_IDS.includes(h.id) && h.active !== false);
    const applyCustomKey = (rawKey, rawVal) => {
      const b = parseStrictBool(rawVal);
      if (b === null) return;
      const match = customDefs.find((h) => h.id === rawKey || h.label.toLowerCase() === String(rawKey).trim().toLowerCase());
      if (match) {
        if (!log.customHabits || typeof log.customHabits !== 'object') log.customHabits = {};
        log.customHabits[match.id] = b;
      }
    };
    if (p.customHabits && typeof p.customHabits === 'object') {
      for (const [ck, cv] of Object.entries(p.customHabits)) applyCustomKey(ck, cv);
    }
    for (const [pk, pv] of Object.entries(p)) {
      if (!['adventure', 'sleepExcuse', 'workout', 'focusDone', 'bedOnTime', 'audioChores', 'sunlight', 'meditation', 'sonTime', 'guitar', 'weightKg', 'sleepHours', 'sleepBedtime', 'customHabits'].includes(pk)) {
        applyCustomKey(pk, pv);
      }
    }

    log.manualUpdatedAt = nextMonoIso(log.manualUpdatedAt, now);
    log.updatedAt = nextMonoIso(log.updatedAt, log.manualUpdatedAt);
  } else if ((action.type === 'set_focus' || action.type === 'set_adventure') && typeof action.value === 'string') {
    const log = ensureDayLog(data, targetDate);
    log.adventure = action.value.trim();
    log.focusDone = false;
    log.manualUpdatedAt = nextMonoIso(log.manualUpdatedAt, now);
    log.updatedAt = nextMonoIso(log.updatedAt, log.manualUpdatedAt);
  } else if (action.type === 'add_goal_step' && typeof action.title === 'string' && action.title.trim()) {
    const activeGoals = (data.goals || []).filter((g) => !g.deletedAt);
    const goal = activeGoals.find((g) => g.id === action.goalId || (action.goalId && g.title.toLowerCase().includes(String(action.goalId).toLowerCase())));
    if (goal) {
      if (!Array.isArray(goal.steps)) goal.steps = [];
      const stamp = nextMonoIso(goal.updatedAt, now);
      goal.steps.push({
        id: 'step_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        title: action.title.trim(),
        targetQuarter: String(action.targetQuarter || data.profile?.quarter || '2027-Q1'),
        targetWhen: String(action.targetWhen || '').trim(),
        done: false,
        completedAt: null,
        updatedAt: stamp
      });
      goal.updatedAt = stamp;
    }
  } else if (action.type === 'complete_goal_step' && (action.stepId || typeof action.matchTitle === 'string')) {
    const needle = typeof action.matchTitle === 'string' ? action.matchTitle.trim().toLowerCase() : '';
    const candidates = action.goalId
      ? (data.goals || []).filter((g) => !g.deletedAt && g.id === action.goalId)
      : (data.goals || []).filter((g) => !g.deletedAt);
    for (const goal of candidates) {
      const steps = Array.isArray(goal.steps) ? goal.steps : [];
      // Prefer open (!s.done && !s.deletedAt) steps first!
      const step = steps.find((s) => !s.deletedAt && !s.done && (s.id === action.stepId || (needle && s.title.toLowerCase().includes(needle))))
        || steps.find((s) => !s.deletedAt && s.id === action.stepId);
      if (step) {
        const stamp = nextMonoIso(step.updatedAt || goal.updatedAt, now);
        step.done = true;
        step.completedAt = stamp;
        step.updatedAt = stamp;
        goal.updatedAt = stamp;
        break;
      }
    }
  } else if (action.type === 'adjust_goal_counter' && action.goalId) {
    const activeGoals = (data.goals || []).filter((g) => !g.deletedAt);
    const goal = activeGoals.find((g) => g.id === action.goalId || g.title.toLowerCase().includes(String(action.goalId).toLowerCase()));
    if (goal && goal.metric?.type === 'counter') {
      const curr = Math.round(coerceFiniteNumber(goal.metric.current, 0, 500, 0));
      const next = typeof action.value === 'number'
        ? Math.max(0, Math.round(action.value))
        : Math.max(0, curr + (Number(action.delta) || 0));
      goal.metric.current = next;
      goal.updatedAt = nextMonoIso(goal.updatedAt, now);
    }
  } else if ((action.type === 'update_goal' || action.type === 'update_quest') && action.patch && typeof action.patch === 'object') {
    if (!Array.isArray(data.goals)) data.goals = [];
    const gid = action.goalId || action.questId;
    const g = data.goals.find((x) => !x.deletedAt && (x.id === gid || (gid && x.title.toLowerCase().includes(String(gid).toLowerCase()))));
    const p = action.patch;
    if (g) {
      if (typeof p.title === 'string' && p.title.trim()) g.title = p.title.trim();
      if (typeof p.why === 'string') g.why = p.why.trim();
      if (['health', 'sleep', 'creative', 'personal'].includes(p.category)) g.category = p.category;
      if (['green', 'yellow', 'red'].includes(p.status)) {
        g.status = p.status;
        g.manualStatus = true;
      }
      if (p.metric && typeof p.metric === 'object' && g.metric?.type === 'counter') {
        const t = coerceFiniteNumber(p.metric.target, 1, 500, null);
        const c = coerceFiniteNumber(p.metric.current, 0, 500, null);
        if (t !== null) g.metric.target = Math.round(t);
        if (c !== null) g.metric.current = Math.round(c);
        if (typeof p.metric.unit === 'string' && p.metric.unit.trim()) g.metric.unit = p.metric.unit.trim();
      }
      g.updatedAt = nextMonoIso(g.updatedAt, now);
    }
  } else if (action.type === 'add_habit' && (action.habitLabel || action.label)) {
    if (!Array.isArray(data.habitDefs)) data.habitDefs = defaultHabitDefs(now);
    const lbl = String(action.habitLabel || action.label).replace(/^add habit:\s*/i, '').trim();
    if (lbl) {
      const existing = data.habitDefs.find((h) => h.label.toLowerCase() === lbl.toLowerCase());
      if (existing) {
        existing.active = true;
        existing.updatedAt = nextMonoIso(existing.updatedAt, now);
      } else {
        data.habitDefs.push({
          id: 'hab_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5),
          label: lbl,
          group: ['Morning', 'Anytime', 'Evening'].includes(action.group) ? action.group : 'Anytime',
          goalId: action.goalId || 'personal',
          builtin: false,
          active: true,
          updatedAt: now
        });
      }
    }
  } else if (action.type === 'update_profile' && action.patch && typeof action.patch === 'object') {
    // Note: quarter & quarterStart intentionally excluded — quarter rollover MUST go through rolloverToNextQuarter()
    const p = action.patch;
    const sw = coerceFiniteNumber(p.startWeightKg, 25, 300, null);
    if (sw !== null) data.profile.startWeightKg = sw;
    const tw = coerceFiniteNumber(p.targetWeightKg ?? p.q1TargetWeightKg, 25, 300, null);
    if (tw !== null) {
      data.profile.targetWeightKg = tw;
      data.profile.q1TargetWeightKg = tw;
    }
    if (typeof p.bedtimeCutoff === 'string' && /^\d{2}:\d{2}$/.test(p.bedtimeCutoff)) {
      data.profile.bedtimeCutoff = p.bedtimeCutoff;
    }
    if (typeof p.windDownTime === 'string' && /^\d{2}:\d{2}$/.test(p.windDownTime)) {
      data.profile.windDownTime = p.windDownTime;
    }
    const sp = coerceFiniteNumber(p.sleepTargetPct, 50, 100, null);
    if (sp !== null) data.profile.sleepTargetPct = Math.round(sp);
    const sh = coerceFiniteNumber(p.sleepTargetHours, 4, 12, null);
    if (sh !== null) data.profile.sleepTargetHours = sh;
    const wk = coerceFiniteNumber(p.workoutsPerWeekTarget, 1, 7, null);
    if (wk !== null) data.profile.workoutsPerWeekTarget = Math.round(wk);
    data.profileUpdatedAt = nextMonoIso(data.profileUpdatedAt, now);
  } else if (action.type === 'update_memory') {
    const incoming = Array.isArray(action.bullets)
      ? action.bullets
      : (typeof action.bullets === 'string' ? [action.bullets] : (typeof action.note === 'string' ? [action.note] : []));
    const cleaned = incoming.map((b) => String(b || '').trim()).filter(Boolean);
    if (cleaned.length) {
      const merged = action.replace === true
        ? cleaned
        : Array.from(new Set([...(data.coachMemory || []), ...cleaned]));
      data.coachMemory = merged.slice(-8);
      data.coachMemoryUpdatedAt = nextMonoIso(data.coachMemoryUpdatedAt, now);
    }
  } else if (action.type === 'save_review' && action.cadence && typeof action.summary === 'string' && action.summary.trim()) {
    if (!data.reviews) data.reviews = { weekly: {}, monthly: {}, quarterly: {} };
    const cad = ['weekly', 'monthly', 'quarterly'].includes(action.cadence) ? action.cadence : 'weekly';
    const parsedNow = new Date(now);
    const nowDt = Number.isNaN(parsedNow.getTime()) ? new Date() : parsedNow;
    // If run on Monday (weekly) or 1st–2nd of month (monthly) without explicit periodKey, key to the just-completed period
    let defaultKey = data.profile?.quarter || '2027-Q1';
    if (cad === 'weekly') {
      const ref = nowDt.getDay() === 1 ? new Date(nowDt.getFullYear(), nowDt.getMonth(), nowDt.getDate() - 1) : nowDt;
      defaultKey = isoWeekKey(ref);
    } else if (cad === 'monthly') {
      const ref = nowDt.getDate() <= 2 ? new Date(nowDt.getFullYear(), nowDt.getMonth(), 0) : nowDt;
      defaultKey = dateKey(ref).slice(0, 7);
    }
    const key = String(action.periodKey || defaultKey).trim();
    data.reviews[cad][key] = {
      summary: action.summary.trim(),
      wins: Array.isArray(action.wins) ? action.wins.map((w) => String(w || '').trim()).filter(Boolean) : [],
      nextFocus: String(action.nextFocus || '').trim(),
      savedAt: now
    };
  }

  data.updatedAt = now;
}

// Smart Quarter Rollover: snapshots completed steps, strips done steps from carried goals (0/12 on Q2 Day 1), protects core goals
export function rolloverToNextQuarter(data, { quarter, quarterStart, targetWeightKg, goalActions = {} }, nowIso = new Date().toISOString()) {
  const now = nextMonoIso(data?.updatedAt, nowIso);
  const prevQuarter = data.profile?.quarter || '2027-Q1';
  const metrics = computeMetrics(data);

  if (!Array.isArray(data.archivedQuarters)) data.archivedQuarters = [];
  const activeGoals = (data.goals || []).filter((g) => !g.deletedAt);
  data.archivedQuarters.unshift({
    archivedAt: now,
    quarter: prevQuarter,
    profile: { ...data.profile },
    summary: {
      endWeightKg: metrics.latestWeight,
      sleepPct: metrics.sleepPct,
      avgSleepHours: metrics.avgSleepHours7d,
      completedSteps: activeGoals.flatMap((g) => (g.steps || []).filter((s) => s.done && !s.deletedAt).map((s) => ({ goal: g.title, title: s.title, completedAt: s.completedAt })))
    },
    goalsSnapshot: structuredClone(activeGoals)
  });

  const nextQuarter = String(quarter || prevQuarter).trim();
  data.goals = (data.goals || []).map((g) => {
    if (g.deletedAt) return g;
    // Built-in core health & sleep goals always carry forward
    const mode = CORE_GOAL_IDS.includes(g.id) ? 'carry' : (goalActions[g.id] || 'carry');
    const cloned = structuredClone(g);
    cloned.updatedAt = now;
    if (mode === 'carry') {
      cloned.quarter = nextQuarter;
      cloned.manualStatus = false;
      if (cloned.metric?.type === 'counter') cloned.metric.current = 0;
      cloned.steps = (cloned.steps || [])
        .filter((s) => !s.done && !s.deletedAt)
        .map((s) => ({ ...s, targetQuarter: nextQuarter, updatedAt: now }));
      return cloned;
    }
    cloned.deletedAt = now;
    return cloned;
  });

  data.profile.quarter = nextQuarter;
  data.profile.quarterStart = isValidDateKey(quarterStart) ? quarterStart : dateKey();
  data.profile.startWeightKg = metrics.latestWeight;
  const tw = coerceFiniteNumber(targetWeightKg, 25, 300, null);
  if (tw !== null) {
    data.profile.targetWeightKg = tw;
    data.profile.q1TargetWeightKg = tw;
  }
  data.profileUpdatedAt = now;
  data.updatedAt = now;
}
