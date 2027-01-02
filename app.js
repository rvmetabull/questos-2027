// Superfocus (internal: QuestOS 2027) — Clean 3-Tab Personal OS Controller
import { ICONS } from './icons.js';
import {
  CORE_GOAL_IDS,
  applyProposedAction,
  computeCompassGeometry,
  computeMetrics,
  computeQuarterWeeklyRollup,
  createDefaultData,
  dateKey,
  ensureDayLog,
  getDayLogView,
  getLatestKnownWeight,
  getProactiveRecommendation,
  getQuarterProgress,
  getRecentDateKeys,
  getWorkoutLabel,
  idbGet,
  idbSet,
  isBedtimeOnTime,
  isHabitDone,
  migrateData,
  nextMonoIso,
  parseDateKey,
  requestPersistence,
  rolloverToNextQuarter,
  setHabitDone
} from './store.js';
import {
  buildDailyLogsCSV,
  coachMsgTimestamp,
  createSyncCoordinator,
  decodeSetupCode,
  encodeSetupCode,
  isGitHubConfigured,
  loadGitHubConfig,
  mergeData,
  pullFromGitHub,
  pushToGitHub,
  saveGitHubConfig,
  triggerDownload
} from './sync.js';
import {
  AI_PRESETS,
  buildClipboardPrompt,
  compactCoachChat,
  fetchAvailableModels,
  getEndpointHostname,
  isAIConfigured,
  loadAIConfig,
  resetCircuitBreaker,
  runAISpeedTest,
  saveAIConfig,
  sendCoachTurn
} from './ai.js';

const THEME_KEY = 'questos_theme_v1';
const INSTALL_DISMISS_KEY = 'questos_install_dismissed_v1';

const PALETTES = [
  { id: 'teal', label: 'Teal', color: '#0F766E' },
  { id: 'cobalt', label: 'Blue', color: '#2563EB' },
  { id: 'sage', label: 'Green', color: '#166534' },
  { id: 'terracotta', label: 'Warm', color: '#C2410C' },
  { id: 'ink', label: 'Slate', color: '#27272A' }
];

// ---------- Runtime State ----------
let data = createDefaultData();
let syncMeta = { sha: null, dirty: false, lastSyncedAt: null };
let coachLocal = { messages: [] };

const ui = {
  tab: 'goals', // goals | today | coach
  selectedDate: dateKey(),
  expandedCompleted: {}, // { [goalId]: boolean }
  dismissedRecIds: {},
  settingsTab: 'general',
  syncState: 'local', // local | syncing | synced | offline | auth_error | error
  coachBusy: false,
  coachDraft: '',
  voiceError: '',
  listening: false
};

let pushDebounce = null;
let focusInputDebounce = null;
let lastAutoPullAt = 0;
let deferredInstallPrompt = null;
let recognition = null;
let waitingSwWorker = null;
let swReloading = false;
let coachAbortController = null;
let goalDeleteArmed = false;
let goalDeleteConfirmTimer = null;

// ---------- Helpers ----------
function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtShortDate(dk = dateKey()) {
  const dt = parseDateKey(dk);
  return dt.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}

function fmtCompletedDate(iso) {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return String(iso);
  return dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function fmtHeaderMeta() {
  const qp = getQuarterProgress(data);
  const qLabel = (data.profile?.quarter || '2027-Q1').split('-')[1] || 'Q1';
  return `${fmtShortDate(dateKey())} · ${qLabel} W${qp.weekNum}`;
}

function statusBadge(status) {
  if (status === 'yellow') return { label: 'Adjust', cls: 'st-yellow', dot: 'var(--warn)' };
  if (status === 'red') return { label: 'Off track', cls: 'st-red', dot: 'var(--err)' };
  return { label: 'On track', cls: 'st-green', dot: 'var(--ok)' };
}

function timeAgo(iso) {
  if (!iso) return 'never';
  const diffMins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (diffMins < 1) return 'just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  const hrs = Math.round(diffMins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

// ---------- Theme Management ----------
function loadThemePrefs() {
  try {
    return JSON.parse(localStorage.getItem(THEME_KEY) || '{}');
  } catch { return {}; }
}

function applyTheme(palette, mode) {
  const prefs = { palette: palette || 'teal', mode: mode || 'auto' };
  localStorage.setItem(THEME_KEY, JSON.stringify(prefs));
  const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  const resolved = prefs.mode === 'auto' ? (prefersDark ? 'dark' : 'light') : prefs.mode;

  document.documentElement.setAttribute('data-palette', prefs.palette);
  document.documentElement.setAttribute('data-mode', prefs.mode);
  document.documentElement.setAttribute('data-resolved-mode', resolved);

  const pal = PALETTES.find((p) => p.id === prefs.palette) || PALETTES[0];
  const meta = document.getElementById('meta-theme-color');
  if (meta) meta.setAttribute('content', resolved === 'dark' ? '#111418' : pal.color);
}

// ---------- Persistence, Coach Thread Sync & Single-Flight GitHub Mutex ----------
function syncDataCoachThreadFromLocal() {
  data.coachThread = (coachLocal.messages || [])
    .filter((m) => m && typeof m === 'object' && m.id && !String(m.id).startsWith('err_'))
    .slice(-16);
}

function hydrateCoachLocalFromData() {
  const remoteThread = Array.isArray(data.coachThread) ? data.coachThread : [];
  const remoteIds = new Set(remoteThread.filter((m) => m && m.id).map((m) => m.id));
  const byId = new Map();
  let addedLocalOnly = false;

  const ensureCreatedAt = (msg) => {
    const cloned = structuredClone(msg);
    if (!cloned.createdAt) {
      const ts = coachMsgTimestamp(cloned);
      if (ts > 0) cloned.createdAt = new Date(ts).toISOString();
    }
    return cloned;
  };

  for (const m of remoteThread) {
    if (m && m.id && !String(m.id).startsWith('err_')) byId.set(m.id, ensureCreatedAt(m));
  }
  for (const m of (coachLocal.messages || [])) {
    if (!m || !m.id || String(m.id).startsWith('err_')) continue;
    if (!remoteIds.has(m.id)) addedLocalOnly = true;
    const prev = byId.get(m.id);
    if (!prev || ((m.updatedAt || '') > (prev.updatedAt || '')) || (m.status !== 'pending' && prev.status === 'pending')) {
      byId.set(m.id, ensureCreatedAt(m));
    }
  }
  const merged = Array.from(byId.values())
    .sort((a, b) => {
      const diff = coachMsgTimestamp(a) - coachMsgTimestamp(b);
      if (diff !== 0) return diff;
      if (a.role !== b.role) return a.role === 'user' ? -1 : 1;
      return String(a.id || '').localeCompare(String(b.id || ''));
    })
    .slice(-16);
  // Drop stale err_ bubbles so transient network/503 errors never wedge into the chat history
  coachLocal.messages = merged;
  data.coachThread = merged;
  return addedLocalOnly;
}

async function persistLocal(markDirty = true) {
  if (markDirty) {
    data.updatedAt = nextMonoIso(data.updatedAt);
    syncCoordinator.bumpMutation();
    syncMeta.dirty = true;
  }
  await Promise.all([
    idbSet('appData', data),
    idbSet('syncMeta', syncMeta)
  ]);
  updateSyncIndicators();
  if (markDirty && isGitHubConfigured()) scheduleSyncPush();
}

async function persistCoachLocal(syncAcrossDevices = true) {
  // Never persist transient err_ bubbles into IndexedDB — keep them live-session-only
  const cleanMsgs = (coachLocal.messages || [])
    .filter((m) => m && m.id && !String(m.id).startsWith('err_'))
    .slice(-24);
  if (syncAcrossDevices) {
    data.coachThread = cleanMsgs.slice(-16);
    await Promise.all([idbSet('coachLocal', { messages: cleanMsgs }), persistLocal(true)]);
  } else {
    await idbSet('coachLocal', { messages: cleanMsgs });
  }
}

function isHealthSyncStale() {
  if (!data?.lastHealthSyncAt) return false;
  const ts = Date.parse(data.lastHealthSyncAt);
  return Number.isFinite(ts) && (Date.now() - ts) > 12 * 3600 * 1000;
}

function updateSyncIndicators() {
  const gearDot = document.getElementById('gear-alert-dot');
  const cardDot = document.getElementById('sync-status-dot');
  const cardTitle = document.getElementById('sync-status-title');
  const cardSub = document.getElementById('sync-status-sub');
  const healthSub = document.getElementById('health-sync-sub');
  const tokenWarn = document.getElementById('gh-token-warn');
  const cfg = loadGitHubConfig();

  let state = ui.syncState;
  if (!isGitHubConfigured(cfg)) state = 'local';
  else if (!navigator.onLine) state = 'offline';

  const healthStale = isHealthSyncStale();

  // Subtle dot on gear icon when there is a sync error, offline pending edits, or >12h Fitbit staleness
  if (gearDot) {
    const showAlert = state === 'auth_error' || state === 'error' || (state === 'offline' && syncMeta.dirty) || healthStale;
    gearDot.hidden = !showAlert;
    gearDot.style.background = (state === 'auth_error' || state === 'error') ? 'var(--err)' : 'var(--warn)';
  }

  if (tokenWarn) {
    tokenWarn.hidden = !String(cfg.token || '').trim().startsWith('ghp_');
  }

  if (healthSub) {
    if (data?.lastHealthSyncAt) {
      healthSub.hidden = false;
      healthSub.style.color = healthStale ? 'var(--warn)' : 'var(--muted)';
      healthSub.textContent = healthStale
        ? `⚠ Fitbit bridge last ran ${timeAgo(data.lastHealthSyncAt)} (>12h stale — check Apps Script trigger).`
        : `Fitbit bridge active · last health sync ${timeAgo(data.lastHealthSyncAt)}`;
    } else {
      healthSub.hidden = true;
    }
  }

  if (cardDot && cardTitle && cardSub) {
    if (state === 'local') {
      cardDot.style.background = 'var(--muted)';
      cardTitle.textContent = 'Local Only';
      cardSub.textContent = 'Connect your private GitHub data repo or paste a Setup Code to sync across devices.';
    } else if (state === 'offline') {
      cardDot.style.background = 'var(--warn)';
      cardTitle.textContent = syncMeta.dirty ? 'Offline · Changes queued' : 'Offline';
      cardSub.textContent = `${cfg.owner}/${cfg.repo} · Will sync when back online.`;
    } else if (state === 'syncing') {
      cardDot.style.background = 'var(--accent)';
      cardTitle.textContent = 'Syncing…';
      cardSub.textContent = `${cfg.owner}/${cfg.repo}`;
    } else if (state === 'auth_error') {
      cardDot.style.background = 'var(--err)';
      cardTitle.textContent = 'Token Expired (401)';
      cardSub.textContent = 'Update your Fine-Grained PAT below and tap Connect & Pull.';
    } else if (state === 'error') {
      cardDot.style.background = 'var(--err)';
      cardTitle.textContent = 'Sync Retry Needed';
      cardSub.textContent = 'Tap Sync Now to retry pushing to GitHub.';
    } else {
      cardDot.style.background = 'var(--ok)';
      cardTitle.textContent = 'Connected & Synced';
      cardSub.textContent = `${cfg.owner}/${cfg.repo} · Synced ${timeAgo(syncMeta.lastSyncedAt)}`;
    }
  }
}

function scheduleSyncPush() {
  clearTimeout(pushDebounce);
  pushDebounce = setTimeout(() => {
    syncWithGitHub({ push: true });
  }, 1500);
}

const syncCoordinator = createSyncCoordinator(async (runOpts, { hasMutatedSinceSnapshot }) => {
  const cfg = loadGitHubConfig();
  if (!isGitHubConfigured(cfg)) {
    ui.syncState = 'local';
    updateSyncIndicators();
    return false;
  }
  if (!navigator.onLine) {
    ui.syncState = 'offline';
    updateSyncIndicators();
    return false;
  }

  ui.syncState = 'syncing';
  updateSyncIndicators();

  let shouldPush = Boolean(runOpts.push);
  let knownRemoteData = null;
  let remoteMerged = false;

  try {
    if (runOpts.pull) {
      const remote = await pullFromGitHub(cfg);
      if (remote.data) {
        knownRemoteData = remote.data;
        data = migrateData(mergeData(data, remote.data));
        const migratedLocalMsgs = hydrateCoachLocalFromData();
        if (migratedLocalMsgs) shouldPush = true;
        syncMeta.sha = remote.sha;
        remoteMerged = true;
        await Promise.all([idbSet('appData', data), idbSet('syncMeta', syncMeta), idbSet('coachLocal', coachLocal)]);
      } else {
        shouldPush = true;
      }
    }

    if (shouldPush || syncMeta.dirty) {
      const res = await pushToGitHub(data, syncMeta.sha, cfg, knownRemoteData);
      data = migrateData(res.data);
      if (res.merged) {
        hydrateCoachLocalFromData();
        remoteMerged = true;
      }
      syncMeta.sha = res.sha;
      const mutatedDuringFlight = hasMutatedSinceSnapshot();
      syncMeta.dirty = mutatedDuringFlight;
      syncMeta.lastSyncedAt = new Date().toISOString();
      await Promise.all([idbSet('appData', data), idbSet('syncMeta', syncMeta), idbSet('coachLocal', coachLocal)]);
      if (mutatedDuringFlight) scheduleSyncPush();
    } else {
      syncMeta.lastSyncedAt = new Date().toISOString();
      await idbSet('syncMeta', syncMeta);
    }

    ui.syncState = 'synced';
    updateSyncIndicators();
    // Skip full DOM re-render on routine push-only syncs so active text inputs never flicker or wipe!
    if (remoteMerged) render();
    if (runOpts.toastEl) runOpts.toastEl.textContent = 'Synced with private GitHub repo.';
    return true;
  } catch (err) {
    if (err.message === 'AUTH_EXPIRED') {
      ui.syncState = 'auth_error';
      if (runOpts.toastEl) runOpts.toastEl.textContent = 'GitHub token expired (401). Paste a valid PAT.';
    } else {
      ui.syncState = 'error';
      if (runOpts.toastEl) runOpts.toastEl.textContent = `Sync error: ${err.message}`;
    }
    updateSyncIndicators();
    return false;
  }
});

function syncWithGitHub(opts = {}) {
  return syncCoordinator.run(opts);
}

// ---------- SVG Compass Trajectory Chart (W1..W13 Real Historical Rollup) ----------
function renderCompassSVG(qp, metrics, rollup = []) {
  const geo = computeCompassGeometry(qp, metrics, rollup);
  const { currPoint, points, historyPath, projectionPath, ticks, totalWeeks } = geo;

  return `
    <svg viewBox="0 0 280 98" class="compass-svg" role="img" aria-label="Quarter Compass trajectory: Week ${qp.weekNum} of ${totalWeeks}, score ${metrics.compassScore}%">
      <rect x="0" y="6"  width="280" height="25" rx="5" fill="var(--ok)"   fill-opacity="0.10" />
      <rect x="0" y="34" width="280" height="25" rx="5" fill="var(--warn)" fill-opacity="0.10" />
      <rect x="0" y="62" width="280" height="22" rx="5" fill="var(--err)"  fill-opacity="0.08" />

      <text x="6" y="19" font-size="10.5" fill="var(--ok)"   font-weight="600">On track</text>
      <text x="6" y="47" font-size="10.5" fill="var(--warn)" font-weight="600">Adjust</text>
      <text x="6" y="75" font-size="10.5" fill="var(--err)"  font-weight="600">Off track</text>

      <line x1="${currPoint.x}" y1="6" x2="${currPoint.x}" y2="84" stroke="var(--border)" stroke-dasharray="3 3" stroke-width="1.2" />

      <path d="${historyPath}" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linecap="round" />
      ${projectionPath ? `<path d="${projectionPath}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-dasharray="4 4" stroke-linecap="round" opacity="0.6" />` : ''}
      ${points.slice(0, -1).map((p) => `<circle cx="${p.x}" cy="${p.y}" r="2.6" fill="var(--accent)" opacity="0.55" />`).join('')}
      <circle cx="${currPoint.x}" cy="${currPoint.y}" r="4.2" fill="var(--accent)" />

      ${ticks.map((t) => `<text x="${t.x}" y="96" text-anchor="middle" font-size="10" fill="var(--muted)">${esc(t.label)}</text>`).join('')}
    </svg>
  `;
}

// ---------- TAB 1: GOALS (Home) ----------
function renderGoals() {
  const qp = getQuarterProgress(data);
  const m = computeMetrics(data);
  const rollup = computeQuarterWeeklyRollup(data);
  const overall = statusBadge(m.compassBand);
  const rec = getProactiveRecommendation(data, m);
  const showRec = rec && !ui.dismissedRecIds[rec.id];
  const cutoff = data.profile?.bedtimeCutoff || '22:45';
  const windDown = data.profile?.windDownTime || '22:15';
  const sleepTargetHrs = m.sleepTargetHours || 7.5;

  const activeGoals = (data.goals || []).filter((g) => !g.deletedAt);
  const goalCards = activeGoals.map((g) => {
    const steps = Array.isArray(g.steps) ? g.steps.filter((s) => !s.deletedAt) : [];
    const openSteps = steps.filter((s) => !s.done);
    const doneSteps = steps.filter((s) => s.done);
    const showCompleted = Boolean(ui.expandedCompleted[g.id]);

    // Derive live progress bar + summary per goal type
    let pct = 0;
    let barCls = '';
    let summaryHtml = '';
    let computedStatus = 'green';

    if (g.metric?.type === 'health_weight_workouts' || g.id === 'health') {
      const wkPct = Math.min(100, Math.round((m.workoutsWeek / m.wkTarget) * 100));
      pct = Math.max(m.weightPct, wkPct);
      barCls = 'ok';
      computedStatus = Math.max(m.workoutsWeek, m.workouts7d) >= Math.ceil(m.wkTarget / 2) ? 'green' : 'yellow';
      summaryHtml = `<span><strong>${m.latestWeight.toFixed(1)} → ${m.targetWeight.toFixed(1).replace(/\.0$/, '')} kg</strong> · ${m.workoutsWeek}/${m.wkTarget} workouts</span>`;
    } else if (g.metric?.type === 'sleep_consistency' || g.id === 'sleep') {
      const hrsPct = m.avgSleepHours7d !== null ? Math.min(100, Math.round((m.avgSleepHours7d / sleepTargetHrs) * 100)) : null;
      pct = m.sleepLogged ? (hrsPct !== null ? Math.round((m.sleepPct + hrsPct) / 2) : m.sleepPct) : (hrsPct ?? 0);
      const tgt = data.profile?.sleepTargetPct || 80;
      const hrsOk = m.avgSleepHours7d === null || m.avgSleepHours7d >= sleepTargetHrs - 0.3;
      computedStatus = (m.sleepLogged === 0 && m.avgSleepHours7d === null)
        ? 'yellow'
        : (m.sleepPct >= tgt && hrsOk ? 'green' : m.sleepPct >= 50 ? 'yellow' : 'red');
      barCls = computedStatus === 'green' ? 'ok' : computedStatus === 'yellow' ? 'warn' : 'err';
      const hrsPart = m.avgSleepHours7d !== null ? `<strong>${m.avgSleepHours7d.toFixed(1)}h avg</strong> (≥${sleepTargetHrs}h) · ` : '';
      const bedPart = m.sleepLogged ? `${m.sleepHits}/${m.sleepLogged} nights ≤${esc(cutoff)}` : `Wind-down ${esc(windDown)}`;
      summaryHtml = `<span class="muted">${hrsPart}${bedPart}</span>`;
    } else if (g.metric?.type === 'counter' || g.id === 'youtube') {
      const target = Math.max(1, Number(g.metric?.target) || 12);
      const currCount = Math.max(0, Number(g.metric?.current) || 0);
      pct = Math.min(100, Math.round((currCount / target) * 100));
      const expectedByNow = Math.floor((qp.dayNum / qp.totalDays) * target);
      computedStatus = currCount >= Math.max(0, expectedByNow - 1) ? 'green' : currCount >= Math.max(0, expectedByNow - 3) ? 'yellow' : 'red';
      summaryHtml = `
        <span class="row-gap">
          <span class="counter-pill tabular">
            <button type="button" class="counter-step-btn" data-counter-delta="${esc(g.id)}|-1" aria-label="Decrease ${esc(g.title)} count">−</button>
            <span>${currCount}/${target}</span>
            <button type="button" class="counter-step-btn" data-counter-delta="${esc(g.id)}|1" aria-label="Increase ${esc(g.title)} count">+</button>
          </span>
          <span class="muted">${esc(g.metric?.unit || 'episodes')}</span>
        </span>
      `;
    } else {
      pct = steps.length ? Math.round((doneSteps.length / steps.length) * 100) : 0;
      barCls = 'ok';
      computedStatus = steps.length > 0 && doneSteps.length === 0 && qp.dayNum > 45 ? 'yellow' : 'green';
      summaryHtml = `<span class="muted">${doneSteps.length} / ${steps.length || 0} steps completed</span>`;
    }

    const effectiveStatus = g.manualStatus ? (g.status || computedStatus) : computedStatus;
    const st = statusBadge(effectiveStatus);

    return `
      <section class="card">
        <div class="row-between" style="align-items:flex-start;">
          <div style="min-width:0;">
            <h2>${esc(g.title)}</h2>
            ${g.why ? `<p class="text-xs muted" style="margin-top:2px;">${esc(g.why)}</p>` : ''}
          </div>
          <div class="row-gap" style="flex-shrink:0;">
            <span class="pill ${st.cls}"><span class="dot" style="background:${st.dot};"></span>${st.label}</span>
            <button type="button" class="btn-ghost" data-edit-goal="${esc(g.id)}" aria-label="Edit ${esc(g.title)}">Edit</button>
          </div>
        </div>

        <div class="bar-track"><div class="bar-fill ${barCls}" style="width:${Math.max(4, pct)}%;"></div></div>

        <div class="row-between text-xs tabular">
          ${summaryHtml}
          <button type="button" class="btn-ghost" data-add-step="${esc(g.id)}">+ Add Step</button>
        </div>

        ${openSteps.length ? `
          <div class="pane-stack" style="gap:8px;">
            ${openSteps.map((s) => `
              <div class="step-row">
                <button type="button" class="step-check-btn" data-toggle-step="${esc(g.id)}|${esc(s.id)}" aria-label="Mark ${esc(s.title)} done">
                  <span class="step-circle" aria-hidden="true"></span>
                  <span style="min-width:0;">
                    <span>${esc(s.title)}</span>
                    ${s.targetWhen ? `<span class="text-xs muted"> · ${esc(s.targetWhen)}</span>` : ''}
                  </span>
                </button>
                <div class="row-gap" style="gap:4px;flex-shrink:0;">
                  <button type="button" class="pin-today-btn" data-pin-today="${esc(s.title)}" title="Set as Today's #1 Personal Focus">→ Today</button>
                  <button type="button" class="icon-mini-btn" data-edit-step="${esc(g.id)}|${esc(s.id)}" aria-label="Edit step ${esc(s.title)}" title="Edit or delete step">✎</button>
                </div>
              </div>
            `).join('')}
          </div>
        ` : ''}

        ${doneSteps.length ? `
          <div>
            <button type="button" class="btn-ghost" style="padding-left:0;color:var(--muted);" data-toggle-completed="${esc(g.id)}" aria-expanded="${showCompleted}">
              Completed (${doneSteps.length}) ${showCompleted ? '▴' : '▾'}
            </button>
            ${showCompleted ? `
              <div class="completed-list">
                ${doneSteps.map((s) => `
                  <div class="completed-row">
                    <button type="button" class="step-check-btn" style="color:var(--muted);text-decoration:line-through;font-size:0.75rem;" data-toggle-step="${esc(g.id)}|${esc(s.id)}" aria-label="Uncheck ${esc(s.title)}">
                      <span>✓ ${esc(s.title)}</span>
                    </button>
                    <span class="tabular" style="flex-shrink:0;">${esc(fmtCompletedDate(s.completedAt))}</span>
                  </div>
                `).join('')}
              </div>
            ` : ''}
          </div>
        ` : ''}
      </section>
    `;
  }).join('');

  return `
    <!-- 1. Q1 Compass + Mini 4-Tile Scorecard -->
    <section class="card">
      <div class="row-between">
        <div>
          <h2>${esc(data.profile?.quarter || '2027-Q1')} Compass</h2>
          <p class="text-xs muted tabular">${qp.startsInDays > 0 ? `Starts in ${qp.startsInDays}d` : `Day ${qp.dayNum} of ${qp.totalDays} · ${qp.daysLeft} days left`}</p>
        </div>
        <span class="pill ${overall.cls}"><span class="dot" style="background:${overall.dot};"></span>${overall.label}</span>
      </div>

      ${renderCompassSVG(qp, m, rollup)}

      <div class="tile-grid-2">
        <div class="kpi-tile">
          <div class="kpi-tile-label">Weight</div>
          <div class="kpi-tile-val">${m.latestWeight.toFixed(1)} kg</div>
          <div class="bar-track"><div class="bar-fill" style="width:${Math.max(5, m.weightPct)}%;"></div></div>
          <div class="kpi-tile-sub">Goal: ${m.targetWeight.toFixed(1).replace(/\.0$/, '')} kg</div>
        </div>
        <div class="kpi-tile">
          <div class="kpi-tile-label">Workouts</div>
          <div class="kpi-tile-val">${m.workoutsWeek} / ${m.wkTarget}</div>
          <div class="bar-track"><div class="bar-fill ok" style="width:${Math.max(5, Math.min(100, Math.round((m.workoutsWeek / m.wkTarget) * 100)))}%;"></div></div>
          <div class="kpi-tile-sub">7d rolling: ${m.workouts7d}/${m.wkTarget}</div>
        </div>
        <div class="kpi-tile">
          <div class="kpi-tile-label">Sleep (7d)</div>
          <div class="kpi-tile-val">${m.avgSleepHours7d !== null ? `${m.avgSleepHours7d.toFixed(1)}h` : (m.sleepLogged ? `${m.sleepPct}%` : '—')}</div>
          <div class="bar-track"><div class="bar-fill ${m.sleepPct >= (data.profile?.sleepTargetPct || 80) ? 'ok' : 'warn'}" style="width:${Math.max(5, m.sleepLogged ? m.sleepPct : (m.avgSleepHours7d ? Math.min(100, Math.round((m.avgSleepHours7d / sleepTargetHrs) * 100)) : 5))}%;"></div></div>
          <div class="kpi-tile-sub">${m.sleepLogged ? `${m.sleepHits}/${m.sleepLogged} ≤${esc(cutoff)}` : `Goal ≥${sleepTargetHrs}h · ≤${esc(cutoff)}`}</div>
        </div>
        <div class="kpi-tile">
          <div class="kpi-tile-label">YouTube</div>
          <div class="kpi-tile-val">${m.ytCompleted} / ${m.ytTarget}</div>
          <div class="bar-track"><div class="bar-fill" style="width:${Math.max(5, Math.min(100, Math.round((m.ytCompleted / m.ytTarget) * 100)))}%;"></div></div>
          <div class="kpi-tile-sub">Episodes ${esc((data.profile?.quarter || '2027-Q1').split('-')[1] || 'Q1')}</div>
        </div>
      </div>

      <button type="button" class="btn btn-sm btn-full" id="open-reviews-from-goals" style="background:var(--bg);color:var(--accent-fg);">
        Reviews &amp; Coach Memory
      </button>
    </section>

    <!-- 2. Proactive Recommendation Card -->
    ${showRec ? `
      <section class="card card-rec ${rec.tone === 'accent' ? 'accent' : ''}">
        <div class="row-between">
          <span class="section-eyebrow" style="color:${rec.tone === 'accent' ? 'var(--accent-fg)' : 'var(--warn)'};">Recommendation · ${esc(rec.tag)}</span>
          <button type="button" class="icon-mini-btn" data-dismiss-rec="${esc(rec.id)}" aria-label="Dismiss recommendation" title="Dismiss">✕</button>
        </div>
        <p class="text-xs" style="line-height:1.45;">${esc(rec.text)}</p>
        <div class="grid-2">
          <button type="button" class="btn btn-sm btn-pill btn-primary" data-apply-rec="${esc(rec.id)}">${esc(rec.applyLabel)}</button>
          <button type="button" class="btn btn-sm btn-pill" data-chat-rec="${esc(rec.text)}">Chat with Coach</button>
        </div>
      </section>
    ` : ''}

    <!-- 3. Personal Goals -->
    <div class="row-between" style="padding: 2px 2px 0;">
      <span class="section-eyebrow">Personal Goals</span>
      <button type="button" class="btn-ghost" id="btn-add-goal">+ Add Goal</button>
    </div>

    ${goalCards}
  `;
}

// ---------- TAB 2: TODAY ----------
function renderToday() {
  const days7 = getRecentDateKeys(7);
  if (!days7.includes(ui.selectedDate)) ui.selectedDate = dateKey();

  // Pure read-only view — never mutates data.dailyLogs during render!
  const log = getDayLogView(data, ui.selectedDate);
  const activeHabits = (data.habitDefs || []).filter((h) => h.active !== false);
  const doneCount = activeHabits.filter((h) => isHabitDone(log, h.id)).length;
  const totalCount = activeHabits.length;
  const habitPct = totalCount ? Math.round((doneCount / totalCount) * 100) : 0;

  const stepsVal = Number(log.steps) || 0;
  const workoutText = getWorkoutLabel(log);
  const weightVal = typeof log.weightKg === 'number' && log.weightKg > 20 ? log.weightKg : getLatestKnownWeight(data);
  const sleepPillText = log.sleepHours
    ? `${Number(log.sleepHours).toFixed(1)}h sleep`
    : (log.sleepBedtime ? `Bed ${log.sleepBedtime}` : 'Log sleep');
  const windDown = data.profile?.windDownTime || '22:15';
  const cutoff = data.profile?.bedtimeCutoff || '22:45';

  const lastNightHabits = activeHabits.filter((h) => h.id === 'bedOnTime');
  const dayHabits = activeHabits.filter((h) => h.id !== 'bedOnTime' && (h.group || 'Anytime') !== 'Evening');
  const eveningHabits = activeHabits.filter((h) => h.id !== 'bedOnTime' && h.group === 'Evening');
  const sections = [
    { title: 'Last Night (Auto-Synced)', items: lastNightHabits },
    { title: 'Morning & Anytime', items: dayHabits },
    { title: "Tonight's Wind-Down", items: eveningHabits }
  ];

  return `
    <!-- 1. 7-Day Horizontal Date Strip -->
    <div class="date-strip" role="group" aria-label="Last 7 days">
      ${days7.map((dk) => {
        const dt = parseDateKey(dk);
        const dow = ['S', 'M', 'T', 'W', 'T', 'F', 'S'][dt.getDay()];
        const dayLog = data.dailyLogs?.[dk];
        const hasAny = Boolean(dayLog && ((dayLog.steps || 0) > 0 || activeHabits.some((h) => isHabitDone(dayLog, h.id))));
        const active = dk === ui.selectedDate;
        return `
          <button type="button" class="day-pill ${active ? 'active' : ''}" data-select-date="${esc(dk)}" aria-pressed="${active}">
            <span class="day-pill-dow">${esc(dow)}</span>
            <span>${dt.getDate()}</span>
            <span class="day-pill-dot ${hasAny ? 'has-data' : ''}" aria-hidden="true"></span>
          </button>
        `;
      }).join('')}
    </div>

    <!-- 2. Compact Activity & Editable Sleep/Weight Vitals Strip -->
    <div class="activity-strip" style="flex-wrap:wrap;">
      <span><strong>${esc(stepsVal ? stepsVal.toLocaleString() : '0')}</strong> <span class="muted">steps</span></span>
      <span class="activity-sep" aria-hidden="true">·</span>
      <span><strong>${esc(workoutText === 'None' ? 'No workout' : workoutText)}</strong></span>
      <div class="row-gap" style="gap:6px;margin-left:auto;">
        <button type="button" class="vitals-pill accent" data-open-vitals="sleep" aria-label="Edit sleep hours and bedtime">${esc(sleepPillText)} ✎</button>
        <button type="button" class="vitals-pill" data-open-vitals="weight" aria-label="Edit morning weight">${esc(weightVal.toFixed(1))} kg ✎</button>
      </div>
    </div>

    <!-- 3. Editable Personal Focus -->
    <section class="card">
      <div class="row-between">
        <label for="today-focus-input" style="font-size:0.875rem;font-weight:700;">
          ${esc(ui.selectedDate === dateKey() ? "Today's #1 Personal Focus" : `${fmtShortDate(ui.selectedDate)} Focus`)}
        </label>
        <button type="button" id="toggle-focus-done" class="btn btn-sm btn-pill ${log.focusDone ? 'btn-ok' : ''}" aria-pressed="${Boolean(log.focusDone)}">
          ${log.focusDone ? '✓ Done' : 'Mark Done'}
        </button>
      </div>
      <input id="today-focus-input" class="input" type="text"
        placeholder="e.g. Record YouTube VO, 30m walk, guitar..."
        value="${esc(log.adventure || '')}" />
    </section>

    <!-- 4. ONE Unified Daily Habits Card (Last Night vs Day vs Tonight's Wind-Down) -->
    <section class="card">
      <div class="row-between">
        <div>
          <h2>Daily Habits</h2>
          <p class="text-xs muted tabular">${doneCount} of ${totalCount} completed</p>
        </div>
        <button type="button" class="btn-ghost" id="btn-manage-habits">+ Add / Edit</button>
      </div>

      <div class="bar-track"><div class="bar-fill ok" style="width:${Math.max(4, habitPct)}%;"></div></div>

      <div class="pane-stack" style="gap:12px;">
        ${sections.map((sec) => {
          if (!sec.items.length) return '';
          return `
            <div class="pane-stack" style="gap:6px;">
              <div class="section-eyebrow">${esc(sec.title)}</div>
              ${sec.items.map((h) => {
                const done = isHabitDone(log, h.id);
                let label = h.label;
                if (h.id === 'workout' && workoutText !== 'None') label = `Workout (${workoutText})`;
                if (h.id === 'audioChores') label = `Audio Chores (${windDown})`;
                if (h.id === 'bedOnTime') {
                  if (log.sleepHours || log.sleepBedtime) {
                    const parts = [];
                    if (log.sleepHours) parts.push(`Slept ${Number(log.sleepHours).toFixed(1)}h`);
                    if (log.sleepBedtime) parts.push(`Bed ${log.sleepBedtime}`);
                    label = `${parts.join(' · ')} (≤${cutoff})`;
                  } else {
                    label = `Bed ≤${cutoff} (auto-synced or tap)`;
                  }
                }
                return `
                  <button type="button" class="habit-row ${done ? 'checked' : ''}" data-toggle-habit="${esc(h.id)}" aria-pressed="${done}">
                    <span>${esc(label)}</span>
                    <span aria-hidden="true">${done ? ICONS.check : '○'}</span>
                  </button>
                `;
              }).join('')}
            </div>
          `;
        }).join('')}
      </div>
    </section>
  `;
}

// ---------- TAB 3: COACH (Decluttered) ----------
function renderCoach() {
  const aiReady = isAIConfigured();
  const todayLog = getDayLogView(data, dateKey());
  const m = computeMetrics(data);
  const steps = Number(todayLog.steps) || 0;
  const wk = getWorkoutLabel(todayLog);
  const hr = new Date().getHours();
  const isLateNight = hr < 5;
  const msgCount = (coachLocal.messages || []).length;
  const memCount = (data.coachMemory || []).length;
  const hasSpeech = typeof window !== 'undefined' && Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
  const currQ = (data.profile?.quarter || '2027-Q1').split('-')[1] || 'Q1';
  const nextQNum = currQ === 'Q4' ? 1 : (parseInt(currQ.replace('Q', ''), 10) || 1) + 1;
  const rolloverLabel = `${currQ} → Q${nextQNum} Rollover`;

  const pulseText = isLateNight
    ? `It's past midnight (${String(hr).padStart(2, '0')}:${String(new Date().getMinutes()).padStart(2, '0')}). Latest weight: ${m.latestWeight.toFixed(1)} kg · ${m.workoutsWeek}/${m.wkTarget} workouts this week. Wrap up and get to sleep, or dictate a quick update below.`
    : `${steps ? steps.toLocaleString() + ' steps' : '0 steps'}${wk !== 'None' ? ', ' + wk : ''}, ${m.latestWeight.toFixed(1)} kg, and ${m.habitsDoneToday}/${m.activeHabitCount} habits done today. Dictate an update or tap a review chip below.`;

  const ghConnected = isGitHubConfigured();

  return `
    <div class="coach-wrap">
      <div class="chat-stream" role="log" aria-live="polite" aria-label="Coach conversation">
        <!-- Cross-Device Continuity & Reviews/Memory Bar -->
        <div class="activity-strip">
          <span class="text-xs muted">${ghConnected ? '● Thread synced across devices' : '● Local thread (pair in ⚙)'}</span>
          <button type="button" class="btn-ghost" id="open-reviews-from-coach" style="padding:1px 6px;">Memory (${memCount}) &amp; Reviews</button>
        </div>

        <!-- Automatic Daily Pulse -->
        <div class="chat-bubble coach">
          <div class="row-between" style="margin-bottom:4px;">
            <span class="text-xs" style="font-weight:700;color:var(--accent-fg);">Daily Pulse · ${esc(fmtShortDate(dateKey()))}</span>
            ${m.avgSleepHours7d !== null ? `<span class="text-xs muted tabular">${m.avgSleepHours7d.toFixed(1)}h sleep avg</span>` : ''}
          </div>
          <p>${esc(pulseText)}</p>
        </div>

        ${(coachLocal.messages || []).map((msg) => `
          <div class="chat-bubble ${msg.role === 'user' ? 'user' : 'coach'}">
            ${msg.providerBadge ? `<div style="margin-bottom:5px;"><span class="pill st-accent">${esc(msg.providerBadge)}</span></div>` : ''}
            <p style="white-space:pre-wrap;">${esc(msg.text)}</p>
            ${msg.role !== 'user' && msg.latencyMs ? `<div class="chat-meta">${esc(msg.modelUsed || 'Coach')} · ${(msg.latencyMs / 1000).toFixed(1)}s</div>` : ''}
            ${msg.actions && msg.actions.length ? `
              <div class="diff-box">
                <div class="row-between text-xs">
                  <strong>Proposed Updates</strong>
                  <span style="color:var(--accent-fg);font-weight:600;">${msg.actions.length} change${msg.actions.length > 1 ? 's' : ''}</span>
                </div>
                ${msg.actions.map((a) => `
                  <label class="diff-item">
                    <input type="checkbox" data-act-msg="${esc(msg.id)}" data-act-id="${esc(a.id)}" ${a.checked ? 'checked' : ''} ${msg.status !== 'pending' ? 'disabled' : ''} />
                    <span>${esc(a.label)}</span>
                  </label>
                `).join('')}
                ${msg.status === 'pending' ? `
                  <div class="grid-2" style="margin-top:2px;">
                    <button type="button" class="btn btn-sm btn-pill btn-primary" data-accept-msg="${esc(msg.id)}">Accept</button>
                    <button type="button" class="btn btn-sm btn-pill" data-reject-msg="${esc(msg.id)}">Reject</button>
                  </div>
                ` : `
                  <div class="text-xs" style="font-weight:600;color:${msg.status === 'accepted' ? 'var(--ok)' : 'var(--muted)'};">
                    ${msg.status === 'accepted' ? '✓ Accepted & synced' : '× Rejected — no changes made'}
                  </div>
                `}
              </div>
            ` : ''}
          </div>
        `).join('')}

        ${ui.coachBusy ? `<div class="chat-bubble coach thinking">Coach is thinking…</div>` : ''}

        ${!aiReady ? `
          <div class="chat-bubble coach">
            <p class="text-xs muted">Add your free Google Gemini key in Settings (⚙ → AI Coach → default <strong>gemini-helium</strong>) to chat live, or copy your live context below.</p>
            <div class="row-gap" style="margin-top:8px;">
              <button type="button" class="btn btn-sm btn-pill btn-primary" id="coach-open-ai-settings">Configure Gemini</button>
              <button type="button" class="btn btn-sm btn-pill" id="coach-copy-prompt">${ICONS.copy}<span>Copy Context</span></button>
            </div>
          </div>
        ` : ''}
      </div>

      <!-- Docked Review Chips + Compact Button + Voice/Text Composer -->
      <div class="coach-composer-dock">
        ${ui.voiceError ? `<p class="text-xs" style="color:var(--err);" role="alert">${esc(ui.voiceError)}</p>` : ''}
        <div class="row-between" style="flex-wrap:wrap;gap:6px;">
          <div class="chip-row">
            <button type="button" class="chip" data-quick-review="weekly">Weekly</button>
            <button type="button" class="chip" data-quick-review="monthly">Monthly</button>
            <button type="button" class="chip" id="coach-open-rollover-btn">${esc(rolloverLabel)}</button>
          </div>
          ${msgCount > 0 ? `<button type="button" class="chip" id="btn-compact-chat" title="Summarize durable facts into Memory & reset thread" ${ui.coachBusy ? 'disabled' : ''}>${msgCount >= 10 ? 'Compact Now' : 'Compact'}</button>` : ''}
        </div>
        <form id="coach-form" class="composer-row">
          <button type="button" id="coach-mic-btn" class="mic-btn ${ui.listening ? 'listening' : ''}" aria-label="Voice input" aria-pressed="${Boolean(ui.listening)}" title="Dictate update" ${hasSpeech ? '' : 'hidden'}>
            ${ICONS.mic}
          </button>
          <label for="coach-input" class="sr-only">Message Coach</label>
          <input id="coach-input" class="input input-pill" type="text"
            value="${esc(ui.coachDraft || '')}"
            placeholder="${ui.coachBusy ? 'Thinking…' : 'Ask Coach or dictate an update...'}"
            ${ui.coachBusy ? 'readonly' : ''} />
          ${ui.coachBusy
            ? `<button type="button" id="coach-cancel-btn" class="btn btn-sm btn-pill btn-err">Cancel</button>`
            : `<button type="submit" class="btn btn-sm btn-pill btn-primary">Send</button>`}
        </form>
      </div>
    </div>
  `;
}

// ---------- Render Shell (Preserves Active Text Input Focus & Caret) ----------
function render() {
  const activeEl = document.activeElement;
  const preserveIds = new Set(['today-focus-input', 'coach-input']);
  const focusedSnapshot = activeEl && preserveIds.has(activeEl.id)
    ? {
        id: activeEl.id,
        value: activeEl.value,
        selStart: activeEl.selectionStart,
        selEnd: activeEl.selectionEnd
      }
    : null;

  const headerDate = document.getElementById('header-date');
  if (headerDate) headerDate.textContent = fmtHeaderMeta();

  const tabTitles = { goals: 'Goals', today: 'Today', coach: 'Coach' };
  document.title = `${tabTitles[ui.tab] || 'Goals'} | Superfocus`;

  const main = document.getElementById('app-main');
  if (ui.tab === 'goals') main.innerHTML = renderGoals();
  else if (ui.tab === 'today') main.innerHTML = renderToday();
  else main.innerHTML = renderCoach();

  document.querySelectorAll('.nav-pill-btn').forEach((btn) => {
    if (btn.dataset.tab === ui.tab) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });

  bindMainEvents();

  if (focusedSnapshot) {
    const nextEl = document.getElementById(focusedSnapshot.id);
    if (nextEl && !nextEl.disabled) {
      if (focusedSnapshot.id === 'today-focus-input' && focusInputDebounce) {
        nextEl.value = focusedSnapshot.value;
      }
      try {
        nextEl.focus({ preventScroll: true });
        if (typeof focusedSnapshot.selStart === 'number') {
          nextEl.setSelectionRange(focusedSnapshot.selStart, focusedSnapshot.selEnd ?? focusedSnapshot.selStart);
        }
      } catch {}
    }
  }
}

// ---------- Main Events ----------
function bindMainEvents() {
  const root = document.getElementById('app-main');

  // Goals events
  const addGoalBtn = root.querySelector('#btn-add-goal');
  if (addGoalBtn) addGoalBtn.addEventListener('click', () => openGoalDialog(null));

  const openRevGoalsBtn = root.querySelector('#open-reviews-from-goals');
  if (openRevGoalsBtn) openRevGoalsBtn.addEventListener('click', openReviewsDialog);

  root.querySelectorAll('[data-edit-goal]').forEach((btn) => {
    btn.addEventListener('click', () => openGoalDialog(btn.dataset.editGoal));
  });

  root.querySelectorAll('[data-add-step]').forEach((btn) => {
    btn.addEventListener('click', () => openStepDialog(btn.dataset.addStep, null));
  });

  root.querySelectorAll('[data-edit-step]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const [gid, sid] = btn.dataset.editStep.split('|');
      openStepDialog(gid, sid);
    });
  });

  root.querySelectorAll('[data-counter-delta]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const [gid, deltaStr] = btn.dataset.counterDelta.split('|');
      applyProposedAction(data, { type: 'adjust_goal_counter', goalId: gid, delta: Number(deltaStr) || 0 });
      await persistLocal(true);
      render();
    });
  });

  root.querySelectorAll('[data-toggle-step]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const [gid, sid] = btn.dataset.toggleStep.split('|');
      const g = (data.goals || []).find((x) => x.id === gid);
      const s = g?.steps?.find((x) => x.id === sid);
      if (!s) return;
      const now = nextMonoIso(s.updatedAt || g.updatedAt);
      s.done = !s.done;
      s.completedAt = s.done ? now : null;
      s.updatedAt = now;
      g.updatedAt = now;
      await persistLocal(true);
      render();
    });
  });

  root.querySelectorAll('[data-toggle-completed]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const gid = btn.dataset.toggleCompleted;
      ui.expandedCompleted[gid] = !ui.expandedCompleted[gid];
      render();
    });
  });

  root.querySelectorAll('[data-pin-today]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const log = ensureDayLog(data, dateKey());
      const now = nextMonoIso(log.manualUpdatedAt);
      log.adventure = btn.dataset.pinToday;
      log.focusDone = false;
      log.manualUpdatedAt = now;
      log.updatedAt = now;
      ui.selectedDate = dateKey();
      ui.tab = 'today';
      await persistLocal(true);
      render();
    });
  });

  root.querySelectorAll('[data-dismiss-rec]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ui.dismissedRecIds[btn.dataset.dismissRec] = true;
      render();
    });
  });

  root.querySelectorAll('[data-apply-rec]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const rec = getProactiveRecommendation(data);
      if (rec && rec.action) {
        applyProposedAction(data, rec.action);
        ui.dismissedRecIds[rec.id] = true;
        await persistLocal(true);
        render();
      }
    });
  });

  root.querySelectorAll('[data-chat-rec]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ui.coachDraft = `Help me address this: ${btn.dataset.chatRec}`;
      ui.tab = 'coach';
      render();
      const inp = document.getElementById('coach-input');
      if (inp) inp.focus();
    });
  });

  // Today events
  root.querySelectorAll('[data-select-date]').forEach((btn) => {
    btn.addEventListener('click', () => {
      flushPendingFocusInput();
      ui.selectedDate = btn.dataset.selectDate;
      render();
    });
  });

  root.querySelectorAll('[data-open-vitals]').forEach((btn) => {
    btn.addEventListener('click', () => openVitalsDialog(btn.dataset.openVitals));
  });

  const focusInput = root.querySelector('#today-focus-input');
  if (focusInput) {
    const targetDk = ui.selectedDate;
    focusInput.addEventListener('input', () => {
      const val = focusInput.value;
      clearTimeout(focusInputDebounce);
      focusInputDebounce = setTimeout(async () => {
        focusInputDebounce = null;
        const log = ensureDayLog(data, targetDk);
        const now = nextMonoIso(log.manualUpdatedAt);
        log.adventure = val.trim();
        log.manualUpdatedAt = now;
        log.updatedAt = now;
        await persistLocal(true);
      }, 400);
    });
  }

  const focusDoneBtn = root.querySelector('#toggle-focus-done');
  if (focusDoneBtn) {
    focusDoneBtn.addEventListener('click', async () => {
      flushPendingFocusInput();
      const log = ensureDayLog(data, ui.selectedDate);
      const now = nextMonoIso(log.manualUpdatedAt);
      log.focusDone = !log.focusDone;
      log.manualUpdatedAt = now;
      log.updatedAt = now;
      await persistLocal(true);
      render();
    });
  }

  root.querySelectorAll('[data-toggle-habit]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const hid = btn.dataset.toggleHabit;
      const log = ensureDayLog(data, ui.selectedDate);
      setHabitDone(log, hid, !isHabitDone(log, hid));
      log.updatedAt = new Date().toISOString();
      await persistLocal(true);
      render();
    });
  });

  const manageHabitsBtn = root.querySelector('#btn-manage-habits');
  if (manageHabitsBtn) manageHabitsBtn.addEventListener('click', openHabitDialog);

  // Coach events
  const openRevCoachBtn = root.querySelector('#open-reviews-from-coach');
  if (openRevCoachBtn) openRevCoachBtn.addEventListener('click', openReviewsDialog);

  const openRolloverCoachBtn = root.querySelector('#coach-open-rollover-btn');
  if (openRolloverCoachBtn) openRolloverCoachBtn.addEventListener('click', openQuarterDialog);

  const cancelCoachBtn = root.querySelector('#coach-cancel-btn');
  if (cancelCoachBtn) {
    cancelCoachBtn.addEventListener('click', () => {
      if (coachAbortController) coachAbortController.abort();
    });
  }

  const compactBtn = root.querySelector('#btn-compact-chat');
  if (compactBtn) {
    compactBtn.addEventListener('click', handleCompactChat);
  }

  const openAiSetBtn = root.querySelector('#coach-open-ai-settings');
  if (openAiSetBtn) openAiSetBtn.addEventListener('click', () => openSettingsDialog('ai'));

  const copyPromptBtn = root.querySelector('#coach-copy-prompt');
  if (copyPromptBtn) {
    copyPromptBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(buildClipboardPrompt(data, 'weekly'));
        copyPromptBtn.textContent = '✓ Copied';
      } catch {}
    });
  }

  root.querySelectorAll('[data-quick-review]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cad = btn.dataset.quickReview;
      const prompts = {
        weekly: 'Run my Weekly Review based on the last 7 days of Fitbit stats, sleep, habits, and goals. Highlight my top win, 1 system tweak, and propose saving the weekly review.',
        monthly: 'Run my Monthly Review across my weight trend, workout consistency, sleep, and completed goal steps. Suggest 1-2 adjustments for next month.',
        quarterly: `Review my ${data.profile?.quarter || '2027-Q1'} progress and help me decide which goals to carry forward, complete, or adjust for the next quarter.`
      };
      submitCoachMessage(prompts[cad] || prompts.weekly);
    });
  });

  const coachInput = root.querySelector('#coach-input');
  if (coachInput) {
    coachInput.addEventListener('input', () => {
      ui.coachDraft = coachInput.value;
    });
  }

  const coachForm = root.querySelector('#coach-form');
  if (coachForm) {
    coachForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const inp = root.querySelector('#coach-input');
      const txt = (inp ? inp.value : ui.coachDraft).trim();
      if (!txt || ui.coachBusy) return;
      ui.coachDraft = '';
      ui.voiceError = '';
      if (inp) inp.value = '';
      submitCoachMessage(txt);
    });
  }

  const micBtn = root.querySelector('#coach-mic-btn');
  if (micBtn) {
    micBtn.addEventListener('click', toggleVoiceInput);
  }

  root.querySelectorAll('[data-act-msg]').forEach((chk) => {
    chk.addEventListener('change', () => {
      const msg = coachLocal.messages.find((m) => m.id === chk.dataset.actMsg);
      const act = msg?.actions?.find((a) => a.id === chk.dataset.actId);
      if (act) act.checked = chk.checked;
    });
  });

  root.querySelectorAll('[data-accept-msg]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const msg = coachLocal.messages.find((m) => m.id === btn.dataset.acceptMsg);
      if (!msg || msg.status !== 'pending') return;
      const selected = (msg.actions || []).filter((a) => a.checked);
      for (const act of selected) applyProposedAction(data, act);
      msg.status = 'accepted';
      msg.updatedAt = new Date().toISOString();
      await persistCoachLocal(true);
      render();
    });
  });

  root.querySelectorAll('[data-reject-msg]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const msg = coachLocal.messages.find((m) => m.id === btn.dataset.rejectMsg);
      if (!msg || msg.status !== 'pending') return;
      msg.status = 'rejected';
      msg.updatedAt = new Date().toISOString();
      await persistCoachLocal(true);
      render();
    });
  });
}

function flushPendingFocusInput() {
  if (!focusInputDebounce) return;
  clearTimeout(focusInputDebounce);
  focusInputDebounce = null;
  const el = document.getElementById('today-focus-input');
  if (el) {
    const log = ensureDayLog(data, ui.selectedDate);
    const now = nextMonoIso(log.manualUpdatedAt);
    log.adventure = el.value.trim();
    log.manualUpdatedAt = now;
    log.updatedAt = now;
    persistLocal(true);
  }
}

async function submitCoachMessage(userText) {
  if (!isAIConfigured()) {
    openSettingsDialog('ai');
    return;
  }
  const nowIso = new Date().toISOString();
  // Clear any prior transient error bubbles when sending a new message
  coachLocal.messages = (coachLocal.messages || []).filter((m) => m && !String(m.id || '').startsWith('err_'));
  coachLocal.messages.push({ id: 'u_' + Date.now(), role: 'user', text: userText, createdAt: nowIso, updatedAt: nowIso });
  // Persist user message BEFORE network await so force-quit/offline never loses it
  await persistCoachLocal(true);

  ui.coachBusy = true;
  coachAbortController = new AbortController();
  render();
  const main = document.getElementById('app-main');
  main.scrollTop = main.scrollHeight;

  let hadRealReply = false;
  try {
    const reply = await sendCoachTurn(data, coachLocal.messages.slice(0, -1), userText, loadAIConfig(), {
      signal: coachAbortController.signal
    });
    const rIso = new Date().toISOString();
    coachLocal.messages.push({ ...reply, createdAt: reply.createdAt || rIso, updatedAt: rIso });
    hadRealReply = true;
  } catch (err) {
    if (err.message !== 'AI_CANCELLED') {
      const msgText =
        err.message === 'AI_AUTH_ERROR'
          ? 'API key rejected (400/401/403). Check your key in Settings → AI Coach and tap Load Models.'
          : err.message === 'AI_MODEL_NOT_FOUND'
            ? 'Model ID not found (404). Open Settings → AI Coach → tap Load Models to pick a live model.'
            : err.message === 'AI_RATE_LIMIT'
              ? 'Free-tier rate limit hit (429). Wait ~30s or paste an optional Groq Fallback Key in Settings → AI Coach.'
              : err.message === 'AI_TIMEOUT'
                ? 'Coach request timed out (45s). Retry or add a Groq Fallback Key in Settings → AI Coach.'
                : err.message.startsWith('AI_UPSTREAM_')
                  ? 'Google Gemini is temporarily overloaded (503). Tap Send again in a moment, or switch to gemini-3.5-flash-lite / add a Groq key in Settings → AI Coach.'
                  : `Coach error: ${err.message}`;
      coachLocal.messages.push({
        id: 'err_' + Date.now(),
        role: 'coach',
        text: msgText,
        actions: [],
        status: 'pending'
      });
    }
  } finally {
    coachAbortController = null;
    ui.coachBusy = false;
    await persistCoachLocal(hadRealReply);
    render();
    main.scrollTop = main.scrollHeight;
  }
}

async function handleCompactChat() {
  if (ui.coachBusy) return;
  const msgs = coachLocal.messages || [];
  if (!msgs.length) return;

  if (!isAIConfigured()) {
    coachLocal.messages = [];
    await persistCoachLocal(true);
    render();
    return;
  }

  ui.coachBusy = true;
  coachAbortController = new AbortController();
  render();
  try {
    const res = await compactCoachChat(data, msgs, loadAIConfig(), { signal: coachAbortController.signal });
    const nowIso = new Date().toISOString();
    data.coachMemory = res.bullets;
    data.coachMemoryUpdatedAt = nextMonoIso(data.coachMemoryUpdatedAt, nowIso);
    coachLocal.messages = [{
      id: 'cmp_' + Date.now(),
      role: 'coach',
      text: `✓ ${res.summary} Thread compacted — ${res.bullets.length} durable memory notes active.`,
      actions: [],
      status: 'pending',
      createdAt: nowIso,
      updatedAt: nowIso
    }];
    await persistCoachLocal(true);
  } catch (err) {
    if (err.message !== 'AI_CANCELLED') {
      // Non-destructive failure: preserve all existing chat messages & memory untouched!
      coachLocal.messages.push({
        id: 'err_' + Date.now(),
        role: 'coach',
        text: `Compaction skipped so no history was lost (${err.message}).`,
        actions: [],
        status: 'pending'
      });
      await persistCoachLocal(false);
    }
  } finally {
    coachAbortController = null;
    ui.coachBusy = false;
    render();
  }
}

function toggleVoiceInput() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    ui.voiceError = 'Voice dictation is not supported in this browser.';
    render();
    return;
  }
  if (ui.listening && recognition) {
    ui.listening = false;
    try { recognition.stop(); } catch {}
    render();
    return;
  }
  ui.voiceError = '';
  recognition = new SR();
  recognition.lang = 'en-US';
  recognition.interimResults = false;
  ui.listening = true;
  render();

  recognition.onresult = (ev) => {
    const transcript = (ev.results?.[0]?.[0]?.transcript || '').trim();
    ui.listening = false;
    if (transcript) {
      ui.coachDraft = ui.coachDraft ? `${ui.coachDraft.trim()} ${transcript}` : transcript;
    }
    render();
    const inp = document.getElementById('coach-input');
    if (inp) {
      inp.focus();
      const end = inp.value.length;
      try { inp.setSelectionRange(end, end); } catch {}
    }
  };

  recognition.onerror = (ev) => {
    ui.listening = false;
    if (ev?.error && ev.error !== 'aborted' && ev.error !== 'no-speech') {
      ui.voiceError = ev.error === 'not-allowed'
        ? 'Microphone permission blocked. Allow mic access in browser settings.'
        : `Voice error: ${ev.error}`;
    }
    render();
  };

  // CRITICAL (P0-5): onend ALWAYS fires right after onresult — never re-render and wipe #coach-input if onresult already settled!
  recognition.onend = () => {
    if (!ui.listening) return;
    ui.listening = false;
    render();
  };

  try {
    recognition.start();
  } catch (err) {
    ui.listening = false;
    ui.voiceError = `Could not start microphone: ${err.message || 'error'}`;
    render();
  }
}

// ---------- Dialogs ----------
function resetGoalDeleteConfirm() {
  goalDeleteArmed = false;
  clearTimeout(goalDeleteConfirmTimer);
  const delBtn = document.getElementById('g-delete-btn');
  if (delBtn) delBtn.textContent = 'Delete';
}

function openGoalDialog(goalId) {
  resetGoalDeleteConfirm();
  const dlg = document.getElementById('goal-dialog');
  const g = goalId ? (data.goals || []).find((x) => !x.deletedAt && x.id === goalId) : null;
  document.getElementById('goal-dlg-title').textContent = g ? 'Edit Goal' : 'Add Personal Goal';
  document.getElementById('g-id').value = g ? g.id : '';
  document.getElementById('g-title').value = g ? g.title : '';
  document.getElementById('g-why').value = g ? (g.why || '') : '';
  document.getElementById('g-category').value = g ? (g.category || 'personal') : 'personal';
  document.getElementById('g-status').value = g ? (g.status || 'green') : 'green';
  document.getElementById('g-target-num').value = g?.metric?.target || '';
  document.getElementById('g-target-unit').value = g?.metric?.unit || '';
  document.getElementById('g-delete-btn').hidden = !g || CORE_GOAL_IDS.includes(g.id);
  dlg.showModal();
}

function openStepDialog(goalId, stepId = null) {
  const dlg = document.getElementById('step-dialog');
  const g = (data.goals || []).find((x) => !x.deletedAt && x.id === goalId);
  const s = stepId ? g?.steps?.find((x) => !x.deletedAt && x.id === stepId) : null;
  document.getElementById('step-dlg-title').textContent = s
    ? `Edit Step · ${g?.title || 'Goal'}`
    : (g ? `Add Step · ${g.title}` : 'Add Goal Step');
  document.getElementById('st-goal-id').value = goalId;
  document.getElementById('st-step-id').value = s ? s.id : '';
  document.getElementById('st-title').value = s ? s.title : '';
  document.getElementById('st-when').value = s ? (s.targetWhen || '') : '';
  document.getElementById('st-delete-btn').hidden = !s;
  document.getElementById('st-submit-btn').textContent = s ? 'Save Changes' : 'Add Step';
  dlg.showModal();
}

function resetHabitEditForm() {
  document.getElementById('h-edit-id').value = '';
  document.getElementById('h-form-label').textContent = 'New Habit Name';
  document.getElementById('h-label').value = '';
  document.getElementById('h-group').value = 'Anytime';
  document.getElementById('h-group').disabled = false;
  document.getElementById('h-submit-btn').textContent = 'Add Habit';
  document.getElementById('h-cancel-edit-btn').hidden = true;
}

function openHabitDialog() {
  const dlg = document.getElementById('habit-dialog');
  const sel = document.getElementById('h-goal');
  const activeGoals = (data.goals || []).filter((g) => !g.deletedAt);
  sel.innerHTML = activeGoals.map((g) => `<option value="${esc(g.id)}">${esc(g.title)}</option>`).join('');
  resetHabitEditForm();
  renderHabitManageList();
  dlg.showModal();
}

function renderHabitManageList() {
  const list = document.getElementById('habit-manage-list');
  const archWrap = document.getElementById('habit-archived-wrap');
  const archList = document.getElementById('habit-archived-list');
  const all = data.habitDefs || [];
  const active = all.filter((h) => h.active !== false);
  const archived = all.filter((h) => h.active === false);

  list.innerHTML = active.map((h) => `
    <div class="step-row">
      <div style="min-width:0;">
        <div style="font-weight:600;">${esc(h.label)}</div>
        <div class="text-xs muted">${esc(h.id === 'bedOnTime' ? 'Last Night (Auto-Synced)' : (h.group || 'Anytime'))}${h.builtin ? ' · Built-in' : ''}</div>
      </div>
      <div class="row-gap" style="gap:4px;flex-shrink:0;">
        <button type="button" class="btn-ghost" data-edit-habit="${esc(h.id)}">Edit</button>
        <button type="button" class="btn-ghost" style="color:var(--err);" data-archive-habit="${esc(h.id)}">Archive</button>
      </div>
    </div>
  `).join('');

  archWrap.hidden = archived.length === 0;
  archList.innerHTML = archived.map((h) => `
    <div class="step-row">
      <div style="min-width:0;">
        <div style="font-weight:600;color:var(--muted);">${esc(h.label)}</div>
        <div class="text-xs muted">${esc(h.group || 'Anytime')}</div>
      </div>
      <button type="button" class="btn-ghost" data-restore-habit="${esc(h.id)}">Restore</button>
    </div>
  `).join('');

  list.querySelectorAll('[data-edit-habit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const h = (data.habitDefs || []).find((x) => x.id === btn.dataset.editHabit);
      if (!h) return;
      document.getElementById('h-edit-id').value = h.id;
      document.getElementById('h-form-label').textContent = `Edit Habit${h.builtin ? ' (ID locked)' : ''}`;
      document.getElementById('h-label').value = h.label;
      document.getElementById('h-group').value = h.group || 'Anytime';
      document.getElementById('h-group').disabled = h.id === 'bedOnTime';
      if (h.goalId) document.getElementById('h-goal').value = h.goalId;
      document.getElementById('h-submit-btn').textContent = 'Save Habit';
      document.getElementById('h-cancel-edit-btn').hidden = false;
      document.getElementById('h-label').focus();
    });
  });

  list.querySelectorAll('[data-archive-habit]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const h = (data.habitDefs || []).find((x) => x.id === btn.dataset.archiveHabit);
      if (h) {
        h.active = false;
        h.updatedAt = nextMonoIso(h.updatedAt);
      }
      await persistLocal(true);
      renderHabitManageList();
      render();
    });
  });

  archList.querySelectorAll('[data-restore-habit]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const h = (data.habitDefs || []).find((x) => x.id === btn.dataset.restoreHabit);
      if (h) {
        h.active = true;
        h.updatedAt = nextMonoIso(h.updatedAt);
      }
      await persistLocal(true);
      renderHabitManageList();
      render();
    });
  });
}

function openVitalsDialog(focusField = 'weight') {
  const dlg = document.getElementById('vitals-dialog');
  const log = getDayLogView(data, ui.selectedDate);
  document.getElementById('vitals-dlg-title').textContent = `Edit Sleep & Weight · ${fmtShortDate(ui.selectedDate)}`;
  document.getElementById('v-sleep-hrs').value = typeof log.sleepHours === 'number' ? log.sleepHours : '';
  document.getElementById('v-bedtime').value = log.sleepBedtime || '';
  const wt = typeof log.weightKg === 'number' && log.weightKg > 20 ? log.weightKg : getLatestKnownWeight(data);
  document.getElementById('v-weight').value = wt.toFixed(1);
  dlg.showModal();
  const targetInp = document.getElementById(focusField === 'sleep' ? 'v-sleep-hrs' : 'v-weight');
  if (targetInp) targetInp.focus();
}

function openReviewsDialog() {
  renderReviewsAndMemoryModal();
  document.getElementById('reviews-dialog').showModal();
}

function renderReviewsAndMemoryModal() {
  const memHeading = document.getElementById('coach-memory-heading');
  const memList = document.getElementById('coach-memory-list');
  const revList = document.getElementById('saved-reviews-list');
  const archWrap = document.getElementById('archived-quarters-wrap');
  const archList = document.getElementById('archived-quarters-list');

  const memories = Array.isArray(data.coachMemory) ? data.coachMemory : [];
  memHeading.textContent = `Coach Memory (${memories.length} / 8)`;
  memList.innerHTML = memories.length
    ? memories.map((m, idx) => `
        <div class="step-row">
          <span style="min-width:0;">• ${esc(m)}</span>
          <button type="button" class="icon-mini-btn" data-del-memory="${idx}" aria-label="Delete memory note">✕</button>
        </div>
      `).join('')
    : `<p class="text-xs muted">No durable memory notes yet. Add one below or tap Compact in Coach.</p>`;

  memList.querySelectorAll('[data-del-memory]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.delMemory);
      data.coachMemory = (data.coachMemory || []).filter((_, i) => i !== idx);
      data.coachMemoryUpdatedAt = nextMonoIso(data.coachMemoryUpdatedAt);
      await persistLocal(true);
      renderReviewsAndMemoryModal();
      render();
    });
  });

  // Collect saved reviews across weekly / monthly / quarterly newest first
  const entries = [];
  for (const cad of ['weekly', 'monthly', 'quarterly']) {
    const bucket = data.reviews?.[cad] || {};
    for (const [periodKey, val] of Object.entries(bucket)) {
      if (val && typeof val === 'object' && val.summary) {
        entries.push({ cad, periodKey, ...val });
      }
    }
  }
  entries.sort((a, b) => (b.savedAt || b.periodKey || '').localeCompare(a.savedAt || a.periodKey || ''));

  revList.innerHTML = entries.length
    ? entries.map((r) => `
        <div class="sync-status-card pane-stack" style="gap:4px;">
          <div class="row-between text-xs">
            <strong style="text-transform:capitalize;">${esc(r.cad)} · ${esc(r.periodKey)}</strong>
            <span class="muted">${esc(fmtCompletedDate(r.savedAt))}</span>
          </div>
          <p class="text-xs">${esc(r.summary)}</p>
          ${Array.isArray(r.wins) && r.wins.length ? `<div class="text-xs muted">Wins: ${esc(r.wins.join(' · '))}</div>` : ''}
          ${r.nextFocus ? `<div class="text-xs" style="color:var(--accent-fg);font-weight:600;">Next: ${esc(r.nextFocus)}</div>` : ''}
        </div>
      `).join('')
    : `<p class="text-xs muted">No saved reviews yet. Tap Weekly or Monthly in Coach and accept Save Review.</p>`;

  const archives = Array.isArray(data.archivedQuarters) ? data.archivedQuarters : [];
  archWrap.hidden = archives.length === 0;
  archList.innerHTML = archives.map((aq) => `
    <div class="sync-status-card pane-stack" style="gap:4px;">
      <div class="row-between text-xs">
        <strong>${esc(aq.quarter)}</strong>
        <span class="muted">${esc(fmtCompletedDate(aq.archivedAt))}</span>
      </div>
      <div class="text-xs muted tabular">
        End weight: ${esc(aq.summary?.endWeightKg ?? '—')} kg · Sleep: ${esc(aq.summary?.sleepPct ?? 0)}% · Completed steps: ${esc(aq.summary?.completedSteps?.length ?? 0)}
      </div>
    </div>
  `).join('');
}

function openQuarterDialog() {
  const dlg = document.getElementById('quarter-dialog');
  const currQ = data.profile?.quarter || '2027-Q1';
  const m = currQ.match(/^(\d{4})-Q([1-4])$/);
  const nextQ = m ? (Number(m[2]) < 4 ? `${m[1]}-Q${Number(m[2]) + 1}` : `${Number(m[1]) + 1}-Q1`) : '2027-Q2';
  document.getElementById('nq-label').value = nextQ;
  document.getElementById('nq-start').value = dateKey();
  document.getElementById('nq-weight').value = Math.max(50, Math.round(getLatestKnownWeight(data) - 5));

  const activeGoals = (data.goals || []).filter((g) => !g.deletedAt);
  const rows = document.getElementById('nq-goal-rows');
  rows.innerHTML = activeGoals.map((g) => {
    const isCore = CORE_GOAL_IDS.includes(g.id);
    return `
      <div class="step-row">
        <span style="font-weight:600;flex:1;min-width:0;">${esc(g.title)}</span>
        <select class="select" style="width:auto;min-block-size:34px;padding:4px 8px;font-size:0.75rem;" data-rollover-goal="${esc(g.id)}" ${isCore ? 'disabled' : ''}>
          <option value="carry" selected>${isCore ? 'Core (always carries)' : 'Roll forward'}</option>
          ${isCore ? '' : '<option value="complete">Completed</option><option value="archive">Pause / Drop</option>'}
        </select>
      </div>
    `;
  }).join('');
  dlg.showModal();
}

function openSettingsDialog(initialTab = 'general') {
  ui.settingsTab = initialTab;
  const dlg = document.getElementById('settings-dialog');
  document.getElementById('settings-toast').textContent = '';

  // Targets
  document.getElementById('t-start-wt').value = data.profile?.startWeightKg ?? getLatestKnownWeight(data);
  document.getElementById('t-target-wt').value = data.profile?.targetWeightKg ?? 80;
  document.getElementById('t-bedtime').value = data.profile?.bedtimeCutoff || '22:45';
  document.getElementById('t-winddown').value = data.profile?.windDownTime || '22:15';
  document.getElementById('t-sleep-hrs').value = data.profile?.sleepTargetHours ?? 7.5;
  document.getElementById('t-sleep-pct').value = data.profile?.sleepTargetPct ?? 80;
  document.getElementById('t-wk-target').value = data.profile?.workoutsPerWeekTarget ?? 5;

  // AI Coach
  const aiCfg = loadAIConfig();
  document.getElementById('ai-url').value = aiCfg.url || AI_PRESETS.gemini.url;
  document.getElementById('ai-model').value = aiCfg.model || AI_PRESETS.gemini.model;
  document.getElementById('ai-key').value = aiCfg.apiKey || '';
  document.getElementById('ai-groq-fallback-key').value = aiCfg.fallbackGroqKey || '';
  document.getElementById('ai-model-select').hidden = true;
  document.getElementById('ai-models-hint').textContent = 'Default: gemini-helium. Click Load Models to fetch live models for your key.';
  highlightAiPreset(aiCfg.provider || 'gemini');

  // GitHub Sync
  const ghCfg = loadGitHubConfig();
  document.getElementById('gh-owner').value = ghCfg.owner || '';
  document.getElementById('gh-repo').value = ghCfg.repo || 'questos-2027-data';
  document.getElementById('gh-token').value = ghCfg.token || '';

  renderPaletteAndModePickers();
  switchSettingsTab(initialTab);
  updateSyncIndicators();
  dlg.showModal();
}

function switchSettingsTab(tab) {
  ui.settingsTab = tab;
  document.getElementById('set-pane-general').hidden = tab !== 'general';
  document.getElementById('ai-settings-form').hidden = tab !== 'ai';
  document.getElementById('set-pane-sync').hidden = tab !== 'sync';
  document.querySelectorAll('[data-set-tab]').forEach((b) => {
    b.classList.toggle('btn-primary', b.dataset.setTab === tab);
  });
}

function renderPaletteAndModePickers() {
  const prefs = loadThemePrefs();
  const currPal = prefs.palette || 'teal';
  const currMode = prefs.mode || 'auto';

  const palWrap = document.getElementById('palette-picker');
  palWrap.innerHTML = PALETTES.map((p) => `
    <button type="button" class="chip ${p.id === currPal ? 'active' : ''}" data-pal-pick="${p.id}">
      <span class="palette-swatch" style="background:${p.color};"></span>
      <span>${p.label}</span>
    </button>
  `).join('');

  palWrap.querySelectorAll('[data-pal-pick]').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyTheme(btn.dataset.palPick, loadThemePrefs().mode || 'auto');
      renderPaletteAndModePickers();
    });
  });

  document.querySelectorAll('[data-mode-pick]').forEach((btn) => {
    btn.classList.toggle('btn-primary', btn.dataset.modePick === currMode);
  });
}

function highlightAiPreset(provider) {
  document.querySelectorAll('[data-ai-preset]').forEach((b) => {
    b.classList.toggle('btn-soft', b.dataset.aiPreset === provider);
  });
}

// ---------- Static Wiring & Safari Light-Dismiss Fallback ----------
function wireStaticControls() {
  document.getElementById('brand-logo').innerHTML = ICONS.logo;
  document.getElementById('ico-gear').innerHTML = ICONS.settings;
  document.querySelectorAll('.nav-ico').forEach((el) => {
    el.innerHTML = ICONS[el.dataset.ico] || '';
  });

  document.querySelectorAll('.nav-pill-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      flushPendingFocusInput();
      ui.tab = btn.dataset.tab;
      render();
      const main = document.getElementById('app-main');
      main.scrollTop = ui.tab === 'coach' ? main.scrollHeight : 0;
    });
  });

  // Hide floating pill nav ONLY while a real soft keyboard shrinks visualViewport (never gets stuck on Android Back-dismiss!)
  const coarseMQ = window.matchMedia && window.matchMedia('(pointer: coarse)');
  if (window.visualViewport) {
    let baseViewportH = Math.max(window.innerHeight, window.visualViewport.height);
    const syncKeyboardState = () => {
      if (!coarseMQ?.matches) {
        document.documentElement.classList.remove('keyboard-open');
        return;
      }
      const vvH = window.visualViewport.height;
      if (vvH > baseViewportH) baseViewportH = vvH;
      const a = document.activeElement;
      const inField = Boolean(a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA') && !a.closest('dialog'));
      const shrunk = (baseViewportH - vvH) > 150;
      document.documentElement.classList.toggle('keyboard-open', inField && shrunk);
    };
    window.visualViewport.addEventListener('resize', syncKeyboardState);
    document.addEventListener('focusout', () => setTimeout(syncKeyboardState, 80));
  }

  document.getElementById('open-settings-btn').addEventListener('click', () => openSettingsDialog('general'));

  document.querySelectorAll('[data-close-dlg]').forEach((btn) => {
    btn.addEventListener('click', () => document.getElementById(btn.dataset.closeDlg)?.close());
  });

  // Safari fallback for <dialog closedby="any"> light-dismiss (Modern Web Guidance)
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
      dialog.addEventListener('click', (event) => {
        if (event.target !== dialog) return;
        const rect = dialog.getBoundingClientRect();
        const inside =
          rect.top <= event.clientY &&
          event.clientY <= rect.top + rect.height &&
          rect.left <= event.clientX &&
          event.clientX <= rect.left + rect.width;
        if (!inside) dialog.close();
      });
    }
  }

  // Listen to OS light/dark changes when mode === 'auto'
  const darkMQ = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
  if (darkMQ && darkMQ.addEventListener) {
    darkMQ.addEventListener('change', () => {
      const prefs = loadThemePrefs();
      if ((prefs.mode || 'auto') === 'auto') applyTheme(prefs.palette || 'teal', 'auto');
    });
  }

  // Goal Form (with inline 2-tap delete confirmation & tombstone sync safety)
  document.getElementById('goal-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('g-id').value.trim();
    const title = document.getElementById('g-title').value.trim();
    if (!title) return;
    const why = document.getElementById('g-why').value.trim();
    const category = document.getElementById('g-category').value;
    const status = document.getElementById('g-status').value;
    const targetNum = parseInt(document.getElementById('g-target-num').value, 10);
    const targetUnit = document.getElementById('g-target-unit').value.trim();
    const now = nextMonoIso(data.updatedAt);

    const existing = id ? (data.goals || []).find((g) => !g.deletedAt && g.id === id) : null;
    if (existing) {
      existing.title = title;
      existing.why = why;
      existing.category = category;
      if (existing.status !== status) {
        existing.status = status;
        existing.manualStatus = true;
      }
      if (targetNum > 0) {
        existing.metric = {
          ...(existing.metric || {}),
          type: 'counter',
          current: existing.metric?.current || 0,
          target: targetNum,
          unit: targetUnit || 'items'
        };
      }
      existing.updatedAt = nextMonoIso(existing.updatedAt, now);
    } else {
      data.goals.push({
        id: 'g_' + Date.now().toString(36),
        title,
        why,
        category,
        status,
        manualStatus: false,
        quarter: data.profile?.quarter || '2027-Q1',
        metric: targetNum > 0 ? { type: 'counter', current: 0, target: targetNum, unit: targetUnit || 'items' } : { type: 'milestones' },
        steps: [],
        updatedAt: now
      });
    }
    document.getElementById('goal-dialog').close();
    await persistLocal(true);
    render();
  });

  document.getElementById('g-delete-btn').addEventListener('click', async () => {
    const id = document.getElementById('g-id').value.trim();
    if (!id || CORE_GOAL_IDS.includes(id)) return;
    const btn = document.getElementById('g-delete-btn');
    if (!goalDeleteArmed) {
      goalDeleteArmed = true;
      btn.textContent = 'Confirm Delete?';
      clearTimeout(goalDeleteConfirmTimer);
      goalDeleteConfirmTimer = setTimeout(resetGoalDeleteConfirm, 3500);
      return;
    }
    resetGoalDeleteConfirm();
    const g = (data.goals || []).find((x) => x.id === id);
    if (g) {
      const now = nextMonoIso(g.updatedAt);
      g.deletedAt = now;
      g.updatedAt = now;
    }
    document.getElementById('goal-dialog').close();
    await persistLocal(true);
    render();
  });

  // Step Form (Add + Edit + Delete)
  document.getElementById('step-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const gid = document.getElementById('st-goal-id').value;
    const sid = document.getElementById('st-step-id').value.trim();
    const title = document.getElementById('st-title').value.trim();
    const when = document.getElementById('st-when').value.trim();
    if (!title) return;

    if (sid) {
      const g = (data.goals || []).find((x) => !x.deletedAt && x.id === gid);
      const s = g?.steps?.find((x) => !x.deletedAt && x.id === sid);
      if (s && g) {
        const now = nextMonoIso(s.updatedAt || g.updatedAt);
        s.title = title;
        s.targetWhen = when;
        s.updatedAt = now;
        g.updatedAt = now;
      }
    } else {
      applyProposedAction(data, { type: 'add_goal_step', goalId: gid, title, targetWhen: when });
    }
    document.getElementById('step-dialog').close();
    await persistLocal(true);
    render();
  });

  document.getElementById('st-delete-btn').addEventListener('click', async () => {
    const gid = document.getElementById('st-goal-id').value;
    const sid = document.getElementById('st-step-id').value.trim();
    const g = (data.goals || []).find((x) => !x.deletedAt && x.id === gid);
    const s = g?.steps?.find((x) => !x.deletedAt && x.id === sid);
    if (s && g) {
      const now = nextMonoIso(s.updatedAt || g.updatedAt);
      s.deletedAt = now;
      s.updatedAt = now;
      g.updatedAt = now;
      document.getElementById('step-dialog').close();
      await persistLocal(true);
      render();
    }
  });

  // Habit Form (Add + Edit with built-in ID lock)
  document.getElementById('h-cancel-edit-btn').addEventListener('click', resetHabitEditForm);

  document.getElementById('habit-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const editId = document.getElementById('h-edit-id').value.trim();
    const label = document.getElementById('h-label').value.trim();
    if (!label) return;
    if (editId) {
      const h = (data.habitDefs || []).find((x) => x.id === editId);
      if (h) {
        h.label = label;
        if (h.id !== 'bedOnTime') h.group = document.getElementById('h-group').value;
        h.goalId = document.getElementById('h-goal').value;
        h.active = true;
        h.updatedAt = nextMonoIso(h.updatedAt);
      }
      resetHabitEditForm();
    } else {
      applyProposedAction(data, {
        type: 'add_habit',
        habitLabel: label,
        group: document.getElementById('h-group').value,
        goalId: document.getElementById('h-goal').value
      });
      document.getElementById('h-label').value = '';
    }
    await persistLocal(true);
    renderHabitManageList();
    render();
  });

  // Native Vitals Form (Sleep Duration + Bedtime + Morning Weight)
  document.getElementById('vitals-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const log = ensureDayLog(data, ui.selectedDate);
    const now = nextMonoIso(log.manualUpdatedAt);
    const shRaw = parseFloat(document.getElementById('v-sleep-hrs').value);
    const bedRaw = document.getElementById('v-bedtime').value.trim();
    const wtRaw = parseFloat(document.getElementById('v-weight').value);

    if (Number.isFinite(shRaw) && shRaw >= 0.5 && shRaw <= 20) {
      log.sleepHours = Math.round(shRaw * 10) / 10;
      log.sleepHoursManual = now;
    }
    if (/^\d{2}:\d{2}$/.test(bedRaw)) {
      log.sleepBedtime = bedRaw;
      log.sleepHoursManual = now;
      const derived = isBedtimeOnTime(bedRaw, data.profile?.bedtimeCutoff || '22:45');
      if (derived !== null) {
        log.bedOnTime = derived;
        delete log.bedOnTimeManual;
      }
    }
    if (Number.isFinite(wtRaw) && wtRaw >= 25 && wtRaw <= 300) {
      log.weightKg = Math.round(wtRaw * 10) / 10;
      log.weightUpdatedAt = now;
    }
    log.manualUpdatedAt = now;
    log.updatedAt = now;
    document.getElementById('vitals-dialog').close();
    await persistLocal(true);
    render();
  });

  // Copy Context for AGY buttons (inside Reviews & Memory drawer — Weekly / Monthly / Quarterly)
  document.querySelectorAll('[data-copy-agy]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const cad = btn.dataset.copyAgy || 'weekly';
      const promptText = buildClipboardPrompt(data, cad);
      const statusEl = document.getElementById('copy-agy-status');
      try {
        await navigator.clipboard.writeText(promptText);
        if (statusEl) statusEl.textContent = `✓ Copied ${cad} review context — paste into AGY!`;
      } catch {
        // Fallback for non-HTTPS/blocked clipboard API
        const ta = document.createElement('textarea');
        ta.value = promptText;
        ta.className = 'sr-only';
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); } catch {}
        ta.remove();
        if (statusEl) statusEl.textContent = `✓ Ready (${cad} context, ${Math.round(promptText.length / 1024 * 10) / 10} KB) — paste into AGY!`;
      }
    });
  });

  // Coach Memory Manual Add Form (inside Reviews & Memory Drawer)
  document.getElementById('memory-add-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const inp = document.getElementById('memory-add-input');
    const note = inp.value.trim();
    if (!note) return;
    applyProposedAction(data, { type: 'update_memory', note });
    inp.value = '';
    await persistLocal(true);
    renderReviewsAndMemoryModal();
    render();
  });

  // Quarter Rollover Form
  document.getElementById('open-rollover-btn').addEventListener('click', () => {
    document.getElementById('settings-dialog').close();
    openQuarterDialog();
  });

  document.getElementById('quarter-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const goalActions = {};
    document.querySelectorAll('[data-rollover-goal]').forEach((sel) => {
      goalActions[sel.dataset.rolloverGoal] = sel.value;
    });
    rolloverToNextQuarter(data, {
      quarter: document.getElementById('nq-label').value.trim(),
      quarterStart: document.getElementById('nq-start').value,
      targetWeightKg: parseFloat(document.getElementById('nq-weight').value),
      goalActions
    });
    document.getElementById('quarter-dialog').close();
    await persistLocal(true);
    render();
  });

  // Settings Tabs & Mode
  document.querySelectorAll('[data-set-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchSettingsTab(btn.dataset.setTab));
  });

  document.querySelectorAll('[data-mode-pick]').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyTheme(loadThemePrefs().palette || 'teal', btn.dataset.modePick);
      renderPaletteAndModePickers();
    });
  });

  // Targets Form
  document.getElementById('targets-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    applyProposedAction(data, {
      type: 'update_profile',
      patch: {
        startWeightKg: parseFloat(document.getElementById('t-start-wt').value) || data.profile.startWeightKg,
        targetWeightKg: parseFloat(document.getElementById('t-target-wt').value) || data.profile.targetWeightKg,
        bedtimeCutoff: document.getElementById('t-bedtime').value || '22:45',
        windDownTime: document.getElementById('t-winddown').value || '22:15',
        sleepTargetHours: parseFloat(document.getElementById('t-sleep-hrs').value) || 7.5,
        sleepTargetPct: parseInt(document.getElementById('t-sleep-pct').value, 10) || 80,
        workoutsPerWeekTarget: parseInt(document.getElementById('t-wk-target').value, 10) || 5
      }
    });
    await persistLocal(true);
    render();
    document.getElementById('settings-toast').textContent = 'Targets saved.';
  });

  // AI Coach Settings + Hostname-Safe Key Clearing + Live Load Models + Optional Groq Fallback
  document.querySelectorAll('[data-ai-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = AI_PRESETS[btn.dataset.aiPreset];
      if (!p) return;
      const prevHost = getEndpointHostname(document.getElementById('ai-url').value);
      const nextHost = getEndpointHostname(p.url);
      const saved = loadAIConfig();
      document.getElementById('ai-url').value = p.url;
      document.getElementById('ai-model').value = p.model;
      if (prevHost && nextHost && prevHost !== nextHost) {
        document.getElementById('ai-key').value = getEndpointHostname(saved.url) === nextHost ? (saved.apiKey || '') : '';
      }
      document.getElementById('ai-model-select').hidden = true;
      highlightAiPreset(btn.dataset.aiPreset);
    });
  });

  document.getElementById('load-models-btn').addEventListener('click', async () => {
    const hint = document.getElementById('ai-models-hint');
    const select = document.getElementById('ai-model-select');
    const modelInput = document.getElementById('ai-model');
    const activePresetBtn = document.querySelector('[data-ai-preset].btn-soft');
    const provider = activePresetBtn ? activePresetBtn.dataset.aiPreset : 'gemini';
    const tempCfg = {
      provider,
      url: document.getElementById('ai-url').value.trim(),
      apiKey: document.getElementById('ai-key').value.trim()
    };

    hint.textContent = 'Loading models…';
    try {
      const models = await fetchAvailableModels(tempCfg);
      if (!models.length) {
        hint.textContent = 'No compatible text models returned for this key.';
        return;
      }
      select.innerHTML = models.map((m) => `<option value="${esc(m.id)}">${esc(m.label)}</option>`).join('');
      const curr = modelInput.value.trim();
      if (models.some((m) => m.id === curr)) select.value = curr;
      else modelInput.value = models[0].id;
      select.hidden = false;
      hint.textContent = `Loaded ${models.length} live models. Pick one above or edit manually.`;
    } catch (err) {
      hint.textContent = err.message === 'ENTER_API_KEY_FIRST'
        ? 'Paste your API key above first, then click Load Models.'
        : err.message === 'AI_AUTH_ERROR'
          ? 'API key rejected (400/401/403). Double-check the key matches the Endpoint URL.'
          : `Could not load models: ${err.message}`;
    }
  });

  document.getElementById('ai-model-select').addEventListener('change', (e) => {
    const chosen = e.target.value;
    document.getElementById('ai-model').value = chosen;
    const activePresetBtn = document.querySelector('[data-ai-preset].btn-soft');
    saveAIConfig({
      provider: activePresetBtn ? activePresetBtn.dataset.aiPreset : 'gemini',
      url: document.getElementById('ai-url').value.trim(),
      model: chosen,
      apiKey: document.getElementById('ai-key').value.trim(),
      fallbackGroqKey: document.getElementById('ai-groq-fallback-key').value.trim()
    });
    resetCircuitBreaker();
    document.getElementById('ai-models-hint').textContent = `Switched & saved model: ${chosen}.`;
  });

  document.getElementById('ai-speed-test-btn').addEventListener('click', async () => {
    const hint = document.getElementById('ai-models-hint');
    const activePresetBtn = document.querySelector('[data-ai-preset].btn-soft');
    const tempCfg = {
      provider: activePresetBtn ? activePresetBtn.dataset.aiPreset : 'gemini',
      url: document.getElementById('ai-url').value.trim(),
      model: document.getElementById('ai-model').value.trim(),
      apiKey: document.getElementById('ai-key').value.trim(),
      fallbackGroqKey: document.getElementById('ai-groq-fallback-key').value.trim()
    };
    hint.textContent = 'Running live speed test…';
    try {
      const results = await runAISpeedTest(tempCfg);
      hint.textContent = results
        .map((r) => (r.ok ? `${r.label}: ${(r.ms / 1000).toFixed(1)}s ✓` : `${r.label}: ${r.error} (${(r.ms / 1000).toFixed(1)}s)`))
        .join(' · ');
    } catch (err) {
      hint.textContent = err.message === 'ENTER_API_KEY_FIRST'
        ? 'Paste your API key above first.'
        : `Speed test error: ${err.message}`;
    }
  });

  document.getElementById('ai-settings-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const activePresetBtn = document.querySelector('[data-ai-preset].btn-soft');
    saveAIConfig({
      provider: activePresetBtn ? activePresetBtn.dataset.aiPreset : 'gemini',
      url: document.getElementById('ai-url').value.trim(),
      model: document.getElementById('ai-model').value.trim(),
      apiKey: document.getElementById('ai-key').value.trim(),
      fallbackGroqKey: document.getElementById('ai-groq-fallback-key').value.trim()
    });
    resetCircuitBreaker();
    document.getElementById('settings-toast').textContent = 'AI Coach & fallback settings saved on this device.';
    render();
  });

  // GitHub Sync Settings + 1-Tap Device Setup Code (Mac 1 <-> Mac 2 <-> Phone)
  document.getElementById('gh-settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    saveGitHubConfig({
      owner: document.getElementById('gh-owner').value.trim(),
      repo: document.getElementById('gh-repo').value.trim(),
      path: 'data.json',
      branch: 'main',
      token: document.getElementById('gh-token').value.trim()
    });
    updateSyncIndicators();
    await syncWithGitHub({ pull: true, push: syncMeta.dirty, toastEl: document.getElementById('settings-toast') });
  });

  document.getElementById('gh-push-now-btn').addEventListener('click', async () => {
    await syncWithGitHub({ pull: true, push: true, toastEl: document.getElementById('settings-toast') });
  });

  async function applyDecodedSetup(rawCode) {
    const toast = document.getElementById('settings-toast');
    try {
      const bundle = decodeSetupCode(rawCode);
      if (bundle.gh?.owner && bundle.gh?.repo && bundle.gh?.token) {
        saveGitHubConfig(bundle.gh);
        document.getElementById('gh-owner').value = bundle.gh.owner;
        document.getElementById('gh-repo').value = bundle.gh.repo;
        document.getElementById('gh-token').value = bundle.gh.token;
      }
      if (bundle.ai?.apiKey || bundle.ai?.url) {
        saveAIConfig({ ...loadAIConfig(), ...bundle.ai });
      }
      if (bundle.theme?.palette) {
        applyTheme(bundle.theme.palette, bundle.theme.mode || 'auto');
      }
      document.getElementById('setup-paste-row').hidden = true;
      document.getElementById('setup-code-input').value = '';
      toast.textContent = 'Device paired! Pulling synced data & Coach chat…';
      await syncWithGitHub({ pull: true, push: syncMeta.dirty, toastEl: toast });
      render();
    } catch {
      toast.textContent = 'Invalid setup code. Use Copy Setup Code from your first device.';
    }
  }

  document.getElementById('copy-setup-code-btn').addEventListener('click', async () => {
    const toast = document.getElementById('settings-toast');
    const code = encodeSetupCode({
      gh: loadGitHubConfig(),
      ai: loadAIConfig(),
      theme: loadThemePrefs()
    });
    try {
      await navigator.clipboard.writeText(code);
      toast.textContent = 'Setup code copied! On Mac #2 or Phone, open ⚙ → Sync → Paste Setup Code.';
    } catch {
      const row = document.getElementById('setup-paste-row');
      const inp = document.getElementById('setup-code-input');
      row.hidden = false;
      inp.type = 'text';
      inp.value = code;
      inp.select();
      toast.textContent = 'Copy the highlighted SF1 code above.';
    }
  });

  document.getElementById('paste-setup-code-btn').addEventListener('click', async () => {
    const row = document.getElementById('setup-paste-row');
    const inp = document.getElementById('setup-code-input');
    inp.type = 'password';
    try {
      if (navigator.clipboard && navigator.clipboard.readText) {
        const clip = (await navigator.clipboard.readText()).trim();
        if (clip.startsWith('SF1:')) {
          await applyDecodedSetup(clip);
          return;
        }
      }
    } catch {}
    row.hidden = false;
    inp.focus();
    document.getElementById('settings-toast').textContent = 'Paste your SF1 setup code into the box above and tap Apply.';
  });

  document.getElementById('apply-setup-code-btn').addEventListener('click', async () => {
    await applyDecodedSetup(document.getElementById('setup-code-input').value);
  });

  document.getElementById('export-csv-btn').addEventListener('click', () => {
    triggerDownload(`superfocus-logs-${dateKey()}.csv`, buildDailyLogsCSV(data), 'text/csv;charset=utf-8');
  });

  document.getElementById('export-json-btn').addEventListener('click', () => {
    triggerDownload(`superfocus-backup-${dateKey()}.json`, JSON.stringify(data, null, 2), 'application/json');
  });

  document.getElementById('import-json-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      data = migrateData(parsed);
      await persistLocal(true);
      render();
      document.getElementById('settings-toast').textContent = 'Backup imported.';
    } catch {
      document.getElementById('settings-toast').textContent = 'Invalid JSON file.';
    }
    e.target.value = '';
  });

  // Online/Offline, Foreground Auto-Pull (visibilitychange) & Atomic Service Worker Updates
  window.addEventListener('online', () => {
    updateSyncIndicators();
    if (syncMeta.dirty) syncWithGitHub({ push: true });
  });
  window.addEventListener('offline', updateSyncIndicators);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      // Refresh header/selected date if midnight passed while backgrounded
      render();
      if (isGitHubConfigured() && navigator.onLine && (Date.now() - lastAutoPullAt >= 60000)) {
        lastAutoPullAt = Date.now();
        syncWithGitHub({ pull: true, push: syncMeta.dirty });
      }
      if (window.__swRegPromise) {
        window.__swRegPromise.then((reg) => reg?.update().catch(() => {}));
      }
    } else {
      flushPendingFocusInput();
      if (pushDebounce) {
        clearTimeout(pushDebounce);
        pushDebounce = null;
        if (syncMeta.dirty) syncWithGitHub({ push: true });
      }
    }
  });

  window.addEventListener('pagehide', () => {
    flushPendingFocusInput();
    if (pushDebounce) {
      clearTimeout(pushDebounce);
      pushDebounce = null;
      if (syncMeta.dirty) syncWithGitHub({ push: true });
    }
  });

  if ('serviceWorker' in navigator) {
    const promptSwUpdate = (worker) => {
      if (!worker) return;
      waitingSwWorker = worker;
      document.getElementById('update-banner').hidden = false;
    };

    if (window.__swRegPromise) {
      window.__swRegPromise.then((reg) => {
        if (!reg) return;
        if (reg.waiting) promptSwUpdate(reg.waiting);
        reg.addEventListener('updatefound', () => {
          const installing = reg.installing;
          if (!installing) return;
          installing.addEventListener('statechange', () => {
            if (installing.state === 'installed' && navigator.serviceWorker.controller) {
              promptSwUpdate(installing);
            }
          });
        });
      });
    }

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!window.__swHadController) {
        window.__swHadController = true;
        return;
      }
      if (swReloading) return;
      swReloading = true;
      location.reload();
    });
  }

  document.getElementById('update-refresh-btn').addEventListener('click', () => {
    if (waitingSwWorker) {
      waitingSwWorker.postMessage({ type: 'SKIP_WAITING' });
    } else {
      location.reload();
    }
  });

  // Install Hint (Chromium beforeinstallprompt + iOS Safari Add to Home Screen guidance)
  const isStandalone = document.documentElement.classList.contains('is-standalone');
  const isIOS =
    /iPad|iPhone|iPod/.test(navigator.userAgent || '') ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (!isStandalone && isIOS && !localStorage.getItem(INSTALL_DISMISS_KEY)) {
    const hintText = document.getElementById('install-hint-text');
    if (hintText) hintText.textContent = 'On iPhone/iPad: tap Share → Add to Home Screen for full-screen offline launch.';
    document.getElementById('install-banner').hidden = false;
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    if (!localStorage.getItem(INSTALL_DISMISS_KEY)) {
      document.getElementById('install-banner').hidden = false;
      document.getElementById('install-action-btn').hidden = false;
    }
  });
  document.getElementById('install-action-btn').addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    document.getElementById('install-banner').hidden = true;
  });
  document.getElementById('install-dismiss-btn').addEventListener('click', () => {
    localStorage.setItem(INSTALL_DISMISS_KEY, '1');
    document.getElementById('install-banner').hidden = true;
  });
}

// ---------- Boot ----------
async function boot() {
  wireStaticControls();
  requestPersistence();

  const [storedData, storedMeta, storedCoach] = await Promise.all([
    idbGet('appData'),
    idbGet('syncMeta'),
    idbGet('coachLocal')
  ]);

  data = migrateData(storedData || createDefaultData());
  if (storedMeta) syncMeta = { ...syncMeta, ...storedMeta };
  if (storedCoach && Array.isArray(storedCoach.messages)) coachLocal = storedCoach;
  const migratedLocalThread = hydrateCoachLocalFromData();
  if (migratedLocalThread) syncMeta.dirty = true;

  const prefs = loadThemePrefs();
  applyTheme(prefs.palette || 'teal', prefs.mode || 'auto');

  updateSyncIndicators();
  render();

  if (isGitHubConfigured() && navigator.onLine) {
    lastAutoPullAt = Date.now();
    syncWithGitHub({ pull: true, push: syncMeta.dirty });
  }
}

boot();
