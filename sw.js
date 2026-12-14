const CACHE_VERSION = "mmaps-v3";
const SHELL_CACHE = `${CACHE_VERSION}-shell`;
const TILES_CACHE = `${CACHE_VERSION}-tiles`;
const CDN_CACHE = `${CACHE_VERSION}-cdn`;

const SHELL_ASSETS = [
  "/", "/index.html", "/manifest.json",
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
      Promise.all(keys.filter((k) => !k.startsWith(CACHE_VERSION)).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("message", async (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "SKIP_WAITING") { self.skipWaiting(); return; }

  if (msg.type === "PING") {
    const clients = await self.clients.matchAll();
    clients.forEach(c => c.postMessage({ type: "PONG", version: CACHE_VERSION }));
    return;
  }

  if (msg.type === "CACHE_TILES") {
    const { tiles, jobId } = msg;
    const cache = await caches.open(TILES_CACHE);
    let done = 0, failed = 0;
    const total = tiles.length;
    let idx = 0;
    async function worker() {
      while (idx < tiles.length) {
        const t = tiles[idx++];
        try {
          const res = await fetch(t.url);
          if (res.ok) { await cache.put(t.url, res.clone()); done++; }
          else failed++;
        } catch { failed++; }
        if ((done + failed) % 10 === 0) {
          const clients = await self.clients.matchAll();
          clients.forEach(c => c.postMessage({ type: "CACHE_PROGRESS", jobId, done, failed, total }));
        }
      }
    }
    await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);

    const clients = await self.clients.matchAll();
    clients.forEach(c => c.postMessage({ type: "CACHE_DONE", jobId, done, failed, total }));
    return;
  }

  if (msg.type === "CLEAR_TILES") {
    await caches.delete(TILES_CACHE);
    const clients = await self.clients.matchAll();
    clients.forEach(c => c.postMessage({ type: "TILES_CLEARED" }));
    return;
  }

  if (msg.type === "COUNT_TILES") {
    try {
      const cache = await caches.open(TILES_CACHE);
      const keys = await cache.keys();
      const clients = await self.clients.matchAll();
      clients.forEach(c => c.postMessage({ type: "TILES_COUNT", count: keys.length }));
    } catch (e) {
      const clients = await self.clients.matchAll();
      clients.forEach(c => c.postMessage({ type: "TILES_COUNT", count: 0 }));
    }
    return;
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);

  if (
    url.hostname.includes("firestore.googleapis.com") ||
    url.hostname.includes("identitytoolkit.googleapis.com") ||
    url.hostname.includes("securetoken.googleapis.com") ||
    url.hostname.includes("nominatim.openstreetmap.org") ||
    url.hostname.includes("dicebear.com") ||
    url.hostname.includes("router.project-osrm.org") ||
    url.hostname.includes("overpass-api.de") ||
    url.hostname.includes("api.open-meteo.com")
  ) return;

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
