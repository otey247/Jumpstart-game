// The service worker, built to /sw.js by the gt-service-worker plugin in vite.config.ts, which fills in the list of
// files to keep (the app shell from the build manifest, the fonts, and the brand files) and a version made from them.
//
//   - Navigations: the network first; the kept shell when the network can't answer, so the app opens offline.
//   - Hashed assets, fonts, and brand files: the kept copy first.
//   - /api and /collab: never touched.
//   - Each version keeps its own cache. A new version waits until no page uses the old one, then deletes the old
//     caches, so an open page never loses a file it still needs.

/// <reference lib="webworker" />

declare const self: ServiceWorkerGlobalScope;
/** Filled in at build time: "/" for the shell, then every file to keep. */
declare const __GT_PRECACHE__: readonly string[];
/** Filled in at build time: changes whenever any kept file does. */
declare const __GT_VERSION__: string;

const PREFIX = "gt-shell-";
const CACHE = `${PREFIX}${__GT_VERSION__}`;
const SHELL = "/";
const KEPT = new Set(__GT_PRECACHE__);

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) =>
        cache.addAll([...KEPT].map((url) => new Request(url, { cache: "reload", credentials: "same-origin" }))),
      ),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key.startsWith(PREFIX) && key !== CACHE) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});

/** Requests this worker never answers: the API and the realtime socket. */
function untouched(url: URL): boolean {
  return url.origin !== self.location.origin || /^\/(?:api|collab)(?:\/|$)/.test(url.pathname);
}

async function networkFirst(request: Request): Promise<Response> {
  try {
    return await fetch(request);
  } catch (err) {
    const cache = await caches.open(CACHE);
    const shell = await cache.match(SHELL);
    if (shell) return shell;
    throw err;
  }
}

async function cacheFirst(request: Request): Promise<Response> {
  const kept = await caches.match(request);
  if (kept) return kept;
  const response = await fetch(request);
  if (response.ok && response.type === "basic") {
    const copy = response.clone();
    void caches.open(CACHE).then((cache) => cache.put(request, copy));
  }
  return response;
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (untouched(url)) return;
  if (request.mode === "navigate") {
    event.respondWith(networkFirst(request));
    return;
  }
  if (url.pathname.startsWith("/assets/") || (url.pathname !== SHELL && KEPT.has(url.pathname))) {
    event.respondWith(cacheFirst(request));
  }
});

export {};
