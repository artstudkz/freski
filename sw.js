// Service worker: приложение открывается без интернета и само обновляется.
// При изменении файлов приложения увеличьте VERSION — телефоны подхватят обновление.
const VERSION = 'v1.6.0';
const SHELL = `shell-${VERSION}`;
const OCR = 'ocr-v7'; // Tesseract и языковые данные — большие, меняются редко

const SHELL_FILES = [
  './', 'index.html', 'styles.css', 'themes.css', 'themes2.css', 'money.css', 'prints.css', 'manifest.webmanifest',
  'js/app.js', 'js/motivation.js', 'js/report.js', 'js/db.js', 'js/ocr.js', 'js/parse.js', 'js/config.js',
  'vendor/supabase.js', 'vendor/tesseract/tesseract.min.js', 'vendor/tesseract/worker.min.js',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  // cache: 'reload' — мимо HTTP-кэша браузера, чтобы не сохранить старые файлы
  e.waitUntil(caches.open(SHELL)
    .then((c) => c.addAll(SHELL_FILES.map((u) => new Request(u, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(
    keys.filter((k) => k !== SHELL && k !== OCR).map((k) => caches.delete(k)),
  )).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return; // запросы к Supabase не трогаем

  // ядро Tesseract и языковые данные: из кэша, при первом обращении — скачать и сохранить
  if (url.pathname.includes('/vendor/tesseract/core/') || url.pathname.includes('/vendor/tesseract/lang/')) {
    e.respondWith(caches.open(OCR).then(async (c) => {
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) c.put(req, res.clone());
      return res;
    }));
    return;
  }

  // файлы приложения: сначала сеть (с проверкой свежести), при слабом интернете — кэш
  e.respondWith((async () => {
    const cache = await caches.open(SHELL);
    const cached = await cache.match(req, { ignoreSearch: true }) || (req.mode === 'navigate' ? await cache.match('index.html') : null);
    const net = fetch(req, { cache: 'no-cache' }).then((res) => { if (res.ok) cache.put(req, res.clone()); return res; });
    if (!cached) return net;
    // ждём сеть не дольше 4 секунд, потом отдаём кэш
    return Promise.race([net.catch(() => cached), new Promise((r) => setTimeout(() => r(cached), 4000))]);
  })());
});
