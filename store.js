// QuestOS 2027 — IndexedDB Primary Store, Generic Default Schema & Derived Metrics
// Public repo contains ZERO personal data; private data loads from your private GitHub repo.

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

export function getRecentDateKeys(count = 7, endDate = new Date()) {
  const out = [];
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(endDate);
    d.setDate(d.getDate() - i);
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

export function emptyDailyLog(defaultWeight = 75.0) {
  return {
    adventure: '',
    bedOnTime: false,
    audioChores: false,
    sunlight: false,
    meditation: false,
    workout: 'None',
    deepThink: false,
    sonTime: false,
    guitar: false,
    weightKg: defaultWeight,
    ytMins: 0,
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
  return {
    version: 1,
    updatedAt: isoNow,
    profile: {
      quarter: `${year}-Q${qNum}`,
      quarterStart: `${year}-${qStartMonth}-01`,
      quarterDays: 90,
      startWeightKg: 75.0,
      q1TargetWeightKg: 72.0,
      longTermWeightKg: 70.0,
      bedtimeCutoff: '22:45',
      sleepTargetPct: 80,
      workoutsPerWeekTarget: 5,
      ytWeeklyCapMins: 270
    },
    quests: [
      {
        id: 'wmq',
        tier: 'Work Main Quest',
        title: 'Primary Work Objective (90 Days)',
        target: 'Define 1–2 objectively verifiable outcomes for this quarter',
        phase: '',
        status: 'green',
        why: 'Connect to your intrinsic motivation for this work quest',
        antiGoal: 'Protect sleep and core family time from low-leverage busywork',
        moves: [
          'Daily 45-min Deep Thinking block before checking messages',
          'Weekly stakeholder alignment',
          'Track progress weekly'
        ],
        woop: {
          obstacle: 'Morning notifications derail deep work',
          plan: 'Mute chat for the first 45 minutes of the workday'
        }
      },
      {
        id: 'lmq',
        tier: 'Life Main Quest · First Domino',
        title: 'Protect Sleep & Health Rhythm',
        target: '≥80% nights on time, 4–5× workouts/week, steady weight trend',
        phase: '',
        status: 'yellow',
        why: 'Higher daily energy for family and work',
        antiGoal: 'No video screens during bedtime wind-down',
        moves: [
          'Schedule guilt-free leisure earlier in the evening',
          'Audio-only bedtime chores before lights out',
          'Morning sunlight + movement'
        ],
        woop: {
          obstacle: 'Late-night scrolling steals sleep',
          plan: 'Switch to podcast/audio before chores and park phone away from bed'
        }
      },
      {
        id: 'sq',
        tier: 'Work Side Quest · Time-Capped',
        title: 'Weekend Side Project',
        target: 'Phase 1: build repeatable workflow → Phase 2: consistent output inside cap',
        phase: 'Phase 1: Build & Time-Test',
        status: 'green',
        why: 'Build independent creative leverage sustainably',
        antiGoal: 'Never let side work spill into weekday sleep',
        moves: [
          'Cap work to dedicated weekend morning blocks',
          'Measure minutes per deliverable',
          'Trim scope if weekly cap is reached'
        ],
        woop: {
          obstacle: 'Project spills into Sunday night',
          plan: 'Hard stop at weekly cap and park remaining tasks for next weekend'
        }
      }
    ],
    maintenance: [
      'Family quality time',
      'Daily mindfulness',
      'Weekly hobby practice',
      'Automated savings'
    ],
    budget: [
      { id: 'sleep', label: 'Sleep', hours: 52 },
      { id: 'work', label: 'Core Work', hours: 44 },
      { id: 'family', label: 'Family & Meals', hours: 40 },
      { id: 'health', label: 'Health & Workouts', hours: 9 },
      { id: 'leisure', label: 'Guilt-Free Leisure', hours: 6 },
      { id: 'sq', label: 'Side Quest Cap', hours: 4.5 },
      { id: 'hobby', label: 'Hobbies', hours: 3.5 },
      { id: 'buffer', label: 'Admin & Buffer', hours: 9 }
    ],
    blueprint: {
      Mon: [
        { id: 'm1', time: '6:00–7:30', label: 'Sunlight → Mindfulness → Workout', tag: 'Health' },
        { id: 'm2', time: '9:30–10:30', label: 'Morning Manifesto + Deep Thinking', tag: 'WMQ' },
        { id: 'm3', time: '10:30–17:30', label: 'Core Work', tag: 'WMQ' },
        { id: 'm4', time: '21:15–22:00', label: 'Guilt-Free Leisure Slot', tag: 'Joy' },
        { id: 'm5', time: '22:00–22:45', label: 'Audio-Only Chores → Lights Out', tag: 'Domino' }
      ],
      Tue: [{ id: 't1', time: '9:30–10:30', label: 'Deep Thinking', tag: 'WMQ' }],
      Wed: [{ id: 'w1', time: '9:30–10:30', label: 'Deep Thinking', tag: 'WMQ' }],
      Thu: [{ id: 'th1', time: '9:30–10:30', label: 'Deep Thinking', tag: 'WMQ' }],
      Fri: [{ id: 'f1', time: '9:30–10:30', label: 'Deep Thinking', tag: 'WMQ' }],
      Sat: [{ id: 'sa1', time: '8:00–10:30', label: 'Side Quest Sprint #1', tag: 'SQ Cap' }],
      Sun: [
        { id: 'su1', time: '8:00–10:00', label: 'Side Quest Sprint #2', tag: 'SQ Cap' },
        { id: 'su2', time: '17:00–17:15', label: 'Weekly Review (10 min)', tag: 'Review' }
      ]
    },
    dailyLogs: {},
    inbox: [],
    weeklyReviews: {},
    archivedQuarters: []
  };
}

export function getLatestKnownWeight(data) {
  const keys = Object.keys(data.dailyLogs || {}).sort().reverse();
  for (const k of keys) {
    const w = data.dailyLogs[k]?.weightKg;
    if (typeof w === 'number' && !Number.isNaN(w) && w > 20) return w;
  }
  return data.profile?.startWeightKg ?? 75.0;
}

export function ensureTodayLog(data, today = dateKey()) {
  if (!data.dailyLogs) data.dailyLogs = {};
  if (!data.dailyLogs[today]) {
    data.dailyLogs[today] = emptyDailyLog(getLatestKnownWeight(data));
  }
  return data.dailyLogs[today];
}

// Superfocus-inspired W1..W12 quarter progress computation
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

  const weekDots = [];
  for (let w = 1; w <= 12; w++) {
    let cls = '';
    if (startsInDays > 0) cls = w === 1 ? 'curr' : '';
    else if (w < weekNum) cls = 'done';
    else if (w === weekNum) cls = 'curr';
    weekDots.push({ week: w, cls });
  }
  return { dayNum, totalDays, daysLeft, weekNum, startsInDays, weekDots };
}

export function computeMetrics(data, now = new Date()) {
  const last7 = getRecentDateKeys(7, now);
  const logs7 = last7.map((k) => data.dailyLogs?.[k]).filter(Boolean);

  // Rolling 7-day sleep % (among logged days, or 0 if none)
  const sleepLogged = logs7.length;
  const sleepHits = logs7.filter((l) => l.bedOnTime).length;
  const sleepPct = sleepLogged ? Math.round((sleepHits / sleepLogged) * 100) : 0;

  const audioHits = logs7.filter((l) => l.audioChores).length;
  const audioPct = sleepLogged ? Math.round((audioHits / sleepLogged) * 100) : 0;

  // Current Mon-Sun calendar week metrics
  const dow = (now.getDay() + 6) % 7; // Mon=0..Sun=6
  const weekKeys = [];
  for (let i = 0; i <= 6; i++) {
    const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dow + i);
    weekKeys.push(dateKey(dt));
  }
  const weekLogs = weekKeys.map((k) => data.dailyLogs?.[k]).filter(Boolean);
  const workoutsWeek = weekLogs.filter((l) => l.workout && l.workout !== 'None' && l.workout !== 'Rest').length;
  const deepThinkWeek = weekLogs.filter((l) => l.deepThink).length;
  const ytMinsWeek = weekLogs.reduce((acc, l) => acc + (Number(l.ytMins) || 0), 0);

  const weights7 = logs7.map((l) => l.weightKg).filter((w) => typeof w === 'number' && w > 20);
  const avgWeight7 = weights7.length
    ? Math.round((weights7.reduce((a, b) => a + b, 0) / weights7.length) * 10) / 10
    : getLatestKnownWeight(data);

  // Weight series (last 10 logged weights for SVG chart)
  const allDates = Object.keys(data.dailyLogs || {}).sort();
  const weightSeries = [];
  for (const k of allDates) {
    const w = data.dailyLogs[k]?.weightKg;
    if (typeof w === 'number' && w > 20) weightSeries.push({ date: k, weight: w });
  }
  if (!weightSeries.length) {
    weightSeries.push({ date: dateKey(now), weight: data.profile?.startWeightKg ?? 75.0 });
  }

  return {
    sleepPct,
    sleepHits,
    sleepLogged,
    audioPct,
    workoutsWeek,
    deepThinkWeek,
    ytMinsWeek,
    avgWeight7,
    latestWeight: getLatestKnownWeight(data),
    weightSeries: weightSeries.slice(-12)
  };
}

// Apply a user-confirmed Proposed Action from AI Coach
export function applyProposedAction(data, action) {
  const now = new Date().toISOString();
  const today = dateKey();

  if (action.type === 'update_today' && action.patch) {
    const log = ensureTodayLog(data, action.date || today);
    const allowed = [
      'adventure', 'bedOnTime', 'audioChores', 'sunlight', 'meditation',
      'workout', 'deepThink', 'sonTime', 'guitar', 'weightKg', 'ytMins', 'sleepExcuse'
    ];
    for (const k of allowed) {
      if (k in action.patch) log[k] = action.patch[k];
    }
    log.updatedAt = now;
  } else if (action.type === 'set_adventure' && typeof action.value === 'string') {
    const log = ensureTodayLog(data, action.date || today);
    log.adventure = action.value.trim();
    log.updatedAt = now;
  } else if (action.type === 'add_inbox' && action.item?.text) {
    if (!Array.isArray(data.inbox)) data.inbox = [];
    const validBuckets = ['watchlist', 'wmq', 'youtube', 'admin'];
    const bucket = validBuckets.includes(action.item.bucket) ? action.item.bucket : 'admin';
    data.inbox.unshift({
      id: 'cap_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      text: String(action.item.text).trim(),
      bucket,
      done: false,
      createdAt: now,
      updatedAt: now
    });
  } else if (action.type === 'update_quest') {
    if (!Array.isArray(data.quests)) data.quests = [];
    const q = data.quests.find((x) => x.id === action.questId);
    const p = action.patch || {};
    if (q) {
      ['title', 'tier', 'target', 'phase', 'status', 'why', 'antiGoal'].forEach((f) => {
        if (f in p) q[f] = p[f];
      });
      if (Array.isArray(p.moves)) q.moves = p.moves;
      if (p.addMove) {
        q.moves = Array.isArray(q.moves) ? [...q.moves, p.addMove] : [p.addMove];
      }
      if (p.woop && typeof p.woop === 'object') {
        q.woop = { ...(q.woop || {}), ...p.woop };
      }
    } else if (p.title) {
      data.quests.push({
        id: action.questId || 'q_' + Date.now(),
        tier: p.tier || 'Side Quest',
        title: p.title,
        target: p.target || '',
        phase: p.phase || '',
        status: p.status || 'green',
        why: p.why || '',
        antiGoal: p.antiGoal || '',
        moves: Array.isArray(p.moves) ? p.moves : [],
        woop: p.woop || { obstacle: '', plan: '' }
      });
    }
  } else if (action.type === 'update_schedule' && action.day) {
    const validDays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    if (validDays.includes(action.day)) {
      if (!data.blueprint) data.blueprint = {};
      if (!Array.isArray(data.blueprint[action.day])) data.blueprint[action.day] = [];
      const list = data.blueprint[action.day];
      if (action.op === 'add' && action.block) {
        list.push({
          id: 'b_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5),
          time: action.block.time || '18:00–19:00',
          label: action.block.label || 'Scheduled block',
          tag: action.block.tag || 'Focus'
        });
      } else if (action.op === 'remove' && action.matchText) {
        const needle = action.matchText.toLowerCase();
        data.blueprint[action.day] = list.filter((b) => !b.label.toLowerCase().includes(needle));
      } else if (action.op === 'replace_day' && Array.isArray(action.blocks)) {
        data.blueprint[action.day] = action.blocks.map((b, i) => ({
          id: b.id || `b_${Date.now()}_${i}`,
          time: b.time || '',
          label: b.label || '',
          tag: b.tag || 'Focus'
        }));
      }
    }
  } else if (action.type === 'update_maintenance') {
    if (!Array.isArray(data.maintenance)) data.maintenance = [];
    if (action.op === 'add' && action.value) data.maintenance.push(String(action.value).trim());
    if (action.op === 'remove' && action.value) {
      const needle = String(action.value).toLowerCase();
      data.maintenance = data.maintenance.filter((m) => !m.toLowerCase().includes(needle));
    }
  } else if (action.type === 'update_profile' && action.patch) {
    const allowed = [
      'quarter', 'quarterStart', 'quarterDays', 'startWeightKg',
      'q1TargetWeightKg', 'bedtimeCutoff', 'sleepTargetPct',
      'workoutsPerWeekTarget', 'ytWeeklyCapMins'
    ];
    for (const k of allowed) {
      if (k in action.patch) data.profile[k] = action.patch[k];
    }
  } else if (action.type === 'draft_review' && action.patch) {
    const wk = action.week || isoWeekKey();
    if (!data.weeklyReviews) data.weeklyReviews = {};
    const prev = data.weeklyReviews[wk] || {
      wins: ['', ''], improvement: '', statuses: {}, joy: 7, top3: ['', '', ''], coachSummary: ''
    };
    data.weeklyReviews[wk] = { ...prev, ...action.patch, updatedAt: now };
  }

  data.updatedAt = now;
}

export function archiveAndStartNewQuarter(data, { quarter, quarterStart, q1TargetWeightKg }) {
  const now = new Date().toISOString();
  if (!Array.isArray(data.archivedQuarters)) data.archivedQuarters = [];
  data.archivedQuarters.unshift({
    archivedAt: now,
    quarter: data.profile.quarter,
    profile: { ...data.profile },
    quests: structuredClone(data.quests || []),
    reviewsCount: Object.keys(data.weeklyReviews || {}).length
  });
  data.profile.quarter = quarter || data.profile.quarter;
  data.profile.quarterStart = quarterStart || dateKey();
  data.profile.startWeightKg = getLatestKnownWeight(data);
  if (typeof q1TargetWeightKg === 'number' && !Number.isNaN(q1TargetWeightKg)) {
    data.profile.q1TargetWeightKg = q1TargetWeightKg;
  }
  data.updatedAt = now;
}
