import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AI_PRESETS,
  compactCoachChat,
  fetchAvailableModels,
  parseModelJSON,
  sendCoachTurn
} from '../ai.js';
import { createDefaultData, migrateData } from '../store.js';

function withMockFetch(handler, fn) {
  const origFetch = globalThis.fetch;
  globalThis.fetch = handler;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = origFetch;
    });
}

test('P1-5: fetchAvailableModels routes strictly by URL hostname (no cross-host key leak) and uses x-goog-api-key header (never ?key=)', async () => {
  const calls = [];
  await withMockFetch(async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers || {} });
    if (String(url).includes('googleapis.com')) {
      return new Response(JSON.stringify({
        models: [
          { name: 'models/gemini-3.5-flash', displayName: 'Gemini 3.5 Flash', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-helium', displayName: 'Gemini Helium', supportedGenerationMethods: ['generateContent'] }
        ]
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ data: [{ id: 'llama-3.3-70b-versatile' }] }), { status: 200 });
  }, async () => {
    // 1. Even if provider says 'gemini', a custom/Groq URL MUST NEVER leak apiKey to googleapis.com!
    const groqModels = await fetchAvailableModels({
      provider: 'gemini',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      apiKey: 'gsk_secret123'
    });
    assert.equal(calls[0].url, 'https://api.groq.com/openai/v1/models');
    assert.equal(calls[0].headers.Authorization, 'Bearer gsk_secret123');
    assert.equal(groqModels[0].id, 'llama-3.3-70b-versatile');

    // 2. Gemini endpoint uses x-goog-api-key header with ZERO ?key= in URL, and ranks helium first
    const gemModels = await fetchAvailableModels({
      provider: 'gemini',
      url: AI_PRESETS.gemini.url,
      apiKey: 'AQ.geminiSecretKey'
    });
    assert.equal(calls[1].url, 'https://generativelanguage.googleapis.com/v1beta/models');
    assert.equal(calls[1].url.includes('key='), false);
    assert.equal(calls[1].headers['x-goog-api-key'], 'AQ.geminiSecretKey');
    assert.equal(gemModels[0].id, 'gemini-helium');
  });
});

test('P1-5 & Roadmap #4: sendCoachTurn omits temperature on gemini-helium, passes json_object, filters err_ turns, and auto-falls back to Groq on 429', async () => {
  const calls = [];
  const d = migrateData(createDefaultData());

  await withMockFetch(async (url, init = {}) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), body });
    if (String(url).includes('googleapis.com')) {
      return new Response('Rate limit exceeded', { status: 429 });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ reply: 'Tough love from Groq backup.', proposedActions: [] }) } }]
    }), { status: 200 });
  }, async () => {
    const history = [
      { id: 'u_1', role: 'user', text: 'Missed walk' },
      { id: 'err_99', role: 'coach', text: 'Coach error: transient' },
      { id: 'm_1', role: 'coach', text: 'Pin 30m walk.', actions: [{ label: 'Walk 30m' }], status: 'accepted' }
    ];
    const reply = await sendCoachTurn(d, history, 'Status check?', {
      provider: 'gemini',
      url: AI_PRESETS.gemini.url,
      model: 'gemini-helium',
      apiKey: 'AQ.primary',
      fallbackGroqKey: 'gsk_backup'
    });

    assert.equal(calls.length, 3);
    // Primary Gemini Helium call uses temperature: 0.3 and omits response_format so OpenAI-compat doesn't stall
    assert.equal(calls[0].body.temperature, 0.3);
    assert.equal('response_format' in calls[0].body, false);
    // Second call auto-retries on fast gemini-3.5-flash-lite
    assert.equal(calls[1].body.model, 'gemini-3.5-flash-lite');
    // Fallback Groq call sends response_format: json_object
    assert.deepEqual(calls[2].body.response_format, { type: 'json_object' });
    // History excludes err_99 and annotates accepted action
    assert.equal(calls[0].body.messages.some((m) => m.content.includes('transient')), false);
    assert.equal(calls[0].body.messages.some((m) => m.content.includes('[Actions accepted: Walk 30m]')), true);

    // Fallback Groq call succeeded and badged the reply
    assert.equal(calls[2].url, AI_PRESETS.groq.url);
    assert.equal(reply.providerBadge, 'Groq fallback');
    assert.equal(reply.text, 'Tough love from Groq backup.');
  });
});

test('P0-7b: parseModelJSON rejects top-level JSON arrays and failed compactCoachChat preserves existing memory without wiping', async () => {
  // Top-level array must NOT pass as valid response object
  const fallbackParsed = parseModelJSON('["not", "an", "object"]');
  assert.equal(Array.isArray(fallbackParsed), false);
  assert.throws(() => parseModelJSON('["not", "an", "object"]', { strictObject: true }), /AI_INVALID_JSON/);

  const d = migrateData(createDefaultData());
  d.coachMemory = ['Tracks work strictly in Asana', 'Sleep target >= 7.5h'];
  const history = [{ id: 'u_1', role: 'user', text: 'Prefer morning walks at 6:15 AM' }];

  // 1. Malformed non-JSON compaction response throws instead of wiping chat/memory
  await withMockFetch(async () => new Response(JSON.stringify({
    choices: [{ message: { content: 'Sorry, I cannot output JSON right now.' } }]
  }), { status: 200 }), async () => {
    await assert.rejects(
      () => compactCoachChat(d, history, { provider: 'gemini', url: AI_PRESETS.gemini.url, model: 'gemini-helium', apiKey: 'AQ.k' }),
      /AI_INVALID_JSON/
    );
  });

  // 2. Valid compaction merges non-destructively so existing valid bullets aren't dropped
  await withMockFetch(async () => new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify({ bullets: ['Prefers 6:15 AM morning walks'], summary: 'Saved walk preference.' }) } }]
  }), { status: 200 }), async () => {
    const res = await compactCoachChat(d, history, { provider: 'gemini', url: AI_PRESETS.gemini.url, model: 'gemini-helium', apiKey: 'AQ.k' });
    assert.ok(res.bullets.includes('Prefers 6:15 AM morning walks'));
    assert.ok(res.bullets.includes('Tracks work strictly in Asana'));
    assert.ok(res.bullets.includes('Sleep target >= 7.5h'));
  });
});

test('P1-5: AbortController cancellation maps cleanly to AI_CANCELLED', async () => {
  const d = migrateData(createDefaultData());
  const ac = new AbortController();

  await withMockFetch(async (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      reject(err);
    });
  }), async () => {
    setTimeout(() => ac.abort(), 10);
    await assert.rejects(
      () => sendCoachTurn(d, [], 'Hello', { provider: 'gemini', url: AI_PRESETS.gemini.url, model: 'gemini-helium', apiKey: 'AQ.k' }, { signal: ac.signal }),
      /AI_CANCELLED/
    );
  });
});
