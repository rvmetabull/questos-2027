// Superfocus (internal: QuestOS 2027) — Atomic Offline-First Service Worker
// 1. Navigations are CACHE-FIRST (<100ms offline/LIE-FI launch) without mutating active versioned cache in-place.
// 2. Updates stage atomically in a new versioned CACHE_NAME and activate only on user-confirmed SKIP_WAITING.
// 3. Cross-origin API calls (GitHub, Gemini, Groq, OpenRouter) bypass SW completely.

const CACHE_NAME = 'questos-shell-2027-v15';

const PRECACHE_URLS = [
  './',
  './index.html',
  './init.js',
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
    caches.open(CACHE_NAME).then((cache) =>
      cache.addAll(PRECACHE_URLS.map((u) => new Request(u, { cache: 'reload' })))
    )
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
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
  if (url.origin !== self.location.origin) return;

  // Navigations: serve immutable precached index.html immediately (never overwrite index.html against old JS!)
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = (await cache.match('./index.html')) || (await cache.match('./'));
      if (cached) {
        // Trigger SW byte-diff update check in background via registration
        event.waitUntil(self.registration.update().catch(() => {}));
        return cached;
      }
      try {
        return await fetch(req);
      } catch {
        return new Response('Offline — please reconnect once to cache Superfocus.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain;charset=utf-8' }
        });
      }
    })());
    return;
  }

  // Same-origin static assets: strict cache-first (exact URL match, no ignoreSearch poisoning)
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(req);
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
