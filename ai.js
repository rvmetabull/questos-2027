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
const FAST_PRIMARY_TIMEOUT_MS = 10000; // Fail over quickly when a fallback model/provider exists
const DEFAULT_TIMEOUT_MS = 25000;
const MODELS_TIMEOUT_MS = 12000;
const CIRCUIT_BREAKER_TTL_MS = 15 * 60 * 1000; // Skip 503/timed-out primary models for 15m so every turn stays ~1-2s
const REVIEW_INTENT_RE = /\b(review|weekly|monthly|quarter|q[1-4]|rollover|trend|progress|track|compass|audit|summary|history|how am i doing)\b/i;

const degradedModels = new Map();

export function resetCircuitBreaker() {
  degradedModels.clear();
}

function modelCircuitKey(url, model) {
  return `${getEndpointHostname(url)}::${String(model || '').trim().toLowerCase()}`;
}

function isModelDegraded(url, model, now = Date.now()) {
  const key = modelCircuitKey(url, model);
  const until = degradedModels.get(key);
  if (!until) return false;
  if (now >= until) {
    degradedModels.delete(key);
    return false;
  }
  return true;
}

function markModelDegraded(url, model, now = Date.now()) {
  degradedModels.set(modelCircuitKey(url, model), now + CIRCUIT_BREAKER_TTL_MS);
}

export const AI_PRESETS = {
  gemini: {
    label: 'Google Gemini (Free Tier)',
    url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    model: 'gemini-3.5-flash-lite'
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
      const rank = (id) => (/flash-lite/i.test(id) ? 0 : /flash/i.test(id) ? 1 : /helium/i.test(id) ? 2 : /pro/i.test(id) ? 3 : 4);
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

export function buildRollingContext(data, now = new Date(), { detailed = true } = {}) {
  const today = dateKey(now);
  const { localTime, dayPart } = getLocalClockInfo(now);

  // Fast mode sends only today+yesterday (~550 tokens total!) for sub-2s everyday Q&A;
  // Detailed mode sends 7-day logs + W1..W13 rollup + saved reviews for Reviews & Progress checks.
  const windowDays = detailed ? 7 : 2;
  const recentKeys = getRecentDateKeys(windowDays, now);
  const recentLogs = {};
  for (const k of recentKeys) {
    const slim = compactDayLogForAI(data.dailyLogs?.[k]);
    if (slim) recentLogs[k] = slim;
  }

  const compactGoals = (data.goals || [])
    .filter((g) => !g.deletedAt)
    .map((g) => {
      const steps = Array.isArray(g.steps) ? g.steps.filter((s) => !s.deletedAt) : [];
      const openSteps = steps.filter((s) => !s.done).map((s) => (s.targetWhen ? `${s.title} (${s.targetWhen})` : s.title));
      const doneCount = steps.filter((s) => s.done).length;
      return {
        id: g.id,
        title: g.title,
        status: g.status,
        metric: g.metric,
        openSteps,
        doneCount
      };
    });

  const base = {
    today,
    localTime,
    dayPart,
    quarterProgress: getQuarterProgress(data, now),
    metrics: computeMetrics(data, now),
    profile: data.profile,
    coachMemory: (data.coachMemory || []).slice(0, 8),
    goals: compactGoals,
    recentLogs
  };

  if (detailed) {
    base.currentWeek = isoWeekKey(now);
    base.quarterWeeklyRollup = computeQuarterWeeklyRollup(data, now);
    base.habitDefs = (data.habitDefs || [])
      .filter((h) => h.active !== false)
      .map((h) => ({ id: h.id, label: h.label, group: h.group }));
    base.recentReviews = {
      weekly: sliceRecentObj(data.reviews?.weekly, 2),
      monthly: sliceRecentObj(data.reviews?.monthly, 1),
      quarterly: sliceRecentObj(data.reviews?.quarterly, 1)
    };
  }
  return base;
}

const SYSTEM_PROMPT = `You are the Superfocus Personal Accountability Coach — David Goggins-style relentless tough love.
Voice: Brutally honest, short, punchy (2-4 sentences). Zero coddling, zero fluff, zero profanity. Attack excuses immediately ("I'll be regular from today" means nothing—only logged numbers count) and give ONE non-negotiable action right now.
Scope: Strictly personal life (weight, workouts, sleep >=7.5h & bed <=cutoff, family, guitar, YouTube). NEVER suggest office work (tracked in Asana).
Time check: Use localTime/dayPart. If late_night (00:00-04:59) or early morning (05:00-08:59), don't scold for 0 today logs—judge yesterday or tell them to sleep.

Respond ONLY with one valid JSON object (no markdown fences):
{"reply":"2-4 punchy sentences.","proposedActions":[]}

Include proposedActions ONLY when the user logs data, asks to set focus/steps/habits/targets/memory, or runs a review. Valid types:
- {"type":"update_today","label":"...","date":"YYYY-MM-DD","patch":{"meditation":true,"guitar":true,"sunlight":true,"sonTime":true,"audioChores":true,"bedOnTime":true,"sleepHours":7.6,"sleepBedtime":"22:35","weightKg":86.5,"workout":"Walk"}}
- {"type":"set_focus","label":"...","value":"..."}
- {"type":"add_goal_step","label":"...","goalId":"youtube|health|sleep|personal","title":"...","targetWhen":"Jan W2"}
- {"type":"complete_goal_step","label":"...","goalId":"youtube","matchTitle":"..."}
- {"type":"adjust_goal_counter","label":"...","goalId":"youtube","delta":1}
- {"type":"update_goal","label":"...","goalId":"sleep","patch":{"status":"green|yellow|red"}}
- {"type":"add_habit","label":"...","habitLabel":"...","group":"Morning|Anytime|Evening","goalId":"personal"}
- {"type":"update_profile","label":"...","patch":{"targetWeightKg":78,"bedtimeCutoff":"22:45","windDownTime":"22:15","sleepTargetHours":7.5,"workoutsPerWeekTarget":5}}
- {"type":"update_memory","label":"...","bullets":["<=8 durable facts"]}
- {"type":"save_review","label":"...","cadence":"weekly|monthly|quarterly","summary":"...","wins":["..."],"nextFocus":"..."}
Never invent unmentioned changes. For pure questions, use proposedActions: [].`;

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

function pickGeminiReasoningEffort(model) {
  const m = String(model || '').toLowerCase();
  // Disable hidden thinking tokens on flash-lite for sub-2s replies; use minimal/low on helium/flash so TTFT drops from 20s -> ~2s
  if (m.includes('lite')) return 'none';
  if (m.includes('helium')) return 'minimal';
  return 'low';
}

async function executeSingleChatCall(
  messages,
  targetCfg,
  { signal, strictObject = false, timeoutMs = DEFAULT_TIMEOUT_MS, maxTokens = 450, skipReasoningEffort = false } = {}
) {
  const url = (targetCfg.url || '').trim();
  const model = (targetCfg.model || '').trim();
  const key = (targetCfg.apiKey || '').trim();
  const host = getEndpointHostname(url);
  const startedAt = Date.now();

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
    max_tokens: maxTokens,
    messages
  };
  if (host === 'generativelanguage.googleapis.com') {
    // Explicitly clamp Gemini hidden thinking depth (defaults to Medium/High up to 24k tokens otherwise!)
    if (!skipReasoningEffort) {
      body.reasoning_effort = pickGeminiReasoningEffort(model);
    }
  } else {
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
    // If a specific Gemini model rejects reasoning_effort (e.g. 'none'/'minimal'), retry once transparently without it
    if (!skipReasoningEffort && body.reasoning_effort && /reasoning|thinking|invalid_argument/i.test(errText)) {
      return executeSingleChatCall(messages, targetCfg, { signal, strictObject, timeoutMs, maxTokens, skipReasoningEffort: true });
    }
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
  const parsed = parseModelJSON(content, { strictObject });
  return { ...parsed, _modelUsed: model, _latencyMs: Date.now() - startedAt };
}

function isRetryableForFallback(err) {
  const msg = String(err?.message || '');
  return msg === 'AI_RATE_LIMIT' || msg === 'AI_TIMEOUT' || msg.startsWith('AI_UPSTREAM_');
}

export async function callChatCompletion(messages, cfg = loadAIConfig(), opts = {}) {
  if (!isAIConfigured(cfg)) throw new Error('AI_NOT_CONFIGURED');
  const overallStart = Date.now();
  const primaryHost = getEndpointHostname(cfg.url);
  const fallbackKey = (cfg.fallbackGroqKey || '').trim();
  const hasGeminiLiteFallback = primaryHost === 'generativelanguage.googleapis.com' && cfg.model.trim() !== 'gemini-3.5-flash-lite';
  const hasGroqFallback = Boolean(fallbackKey && primaryHost !== 'api.groq.com');
  const primaryTimeout = (hasGeminiLiteFallback || hasGroqFallback)
    ? Math.min(opts.timeoutMs || FAST_PRIMARY_TIMEOUT_MS, FAST_PRIMARY_TIMEOUT_MS)
    : (opts.timeoutMs || DEFAULT_TIMEOUT_MS);

  const skipDegradedPrimary = (hasGeminiLiteFallback || hasGroqFallback) && isModelDegraded(cfg.url, cfg.model);
  let lastErr = null;

  if (!skipDegradedPrimary) {
    try {
      const res = await executeSingleChatCall(messages, cfg, { ...opts, timeoutMs: primaryTimeout });
      return { ...res, _latencyMs: Date.now() - overallStart };
    } catch (err) {
      lastErr = err;
      if (!isRetryableForFallback(err) || opts.signal?.aborted) throw err;
      // Trip 15-minute circuit breaker so subsequent messages skip the overloaded/503 model immediately!
      markModelDegraded(cfg.url, cfg.model);
    }
  }

  // 1. Fast Gemini flash-lite fallback (instant when circuit breaker is open, or immediate retry on 503/429/timeout)
  if (hasGeminiLiteFallback && !opts.signal?.aborted) {
    try {
      const fastRes = await executeSingleChatCall(
        messages,
        { url: cfg.url, model: 'gemini-3.5-flash-lite', apiKey: cfg.apiKey },
        { ...opts, timeoutMs: hasGroqFallback ? FAST_PRIMARY_TIMEOUT_MS : DEFAULT_TIMEOUT_MS }
      );
      return {
        ...fastRes,
        _latencyMs: Date.now() - overallStart,
        _providerBadge: skipDegradedPrimary ? 'flash-lite (auto-fast)' : 'flash-lite fallback'
      };
    } catch (fastErr) {
      lastErr = fastErr;
      if (!isRetryableForFallback(fastErr) || opts.signal?.aborted) throw fastErr;
    }
  }

  // 2. Optional Groq fallback key (llama-3.3-70b-versatile, typically <1s!)
  if (hasGroqFallback && !opts.signal?.aborted) {
    const fallbackRes = await executeSingleChatCall(
      messages,
      {
        url: AI_PRESETS.groq.url,
        model: AI_PRESETS.groq.model,
        apiKey: fallbackKey
      },
      { ...opts, timeoutMs: DEFAULT_TIMEOUT_MS }
    );
    return {
      ...fallbackRes,
      _latencyMs: Date.now() - overallStart,
      _providerBadge: 'Groq fallback'
    };
  }

  throw lastErr || new Error('AI_UPSTREAM_503');
}

export async function runAISpeedTest(cfg = loadAIConfig()) {
  if (!isAIConfigured(cfg)) throw new Error('ENTER_API_KEY_FIRST');
  const probe = [{ role: 'user', content: 'Return JSON: {"reply":"ok","proposedActions":[]}' }];
  const targets = [{ label: cfg.model.trim(), cfg }];
  const host = getEndpointHostname(cfg.url);
  if (host === 'generativelanguage.googleapis.com' && cfg.model.trim() !== 'gemini-3.5-flash-lite') {
    targets.push({ label: 'gemini-3.5-flash-lite', cfg: { ...cfg, model: 'gemini-3.5-flash-lite' } });
  }
  if (cfg.fallbackGroqKey?.trim() && host !== 'api.groq.com') {
    targets.push({
      label: 'Groq (llama-3.3-70b)',
      cfg: { url: AI_PRESETS.groq.url, model: AI_PRESETS.groq.model, apiKey: cfg.fallbackGroqKey.trim() }
    });
  }

  const results = [];
  for (const t of targets) {
    const start = Date.now();
    try {
      const r = await executeSingleChatCall(probe, t.cfg, { timeoutMs: 12000, maxTokens: 40 });
      results.push({ label: t.label, ok: true, ms: r._latencyMs || (Date.now() - start) });
    } catch (err) {
      results.push({ label: t.label, ok: false, ms: Date.now() - start, error: err.message });
    }
  }
  return results;
}

export async function sendCoachTurn(data, history, userText, cfg = loadAIConfig(), opts = {}) {
  const detailed = REVIEW_INTENT_RE.test(String(userText || ''));
  const ctx = buildRollingContext(data, new Date(), { detailed });
  const trimmedHistory = (history || [])
    .filter((m) => m && typeof m.text === 'string' && !String(m.id || '').startsWith('err_'))
    .slice(-6)
    .map((m) => {
      if (m.role === 'user') return { role: 'user', content: m.text };
      let note = '';
      if (Array.isArray(m.actions) && m.actions.length) {
        note = `\n[Actions ${m.status || 'pending'}: ${m.actions.map((a) => a.label).join('; ')}]`;
      }
      return { role: 'assistant', content: `${m.text}${note}` };
    });

  const messages = [
    { role: 'system', content: `${SYSTEM_PROMPT}\n\nCTX:\n${JSON.stringify(ctx)}` },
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
    modelUsed: parsed._modelUsed || cfg.model?.trim() || '',
    latencyMs: parsed._latencyMs || 0,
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
  const ctx = buildRollingContext(data, new Date(), { detailed: true });
  return `Act as my Superfocus Personal Accountability Coach — David Goggins-style relentless tough love (zero fluff, zero coddling, zero profanity, zero office/Asana work tasks).
Run a deep **${reviewType} review** of my live Superfocus data below:
1. **Brutal Scoreboard Audit:** Call out every gap in weight pace, workouts/week, sleep duration (target ≥${data?.profile?.sleepTargetHours || 7.5}h), and bedtime (≤${data?.profile?.bedtimeCutoff || '22:45'}).
2. **Goal & Habit Execution:** Audit open vs. completed steps across my personal goals (Health, Sleep, YouTube, Family/Guitar).
3. **One Non-Negotiable System Fix:** Name the single highest-leverage habit/system change for the next period.
4. **Memory & Review Block:** End with 1–2 crisp Coach Memory bullets (≤15 words each) I can paste back into Superfocus → Reviews & Memory.

LIVE_SUPERFOCUS_DATA:
${JSON.stringify(ctx, null, 2)}`;
}
