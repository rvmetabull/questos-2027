// QuestOS 2027 — Offline-First Service Worker (strictly following offline-first-pwa rules)
// 1. Navigations are CACHE-FIRST (instant <100ms launch even on crawling networks).
// 2. Freshness is a separate background diff: read cached.clone().text() BEFORE respondWith().
// 3. Every launched shell asset is precached and versioned together.

const CACHE_NAME = 'questos-shell-2027-v4';

const PRECACHE_URLS = [
  './',
  './index.html',
  './styles.css',
  './icons.js',
  './store.js',
  './sync.js',
  './ai.js',
  './app.js',
  './manifest.webmanifest',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Never intercept cross-origin API calls (GitHub, OpenRouter, Gemini, Groq)
  if (url.origin !== self.location.origin) return;

  // Navigations: strictly CACHE-FIRST + background HTML diff freshness check
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = (await cache.match('./index.html')) || (await cache.match('./'));

      if (cached) {
        // CRITICAL (offline-first-pwa): read cached body BEFORE handing response to respondWith()
        const servedTextPromise = cached.clone().text();
        event.waitUntil((async () => {
          try {
            const fresh = await fetch('./index.html', { cache: 'no-cache' });
            if (!fresh || !fresh.ok) return;
            const freshText = await fresh.clone().text();
            const servedText = await servedTextPromise;
            await cache.put('./index.html', fresh.clone());
            await cache.put('./', fresh);
            if (freshText !== servedText) {
              const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
              for (const c of allClients) {
                c.postMessage({ type: 'SW_HTML_UPDATED' });
              }
            }
          } catch {
            // Offline or slow network failed in background — cached shell already served cleanly
          }
        })());
        return cached;
      }

      // Cold first launch before precache settled
      try {
        const net = await fetch(req);
        if (net && net.ok) {
          cache.put('./index.html', net.clone());
        }
        return net;
      } catch {
        return new Response('Offline — please reconnect once to cache Superfocus.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain;charset=utf-8' }
        });
      }
    })());
    return;
  }

  // Same-origin static assets: cache-first, fall back to network & cache
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(req, { ignoreSearch: true });
    if (cached) return cached;
    try {
      const fresh = await fetch(req);
      if (fresh && fresh.ok) cache.put(req, fresh.clone());
      return fresh;
    } catch {
      return new Response('', { status: 504 });
    }
  })());
});
