import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const HAS_CHROME = fs.existsSync(CHROME_PATH);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

function startStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const cleanUrl = (req.url || '/').split('?')[0];
      const rel = cleanUrl === '/' ? 'index.html' : cleanUrl.replace(/^\/+/, '');
      const full = path.resolve(ROOT, rel);
      if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(full);
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      fs.createReadStream(full).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function launchChromeCDP(initialUrl) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-e2e-'));
  const chrome = spawn(
    CHROME_PATH,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--window-size=412,915',
      initialUrl
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  // Wait for DevToolsActivePort file or stderr DevTools listening URL
  const wsBrowserUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Chrome DevTools startup timed out')), 12000);
    let stderrBuf = '';
    chrome.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    chrome.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}): ${stderrBuf.slice(0, 300)}`));
    });
  });

  // Discover page target WebSocket URL via HTTP /json/list
  const debugOrigin = wsBrowserUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '');
  let pageTarget = null;
  for (let i = 0; i < 20; i++) {
    const targets = await (await fetch(`${debugOrigin}/json/list`)).json();
    pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (pageTarget) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!pageTarget) throw new Error('No page target found in Chrome DevTools');

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const consoleErrors = [];
  const pageExceptions = [];

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description).join(' '));
    } else if (msg.method === 'Runtime.exceptionThrown') {
      pageExceptions.push(msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'JS exception');
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width: 412,
    height: 915,
    deviceScaleFactor: 2.625,
    mobile: true
  });

  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
  };

  const cleanup = async () => {
    try { ws.close(); } catch {}
    try { chrome.kill('SIGKILL'); } catch {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  };

  return { send, evaluate, consoleErrors, pageExceptions, cleanup };
}

test('Real Headless Chrome E2E: Mobile viewports (412x915, 375x667, 360x800), bottom nav visibility, Vitals dialog, stale err_ purge, and zero console/CSP errors', { skip: !HAS_CHROME }, async () => {
  const { server, baseUrl } = await startStaticServer();
  let cdp;

  try {
    cdp = await launchChromeCDP(`${baseUrl}/`);
    await cdp.send('Page.navigate', { url: `${baseUrl}/` });
    await new Promise((r) => setTimeout(r, 800));

    // Wait for app boot
    await cdp.evaluate(`new Promise((res) => {
      const check = () => document.querySelector('.floating-nav') && document.querySelector('#app-main .card') ? res(true) : setTimeout(check, 50);
      check();
    })`);

    // 1. Assert bottom nav & layout geometry across 3 real mobile phone sizes AND after scrolling
    for (const vp of [
      { name: 'Android Tall (412x915)', width: 412, height: 915 },
      { name: 'iPhone SE (375x667)', width: 375, height: 667 },
      { name: 'Compact Android (360x800)', width: 360, height: 800 }
    ]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: 2,
        mobile: true
      });
      await new Promise((r) => setTimeout(r, 120));

      for (const tab of ['goals', 'today', 'coach']) {
        const metrics = await cdp.evaluate(`(() => {
          document.querySelector('.nav-pill-btn[data-tab="${tab}"]').click();
          const main = document.getElementById('app-main');
          main.scrollTop = main.scrollHeight;
          const nav = document.querySelector('.floating-nav').getBoundingClientRect();
          const header = document.querySelector('.topbar').getBoundingClientRect();
          const composer = document.querySelector('.coach-composer-dock')?.getBoundingClientRect() || null;
          return {
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
            scrollWidth: document.documentElement.scrollWidth,
            nav: { top: nav.top, bottom: nav.bottom, left: nav.left, right: nav.right, height: nav.height, width: nav.width },
            headerBottom: header.bottom,
            composer: composer ? { top: composer.top, bottom: composer.bottom } : null
          };
        })()`);

        assert.ok(metrics.scrollWidth <= metrics.innerWidth + 1, `${vp.name} [${tab}]: horizontal overflow (${metrics.scrollWidth} > ${metrics.innerWidth})`);
        assert.ok(metrics.nav.height >= 44, `${vp.name} [${tab}]: bottom nav collapsed (${metrics.nav.height}px)`);
        assert.ok(metrics.nav.top >= metrics.headerBottom, `${vp.name} [${tab}]: bottom nav collided with topbar`);
        assert.ok(metrics.nav.bottom <= metrics.innerHeight + 0.5, `${vp.name} [${tab}]: bottom nav clipped off-screen (${metrics.nav.bottom} > ${metrics.innerHeight})`);
        if (tab === 'coach' && metrics.composer) {
          assert.ok(metrics.composer.bottom <= metrics.nav.top + 2, `${vp.name} [coach]: composer overlapped bottom nav (${metrics.composer.bottom} > ${metrics.nav.top})`);
        }
      }
    }

    // 2. Real DOM test on Today: open native Sleep & Weight Vitals dialog, enter values, submit, verify UI updates!
    const vitalsCheck = await cdp.evaluate(`(async () => {
      document.querySelector('.nav-pill-btn[data-tab="today"]').click();
      await new Promise((r) => setTimeout(r, 60));
      document.querySelector('[data-open-vitals="sleep"]').click();
      const dlg = document.getElementById('vitals-dialog');
      const isOpen = dlg.open;
      document.getElementById('v-sleep-hrs').value = '7.6';
      document.getElementById('v-bedtime').value = '22:30';
      document.getElementById('v-weight').value = '86.4';
      document.getElementById('vitals-form').requestSubmit();
      await new Promise((r) => setTimeout(r, 120));
      const sleepText = document.querySelector('[data-open-vitals="sleep"]').textContent.trim();
      const weightText = document.querySelector('[data-open-vitals="weight"]').textContent.trim();
      return { isOpen, closedAfterSubmit: !dlg.open, sleepText, weightText };
    })()`);

    assert.equal(vitalsCheck.isOpen, true);
    assert.equal(vitalsCheck.closedAfterSubmit, true);
    assert.match(vitalsCheck.sleepText, /7\.6h sleep/);
    assert.match(vitalsCheck.weightText, /86\.4 kg/);

    // 3. Real IndexedDB test on Coach: seed stale err_ bubbles + out-of-order legacy messages, reload, assert ZERO err_ bubbles & exact chronological order!
    await cdp.evaluate(`(async () => {
      const db = await new Promise((resolve) => {
        const req = indexedDB.open('questos_2027_db', 1);
        req.onsuccess = () => resolve(req.result);
      });
      await new Promise((resolve) => {
        const tx = db.transaction('kv', 'readwrite');
        tx.objectStore('kv').put({
          messages: [
            { id: 'err_1798860000000', role: 'coach', text: 'Coach error: AI_UPSTREAM_503' },
            { id: 'u_1798830000000', role: 'user', text: 'First question' },
            { id: 'm_1798830005000', role: 'coach', text: 'First reply', status: 'pending' },
            { id: 'u_1798868000000', role: 'user', text: 'Latest question', createdAt: new Date(1798868000000).toISOString() }
          ]
        }, 'coachLocal');
        tx.oncomplete = () => resolve();
      });
    })()`);

    await cdp.send('Page.reload', { ignoreCache: true });
    await new Promise((r) => setTimeout(r, 700));
    const coachCheck = await cdp.evaluate(`(() => {
      document.querySelector('.nav-pill-btn[data-tab="coach"]').click();
      const bubbles = Array.from(document.querySelectorAll('.chat-bubble')).map((el) => el.textContent.trim());
      return {
        hasStale503: bubbles.some((b) => b.includes('AI_UPSTREAM_503')),
        firstIdx: bubbles.findIndex((b) => b.includes('First question')),
        replyIdx: bubbles.findIndex((b) => b.includes('First reply')),
        latestIdx: bubbles.findIndex((b) => b.includes('Latest question'))
      };
    })()`);

    assert.equal(coachCheck.hasStale503, false, 'Stale err_ bubbles must be purged on reload/hydrate');
    assert.ok(coachCheck.firstIdx > 0 && coachCheck.firstIdx < coachCheck.replyIdx && coachCheck.replyIdx < coachCheck.latestIdx, 'Chat messages must render in strict chronological order');

    // Focusing #coach-input without a shrunk visualViewport must NEVER hide .floating-nav
    const navAfterFocus = await cdp.evaluate(`(() => {
      const inp = document.getElementById('coach-input');
      inp.focus();
      const r = document.querySelector('.floating-nav').getBoundingClientRect();
      return { height: r.height, bottom: r.bottom, innerHeight: window.innerHeight, keyboardOpen: document.documentElement.classList.contains('keyboard-open') };
    })()`);
    assert.equal(navAfterFocus.keyboardOpen, false);
    assert.ok(navAfterFocus.height >= 44 && navAfterFocus.bottom <= navAfterFocus.innerHeight + 0.5);

    // 4. Reviews & Memory drawer: verify "Copy Context for AGY" buttons exist & trigger clean status message
    const agyCopyCheck = await cdp.evaluate(`(async () => {
      document.getElementById('open-reviews-from-coach').click();
      await new Promise((r) => setTimeout(r, 80));
      const dlg = document.getElementById('reviews-dialog');
      const btns = Array.from(dlg.querySelectorAll('[data-copy-agy]'));
      if (btns.length !== 3) return { ok: false, count: btns.length };
      btns[0].click();
      await new Promise((r) => setTimeout(r, 80));
      const status = document.getElementById('copy-agy-status').textContent.trim();
      dlg.close();
      return { ok: true, count: btns.length, status };
    })()`);
    assert.equal(agyCopyCheck.ok, true);
    assert.equal(agyCopyCheck.count, 3);
    assert.match(agyCopyCheck.status, /weekly/i);

    // 5. Settings -> AI Coach: verify Speed Test button exists and model select auto-saves immediately
    const aiSettingsCheck = await cdp.evaluate(`(() => {
      document.getElementById('open-settings-btn').click();
      document.querySelector('[data-set-tab="ai"]').click();
      const speedBtn = document.getElementById('ai-speed-test-btn');
      const sel = document.getElementById('ai-model-select');
      sel.innerHTML = '<option value="gemini-3.5-flash-lite">gemini-3.5-flash-lite</option><option value="gemini-3.8-flash">gemini-3.8-flash</option>';
      sel.hidden = false;
      sel.value = 'gemini-3.5-flash-lite';
      sel.dispatchEvent(new Event('change'));
      const saved = JSON.parse(localStorage.getItem('questos_ai_config_v1') || '{}');
      return { hasSpeedBtn: Boolean(speedBtn), savedModel: saved.model };
    })()`);

    assert.equal(aiSettingsCheck.hasSpeedBtn, true);
    assert.equal(aiSettingsCheck.savedModel, 'gemini-3.5-flash-lite');

    // 5. Zero runtime JS errors or console errors!
    assert.deepEqual(cdp.pageExceptions, [], `Uncaught page exceptions: ${cdp.pageExceptions.join('; ')}`);
    assert.deepEqual(cdp.consoleErrors, [], `Console errors: ${cdp.consoleErrors.join('; ')}`);
  } finally {
    if (cdp) await cdp.cleanup();
    server.close();
  }
});
