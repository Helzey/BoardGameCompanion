// Cloudflare Worker: Proxy für die BGG XML API 2
// - Der BGG-Token liegt als Secret (BGG_TOKEN) im Worker und ist nie im Browser sichtbar.
// - Nur die Endpunkte /collection und /thing mit erlaubten Parametern werden weitergeleitet.
// - Erfolgreiche Antworten werden 1 Stunde im Cloudflare-Cache gehalten (schont das BGG Rate Limit).
// - Browser-Zugriffe sind nur von den Origins in ALLOWED_ORIGINS erlaubt (siehe wrangler.toml).

const BGG_BASE = "https://boardgamegeek.com/xmlapi2/";
const CACHE_SECONDS = 3600;

const ALLOWED_PARAMS = {
  collection: ["username", "own", "rated", "stats", "subtype", "excludesubtype", "brief"],
  thing: ["id", "type", "stats"]
};

export default {
  async fetch(request, env, ctx) {
    const allowedOrigins = (env.ALLOWED_ORIGINS || "")
      .split(",").map(s => s.trim()).filter(Boolean);
    const origin = request.headers.get("Origin");

    const cors = {
      "Access-Control-Allow-Origin": origin && allowedOrigins.includes(origin) ? origin : allowedOrigins[0] || "",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Expose-Headers": "Retry-After",
      "Vary": "Origin"
    };
    const reply = (body, status) => new Response(body, { status, headers: { ...cors, "Content-Type": "text/plain; charset=utf-8" } });

    // Fremde Webseiten abweisen (schützt nicht gegen Skripte außerhalb eines Browsers)
    if (origin && !allowedOrigins.includes(origin)) return reply("Origin nicht erlaubt", 403);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "GET") return reply("Methode nicht erlaubt", 405);
    if (!env.BGG_TOKEN) return reply("BGG_TOKEN ist im Worker nicht gesetzt", 500);

    const url = new URL(request.url);
    const endpoint = url.pathname.replace(/^\/+|\/+$/g, "");
    const allowed = ALLOWED_PARAMS[endpoint];
    if (!allowed) return reply("Unbekannter Endpunkt", 404);

    // Nur erlaubte Parameter übernehmen, sortiert für einen stabilen Cache-Key
    const params = new URLSearchParams();
    [...url.searchParams.keys()].filter(k => allowed.includes(k)).sort()
      .forEach(k => params.set(k, url.searchParams.get(k)));
    const target = BGG_BASE + endpoint + "?" + params.toString();

    const cache = caches.default;
    const cacheKey = new Request(target);
    let response = await cache.match(cacheKey);

    if (!response) {
      const upstream = await fetch(target, {
        headers: { "Authorization": `Bearer ${env.BGG_TOKEN}` }
      });
      response = new Response(upstream.body, upstream);
      // Nur fertige Antworten cachen (202 = BGG bereitet noch vor)
      if (upstream.status === 200) {
        response.headers.set("Cache-Control", `public, max-age=${CACHE_SECONDS}`);
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
      }
    }

    const out = new Response(response.body, response);
    Object.entries(cors).forEach(([k, v]) => out.headers.set(k, v));
    return out;
  }
};
