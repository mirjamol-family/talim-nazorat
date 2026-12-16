/* Ta'lim & Nazorat: service worker (ilova qobig'ini oflayn saqlash).
 * Versiyani (VER) o'zgartirsangiz, eski nusxalar o'chadi va yangilari yuklanadi. */
var VER = 'tn-shell-v1';
var SHELL = ['./', 'index.html', 'offline.js', 'config.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png'];
var CDN = [
  'https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap',
  'https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/css/bootstrap.min.css',
  'https://cdn.jsdelivr.net/npm/bootstrap-icons@1.11.3/font/bootstrap-icons.min.css',
  'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js'
];
var CDN_HOSTS = ['cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(VER).then(function (c) {
    return Promise.all(SHELL.map(function (u) { return c.add(u).catch(function () {}); })
      .concat(CDN.map(function (u) { return c.add(new Request(u, { mode: 'no-cors' })).catch(function () {}); })));
  }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (ks) { return Promise.all(ks.filter(function (k) { return k !== VER; }).map(function (k) { return caches.delete(k); })); })
    .then(function () { return self.clients.claim(); }));
});
self.addEventListener('fetch', function (e) {
  var r = e.request;
  if (r.method !== 'GET') return;                                   // API (POST) to'g'ridan-to'g'ri tarmoqqa ketadi
  var u = new URL(r.url);
  if (u.hostname === 'script.google.com' || u.hostname.endsWith('googleusercontent.com')) return;
  if (u.origin === location.origin) {                               // ilova fayllari: avval nusxa, fonda yangilanadi
    e.respondWith(caches.open(VER).then(function (c) {
      var key = r.mode === 'navigate' ? 'index.html' : r;
      return c.match(key, { ignoreSearch: true }).then(function (hit) {
        var net = fetch(r).then(function (res) { if (res && res.ok) c.put(key, res.clone()); return res; }).catch(function () { return hit; });
        return hit || net;
      });
    }));
    return;
  }
  if (CDN_HOSTS.indexOf(u.hostname) > -1) {                         // kutubxona, shrift: avval nusxa
    e.respondWith(caches.open(VER).then(function (c) {
      return c.match(r).then(function (hit) {
        return hit || fetch(r).then(function (res) { c.put(r, res.clone()); return res; });
      });
    }));
  }
});
