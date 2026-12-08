/**
 * Braidlog service worker: an offline-capable app shell.
 *
 * - Navigation is network-first and falls back to the cached shell ("/"), which is an HTML
 *   document. A failed JS/CSS request must never receive that HTML (the old worker did, and the
 *   browser then tried to execute index.html as a module).
 * - Content-hashed build output under /assets/ and /viewer/ is cache-first and kept for a year.
 * - Other same-origin static files use stale-while-revalidate.
 * - /api/ is never intercepted: a note body is private data with its own cache in the app.
 */
const VERSION = "v3";
const SHELL_CACHE = `braidlog-shell-${VERSION}`;
const RUNTIME_CACHE = `braidlog-runtime-${VERSION}`;
const SHELL_URLS = ["/", "/manifest.webmanifest"];
const STATIC_FILE_RE = /\.(?:css|js|mjs|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|webmanifest)$/i;

async function precacheShell() {
  const cache = await caches.open(SHELL_CACHE);
  // One unreachable URL must not fail the whole install.
  await Promise.all(SHELL_URLS.map((url) => cache.add(url).catch(() => null)));
  // The shell's hashed entry files are what make it usable offline. A browser that installs the
  // worker after the first paint never fetched them through it, so cache them from the HTML.
  const shell = await cache.match("/");
  if (!shell) return;
  const html = await shell.clone().text();
  const refs = new Set();
  for (const match of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) refs.add(match[1]);
  await Promise.all([...refs].map((ref) => cache.add(ref).catch(() => null)));
}

self.addEventListener("install", (event) => {
  event.waitUntil(precacheShell().catch(() => null));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== SHELL_CACHE && key !== RUNTIME_CACHE && /^braidlog-(shell|runtime)-/.test(key))
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

function isCacheable(response) {
  // Only a real, complete, same-origin answer is worth keeping.
  return Boolean(response) && response.ok && response.type === "basic" && !response.redirected;
}

async function networkFirstNavigation(event) {
  try {
    return await fetch(event.request);
  } catch {
    const cached = await caches.match("/", { cacheName: SHELL_CACHE });
    if (cached) return cached;
    const any = await caches.match("/");
    return any || Response.error();
  }
}

async function cacheFirstAsset(event) {
  const cache = await caches.open(RUNTIME_CACHE);
  const cached = await cache.match(event.request);
  if (cached) return cached;
  try {
    const response = await fetch(event.request);
    if (isCacheable(response)) event.waitUntil(cache.put(event.request, response.clone()).catch(() => null));
    return response;
  } catch {
    return Response.error();
  }
}

async function staleWhileRevalidate(event) {
  const cache = await caches.open(RUNTIME_CACHE);
  const cached = (await cache.match(event.request)) || (await caches.match(event.request));
  const network = fetch(event.request)
    .then((response) => {
      if (isCacheable(response)) {
        event.waitUntil(cache.put(event.request, response.clone()).catch(() => null));
      }
      return response;
    })
    .catch(() => cached || Response.error());
  if (cached) {
    event.waitUntil(network);
    return cached;
  }
  return network;
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (url.pathname === "/sw.js") return;
  if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return;

  if (request.mode === "navigate") {
    event.respondWith(networkFirstNavigation(event));
    return;
  }
  if (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/viewer/")) {
    event.respondWith(cacheFirstAsset(event));
    return;
  }
  if (STATIC_FILE_RE.test(url.pathname)) {
    event.respondWith(staleWhileRevalidate(event));
  }
});
