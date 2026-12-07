const CACHE_NAME = 'ap-ponchi-pwa-v4';
const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './config.js',
  './data.js',
  './app.js',
  './manifest.json',
  './icon.svg',
  './icon-180.png',
  './icon-192.png',
  './icon-512.png',
  './images/ch2_3_dma.jpg',
  './images/ch3_1_virtualization.jpg',
  './images/ch3_2_dual_duplex.jpg',
  './images/ch3_2_dual_duplex_simple.jpg',
  './images/ch4_2_fragmentation.jpg',
  './images/ch4_2_fragmentation_summary.jpg',
  './images/ch4_2_heap_stack.jpg',
  './images/ch4_2_virtual_memory.jpg',
  './images/ch4_2_memory_summary.jpg',
  './images/ch4_3_deadlock.jpg',
  './images/ch4_3_deadlock_illust.jpg',
  './images/ch4_3_deadlock_basic.jpg',
  './images/ch5_1_usability.jpg',
  './images/ch5_1_usability_simple.jpg',
  './images/ch6_2_db_keys.jpg',
  './images/ch6_3_sql_select.jpg',
  './images/ch6_3_sql_set.jpg',
  './images/ch6_3_sql_set_hd.jpg',
  './images/ch6_4_acid.jpg',
  './images/ch6_4_acid_commit.jpg',
  './images/ch7_1_osi_tcpip.jpg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);

  // GAS同期APIはキャッシュせず常にネットワークへ
  if (url.hostname.indexOf('script.google.com') !== -1 || url.hostname.indexOf('googleusercontent.com') !== -1) {
    return;
  }
  if (url.origin !== self.location.origin) return;

  const isMedia = /\.(jpg|jpeg|png|svg|webp)$/i.test(url.pathname);

  if (isMedia) {
    // 画像・アイコンは Cache-First（超高速＆通信節約）
    event.respondWith(
      caches.match(event.request, { ignoreSearch: true }).then((cached) => {
        if (cached) return cached;
        return fetch(event.request).then((res) => {
          if (res && res.ok) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(event.request, clone)).catch(() => {});
          }
          return res;
        });
      })
    );
  } else {
    // HTML / CSS / JS / manifest は Network-First（オンラインなら常に最新版を即反映・オフライン時はキャッシュ）
    event.respondWith(
      fetch(event.request).then((res) => {
        if (res && res.ok) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(event.request, clone)).catch(() => {});
        }
        return res;
      }).catch(() => caches.match(event.request, { ignoreSearch: true }))
    );
  }
});
