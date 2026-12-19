// Board Game Companion
// Ablauf: BGG-API abfragen -> XML parsen -> Erweiterungen den Grundspielen zuordnen -> filtern/sortieren/anzeigen
// Konfiguration (Proxy, Sonderfälle, Promos) steht in config.js

let v_resData = [];        // Zusammengeführte Spiele (nur Grundspiele bzw. Erweiterungen ohne Grundspiel)
let v_sort = "bggrating";  // Sortierung, initial nach BGG-Bewertung
let v_savedAt = null;      // Zeitpunkt der angezeigten Daten
let v_currentUser = null;  // aktuell geladener Benutzer
let v_loadId = 0;          // Zähler, um Antworten veralteter Ladevorgänge zu verwerfen

const THING_BATCH_SIZE = 20;  // BGG erlaubt max. 20 IDs pro /thing-Anfrage
const BATCH_PAUSE_MS = 500;   // kleine Pause zwischen Anfragen, um BGG zu schonen
const CACHE_VERSION = 1;      // erhöhen, wenn sich das Format der gespeicherten Daten ändert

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

// Lädt Sammlung + Detaildaten (Spielerempfehlungen, Grundspiel-Verknüpfung) frisch von BGG
async function fetchAllData(username) {
  const waitingText = status =>
    status === 202 ? "BGG bereitet die Daten vor – bitte warten..."
    : status === 429 ? "BGG drosselt die Anfragen – kurze Pause..."
    : "BGG antwortet gerade nicht – neuer Versuch...";

  setStatus("Lade Sammlung...");
  const collectionXml = await fetchBggXml(
    "collection",
    { username, own: 1, stats: 1 },
    status => setStatus(waitingText(status))
  );
  const collection = parseCollection(collectionXml);

  const ids = [...new Set(collection.map(c => c.id))];
  const things = [];
  for (let i = 0; i < ids.length; i += THING_BATCH_SIZE) {
    if (i > 0) await sleep(BATCH_PAUSE_MS);
    setStatus(`Lade Spieldetails... (${Math.min(i + THING_BATCH_SIZE, ids.length)} / ${ids.length})`);
    const batch = ids.slice(i, i + THING_BATCH_SIZE).join(",");
    const thingXml = await fetchBggXml("thing", { id: batch }, status => setStatus(waitingText(status)));
    things.push(...parseThings(thingXml));
  }

  return { version: CACHE_VERSION, savedAt: Date.now(), collection, things };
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

function buildGameList({ collection, things }) {
  const thingMap = new Map(things.map(t => [t.id, t]));
  const games = new Map();

  // Sammlung + Detaildaten zusammenführen, doppelte Exemplare als "copies"
  for (const entry of collection) {
    if (games.has(entry.id)) {
      games.get(entry.id).copies.push(entry);
      continue;
    }
    const thing = thingMap.get(entry.id);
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

function cacheKey(username) {
  return "bgc_collection_" + username.toLowerCase();
}

function readCache(username) {
  try {
    const data = JSON.parse(localStorage.getItem(cacheKey(username)));
    return data && data.version === CACHE_VERSION ? data : null;
  } catch {
    return null;
  }
}

function writeCache(username, data) {
  try {
    localStorage.setItem(cacheKey(username), JSON.stringify(data));
  } catch (err) {
    console.warn("Sammlung konnte nicht lokal gespeichert werden:", err);
  }
}

// ============================================================
// Laden
// ============================================================

function setStatus(text) {
  document.getElementById("status").textContent = text;
}

function showData(data) {
  v_resData = buildGameList(data);
  v_savedAt = data.savedAt;
  renderList();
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

  const cached = readCache(username);
  if (cached) {
    showData(cached);
    const ageHours = (Date.now() - cached.savedAt) / 3600000;
    if (!force && ageHours < CONFIG.cacheMaxAgeHours) {
      setStatus("");
      return;
    }
  } else {
    v_resData = [];
    v_savedAt = null;
    renderList();
  }

  try {
    const data = await fetchAllData(username);
    if (loadId !== v_loadId) return; // inzwischen wurde ein anderer Benutzer geladen
    if (data.collection.length === 0) {
      setStatus("Keine Spiele in dieser Sammlung gefunden.");
    } else {
      setStatus("");
    }
    writeCache(username, data);
    showData(data);
  } catch (err) {
    if (loadId !== v_loadId) return;
    console.error(err);
    setStatus("Fehler: " + err.message + (cached ? " – es werden die gespeicherten Daten angezeigt." : ""));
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

  let filtered = [...v_resData];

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
  if (!isNaN(playerFilter)) parts.push(`Spieler: ${playerFilter}`);
  if (v_savedAt) parts.push(`Stand: ${new Date(v_savedAt).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" })}`);
  document.getElementById("summary").textContent = v_savedAt ? parts.join(" · ") : "";
}

// Sortierwert setzen und neu rendern
function setSort(value) {
  document.getElementById("sortOverlay").classList.add("hidden");
  v_sort = value;
  renderList();
}

// ============================================================
// Events
// ============================================================

window.addEventListener("load", () => {
  const usernameInput = document.getElementById("username");

  // Benutzername: ?user=... > zuletzt verwendet > Standard aus config.js
  const urlUser = new URLSearchParams(location.search).get("user");
  usernameInput.value = urlUser || localStorage.getItem("bgc_username") || CONFIG.defaultUsername || "";

  if (usernameInput.value.trim()) loadCollection();

  // Enter oder Feld verlassen -> laden (nur wenn sich der Name geändert hat)
  usernameInput.addEventListener("keydown", e => {
    if (e.key === "Enter") loadCollection();
  });
  usernameInput.addEventListener("change", () => loadCollection());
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
document.getElementById("refreshToggle").addEventListener("click", () => loadCollection({ force: true }));

// Overlay schließen mit Escape
window.addEventListener("keydown", e => {
  if (e.key === "Escape") {
    document.querySelectorAll(".overlay").forEach(o => o.classList.add("hidden"));
  }
});

// Filter Overlay
document.getElementById("filterToggle").addEventListener("click", () => {
  document.getElementById("filterOverlay").classList.remove("hidden");
});
document.getElementById("filterClose").addEventListener("click", () => {
  document.getElementById("filterOverlay").classList.add("hidden");
});

// Sort Overlay
document.getElementById("sortToggle").addEventListener("click", () => {
  document.getElementById("sortOverlay").classList.remove("hidden");
});
document.getElementById("sortClose").addEventListener("click", () => {
  document.getElementById("sortOverlay").classList.add("hidden");
});

// Schließen beim Klick außerhalb
window.addEventListener("click", event => {
  if (event.target.classList.contains("overlay")) {
    event.target.classList.add("hidden");
  }
});
