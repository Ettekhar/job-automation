/* Job Radar service worker: offline shell + safe read-only API cache. */

const CACHE_NAME = "job-radar-v4";
const SHELL = [
  "/",
  "/index.html",
  "/devices.html",
  "/profile.html",
  "/style.css",
  "/app.js",
  "/profile.js",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/data/overview.json",
  "/data/jobs.json",
  "/data/bb-notices.json",
  "/data/keywords.json",
];

const PUBLIC_READ_APIS = new Set([
  "/api/overview",
  "/api/jobs",
  "/api/bb/notices",
  "/api/health",
]);

// Shell files that must never be pinned to an old release. The cache is still
// used as an offline fallback, but online requests always revalidate first.
const NETWORK_FIRST_ASSETS = new Set([
  "/",
  "/index.html",
  "/app.js",
  "/style.css",
  "/profile.html",
  "/profile.js",
  "/devices.html",
]);

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      await Promise.allSettled(SHELL.map((url) => cache.add(url)));
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)));
      await self.clients.claim();
    })()
  );
});

async function networkFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    if (response.ok) {
      cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  } catch (err) {
    const cached = await cache.match(request);
    if (cached) return cached;
    throw err;
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  const network = fetch(request)
    .then((response) => {
      if (response.ok) cache.put(request, response.clone()).catch(() => {});
      return response;
    })
    .catch(() => null);
  return cached || (await network) || Response.error();
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (url.pathname.startsWith("/api/")) {
    if (!PUBLIC_READ_APIS.has(url.pathname)) return; // network-only for private APIs
    event.respondWith(networkFirst(request));
    return;
  }

  if (NETWORK_FIRST_ASSETS.has(url.pathname)) {
    event.respondWith(networkFirst(request));
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          return await networkFirst(request);
        } catch (_) {
          const cache = await caches.open(CACHE_NAME);
          return (await cache.match("/index.html")) || Response.error();
        }
      })()
    );
    return;
  }

  event.respondWith(staleWhileRevalidate(request));
});
