const SHELL_CACHE = 'wcrt-v5-shell-3';
const TILE_CACHE = 'wcrt-v5-tiles-1';
const SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './routes-data.js',
  './osm-sync.js',
  './app.js',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './apple-touch-icon.png',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then(cache =>
      Promise.allSettled(SHELL_ASSETS.map(url => cache.add(url)))
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== SHELL_CACHE && k !== TILE_CACHE).map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (/overpass|project-osrm/i.test(url.hostname)) return;

  if (/tile\.openstreetmap|arcgisonline|opentopomap/i.test(url.hostname)) {
    event.respondWith(
      caches.open(TILE_CACHE).then(async cache => {
        const hit = await cache.match(req);
        if (hit) return hit;
        try {
          const fresh = await fetch(req);
          if (fresh && (fresh.ok || fresh.type === 'opaque')) cache.put(req, fresh.clone());
          return fresh;
        } catch {
          return hit || Response.error();
        }
      })
    );
    return;
  }

  // Network-first for app shell so GitHub updates show up right away (offline fallback to cache)
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(req).then(fresh => {
        if (fresh && fresh.ok) {
          caches.open(SHELL_CACHE).then(c => c.put(req, fresh.clone()));
        }
        return fresh;
      }).catch(() => caches.match(req).then(hit => hit || caches.match('./index.html')))
    );
    return;
  }

  // Cache-first for pinned CDN assets (Leaflet)
  event.respondWith(
    caches.match(req).then(cached => {
      const fetchPromise = fetch(req).then(fresh => {
        if (fresh && fresh.ok) caches.open(SHELL_CACHE).then(c => c.put(req, fresh.clone()));
        return fresh;
      }).catch(() => cached);
      return cached || fetchPromise;
    })
  );
});
