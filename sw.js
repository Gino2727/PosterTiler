// Permite usar la app sin conexión. Primero intenta la red para no servir versiones antiguas.
const CACHE = 'postertiler-v2';
const FILES = [
  './', 'index.html', 'css/styles.css', 'js/app.js', 'js/core.js', 'js/render.js', 'js/export.js', 'js/i18n.js',
  'vendor/pdf-lib.min.js', 'vendor/fflate.min.js', 'manifest.webmanifest',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png',
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('postertiler-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
  const { request } = event;
  // Solo archivos propios: las imágenes importadas desde enlaces no se guardan
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;
  event.respondWith(fetch(request).then(response => {
    if (response.ok) {
      const copy = response.clone();
      caches.open(CACHE).then(cache => cache.put(request, copy));
    }
    return response;
  }).catch(() => caches.match(request, { ignoreSearch: true })));
});
