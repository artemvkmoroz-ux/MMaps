// MMaps Service Worker
const CACHE_VERSION = "mmaps-v1";
const SHELL_CACHE = `${CACHE_VERSION}-shell`;
const TILES_CACHE = `${CACHE_VERSION}-tiles`;
const CDN_CACHE = `${CACHE_VERSION}-cdn`;

const SHELL_ASSETS = [
  "/",
  "/index.html",
  "/manifest.json",
  "/8dd70ef9f7dd11f181efca93816e8a23_1.jpeg"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_ASSETS).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => !k.startsWith(CACHE_VERSION))
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // API — не кэшируем
  if (
    url.hostname.includes("firestore.googleapis.com") ||
    url.hostname.includes("identitytoolkit.googleapis.com") ||
    url.hostname.includes("securetoken.googleapis.com") ||
    url.hostname.includes("nominatim.openstreetmap.org") ||
    url.hostname.includes("dicebear.com")
  ) return;

  // Тайлы OSM — cache-first
  if (url.hostname.includes("tile.openstreetmap.org")) {
    event.respondWith(
      caches.open(TILES_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        if (cached) return cached;
        try {
          const response = await fetch(req);
          if (response.ok) cache.put(req, response.clone());
          return response;
        } catch {
          return new Response("", { status: 504 });
        }
      })
    );
    return;
  }

  // CDN — stale-while-revalidate
  if (
    url.hostname.includes("unpkg.com") ||
    url.hostname.includes("gstatic.com") ||
    url.hostname.includes("googleapis.com") ||
    url.hostname.includes("fonts.gstatic.com")
  ) {
    event.respondWith(
      caches.open(CDN_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        const network = fetch(req).then((res) => {
          if (res.ok) cache.put(req, res.clone());
          return res;
        }).catch(() => cached || new Response("", { status: 504 }));
        return cached || network;
      })
    );
    return;
  }

  // Всё остальное — network-first с фолбэком на кэш
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (req.method === "GET" && res.ok) {
          const clone = res.clone();
          caches.open(SHELL_CACHE).then((c) => c.put(req, clone));
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(req);
        if (cached) return cached;
        if (req.mode === "navigate") {
          const fallback = await caches.match("/index.html");
          if (fallback) return fallback;
        }
        return new Response("Офлайн", { status: 503 });
      })
  );
});

self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING") self.skipWaiting();
});
