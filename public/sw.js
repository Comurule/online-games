/* Word Game House service worker: makes the app installable and lets it open offline.
 *
 * - The app itself (page, script, styles, icons) and GM-only mode's files (game rules,
 *   cards, dictionary) are cached on install, so GM-only games work with no connection.
 * - Network first: when online you always get the latest version (and the cache is
 *   refreshed); when offline the cached copy is used. No version bumps needed.
 * - Live rooms (/api, Socket.IO) are never cached: they need the server anyway.
 */
'use strict';

const CACHE = 'wgh-app';
const SHELL = [
  '/',
  '/app.js',
  '/styles.css',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png',
  '/local/engine.js',
  '/local/content.json',
];
const BIG = ['/local/dictionary.txt']; // 2–3 MB: cached on install, refreshed in the background
const NETWORK_TIMEOUT_MS = 4000; // on a very weak signal, fall back to the cached copy

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.addAll(SHELL);
      await cache.addAll(BIG).catch(() => {}); // GM-only still works without it (no dictionary check)
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) if (key !== CACHE) await caches.delete(key);
      await self.clients.claim();
    })()
  );
});

function fetchWithTimeout(request) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), NETWORK_TIMEOUT_MS);
    fetch(request).then(
      (res) => {
        clearTimeout(timer);
        resolve(res);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function networkFirst(request, key) {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetchWithTimeout(request);
    if (res.ok) cache.put(key, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(key, { ignoreSearch: true });
    if (hit) return hit;
    throw err;
  }
}

async function cacheFirstRefresh(event, key) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(key);
  const refresh = fetch(event.request)
    .then((res) => (res.ok ? cache.put(key, res.clone()).then(() => res) : res))
    .catch(() => null);
  if (hit) {
    event.waitUntil(refresh);
    return hit;
  }
  return (await refresh) || Response.error();
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.includes('/socket.io/')) return; // live rooms: network only

  if (req.mode === 'navigate') {
    event.respondWith(networkFirst(req, '/')); // any page (e.g. /?room=ABCD) opens the app
  } else if (BIG.includes(url.pathname)) {
    event.respondWith(cacheFirstRefresh(event, url.pathname));
  } else if (SHELL.includes(url.pathname) || url.pathname.startsWith('/icons/') || url.pathname.startsWith('/local/')) {
    event.respondWith(networkFirst(req, url.pathname));
  }
});
