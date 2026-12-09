const CACHE = "arxivranger-v18";
const SHELL = ["./", "index.html", "styles.css", "manifest.webmanifest", "privacy.html", "icons/icon.svg", "icons/icon-192.png",
  "js/main.js", "js/db.js", "js/source.js", "js/taxonomy.js", "js/swipe.js", "js/config.js", "js/auth.js", "js/backup.js", "js/vectors.js", "js/lr.js", "js/train-worker.js", "js/strategy.js",
  "vendor/katex/katex.min.css", "vendor/katex/katex.min.js", "vendor/katex/auto-render.min.js"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)));
  self.skipWaiting();
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});
// network-first (fresh code/data when online, cached copy offline)
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  // Only our own static files are handled here. The API (any other origin, or /api/*) and accounts.google.com
  // are never intercepted or cached: they go straight to the network.
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin || url.pathname.includes("/api/")) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request))
  );
});
// redeploy 1796288621
