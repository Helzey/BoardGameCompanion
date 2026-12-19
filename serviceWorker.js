// Strategie für die eigenen Dateien: "Network first"
// -> Online kommt immer die aktuelle Version vom Server (index.html, CSS und JS passen damit sicher zusammen),
//    offline springt der Cache ein.
// -> Lucide (externe, versionierte Datei) kommt aus dem Cache, da sie sich nie ändert.
// -> API-Anfragen (BGG / Proxy) laufen immer direkt ins Netz; die Sammlung cacht die App selbst im localStorage.
const CACHE_NAME = "bgcCache_V0.4.0";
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
      // cache: "reload" = am HTTP-Cache des Browsers vorbei, sonst können alte Dateien im neuen Cache landen
      await cache.addAll(ASSETS.map(url => new Request(url, { cache: "reload" })));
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

  // Lucide: Cache zuerst
  if (request.url === LUCIDE_URL) {
    event.respondWith(caches.match(request).then(cached => cached || fetch(request)));
    return;
  }

  // Alles von fremden Servern (BGG, Proxy, Bilder) normal übers Netz
  if (url.origin !== self.location.origin) return;

  // Eigene Dateien: Netz zuerst (am HTTP-Cache vorbei), bei Erfolg Cache aktualisieren, offline aus dem Cache
  event.respondWith(
    caches.open(CACHE_NAME).then(async cache => {
      try {
        const response = await fetch(request, { cache: "no-cache" });
        if (response.ok) cache.put(request, response.clone());
        return response;
      } catch {
        const cached = await cache.match(request, { ignoreSearch: true });
        return cached || Response.error();
      }
    })
  );
});
