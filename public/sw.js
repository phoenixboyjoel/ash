// Cache only a public offline explanation. Never cache personal records or API responses.
self.addEventListener('install', event => event.waitUntil(caches.open('daybook-public-v1').then(cache => cache.add('/offline.html'))));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  if(event.request.mode === 'navigate') event.respondWith(fetch(event.request).catch(() => caches.match('/offline.html')));
});
