// Service worker: guarda o app no aparelho para funcionar sem internet.
// Ao alterar arquivos do app, aumente a versão abaixo.
const CACHE = 'meutreino-v11';
const ARQUIVOS = ['./', './index.html', './manifest.webmanifest', './nuvem.js', './firebase-config.js',
  './icons/icon-192.png', './icons/icon-512.png', './icons/apple-touch-icon.png'];
const SDK = 'https://www.gstatic.com/firebasejs/13.4.0/';
const SDK_ARQUIVOS = ['firebase-app.js', 'firebase-auth.js', 'firebase-firestore.js'].map(f => SDK + f);

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await c.addAll(ARQUIVOS);
    // a biblioteca do Firebase é opcional: se falhar, o app funciona só localmente
    await Promise.all(SDK_ARQUIVOS.map(u => c.add(u).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// Só cuida dos arquivos do app e da biblioteca do Firebase.
// Login e banco de dados (googleapis etc.) passam direto, sem cache.
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const doApp = url.origin === self.location.origin;
  const daBiblioteca = req.url.startsWith(SDK);
  if (!doApp && !daBiblioteca) return;

  if (daBiblioteca) {   // versão fixa: cache primeiro
    e.respondWith(caches.match(req).then(r => r || fetch(req).then(resp => {
      const copia = resp.clone(); caches.open(CACHE).then(c => c.put(req, copia)); return resp;
    })));
    return;
  }
  // arquivos do app: rede primeiro (pega atualizações); sem internet, usa a cópia guardada
  e.respondWith(
    fetch(req)
      .then(r => { if (r.ok) { const copia = r.clone(); caches.open(CACHE).then(c => c.put(req, copia)); } return r; })
      .catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || caches.match('./index.html')))
  );
});
