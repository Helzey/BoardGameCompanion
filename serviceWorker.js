// Strategie: "Stale-While-Revalidate" für die eigenen Dateien.
// -> Die App startet sofort aus dem Cache und lädt im Hintergrund die aktuelle Version nach.
//    Änderungen sind damit spätestens beim zweiten Öffnen sichtbar, auch ohne CACHE_NAME zu erhöhen.
// -> API-Anfragen (BGG / Proxy) laufen immer direkt ins Netz; die Sammlung cacht die App selbst im localStorage.
const CACHE_NAME = "bgcCache_V0.3.0";
const LUCIDE_URL = "https://unpkg.com/lucide@0.468.0/dist/umd/lucide.min.js";
const ASSETS = [
  "./",
  "./index.html",
  "./style.css",
  "./config.js",
  "./script.js",
  "./manifest.json",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/powered_by_BGG_01_SM.png"
];

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async cache => {
      await cache.addAll(ASSETS);
      // Externe Bibliothek: Fehler hier sollen die Installation nicht verhindern
      await cache.add(LUCIDE_URL).catch(err => console.warn("Lucide nicht gecacht:", err));
    })
  );
  self.skipWaiting();
});

// Alte Caches löschen und sofort die Kontrolle übernehmen
self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  const isOwnFile = url.origin === self.location.origin;
  if (!isOwnFile && request.url !== LUCIDE_URL) return; // alles andere normal übers Netz

  event.respondWith(
    caches.open(CACHE_NAME).then(async cache => {
      const cached = await cache.match(request, { ignoreSearch: isOwnFile });
      const network = fetch(request)
        .then(response => {
          if (response.ok) cache.put(request, response.clone());
          return response;
        })
        .catch(() => cached || Response.error());

      if (cached) {
        event.waitUntil(network);
        return cached;
      }
      return network;
    })
  );
});
