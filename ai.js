// Superfocus (internal: QuestOS 2027) — Multi-Provider OpenAI-Compatible AI Coach Client (BYOK)
// Defaults to Google Gemini (gemini-helium) on the free tier + live Load Models discovery.

import { computeMetrics, dateKey, getQuarterProgress, getRecentDateKeys, isoWeekKey } from './store.js';

const AI_CFG_KEY = 'questos_ai_config_v1';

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
    const raw = localStorage.getItem(AI_CFG_KEY);
    if (raw) return JSON.parse(raw);
  } catch {}
  return {
    provider: 'gemini',
    url: AI_PRESETS.gemini.url,
    model: AI_PRESETS.gemini.model,
    apiKey: ''
  };
}

export function saveAIConfig(cfg) {
  localStorage.setItem(AI_CFG_KEY, JSON.stringify(cfg));
}

export function isAIConfigured(cfg = loadAIConfig()) {
  return Boolean(cfg && cfg.url?.trim() && cfg.model?.trim() && cfg.apiKey?.trim());
}

// Live model discovery for Gemini / OpenRouter / Groq
export async function fetchAvailableModels(cfg = loadAIConfig()) {
  const key = (cfg.apiKey || '').trim();
  const url = (cfg.url || '').trim();
  if (!key) throw new Error('ENTER_API_KEY_FIRST');

  if (cfg.provider === 'gemini' || url.includes('generativelanguage.googleapis.com')) {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`);
    if (res.status === 400 || res.status === 401 || res.status === 403) throw new Error('AI_AUTH_ERROR');
    if (!res.ok) throw new Error(`HTTP_${res.status}`);
    const json = await res.json();
    const list = (json.models || [])
      .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => ({
        id: String(m.name || '').replace(/^models\//, ''),
        label: m.displayName ? `${String(m.name || '').replace(/^models\//, '')} — ${m.displayName}` : String(m.name || '').replace(/^models\//, '')
      }))
      .filter((m) => m.id && !/embedding|imagen|veo|aqa|tts|audio/i.test(m.id));
    // Surface helium / flash models first
    list.sort((a, b) => {
      const rank = (id) => (/helium/i.test(id) ? 0 : /flash/i.test(id) ? 1 : /pro/i.test(id) ? 2 : 3);
      return rank(a.id) - rank(b.id) || b.id.localeCompare(a.id);
    });
    return list;
  }

  // OpenAI-compatible /models endpoint (Groq, OpenRouter, Custom)
  const modelsUrl = url.replace(/\/chat\/completions\/?$/, '/models');
  const res = await fetch(modelsUrl, { headers: { Authorization: `Bearer ${key}` } });
  if (res.status === 401 || res.status === 403) throw new Error('AI_AUTH_ERROR');
  if (!res.ok) throw new Error(`HTTP_${res.status}`);
  const json = await res.json();
  let list = (json.data || []).map((m) => ({ id: m.id, label: m.name ? `${m.id} — ${m.name}` : m.id }));
  if (url.includes('openrouter.ai')) {
    const freeOnly = list.filter((m) => m.id.endsWith(':free') || m.id === 'openrouter/free');
    if (freeOnly.length) list = [{ id: 'openrouter/free', label: 'openrouter/free — Auto Free Router' }, ...freeOnly.filter((m) => m.id !== 'openrouter/free')];
  }
  return list.slice(0, 60);
}

export function buildRollingContext(data) {
  const today = dateKey();
  const last14 = getRecentDateKeys(14);
  const recentLogs = {};
  for (const k of last14) {
    if (data.dailyLogs?.[k]) recentLogs[k] = data.dailyLogs[k];
  }
  return {
    today,
    currentWeek: isoWeekKey(),
    quarterProgress: getQuarterProgress(data),
    metrics: computeMetrics(data),
    profile: data.profile,
    goals: data.goals,
    habitDefs: data.habitDefs,
    recentLogs14d: recentLogs,
    reviews: data.reviews,
    archivedQuartersCount: (data.archivedQuarters || []).length
  };
}

const SYSTEM_PROMPT = `You are the Superfocus Personal Coach.
Scope: Strictly personal life, health, fitness, sleep, family, guitar/hobbies, and creative YouTube goals. NEVER suggest office/corporate work tasks (work is tracked separately in Asana).
Tone: Direct, encouraging, analytical, practical, and zero fluff. Treat slip-ups as system tweaks, never guilt.

You receive the user's live 14-day JSON context (goals with steps & completedAt history, habitDefs, dailyLogs including Fitbit steps/weight/workouts/sleep, metrics, and past reviews).

ALWAYS respond with a SINGLE valid JSON object (no markdown fences outside JSON) matching this exact schema:
{
  "reply": "Concise, clear 2-4 sentence coaching response.",
  "proposedActions": [
    /* Include ONLY when the user asks to log habits/activity, update today's focus, add/complete goal steps, tweak targets, or save a weekly/monthly/quarterly review. */
    /* Supported action shapes:
      {"type":"update_today","label":"Today: Meditation ✓, Guitar 15m ✓","date":"YYYY-MM-DD (optional)","patch":{"meditation":true,"guitar":true,"sunlight":true,"sonTime":true,"audioChores":true,"bedOnTime":true,"weightKg":86.5,"workout":"Walk"}}
      {"type":"set_focus","label":"Today's Focus -> ...","value":"..."}
      {"type":"add_goal_step","label":"YouTube Goal: + Script Episode #2 (Jan W2)","goalId":"youtube|health|sleep|personal","title":"...","targetWhen":"Jan W2"}
      {"type":"complete_goal_step","label":"Complete step: ...","goalId":"youtube","matchTitle":"..."}
      {"type":"update_goal","label":"Update Goal status -> On track","goalId":"sleep","patch":{"status":"green|yellow|red","title":"...","why":"..."}}
      {"type":"add_habit","label":"Add habit: Read 15m","habitLabel":"Read 15m","group":"Morning|Anytime|Evening","goalId":"personal"}
      {"type":"update_profile","label":"Target Weight -> 78 kg","patch":{"targetWeightKg":78,"bedtimeCutoff":"22:45","windDownTime":"22:15","workoutsPerWeekTarget":5}}
      {"type":"save_review","label":"Save Weekly Review","cadence":"weekly|monthly|quarterly","summary":"...","wins":["..."],"nextFocus":"..."}
    */
  ]
}

Rules:
- Never fabricate data the user did not mention when creating proposedActions.
- Keep action labels short and crystal-clear for 1-tap Accept/Reject review.
- If the user only asks a question, return proposedActions: [].`;

function parseModelJSON(rawText) {
  const cleaned = (rawText || '').trim();
  const candidates = [cleaned];
  const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) candidates.unshift(fence[1].trim());
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(cleaned.slice(firstBrace, lastBrace + 1));
  }
  for (const c of candidates) {
    try {
      const obj = JSON.parse(c);
      if (obj && typeof obj === 'object') return obj;
    } catch {}
  }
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

async function callChatCompletion(messages, cfg = loadAIConfig()) {
  if (!isAIConfigured(cfg)) throw new Error('AI_NOT_CONFIGURED');
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${cfg.apiKey.trim()}`
  };
  if (cfg.url.includes('openrouter.ai')) {
    headers['HTTP-Referer'] = location.origin;
    headers['X-Title'] = 'Superfocus';
  }
  const res = await fetch(cfg.url.trim(), {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: cfg.model.trim(),
      temperature: 0.3,
      messages
    })
  });
  if (res.status === 401 || res.status === 403) throw new Error('AI_AUTH_ERROR');
  if (res.status === 429) throw new Error('AI_RATE_LIMIT');
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`AI_HTTP_${res.status}: ${errText.slice(0, 140)}`);
  }
  const json = await res.json();
  const content = json.choices?.[0]?.message?.content || '';
  return parseModelJSON(content);
}

export async function sendCoachTurn(data, history, userText, cfg = loadAIConfig()) {
  const ctx = buildRollingContext(data);
  const trimmedHistory = (history || [])
    .slice(-8)
    .map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.text }));

  const messages = [
    { role: 'system', content: `${SYSTEM_PROMPT}\n\nLIVE_SUPERFOCUS_CONTEXT:\n${JSON.stringify(ctx)}` },
    ...trimmedHistory,
    { role: 'user', content: userText }
  ];

  const parsed = await callChatCompletion(messages, cfg);
  return {
    id: 'm_' + Date.now(),
    role: 'coach',
    text: parsed.reply || 'Here is what I drafted — review and tap Accept to apply.',
    actions: hydrateActions(parsed.proposedActions),
    status: 'pending' // pending | accepted | rejected
  };
}

export function buildClipboardPrompt(data, reviewType = 'weekly') {
  const ctx = buildRollingContext(data);
  return `Act as my direct, practical Personal Life & Health Coach (zero office/work tasks). Run a concise ${reviewType} review of my Superfocus data below:
1. Weight, workout, steps & ≤10:45 PM sleep patterns + one concrete adjustment.
2. Progress on my personal goals & completed steps.
3. Highest-leverage personal focus for the next 7 days.

DATA:
${JSON.stringify(ctx, null, 2)}`;
}
