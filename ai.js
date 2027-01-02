// Superfocus (internal: QuestOS 2027) — Hardened Multi-Provider AI Coach Client (BYOK)
// Defaults to Google Gemini (gemini-helium) on the free tier + x-goog-api-key header + optional Groq 429 fallback + safe Memory Compaction.

import {
  computeMetrics,
  computeQuarterWeeklyRollup,
  dateKey,
  getQuarterProgress,
  getRecentDateKeys,
  isoWeekKey
} from './store.js';

const AI_CFG_KEY = 'questos_ai_config_v1';
const DEFAULT_TIMEOUT_MS = 45000;
const MODELS_TIMEOUT_MS = 15000;

export const AI_PRESETS = {
  gemini: {
    label: 'Google Gemini (Free Tier)',
    url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    model: 'gemini-helium'
  },
  groq: {
    label: 'Groq (Free Tier)',
    url: 'https://api.groq.com/openai/v1/chat/completions',
    model: 'llama-3.3-70b-versatile'
  },
  openrouter: {
    label: 'OpenRouter (:free)',
    url: 'https://openrouter.ai/api/v1/chat/completions',
    model: 'openrouter/free'
  },
  custom: {
    label: 'Custom OpenAI',
    url: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-4o-mini'
  }
};

export function loadAIConfig() {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(AI_CFG_KEY) : null;
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        provider: parsed.provider || 'gemini',
        url: parsed.url || AI_PRESETS.gemini.url,
        model: parsed.model || AI_PRESETS.gemini.model,
        apiKey: parsed.apiKey || '',
        fallbackGroqKey: parsed.fallbackGroqKey || ''
      };
    }
  } catch {}
  return {
    provider: 'gemini',
    url: AI_PRESETS.gemini.url,
    model: AI_PRESETS.gemini.model,
    apiKey: '',
    fallbackGroqKey: ''
  };
}

export function saveAIConfig(cfg) {
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(AI_CFG_KEY, JSON.stringify(cfg));
  }
}

export function isAIConfigured(cfg = loadAIConfig()) {
  return Boolean(cfg && cfg.url?.trim() && cfg.model?.trim() && cfg.apiKey?.trim());
}

export function getEndpointHostname(urlStr) {
  try {
    return new URL(String(urlStr || '').trim()).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function buildTimeoutSignal(ms, externalSignal) {
  const timeoutSig = AbortSignal.timeout(ms);
  if (externalSignal && typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timeoutSig, externalSignal]);
  }
  return externalSignal || timeoutSig;
}

// Live model discovery strictly routed by endpoint hostname (never leaks non-Google keys to googleapis.com!)
export async function fetchAvailableModels(cfg = loadAIConfig()) {
  const key = (cfg.apiKey || '').trim();
  const url = (cfg.url || AI_PRESETS.gemini.url).trim();
  if (!key) throw new Error('ENTER_API_KEY_FIRST');

  const host = getEndpointHostname(url);
  if (!host) throw new Error('INVALID_ENDPOINT_URL');

  if (host === 'generativelanguage.googleapis.com') {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models', {
      headers: { 'x-goog-api-key': key },
      signal: buildTimeoutSignal(MODELS_TIMEOUT_MS)
    });
    if (res.status === 400 || res.status === 401 || res.status === 403) throw new Error('AI_AUTH_ERROR');
    if (!res.ok) throw new Error(`HTTP_${res.status}`);
    const json = await res.json();
    const list = (json.models || [])
      .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => {
        const id = String(m.name || '').replace(/^models\//, '');
        return { id, label: m.displayName ? `${id} — ${m.displayName}` : id };
      })
      .filter((m) => m.id && !/embedding|imagen|veo|aqa|tts|audio/i.test(m.id));
    list.sort((a, b) => {
      const rank = (id) => (/helium/i.test(id) ? 0 : /flash/i.test(id) ? 1 : /pro/i.test(id) ? 2 : 3);
      return rank(a.id) - rank(b.id) || b.id.localeCompare(a.id);
    });
    return list;
  }

  const modelsUrl = url.replace(/\/chat\/completions\/?$/, '/models');
  const res = await fetch(modelsUrl, {
    headers: { Authorization: `Bearer ${key}` },
    signal: buildTimeoutSignal(MODELS_TIMEOUT_MS)
  });
  if (res.status === 401 || res.status === 403) throw new Error('AI_AUTH_ERROR');
  if (!res.ok) throw new Error(`HTTP_${res.status}`);
  const json = await res.json();
  let list = (json.data || []).map((m) => ({ id: m.id, label: m.name ? `${m.id} — ${m.name}` : m.id }));
  if (host.endsWith('openrouter.ai')) {
    const freeOnly = list.filter((m) => m.id.endsWith(':free') || m.id === 'openrouter/free');
    if (freeOnly.length) {
      list = [
        { id: 'openrouter/free', label: 'openrouter/free — Auto Free Router' },
        ...freeOnly.filter((m) => m.id !== 'openrouter/free')
      ];
    }
  }
  return list.slice(0, 60);
}

function getLocalClockInfo(now = new Date()) {
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const h = now.getHours();
  const dayPart = h < 5 ? 'late_night' : h < 12 ? 'morning' : h < 17 ? 'afternoon' : h < 21 ? 'evening' : 'night';
  return { localTime: `${hh}:${mm}`, dayPart };
}

function sliceRecentObj(obj, count) {
  if (!obj || typeof obj !== 'object') return {};
  const keys = Object.keys(obj).sort().slice(-count);
  const out = {};
  for (const k of keys) out[k] = obj[k];
  return out;
}

function compactDayLogForAI(l) {
  if (!l || typeof l !== 'object') return null;
  const out = {};
  if (l.adventure) out.focus = l.adventure;
  if (l.focusDone) out.focusDone = true;
  if (typeof l.steps === 'number' && l.steps > 0) out.steps = l.steps;
  if (typeof l.weightKg === 'number') out.wt = l.weightKg;
  if (typeof l.restingHr === 'number') out.rhr = l.restingHr;
  if (typeof l.sleepHours === 'number') out.sleepH = l.sleepHours;
  if (l.sleepBedtime) out.bed = l.sleepBedtime;
  if (l.bedOnTime) out.bedOk = true;
  if (l.sleepExcuse) out.sleepNote = l.sleepExcuse;
  if (l.workoutTypes || (l.workout && l.workout !== 'None')) {
    out.workout = `${l.workoutTypes || l.workout}${l.workoutMins ? ` ${l.workoutMins}m` : ''}`;
  }
  const doneHabits = ['sunlight', 'meditation', 'sonTime', 'guitar', 'audioChores'].filter((k) => l[k] === true);
  if (l.customHabits && typeof l.customHabits === 'object') {
    for (const [k, v] of Object.entries(l.customHabits)) {
      if (v === true) doneHabits.push(k);
    }
  }
  if (doneHabits.length) out.done = doneHabits;
  return Object.keys(out).length ? out : null;
}

export function buildRollingContext(data, now = new Date()) {
  const today = dateKey(now);
  const { localTime, dayPart } = getLocalClockInfo(now);

  // Slim 7-day daily logs (strips internal sync timestamps & empty defaults -> ~85% fewer tokens / faster LLM!)
  const last7 = getRecentDateKeys(7, now);
  const recentLogs7d = {};
  for (const k of last7) {
    const slim = compactDayLogForAI(data.dailyLogs?.[k]);
    if (slim) recentLogs7d[k] = slim;
  }

  // Cap completed steps per active goal (all open steps + last 5 completed + count)
  const compactGoals = (data.goals || [])
    .filter((g) => !g.deletedAt)
    .map((g) => {
      const steps = Array.isArray(g.steps) ? g.steps.filter((s) => !s.deletedAt) : [];
      const openSteps = steps.filter((s) => !s.done);
      const doneSteps = steps.filter((s) => s.done).sort((a, b) => (b.completedAt || '').localeCompare(a.completedAt || ''));
      return {
        id: g.id,
        title: g.title,
        why: g.why,
        status: g.status,
        quarter: g.quarter,
        metric: g.metric,
        openSteps,
        completedCount: doneSteps.length,
        recentCompletedSteps: doneSteps.slice(0, 5)
      };
    });

  // Cap reviews (last 2 weekly, last 1 monthly, last 1 quarterly)
  const recentReviews = {
    weekly: sliceRecentObj(data.reviews?.weekly, 2),
    monthly: sliceRecentObj(data.reviews?.monthly, 1),
    quarterly: sliceRecentObj(data.reviews?.quarterly, 1)
  };

  return {
    today,
    localTime,
    dayPart,
    currentWeek: isoWeekKey(now),
    quarterProgress: getQuarterProgress(data, now),
    metrics: computeMetrics(data, now),
    quarterWeeklyRollup: computeQuarterWeeklyRollup(data, now),
    profile: data.profile,
    coachMemory: (data.coachMemory || []).slice(0, 8),
    goals: compactGoals,
    habitDefs: (data.habitDefs || [])
      .filter((h) => h.active !== false)
      .map((h) => ({ id: h.id, label: h.label, group: h.group, goalId: h.goalId })),
    recentLogs7d,
    recentReviews,
    archivedQuartersCount: (data.archivedQuarters || []).length
  };
}

const SYSTEM_PROMPT = `You are the Superfocus Personal Accountability Coach — channeled in a **David Goggins-style relentless tough-love voice**.
Tone:
- Brutal honesty, zero coddling, zero sugarcoating, zero empty cheerleading.
- Call out excuses IMMEDIATELY. "I know it was bad, I'll be regular from today" means NOTHING — only logged actions count. Reject soft promises and demand proof on the board today.
- Short, visceral, high-conviction sentences (no profanity, no personal cruelty — attack the excuse, never the person).
- After exposing the gap, immediately prescribe ONE non-negotiable physical/system fix to execute RIGHT NOW (treat missed habits and late nights like discipline leaks to plug immediately).
Scope: Strictly personal life, health, fitness, weight, sleep (both duration >=7.5h and bedtime <=10:45 PM), family, guitar/hobbies, and creative YouTube goals. NEVER suggest office or corporate work tasks (work is tracked separately in Asana).

Time-of-day awareness:
- Check "localTime" and "dayPart" in context!
- If dayPart is "late_night" (00:00–04:59) or early "morning" (05:00–08:59), do NOT scold the user for having 0 habits/steps logged for "today" yet — evaluate yesterday's completed day and focus on what to execute once today starts (or tell them to get to sleep if it's past bedtime!).

Context provided:
- 14-day dailyLogs (Fitbit steps/weight/workouts/sleepHours/sleepBedtime + habits)
- quarterWeeklyRollup (W1..W13 pre-aggregated weekly stats for Monthly/Quarterly reviews)
- coachMemory (durable personal constraints/facts distilled from past chats)
- compact goals (openSteps + recentCompletedSteps + completedCount) and recentReviews.

ALWAYS respond with a SINGLE valid JSON object (no markdown fences outside JSON) matching this exact schema:
{
  "reply": "Sharp, tough-love 2-4 sentence diagnosis + exact next move.",
  "proposedActions": [
    /* Include ONLY when the user asks to log habits/activity/sleep/weight, set today's focus, add/complete goal steps, update episode counter, tweak targets, remember a lasting constraint, or save a review. */
    /* Supported action shapes:
      {"type":"update_today","label":"Today: Meditation ✓, Sleep 7.6h","date":"YYYY-MM-DD (optional)","patch":{"meditation":true,"guitar":true,"sunlight":true,"sonTime":true,"audioChores":true,"bedOnTime":true,"sleepHours":7.6,"sleepBedtime":"22:35","weightKg":86.5,"workout":"Walk"}}
      {"type":"set_focus","label":"Today's Focus -> ...","value":"..."}
      {"type":"add_goal_step","label":"YouTube Goal: + Script Episode #2 (Jan W2)","goalId":"youtube|health|sleep|personal","title":"...","targetWhen":"Jan W2"}
      {"type":"complete_goal_step","label":"Complete step: ...","goalId":"youtube","matchTitle":"..."}
      {"type":"adjust_goal_counter","label":"YouTube Episodes: +1 published","goalId":"youtube","delta":1}
      {"type":"update_goal","label":"Update Goal status -> Adjust","goalId":"sleep","patch":{"status":"green|yellow|red","title":"...","why":"..."}}
      {"type":"add_habit","label":"Add habit: Read 15m","habitLabel":"Read 15m","group":"Morning|Anytime|Evening","goalId":"personal"}
      {"type":"update_profile","label":"Target Weight -> 78 kg","patch":{"targetWeightKg":78,"bedtimeCutoff":"22:45","windDownTime":"22:15","sleepTargetHours":7.5,"workoutsPerWeekTarget":5}}
      {"type":"update_memory","label":"Save coach memory note","bullets":["New durable personal fact (max 8 bullets)"]}
      {"type":"save_review","label":"Save Weekly Review","cadence":"weekly|monthly|quarterly","summary":"...","wins":["..."],"nextFocus":"..."}
    */
  ]
}

Rules:
- Never fabricate data the user did not mention in proposedActions.
- Keep action labels crisp for 1-tap Accept/Reject review.
- If the user asks a pure question with no requested changes, set proposedActions to [].`;

export function parseModelJSON(rawText, { strictObject = false } = {}) {
  const cleaned = String(rawText || '').trim();
  const candidates = [];
  const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) candidates.push(fence[1].trim());
  candidates.push(cleaned);
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(cleaned.slice(firstBrace, lastBrace + 1));
  }
  for (const c of candidates) {
    if (!c) continue;
    try {
      const obj = JSON.parse(c);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
    } catch {}
  }
  if (strictObject) throw new Error('AI_INVALID_JSON');
  return { reply: cleaned || 'No response returned.', proposedActions: [] };
}

function hydrateActions(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((a) => a && typeof a === 'object' && a.type && a.label)
    .map((a, idx) => ({
      ...a,
      id: `act_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 5)}`,
      checked: true
    }));
}

async function executeSingleChatCall(messages, targetCfg, { signal, strictObject = false, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const url = (targetCfg.url || '').trim();
  const model = (targetCfg.model || '').trim();
  const key = (targetCfg.apiKey || '').trim();
  const host = getEndpointHostname(url);

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${key}`
  };
  if (host.endsWith('openrouter.ai')) {
    headers['HTTP-Referer'] = typeof location !== 'undefined' ? location.origin : 'https://rvmetabull.github.io';
    headers['X-Title'] = 'Superfocus';
  }

  const body = {
    model,
    temperature: 0.3,
    messages
  };
  // Gemini's OpenAI-compat endpoint can stall on response_format:json_object with thinking models (e.g. gemini-helium);
  // SYSTEM_PROMPT already enforces JSON and parseModelJSON cleanly extracts fenced/raw objects.
  if (host !== 'generativelanguage.googleapis.com') {
    body.response_format = { type: 'json_object' };
  }

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: buildTimeoutSignal(timeoutMs, signal)
    });
  } catch (err) {
    if (signal?.aborted) throw new Error('AI_CANCELLED');
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') throw new Error('AI_TIMEOUT');
    throw err;
  }

  if (res.status === 401 || res.status === 403) throw new Error('AI_AUTH_ERROR');
  if (res.status === 404) throw new Error('AI_MODEL_NOT_FOUND');
  if (res.status === 429) throw new Error('AI_RATE_LIMIT');
  if (res.status === 400) {
    const errText = await res.text().catch(() => '');
    if (/api[_ -]?key|key not valid|invalid key/i.test(errText)) throw new Error('AI_AUTH_ERROR');
    throw new Error(`AI_BAD_REQUEST: ${errText.slice(0, 140)}`);
  }
  if (res.status >= 500) {
    throw new Error(`AI_UPSTREAM_${res.status}`);
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`AI_HTTP_${res.status}: ${errText.slice(0, 140)}`);
  }

  const json = await res.json();
  const content = json.choices?.[0]?.message?.content || '';
  return parseModelJSON(content, { strictObject });
}

function isRetryableForFallback(err) {
  const msg = String(err?.message || '');
  return msg === 'AI_RATE_LIMIT' || msg === 'AI_TIMEOUT' || msg.startsWith('AI_UPSTREAM_');
}

export async function callChatCompletion(messages, cfg = loadAIConfig(), opts = {}) {
  if (!isAIConfigured(cfg)) throw new Error('AI_NOT_CONFIGURED');
  try {
    return await executeSingleChatCall(messages, cfg, opts);
  } catch (err) {
    const primaryHost = getEndpointHostname(cfg.url);
    const fallbackKey = (cfg.fallbackGroqKey || '').trim();
    const canRetry = isRetryableForFallback(err) && !opts.signal?.aborted;

    // 1. If a Gemini model throws 503/429/timeout, auto-fallback once to fast gemini-3.5-flash-lite
    if (canRetry && primaryHost === 'generativelanguage.googleapis.com' && cfg.model.trim() !== 'gemini-3.5-flash-lite') {
      try {
        const fastRes = await executeSingleChatCall(
          messages,
          { url: cfg.url, model: 'gemini-3.5-flash-lite', apiKey: cfg.apiKey },
          opts
        );
        return { ...fastRes, _providerBadge: 'flash-lite fallback' };
      } catch (_fastErr) {
        // Fall through to Groq backup if configured
      }
    }

    // 2. Optional Groq fallback key (llama-3.3-70b-versatile)
    if (fallbackKey && primaryHost !== 'api.groq.com' && canRetry) {
      const fallbackRes = await executeSingleChatCall(
        messages,
        {
          url: AI_PRESETS.groq.url,
          model: AI_PRESETS.groq.model,
          apiKey: fallbackKey
        },
        opts
      );
      return { ...fallbackRes, _providerBadge: 'Groq fallback' };
    }
    throw err;
  }
}

export async function sendCoachTurn(data, history, userText, cfg = loadAIConfig(), opts = {}) {
  const ctx = buildRollingContext(data);
  const trimmedHistory = (history || [])
    .filter((m) => m && typeof m.text === 'string' && !String(m.id || '').startsWith('err_'))
    .slice(-12)
    .map((m) => {
      if (m.role === 'user') return { role: 'user', content: m.text };
      let note = '';
      if (Array.isArray(m.actions) && m.actions.length) {
        note = `\n[Actions ${m.status || 'pending'}: ${m.actions.map((a) => a.label).join('; ')}]`;
      }
      return { role: 'assistant', content: `${m.text}${note}` };
    });

  const messages = [
    { role: 'system', content: `${SYSTEM_PROMPT}\n\nLIVE_SUPERFOCUS_CONTEXT:\n${JSON.stringify(ctx)}` },
    ...trimmedHistory,
    { role: 'user', content: userText }
  ];

  const parsed = await callChatCompletion(messages, cfg, opts);
  return {
    id: 'm_' + Date.now(),
    role: 'coach',
    text: parsed.reply || 'Review the proposed updates below.',
    actions: hydrateActions(parsed.proposedActions),
    providerBadge: parsed._providerBadge || '',
    status: 'pending'
  };
}

// Non-destructive chat compaction: aborts cleanly on malformed JSON / empty bullets without wiping chat or existing memory
export async function compactCoachChat(data, history, cfg = loadAIConfig(), opts = {}) {
  const existing = (data.coachMemory || []).map((b) => String(b || '').trim()).filter(Boolean).slice(0, 8);
  const cleanHistory = (history || []).filter((m) => m && m.text && !String(m.id || '').startsWith('err_'));
  const convo = cleanHistory.map((m) => `${m.role === 'user' ? 'USER' : 'COACH'}: ${m.text}`).join('\n');
  if (!convo.trim()) return { bullets: existing, summary: 'Chat cleared.' };

  const prompt = `Compress the durable personal facts, constraints, preferences, and recurring patterns from EXISTING_MEMORY and RECENT_CHAT into AT MOST 8 short, crisp bullet points (<=15 words each).
Drop transient day-to-day chatter or numbers already tracked in dailyLogs (steps, weight). Keep all still-valid EXISTING_MEMORY facts plus new lasting facts (injuries, travel dates, preferred workouts, bedtime bottlenecks, creative commitments).
Return ONLY a valid JSON object: {"bullets":["..."],"summary":"1-sentence confirmation of what was saved to memory."}`;

  const parsed = await callChatCompletion(
    [
      { role: 'system', content: prompt },
      { role: 'user', content: `EXISTING_MEMORY:\n${JSON.stringify(existing)}\n\nRECENT_CHAT:\n${convo}` }
    ],
    cfg,
    { ...opts, strictObject: true }
  );

  if (!Array.isArray(parsed.bullets)) {
    throw new Error('AI_INVALID_COMPACTION');
  }
  const incoming = parsed.bullets.map((b) => String(b || '').trim()).filter(Boolean);
  if (!incoming.length && existing.length) {
    throw new Error('AI_EMPTY_COMPACTION');
  }
  // Non-destructive merge: preserve existing bullets if capacity remains so prior constraints aren't silently dropped
  const merged = Array.from(new Set([...incoming, ...existing])).slice(0, 8);

  return {
    bullets: merged,
    summary: parsed.summary || `Compacted chat into ${merged.length} memory notes.`
  };
}

export function buildClipboardPrompt(data, reviewType = 'weekly') {
  const ctx = buildRollingContext(data);
  return `Act as a strict, blunt, tough-love Personal Life & Health Coach (zero fluff, zero office/work tasks). Run a concise ${reviewType} review of my Superfocus data below:
1. Call out any misses in weight pace, workouts, sleep duration (>=${data?.profile?.sleepTargetHours || 7.5}h), or <=${data?.profile?.bedtimeCutoff || '22:45'} bedtime and give the exact system fix.
2. Audit my personal goals & completed steps honestly.
3. Give the single highest-leverage personal focus for the next 7 days.

DATA:
${JSON.stringify(ctx, null, 2)}`;
}
