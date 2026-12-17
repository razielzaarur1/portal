/* ==========================================================================
   VeriLearn Service Worker (offline support)
   Network first, cache as fallback: updates reach students right away and
   the app still opens offline.
   ========================================================================== */

const CACHE_NAME = 'verilearn-cache-v2';
const ASSETS_TO_CACHE = [
  './',
  './index.html',
  './manifest.json',
  './css/main.css',
  './css/editor.css',
  './js/app.js',
  './js/i18n.js',
  './js/progress.js',
  './js/editor.js',
  './js/vlog.js',
  './js/simulator.js',
  './js/waveform.js',
  './js/results.js',
  './js/circuit.js',
  './js/chat.js',
  './js/verilog_worker.js',
  './data/curriculum.js'
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS_TO_CACHE)).catch(() => {}));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('verilearn-cache-') && k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  // Only the app's own static files; never API calls, event streams or other sites
  if (req.method !== 'GET' || url.origin !== self.location.origin || !url.href.startsWith(self.registration.scope) || url.pathname.includes('/api/')) return;
  if ((req.headers.get('accept') || '').includes('text/event-stream')) return;
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req).then((cached) => cached || Response.error()))
  );
});
