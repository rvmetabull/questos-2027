// Superfocus (internal: QuestOS 2027) — IndexedDB Primary Store, V2 Personal Schema & Derived Metrics
// Public repo contains ZERO personal data; private data syncs from your private GitHub repo.
// 100% backwards-compatible with the live 15-minute Fitbit / Google Health API v4 Apps Script bridge.

const DB_NAME = 'questos_2027_db';
const DB_VERSION = 1;
const STORE_NAME = 'kv';
const FALLBACK_PREFIX = 'questos_kv_';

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
      const raw = localStorage.getItem(FALLBACK_PREFIX + key);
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
    try { localStorage.setItem(FALLBACK_PREFIX + key, JSON.stringify(value)); } catch {}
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
  if (navigator.storage && navigator.storage.persist) {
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

export function parseDateKey(str) {
  const [y, m, d] = String(str || '').split('-').map(Number);
  return new Date(y || 2027, (m || 1) - 1, d || 1);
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
  const target = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const dayNr = (target.getDay() + 6) % 7;
  target.setDate(target.getDate() - dayNr + 3);
  const firstThursday = new Date(target.getFullYear(), 0, 4);
  const diff = target - firstThursday;
  const wk = 1 + Math.round(diff / 604800000);
  return `${target.getFullYear()}-W${String(wk).padStart(2, '0')}`;
}

export function shortDayName(d = new Date()) {
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()];
}

export function defaultHabitDefs() {
  return [
    { id: 'sunlight', label: 'Sunlight 6 AM', group: 'Morning', goalId: 'health', active: true },
    { id: 'meditation', label: 'Meditation', group: 'Morning', goalId: 'personal', active: true },
    { id: 'workout', label: 'Daily Workout', group: 'Anytime', goalId: 'health', autoWorkout: true, active: true },
    { id: 'sonTime', label: 'Son Time', group: 'Anytime', goalId: 'personal', active: true },
    { id: 'guitar', label: 'Guitar 15m', group: 'Anytime', goalId: 'personal', active: true },
    { id: 'audioChores', label: 'Audio Chores (10 PM)', group: 'Evening', goalId: 'sleep', active: true },
    { id: 'bedOnTime', label: 'In Bed by 10:45 PM', group: 'Evening', goalId: 'sleep', active: true }
  ];
}

export function defaultPersonalGoals(quarter = '2027-Q1') {
  return [
    {
      id: 'health',
      title: 'Lose Weight & Stay Fit',
      why: 'Feel lighter & protect long-term energy',
      category: 'health',
      status: 'green',
      quarter,
      metric: { type: 'health_weight_workouts' },
      steps: []
    },
    {
      id: 'sleep',
      title: 'In Bed by 10:45 PM',
      why: 'Wake up sharp without alarm fatigue',
      category: 'sleep',
      status: 'yellow',
      quarter,
      metric: { type: 'sleep_consistency' },
      steps: []
    },
    {
      id: 'youtube',
      title: 'YouTube: 1 Episode / Week',
      why: 'Build consistent creative output',
      category: 'creative',
      status: 'green',
      quarter,
      metric: { type: 'counter', target: 12, unit: 'episodes' },
      steps: [
        { id: 'yt_1', title: 'Publish Week 1 episode', targetQuarter: quarter, targetWhen: 'Jan W1', done: false, completedAt: null },
        { id: 'yt_2', title: 'Batch 2 weekend voiceovers', targetQuarter: quarter, targetWhen: 'Jan W2', done: false, completedAt: null }
      ]
    },
    {
      id: 'personal',
      title: 'Family, Guitar & Reading',
      why: 'Stay present & enjoy life outside work',
      category: 'personal',
      status: 'green',
      quarter,
      metric: { type: 'milestones' },
      steps: [
        { id: 'per_1', title: 'Unplugged weekend outing with son', targetQuarter: quarter, targetWhen: 'Jan', done: false, completedAt: null },
        { id: 'per_2', title: 'Learn 2 new fingerstyle songs', targetQuarter: quarter, targetWhen: 'Feb', done: false, completedAt: null }
      ]
    }
  ];
}

export function emptyDailyLog(defaultWeight = null) {
  return {
    adventure: '',
    focusDone: false,
    bedOnTime: false,
    audioChores: false,
    sunlight: false,
    meditation: false,
    workout: 'None',
    sonTime: false,
    guitar: false,
    customHabits: {},
    weightKg: defaultWeight,
    sleepExcuse: '',
    updatedAt: new Date().toISOString()
  };
}

// Generic zero-PII starter template (overwritten immediately once synced to private data repo)
export function createDefaultData() {
  const now = new Date();
  const isoNow = now.toISOString();
  const isLateDec = now.getMonth() === 11 && now.getDate() >= 15;
  const year = isLateDec ? now.getFullYear() + 1 : now.getFullYear();
  const qNum = isLateDec ? 1 : Math.floor(now.getMonth() / 3) + 1;
  const qStartMonth = String((qNum - 1) * 3 + 1).padStart(2, '0');
  const quarter = `${year}-Q${qNum}`;

  return {
    version: 2,
    updatedAt: isoNow,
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
      workoutsPerWeekTarget: 5
    },
    goals: defaultPersonalGoals(quarter),
    habitDefs: defaultHabitDefs(),
    dailyLogs: {},
    coachMemory: [],
    reviews: { weekly: {}, monthly: {}, quarterly: {} },
    weeklyReviews: {},
    archivedQuarters: []
  };
}

// Resolve real workout display string (fixes Fitbit workoutMins/workoutTypes vs legacy workout="None")
export function getWorkoutLabel(log) {
  if (!log) return 'None';
  const rawType = (log.workoutTypes || '').trim();
  const rawManual = (log.workout || '').trim();
  const mins = Number(log.workoutMins) || 0;
  const label = rawType || (rawManual && rawManual !== 'None' && rawManual !== 'Rest' ? rawManual : '');
  if (label && mins > 0) return `${label} ${mins}m`;
  if (label) return label;
  if (mins > 0) return `Workout ${mins}m`;
  return 'None';
}

export function hasWorkout(log) {
  if (!log) return false;
  if (Number(log.workoutMins) > 0) return true;
  if ((log.workoutTypes || '').trim()) return true;
  const w = (log.workout || '').trim();
  return Boolean(w && w !== 'None' && w !== 'Rest');
}

export function isHabitDone(log, habitId) {
  if (!log) return false;
  if (habitId === 'workout') return hasWorkout(log);
  if (habitId in log && typeof log[habitId] === 'boolean') return Boolean(log[habitId]);
  return Boolean(log.customHabits && log.customHabits[habitId]);
}

export function setHabitDone(log, habitId, value) {
  if (habitId === 'workout') {
    if (value) {
      if (!hasWorkout(log)) log.workout = 'Workout';
    } else {
      log.workout = 'None';
      log.workoutTypes = '';
      log.workoutMins = 0;
    }
    return;
  }
  const legacyKeys = ['sunlight', 'meditation', 'sonTime', 'guitar', 'audioChores', 'bedOnTime'];
  if (legacyKeys.includes(habitId)) {
    log[habitId] = Boolean(value);
  } else {
    if (!log.customHabits || typeof log.customHabits !== 'object') log.customHabits = {};
    log.customHabits[habitId] = Boolean(value);
  }
}

export function getLatestKnownWeight(data) {
  const keys = Object.keys(data.dailyLogs || {}).sort().reverse();
  for (const k of keys) {
    const w = data.dailyLogs[k]?.weightKg;
    if (typeof w === 'number' && !Number.isNaN(w) && w > 20) return w;
  }
  return data.profile?.startWeightKg ?? 87.0;
}

export function ensureDayLog(data, dk = dateKey()) {
  if (!data.dailyLogs) data.dailyLogs = {};
  if (!data.dailyLogs[dk]) {
    data.dailyLogs[dk] = emptyDailyLog(getLatestKnownWeight(data));
  }
  if (!data.dailyLogs[dk].customHabits) data.dailyLogs[dk].customHabits = {};
  return data.dailyLogs[dk];
}

// Backwards-compatible alias
export const ensureTodayLog = ensureDayLog;

// Seamless v1 -> v2 migration (preserves 100% of dailyLogs, Fitbit data, and history)
export function migrateData(raw) {
  const base = raw && typeof raw === 'object' ? structuredClone(raw) : createDefaultData();
  if (!base.profile) base.profile = createDefaultData().profile;
  if (!base.dailyLogs) base.dailyLogs = {};
  if (!Array.isArray(base.coachMemory)) base.coachMemory = [];
  if (!Array.isArray(base.archivedQuarters)) base.archivedQuarters = [];
  if (!base.reviews) {
    base.reviews = {
      weekly: base.weeklyReviews ? structuredClone(base.weeklyReviews) : {},
      monthly: {},
      quarterly: {}
    };
  }

  const quarter = base.profile.quarter || '2027-Q1';
  if (!base.profile.windDownTime) base.profile.windDownTime = '22:15';
  if (!base.profile.bedtimeCutoff) base.profile.bedtimeCutoff = '22:45';
  if (!base.profile.sleepTargetPct) base.profile.sleepTargetPct = 80;
  if (!base.profile.workoutsPerWeekTarget) base.profile.workoutsPerWeekTarget = 5;

  // Auto-correct legacy dummy 75 -> 72 weight targets if real Fitbit weight (>79 kg) is synced
  const realWeight = getLatestKnownWeight(base);
  if (
    base.profile.targetWeightKg === undefined &&
    base.profile.startWeightKg === 75 &&
    (base.profile.q1TargetWeightKg === 72 || !base.profile.q1TargetWeightKg) &&
    realWeight >= 79
  ) {
    base.profile.startWeightKg = realWeight;
    base.profile.targetWeightKg = Math.round(realWeight - 7);
    base.profile.q1TargetWeightKg = base.profile.targetWeightKg;
  } else {
    if (typeof base.profile.targetWeightKg !== 'number') {
      base.profile.targetWeightKg = typeof base.profile.q1TargetWeightKg === 'number'
        ? base.profile.q1TargetWeightKg
        : Math.round(realWeight - 7);
    }
    if (typeof base.profile.startWeightKg !== 'number') {
      base.profile.startWeightKg = realWeight;
    }
  }

  // Migrate goals if missing (personal-only defaults; drop old office/work starter template quests)
  if (!Array.isArray(base.goals) || !base.goals.length) {
    base.goals = defaultPersonalGoals(quarter);
  } else {
    base.goals = base.goals.map((g) => ({
      ...g,
      quarter: g.quarter || quarter,
      status: g.status || 'green',
      steps: Array.isArray(g.steps) ? g.steps : []
    }));
  }

  // Migrate habit definitions
  if (!Array.isArray(base.habitDefs) || !base.habitDefs.length) {
    base.habitDefs = defaultHabitDefs();
  }

  // Normalize Fitbit workouts in dailyLogs so workout label is never stuck on "None" when workoutMins > 0
  for (const dk of Object.keys(base.dailyLogs)) {
    const l = base.dailyLogs[dk];
    if (l && (!l.workout || l.workout === 'None') && (l.workoutTypes || Number(l.workoutMins) > 0)) {
      l.workout = (l.workoutTypes || 'Workout').trim();
    }
  }

  base.version = 2;
  return base;
}

// Quarter progress (W1..W12)
export function getQuarterProgress(data, now = new Date()) {
  const startStr = data.profile?.quarterStart || `${now.getFullYear()}-01-01`;
  const totalDays = Number(data.profile?.quarterDays) || 90;
  const [y, m, d] = startStr.split('-').map(Number);
  const start = new Date(y, (m || 1) - 1, d || 1);
  const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const rawDay = Math.floor((todayMidnight - start) / 86400000) + 1;
  const dayNum = Math.max(1, Math.min(totalDays, rawDay));
  const daysLeft = Math.max(0, totalDays - dayNum);
  const weekNum = Math.max(1, Math.min(12, Math.ceil(dayNum / 7.5)));
  const startsInDays = rawDay < 1 ? 1 - rawDay : 0;

  return { dayNum, totalDays, daysLeft, weekNum, startsInDays };
}

export function computeMetrics(data, now = new Date()) {
  const last7 = getRecentDateKeys(7, now);
  const logs7 = last7.map((k) => data.dailyLogs?.[k]).filter(Boolean);

  // Rolling 7-day sleep consistency
  const sleepLogged = logs7.filter((l) => l.bedOnTime || l.sleepBedtime || l.sleepExcuse).length;
  const sleepHits = logs7.filter((l) => l.bedOnTime).length;
  const sleepPct = sleepLogged ? Math.round((sleepHits / sleepLogged) * 100) : 0;
  const sleepMisses = Math.max(0, sleepLogged - sleepHits);

  // Current Mon-Sun calendar week metrics
  const dow = (now.getDay() + 6) % 7;
  const weekKeys = [];
  for (let i = 0; i <= 6; i++) {
    const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dow + i);
    weekKeys.push(dateKey(dt));
  }
  const weekLogs = weekKeys.map((k) => data.dailyLogs?.[k]).filter(Boolean);
  const workoutsWeek = weekLogs.filter((l) => hasWorkout(l)).length;
  const sleepHitsWeek = weekLogs.filter((l) => l.bedOnTime).length;

  const latestWeight = getLatestKnownWeight(data);
  const startWeight = Number(data.profile?.startWeightKg ?? latestWeight);
  const targetWeight = Number(data.profile?.targetWeightKg ?? data.profile?.q1TargetWeightKg ?? Math.round(startWeight - 7));
  const totalToLose = startWeight - targetWeight;
  let weightPct = 0;
  if (Math.abs(totalToLose) > 0.1) {
    weightPct = Math.round(((startWeight - latestWeight) / totalToLose) * 100);
    weightPct = Math.max(0, Math.min(100, weightPct));
  }

  // Overall Compass Score (0..100) combining workouts, sleep, habits & milestones
  const wkTarget = Number(data.profile?.workoutsPerWeekTarget) || 5;
  const workoutScore = Math.min(100, Math.round((workoutsWeek / wkTarget) * 100));
  const todayLog = data.dailyLogs?.[dateKey(now)];
  const activeHabits = (data.habitDefs || []).filter((h) => h.active !== false);
  const habitsDoneToday = activeHabits.filter((h) => isHabitDone(todayLog, h.id)).length;
  const habitScore = activeHabits.length ? Math.round((habitsDoneToday / activeHabits.length) * 100) : 50;

  const allSteps = (data.goals || []).flatMap((g) => g.steps || []);
  const stepsDone = allSteps.filter((s) => s.done).length;
  const stepScore = allSteps.length ? Math.round((stepsDone / allSteps.length) * 100) : 50;

  const components = [workoutScore, habitScore, stepScore];
  if (sleepLogged > 0) components.push(sleepPct);
  const compassScore = Math.round(components.reduce((a, b) => a + b, 0) / components.length);
  const compassBand = compassScore >= 65 ? 'green' : compassScore >= 40 ? 'yellow' : 'red';

  // YouTube episode counter (completed steps or counter value)
  const ytGoal = (data.goals || []).find((g) => g.id === 'youtube' || g.category === 'creative');
  const ytCompleted = ytGoal
    ? (typeof ytGoal.metric?.current === 'number'
      ? ytGoal.metric.current
      : (ytGoal.steps || []).filter((s) => s.done).length)
    : 0;
  const ytTarget = ytGoal?.metric?.target || 12;

  return {
    sleepPct,
    sleepHits,
    sleepLogged,
    sleepMisses,
    sleepHitsWeek,
    workoutsWeek,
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

// Compact 90-day weekly rollup (~150 tokens total) for Monthly/Quarterly Coach reviews
export function computeQuarterWeeklyRollup(data, now = new Date()) {
  const startStr = data.profile?.quarterStart || `${now.getFullYear()}-01-01`;
  const [sy, sm, sd] = startStr.split('-').map(Number);
  const startMs = new Date(sy, (sm || 1) - 1, sd || 1).getTime();
  const buckets = new Map();

  for (const dk of Object.keys(data.dailyLogs || {}).sort()) {
    const dt = parseDateKey(dk);
    const diffDays = Math.floor((dt.getTime() - startMs) / 86400000);
    if (diffDays < 0 || diffDays > 95) continue;
    const wkIdx = Math.min(12, Math.floor(diffDays / 7) + 1);
    const wkKey = `W${wkIdx}`;
    if (!buckets.has(wkKey)) {
      buckets.set(wkKey, { week: wkKey, days: 0, weights: [], workouts: 0, steps: [], sleepLogged: 0, sleepHits: 0 });
    }
    const b = buckets.get(wkKey);
    const l = data.dailyLogs[dk];
    b.days += 1;
    if (typeof l.weightKg === 'number' && l.weightKg > 20) b.weights.push(l.weightKg);
    if (hasWorkout(l)) b.workouts += 1;
    if (typeof l.steps === 'number' && l.steps > 0) b.steps.push(l.steps);
    if (l.bedOnTime || l.sleepBedtime || l.sleepExcuse) {
      b.sleepLogged += 1;
      if (l.bedOnTime) b.sleepHits += 1;
    }
  }

  return Array.from(buckets.values()).map((b) => ({
    week: b.week,
    daysLogged: b.days,
    avgWeightKg: b.weights.length ? Math.round((b.weights.reduce((a, c) => a + c, 0) / b.weights.length) * 10) / 10 : null,
    workouts: b.workouts,
    avgSteps: b.steps.length ? Math.round(b.steps.reduce((a, c) => a + c, 0) / b.steps.length) : 0,
    sleepPct: b.sleepLogged ? Math.round((b.sleepHits / b.sleepLogged) * 100) : null
  }));
}

// Deterministic local proactive recommendation (augmented if Coach has one)
export function getProactiveRecommendation(data, metrics = computeMetrics(data)) {
  const cutoff = data.profile?.bedtimeCutoff || '22:45';
  const windDown = data.profile?.windDownTime || '22:15';
  if (metrics.sleepMisses >= 2 && windDown !== '22:00') {
    return {
      id: 'rec_sleep_winddown',
      tag: 'Sleep',
      tone: 'warn',
      text: `Bedtime slipped past ${cutoff} on ${metrics.sleepMisses} recent nights. Shift evening wind-down earlier to 22:00?`,
      applyLabel: 'Apply 22:00 Wind-Down',
      action: { type: 'update_profile', label: 'Set wind-down to 22:00', patch: { windDownTime: '22:00' } }
    };
  }
  if (metrics.workoutsWeek < Math.ceil(metrics.wkTarget / 2)) {
    const todayLog = data.dailyLogs?.[dateKey()];
    if (!hasWorkout(todayLog)) {
      return {
        id: 'rec_workout_walk',
        tag: 'Fitness',
        tone: 'accent',
        text: `You have ${metrics.workoutsWeek}/${metrics.wkTarget} workouts logged this week. Pin a 30-min brisk walk as Today's Focus?`,
        applyLabel: 'Pin to Today',
        action: { type: 'set_focus', label: "Set Today's Focus -> 30-min brisk walk", value: '30-min brisk walk' }
      };
    }
  }
  return null;
}

// Apply a user-confirmed Proposed Action from AI Coach or Proactive Recommendation
export function applyProposedAction(data, action) {
  const now = new Date().toISOString();
  const today = dateKey();

  if (action.type === 'update_today' && action.patch) {
    const log = ensureDayLog(data, action.date || today);
    const allowed = [
      'adventure', 'focusDone', 'bedOnTime', 'audioChores', 'sunlight',
      'meditation', 'workout', 'sonTime', 'guitar', 'weightKg', 'sleepExcuse'
    ];
    for (const k of allowed) {
      if (k in action.patch) log[k] = action.patch[k];
    }
    if (action.patch.customHabits && typeof action.patch.customHabits === 'object') {
      log.customHabits = { ...(log.customHabits || {}), ...action.patch.customHabits };
    }
    log.updatedAt = now;
  } else if ((action.type === 'set_focus' || action.type === 'set_adventure') && typeof action.value === 'string') {
    const log = ensureDayLog(data, action.date || today);
    log.adventure = action.value.trim();
    log.focusDone = false;
    log.updatedAt = now;
  } else if (action.type === 'add_goal_step' && action.title) {
    const goal = (data.goals || []).find((g) => g.id === action.goalId) || data.goals?.[0];
    if (goal) {
      if (!Array.isArray(goal.steps)) goal.steps = [];
      goal.steps.push({
        id: 'step_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5),
        title: String(action.title).trim(),
        targetQuarter: action.targetQuarter || data.profile?.quarter || '2027-Q1',
        targetWhen: String(action.targetWhen || '').trim(),
        done: false,
        completedAt: null
      });
    }
  } else if (action.type === 'complete_goal_step' && (action.stepId || action.matchTitle)) {
    const goal = action.goalId
      ? (data.goals || []).find((g) => g.id === action.goalId)
      : (data.goals || []).find((g) => (g.steps || []).some((s) => s.id === action.stepId || (action.matchTitle && s.title.toLowerCase().includes(action.matchTitle.toLowerCase()))));
    if (goal && Array.isArray(goal.steps)) {
      const step = goal.steps.find((s) => s.id === action.stepId || (action.matchTitle && s.title.toLowerCase().includes(action.matchTitle.toLowerCase())));
      if (step) {
        step.done = true;
        step.completedAt = now;
      }
    }
  } else if ((action.type === 'update_goal' || action.type === 'update_quest') && action.patch) {
    if (!Array.isArray(data.goals)) data.goals = [];
    const gid = action.goalId || action.questId;
    const g = data.goals.find((x) => x.id === gid);
    const p = action.patch;
    if (g) {
      ['title', 'why', 'status', 'category'].forEach((f) => {
        if (f in p) g[f] = p[f];
      });
      if (p.metric && typeof p.metric === 'object') {
        g.metric = { ...(g.metric || {}), ...p.metric };
      }
    } else if (p.title) {
      data.goals.push({
        id: gid || 'g_' + Date.now(),
        title: p.title,
        why: p.why || '',
        category: p.category || 'personal',
        status: p.status || 'green',
        quarter: data.profile?.quarter || '2027-Q1',
        metric: p.metric || { type: 'milestones' },
        steps: []
      });
    }
  } else if (action.type === 'add_habit' && (action.habitLabel || action.label)) {
    if (!Array.isArray(data.habitDefs)) data.habitDefs = defaultHabitDefs();
    const id = 'hab_' + Date.now().toString(36);
    const lbl = String(action.habitLabel || action.label).replace(/^add habit:\s*/i, '').trim();
    data.habitDefs.push({
      id,
      label: lbl,
      group: ['Morning', 'Anytime', 'Evening'].includes(action.group) ? action.group : 'Anytime',
      goalId: action.goalId || 'personal',
      active: true
    });
  } else if (action.type === 'update_profile' && action.patch) {
    const allowed = [
      'quarter', 'quarterStart', 'quarterDays', 'startWeightKg',
      'targetWeightKg', 'q1TargetWeightKg', 'bedtimeCutoff', 'windDownTime',
      'sleepTargetPct', 'workoutsPerWeekTarget'
    ];
    for (const k of allowed) {
      if (k in action.patch) data.profile[k] = action.patch[k];
    }
    if ('targetWeightKg' in action.patch) data.profile.q1TargetWeightKg = action.patch.targetWeightKg;
    if ('q1TargetWeightKg' in action.patch && !('targetWeightKg' in action.patch)) {
      data.profile.targetWeightKg = action.patch.q1TargetWeightKg;
    }
  } else if (action.type === 'update_memory' && Array.isArray(action.bullets)) {
    data.coachMemory = action.bullets
      .map((b) => String(b || '').trim())
      .filter(Boolean)
      .slice(0, 8);
  } else if (action.type === 'save_review' && action.cadence && action.summary) {
    if (!data.reviews) data.reviews = { weekly: {}, monthly: {}, quarterly: {} };
    const cad = ['weekly', 'monthly', 'quarterly'].includes(action.cadence) ? action.cadence : 'weekly';
    const key = action.periodKey || (cad === 'weekly' ? isoWeekKey() : cad === 'monthly' ? today.slice(0, 7) : (data.profile?.quarter || '2027-Q1'));
    data.reviews[cad][key] = {
      summary: String(action.summary).trim(),
      wins: Array.isArray(action.wins) ? action.wins : [],
      nextFocus: String(action.nextFocus || '').trim(),
      savedAt: now
    };
  }

  data.updatedAt = now;
}

// Smart Quarter Rollover (preserves dailyLogs, habitDefs, completed history & rolls unfinished steps forward)
export function rolloverToNextQuarter(data, { quarter, quarterStart, targetWeightKg, goalActions = {} }) {
  const now = new Date().toISOString();
  const prevQuarter = data.profile?.quarter || '2027-Q1';
  const metrics = computeMetrics(data);

  if (!Array.isArray(data.archivedQuarters)) data.archivedQuarters = [];
  data.archivedQuarters.unshift({
    archivedAt: now,
    quarter: prevQuarter,
    profile: { ...data.profile },
    summary: {
      endWeightKg: metrics.latestWeight,
      sleepPct: metrics.sleepPct,
      completedSteps: (data.goals || []).flatMap((g) => (g.steps || []).filter((s) => s.done).map((s) => ({ goal: g.title, title: s.title, completedAt: s.completedAt })))
    },
    goalsSnapshot: structuredClone(data.goals || [])
  });

  const nextQuarter = quarter || prevQuarter;
  data.goals = (data.goals || []).reduce((acc, g) => {
    const mode = goalActions[g.id] || 'carry'; // carry | complete | archive
    if (mode === 'carry') {
      const cloned = structuredClone(g);
      cloned.quarter = nextQuarter;
      cloned.steps = (cloned.steps || []).map((s) => (
        s.done ? s : { ...s, targetQuarter: nextQuarter }
      ));
      acc.push(cloned);
    }
    return acc;
  }, []);

  data.profile.quarter = nextQuarter;
  data.profile.quarterStart = quarterStart || dateKey();
  data.profile.startWeightKg = metrics.latestWeight;
  if (typeof targetWeightKg === 'number' && !Number.isNaN(targetWeightKg)) {
    data.profile.targetWeightKg = targetWeightKg;
    data.profile.q1TargetWeightKg = targetWeightKg;
  }
  data.updatedAt = now;
}
