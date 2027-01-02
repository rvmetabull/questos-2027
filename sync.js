// Superfocus (internal: QuestOS 2027) — Per-Entity GitHub Contents API Sync + Pre-PUT Data-Loss Guard + Export
import { isBedtimeOnTime, isUninitializedTemplate, isValidDateKey } from './store.js';

const GH_CFG_KEY = 'questos_gh_config_v1';

export function loadGitHubConfig() {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(GH_CFG_KEY) : null;
    return raw ? JSON.parse(raw) : { owner: '', repo: 'questos-2027-data', path: 'data.json', branch: 'main', token: '' };
  } catch {
    return { owner: '', repo: 'questos-2027-data', path: 'data.json', branch: 'main', token: '' };
  }
}

export function saveGitHubConfig(cfg) {
  if (typeof localStorage !== 'undefined') localStorage.setItem(GH_CFG_KEY, JSON.stringify(cfg));
}

export function isGitHubConfigured(cfg = loadGitHubConfig()) {
  return Boolean(cfg && cfg.owner?.trim() && cfg.repo?.trim() && cfg.token?.trim());
}

// UTF-8 safe Base64 helpers
function toBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function fromBase64Utf8(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function apiUrl(cfg) {
  const owner = encodeURIComponent(cfg.owner.trim());
  const repo = encodeURIComponent(cfg.repo.trim());
  const path = cfg.path.trim().replace(/^\/+/, '');
  return `https://api.github.com/repos/${owner}/${repo}/contents/${path}`;
}

function ghHeaders(token) {
  return {
    Authorization: `Bearer ${token.trim()}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
}

export async function pullFromGitHub(cfg = loadGitHubConfig()) {
  if (!isGitHubConfigured(cfg)) throw new Error('NOT_CONFIGURED');
  const url = `${apiUrl(cfg)}?ref=${encodeURIComponent(cfg.branch || 'main')}&_t=${Date.now()}`;
  const res = await fetch(url, { headers: ghHeaders(cfg.token), cache: 'no-store' });
  if (res.status === 401) throw new Error('AUTH_EXPIRED');
  if (res.status === 404) return { data: null, sha: null };
  if (!res.ok) throw new Error(`GH_GET_${res.status}`);
  const payload = await res.json();
  if (!payload.content && payload.download_url) {
    // Fallback if data.json ever exceeds 1 MB inline Base64 response
    const rawRes = await fetch(apiUrl(cfg) + `?ref=${encodeURIComponent(cfg.branch || 'main')}`, {
      headers: { ...ghHeaders(cfg.token), Accept: 'application/vnd.github.raw+json' },
      cache: 'no-store'
    });
    if (!rawRes.ok) throw new Error(`GH_RAW_${rawRes.status}`);
    return { data: await rawRes.json(), sha: payload.sha };
  }
  const decoded = fromBase64Utf8(payload.content || '');
  return { data: JSON.parse(decoded), sha: payload.sha };
}

const HEALTH_KEYS = ['sleepBedtime', 'sleepWakeTime', 'sleepHours', 'bedOnTime', 'steps', 'restingHr', 'workoutMins', 'workoutTypes', 'healthSyncedAt'];
const MANUAL_KEYS = ['adventure', 'focusDone', 'sunlight', 'meditation', 'sonTime', 'guitar', 'audioChores', 'workoutDismissed', 'bedOnTimeManual', 'sleepHoursManual', 'sleepExcuse'];

// Extract genuine manual-edit timestamp (ignores Apps Script bumps where updatedAt === healthSyncedAt)
function getManualTs(log) {
  if (!log) return '';
  if (log.manualUpdatedAt) return log.manualUpdatedAt;
  if (log.updatedAt && log.updatedAt !== log.healthSyncedAt) return log.updatedAt;
  return '';
}

function getDocUserTs(doc, specificKey) {
  if (!doc) return '';
  if (specificKey && doc[specificKey]) return doc[specificKey];
  if (doc.updatedAt && doc.updatedAt !== doc.lastHealthSyncAt) return doc.updatedAt;
  return '';
}

function mergeStepsById(stepsA = [], stepsB = []) {
  const map = new Map();
  for (const s of [...stepsA, ...stepsB]) {
    if (!s || !s.id) continue;
    const prev = map.get(s.id);
    if (!prev || (s.updatedAt || s.completedAt || '') >= (prev.updatedAt || prev.completedAt || '')) {
      map.set(s.id, structuredClone(s));
    }
  }
  return Array.from(map.values());
}

function mergeGoalsById(goalsA = [], goalsB = []) {
  const map = new Map();
  const order = [];
  for (const g of [...goalsA, ...goalsB]) {
    if (!g || !g.id) continue;
    if (!map.has(g.id)) {
      order.push(g.id);
      map.set(g.id, structuredClone(g));
    } else {
      const prev = map.get(g.id);
      const gNewer = (g.updatedAt || '') >= (prev.updatedAt || '');
      const win = structuredClone(gNewer ? g : prev);
      const lose = gNewer ? prev : g;
      win.steps = mergeStepsById(lose.steps, win.steps);
      map.set(g.id, win);
    }
  }
  return order.map((id) => map.get(id));
}

function mergeHabitsById(habA = [], habB = []) {
  const map = new Map();
  const order = [];
  for (const h of [...habA, ...habB]) {
    if (!h || !h.id) continue;
    if (!map.has(h.id)) {
      order.push(h.id);
      map.set(h.id, structuredClone(h));
    } else {
      const prev = map.get(h.id);
      if ((h.updatedAt || '') >= (prev.updatedAt || '')) {
        map.set(h.id, structuredClone(h));
      }
    }
  }
  return order.map((id) => map.get(id));
}

// Extract chronological epoch ms from ISO createdAt OR legacy numeric id (e.g. u_1798829123456 / m_1798829123456)
export function coachMsgTimestamp(m) {
  if (!m) return 0;
  if (m.createdAt) {
    const parsed = Date.parse(m.createdAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  const match = String(m.id || '').match(/(\d{10,})/);
  if (match) return Number(match[1]);
  return 0;
}

function mergeCoachThreads(threadA = [], threadB = []) {
  const map = new Map();
  for (const m of [...threadA, ...threadB]) {
    if (!m || !m.id || String(m.id).startsWith('err_')) continue;
    const prev = map.get(m.id);
    if (!prev) {
      const cloned = structuredClone(m);
      if (!cloned.createdAt) {
        const ts = coachMsgTimestamp(cloned);
        if (ts > 0) cloned.createdAt = new Date(ts).toISOString();
      }
      map.set(m.id, cloned);
    } else {
      // Prefer resolved ('accepted'/'rejected') over 'pending', or newer updatedAt
      const preferM = (m.status !== 'pending' && prev.status === 'pending') || ((m.updatedAt || '') >= (prev.updatedAt || ''));
      if (preferM) {
        const cloned = structuredClone(m);
        if (!cloned.createdAt) {
          const ts = coachMsgTimestamp(cloned);
          if (ts > 0) cloned.createdAt = new Date(ts).toISOString();
        }
        map.set(m.id, cloned);
      }
    }
  }
  return Array.from(map.values())
    .sort((a, b) => {
      const diff = coachMsgTimestamp(a) - coachMsgTimestamp(b);
      if (diff !== 0) return diff;
      if (a.role !== b.role) return a.role === 'user' ? -1 : 1;
      return String(a.id || '').localeCompare(String(b.id || ''));
    })
    .slice(-16);
}

function mergeSingleDayLog(a, b, cutoff = '22:45') {
  if (!a) return structuredClone(b);
  if (!b) return structuredClone(a);

  const aManualTs = getManualTs(a);
  const bManualTs = getManualTs(b);
  const manualWin = bManualTs > aManualTs ? b : a;
  const manualLose = manualWin === b ? a : b;

  const out = structuredClone(manualWin);

  // Merge customHabits union with manualWin precedence
  out.customHabits = { ...(manualLose.customHabits || {}), ...(manualWin.customHabits || {}) };
  for (const mk of MANUAL_KEYS) {
    if (manualWin[mk] !== undefined) out[mk] = structuredClone(manualWin[mk]);
  }

  // Merge HEALTH_KEYS independently by healthSyncedAt
  const aHealthTs = a.healthSyncedAt || '';
  const bHealthTs = b.healthSyncedAt || '';
  const healthWin = bHealthTs > aHealthTs ? b : (aHealthTs > bHealthTs ? a : manualWin);
  const healthLose = healthWin === b ? a : b;

  for (const hk of HEALTH_KEYS) {
    if (healthWin[hk] !== undefined && healthWin[hk] !== null) {
      out[hk] = healthWin[hk];
    } else if (healthLose[hk] !== undefined && healthLose[hk] !== null) {
      out[hk] = healthLose[hk];
    }
  }

  // Respect manual sleep override if newer than healthSyncedAt; otherwise keep/re-derive bedOnTime from synced sleepBedtime
  const winSleepManual = out.sleepHoursManual || '';
  const winHealthTs = out.healthSyncedAt || '';
  if (winSleepManual && winSleepManual > winHealthTs) {
    if (manualWin.sleepHours != null) out.sleepHours = manualWin.sleepHours;
    if (manualWin.sleepBedtime) out.sleepBedtime = manualWin.sleepBedtime;
  }
  if (out.bedOnTimeManual && manualWin.bedOnTime !== undefined) {
    out.bedOnTime = Boolean(manualWin.bedOnTime);
  } else if (out.sleepBedtime) {
    const derived = isBedtimeOnTime(out.sleepBedtime, cutoff);
    if (derived !== null) out.bedOnTime = derived;
  }

  // Merge weightKg by newest weightUpdatedAt vs healthSyncedAt
  const aWtTs = a.weightUpdatedAt || (a.weightKg != null ? (a.healthSyncedAt || aManualTs) : '');
  const bWtTs = b.weightUpdatedAt || (b.weightKg != null ? (b.healthSyncedAt || bManualTs) : '');
  if (a.weightKg != null && b.weightKg != null) {
    out.weightKg = bWtTs > aWtTs ? b.weightKg : a.weightKg;
  } else {
    out.weightKg = a.weightKg ?? b.weightKg ?? null;
  }
  if (a.weightUpdatedAt || b.weightUpdatedAt) {
    out.weightUpdatedAt = (b.weightUpdatedAt || '') > (a.weightUpdatedAt || '') ? b.weightUpdatedAt : a.weightUpdatedAt;
  }

  // Resolve workout display label
  if (out.workoutDismissed) {
    out.workout = 'None';
  } else if ((!out.workout || out.workout === 'None') && (out.workoutTypes || Number(out.workoutMins) >= 15)) {
    out.workout = String(out.workoutTypes || 'Workout').trim();
  }

  out.manualUpdatedAt = aManualTs >= bManualTs ? aManualTs : bManualTs;
  out.updatedAt = [a.updatedAt || '', b.updatedAt || '', out.manualUpdatedAt, out.healthSyncedAt || ''].sort().pop() || '';
  return out;
}

// Per-entity conflict-free merge (safe across Phone + Laptop + 15-min Apps Script + Fresh Device Connect)
export function mergeData(local, remote) {
  if (!remote) return structuredClone(local);
  if (!local) return structuredClone(remote);

  // Guard P0-1: an uninitialized blank device NEVER overwrites an initialized document
  const localFresh = isUninitializedTemplate(local);
  const remoteFresh = isUninitializedTemplate(remote);
  if (localFresh && !remoteFresh) return structuredClone(remote);
  if (remoteFresh && !localFresh) return structuredClone(local);

  const localProfileTs = getDocUserTs(local, 'profileUpdatedAt');
  const remoteProfileTs = getDocUserTs(remote, 'profileUpdatedAt');
  const profileWin = localProfileTs >= remoteProfileTs ? local : remote;
  const profileLose = profileWin === local ? remote : local;

  const out = structuredClone(profileWin);
  out.profile = { ...(profileLose.profile || {}), ...(profileWin.profile || {}) };
  out.profileUpdatedAt = localProfileTs >= remoteProfileTs ? localProfileTs : remoteProfileTs;

  const cutoff = out.profile?.bedtimeCutoff || '22:45';

  // 1. Merge dailyLogs per valid YYYY-MM-DD key with field-ownership partitioning
  const allDates = new Set([
    ...Object.keys(remote.dailyLogs || {}).filter(isValidDateKey),
    ...Object.keys(local.dailyLogs || {}).filter(isValidDateKey)
  ]);
  const mergedLogs = {};
  for (const dk of Array.from(allDates).sort()) {
    mergedLogs[dk] = mergeSingleDayLog(remote.dailyLogs?.[dk], local.dailyLogs?.[dk], cutoff);
  }
  out.dailyLogs = mergedLogs;

  // 2. Merge goals & nested steps per ID (preserving tombstones & disjoint edits)
  out.goals = mergeGoalsById(remote.goals || [], local.goals || []);

  // 3. Merge habitDefs per ID
  out.habitDefs = mergeHabitsById(remote.habitDefs || [], local.habitDefs || []);

  // 4. Merge coachMemory by coachMemoryUpdatedAt
  const localMemTs = getDocUserTs(local, 'coachMemoryUpdatedAt');
  const remoteMemTs = getDocUserTs(remote, 'coachMemoryUpdatedAt');
  if (localMemTs || remoteMemTs) {
    out.coachMemory = structuredClone(localMemTs >= remoteMemTs ? (local.coachMemory || []) : (remote.coachMemory || []));
    out.coachMemoryUpdatedAt = localMemTs >= remoteMemTs ? localMemTs : remoteMemTs;
  } else {
    out.coachMemory = Array.from(new Set([...(remote.coachMemory || []), ...(local.coachMemory || [])])).slice(-8);
  }

  // 5. Merge active Coach chat thread across devices
  out.coachThread = mergeCoachThreads(remote.coachThread || [], local.coachThread || []);

  // 6. Merge reviews per cadence & period key using savedAt
  out.reviews = { weekly: {}, monthly: {}, quarterly: {} };
  for (const cad of ['weekly', 'monthly', 'quarterly']) {
    const keys = new Set([
      ...Object.keys(remote.reviews?.[cad] || {}),
      ...Object.keys(local.reviews?.[cad] || {})
    ]);
    for (const k of keys) {
      const ra = remote.reviews?.[cad]?.[k];
      const la = local.reviews?.[cad]?.[k];
      if (!ra) out.reviews[cad][k] = structuredClone(la);
      else if (!la) out.reviews[cad][k] = structuredClone(ra);
      else out.reviews[cad][k] = structuredClone((la.savedAt || la.updatedAt || '') >= (ra.savedAt || ra.updatedAt || '') ? la : ra);
    }
  }

  // 7. Merge archivedQuarters by quarter key
  const archMap = new Map();
  for (const aq of [...(remote.archivedQuarters || []), ...(local.archivedQuarters || [])]) {
    if (!aq || !aq.quarter) continue;
    const prev = archMap.get(aq.quarter);
    if (!prev || (aq.archivedAt || '') >= (prev.archivedAt || '')) {
      archMap.set(aq.quarter, structuredClone(aq));
    }
  }
  out.archivedQuarters = Array.from(archMap.values()).sort((a, b) => (b.archivedAt || '').localeCompare(a.archivedAt || ''));

  // Preserve newest lastHealthSyncAt heartbeat
  const lhs = [local.lastHealthSyncAt || '', remote.lastHealthSyncAt || ''].sort().pop();
  if (lhs) out.lastHealthSyncAt = lhs;

  out.updatedAt = new Date().toISOString();
  return out;
}

// Hard safety invariant: refuse automatic overwrite if any historical valid YYYY-MM-DD log key would be lost
export function assertNoHistoricalLogLoss(candidateData, remoteData) {
  if (!remoteData?.dailyLogs) return;
  const remoteDates = Object.keys(remoteData.dailyLogs).filter(isValidDateKey);
  const candidateSet = new Set(Object.keys(candidateData?.dailyLogs || {}).filter(isValidDateKey));
  for (const dk of remoteDates) {
    if (!candidateSet.has(dk)) {
      throw new Error(`DATA_LOSS_GUARD: candidate payload missing historical log ${dk}`);
    }
  }
}

export async function pushToGitHub(data, knownSha, cfg = loadGitHubConfig(), knownRemoteData = null) {
  if (!isGitHubConfigured(cfg)) throw new Error('NOT_CONFIGURED');
  if (knownRemoteData) assertNoHistoricalLogLoss(data, knownRemoteData);

  async function doPut(payloadData, sha) {
    const body = {
      message: `Superfocus sync ${new Date().toISOString().slice(0, 16)}`,
      content: toBase64Utf8(JSON.stringify(payloadData, null, 2) + '\n'),
      branch: cfg.branch || 'main'
    };
    if (sha) body.sha = sha;
    const res = await fetch(apiUrl(cfg), {
      method: 'PUT',
      headers: ghHeaders(cfg.token),
      body: JSON.stringify(body)
    });
    if (res.status === 401) throw new Error('AUTH_EXPIRED');
    if (res.status === 409 || res.status === 422) return { conflict: true, status: res.status };
    if (!res.ok) throw new Error(`GH_PUT_${res.status}`);
    const out = await res.json();
    return { conflict: false, sha: out.content?.sha, data: payloadData };
  }

  let attempt = await doPut(data, knownSha);
  if (!attempt.conflict) return { sha: attempt.sha, data: attempt.data, merged: false };

  const remote = await pullFromGitHub(cfg);
  const merged = mergeData(data, remote.data);
  assertNoHistoricalLogLoss(merged, remote.data);
  attempt = await doPut(merged, remote.sha);
  if (attempt.conflict) throw new Error('SYNC_CONFLICT_RETRY_FAILED');
  return { sha: attempt.sha, data: attempt.data, merged: true };
}

// ---------- Portable Exports (CSV + JSON backup) ----------
function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function buildDailyLogsCSV(data) {
  const cols = [
    'Date', 'PersonalFocus', 'FocusDone', 'Bed<=Cutoff', 'SleepBedtime', 'SleepWake', 'SleepHours',
    'AudioChores', 'Sunlight', 'Meditation', 'Workout', 'WorkoutMins',
    'SonTime', 'Guitar15m', 'WeightKg', 'Steps', 'RestingHR'
  ];
  const rows = [cols.join(',')];
  const dates = Object.keys(data?.dailyLogs || {}).filter(isValidDateKey).sort();
  for (const d of dates) {
    const l = data.dailyLogs[d];
    rows.push([
      d, l.adventure || '', l.focusDone ? 'Yes' : 'No',
      l.bedOnTime ? 'Yes' : 'No', l.sleepBedtime || '', l.sleepWakeTime || '', l.sleepHours ?? '',
      l.audioChores ? 'Yes' : 'No', l.sunlight ? 'Yes' : 'No', l.meditation ? 'Yes' : 'No',
      l.workoutTypes || l.workout || 'None', l.workoutMins ?? '',
      l.sonTime ? 'Yes' : 'No', l.guitar ? 'Yes' : 'No',
      l.weightKg ?? '', l.steps ?? '', l.restingHr ?? ''
    ].map(csvCell).join(','));
  }
  return rows.join('\n') + '\n';
}

export function triggerDownload(filename, content, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------- 1-Tap Clipboard Device Setup Bundle (never placed in URLs/history) ----------
export function encodeSetupCode({ gh = {}, ai = {}, theme = {} } = {}) {
  const payload = {
    v: 1,
    gh: {
      owner: String(gh.owner || '').trim(),
      repo: String(gh.repo || 'questos-2027-data').trim(),
      path: String(gh.path || 'data.json').trim(),
      branch: String(gh.branch || 'main').trim(),
      token: String(gh.token || '').trim()
    },
    ai: {
      provider: String(ai.provider || 'gemini').trim(),
      url: String(ai.url || '').trim(),
      model: String(ai.model || 'gemini-helium').trim(),
      apiKey: String(ai.apiKey || '').trim(),
      fallbackGroqKey: String(ai.fallbackGroqKey || '').trim()
    },
    theme: {
      palette: String(theme.palette || 'teal').trim(),
      mode: String(theme.mode || 'auto').trim()
    }
  };
  return 'SF1:' + toBase64Utf8(JSON.stringify(payload));
}

export function decodeSetupCode(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed.startsWith('SF1:')) throw new Error('INVALID_SETUP_CODE');
  let parsed;
  try {
    parsed = JSON.parse(fromBase64Utf8(trimmed.slice(4)));
  } catch {
    throw new Error('INVALID_SETUP_CODE');
  }
  if (!parsed || parsed.v !== 1 || typeof parsed.gh !== 'object') {
    throw new Error('INVALID_SETUP_CODE');
  }
  return parsed;
}

// ---------- Single-Flight Sync Mutex & Mutation Sequence Coordinator ----------
export function createSyncCoordinator(executeFn) {
  let mutationSeq = 0;
  let inFlight = null;
  let queuedOpts = null;

  function mergeOpts(prev, next) {
    if (!prev) return { pull: Boolean(next?.pull), push: Boolean(next?.push), toastEl: next?.toastEl || null };
    return {
      pull: Boolean(prev.pull || next?.pull),
      push: Boolean(prev.push || next?.push),
      toastEl: next?.toastEl || prev.toastEl || null
    };
  }

  return {
    bumpMutation() {
      mutationSeq += 1;
      return mutationSeq;
    },
    getMutationSeq() {
      return mutationSeq;
    },
    isBusy() {
      return Boolean(inFlight);
    },
    run(opts = {}) {
      if (inFlight) {
        queuedOpts = mergeOpts(queuedOpts, opts);
        return inFlight;
      }
      let currentOpts = mergeOpts(null, opts);
      inFlight = (async () => {
        let lastResult = false;
        try {
          while (currentOpts) {
            const runOpts = currentOpts;
            currentOpts = null;
            const seqSnapshot = mutationSeq;
            lastResult = await executeFn(runOpts, {
              seqSnapshot,
              hasMutatedSinceSnapshot: () => mutationSeq !== seqSnapshot
            });
            if (queuedOpts) {
              currentOpts = queuedOpts;
              queuedOpts = null;
            }
          }
          return lastResult;
        } finally {
          inFlight = null;
        }
      })();
      return inFlight;
    }
  };
}
