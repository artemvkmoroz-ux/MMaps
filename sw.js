/* MMaps Service Worker v1.0.0
 * - Кэширует оболочку приложения (app shell)
 * - Кэширует тайлы OpenStreetMap по запросу страницы
 * - Отдаёт тайлы из кэша при офлайне
 * - Обрабатывает сообщения: CACHE_TILES, CLEAR_TILES, COUNT_TILES, SKIP_WAITING
 */

const SW_VERSION = "mmaps-v1.0.0";
const APP_CACHE = `${SW_VERSION}-app`;
const TILE_CACHE = `${SW_VERSION}-tiles`;
const RUNTIME_CACHE = `${SW_VERSION}-runtime`;

// Что кэшируем сразу при установке (app shell)
const APP_SHELL = [
  "/",
  "/index.html",
  "/manifest.json",
  "/8dd70ef9f7dd11f181efca93816e8a23_1.jpeg",
  // CDN — кэшируем, чтобы работало офлайн
  "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css",
  "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js",
  "https://unpkg.com/leaflet-routing-machine@3.2.12/dist/leaflet-routing-machine.css",
  "https://unpkg.com/leaflet-routing-machine@3.2.12/dist/leaflet-routing-machine.min.js",
  "https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap"
];

// Домены, чьи тайлы кэшируем
const TILE_HOSTS = [
  "tile.openstreetmap.org",
  "a.tile.openstreetmap.org",
  "b.tile.openstreetmap.org",
  "c.tile.openstreetmap.org"
];

// Домены, которые не трогаем (Firebase, Nominatim, Overpass, Open-Meteo, OSRM)
const BYPASS_HOSTS = [
  "firestore.googleapis.com",
  "identitytoolkit.googleapis.com",
  "securetoken.googleapis.com",
  "www.googleapis.com",
  "firebaseinstallations.googleapis.com",
  "nominatim.openstreetmap.org",
  "overpass-api.de",
  "api.open-meteo.com",
  "router.project-osrm.org",
  "api.dicebear.com"
];

/* ========== УТИЛИТЫ ========== */

function isTileRequest(url) {
  try {
    const u = new URL(url);
    return TILE_HOSTS.includes(u.hostname) && /\/\d+\/\d+\/\d+\.png$/.test(u.pathname);
  } catch { return false; }
}

function isBypass(url) {
  try {
    const u = new URL(url);
    return BYPASS_HOSTS.some(h => u.hostname === h || u.hostname.endsWith("." + h));
  } catch { return false; }
}

async function cacheTile(url) {
  const cache = await caches.open(TILE_CACHE);
  const existing = await cache.match(url);
  if (existing) return { ok: true, cached: true };
  try {
    const res = await fetch(url, { mode: "cors", credentials: "omit" });
    if (!res.ok) return { ok: false, cached: false };
    // Клонируем, чтобы можно было и в кэш, и вернуть
    await cache.put(url, res.clone());
    return { ok: true, cached: false };
  } catch (e) {
    return { ok: false, cached: false };
  }
}

async function countTiles() {
  const cache = await caches.open(TILE_CACHE);
  const keys = await cache.keys();
  return keys.length;
}

async function clearTiles() {
  const cache = await caches.open(TILE_CACHE);
  const keys = await cache.keys();
  await Promise.all(keys.map(k => cache.delete(k)));
  return keys.length;
}

/* ========== INSTALL ========== */

self.addEventListener("install", (event) => {
  console.log("[SW] install", SW_VERSION);
  event.waitUntil(
    (async () => {
      const cache = await caches.open(APP_CACHE);
      // Кэшируем по одному, чтобы ошибка одного файла не ломала установку
      await Promise.all(
        APP_SHELL.map(async (url) => {
          try {
            const res = await fetch(url, { cache: "reload" });
            if (res.ok) await cache.put(url, res);
          } catch (e) {
            console.warn("[SW] shell skip:", url, e.message);
          }
        })
      );
      // Активируемся сразу, не ждём закрытия вкладок
      await self.skipWaiting();
    })()
  );
});

/* ========== ACTIVATE ========== */

self.addEventListener("activate", (event) => {
  console.log("[SW] activate", SW_VERSION);
  event.waitUntil(
    (async () => {
      // Удаляем старые кэши
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter(k => !k.startsWith(SW_VERSION))
          .map(k => caches.delete(k))
      );
      // Берём под контроль все вкладки
      await self.clients.claim();
      // Уведомляем страницы
      const clients = await self.clients.matchAll({ type: "window" });
      clients.forEach(c => c.postMessage({ type: "SW_ACTIVATED", version: SW_VERSION }));
    })()
  );
});

/* ========== FETCH ========== */

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = req.url;

  // 1) Тайлы — cache-first, с fallback в сеть и кэшированием
  if (isTileRequest(url)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(TILE_CACHE);
        const cached = await cache.match(url);
        if (cached) return cached;
        try {
          const res = await fetch(req, { mode: "cors", credentials: "omit" });
          if (res.ok) {
            cache.put(url, res.clone()).catch(() => {});
          }
          return res;
        } catch (e) {
          // Офлайн и нет в кэше — возвращаем прозрачный 1x1 PNG
          return new Response(
            Uint8Array.from(atob(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
            ), c => c.charCodeAt(0)),
            { status: 200, headers: { "Content-Type": "image/png" } }
          );
        }
      })()
    );
    return;
  }

  // 2) Bypass-домены — пропускаем как есть (Firebase, API и т.д.)
  if (isBypass(url)) return;

  // 3) Навигация — network-first, fallback на кэш
  if (req.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const res = await fetch(req);
          if (res.ok) {
            const cache = await caches.open(APP_CACHE);
            cache.put("/", res.clone()).catch(() => {});
          }
          return res;
        } catch (e) {
          const cache = await caches.open(APP_CACHE);
          return (await cache.match("/")) || (await cache.match("/index.html"))
            || new Response("Офлайн. Откройте приложение с интернетом.", {
              status: 503, headers: { "Content-Type": "text/html; charset=utf-8" }
            });
        }
      })()
    );
    return;
  }

  // 4) Остальное — stale-while-revalidate для статики
  if (url.startsWith(self.location.origin) || url.startsWith("https://unpkg.com/") || url.startsWith("https://fonts.")) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(RUNTIME_CACHE);
        const cached = await cache.match(req);
        const fetchPromise = fetch(req)
          .then(res => {
            if (res.ok) cache.put(req, res.clone()).catch(() => {});
            return res;
          })
          .catch(() => cached);
        return cached || fetchPromise;
      })()
    );
    return;
  }

  // 5) Всё остальное — просто сеть
});

/* ========== MESSAGE ========== */

self.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "SKIP_WAITING") {
    self.skipWaiting();
    return;
  }

  if (msg.type === "CACHE_TILES") {
    event.waitUntil(handleCacheTiles(msg));
    return;
  }

  if (msg.type === "CLEAR_TILES") {
    event.waitUntil((async () => {
      const n = await clearTiles();
      broadcast({ type: "TILES_CLEARED", count: n });
    })());
    return;
  }

  if (msg.type === "COUNT_TILES") {
    event.waitUntil((async () => {
      const n = await countTiles();
      broadcast({ type: "TILES_COUNT", count: n });
    })());
    return;
  }

  if (msg.type === "GET_VERSION") {
    broadcast({ type: "VERSION", version: SW_VERSION });
    return;
  }
});

async function handleCacheTiles(msg) {
  const { jobId, tiles } = msg;
  if (!Array.isArray(tiles) || !tiles.length) {
    broadcast({ type: "CACHE_DONE", jobId, done: 0, failed: 0, total: 0 });
    return;
  }

  const total = tiles.length;
  let done = 0;
  let failed = 0;

  // Скачиваем пачками по 6 (чтобы не перегружать сеть)
  const BATCH = 6;
  for (let i = 0; i < total; i += BATCH) {
    const batch = tiles.slice(i, i + BATCH);
    const results = await Promise.all(batch.map(t => cacheTile(t.url)));
    results.forEach(r => { if (r.ok) done++; else failed++; });

    // Прогресс
    broadcast({
      type: "CACHE_PROGRESS",
      jobId,
      done,
      failed,
      total,
      cached: results.filter(r => r.cached).length
    });
  }

  broadcast({ type: "CACHE_DONE", jobId, done, failed, total });
}

function broadcast(msg) {
  self.clients.matchAll({ type: "window", includeUncontrolled: true })
    .then(clients => clients.forEach(c => c.postMessage(msg)))
    .catch(() => {});
}

/* ========== SYNC (опционально) ========== */

self.addEventListener("sync", (event) => {
  if (event.tag === "mmaps-heartbeat") {
    event.waitUntil((async () => {
      // Можно отправить heartbeat, но он требует токен — оставим странице
      console.log("[SW] sync heartbeat (no-op)");
    })());
  }
});
