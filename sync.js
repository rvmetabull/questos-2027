// QuestOS 2027 — GitHub Contents API Sync (Optimistic Local-First + 409 Auto-Merge) + Export

const GH_CFG_KEY = 'questos_gh_config_v1';

export function loadGitHubConfig() {
  try {
    const raw = localStorage.getItem(GH_CFG_KEY);
    return raw ? JSON.parse(raw) : { owner: '', repo: 'questos-2027-data', path: 'data.json', branch: 'main', token: '' };
  } catch {
    return { owner: '', repo: 'questos-2027-data', path: 'data.json', branch: 'main', token: '' };
  }
}

export function saveGitHubConfig(cfg) {
  localStorage.setItem(GH_CFG_KEY, JSON.stringify(cfg));
}

export function isGitHubConfigured(cfg = loadGitHubConfig()) {
  return Boolean(cfg && cfg.owner?.trim() && cfg.repo?.trim() && cfg.token?.trim());
}

// UTF-8 safe Base64 helpers (handles →, ≥, ≤, – cleanly)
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
  const decoded = fromBase64Utf8(payload.content || '');
  return { data: JSON.parse(decoded), sha: payload.sha };
}

// Deterministic merge by date / id / week using updatedAt timestamps
export function mergeData(local, remote) {
  if (!remote) return local;
  if (!local) return remote;

  const localNewer = (local.updatedAt || '') >= (remote.updatedAt || '');
  const base = structuredClone(localNewer ? local : remote);
  const other = localNewer ? remote : local;

  // Merge dailyLogs by date (latest updatedAt wins, while preserving Health Connect telemetry from whichever side synced more recently)
  const HEALTH_KEYS = ['sleepBedtime', 'sleepWakeTime', 'sleepHours', 'steps', 'restingHr', 'workoutMins', 'workoutTypes', 'healthSyncedAt'];
  const mergedLogs = { ...(other.dailyLogs || {}), ...(base.dailyLogs || {}) };
  for (const date of Object.keys(other.dailyLogs || {})) {
    const a = base.dailyLogs?.[date];
    const b = other.dailyLogs[date];
    if (!a) {
      mergedLogs[date] = structuredClone(b);
    } else {
      const winner = structuredClone((b.updatedAt || '') > (a.updatedAt || '') ? b : a);
      const loser = (b.updatedAt || '') > (a.updatedAt || '') ? a : b;
      if ((loser.healthSyncedAt || '') > (winner.healthSyncedAt || '')) {
        for (const hk of HEALTH_KEYS) {
          if (loser[hk] !== undefined && loser[hk] !== null) winner[hk] = loser[hk];
        }
      }
      mergedLogs[date] = winner;
    }
  }
  base.dailyLogs = mergedLogs;

  // Merge inbox by id (latest updatedAt wins)
  const inboxMap = new Map();
  for (const item of [...(other.inbox || []), ...(base.inbox || [])]) {
    const prev = inboxMap.get(item.id);
    if (!prev || (item.updatedAt || '') >= (prev.updatedAt || '')) {
      inboxMap.set(item.id, structuredClone(item));
    }
  }
  base.inbox = Array.from(inboxMap.values()).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

  // Merge weeklyReviews by week key
  const mergedRev = { ...(other.weeklyReviews || {}), ...(base.weeklyReviews || {}) };
  for (const wk of Object.keys(other.weeklyReviews || {})) {
    const a = base.weeklyReviews?.[wk];
    const b = other.weeklyReviews[wk];
    if (!a || (b.updatedAt || '') > (a.updatedAt || '')) mergedRev[wk] = structuredClone(b);
  }
  base.weeklyReviews = mergedRev;

  base.updatedAt = new Date().toISOString();
  return base;
}

export async function pushToGitHub(data, knownSha, cfg = loadGitHubConfig()) {
  if (!isGitHubConfigured(cfg)) throw new Error('NOT_CONFIGURED');

  async function doPut(payloadData, sha) {
    const body = {
      message: `QuestOS sync ${new Date().toISOString().slice(0, 16)}`,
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

  // Automatic 409 Conflict resolution: pull remote, merge deterministically, retry once
  const remote = await pullFromGitHub(cfg);
  const merged = mergeData(data, remote.data);
  attempt = await doPut(merged, remote.sha);
  if (attempt.conflict) throw new Error('SYNC_CONFLICT_RETRY_FAILED');
  return { sha: attempt.sha, data: attempt.data, merged: true };
}

// ---------- Portable Exports (CSV for Google Sheets + JSON backup) ----------
function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function buildDailyLogsCSV(data) {
  const cols = [
    'Date', 'Adventure', 'Bed<=Cutoff', 'SleepBedtime', 'SleepWake', 'SleepHours',
    'AudioChores', 'Sunlight', 'Meditation', 'Workout', 'WorkoutMins',
    'DeepThinking', 'SonTime', 'Guitar15m', 'WeightKg', 'Steps', 'RestingHR',
    'YouTubeMins', 'SleepTrigger'
  ];
  const rows = [cols.join(',')];
  const dates = Object.keys(data.dailyLogs || {}).sort();
  for (const d of dates) {
    const l = data.dailyLogs[d];
    rows.push([
      d, l.adventure, l.bedOnTime ? 'Yes' : 'No', l.sleepBedtime || '', l.sleepWakeTime || '', l.sleepHours ?? '',
      l.audioChores ? 'Yes' : 'No', l.sunlight ? 'Yes' : 'No', l.meditation ? 'Yes' : 'No',
      l.workout || 'None', l.workoutMins ?? '', l.deepThink ? 'Yes' : 'No', l.sonTime ? 'Yes' : 'No',
      l.guitar ? 'Yes' : 'No', l.weightKg ?? '', l.steps ?? '', l.restingHr ?? '',
      l.ytMins ?? 0, l.sleepExcuse || ''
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
