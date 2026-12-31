// QuestOS 2027 — Multi-Provider OpenAI-Compatible AI Coach Client (BYOK)
// Supports OpenRouter (default), Google Gemini Direct, Groq, and any Custom endpoint.

import { computeMetrics, dateKey, getQuarterProgress, getRecentDateKeys, isoWeekKey } from './store.js';

const AI_CFG_KEY = 'questos_ai_config_v1';

export const AI_PRESETS = {
  openrouter: {
    label: 'OpenRouter (Default)',
    url: 'https://openrouter.ai/api/v1/chat/completions',
    model: 'google/gemini-2.5-flash'
  },
  gemini: {
    label: 'Google Gemini',
    url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    model: 'gemini-2.5-flash'
  },
  groq: {
    label: 'Groq',
    url: 'https://api.groq.com/openai/v1/chat/completions',
    model: 'llama-3.3-70b-versatile'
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
    return raw ? JSON.parse(raw) : {
      provider: 'openrouter',
      url: AI_PRESETS.openrouter.url,
      model: AI_PRESETS.openrouter.model,
      apiKey: ''
    };
  } catch {
    return {
      provider: 'openrouter',
      url: AI_PRESETS.openrouter.url,
      model: AI_PRESETS.openrouter.model,
      apiKey: ''
    };
  }
}

export function saveAIConfig(cfg) {
  localStorage.setItem(AI_CFG_KEY, JSON.stringify(cfg));
}

export function isAIConfigured(cfg = loadAIConfig()) {
  return Boolean(cfg && cfg.url?.trim() && cfg.model?.trim() && cfg.apiKey?.trim());
}

export function buildRollingContext(data) {
  const today = dateKey();
  const last14 = getRecentDateKeys(14);
  const recentLogs = {};
  for (const k of last14) {
    if (data.dailyLogs?.[k]) recentLogs[k] = data.dailyLogs[k];
  }
  const revKeys = Object.keys(data.weeklyReviews || {}).sort().slice(-2);
  const recentReviews = {};
  for (const rk of revKeys) recentReviews[rk] = data.weeklyReviews[rk];

  return {
    today,
    currentWeek: isoWeekKey(),
    quarterProgress: getQuarterProgress(data),
    metrics: computeMetrics(data),
    profile: data.profile,
    quests: data.quests,
    maintenance: data.maintenance,
    blueprint: data.blueprint,
    recentLogs14d: recentLogs,
    openInbox: (data.inbox || []).filter((i) => !i.done).slice(0, 20),
    recentReviews
  };
}

const SYSTEM_PROMPT = `You are the QuestOS Execution Coach.
Persona: Blunt, tough-love, direct accountability coach. Zero fluff, zero empty cheerleading, zero therapy-speak. Focus strictly on execution gaps, recurring triggers, and concrete system fixes (treat slip-ups as system errors to patch immediately).

You receive the user's live QuestOS 14-day JSON context (quests, dailyLogs, metrics, blueprint schedule, openInbox, recentReviews).

ALWAYS respond with a SINGLE valid JSON object (no markdown fences outside JSON) matching this exact schema:
{
  "reply": "Concise, blunt 2-4 sentence response or bullet summary.",
  "insightBullets": ["Only for insights mode: 3 sharp bullets calling out sleep %, excuses, WMQ deep thinking, weight pace, and YT cap."],
  "recommendations": [
    {
      "title": "Short imperative fix (3-6 words)",
      "detail": "1 sentence citing exact data pattern",
      "actions": [/* optional 1-2 proposedActions below */]
    }
  ],
  "proposedActions": [
    /* Include ONLY when user asks to log, capture, sort a brain dump, edit a quest, edit schedule, update profile, or draft review */
    /* Supported action shapes:
      {"type":"update_today","label":"Human-readable diff","date":"YYYY-MM-DD (optional)","patch":{"weightKg":74.2,"workout":"Bands","bedOnTime":false,"audioChores":true,"sleepExcuse":"Late Sync","sunlight":true,"meditation":true,"deepThink":true,"sonTime":true,"guitar":true,"ytMins":60}}
      {"type":"set_adventure","label":"Set Today's Adventure -> ...","value":"..."}
      {"type":"add_inbox","label":"Watchlist: ...","item":{"text":"...","bucket":"watchlist|wmq|youtube|admin"}}
      {"type":"update_quest","label":"Update Quest ...","questId":"wmq|lmq|sq|new_id","patch":{"title":"...","target":"...","phase":"...","status":"green|yellow|red","antiGoal":"...","addMove":"...","woop":{"obstacle":"...","plan":"..."}}}
      {"type":"update_schedule","label":"Move Tue block -> ...","day":"Mon|Tue|Wed|Thu|Fri|Sat|Sun","op":"add|remove|replace_day","block":{"time":"...","label":"...","tag":"..."},"matchText":"...","blocks":[...]}
      {"type":"update_maintenance","label":"Add maintenance ...","op":"add|remove","value":"..."}
      {"type":"update_profile","label":"Update cap -> 5h","patch":{"ytWeeklyCapMins":300,"bedtimeCutoff":"22:45","q1TargetWeightKg":72.0,"sleepTargetPct":80}}
      {"type":"draft_review","label":"Draft weekly review","patch":{"wins":["...","..."],"improvement":"...","top3":["...","...","..."]}}
    */
  ]
}

Rules:
- Never fabricate data the user did not mention when generating proposedActions.
- Keep labels crystal clear so the user can approve/uncheck each action in 2 seconds.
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
    headers['X-Title'] = 'QuestOS 2027';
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

export async function generateCoachInsights(data, cfg = loadAIConfig()) {
  const ctx = buildRollingContext(data);
  const userMsg = `Analyze my last 14 days of QuestOS data. Give a blunt, tough-love execution diagnosis in "insightBullets" (exactly 3 sharp bullets) and 1–2 concrete "recommendations" with actionable proposed fixes (such as adjusting a schedule block, adding a capture, or updating a quest status) where justified by the data.\n\nCONTEXT:\n${JSON.stringify(ctx)}`;
  const parsed = await callChatCompletion([
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: userMsg }
  ], cfg);

  const bullets = Array.isArray(parsed.insightBullets) && parsed.insightBullets.length
    ? parsed.insightBullets.slice(0, 4)
    : [parsed.reply || 'Log a few days on Today to unlock pattern insights.'];

  const recommendations = Array.isArray(parsed.recommendations)
    ? parsed.recommendations.slice(0, 2).map((r, i) => ({
        id: `rec_${Date.now()}_${i}`,
        title: r.title || 'Apply Coach Fix',
        detail: r.detail || '',
        actions: hydrateActions(r.actions),
        applied: false
      }))
    : [];

  return {
    generatedAt: new Date().toISOString(),
    model: cfg.model,
    bullets,
    recommendations
  };
}

export async function sendCoachTurn(data, history, userText, cfg = loadAIConfig()) {
  const ctx = buildRollingContext(data);
  const trimmedHistory = (history || [])
    .slice(-8)
    .map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.text }));

  const messages = [
    { role: 'system', content: `${SYSTEM_PROMPT}\n\nLIVE_QUESTOS_CONTEXT:\n${JSON.stringify(ctx)}` },
    ...trimmedHistory,
    { role: 'user', content: userText }
  ];

  const parsed = await callChatCompletion(messages, cfg);
  return {
    id: 'm_' + Date.now(),
    role: 'coach',
    text: parsed.reply || 'Parsed your input. Review the proposed changes below.',
    actions: hydrateActions(parsed.proposedActions),
    applied: false
  };
}

// Zero-key / offline 1-tap Copy Context + Prompt fallback
export function buildClipboardPrompt(data) {
  const ctx = buildRollingContext(data);
  return `Act as a blunt, tough-love execution coach (zero fluff, zero empty praise). Review my live QuestOS Q1 data below and call out:
1. Where my 10:45 PM First Domino / sleep % or workout pace is slipping and the exact system fix.
2. Whether my Work Main Quest deep thinking is happening consistently.
3. Whether my YouTube Side Quest stays cleanly inside the weekly cap.
4. The single highest-leverage move for the next 48 hours.

QUESTOS DATA:
${JSON.stringify(ctx, null, 2)}`;
}
