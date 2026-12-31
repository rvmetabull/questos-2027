// QuestOS 2027 — Main Application Controller
// Compact, zero-dependency ES module PWA with IndexedDB, GitHub 409-safe Sync,
// Multi-provider AI Coach, Direct In-App Plan Editors, and 5-Palette Theming.

import { ICONS } from './icons.js';
import {
  idbGet, idbSet, requestPersistence, dateKey, isoWeekKey, shortDayName,
  createDefaultData, ensureTodayLog, getQuarterProgress, computeMetrics,
  applyProposedAction, archiveAndStartNewQuarter
} from './store.js';
import {
  loadGitHubConfig, saveGitHubConfig, isGitHubConfigured,
  pullFromGitHub, pushToGitHub, mergeData, buildDailyLogsCSV, triggerDownload
} from './sync.js';
import {
  AI_PRESETS, loadAIConfig, saveAIConfig, isAIConfigured,
  generateCoachInsights, sendCoachTurn, buildClipboardPrompt
} from './ai.js';

const THEME_KEY = 'questos_theme_v1';
const INSTALL_DISMISS_KEY = 'questos_install_dismissed_v1';

const PALETTES = [
  { id: 'teal', name: 'Teal', light: '#0F766E', dark: '#2DD4BF' },
  { id: 'cobalt', name: 'Cobalt', light: '#2563EB', dark: '#60A5FA' },
  { id: 'terracotta', name: 'Terracotta', light: '#C2410C', dark: '#FB923C' },
  { id: 'sage', name: 'Sage', light: '#166534', dark: '#4ADE80' },
  { id: 'ink', name: 'Ink', light: '#18181B', dark: '#E4E4E7' }
];

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const WORKOUT_CYCLE = ['None', 'Yoga', 'Bands', 'Walk', 'Rest'];
const SLEEP_EXCUSES = ['Late US Sync', 'Series Creep', 'Revenge Scroll', 'Family'];
const BUCKETS = [
  { id: 'watchlist', label: 'Watchlist' },
  { id: 'wmq', label: 'Workspace' },
  { id: 'youtube', label: 'YouTube' },
  { id: 'admin', label: 'Admin' }
];

// ---------- Runtime State ----------
let data = createDefaultData();
let syncMeta = { sha: null, dirty: false, lastSyncedAt: null };
let coachLocal = {
  cachedInsight: null,
  insightDataAt: null,
  messages: [{
    id: 'welcome',
    role: 'coach',
    text: 'Ready. Dictate a daily log, dump messy thoughts, ask me to tweak a quest/schedule, or tap Refresh Insights for an honest execution check. Nothing saves until you tap Apply.'
  }]
};

const ui = {
  tab: 'today',
  planSeg: 'quests',
  selectedDay: DAYS.includes(shortDayName()) ? shortDayName() : 'Mon',
  editingDay: false,
  editingBudget: false,
  editingMaint: false,
  captureBucket: 'watchlist',
  inlineBucket: 'watchlist',
  settingsTab: 'general',
  syncState: 'local', // 'local' | 'syncing' | 'synced' | 'offline' | 'auth_error' | 'error'
  coachBusy: false,
  coachToast: '',
  reviewSaved: false,
  timer: { mode: 5, secondsLeft: 300, running: false, intervalId: null, tag: 'wmq' }
};

let pushDebounce = null;
let deferredInstallPrompt = null;

// ---------- Escaping & Formatting ----------
function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtMMSS(sec) {
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function fmtHeaderDate() {
  const now = new Date();
  const s = now.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  const qp = getQuarterProgress(data, now);
  return `${s} · W${qp.weekNum}`;
}

function statusInfo(st) {
  if (st === 'green') return { label: 'On Track', cls: 'st-green', dot: 'var(--ok)' };
  if (st === 'yellow') return { label: 'Plan Active', cls: 'st-yellow', dot: 'var(--warn)' };
  return { label: 'Needs Fix', cls: 'st-red', dot: 'var(--err)' };
}

function nextStatus(st) {
  return st === 'green' ? 'yellow' : st === 'yellow' ? 'red' : 'green';
}

function bucketLabel(b) {
  return BUCKETS.find((x) => x.id === b)?.label || 'Admin';
}

// ---------- Theme Management (5 Palettes × Daylight / 10 PM Night / Auto) ----------
function loadThemePrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(THEME_KEY) || '{}');
    return { palette: raw.palette || 'teal', mode: raw.mode || 'auto' };
  } catch {
    return { palette: 'teal', mode: 'auto' };
  }
}

function applyTheme(palette, mode) {
  localStorage.setItem(THEME_KEY, JSON.stringify({ palette, mode }));
  const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  const resolved = mode === 'auto' ? (prefersDark ? 'dark' : 'light') : mode;
  document.documentElement.setAttribute('data-palette', palette);
  document.documentElement.setAttribute('data-mode', mode);
  document.documentElement.setAttribute('data-resolved-mode', resolved);

  const pal = PALETTES.find((p) => p.id === palette) || PALETTES[0];
  const meta = document.getElementById('meta-theme-color');
  if (meta) meta.setAttribute('content', resolved === 'dark' ? '#121417' : pal.light);
}

// ---------- Persistence & Optimistic Sync ----------
async function persistLocal(markDirty = true) {
  data.updatedAt = new Date().toISOString();
  if (markDirty) syncMeta.dirty = true;
  await Promise.all([
    idbSet('appData', data),
    idbSet('syncMeta', syncMeta)
  ]);
  updateSyncBadge();
  if (markDirty && isGitHubConfigured()) scheduleSyncPush();
}

async function persistCoachLocal() {
  coachLocal.messages = (coachLocal.messages || []).slice(-20);
  await idbSet('coachLocal', coachLocal);
}

function updateSyncBadge() {
  const dot = document.getElementById('sync-dot');
  const lbl = document.getElementById('sync-label');
  if (!dot || !lbl) return;

  if (!isGitHubConfigured()) {
    lbl.textContent = 'Local';
    dot.style.background = 'var(--muted)';
    return;
  }
  if (!navigator.onLine) {
    lbl.textContent = syncMeta.dirty ? 'Offline*' : 'Offline';
    dot.style.background = 'var(--warn)';
    return;
  }
  const map = {
    syncing: ['Syncing', 'var(--accent)'],
    synced: ['Synced', 'var(--ok)'],
    auth_error: ['PAT Expired', 'var(--err)'],
    error: ['Retry Sync', 'var(--warn)'],
    local: [syncMeta.dirty ? 'Pending' : 'Synced', syncMeta.dirty ? 'var(--warn)' : 'var(--ok)']
  };
  const [text, color] = map[ui.syncState] || map.local;
  lbl.textContent = text;
  dot.style.background = color;
}

function scheduleSyncPush() {
  clearTimeout(pushDebounce);
  pushDebounce = setTimeout(() => { flushSyncOutbox(); }, 1400);
}

async function flushSyncOutbox(forcePullIfClean = false) {
  if (!isGitHubConfigured()) { ui.syncState = 'local'; updateSyncBadge(); return; }
  if (!navigator.onLine) { ui.syncState = 'offline'; updateSyncBadge(); return; }

  ui.syncState = 'syncing';
  updateSyncBadge();
  try {
    if (syncMeta.dirty) {
      const res = await pushToGitHub(data, syncMeta.sha);
      data = res.data;
      syncMeta = { sha: res.sha, dirty: false, lastSyncedAt: new Date().toISOString() };
      await Promise.all([idbSet('appData', data), idbSet('syncMeta', syncMeta)]);
      ui.syncState = 'synced';
      updateSyncBadge();
      if (res.merged) render();
    } else if (forcePullIfClean) {
      const remote = await pullFromGitHub();
      if (remote.data) {
        data = mergeData(data, remote.data);
        syncMeta = { sha: remote.sha, dirty: false, lastSyncedAt: new Date().toISOString() };
        await Promise.all([idbSet('appData', data), idbSet('syncMeta', syncMeta)]);
      }
      ui.syncState = 'synced';
      updateSyncBadge();
      render();
    } else {
      ui.syncState = 'synced';
      updateSyncBadge();
    }
  } catch (err) {
    ui.syncState = err.message === 'AUTH_EXPIRED' ? 'auth_error' : 'error';
    updateSyncBadge();
  }
}

// ---------- Shared Superfocus-Inspired W1..W12 Countdown Strip ----------
function renderSeasonStrip() {
  const qp = getQuarterProgress(data);
  const label = qp.startsInDays > 0
    ? `${esc(data.profile.quarter)} starts in ${qp.startsInDays}d`
    : `${esc(data.profile.quarter)} · Day ${qp.dayNum} of ${qp.totalDays}`;
  const right = qp.startsInDays > 0 ? '90d sprint' : `${qp.daysLeft}d left · W${qp.weekNum}/12`;
  return `
    <section class="card season-strip" aria-label="Quarter countdown">
      <div class="row-between">
        <span class="text-xs" style="font-weight:700;">${label}</span>
        <span class="text-xs muted tabular">${right}</span>
      </div>
      <div class="season-dots" aria-hidden="true">
        ${qp.weekDots.map((w) => `<div class="season-dot ${w.cls}" title="Week ${w.week}"></div>`).join('')}
      </div>
    </section>
  `;
}

// ---------- TAB 1: TODAY ----------
function renderToday() {
  const today = dateKey();
  const log = ensureTodayLog(data, today);
  const m = computeMetrics(data);
  const sleepTarget = data.profile?.sleepTargetPct ?? 80;
  const sleepOk = m.sleepLogged === 0 || m.sleepPct >= sleepTarget;
  const wtDelta = (log.weightKg - (data.profile?.startWeightKg ?? log.weightKg)).toFixed(1);
  const wtSign = Number(wtDelta) > 0 ? '+' : '';
  const nextWatch = (data.inbox || []).find((i) => i.bucket === 'watchlist' && !i.done);
  const cutoff = data.profile?.bedtimeCutoff || '22:45';
  const wkTarget = data.profile?.workoutsPerWeekTarget ?? 5;

  return `
    <!-- Flat Hairline KPI Strip -->
    <div class="kpi-strip">
      <div class="kpi-cell">
        <div class="kpi-label">Sleep ≤${esc(cutoff)}</div>
        <div class="kpi-val" style="color:${sleepOk ? 'var(--ok)' : 'var(--warn)'};">${m.sleepLogged ? `${m.sleepPct}%` : '—'}</div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label">Weight (${wtSign}${wtDelta})</div>
        <div class="kpi-val">${Number(log.weightKg).toFixed(1)} kg</div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label">Workouts</div>
        <div class="kpi-val">${m.workoutsWeek} / ${wkTarget}</div>
      </div>
    </div>

    <!-- Morning Manifesto (WMQ) -->
    <section class="card">
      <div class="row-between">
        <h2>Today's Adventure</h2>
        <span class="pill ${log.deepThink ? 'st-green' : 'st-muted'}">${log.deepThink ? 'Deep Think Done' : '9:30 AM WMQ'}</span>
      </div>
      <input id="today-adventure" class="input" type="text" aria-label="Today's Adventure"
        placeholder="One high-leverage move today..." value="${esc(log.adventure)}" />
      <div class="row-gap">
        <button type="button" class="btn btn-primary" style="flex:1;" data-act="launch-timer" data-mins="45">
          <span aria-hidden="true">${ICONS.play}</span><span>Start 45m Deep Think</span>
        </button>
        <button type="button" class="btn" data-act="launch-timer" data-mins="5">5m Rule</button>
      </div>
    </section>

    <!-- 10:45 PM First Domino Bedtime Lockdown -->
    <section class="card">
      <div>
        <h2 class="row-gap">
          <span style="color:var(--accent-fg);display:inline-flex;" aria-hidden="true">${ICONS.moon}</span>
          <span>${esc(cutoff)} First Domino</span>
        </h2>
        <p class="text-xs muted" style="margin-top:3px;">Audio-only chores at 10 PM · park phone away from bed.</p>
        ${(log.sleepBedtime || log.sleepHours) ? `
          <p class="text-xs tabular" style="margin-top:4px;color:var(--accent-fg);font-weight:600;">
            Health Connect: ${log.sleepBedtime ? esc(log.sleepBedtime) : '—'}${log.sleepWakeTime ? ' → ' + esc(log.sleepWakeTime) : ''}${log.sleepHours ? ' · ' + Number(log.sleepHours).toFixed(1) + 'h sleep' : ''}
          </p>
        ` : ''}
      </div>

      ${nextWatch ? `
        <div class="divider-top row-gap text-xs">
          <span class="muted" style="display:inline-flex;" aria-hidden="true">${ICONS.film}</span>
          <span class="muted">9:15 PM Slot:</span>
          <strong style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(nextWatch.text)}</strong>
        </div>
      ` : ''}

      <div class="grid-2">
        <button type="button" class="btn ${log.audioChores ? 'btn-primary' : ''}" aria-pressed="${log.audioChores}" data-toggle-habit="audioChores">
          <span aria-hidden="true">${log.audioChores ? ICONS.check : ICONS.headphones}</span>
          <span>Audio Chores</span>
        </button>
        <button type="button" class="btn ${log.bedOnTime ? 'btn-primary' : ''}" aria-pressed="${log.bedOnTime}" data-toggle-habit="bedOnTime">
          <span aria-hidden="true">${log.bedOnTime ? ICONS.check : ICONS.moon}</span>
          <span>Bed ≤${esc(cutoff)}</span>
        </button>
      </div>

      ${!log.bedOnTime ? `
        <div class="divider-top" style="display:flex;flex-direction:column;gap:8px;">
          <span class="text-xs muted">If you missed ${esc(cutoff)} — tag the trigger for Coach (system error, no guilt):</span>
          <div class="chip-row">
            ${SLEEP_EXCUSES.map((ex) => `
              <button type="button" class="chip ${log.sleepExcuse === ex ? 'active' : ''}" data-sleep-excuse="${esc(ex)}">${esc(ex)}</button>
            `).join('')}
          </div>
        </div>
      ` : ''}
    </section>

    <!-- Daily Rhythm & Repeat-Tap Weight Stepper -->
    <section class="card">
      <h2>Daily Rhythm</h2>
      <div class="grid-2">
        ${[
          ['sunlight', 'Sunlight 6 AM'],
          ['meditation', 'Meditation'],
          ['deepThink', 'Deep Thinking'],
          ['sonTime', 'Son Time'],
          ['guitar', 'Guitar 15m']
        ].map(([k, lbl]) => `
          <button type="button" class="btn habit-btn ${log[k] ? 'btn-ok' : ''}" aria-pressed="${Boolean(log[k])}" data-toggle-habit="${k}">
            <span>${lbl}</span>
            <span aria-hidden="true" style="display:inline-flex;">${log[k] ? ICONS.check : ''}</span>
          </button>
        `).join('')}
        <button type="button" class="btn habit-btn ${log.workout && log.workout !== 'None' ? 'btn-soft' : ''}" data-act="cycle-workout">
          <span>Workout: ${esc(log.workout || 'None')}${log.workoutMins ? ` (${log.workoutMins}m)` : ''}</span>
          <span aria-hidden="true" style="display:inline-flex;">${ICONS.repeat}</span>
        </button>
      </div>

      ${(log.steps || log.restingHr) ? `
        <div class="divider-top row-between text-xs tabular">
          <span class="muted">Health Connect</span>
          <span style="font-weight:600;">
            ${[
              log.steps ? `${Number(log.steps).toLocaleString()} steps` : '',
              log.restingHr ? `${log.restingHr} bpm RHR` : ''
            ].filter(Boolean).join(' · ')}
          </span>
        </div>
      ` : ''}

      <div class="divider-top row-between">
        <div>
          <div class="text-xs" style="font-weight:700;">Morning Weight</div>
          <div class="text-xs muted">Q1 Target: ${esc(data.profile.q1TargetWeightKg)} kg</div>
        </div>
        <div class="stepper-wrap">
          <button type="button" class="btn" data-step-weight="-0.1" aria-label="Decrease weight by 0.1 kg">−</button>
          <span class="stepper-val">${Number(log.weightKg).toFixed(1)}</span>
          <button type="button" class="btn" data-step-weight="0.1" aria-label="Increase weight by 0.1 kg">+</button>
        </div>
      </div>
    </section>
  `;
}

// ---------- TAB 2: FOCUS & CAPTURE ----------
function renderFocus() {
  const m = computeMetrics(data);
  const capMins = data.profile?.ytWeeklyCapMins || 270;
  const capHrs = (capMins / 60).toFixed(1);
  const ytHrs = (m.ytMinsWeek / 60).toFixed(1);
  const ytPct = Math.min(100, Math.round((m.ytMinsWeek / capMins) * 100));
  const ytWarn = m.ytMinsWeek >= capMins * 0.85;
  const openItems = (data.inbox || []).filter((i) => !i.done);
  const doneItems = (data.inbox || []).filter((i) => i.done).slice(0, 5);
  const todayLog = ensureTodayLog(data);

  return `
    <section class="card" style="text-align:center;">
      <div class="seg" role="group" aria-label="Focus session tag">
        <button type="button" class="seg-btn" aria-pressed="${ui.timer.tag === 'wmq'}" data-timer-tag="wmq">Workspace WMQ</button>
        <button type="button" class="seg-btn" aria-pressed="${ui.timer.tag === 'youtube'}" data-timer-tag="youtube">YouTube SQ</button>
      </div>

      <div style="padding: 6px 0;">
        <div id="timer-readout" class="timer-display">${fmtMMSS(ui.timer.secondsLeft)}</div>
        <p class="text-xs muted" style="margin-top:6px;">
          ${ui.timer.mode === 5 ? '5-Minute Rule: start small to break inertia.' : ui.timer.tag === 'wmq' ? esc(todayLog.adventure || 'Deep Thinking session') : 'Capped weekend YouTube sprint'}
        </p>
      </div>

      <div class="grid-3">
        ${[5, 25, 45].map((mins) => `
          <button type="button" class="btn ${ui.timer.mode === mins ? 'btn-soft' : ''}" data-timer-preset="${mins}">${mins} min</button>
        `).join('')}
      </div>

      <div class="row-gap">
        <button type="button" class="btn btn-primary" style="flex:1;" data-act="timer-toggle">
          ${ui.timer.running ? 'Pause' : 'Start Focus'}
        </button>
        <button type="button" class="btn" data-act="timer-reset">Reset</button>
      </div>
    </section>

    <!-- Weekend YouTube Cap -->
    <section class="card">
      <div class="row-between">
        <h2>Weekend YouTube Cap</h2>
        <span class="text-xs tabular" style="font-weight:700;color:${ytWarn ? 'var(--warn)' : 'var(--accent-fg)'};">${ytHrs} / ${capHrs} hrs</span>
      </div>
      <div class="bar-track">
        <div class="bar-fill" style="width:${ytPct}%;background:${ytWarn ? 'var(--warn)' : 'var(--accent)'};"></div>
      </div>
      <div class="row-between">
        <span class="text-xs muted">${ytWarn ? 'Cap near — ship Shorts only & protect sleep.' : 'Weekend cap protects weekday bedtime.'}</span>
        <div class="row-gap">
          <button type="button" class="btn btn-sm" data-log-yt="-30">−30m</button>
          <button type="button" class="btn btn-sm" data-log-yt="30">+30m</button>
        </div>
      </div>
    </section>

    <!-- Inline 5-Second Capture + Inbox -->
    <section class="card">
      <div class="row-between">
        <h2>Capture Inbox</h2>
        <span class="text-xs muted tabular">${openItems.length} open</span>
      </div>

      <form id="inline-capture-form" style="display:flex;flex-direction:column;gap:8px;">
        <div class="row-gap">
          <input id="inline-capture-input" class="input" type="text" aria-label="Capture open loop" placeholder="Park a thought, task, or movie title..." />
          <button type="submit" class="btn btn-primary">Add</button>
        </div>
        <div class="chip-row">
          ${BUCKETS.map((b) => `
            <button type="button" class="chip ${ui.inlineBucket === b.id ? 'active' : ''}" data-inline-bucket="${b.id}">${b.label}</button>
          `).join('')}
        </div>
      </form>

      <div>
        ${openItems.length === 0 ? `<p class="text-xs muted" style="padding:8px 0;">Inbox clear. Capture open loops here so your head stays quiet.</p>` : ''}
        ${openItems.map((item) => `
          <div class="list-row">
            <button type="button" class="btn btn-sm" style="flex:1;justify-content:flex-start;border:none;background:transparent;padding:0;text-align:left;" data-toggle-inbox="${esc(item.id)}">
              <span>${esc(item.text)}</span>
            </button>
            <span class="pill st-muted">${bucketLabel(item.bucket)}</span>
            <button type="button" class="btn btn-sm" style="border:none;background:transparent;color:var(--muted);" data-del-inbox="${esc(item.id)}" aria-label="Delete item">${ICONS.trash}</button>
          </div>
        `).join('')}
        ${doneItems.length ? `
          <details class="divider-top">
            <summary><span>Completed (${doneItems.length})</span><span aria-hidden="true">${ICONS.chev}</span></summary>
            <div>
              ${doneItems.map((item) => `
                <div class="list-row" style="opacity:0.55;">
                  <button type="button" class="btn btn-sm" style="flex:1;justify-content:flex-start;border:none;background:transparent;padding:0;text-align:left;text-decoration:line-through;" data-toggle-inbox="${esc(item.id)}">
                    <span>${esc(item.text)}</span>
                  </button>
                  <button type="button" class="btn btn-sm" style="border:none;background:transparent;color:var(--muted);" data-del-inbox="${esc(item.id)}" aria-label="Delete completed item">${ICONS.trash}</button>
                </div>
              `).join('')}
            </div>
          </details>
        ` : ''}
      </div>
    </section>
  `;
}

// ---------- TAB 3: PLAN (DIRECT IN-APP EDITING FOR QUESTS, MAINTENANCE & 100-HR WEEK) ----------
function renderPlan() {
  const budgetList = data.budget || [];
  const totalBudgetHrs = Math.round(budgetList.reduce((acc, b) => acc + (Number(b.hours) || 0), 0) * 10) / 10;
  const blocks = data.blueprint?.[ui.selectedDay] || [];

  return `
    ${renderSeasonStrip()}

    <div class="seg" role="group" aria-label="Plan view">
      <button type="button" class="seg-btn" aria-pressed="${ui.planSeg === 'quests'}" data-plan-seg="quests">Q1 Quests (GPS)</button>
      <button type="button" class="seg-btn" aria-pressed="${ui.planSeg === 'week'}" data-plan-seg="week">100-Hr Week</button>
    </div>

    ${ui.planSeg === 'quests' ? `
      <div class="row-between">
        <button type="button" class="btn btn-sm btn-soft" data-act="new-quest">
          <span aria-hidden="true">${ICONS.plus}</span><span>Add Quest</span>
        </button>
        <button type="button" class="btn btn-sm" data-act="open-new-quarter">New Quarter</button>
      </div>

      ${(data.quests || []).map((q) => {
        const st = statusInfo(q.status);
        return `
          <article class="card">
            <div class="row-between" style="align-items:flex-start;">
              <div style="min-width:0;flex:1;">
                <h2>${esc(q.title)}</h2>
                <p class="text-xs muted" style="margin-top:2px;">${esc(q.tier)}</p>
              </div>
              <button type="button" class="btn btn-sm ${st.cls}" style="border-color:transparent;" data-cycle-quest="${esc(q.id)}" title="Tap to cycle status">
                <span class="dot" style="background:${st.dot};"></span>
                <span>${st.label}</span>
              </button>
            </div>

            <p class="text-xs">${esc(q.target)}</p>
            ${q.phase ? `<p class="text-xs" style="font-weight:600;color:var(--accent-fg);">${esc(q.phase)}</p>` : ''}

            <details class="divider-top">
              <summary>
                <span>GPS Moves, Anti-Goal &amp; WOOP</span>
                <span aria-hidden="true">${ICONS.chev}</span>
              </summary>
              <div style="display:flex;flex-direction:column;gap:8px;padding-top:6px;" class="text-xs">
                ${q.why ? `<p><strong class="muted">Why:</strong> ${esc(q.why)}</p>` : ''}
                ${q.antiGoal ? `<p><strong class="muted">Anti-Goal:</strong> ${esc(q.antiGoal)}</p>` : ''}
                ${(q.moves || []).length ? `
                  <ul style="margin:0;padding-left:18px;display:flex;flex-direction:column;gap:4px;">
                    ${q.moves.map((mv) => `<li>${esc(mv)}</li>`).join('')}
                  </ul>
                ` : ''}
                ${q.woop?.obstacle || q.woop?.plan ? `
                  <p class="divider-top" style="color:var(--warn);">
                    <strong>WOOP:</strong> ${esc(q.woop.obstacle || '')} → ${esc(q.woop.plan || '')}
                  </p>
                ` : ''}
                <div class="row-between" style="padding-top:4px;">
                  <span class="muted">Tip: Coach can also edit this via chat.</span>
                  <button type="button" class="btn btn-sm" data-edit-quest="${esc(q.id)}">
                    <span aria-hidden="true">${ICONS.edit}</span><span>Edit</span>
                  </button>
                </div>
              </div>
            </details>
          </article>
        `;
      }).join('')}

      <!-- Maintenance Mode Minimums (Directly Editable) -->
      <section class="card">
        <div class="row-between">
          <h2>Maintenance Mode Minimums</h2>
          <button type="button" class="btn btn-sm" data-act="toggle-edit-maint">${ui.editingMaint ? 'Done' : 'Edit'}</button>
        </div>
        <div class="chip-row">
          ${(data.maintenance || []).map((item, idx) => `
            <span class="chip" style="cursor:${ui.editingMaint ? 'pointer' : 'default'};" ${ui.editingMaint ? `data-del-maint="${idx}" title="Tap to remove"` : ''}>
              <span>${esc(item)}</span>
              ${ui.editingMaint ? `<span aria-hidden="true" style="color:var(--err);">×</span>` : ''}
            </span>
          `).join('')}
        </div>
        ${ui.editingMaint ? `
          <form id="add-maint-form" class="row-gap">
            <input id="add-maint-input" class="input" type="text" placeholder="Add weekly maintenance minimum..." required />
            <button type="submit" class="btn btn-primary">Add</button>
          </form>
        ` : ''}
      </section>
    ` : `
      <!-- 168-Hour Weekly Budget (Directly Editable) -->
      <section class="card">
        <div class="row-between">
          <h2>168-Hour Weekly Budget</h2>
          <div class="row-gap">
            <span class="text-xs tabular" style="font-weight:700;color:${totalBudgetHrs === 168 ? 'var(--ok)' : 'var(--warn)'};">${totalBudgetHrs} / 168h</span>
            <button type="button" class="btn btn-sm" data-act="toggle-edit-budget">${ui.editingBudget ? 'Done' : 'Edit'}</button>
          </div>
        </div>
        <div class="bar-track" aria-hidden="true">
          ${budgetList.map((b, i) => {
            const pct = Math.max(2, Math.round(((Number(b.hours) || 0) / Math.max(168, totalBudgetHrs)) * 100));
            const colors = ['var(--accent)', 'var(--text)', 'var(--ok)', 'var(--warn)', 'var(--muted)', 'var(--accent-fg)', 'var(--muted)', 'var(--border)'];
            return `<div style="width:${pct}%;background:${colors[i % colors.length]};opacity:${i === 1 ? '0.72' : '0.88'};"></div>`;
          }).join('')}
        </div>

        ${ui.editingBudget ? `
          <div style="display:flex;flex-direction:column;gap:8px;">
            ${budgetList.map((b) => `
              <div class="row-between">
                <span class="text-xs" style="flex:1;">${esc(b.label)}</span>
                <input type="number" step="0.5" min="0" max="168" class="input tabular" style="width:84px;min-block-size:36px;" value="${b.hours}" data-budget-id="${esc(b.id)}" aria-label="Hours for ${esc(b.label)}" />
              </div>
            `).join('')}
            ${totalBudgetHrs !== 168 ? `<p class="text-xs" style="color:var(--warn);">Total is ${totalBudgetHrs}h — adjust by ${(168 - totalBudgetHrs).toFixed(1)}h to balance your 168-hour week.</p>` : ''}
          </div>
        ` : `
          <div class="grid-2 text-xs muted tabular">
            ${budgetList.map((b) => `<span>${esc(b.label)}: <strong style="color:var(--text);">${b.hours}h</strong></span>`).join('')}
          </div>
        `}
      </section>

      <!-- 7-Day Switcher -->
      <div style="display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:4px;">
        ${DAYS.map((d) => `
          <button type="button" class="btn btn-sm ${ui.selectedDay === d ? 'btn-primary' : ''}" style="padding:0;min-inline-size:0;" data-select-day="${d}">${d}</button>
        `).join('')}
      </div>

      <!-- Selected Day Schedule (Directly Editable) -->
      <section class="card">
        <div class="row-between">
          <h2>${ui.selectedDay} Schedule</h2>
          <button type="button" class="btn btn-sm" data-act="toggle-edit-day">${ui.editingDay ? 'Done' : 'Edit Day'}</button>
        </div>

        ${!ui.editingDay ? `
          <div>
            ${blocks.length === 0 ? `<p class="text-xs muted">No blocks yet. Tap Edit Day or ask Coach to schedule ${ui.selectedDay}.</p>` : ''}
            ${blocks.map((b) => `
              <div class="list-row text-xs">
                <span class="muted tabular" style="font-weight:600;width:76px;flex-shrink:0;">${esc(b.time)}</span>
                <span style="flex:1;min-width:0;font-weight:500;">${esc(b.label)}</span>
                <span class="pill st-muted">${esc(b.tag)}</span>
              </div>
            `).join('')}
          </div>
        ` : `
          <div style="display:flex;flex-direction:column;gap:10px;">
            ${blocks.map((b) => `
              <div class="divider-top" style="display:flex;flex-direction:column;gap:6px;">
                <div class="row-gap">
                  <input class="input tabular" style="width:110px;min-block-size:38px;" value="${esc(b.time)}" placeholder="9:30–10:30" data-blk-id="${esc(b.id)}" data-blk-field="time" aria-label="Block time" />
                  <input class="input" style="flex:1;min-block-size:38px;" value="${esc(b.tag)}" placeholder="Tag" data-blk-id="${esc(b.id)}" data-blk-field="tag" aria-label="Block tag" />
                  <button type="button" class="btn btn-sm btn-err" data-del-blk="${esc(b.id)}" aria-label="Remove block">${ICONS.trash}</button>
                </div>
                <input class="input" style="min-block-size:38px;" value="${esc(b.label)}" placeholder="Activity description" data-blk-id="${esc(b.id)}" data-blk-field="label" aria-label="Block activity" />
              </div>
            `).join('')}
            <button type="button" class="btn btn-soft btn-full" data-act="add-day-block">
              <span aria-hidden="true">${ICONS.plus}</span><span>Add Block to ${ui.selectedDay}</span>
            </button>
          </div>
        `}
      </section>
    `}
  `;
}

// ---------- TAB 4: SUNDAY KEYSTONE REVIEW ----------
function renderWeightSVG(series, targetWeight) {
  const pts = series.length >= 2 ? series : [series[0], series[0]];
  const vals = pts.map((p) => p.weight).concat([targetWeight]);
  const maxW = Math.max(...vals) + 0.6;
  const minW = Math.min(...vals) - 0.6;
  const span = Math.max(1, maxW - minW);

  const x0 = 28, x1 = 300, y0 = 18, y1 = 68;
  const mapX = (i) => x0 + (pts.length === 1 ? 0 : (i / (pts.length - 1)) * (x1 - x0));
  const mapY = (w) => y0 + ((maxW - w) / span) * (y1 - y0);

  const poly = pts.map((p, i) => `${mapX(i).toFixed(1)},${mapY(p.weight).toFixed(1)}`).join(' ');
  const goalY = mapY(targetWeight).toFixed(1);
  const first = pts[0];
  const last = pts[pts.length - 1];

  return `
    <svg viewBox="0 0 320 92" style="width:100%;height:92px;overflow:visible;" role="img" aria-label="Weight progress chart">
      <line x1="${x0}" y1="${goalY}" x2="${x1}" y2="${goalY}" stroke="var(--border)" stroke-dasharray="4 4" />
      <polyline fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" points="${poly}" />
      <circle cx="${mapX(0).toFixed(1)}" cy="${mapY(first.weight).toFixed(1)}" r="3.5" fill="var(--accent)" />
      <circle cx="${mapX(pts.length - 1).toFixed(1)}" cy="${mapY(last.weight).toFixed(1)}" r="4.5" fill="var(--accent)" />
      <text x="${x0}" y="13" font-size="12" fill="var(--muted)">${first.weight.toFixed(1)}</text>
      <text x="${x1 - 30}" y="13" font-size="12" font-weight="700" fill="var(--text)">${last.weight.toFixed(1)}</text>
      <text x="${x0}" y="86" font-size="12" fill="var(--muted)">Start → Now</text>
      <text x="${x1 - 62}" y="86" font-size="12" fill="var(--ok)">Goal ${Number(targetWeight).toFixed(1)}</text>
    </svg>
  `;
}

function renderReview() {
  const wk = isoWeekKey();
  const m = computeMetrics(data);
  if (!data.weeklyReviews) data.weeklyReviews = {};
  const rev = data.weeklyReviews[wk] || {
    wins: ['', ''],
    improvement: '',
    statuses: Object.fromEntries((data.quests || []).map((q) => [q.id, q.status])),
    joy: 7,
    top3: ['', '', ''],
    coachSummary: ''
  };
  const wkTarget = data.profile?.workoutsPerWeekTarget ?? 5;
  const pastKeys = Object.keys(data.weeklyReviews).filter((k) => k !== wk).sort().reverse();

  return `
    <!-- Auto-Computed Rollup + Weight Path -->
    <section class="card">
      <div class="row-between">
        <h2>${esc(wk)} Rollup</h2>
        <span class="text-xs muted">Auto-computed</span>
      </div>
      <div class="grid-4 tabular" style="text-align:center;padding:4px 0;">
        <div><div class="text-xs muted">Sleep</div><div class="text-sm" style="font-weight:700;color:${m.sleepPct >= (data.profile.sleepTargetPct || 80) ? 'var(--ok)' : 'var(--warn)'};">${m.sleepLogged ? `${m.sleepPct}%` : '—'}</div></div>
        <div style="border-left:1px solid var(--border);"><div class="text-xs muted">Workouts</div><div class="text-sm" style="font-weight:700;">${m.workoutsWeek}/${wkTarget}</div></div>
        <div style="border-left:1px solid var(--border);"><div class="text-xs muted">Avg Wt</div><div class="text-sm" style="font-weight:700;">${m.avgWeight7.toFixed(1)}</div></div>
        <div style="border-left:1px solid var(--border);"><div class="text-xs muted">YT Hrs</div><div class="text-sm" style="font-weight:700;">${(m.ytMinsWeek / 60).toFixed(1)}h</div></div>
      </div>
      <div class="divider-top">
        <div class="row-between text-xs" style="margin-bottom:4px;">
          <span style="font-weight:700;">Weight Path</span>
          <span class="muted tabular">${esc(data.profile.startWeightKg)} → ${esc(data.profile.q1TargetWeightKg)} kg</span>
        </div>
        ${renderWeightSVG(m.weightSeries, data.profile.q1TargetWeightKg)}
      </div>
      ${rev.coachSummary ? `
        <div class="divider-top text-xs" style="display:flex;flex-direction:column;gap:4px;">
          <strong style="color:var(--accent-fg);">Pinned Coach Verdict</strong>
          <p class="muted">${esc(rev.coachSummary)}</p>
        </div>
      ` : ''}
    </section>

    <!-- 2:1 Wins-to-Improvements + Quest R/Y/G + Joy + Top 3 -->
    <form id="review-form" class="card">
      <div class="row-between">
        <h2>2:1 Wins to Improvements</h2>
        <span class="text-xs" style="color:var(--ok);font-weight:600;">Gratitude rule</span>
      </div>
      <label class="field-label">Win #1
        <input class="input" name="win0" value="${esc(rev.wins?.[0] || '')}" placeholder="Something that went well this week..." />
      </label>
      <label class="field-label">Win #2
        <input class="input" name="win1" value="${esc(rev.wins?.[1] || '')}" placeholder="Second win (2:1 ratio)..." />
      </label>
      <label class="field-label">One System Improvement
        <input class="input" name="improvement" value="${esc(rev.improvement || '')}" placeholder="System fix for next week..." />
      </label>

      <div class="divider-top" style="display:flex;flex-direction:column;gap:8px;">
        <div class="row-between">
          <label for="rev-joy" class="text-sm" style="font-weight:700;">Joy Score</label>
          <span id="rev-joy-val" class="text-sm tabular" style="font-weight:700;color:var(--accent-fg);">${rev.joy ?? 7} / 10</span>
        </div>
        <input id="rev-joy" name="joy" type="range" min="1" max="10" value="${rev.joy ?? 7}" />
      </div>

      <div class="divider-top" style="display:flex;flex-direction:column;gap:8px;">
        <div class="text-xs" style="font-weight:700;">Next Week's Top 3 (Calendarized)</div>
        <input class="input" name="top0" value="${esc(rev.top3?.[0] || '')}" placeholder="1. Highest-leverage move..." />
        <input class="input" name="top1" value="${esc(rev.top3?.[1] || '')}" placeholder="2. Second priority..." />
        <input class="input" name="top2" value="${esc(rev.top3?.[2] || '')}" placeholder="3. Third priority..." />
      </div>

      <button type="submit" class="btn ${ui.reviewSaved ? 'btn-ok' : 'btn-primary'} btn-full">
        ${ui.reviewSaved ? `${esc(wk)} Review Saved` : `Save ${esc(wk)} Review`}
      </button>
    </form>

    ${pastKeys.length ? `
      <section class="card">
        <h2>Past Weekly Reviews (${pastKeys.length})</h2>
        <div>
          ${pastKeys.slice(0, 8).map((k) => {
            const pr = data.weeklyReviews[k];
            return `
              <details class="list-row" style="display:block;">
                <summary>
                  <span>${esc(k)} · Joy ${pr.joy ?? '—'}/10</span>
                  <span aria-hidden="true">${ICONS.chev}</span>
                </summary>
                <div class="text-xs muted" style="display:flex;flex-direction:column;gap:4px;padding-bottom:6px;">
                  ${(pr.wins || []).filter(Boolean).map((w, i) => `<p><strong>Win ${i + 1}:</strong> ${esc(w)}</p>`).join('')}
                  ${pr.improvement ? `<p><strong>Fix:</strong> ${esc(pr.improvement)}</p>` : ''}
                </div>
              </details>
            `;
          }).join('')}
        </div>
      </section>
    ` : ''}
  `;
}

// ---------- TAB 5: AI COACH (INSIGHTS + 1-TAP ACTION CARDS + NL LOGGER / BRAIN DUMP) ----------
function renderCoach() {
  const aiReady = isAIConfigured() && navigator.onLine;
  const ins = coachLocal.cachedInsight;
  const dirtySince = Boolean(!ins || (data.updatedAt && coachLocal.insightDataAt && data.updatedAt > coachLocal.insightDataAt));
  const wk = isoWeekKey();
  const pinned = Boolean(data.weeklyReviews?.[wk]?.coachSummary && ins && data.weeklyReviews[wk].coachSummary.includes((ins.bullets?.[0] || '').slice(0, 24)));

  return `
    ${renderSeasonStrip()}

    <!-- 1. Cached Execution Insights + Superfocus-Style 1-Tap Action Recommendations -->
    <section class="card">
      <div class="row-between" style="align-items:flex-start;">
        <div>
          <h2>Execution Diagnosis</h2>
          <p class="text-xs muted tabular" style="margin-top:2px;">
            ${ins ? `Updated ${new Date(ins.generatedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}` : 'No insight cached yet'}
          </p>
        </div>
        <button type="button" class="btn btn-sm ${dirtySince && aiReady ? 'btn-soft' : ''}" data-act="refresh-insights" ${!aiReady || ui.coachBusy ? 'disabled' : ''}>
          <span aria-hidden="true">${ICONS.refresh}</span>
          <span>${ui.coachBusy ? 'Thinking…' : 'Refresh'}</span>
        </button>
      </div>

      ${!navigator.onLine ? `
        <p class="text-xs" style="color:var(--warn);">Offline — showing cached summary. Copy Context works anytime.</p>
      ` : !isAIConfigured() ? `
        <div class="row-between text-xs" style="padding:8px 10px;border-radius:10px;background:var(--warn-soft);color:var(--warn);">
          <span>Add an OpenRouter, Gemini, or Groq key for live Coach.</span>
          <button type="button" class="btn btn-sm" style="min-block-size:32px;" data-act="open-ai-settings">Setup</button>
        </div>
      ` : dirtySince && ins ? `
        <p class="text-xs" style="color:var(--warn);">New logs recorded since last summary — tap Refresh when ready.</p>
      ` : ''}

      ${ins ? `
        <ul style="margin:0;padding-left:16px;display:flex;flex-direction:column;gap:7px;" class="text-xs">
          ${(ins.bullets || []).map((b) => `<li>${esc(b)}</li>`).join('')}
        </ul>

        ${(ins.recommendations || []).length ? `
          <div class="divider-top" style="display:flex;flex-direction:column;gap:10px;">
            ${ins.recommendations.map((rec) => `
              <div style="display:flex;flex-direction:column;gap:6px;">
                <div class="text-xs" style="font-weight:700;">${esc(rec.title)}</div>
                <p class="text-xs muted">${esc(rec.detail)}</p>
                <div class="row-gap">
                  ${rec.actions?.length ? `
                    <button type="button" class="btn btn-sm ${rec.applied ? 'btn-ok' : 'btn-primary'}" data-apply-rec="${esc(rec.id)}" ${rec.applied ? 'disabled' : ''}>
                      ${rec.applied ? 'Applied' : 'Apply Fix'}
                    </button>
                  ` : ''}
                  <button type="button" class="btn btn-sm" data-discuss-rec="${esc(rec.title)}">Discuss</button>
                </div>
              </div>
            `).join('')}
          </div>
        ` : ''}
      ` : `
        <p class="text-xs muted">Tap <strong>Refresh</strong> once your AI key is connected (or use <strong>Copy Context + Prompt</strong> below to run a blunt audit in any AI app for free).</p>
      `}

      <div class="divider-top row-between">
        <button type="button" class="btn btn-sm" data-act="copy-prompt">
          <span aria-hidden="true">${ICONS.copy}</span><span>Copy Context + Prompt</span>
        </button>
        ${ins ? `
          <button type="button" class="btn btn-sm ${pinned ? 'btn-ok' : ''}" data-act="pin-insight">
            ${pinned ? 'Pinned to Review' : 'Pin to Review'}
          </button>
        ` : ''}
      </div>
      ${ui.coachToast ? `<p class="toast">${esc(ui.coachToast)}</p>` : ''}
    </section>

    <!-- 2. Coach Chat / Brain-Dump / Natural-Language Logger -->
    <section class="card">
      <div class="row-between">
        <div>
          <h2>Coach Chat &amp; NL Logger</h2>
          <p class="text-xs muted">Use phone keyboard mic to dictate · local history</p>
        </div>
        <button type="button" class="btn btn-sm" data-act="new-chat">New Chat</button>
      </div>

      <div style="display:flex;flex-direction:column;gap:10px;">
        ${(coachLocal.messages || []).map((msg) => `
          <div style="display:flex;flex-direction:column;gap:6px;">
            <div class="chat-bubble ${msg.role === 'user' ? 'user' : ''}">
              <strong>${msg.role === 'user' ? 'You:' : 'Coach:'}</strong> ${esc(msg.text)}
            </div>
            ${msg.actions && msg.actions.length ? `
              <div class="diff-box">
                <div class="row-between text-xs">
                  <strong>Proposed Changes (${msg.actions.filter((a) => a.checked).length})</strong>
                  <span style="color:${msg.applied ? 'var(--ok)' : 'var(--muted)'};">${msg.applied ? 'Applied' : 'Confirm before saving'}</span>
                </div>
                <div>
                  ${msg.actions.map((a) => `
                    <label class="diff-item">
                      <input type="checkbox" data-act-msg="${esc(msg.id)}" data-act-id="${esc(a.id)}" ${a.checked ? 'checked' : ''} ${msg.applied ? 'disabled' : ''} />
                      <span style="${!a.checked ? 'text-decoration:line-through;opacity:0.55;' : ''}">${esc(a.label)}</span>
                    </label>
                  `).join('')}
                </div>
                ${!msg.applied ? `
                  <button type="button" class="btn btn-primary btn-full" data-apply-msg="${esc(msg.id)}">Apply Selected</button>
                ` : ''}
              </div>
            ` : ''}
          </div>
        `).join('')}
      </div>

      <form id="coach-chat-form" class="divider-top row-gap">
        <input id="coach-chat-input" class="input" type="text" aria-label="Message Coach or dictate log"
          placeholder="${aiReady ? 'Dictate log, brain dump, or edit...' : 'Add AI key in Settings to chat'}"
          ${!aiReady || ui.coachBusy ? 'disabled' : ''} />
        <button type="submit" class="btn btn-primary" ${!aiReady || ui.coachBusy ? 'disabled' : ''}>
          ${ui.coachBusy ? '…' : 'Send'}
        </button>
      </form>
    </section>
  `;
}

// ---------- Main Render ----------
function render() {
  document.getElementById('header-date').textContent = fmtHeaderDate();
  const main = document.getElementById('app-main');
  const views = { today: renderToday, focus: renderFocus, plan: renderPlan, review: renderReview, coach: renderCoach };
  main.innerHTML = (views[ui.tab] || renderToday)();

  document.querySelectorAll('.nav-btn').forEach((btn) => {
    if (btn.dataset.tab === ui.tab) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });

  bindMainEvents();
}

// ---------- Timer Engine ----------
function setTimer(mins, tag, autoStart = false) {
  clearInterval(ui.timer.intervalId);
  ui.timer.mode = mins;
  ui.timer.tag = tag;
  ui.timer.secondsLeft = mins * 60;
  ui.timer.running = false;
  if (autoStart) toggleTimer();
}

function toggleTimer() {
  if (ui.timer.running) {
    clearInterval(ui.timer.intervalId);
    ui.timer.running = false;
  } else {
    ui.timer.running = true;
    ui.timer.intervalId = setInterval(async () => {
      if (ui.timer.secondsLeft > 0) {
        ui.timer.secondsLeft -= 1;
        const el = document.getElementById('timer-readout');
        if (el) el.textContent = fmtMMSS(ui.timer.secondsLeft);
      } else {
        clearInterval(ui.timer.intervalId);
        ui.timer.running = false;
        const log = ensureTodayLog(data);
        if (ui.timer.tag === 'wmq') log.deepThink = true;
        if (ui.timer.tag === 'youtube') log.ytMins = (Number(log.ytMins) || 0) + ui.timer.mode;
        log.updatedAt = new Date().toISOString();
        await persistLocal(true);
        render();
      }
    }, 1000);
  }
}

// ---------- Main View Event Wiring ----------
function bindMainEvents() {
  const root = document.getElementById('app-main');

  // Today events
  const adv = root.querySelector('#today-adventure');
  if (adv) {
    adv.addEventListener('change', async () => {
      const log = ensureTodayLog(data);
      log.adventure = adv.value.trim();
      log.updatedAt = new Date().toISOString();
      await persistLocal(true);
    });
  }

  root.querySelectorAll('[data-act="launch-timer"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setTimer(parseInt(btn.dataset.mins, 10), 'wmq', true);
      ui.tab = 'focus';
      render();
    });
  });

  root.querySelectorAll('[data-toggle-habit]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const k = btn.dataset.toggleHabit;
      const log = ensureTodayLog(data);
      log[k] = !log[k];
      if (k === 'bedOnTime' && log.bedOnTime) log.sleepExcuse = '';
      log.updatedAt = new Date().toISOString();
      await persistLocal(true);
      render();
    });
  });

  root.querySelectorAll('[data-sleep-excuse]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const log = ensureTodayLog(data);
      log.sleepExcuse = log.sleepExcuse === btn.dataset.sleepExcuse ? '' : btn.dataset.sleepExcuse;
      log.updatedAt = new Date().toISOString();
      await persistLocal(true);
      render();
    });
  });

  const cycW = root.querySelector('[data-act="cycle-workout"]');
  if (cycW) {
    cycW.addEventListener('touchstart', (e) => { e.preventDefault(); cycW.click(); }, { passive: false });
    cycW.addEventListener('click', async () => {
      const log = ensureTodayLog(data);
      const next = WORKOUT_CYCLE[(WORKOUT_CYCLE.indexOf(log.workout) + 1) % WORKOUT_CYCLE.length];
      log.workout = next;
      log.updatedAt = new Date().toISOString();
      await persistLocal(true);
      render();
    });
  }

  root.querySelectorAll('[data-step-weight]').forEach((btn) => {
    // iOS double-tap callout guard (offline-first-pwa rule)
    btn.addEventListener('touchstart', (e) => { e.preventDefault(); btn.click(); }, { passive: false });
    btn.addEventListener('click', async () => {
      const log = ensureTodayLog(data);
      const delta = parseFloat(btn.dataset.stepWeight);
      log.weightKg = Math.max(30, Math.round((Number(log.weightKg) + delta) * 10) / 10);
      log.updatedAt = new Date().toISOString();
      await persistLocal(true);
      render();
    });
  });

  // Focus events
  root.querySelectorAll('[data-timer-tag]').forEach((btn) => {
    btn.addEventListener('click', () => { ui.timer.tag = btn.dataset.timerTag; render(); });
  });
  root.querySelectorAll('[data-timer-preset]').forEach((btn) => {
    btn.addEventListener('click', () => { setTimer(parseInt(btn.dataset.timerPreset, 10), ui.timer.tag, false); render(); });
  });
  const tToggle = root.querySelector('[data-act="timer-toggle"]');
  if (tToggle) tToggle.addEventListener('click', () => { toggleTimer(); render(); });
  const tReset = root.querySelector('[data-act="timer-reset"]');
  if (tReset) tReset.addEventListener('click', () => { setTimer(ui.timer.mode, ui.timer.tag, false); render(); });

  root.querySelectorAll('[data-log-yt]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const log = ensureTodayLog(data);
      log.ytMins = Math.max(0, (Number(log.ytMins) || 0) + parseInt(btn.dataset.logYt, 10));
      log.updatedAt = new Date().toISOString();
      await persistLocal(true);
      render();
    });
  });

  root.querySelectorAll('[data-inline-bucket]').forEach((btn) => {
    btn.addEventListener('click', () => { ui.inlineBucket = btn.dataset.inlineBucket; render(); });
  });

  const inlineForm = root.querySelector('#inline-capture-form');
  if (inlineForm) {
    inlineForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const inp = root.querySelector('#inline-capture-input');
      const text = inp.value.trim();
      if (!text) return;
      const now = new Date().toISOString();
      data.inbox.unshift({ id: 'cap_' + Date.now(), text, bucket: ui.inlineBucket, done: false, createdAt: now, updatedAt: now });
      await persistLocal(true);
      render();
    });
  }

  root.querySelectorAll('[data-toggle-inbox]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const item = (data.inbox || []).find((i) => i.id === btn.dataset.toggleInbox);
      if (!item) return;
      item.done = !item.done;
      item.updatedAt = new Date().toISOString();
      await persistLocal(true);
      render();
    });
  });

  root.querySelectorAll('[data-del-inbox]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      data.inbox = (data.inbox || []).filter((i) => i.id !== btn.dataset.delInbox);
      await persistLocal(true);
      render();
    });
  });

  // Plan events (Direct In-App Editing)
  root.querySelectorAll('[data-plan-seg]').forEach((btn) => {
    btn.addEventListener('click', () => { ui.planSeg = btn.dataset.planSeg; render(); });
  });
  root.querySelectorAll('[data-cycle-quest]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const q = (data.quests || []).find((x) => x.id === btn.dataset.cycleQuest);
      if (!q) return;
      q.status = nextStatus(q.status);
      await persistLocal(true);
      render();
    });
  });
  root.querySelectorAll('[data-edit-quest]').forEach((btn) => {
    btn.addEventListener('click', () => openQuestDialog(btn.dataset.editQuest));
  });
  const nqBtn = root.querySelector('[data-act="new-quest"]');
  if (nqBtn) nqBtn.addEventListener('click', () => openQuestDialog(null));
  const openQuarterBtn = root.querySelector('[data-act="open-new-quarter"]');
  if (openQuarterBtn) openQuarterBtn.addEventListener('click', openQuarterDialog);

  const toggleMaint = root.querySelector('[data-act="toggle-edit-maint"]');
  if (toggleMaint) toggleMaint.addEventListener('click', () => { ui.editingMaint = !ui.editingMaint; render(); });
  root.querySelectorAll('[data-del-maint]').forEach((el) => {
    el.addEventListener('click', async () => {
      data.maintenance.splice(parseInt(el.dataset.delMaint, 10), 1);
      await persistLocal(true);
      render();
    });
  });
  const addMaintForm = root.querySelector('#add-maint-form');
  if (addMaintForm) {
    addMaintForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const inp = root.querySelector('#add-maint-input');
      const v = inp.value.trim();
      if (!v) return;
      data.maintenance.push(v);
      await persistLocal(true);
      render();
    });
  }

  const toggleBudget = root.querySelector('[data-act="toggle-edit-budget"]');
  if (toggleBudget) toggleBudget.addEventListener('click', () => { ui.editingBudget = !ui.editingBudget; render(); });
  root.querySelectorAll('[data-budget-id]').forEach((inp) => {
    inp.addEventListener('change', async () => {
      const b = (data.budget || []).find((x) => x.id === inp.dataset.budgetId);
      if (!b) return;
      b.hours = Math.max(0, parseFloat(inp.value) || 0);
      await persistLocal(true);
      render();
    });
  });

  root.querySelectorAll('[data-select-day]').forEach((btn) => {
    btn.addEventListener('click', () => { ui.selectedDay = btn.dataset.selectDay; render(); });
  });
  const toggleDay = root.querySelector('[data-act="toggle-edit-day"]');
  if (toggleDay) toggleDay.addEventListener('click', () => { ui.editingDay = !ui.editingDay; render(); });

  root.querySelectorAll('[data-blk-id]').forEach((inp) => {
    inp.addEventListener('change', async () => {
      const blk = (data.blueprint?.[ui.selectedDay] || []).find((x) => x.id === inp.dataset.blkId);
      if (!blk) return;
      blk[inp.dataset.blkField] = inp.value.trim();
      await persistLocal(true);
    });
  });
  root.querySelectorAll('[data-del-blk]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      data.blueprint[ui.selectedDay] = (data.blueprint[ui.selectedDay] || []).filter((x) => x.id !== btn.dataset.delBlk);
      await persistLocal(true);
      render();
    });
  });
  const addBlk = root.querySelector('[data-act="add-day-block"]');
  if (addBlk) {
    addBlk.addEventListener('click', async () => {
      if (!data.blueprint[ui.selectedDay]) data.blueprint[ui.selectedDay] = [];
      data.blueprint[ui.selectedDay].push({ id: 'b_' + Date.now(), time: '18:00–19:00', label: 'New block', tag: 'Focus' });
      await persistLocal(true);
      render();
    });
  }

  // Review events
  const revForm = root.querySelector('#review-form');
  if (revForm) {
    const joyInp = revForm.querySelector('#rev-joy');
    const joyVal = revForm.querySelector('#rev-joy-val');
    if (joyInp && joyVal) {
      joyInp.addEventListener('input', () => { joyVal.textContent = `${joyInp.value} / 10`; ui.reviewSaved = false; });
    }
    revForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(revForm);
      const wk = isoWeekKey();
      const prev = data.weeklyReviews?.[wk] || {};
      data.weeklyReviews[wk] = {
        ...prev,
        wins: [String(fd.get('win0') || '').trim(), String(fd.get('win1') || '').trim()],
        improvement: String(fd.get('improvement') || '').trim(),
        statuses: Object.fromEntries((data.quests || []).map((q) => [q.id, q.status])),
        joy: parseInt(fd.get('joy'), 10) || 7,
        top3: [String(fd.get('top0') || '').trim(), String(fd.get('top1') || '').trim(), String(fd.get('top2') || '').trim()],
        updatedAt: new Date().toISOString()
      };
      ui.reviewSaved = true;
      await persistLocal(true);
      render();
    });
  }

  // Coach events
  const openAiBtn = root.querySelector('[data-act="open-ai-settings"]');
  if (openAiBtn) openAiBtn.addEventListener('click', () => openSettingsDialog('ai'));

  const refInsBtn = root.querySelector('[data-act="refresh-insights"]');
  if (refInsBtn) {
    refInsBtn.addEventListener('click', async () => {
      ui.coachBusy = true;
      ui.coachToast = '';
      render();
      try {
        const result = await generateCoachInsights(data);
        coachLocal.cachedInsight = result;
        coachLocal.insightDataAt = data.updatedAt;
        await persistCoachLocal();
      } catch (err) {
        ui.coachToast = err.message === 'AI_AUTH_ERROR' ? 'API key rejected — check Settings → AI Coach.' : `Coach error: ${err.message}`;
      } finally {
        ui.coachBusy = false;
        render();
      }
    });
  }

  root.querySelectorAll('[data-apply-rec]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const rec = (coachLocal.cachedInsight?.recommendations || []).find((r) => r.id === btn.dataset.applyRec);
      if (!rec || rec.applied) return;
      for (const act of rec.actions || []) applyProposedAction(data, act);
      rec.applied = true;
      ui.coachToast = `Applied: ${rec.title}`;
      await Promise.all([persistLocal(true), persistCoachLocal()]);
      render();
    });
  });

  root.querySelectorAll('[data-discuss-rec]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const inp = root.querySelector('#coach-chat-input');
      if (inp && !inp.disabled) {
        inp.value = `Walk me through "${btn.dataset.discussRec}" — what exact change should I make?`;
        inp.focus();
      }
    });
  });

  const copyPromptBtn = root.querySelector('[data-act="copy-prompt"]');
  if (copyPromptBtn) {
    copyPromptBtn.addEventListener('click', async () => {
      const text = buildClipboardPrompt(data);
      try {
        await navigator.clipboard.writeText(text);
        ui.coachToast = 'Copied 14-day context + tough-love prompt to clipboard.';
      } catch {
        ui.coachToast = 'Clipboard blocked — tap again or export JSON in Settings.';
      }
      render();
    });
  }

  const pinBtn = root.querySelector('[data-act="pin-insight"]');
  if (pinBtn) {
    pinBtn.addEventListener('click', async () => {
      const ins = coachLocal.cachedInsight;
      if (!ins) return;
      const wk = isoWeekKey();
      const prev = data.weeklyReviews?.[wk] || { wins: ['', ''], improvement: '', joy: 7, top3: ['', '', ''] };
      data.weeklyReviews[wk] = {
        ...prev,
        coachSummary: (ins.bullets || []).join(' '),
        updatedAt: new Date().toISOString()
      };
      ui.coachToast = `Pinned Coach verdict to ${wk} Review (syncs to GitHub).`;
      await persistLocal(true);
      render();
    });
  }

  const newChatBtn = root.querySelector('[data-act="new-chat"]');
  if (newChatBtn) {
    newChatBtn.addEventListener('click', async () => {
      coachLocal.messages = [{
        id: 'm_' + Date.now(),
        role: 'coach',
        text: 'Fresh session started (stored on this device only). Dictate a log, brain dump, or schedule/quest edit.'
      }];
      await persistCoachLocal();
      render();
    });
  }

  root.querySelectorAll('[data-act-id]').forEach((cb) => {
    cb.addEventListener('change', async () => {
      const msg = (coachLocal.messages || []).find((m) => m.id === cb.dataset.actMsg);
      const act = msg?.actions?.find((a) => a.id === cb.dataset.actId);
      if (act) act.checked = cb.checked;
      await persistCoachLocal();
      render();
    });
  });

  root.querySelectorAll('[data-apply-msg]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const msg = (coachLocal.messages || []).find((m) => m.id === btn.dataset.applyMsg);
      if (!msg || msg.applied) return;
      const selected = (msg.actions || []).filter((a) => a.checked);
      for (const act of selected) applyProposedAction(data, act);
      msg.applied = true;
      ui.coachToast = `Applied ${selected.length} change${selected.length === 1 ? '' : 's'} and queued sync.`;
      await Promise.all([persistLocal(true), persistCoachLocal()]);
      render();
    });
  });

  const chatForm = root.querySelector('#coach-chat-form');
  if (chatForm) {
    chatForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const inp = root.querySelector('#coach-chat-input');
      const text = inp.value.trim();
      if (!text || ui.coachBusy) return;
      coachLocal.messages.push({ id: 'u_' + Date.now(), role: 'user', text });
      ui.coachBusy = true;
      ui.coachToast = '';
      await persistCoachLocal();
      render();
      try {
        const replyMsg = await sendCoachTurn(data, coachLocal.messages.slice(0, -1), text);
        coachLocal.messages.push(replyMsg);
        await persistCoachLocal();
      } catch (err) {
        coachLocal.messages.push({
          id: 'err_' + Date.now(),
          role: 'coach',
          text: err.message === 'AI_AUTH_ERROR'
            ? 'API key was rejected (401/403). Check Settings → AI Coach.'
            : `Request failed (${err.message}). Your message is saved locally; try again or use Copy Context.`
        });
        await persistCoachLocal();
      } finally {
        ui.coachBusy = false;
        render();
        const sc = document.getElementById('app-main');
        sc.scrollTop = sc.scrollHeight;
      }
    });
  }
}

// ---------- Native <dialog> Modals ----------
const captureDialog = document.getElementById('capture-dialog');
const questDialog = document.getElementById('quest-dialog');
const quarterDialog = document.getElementById('quarter-dialog');
const settingsDialog = document.getElementById('settings-dialog');

function styleCaptureBuckets() {
  document.querySelectorAll('[data-cap-bucket]').forEach((btn) => {
    btn.classList.toggle('btn-soft', btn.dataset.capBucket === ui.captureBucket);
  });
}

function openQuestDialog(questId) {
  const q = questId ? (data.quests || []).find((x) => x.id === questId) : null;
  document.getElementById('quest-dlg-title').textContent = q ? 'Edit Quest' : 'Add Quest';
  document.getElementById('q-id').value = q ? q.id : '';
  document.getElementById('q-title').value = q ? q.title : '';
  document.getElementById('q-tier').value = q ? q.tier : 'Side Quest';
  document.getElementById('q-status').value = q ? q.status : 'green';
  document.getElementById('q-target').value = q ? q.target : '';
  document.getElementById('q-phase').value = q ? (q.phase || '') : '';
  document.getElementById('q-why').value = q ? (q.why || '') : '';
  document.getElementById('q-antigoal').value = q ? (q.antiGoal || '') : '';
  document.getElementById('q-moves').value = q ? (q.moves || []).join('\n') : '';
  document.getElementById('q-obstacle').value = q ? (q.woop?.obstacle || '') : '';
  document.getElementById('q-plan').value = q ? (q.woop?.plan || '') : '';
  document.getElementById('q-delete-btn').hidden = !q;
  questDialog.showModal();
}

function openQuarterDialog() {
  const curr = data.profile.quarter || '2027-Q1';
  const nextGuess = curr.replace(/Q([1-4])$/, (_, n) => (n === '4' ? 'Q1' : `Q${Number(n) + 1}`));
  document.getElementById('nq-label').value = nextGuess === curr ? '2027-Q2' : nextGuess;
  document.getElementById('nq-start').value = dateKey();
  document.getElementById('nq-weight').value = Math.max(50, Number((data.profile.q1TargetWeightKg - 4).toFixed(1)));
  quarterDialog.showModal();
}

function renderSettingsUI() {
  document.querySelectorAll('[data-set-tab]').forEach((btn) => {
    btn.classList.toggle('btn-primary', btn.dataset.setTab === ui.settingsTab);
  });
  document.getElementById('set-pane-general').hidden = ui.settingsTab !== 'general';
  document.getElementById('ai-settings-form').hidden = ui.settingsTab !== 'ai';
  document.getElementById('set-pane-sync').hidden = ui.settingsTab !== 'sync';

  // Theme picker
  const prefs = loadThemePrefs();
  document.getElementById('palette-picker').innerHTML = PALETTES.map((p) => `
    <button type="button" class="chip ${prefs.palette === p.id ? 'active' : ''}" data-pick-palette="${p.id}">
      <span class="palette-swatch" style="background:${p.light};"></span>
      <span>${p.name}</span>
    </button>
  `).join('');
  document.querySelectorAll('[data-pick-palette]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cur = loadThemePrefs();
      applyTheme(btn.dataset.pickPalette, cur.mode);
      renderSettingsUI();
    });
  });
  document.querySelectorAll('[data-mode-pick]').forEach((btn) => {
    btn.classList.toggle('btn-soft', btn.dataset.modePick === prefs.mode);
  });

  // Core Guardrails
  document.getElementById('gr-bedtime').value = data.profile.bedtimeCutoff || '22:45';
  document.getElementById('gr-sleep-pct').value = data.profile.sleepTargetPct ?? 80;
  document.getElementById('gr-target-wt').value = data.profile.q1TargetWeightKg ?? 72.0;
  document.getElementById('gr-yt-hrs').value = ((data.profile.ytWeeklyCapMins || 270) / 60).toFixed(1);

  // AI settings
  const aiCfg = loadAIConfig();
  document.querySelectorAll('[data-ai-preset]').forEach((btn) => {
    btn.classList.toggle('btn-soft', btn.dataset.aiPreset === aiCfg.provider);
  });
  document.getElementById('ai-url').value = aiCfg.url || '';
  document.getElementById('ai-model').value = aiCfg.model || '';
  document.getElementById('ai-key').value = aiCfg.apiKey || '';

  // GitHub settings
  const ghCfg = loadGitHubConfig();
  document.getElementById('gh-owner').value = ghCfg.owner || '';
  document.getElementById('gh-repo').value = ghCfg.repo || 'questos-2027-data';
  document.getElementById('gh-token').value = ghCfg.token || '';
}

function openSettingsDialog(tab = 'general') {
  ui.settingsTab = tab;
  document.getElementById('settings-toast').textContent = '';
  renderSettingsUI();
  settingsDialog.showModal();
}

function setSettingsToast(msg) {
  document.getElementById('settings-toast').textContent = msg;
}

function wireGlobalShell() {
  document.querySelectorAll('.nav-ico').forEach((el) => { el.innerHTML = ICONS[el.dataset.ico]; });
  document.getElementById('ico-plus-top').innerHTML = ICONS.plus;

  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      ui.tab = btn.dataset.tab;
      ui.reviewSaved = false;
      render();
    });
  });

  document.querySelectorAll('[data-close-dlg]').forEach((btn) => {
    btn.addEventListener('click', () => document.getElementById(btn.dataset.closeDlg)?.close());
  });

  // Safari fallback for closedby="any" (modern-web-guidance)
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e, dlg) => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    [captureDialog, questDialog, quarterDialog, settingsDialog].forEach((dlg) => {
      let downOut = false;
      dlg.addEventListener('pointerdown', (e) => { downOut = outside(e, dlg); });
      dlg.addEventListener('pointerup', (e) => { if (downOut && outside(e, dlg)) dlg.close(); });
    });
  }

  // Quick Capture
  document.getElementById('open-capture-btn').addEventListener('click', () => {
    styleCaptureBuckets();
    captureDialog.showModal();
    document.getElementById('capture-input').focus();
  });
  document.querySelectorAll('[data-cap-bucket]').forEach((btn) => {
    btn.addEventListener('click', () => { ui.captureBucket = btn.dataset.capBucket; styleCaptureBuckets(); });
  });
  document.getElementById('capture-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const inp = document.getElementById('capture-input');
    const text = inp.value.trim();
    if (!text) return;
    const now = new Date().toISOString();
    data.inbox.unshift({ id: 'cap_' + Date.now(), text, bucket: ui.captureBucket, done: false, createdAt: now, updatedAt: now });
    inp.value = '';
    captureDialog.close();
    await persistLocal(true);
    render();
  });

  // Quest Editor
  document.getElementById('quest-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('q-id').value.trim();
    const moves = document.getElementById('q-moves').value.split('\n').map((s) => s.trim()).filter(Boolean);
    const payload = {
      id: id || 'q_' + Date.now(),
      title: document.getElementById('q-title').value.trim(),
      tier: document.getElementById('q-tier').value.trim() || 'Side Quest',
      status: document.getElementById('q-status').value,
      target: document.getElementById('q-target').value.trim(),
      phase: document.getElementById('q-phase').value.trim(),
      why: document.getElementById('q-why').value.trim(),
      antiGoal: document.getElementById('q-antigoal').value.trim(),
      moves,
      woop: {
        obstacle: document.getElementById('q-obstacle').value.trim(),
        plan: document.getElementById('q-plan').value.trim()
      }
    };
    const idx = (data.quests || []).findIndex((x) => x.id === payload.id);
    if (idx >= 0) data.quests[idx] = payload;
    else data.quests.push(payload);
    questDialog.close();
    await persistLocal(true);
    render();
  });

  document.getElementById('q-delete-btn').addEventListener('click', async () => {
    const id = document.getElementById('q-id').value;
    if (!id) return;
    data.quests = (data.quests || []).filter((x) => x.id !== id);
    questDialog.close();
    await persistLocal(true);
    render();
  });

  // Start New Quarter
  document.getElementById('quarter-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    archiveAndStartNewQuarter(data, {
      quarter: document.getElementById('nq-label').value.trim(),
      quarterStart: document.getElementById('nq-start').value,
      q1TargetWeightKg: parseFloat(document.getElementById('nq-weight').value)
    });
    quarterDialog.close();
    await persistLocal(true);
    render();
  });

  // Settings dialog
  document.getElementById('open-settings-btn').addEventListener('click', () => {
    openSettingsDialog(isGitHubConfigured() ? 'general' : 'sync');
  });
  document.querySelectorAll('[data-set-tab]').forEach((btn) => {
    btn.addEventListener('click', () => { ui.settingsTab = btn.dataset.setTab; setSettingsToast(''); renderSettingsUI(); });
  });
  document.querySelectorAll('[data-mode-pick]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cur = loadThemePrefs();
      applyTheme(cur.palette, btn.dataset.modePick);
      renderSettingsUI();
    });
  });

  document.getElementById('guardrails-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    data.profile.bedtimeCutoff = document.getElementById('gr-bedtime').value || '22:45';
    data.profile.sleepTargetPct = parseInt(document.getElementById('gr-sleep-pct').value, 10) || 80;
    data.profile.q1TargetWeightKg = parseFloat(document.getElementById('gr-target-wt').value) || data.profile.q1TargetWeightKg;
    data.profile.ytWeeklyCapMins = Math.round((parseFloat(document.getElementById('gr-yt-hrs').value) || 4.5) * 60);
    await persistLocal(true);
    setSettingsToast('Guardrails saved & queued for sync.');
    render();
  });

  // AI Presets & Save
  document.querySelectorAll('[data-ai-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.aiPreset;
      const cur = loadAIConfig();
      cur.provider = p;
      cur.url = AI_PRESETS[p].url;
      cur.model = AI_PRESETS[p].model;
      saveAIConfig(cur);
      renderSettingsUI();
    });
  });

  document.getElementById('ai-settings-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const cur = loadAIConfig();
    saveAIConfig({
      provider: cur.provider,
      url: document.getElementById('ai-url').value.trim(),
      model: document.getElementById('ai-model').value.trim(),
      apiKey: document.getElementById('ai-key').value.trim()
    });
    setSettingsToast('AI Coach settings saved on this device.');
    render();
  });

  // GitHub Sync Connect / Push / Export / Import
  document.getElementById('gh-settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const cfg = {
      owner: document.getElementById('gh-owner').value.trim(),
      repo: document.getElementById('gh-repo').value.trim(),
      path: 'data.json',
      branch: 'main',
      token: document.getElementById('gh-token').value.trim()
    };
    saveGitHubConfig(cfg);
    await requestPersistence();
    setSettingsToast('Connecting to private repo…');
    try {
      const remote = await pullFromGitHub(cfg);
      if (remote.data) {
        // Pull remote as source of truth on initial connect (or merge if local has logs)
        const hasLocalLogs = Object.keys(data.dailyLogs || {}).length > 0;
        data = hasLocalLogs ? mergeData(data, remote.data) : remote.data;
        syncMeta = { sha: remote.sha, dirty: hasLocalLogs, lastSyncedAt: new Date().toISOString() };
        await Promise.all([idbSet('appData', data), idbSet('syncMeta', syncMeta)]);
        if (hasLocalLogs) await flushSyncOutbox(false);
        ui.syncState = 'synced';
        setSettingsToast(`Connected & loaded ${cfg.owner}/${cfg.repo}.`);
      } else {
        syncMeta = { sha: null, dirty: true, lastSyncedAt: null };
        await flushSyncOutbox(false);
        setSettingsToast(`Initialized data.json in ${cfg.owner}/${cfg.repo}.`);
      }
      updateSyncBadge();
      render();
    } catch (err) {
      ui.syncState = err.message === 'AUTH_EXPIRED' ? 'auth_error' : 'error';
      updateSyncBadge();
      setSettingsToast(err.message === 'AUTH_EXPIRED' ? 'Token unauthorized (401) — verify repo Contents R/W scope.' : `Sync error: ${err.message}`);
    }
  });

  document.getElementById('gh-push-now-btn').addEventListener('click', async () => {
    setSettingsToast('Syncing…');
    await flushSyncOutbox(true);
    setSettingsToast(ui.syncState === 'synced' ? 'Synced cleanly with GitHub.' : `Sync status: ${ui.syncState}`);
  });

  document.getElementById('export-csv-btn').addEventListener('click', () => {
    triggerDownload(`questos-${data.profile.quarter || '2027'}.csv`, buildDailyLogsCSV(data), 'text/csv;charset=utf-8');
    setSettingsToast('Downloaded CSV (ready for Google Sheets).');
  });

  document.getElementById('export-json-btn').addEventListener('click', () => {
    triggerDownload(`questos-backup-${dateKey()}.json`, JSON.stringify(data, null, 2), 'application/json');
    setSettingsToast('Downloaded JSON backup.');
  });

  document.getElementById('import-json-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (!parsed || !parsed.profile || !Array.isArray(parsed.quests)) throw new Error('Invalid QuestOS JSON');
      data = parsed;
      await persistLocal(true);
      setSettingsToast('Imported JSON backup successfully.');
      render();
    } catch (err) {
      setSettingsToast(`Import failed: ${err.message}`);
    }
    e.target.value = '';
  });

  // Auto theme listener
  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      const cur = loadThemePrefs();
      if (cur.mode === 'auto') applyTheme(cur.palette, 'auto');
    });
  }
}

// ---------- Service Worker Updates & Install Prompt (offline-first-pwa rules) ----------
function wireOfflineAndUpdates() {
  const showUpdateBanner = () => {
    document.getElementById('update-banner').hidden = false;
  };
  document.getElementById('update-refresh-btn').addEventListener('click', () => location.reload());

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data?.type === 'SW_HTML_UPDATED') showUpdateBanner();
    });

    // Compare controller scriptURL before & after to avoid false banner on scope handover
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      const nextURL = navigator.serviceWorker.controller?.scriptURL || null;
      if (window.__swPrevScriptURL && nextURL && nextURL === window.__swPrevScriptURL) {
        showUpdateBanner();
      }
      window.__swPrevScriptURL = nextURL;
    });

    const checkSWUpdate = () => {
      window.__swRegPromise?.then((reg) => reg?.update?.()).catch(() => {});
    };
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        checkSWUpdate();
        flushSyncOutbox(true);
      }
    });
    setInterval(checkSWUpdate, 3600000);
  }

  window.addEventListener('online', () => flushSyncOutbox(true));
  window.addEventListener('offline', () => { ui.syncState = 'offline'; updateSyncBadge(); });

  // Non-standalone install hint (never runs when installed)
  const isStandalone = document.documentElement.classList.contains('is-standalone');
  if (!isStandalone && !localStorage.getItem(INSTALL_DISMISS_KEY)) {
    const banner = document.getElementById('install-banner');
    const actionBtn = document.getElementById('install-action-btn');
    const hintText = document.getElementById('install-hint-text');

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      actionBtn.hidden = false;
      banner.hidden = false;
    });

    actionBtn.addEventListener('click', async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      banner.hidden = true;
    });

    // iOS Safari Share-sheet hint on mobile only
    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
    if (isIOS) {
      hintText.textContent = 'Install on iPhone: tap Share → Add to Home Screen.';
      banner.hidden = false;
    }

    document.getElementById('install-dismiss-btn').addEventListener('click', () => {
      localStorage.setItem(INSTALL_DISMISS_KEY, '1');
      banner.hidden = true;
    });
  }
}

// ---------- Boot ----------
async function init() {
  const savedData = await idbGet('appData');
  const savedMeta = await idbGet('syncMeta');
  const savedCoach = await idbGet('coachLocal');

  if (savedData && savedData.profile) data = savedData;
  if (savedMeta) syncMeta = savedMeta;
  if (savedCoach && Array.isArray(savedCoach.messages)) coachLocal = savedCoach;

  const theme = loadThemePrefs();
  applyTheme(theme.palette, theme.mode);

  wireGlobalShell();
  wireOfflineAndUpdates();
  updateSyncBadge();
  render();

  if (isGitHubConfigured() && navigator.onLine) {
    flushSyncOutbox(true);
  }
}

init();
