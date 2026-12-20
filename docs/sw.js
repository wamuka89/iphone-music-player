const cacheName = 'ivm-v11';
const scope = self.registration.scope;
const index = new URL('./index.html', scope).href;
const assets = new Set([
  './index.html', './style.css', './app.js', './app-update.js', './storage.js', './dialog.js', './player.js', './cuts.js', './editor.js',
  './wire.js', './station-client.js', './station-app.js', './wake-lock.js', './wake-lock.mp4', './manifest.webmanifest',
  './icons/icon-192.png', './icons/icon-512.png', './vendor/peerjs.min.js', './vendor/peerjs.LICENSE',
].map((file) => new URL(file, scope).href));

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await cache.addAll([...assets].map((url) => new Request(url, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => /^ivm-v\d+$/.test(name) && name !== cacheName)
      .map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  url.search = '';
  url.hash = '';
  const asset = event.request.mode === 'navigate' && url.href === scope ? index : url.href;
  if (!assets.has(asset)) return;
  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    let result;
    try {
      result = await fetch(event.request, { cache: 'no-cache' });
      if (result.ok) {
        await cache.put(asset, result.clone()).catch(() => {});
        return result;
      }
    } catch { /* use the cached version while offline */ }
    return (await cache.match(asset)) || result || Response.error();
  })());
});
