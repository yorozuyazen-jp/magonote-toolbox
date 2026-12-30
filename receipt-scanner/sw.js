// オフラインでも撮影画面を開けるよう、アプリ本体だけをキャッシュする。
// Google などの外部通信はキャッシュしない。更新時は VERSION を上げる。
// キャッシュ名の頭をツールごとに分け、ほかのツールのキャッシュは消さない
const PREFIX = 'magonote-receipt-scanner-';
const VERSION = `${PREFIX}v35`;
const ASSETS = ['./', './index.html', './styles.css', './crop.js', './app.js', './config.js', './manifest.webmanifest', './icons/icon-192.png', './icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(ASSETS.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith(PREFIX) && k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
// 同じサイトのファイルは「ネット優先・つながらなければキャッシュ」
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith(
    // ブラウザの一時保存（最大10分）を使わず、毎回サーバーに新しい版があるか確かめる（変わっていなければ軽い通信で済む）
    fetch(e.request.url, { cache: 'no-cache', credentials: 'same-origin' })
      .then((res) => { if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); } return res; })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match('./index.html')))
  );
});
