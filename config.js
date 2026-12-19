// Konfiguration der App.
// ACHTUNG: Diese Datei ist öffentlich (GitHub Pages) – hier niemals Tokens oder Passwörter eintragen!

const CONFIG = {
  // URL des BGG-Proxys (Cloudflare Worker, siehe Ordner /worker), ohne "/" am Ende.
  // Beispiel: "https://bgg-proxy.<dein-account>.workers.dev"
  // Leer lassen = direkter Zugriff auf BGG; dann fragt die App einmalig nach einem
  // eigenen BGG-Token und speichert ihn nur lokal im Browser.
  proxyUrl: "https://bgg-proxy.helzwog-bk.workers.dev",

  // Benutzername, der ohne gespeicherten Namen / ?user=... Parameter geladen wird
  defaultUsername: "kikerlini",

  // Nach wie vielen Stunden die zwischengespeicherte Sammlung automatisch neu geladen wird
  cacheMaxAgeHours: 24,

  // IDs, die wie Promos behandelt werden sollen (Mini-Erweiterungen etc.)
  promoIds: [
    249086,                         // Marco Polo Geheimpfade
    186554,                         // Marco Polo Neue Charaktere
    228552, 223914, 212139, 196421, // Aeons End kleine Erweiterungen
    279304,                         // Scythe Modular Board
    262151,                         // Scythe Begegnungen
    403162,                         // Drachenhüter Prophezeiungen des Urdrachen
    293660, 293661, 293662, 293663, // Harry Potter Aufstieg der Todesser Promokarten
    400739, 372024, 323392          // Paleo Mini Expansions
  ],

  // Enthält der Name eines dieser Textstücke, gilt die Erweiterung als Promo
  promoNamePatterns: ["Promo", "Helden-Pack", "T.I.M.E Stories: "],

  // Eigenständige Spiele, die als Erweiterung eines anderen Spiels behandelt werden sollen
  // Format: "ID des Spiels": "ID des Grundspiels"
  forceExpansion: {
    "292032": "284775", // Funkoverse Sets
    "292031": "284775",
    "292034": "284775",
    "218417": "191189"  // Aeon's End: Für die Ewigkeit -> Aeon's End
  }
};
