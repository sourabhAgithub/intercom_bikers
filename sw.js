// Service worker: caches the whole app so it opens with no internet after one visit.
// Bump VERSION whenever you change any file so phones pick up the update.
const VERSION = 'bikecom-v30';
const FILES = [
  './',
  'css/style.css',
  'js/app.js',
  'js/config.js',
  'js/rtc.js',
  'js/signal-online.js',
  'js/qr.js',
  'js/pack.js',
  'js/group.js',
  'js/compact.js',
  'js/music.js',
  'js/musicqueue.js',
  'js/turn.js',
  'js/musicsync.js',
  'js/voicegate.js',
  'js/voicegate-worklet.js',
  'js/float.js',
  'js/auth.js',
  'js/avatars.js',
  'img/ride-bg.svg',
  'vendor/qrcode.mjs',
  'vendor/jsQR.js',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Network-first for our own files (so updates arrive when online), cache fallback when offline.
// Cross-origin requests (the ntfy.sh signalling relay) are never touched.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  // A hotspot with no mobile data can make requests hang instead of failing, so give up after 3 s.
  const network = Promise.race([
    fetch(e.request),
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000)),
  ]);
  e.respondWith(
    network
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(VERSION).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(async () => (await caches.match(e.request, { ignoreSearch: true })) || Response.error())
  );
});
