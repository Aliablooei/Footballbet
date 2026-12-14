// EPICORE service worker: caches only the static app shell (same-origin GET).
// API responses (cross-origin Worker) are NEVER cached or intercepted, so signals/odds are always live.
const CACHE = "epicore-shell-v3";
const ASSETS = ["./", "./index.html", "./style.css", "./script.js", "./i18n.js", "./config.js", "./manifest.webmanifest", "./assets/icon.svg"];

self.addEventListener("install", (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting())); });
self.addEventListener("activate", (e) => { e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== self.location.origin) return;
  // Never touch live data, even if the API is served from the same origin (e.g. behind a custom domain).
  if (/^\/(api|admin|health|db)(\/|$)/.test(url.pathname)) return;
  // stale-while-revalidate for the static shell only; falls back to cache when offline
  e.respondWith(caches.open(CACHE).then(async (cache) => {
    const hit = await cache.match(req);
    const net = fetch(req).then((res) => { if (res.ok) cache.put(req, res.clone()); return res; }).catch(() => hit);
    return hit || net;
  }));
});
