// Board Game Companion
// Ablauf: BGG-API abfragen -> XML parsen -> Erweiterungen den Grundspielen zuordnen -> filtern/sortieren/anzeigen
// Konfiguration (Proxy, Sonderfälle, Promos) steht in config.js

let v_resData = [];        // Zusammengeführte Spiele (nur Grundspiele bzw. Erweiterungen ohne Grundspiel)
let v_collection = [];     // Sammlung des aktuellen Benutzers (roh, aus /collection)
let v_sort = "name";       // Sortierung, initial alphabetisch
let v_savedAt = null;      // Zeitpunkt der angezeigten Sammlung
let v_currentUser = null;  // aktuell geladener Benutzer
let v_loadId = 0;          // Zähler, um Antworten veralteter Ladevorgänge zu verwerfen
let v_ratings = null;      // Ratings eines anderen Benutzers: { user, map: { id: rating } } oder null = eigene
let v_ratingUser = "";     // aktuell geladener Ratings-Benutzer (klein geschrieben, "" = wie Sammlung)
let v_ratingLoadId = 0;    // wie v_loadId, für die Ratings

const THING_BATCH_SIZE = 20;       // BGG erlaubt max. 20 IDs pro /thing-Anfrage
const BATCH_PAUSE_MS = 500;        // kleine Pause zwischen Anfragen, um BGG zu schonen
const CACHE_VERSION = 2;           // erhöhen, wenn sich das Format der gespeicherten Sammlung ändert
const THING_CACHE_VERSION = 1;     // dito für die Spieldetails
const THING_MAX_AGE_DAYS = 60;     // ab diesem Alter werden Spieldetails erneuert ...
const THING_REFRESH_PER_LOAD = 40; // ... aber höchstens so viele pro Ladevorgang (verteilt die Last)

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ============================================================
// API
// ============================================================

function getDirectToken() {
  let token = localStorage.getItem("bggToken");
  if (!token) {
    token = (prompt("Es ist kein Proxy konfiguriert.\nBitte deinen BGG API-Token eingeben (er wird nur lokal in diesem Browser gespeichert):") || "").trim();
    if (!token) throw new Error("Kein BGG-Token vorhanden.");
    localStorage.setItem("bggToken", token);
  }
  return token;
}

function buildApiRequest(endpoint, params) {
  const query = new URLSearchParams(params).toString();
  if (CONFIG.proxyUrl) {
    // Proxy hängt den Token serverseitig an
    return { url: `${CONFIG.proxyUrl.replace(/\/+$/, "")}/${endpoint}?${query}`, options: {} };
  }
  return {
    url: `https://boardgamegeek.com/xmlapi2/${endpoint}?${query}`,
    options: { headers: { "Authorization": `Bearer ${getDirectToken()}` } }
  };
}

// Holt XML von der BGG-API. 202 (Daten werden vorbereitet), 429 (Rate Limit) und 5xx
// werden mit wachsender Wartezeit (2s, 4s, 8s, ... max 30s) wiederholt.
async function fetchBggXml(endpoint, params, onWaiting) {
  const { url, options } = buildApiRequest(endpoint, params);
  let delay = 2000;

  for (let attempt = 1; attempt <= 8; attempt++) {
    const res = await fetch(url, options);

    if (res.status === 202 || res.status === 429 || res.status >= 500) {
      const retryAfter = parseInt(res.headers.get("Retry-After"), 10);
      const wait = !isNaN(retryAfter) ? retryAfter * 1000 : delay;
      if (onWaiting) onWaiting(res.status, wait);
      await sleep(wait);
      delay = Math.min(delay * 2, 30000);
      continue;
    }
    if (res.status === 401 && !CONFIG.proxyUrl) {
      localStorage.removeItem("bggToken");
      throw new Error("BGG-Token ungültig (401). Bitte erneut laden und den Token neu eingeben.");
    }
    if (!res.ok) throw new Error(`BGG API Fehler: HTTP ${res.status}`);

    const xml = new DOMParser().parseFromString(await res.text(), "application/xml");
    if (xml.querySelector("parsererror")) throw new Error("Antwort der BGG API konnte nicht gelesen werden.");
    const apiError = xml.querySelector("errors error message, error message");
    if (apiError) throw new Error(apiError.textContent.trim());
    return xml;
  }
  throw new Error("BGG API antwortet nicht (zu viele Wiederholungen). Bitte später erneut versuchen.");
}

function waitingText(status) {
  return status === 202 ? "BGG bereitet die Daten vor – bitte warten..."
    : status === 429 ? "BGG drosselt die Anfragen – kurze Pause..."
    : "BGG antwortet gerade nicht – neuer Versuch...";
}

// Sammlung des Benutzers (1 Anfrage)
async function fetchCollection(username) {
  const xml = await fetchBggXml("collection", { username, own: 1, stats: 1 }, status => setStatus(waitingText(status)));
  return parseCollection(xml);
}

// Alle bewerteten Spiele eines Benutzers (egal ob in Besitz) -> { id: rating }
async function fetchRatings(username) {
  const xml = await fetchBggXml("collection", { username, rated: 1, stats: 1 }, status => setStatus(waitingText(status)));
  const map = {};
  for (const entry of parseCollection(xml)) {
    if (entry.rating > 0) map[entry.id] = entry.rating;
  }
  return map;
}

// Detaildaten (Spielerempfehlungen, Grundspiel-Verknüpfung) für max. 20 IDs
async function fetchThings(ids) {
  const xml = await fetchBggXml("thing", { id: ids.join(",") }, status => setStatus(waitingText(status)));
  return parseThings(xml);
}

// ============================================================
// Parsen
// ============================================================

function textOf(el, selector) {
  return el.querySelector(selector)?.textContent.trim() ?? "";
}

function attrOf(el, selector, name) {
  return el.querySelector(selector)?.getAttribute(name) ?? null;
}

// BGG nutzt 0 für "unbekannt" -> null
function toPositiveInt(value) {
  const n = parseInt(value, 10);
  return n > 0 ? n : null;
}

function parseCollection(xml) {
  return Array.from(xml.querySelectorAll("items > item")).map(item => {
    const stats = item.querySelector("stats");
    const ranks = {};
    item.querySelectorAll("ranks > rank").forEach(r => {
      ranks[r.getAttribute("name")] = r.getAttribute("value");
    });

    return {
      id: item.getAttribute("objectid"),
      name: textOf(item, "name") || "Unbekannt",
      year: textOf(item, "yearpublished"),
      rating: parseFloat(attrOf(item, "stats > rating", "value")) || 0,
      bggrating: parseFloat(attrOf(item, "stats > rating > bayesaverage", "value")) || 0,
      minPlaytime: toPositiveInt(stats?.getAttribute("minplaytime")),
      maxPlaytime: toPositiveInt(stats?.getAttribute("maxplaytime")),
      minPlayers: toPositiveInt(stats?.getAttribute("minplayers")),
      maxPlayers: toPositiveInt(stats?.getAttribute("maxplayers")),
      thumb: textOf(item, "thumbnail"),
      ranks
    };
  });
}

function parseThings(xml) {
  const poll = 'poll-summary[name="suggested_numplayers"] > result';
  return Array.from(xml.querySelectorAll("items > item")).map(item => ({
    id: item.getAttribute("id"),
    type: item.getAttribute("type"),
    // Eine Erweiterung kann zu mehreren Grundspielen gehören -> alle merken
    baseGameIds: Array.from(item.querySelectorAll('link[type="boardgameexpansion"][inbound="true"]'))
      .map(link => link.getAttribute("id")),
    bestWith: [...extractPlayerCounts(attrOf(item, `${poll}[name="bestwith"]`, "value"))],
    // ACHTUNG: BGG schreibt "recommmendedwith" tatsächlich mit drei "m" – nicht korrigieren!
    recWith: [...extractPlayerCounts(attrOf(item, `${poll}[name="recommmendedwith"]`, "value"))]
  }));
}

// Spielerzahlen aus Texten wie "Best with 3–4 players" extrahieren
function extractPlayerCounts(text) {
  const regex = /(\d+)(?:\s*[–-]\s*(\d+))?/g;
  const result = new Set();
  let match;
  while ((match = regex.exec(text || "")) !== null) {
    const start = parseInt(match[1], 10);
    const end = match[2] ? parseInt(match[2], 10) : start;
    for (let i = start; i <= end; i++) result.add(i);
  }
  return result;
}

// ============================================================
// Zusammenführen
// ============================================================

function isPromo(game) {
  return CONFIG.promoIds.includes(Number(game.id))
    || CONFIG.promoNamePatterns.some(pattern => game.name.includes(pattern));
}

function minOf(a, b) { return a == null ? b : b == null ? a : Math.min(a, b); }
function maxOf(a, b) { return a == null ? b : b == null ? a : Math.max(a, b); }

// Sucht das Grundspiel aus der eigenen Sammlung, zu dem eine Erweiterung gehört.
// Gehört sie zu einer (ebenfalls besessenen) Erweiterung, wird deren Grundspiel genommen.
function findOwnedBaseGame(game, games, visited = new Set()) {
  visited.add(game.id);
  const owned = game.baseGameIds
    .map(id => games.get(id))
    .filter(g => g && !visited.has(g.id));

  const direct = owned.find(g => g.type !== "boardgameexpansion");
  if (direct) return direct;

  for (const candidate of owned) {
    const root = findOwnedBaseGame(candidate, games, visited);
    if (root) return root;
  }
  return null;
}

// collection: Einträge aus /collection; things: Objekt { id: Detaildaten } aus dem Detail-Cache.
// Spiele ohne Detaildaten (noch nicht geladen) werden vorerst wie Grundspiele angezeigt.
function buildGameList(collection, things) {
  const games = new Map();

  // Sammlung + Detaildaten zusammenführen, doppelte Exemplare als "copies"
  for (const entry of collection) {
    if (games.has(entry.id)) {
      games.get(entry.id).copies.push(entry);
      continue;
    }
    const thing = things[entry.id];
    const game = {
      ...entry,
      type: thing?.type ?? "boardgame",
      baseGameIds: thing?.baseGameIds ?? [],
      bestWith: new Set(thing?.bestWith ?? []),
      recWith: new Set(thing?.recWith ?? []),
      copies: [],
      expansions: [],
      promos: [],
      orphan: false
    };
    const forcedBase = CONFIG.forceExpansion[entry.id];
    if (forcedBase) {
      game.type = "boardgameexpansion";
      game.baseGameIds = [forcedBase];
    }
    games.set(entry.id, game);
  }

  // Erweiterungen den Grundspielen zuordnen
  for (const game of games.values()) {
    if (game.type !== "boardgameexpansion") continue;

    const base = findOwnedBaseGame(game, games);
    if (!base) {
      // Grundspiel nicht in der Sammlung -> trotzdem anzeigen statt stillschweigend auszublenden
      game.orphan = true;
      continue;
    }

    if (isPromo(game)) {
      base.promos.push(game);
    } else {
      base.expansions.push(game);
      // Spielerzahlen/Empfehlungen um die der Erweiterung ergänzen
      base.minPlayers = minOf(base.minPlayers, game.minPlayers);
      base.maxPlayers = maxOf(base.maxPlayers, game.maxPlayers);
      game.bestWith.forEach(n => base.bestWith.add(n));
      game.recWith.forEach(n => base.recWith.add(n));
    }
  }

  return [...games.values()].filter(g => g.type !== "boardgameexpansion" || g.orphan);
}

// ============================================================
// Lokaler Cache (localStorage)
// ============================================================

// Zwei getrennte Speicher:
// - Sammlung pro Benutzer ("bgc_collection_<name>"): ändert sich öfter, wird nach cacheMaxAgeHours neu geholt
// - Spieldetails pro Spiel-ID ("bgc_things"): ändern sich praktisch nie, gelten für alle Benutzer,
//   werden nur für neue Spiele geladen und nach THING_MAX_AGE_DAYS schrittweise erneuert

const THING_CACHE_KEY = "bgc_things";

function collectionCacheKey(username) {
  return "bgc_collection_" + username.toLowerCase();
}

function readJson(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}

function writeJson(key, data) {
  try {
    localStorage.setItem(key, JSON.stringify(data));
  } catch (err) {
    console.warn(`"${key}" konnte nicht lokal gespeichert werden:`, err);
  }
}

function readCollectionCache(username) {
  const data = readJson(collectionCacheKey(username));
  return data && data.version === CACHE_VERSION ? data : null;
}

function writeCollectionCache(username, collection, savedAt) {
  writeJson(collectionCacheKey(username), { version: CACHE_VERSION, savedAt, collection });
}

// Ratings anderer Benutzer: "bgc_ratings_<name>" = { savedAt, ratings: { id: rating } }
function ratingsCacheKey(username) {
  return "bgc_ratings_" + username.toLowerCase();
}

// Detail-Cache einmal beim Start laden: { id: { type, baseGameIds, bestWith, recWith, fetchedAt } }
const v_thingCache = (() => {
  const data = readJson(THING_CACHE_KEY);
  return data && data.version === THING_CACHE_VERSION ? data.items : {};
})();

function saveThingCache() {
  writeJson(THING_CACHE_KEY, { version: THING_CACHE_VERSION, items: v_thingCache });
}

// Alte Speicherstände (Version 1: Sammlung + Details zusammen) übernehmen,
// damit nach dem Update nicht alle Details neu geladen werden müssen
(function migrateOldCaches() {
  let changed = false;
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith("bgc_collection_")) continue;
    const data = readJson(key);
    if (!data || data.version !== 1) continue;
    for (const t of data.things || []) {
      if (!v_thingCache[t.id]) {
        v_thingCache[t.id] = { ...t, fetchedAt: data.savedAt };
        changed = true;
      }
    }
    writeJson(key, { version: CACHE_VERSION, savedAt: data.savedAt, collection: data.collection });
  }
  if (changed) saveThingCache();
})();

// Welche Spieldetails müssen geladen werden? Alle fehlenden + die ältesten abgelaufenen (begrenzt)
function thingIdsToFetch(collection) {
  const ids = [...new Set(collection.map(c => c.id))];
  const maxAge = THING_MAX_AGE_DAYS * 86400000;
  const missing = ids.filter(id => !v_thingCache[id]);
  const stale = ids
    .filter(id => v_thingCache[id] && Date.now() - v_thingCache[id].fetchedAt > maxAge)
    .sort((a, b) => v_thingCache[a].fetchedAt - v_thingCache[b].fetchedAt)
    .slice(0, THING_REFRESH_PER_LOAD);
  return [...missing, ...stale];
}

// ============================================================
// Laden
// ============================================================

function setStatus(text) {
  document.getElementById("status").textContent = text;
}

function refreshView() {
  // Ist ein anderer Ratings-Benutzer gesetzt, ersetzen dessen Ratings die der Sammlung (fehlt eins -> keins)
  const collection = v_ratings
    ? v_collection.map(entry => ({ ...entry, rating: v_ratings.map[entry.id] ?? 0 }))
    : v_collection;
  v_resData = buildGameList(collection, v_thingCache);
  renderList();
}

// Ratings eines anderen Benutzers laden (leer oder gleicher Name wie die Sammlung = eigene Ratings)
async function loadRatings({ force = false } = {}) {
  const name = document.getElementById("ratingUser").value.trim();
  const collectionUser = document.getElementById("username").value.trim().toLowerCase();
  const key = name.toLowerCase() === collectionUser ? "" : name.toLowerCase();
  localStorage.setItem("bgc_rating_user", name);

  if (!force && key === v_ratingUser) return;
  v_ratingUser = key;
  const loadId = ++v_ratingLoadId;

  if (!key) {
    v_ratings = null;
    refreshView();
    return;
  }

  // Gespeicherte Ratings sofort verwenden
  const cached = readJson(ratingsCacheKey(key));
  v_ratings = { user: name, map: cached?.ratings ?? {} };
  refreshView();
  const ageHours = cached ? (Date.now() - cached.savedAt) / 3600000 : Infinity;
  if (!force && ageHours < CONFIG.cacheMaxAgeHours) return;

  try {
    setStatus(`Lade Ratings von ${name}...`);
    const map = await fetchRatings(name);
    if (loadId !== v_ratingLoadId) return;
    writeJson(ratingsCacheKey(key), { savedAt: Date.now(), ratings: map });
    v_ratings = { user: name, map };
    refreshView();
    setStatus(Object.keys(map).length ? "" : `${name} hat keine Spiele bewertet.`);
  } catch (err) {
    if (loadId !== v_ratingLoadId) return;
    console.error(err);
    setStatus(`Fehler beim Laden der Ratings von ${name}: ${err.message}`);
    if (!cached) v_ratingUser = null; // erneuten Versuch per Enter erlauben
  }
}

// Lädt fehlende/abgelaufene Spieldetails in 20er-Paketen; nach jedem Paket wird gespeichert und neu angezeigt
async function updateThings(loadId) {
  const ids = thingIdsToFetch(v_collection);
  const missingCount = ids.filter(id => !v_thingCache[id]).length;

  for (let i = 0; i < ids.length; i += THING_BATCH_SIZE) {
    if (i > 0) await sleep(BATCH_PAUSE_MS);
    if (loadId !== v_loadId) return;

    const done = Math.min(i + THING_BATCH_SIZE, ids.length);
    setStatus(missingCount > 0
      ? `Lade Spieldetails... (${done} / ${ids.length})`
      : `Aktualisiere Spieldetails im Hintergrund... (${done} / ${ids.length})`);

    const batch = ids.slice(i, i + THING_BATCH_SIZE);
    const things = await fetchThings(batch);
    const now = Date.now();
    for (const t of things) v_thingCache[t.id] = { ...t, fetchedAt: now };
    // Von BGG nicht gelieferte IDs (z.B. gelöscht) merken, damit sie nicht bei jedem Start erneut angefragt werden
    for (const id of batch) {
      if (!things.some(t => t.id === id)) {
        v_thingCache[id] = { baseGameIds: [], bestWith: [], recWith: [], fetchedAt: now };
      }
    }
    saveThingCache();
    if (loadId !== v_loadId) return;
    refreshView();
  }
}

async function loadCollection({ force = false } = {}) {
  const username = document.getElementById("username").value.trim();
  if (!username) {
    setStatus("Bitte einen BGG-Benutzernamen eingeben.");
    return;
  }
  // Gleicher Benutzer schon geladen/am Laden -> nichts tun (Aktualisieren über den Button)
  if (!force && username.toLowerCase() === v_currentUser) return;

  v_currentUser = username.toLowerCase();
  localStorage.setItem("bgc_username", username);
  const loadId = ++v_loadId;

  // 1. Gespeicherte Sammlung sofort anzeigen
  const cached = readCollectionCache(username);
  v_collection = cached?.collection ?? [];
  v_savedAt = cached?.savedAt ?? null;
  refreshView();

  const ageHours = cached ? (Date.now() - cached.savedAt) / 3600000 : Infinity;
  const collectionIsFresh = !force && ageHours < CONFIG.cacheMaxAgeHours;

  try {
    // 2. Sammlung bei Bedarf neu holen und sofort anzeigen (Details folgen)
    if (!collectionIsFresh) {
      setStatus("Lade Sammlung...");
      const collection = await fetchCollection(username);
      if (loadId !== v_loadId) return; // inzwischen wurde ein anderer Benutzer geladen
      v_collection = collection;
      v_savedAt = Date.now();
      writeCollectionCache(username, v_collection, v_savedAt);
      refreshView();
    }

    // 3. Nur fehlende bzw. abgelaufene Spieldetails nachladen
    await updateThings(loadId);
    if (loadId !== v_loadId) return;
    setStatus(v_collection.length === 0 ? "Keine Spiele in dieser Sammlung gefunden." : "");
  } catch (err) {
    if (loadId !== v_loadId) return;
    console.error(err);
    setStatus("Fehler: " + err.message + (v_collection.length ? " – es werden die gespeicherten Daten angezeigt." : ""));
    if (!cached) v_currentUser = null; // erneuten Versuch per Enter erlauben
  }
}

// ============================================================
// Anzeige
// ============================================================

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatRange(min, max) {
  if (min == null && max == null) return "?";
  if (min === max) return String(min);
  return `${min ?? "?"} - ${max ?? "?"}`;
}

// Spielerzahlen aus Set in Anzeigetext umwandeln, z.B. {1,2,3,5} -> "1 - 3, 5"
function formatPlayerCounts(numbers) {
  if (!numbers || numbers.size === 0) return "–";
  const arr = [...numbers].sort((a, b) => a - b);
  const ranges = [];
  let start = arr[0];
  let prev = arr[0];

  for (let i = 1; i <= arr.length; i++) {
    const current = arr[i];
    if (current === prev + 1) {
      prev = current;
    } else {
      ranges.push(start === prev ? `${start}` : `${start} - ${prev}`);
      start = current;
      prev = current;
    }
  }
  return ranges.join(", ");
}

function gameLink(g) {
  const label = `${g.name}${g.year ? ` (${g.year})` : ""}`;
  return `<a href="https://boardgamegeek.com/boardgame/${encodeURIComponent(g.id)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`;
}

function renderGame(g, rankCategory) {
  const thumb = /^https:\/\//.test(g.thumb) ? g.thumb : "";
  const rankValue = g.ranks[rankCategory] || "–";

  return `
    ${thumb ? `<img src="${escapeHtml(thumb)}" alt="Cover" loading="lazy">` : ""}
    <div class="game-details">
      <div class="game-title">
        ${gameLink(g)}
        ${g.orphan ? `<span class="badge">Erweiterung – Grundspiel nicht in der Sammlung</span>` : ""}
      </div>

      ${g.copies.length > 0 ? `
        <div class="game-copies">
          ${g.copies.map(copy => `<div class="copy">${gameLink(copy)}</div>`).join("")}
        </div>` : ""}

      ${g.expansions.length > 0 ? `
        <div class="game-expansions">
          ${g.expansions.map(exp => `<div class="expansion">+ ${gameLink(exp)}</div>`).join("")}
        </div>` : ""}

      ${g.promos.length > 0 ? `
        <div class="game-promos">
          <div class="promo-list hidden">
            ${g.promos.map(promo => `<div class="promo">+ ${gameLink(promo)}</div>`).join("")}
          </div>
          <button class="toggle-promo">Promos/Mini-Erweiterungen anzeigen (${g.promos.length})</button>
        </div>` : ""}

      <div class="row">
        <div class="column">
          <div>Spielende: ${formatRange(g.minPlayers, g.maxPlayers)}</div>
          <div>Empfohlen: ${formatPlayerCounts(g.recWith)}</div>
          <div>Optimal: ${formatPlayerCounts(g.bestWith)}</div>
        </div>
        <div class="column">
          <div>Dauer: ${formatRange(g.minPlaytime, g.maxPlaytime)}</div>
          <div>Rating: ${g.rating || "–"}</div>
        </div>
        <div class="column">
          <div>BGG Rating: ${g.bggrating ? g.bggrating.toFixed(2) : "–"}</div>
          <div>BGG Rang: ${escapeHtml(rankValue)}</div>
        </div>
      </div>
    </div>
  `;
}

function renderList() {
  const playerMode = document.querySelector('input[name="playerMode"]:checked').value;
  const playerFilter = parseInt(document.getElementById("playerFilter").value, 10);
  const timeMinFilter = parseInt(document.getElementById("timeMinFilter").value, 10);
  const timeMaxFilter = parseInt(document.getElementById("timeMaxFilter").value, 10);
  const rankCategory = document.getElementById("rankCategory").value;
  const searchText = document.getElementById("search").value.trim();
  const query = normalizeText(searchText);

  let filtered = [...v_resData];

  // Suche nach Namen (auch in Erweiterungen, Promos und weiteren Exemplaren)
  if (query) {
    filtered = filtered.filter(g =>
      [g, ...g.copies, ...g.expansions, ...g.promos].some(x => normalizeText(x.name).includes(query))
    );
  }

  // Filter nach Spielerzahl
  if (!isNaN(playerFilter)) {
    filtered = filtered.filter(g => {
      if (playerMode === "möglich") {
        return playerFilter >= (g.minPlayers ?? 0) && playerFilter <= (g.maxPlayers ?? 99);
      }
      if (playerMode === "empfohlen") return g.recWith.has(playerFilter);
      if (playerMode === "ambesten") return g.bestWith.has(playerFilter);
      return true;
    });
  }

  // Filter nach Spieldauer (unbekannte Dauer wird nicht ausgefiltert)
  if (!isNaN(timeMinFilter)) {
    filtered = filtered.filter(g => g.minPlaytime == null || g.minPlaytime >= timeMinFilter);
  }
  if (!isNaN(timeMaxFilter)) {
    filtered = filtered.filter(g => g.maxPlaytime == null || g.maxPlaytime <= timeMaxFilter);
  }

  // Filter Kategorie ("boardgame" = alle Spiele)
  if (rankCategory !== "boardgame") {
    filtered = filtered.filter(g => g.ranks[rankCategory]);
  }

  // Sortierung
  if (v_sort === "name") {
    filtered.sort((a, b) => a.name.localeCompare(b.name, "de"));
  } else if (v_sort === "rating") {
    filtered.sort((a, b) => b.rating - a.rating);
  } else if (v_sort === "bggrating") {
    filtered.sort((a, b) => b.bggrating - a.bggrating);
  }

  // Rendern
  const list = document.getElementById("games");
  list.innerHTML = "";
  filtered.forEach(g => {
    const div = document.createElement("div");
    div.className = "game";
    div.innerHTML = renderGame(g, rankCategory);
    list.appendChild(div);
  });

  // Zusammenfassung
  const categoryLabel = document.getElementById("rankCategory").selectedOptions[0]?.textContent || rankCategory;
  const parts = [`Gefundene Spiele: ${filtered.length}`, `Kategorie: ${categoryLabel}`];
  if (v_ratings) parts.push(`Ratings von: ${v_ratings.user}`);
  if (searchText) parts.push(`Suche: „${searchText}“`);
  if (!isNaN(playerFilter)) parts.push(`Spieler: ${playerFilter}`);
  if (v_savedAt) parts.push(`Stand: ${new Date(v_savedAt).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" })}`);
  document.getElementById("summary").textContent = v_savedAt ? parts.join(" · ") : "";

  // Punkt am Filter-Icon, solange ein Filter gesetzt ist
  const filterActive = !isNaN(playerFilter) || !isNaN(timeMinFilter) || !isNaN(timeMaxFilter) || rankCategory !== "boardgame";
  document.getElementById("filterToggle").classList.toggle("active", filterActive);
}

// Für die Suche: Groß-/Kleinschreibung und Akzente ignorieren ("Pandémie" findet auch "pandemie")
function normalizeText(text) {
  return (text || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function resetFilters() {
  ["playerFilter", "timeMinFilter", "timeMaxFilter"].forEach(id => document.getElementById(id).value = "");
  document.querySelector('input[name="playerMode"][value="möglich"]').checked = true;
  document.getElementById("rankCategory").value = "boardgame";
  renderList();
}

function openOverlay(id) {
  document.getElementById(id).classList.remove("hidden");
}

function closeOverlay(id) {
  document.getElementById(id).classList.add("hidden");
}

// ============================================================
// Events
// ============================================================

window.addEventListener("load", () => {
  const usernameInput = document.getElementById("username");

  // Benutzername: ?user=... > zuletzt verwendet > Standard aus config.js
  const urlUser = new URLSearchParams(location.search).get("user");
  usernameInput.value = urlUser || localStorage.getItem("bgc_username") || CONFIG.defaultUsername || "";

  // Browser stellen Formularwerte beim Neuladen teils wieder her -> Zustand daran angleichen
  document.getElementById("searchClear").classList.toggle("hidden", !document.getElementById("search").value);

  // Ratings-Benutzer: ?ratings=... > zuletzt verwendet > leer (= wie Sammlung)
  const ratingInput = document.getElementById("ratingUser");
  const urlRatings = new URLSearchParams(location.search).get("ratings");
  ratingInput.value = urlRatings ?? localStorage.getItem("bgc_rating_user") ?? "";

  if (usernameInput.value.trim()) loadCollection();
  loadRatings();

  // Enter oder Feld verlassen -> laden (nur wenn sich der Name geändert hat).
  // Beim Sammlungs-Benutzer auch die Ratings prüfen (gleicher Name = eigene Ratings).
  const onUserChange = () => { loadCollection(); loadRatings(); };
  usernameInput.addEventListener("keydown", e => {
    if (e.key === "Enter") onUserChange();
  });
  usernameInput.addEventListener("change", onUserChange);

  ratingInput.addEventListener("keydown", e => {
    if (e.key === "Enter") loadRatings();
  });
  ratingInput.addEventListener("change", () => loadRatings());
});

// Promos ein-/ausklappen (ein Listener für alle Buttons)
document.getElementById("games").addEventListener("click", event => {
  const btn = event.target.closest(".toggle-promo");
  if (!btn) return;
  const list = btn.closest(".game-promos").querySelector(".promo-list");
  const isHidden = list.classList.toggle("hidden");
  const count = list.children.length;
  btn.textContent = `Promos/Mini-Erweiterungen ${isHidden ? "anzeigen" : "ausblenden"} (${count})`;
});

// Daten neu von BGG laden
document.getElementById("refreshToggle").addEventListener("click", () => {
  loadCollection({ force: true });
  loadRatings({ force: true });
});

// Höhe des Headers als CSS-Variable bereitstellen, damit die Suchleiste direkt darunter "klebt"
const headerEl = document.querySelector("header");
const updateHeaderHeight = () =>
  document.documentElement.style.setProperty("--header-height", `${headerEl.offsetHeight}px`);
updateHeaderHeight();
new ResizeObserver(updateHeaderHeight).observe(headerEl);

// Suche: live filtern, "x" zum Leeren
const searchInput = document.getElementById("search");
const searchClear = document.getElementById("searchClear");
searchInput.addEventListener("input", () => {
  searchClear.classList.toggle("hidden", !searchInput.value);
  renderList();
});
searchClear.addEventListener("click", () => {
  searchInput.value = "";
  searchClear.classList.add("hidden");
  renderList();
  searchInput.focus();
});

// Escape: offene Pop-ups schließen, sonst die Suche leeren
window.addEventListener("keydown", e => {
  if (e.key !== "Escape") return;
  const open = document.querySelectorAll(".overlay:not(.hidden)");
  if (open.length) {
    open.forEach(o => o.classList.add("hidden"));
  } else if (document.activeElement === searchInput && searchInput.value) {
    searchClear.click();
  }
});

// Filter Overlay
document.getElementById("filterToggle").addEventListener("click", () => openOverlay("filterOverlay"));
document.getElementById("filterClose").addEventListener("click", () => closeOverlay("filterOverlay"));
document.getElementById("filterDone").addEventListener("click", () => closeOverlay("filterOverlay"));
document.getElementById("filterReset").addEventListener("click", resetFilters);

// Sort Overlay: Auswahl gilt sofort, Pop-up schließt kurz danach
document.getElementById("sortToggle").addEventListener("click", () => openOverlay("sortOverlay"));
document.getElementById("sortClose").addEventListener("click", () => closeOverlay("sortOverlay"));
document.querySelectorAll(".sort-button").forEach(btn => {
  btn.addEventListener("click", () => {
    v_sort = btn.dataset.sort;
    document.querySelectorAll(".sort-button").forEach(b => b.classList.toggle("active", b === btn));
    renderList();
    closeOverlay("sortOverlay");
  });
});

// Schließen beim Klick außerhalb
window.addEventListener("click", event => {
  if (event.target.classList.contains("overlay")) {
    event.target.classList.add("hidden");
  }
});
