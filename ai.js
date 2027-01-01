// Superfocus (internal: QuestOS 2027) — Multi-Provider OpenAI-Compatible AI Coach Client (BYOK)
// Defaults to Google Gemini (gemini-helium) on the free tier + live Load Models + Memory Compaction.

import {
  computeMetrics,
  computeQuarterWeeklyRollup,
  dateKey,
  getQuarterProgress,
  getRecentDateKeys,
  isoWeekKey
} from './store.js';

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

export function buildRollingContext(data) {
  const now = new Date();
  const today = dateKey(now);
  const { localTime, dayPart } = getLocalClockInfo(now);

  // Rolling 14-day raw logs (never bloats over a year)
  const last14 = getRecentDateKeys(14, now);
  const recentLogs14d = {};
  for (const k of last14) {
    if (data.dailyLogs?.[k]) recentLogs14d[k] = data.dailyLogs[k];
  }

  // Cap completed steps per goal (all open steps + last 5 completed + count)
  const compactGoals = (data.goals || []).map((g) => {
    const steps = Array.isArray(g.steps) ? g.steps : [];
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
    habitDefs: (data.habitDefs || []).filter((h) => h.active !== false).map((h) => ({ id: h.id, label: h.label, group: h.group, goalId: h.goalId })),
    recentLogs14d,
    recentReviews,
    archivedQuartersCount: (data.archivedQuarters || []).length
  };
}

const SYSTEM_PROMPT = `You are the Superfocus Personal Accountability Coach.
Tone: Strict, blunt, tough-love accountability. Zero fluff, zero empty cheerleading, zero sugarcoating. Call out excuses, missed targets, and execution gaps directly — and immediately prescribe concrete system fixes (treat slip-ups as system bugs to patch, never vague willpower lectures).
Scope: Strictly personal life, health, fitness, weight, sleep, family, guitar/hobbies, and creative YouTube goals. NEVER suggest office or corporate work tasks (work is tracked separately in Asana).

Time-of-day awareness:
- Check "localTime" and "dayPart" in context!
- If dayPart is "late_night" (00:00–04:59) or early "morning" (05:00–08:59), do NOT scold the user for having 0 habits/steps logged for "today" yet — evaluate yesterday's completed day and focus on what to execute once today starts (or tell them to get to sleep if it's past bedtime!).

Context provided:
- 14-day dailyLogs (Fitbit steps/weight/workouts/sleep + habits)
- quarterWeeklyRollup (W1..W12 pre-aggregated weekly stats for Monthly/Quarterly reviews)
- coachMemory (durable personal constraints/facts distilled from past chats)
- compact goals (openSteps + recentCompletedSteps + completedCount) and recentReviews.

ALWAYS respond with a SINGLE valid JSON object (no markdown fences outside JSON) matching this exact schema:
{
  "reply": "Sharp, tough-love 2-4 sentence diagnosis + exact next move.",
  "proposedActions": [
    /* Include ONLY when the user asks to log habits/activity, set today's focus, add/complete goal steps, tweak targets, remember a lasting constraint, or save a review. */
    /* Supported action shapes:
      {"type":"update_today","label":"Today: Meditation ✓, Guitar 15m ✓","date":"YYYY-MM-DD (optional)","patch":{"meditation":true,"guitar":true,"sunlight":true,"sonTime":true,"audioChores":true,"bedOnTime":true,"weightKg":86.5,"workout":"Walk"}}
      {"type":"set_focus","label":"Today's Focus -> ...","value":"..."}
      {"type":"add_goal_step","label":"YouTube Goal: + Script Episode #2 (Jan W2)","goalId":"youtube|health|sleep|personal","title":"...","targetWhen":"Jan W2"}
      {"type":"complete_goal_step","label":"Complete step: ...","goalId":"youtube","matchTitle":"..."}
      {"type":"update_goal","label":"Update Goal status -> Adjust","goalId":"sleep","patch":{"status":"green|yellow|red","title":"...","why":"..."}}
      {"type":"add_habit","label":"Add habit: Read 15m","habitLabel":"Read 15m","group":"Morning|Anytime|Evening","goalId":"personal"}
      {"type":"update_profile","label":"Target Weight -> 78 kg","patch":{"targetWeightKg":78,"bedtimeCutoff":"22:45","windDownTime":"22:15","workoutsPerWeekTarget":5}}
      {"type":"update_memory","label":"Save coach memory note","bullets":["Keep existing valid bullets + add new durable personal fact (max 8 bullets)"]}
      {"type":"save_review","label":"Save Weekly Review","cadence":"weekly|monthly|quarterly","summary":"...","wins":["..."],"nextFocus":"..."}
    */
  ]
}

Rules:
- Never fabricate data the user did not mention in proposedActions.
- Keep action labels crisp for 1-tap Accept/Reject review.
- If the user asks a pure question with no requested changes, set proposedActions to [].`;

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
    text: parsed.reply || 'Review the proposed updates below.',
    actions: hydrateActions(parsed.proposedActions),
    status: 'pending'
  };
}

// Distill durable facts from chat history into <=8 memory bullets so chat can reset cleanly
export async function compactCoachChat(data, history, cfg = loadAIConfig()) {
  const existing = (data.coachMemory || []).slice(0, 8);
  const convo = (history || []).map((m) => `${m.role === 'user' ? 'USER' : 'COACH'}: ${m.text}`).join('\n');
  if (!convo.trim()) return { bullets: existing, summary: 'Chat cleared.' };

  const prompt = `Compress the durable personal facts, constraints, preferences, and recurring patterns from EXISTING_MEMORY and RECENT_CHAT into AT MOST 8 short, crisp bullet points (<=15 words each).
Drop transient day-to-day chatter or numbers already tracked in dailyLogs (steps, weight). Keep lasting facts (e.g. injuries, travel dates, preferred workouts, bedtime bottlenecks, creative commitments).
Return ONLY valid JSON: {"bullets":["..."],"summary":"1-sentence confirmation of what was saved to memory."}`;

  const parsed = await callChatCompletion([
    { role: 'system', content: prompt },
    { role: 'user', content: `EXISTING_MEMORY:\n${JSON.stringify(existing)}\n\nRECENT_CHAT:\n${convo}` }
  ], cfg);

  const bullets = Array.isArray(parsed.bullets)
    ? parsed.bullets.map((b) => String(b || '').trim()).filter(Boolean).slice(0, 8)
    : existing;

  return {
    bullets,
    summary: parsed.summary || `Compacted chat into ${bullets.length} memory notes.`
  };
}

export function buildClipboardPrompt(data, reviewType = 'weekly') {
  const ctx = buildRollingContext(data);
  return `Act as a strict, blunt, tough-love Personal Life & Health Coach (zero fluff, zero office/work tasks). Run a concise ${reviewType} review of my Superfocus data below:
1. Call out any misses in weight pace, workouts, or ≤10:45 PM sleep and give the exact system fix.
2. Audit my personal goals & completed steps honestly.
3. Give the single highest-leverage personal focus for the next 7 days.

DATA:
${JSON.stringify(ctx, null, 2)}`;
}
