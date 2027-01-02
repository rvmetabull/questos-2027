// Superfocus — Parse-time theme, standalone mode, meta theme-color & Service Worker bootstrap
// Externalized from index.html so strict Content-Security-Policy (script-src 'self') blocks all inline XSS.
(function () {
  var PALETTE_COLORS = {
    teal: '#0F766E',
    cobalt: '#2563EB',
    sage: '#166534',
    terracotta: '#C2410C',
    ink: '#27272A'
  };

  var standalone =
    (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
    window.navigator.standalone === true;
  if (standalone) document.documentElement.classList.add('is-standalone');

  try {
    var prefs = JSON.parse(localStorage.getItem('questos_theme_v1') || '{}');
    var palette = prefs.palette || 'teal';
    var mode = prefs.mode || 'auto';
    var prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    var resolved = mode === 'auto' ? (prefersDark ? 'dark' : 'light') : mode;
    document.documentElement.setAttribute('data-palette', palette);
    document.documentElement.setAttribute('data-mode', mode);
    document.documentElement.setAttribute('data-resolved-mode', resolved);
    var meta = document.getElementById('meta-theme-color');
    if (meta) {
      meta.setAttribute('content', resolved === 'dark' ? '#111418' : (PALETTE_COLORS[palette] || '#0F766E'));
    }
  } catch (_e) {}

  if ('serviceWorker' in navigator) {
    window.__swHadController = Boolean(navigator.serviceWorker.controller);
    window.__swRegPromise = navigator.serviceWorker
      .register('./sw.js', { scope: './' })
      .catch(function () {
        return null;
      });
  }
})();
