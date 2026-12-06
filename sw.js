// オフライン用サービスワーカー
// 方針: ネット優先（最新を取得してキャッシュ更新）→ 失敗したらキャッシュから返す
const CACHE = 'tasklist-v7';
const ASSETS = [
  './',
  './index.html',
  './css/style.css',
  './js/app.js',
  './js/db.js',
  './js/util.js',
  './js/export.js',
  './js/recur.js',
  './js/holidays-jp.js',
  './js/repeat-ui.js',
  './js/calendar-ui.js',
  './js/sync.js',
  './js/notify.js',
  './js/config.js',
  './js/vendor/supabase-2.118.0.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// ---- プッシュ通知 ----
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'タスク', {
    body: d.body || '',
    tag: d.tag || undefined,
    icon: './icons/icon-192.png',
    badge: './icons/icon-192.png',
    data: { task: d.task || null },
  }));
});

// 通知をタップ → アプリを前面に出し、タスクの通知ならそのタスクを開く
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const task = e.notification.data?.task;
  const url = new URL(task ? `./?task=${encodeURIComponent(task)}` : './', self.registration.scope).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const w = wins.find((c) => c.url.startsWith(self.registration.scope));
    if (w) {
      await w.focus();
      if (task) w.postMessage({ type: 'open-task', id: task });
      return;
    }
    await self.clients.openWindow(url);
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match('./index.html')))
  );
});
