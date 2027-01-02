import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSyncCoordinator, decodeSetupCode, encodeSetupCode } from '../sync.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('P0-6: Every PRECACHE_URLS entry in sw.js exists on disk and sw.js never mutates index.html in-place', () => {
  const swText = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const match = swText.match(/const\s+PRECACHE_URLS\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(match, 'PRECACHE_URLS array must exist in sw.js');
  const urls = Array.from(match[1].matchAll(/['"]([^'"]+)['"]/g)).map((m) => m[1]);
  assert.ok(urls.includes('./init.js'), 'sw.js must precache ./init.js');

  for (const u of urls) {
    const rel = u === './' ? 'index.html' : u.replace(/^\.\//, '');
    const full = path.join(ROOT, rel);
    assert.equal(fs.existsSync(full), true, `Missing precached asset: ${rel}`);
  }

  // Atomic SW lifecycle checks: no cache.put('./index.html') split-brain, no ignoreSearch, supports SKIP_WAITING
  assert.equal(/cache\.put\(\s*['"]\.\/index\.html['"]/.test(swText), false);
  assert.equal(/ignoreSearch\s*:\s*true/.test(swText), false);
  assert.equal(/SKIP_WAITING/.test(swText), true);
});

test('P0-4d: index.html enforces strict script-src self CSP with zero inline <script> blocks or inline on*= handlers', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.match(html, /http-equiv="Content-Security-Policy"/);
  assert.match(html, /script-src 'self'/);

  // Every <script> tag must have an external src="..." attribute and empty body
  const scripts = Array.from(html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi));
  assert.ok(scripts.length >= 2, 'Expected init.js and app.js script tags');
  for (const [, attrs, body] of scripts) {
    assert.match(attrs, /\bsrc=["'][^"']+["']/, `Inline script without src found: <script${attrs}>`);
    assert.equal(body.trim(), '', 'Script tag body must be empty for strict CSP');
  }

  // Zero inline event handlers (onclick=, onsubmit=, etc.)
  assert.equal(/\son[a-z]+\s*=/i.test(html), false);

  // Heading hierarchy: single <h1> in main topbar, dialogs use <h2>
  const h1Matches = html.match(/<h1\b/gi) || [];
  assert.equal(h1Matches.length, 1);
  assert.equal(/<input[^>]+id="import-json-input"[^>]+hidden/i.test(html), false);
});

test('Blind #2 & P0-5: Mobile coarse-pointer inputs are 16px, renderToday/renderCoach use pure getDayLogView, and voice onend guards !ui.listening', () => {
  const css = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
  assert.match(css, /@media\s*\(pointer:\s*coarse\)[\s\S]*?font-size:\s*16px/);

  const appJs = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  // renderToday and renderCoach must read via getDayLogView, not mutating ensureDayLog
  const renderTodaySlice = appJs.slice(appJs.indexOf('function renderToday()'), appJs.indexOf('function renderCoach()'));
  assert.equal(renderTodaySlice.includes('ensureDayLog('), false);
  assert.equal(renderTodaySlice.includes('getDayLogView('), true);

  const renderCoachSlice = appJs.slice(appJs.indexOf('function renderCoach()'), appJs.indexOf('function render()'));
  assert.equal(renderCoachSlice.includes('ensureDayLog('), false);
  assert.equal(renderCoachSlice.includes('getDayLogView('), true);

  // Voice dictation fix: onend checks if (!ui.listening) return
  assert.match(appJs, /recognition\.onend\s*=\s*\(\)\s*=>\s*\{\s*if\s*\(!ui\.listening\)\s*return;/);
});

test('P0-6 & Multi-Device Pairing: createSyncCoordinator serializes concurrent syncs and preserves mid-flight mutations; Setup Code round-trips', async () => {
  // 1. Setup Code round-trip (UTF-8 safe, SF1 prefix)
  const code = encodeSetupCode({
    gh: { owner: 'rvmetabull', repo: 'questos-2027-data', token: 'github_pat_test123' },
    ai: { provider: 'gemini', url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', model: 'gemini-helium', apiKey: 'AQ.testKey' },
    theme: { palette: 'cobalt', mode: 'dark' }
  });
  assert.ok(code.startsWith('SF1:'));
  const decoded = decodeSetupCode(code);
  assert.equal(decoded.gh.owner, 'rvmetabull');
  assert.equal(decoded.ai.model, 'gemini-helium');
  assert.equal(decoded.ai.apiKey, 'AQ.testKey');
  assert.equal(decoded.theme.palette, 'cobalt');
  assert.throws(() => decodeSetupCode('garbage'), /INVALID_SETUP_CODE/);

  // 2. Single-flight sync mutex + mid-flight mutation preservation
  const flights = [];
  let dirty = true;
  let coordinator;

  coordinator = createSyncCoordinator(async (opts, { hasMutatedSinceSnapshot }) => {
    flights.push({ pull: opts.pull, push: opts.push });
    await new Promise((r) => setTimeout(r, 15));
    if (flights.length === 1) {
      // Simulate user editing a habit mid-flight while flight #1 is awaiting network PUT!
      coordinator.bumpMutation();
      // Queue follow-up push while flight #1 is still inside executeFn
      coordinator.run({ push: true });
    }
    dirty = hasMutatedSinceSnapshot();
    return true;
  });

  coordinator.bumpMutation();
  // Fire 3 overlapping sync calls concurrently — must serialize cleanly into flight #1 + coalesced flight #2
  await Promise.all([
    coordinator.run({ pull: true, push: false }),
    coordinator.run({ pull: false, push: true })
  ]);

  assert.equal(flights.length, 2);
  assert.deepEqual(flights[0], { pull: true, push: false });
  assert.deepEqual(flights[1], { pull: false, push: true });
  assert.equal(dirty, false, 'Follow-up flight #2 cleanly flushed the mid-flight mutation');
});
