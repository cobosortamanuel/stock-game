// Service worker de Stock Game: permite abrir la app sin conexión.
//  - La página y los archivos sueltos: primero la red; si falla, la última copia.
//  - assets/ (llevan el hash en el nombre, nunca cambian): primero la copia.
//  - Los precios y las partidas NO pasan por aquí (son de otro dominio): la app usa sus propios datos guardados.
// Subir CACHE_NAME si cambia esta lógica.
const CACHE_NAME = 'stock-game-v6';
const SHELL = new URL('./index.html', self.registration.scope).href;

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

// La app avisa al arrancar: guardar todo lo de la versión actual (también las pantallas aún no visitadas)
// y borrar lo de versiones anteriores.
async function precache() {
  const response = await fetch(new URL('./precache.json', self.registration.scope), { cache: 'no-store' });
  if (!response.ok) return;
  const files = (await response.json()).map((f) => new URL(f, self.registration.scope).href);
  const cache = await caches.open(CACHE_NAME);
  await Promise.all(
    files.map(async (url) => {
      // Los archivos sin hash pueden haber cambiado: pedirlos siempre
      if (url.includes('/assets/') && (await cache.match(url))) return;
      const file = await fetch(url, { cache: url.includes('/assets/') ? 'default' : 'no-cache' });
      if (file.ok) await cache.put(url, file);
    })
  );
  const wanted = new Set(files);
  const stored = await cache.keys();
  await Promise.all(stored.filter((r) => r.url.includes('/assets/') && !wanted.has(r.url)).map((r) => cache.delete(r)));
}

self.addEventListener('message', (event) => {
  if (event.data?.type === 'PRECACHE') event.waitUntil(precache().catch(() => {}));
});

const offline = () => new Response('Sin conexión', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });

async function networkFirst(request, cacheKey) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    if (response.ok) await cache.put(cacheKey, response.clone());
    return response;
  } catch {
    return (await cache.match(cacheKey)) || offline();
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const stored = await cache.match(request);
  if (stored) return stored;
  try {
    const response = await fetch(request);
    if (response.ok) await cache.put(request, response.clone());
    return response;
  } catch {
    return offline();
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Comprobar la versión y la API local necesitan siempre la red
  if (/\/(version|precache)\.json$/.test(url.pathname) || url.pathname.includes('/api/')) return;

  if (request.mode === 'navigate') event.respondWith(networkFirst(request, SHELL));
  else if (url.pathname.includes('/assets/')) event.respondWith(cacheFirst(request));
  else event.respondWith(networkFirst(request, url.origin + url.pathname));
});
