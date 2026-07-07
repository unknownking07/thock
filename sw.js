/* Thock service worker — app shell cached for instant, offline-capable boot.
   Data (CoinGecko) is always network-first; the app already falls back to the
   bundled snapshot on its own, so we never cache stale market responses. */
const CACHE = 'thock-v1';
const SHELL = [
  '/', '/index.html', '/styles.css',
  '/js/app.js', '/js/data.js', '/js/sounds.js',
  '/data/snapshot.json', '/manifest.json',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;   // let CoinGecko / logo proxy hit the network directly

  // app shell + own assets: cache-first, refresh in the background
  e.respondWith(
    caches.match(req).then(hit => {
      const net = fetch(req).then(res => {
        if (res && res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
        return res;
      }).catch(() => hit);
      return hit || net;
    })
  );
});
