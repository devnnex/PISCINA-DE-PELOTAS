const CACHE_NAME = 'piscina-pwa-__PISCINA_APP_VERSION__';
const APP_SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './manifest.webmanifest',
  './images/logo.png',
  './sound/alarm.mp3'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key.startsWith('piscina-pwa-') && key !== CACHE_NAME).map(key => caches.delete(key))))
      .then(() => self.clients.claim())
      .then(() => self.clients.matchAll({ type: 'window' }))
      .then(clients => clients.forEach(client => client.postMessage({ type: 'APP_UPDATED' })))
  );
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  const shellPaths = APP_SHELL.map(path => new URL(path, self.registration.scope).pathname);
  if (!shellPaths.includes(url.pathname) && event.request.mode !== 'navigate') return;
  event.respondWith(
    fetch(event.request, { cache: 'no-cache' })
      .then(response => {
        if (response.ok) {
          const copy = response.clone();
          event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy)));
        }
        return response;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true }).then(cached => cached || (event.request.mode === 'navigate' ? caches.match('./index.html') : Response.error())))
  );
});

self.addEventListener('push', event => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch (error) {
    payload = { title: 'Tiempo terminado', body: event.data ? event.data.text() : 'Hay una alerta pendiente.' };
  }
  const title = payload.title || 'Piscina de Pelotas';
  const options = {
    body: payload.body || 'Hay una alerta pendiente.',
    icon: './images/logo.png',
    badge: './images/logo.png',
    tag: payload.tag || 'piscina-alert',
    requireInteraction: true,
    data: payload.url || './index.html'
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const targetUrl = event.notification.data || './index.html';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clients => {
      const safeUrl = new URL(targetUrl, self.registration.scope);
      const target = safeUrl.origin === self.location.origin ? safeUrl.href : self.registration.scope;
      const existing = clients.find(client => client.url.startsWith(self.registration.scope));
      if (existing) { existing.postMessage({ type: 'refresh' }); return existing.focus(); }
      return self.clients.openWindow(target);
    })
  );
});
