/* Cartella Salute — service worker: l'app si apre anche senza rete.
   File dell'app: prima la rete (così gli aggiornamenti arrivano subito), poi la copia salvata.
   Librerie da cdnjs e caratteri: prima la copia salvata.
   Google, Drive e motori IA non passano mai di qui (dati sempre freschi, niente in cache). */
const CACHE = 'cartella-salute-2.1.0';
const APP = ['./', './index.html', './cs-motore.js', './config.js', './manifest.webmanifest', './icona-192.png', './icona-512.png'];

self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(APP)).catch(() => null));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(k => Promise.all(k.filter(n => n !== CACHE).map(n => caches.delete(n)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET') return;
  const u = new URL(r.url);
  const stessa = u.origin === self.location.origin;
  const libreria = u.hostname === 'cdnjs.cloudflare.com' || u.hostname === 'fonts.googleapis.com' || u.hostname === 'fonts.gstatic.com';
  if (stessa) {
    e.respondWith(fetch(r, { cache: 'no-cache' }).then(resp => { if (resp.ok) { const c = resp.clone(); caches.open(CACHE).then(x => x.put(r, c)); } return resp; })
      .catch(() => caches.match(r).then(m => m || caches.match('./index.html'))));
  } else if (libreria) {
    e.respondWith(caches.match(r).then(m => m || fetch(r).then(resp => { if (resp.ok || resp.type === 'opaque') { const c = resp.clone(); caches.open(CACHE).then(x => x.put(r, c)); } return resp; })));
  }
});
