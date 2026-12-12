// The service worker, built to /sw.js by the gt-service-worker plugin in vite.config.ts, which fills in the list of
// files to keep (the app shell from the build manifest, the fonts, and the brand files) and a version made from them.
//
//   - Navigations: the network first; the kept shell when the network can't answer, or answers 502, 503, or 504
//     (the server is restarting, or can't reach its database), so the app opens from what the device keeps.
//   - Hashed assets, fonts, and brand files: the kept copy first.
//   - /api, /collab, /healthz, /readyz, and /servingz: never touched.
//   - Installing downloads nothing twice: a file named for its content comes from the browser's own cache when the
//     page has just loaded it, and the server is asked whether the browser's copy of a font or an icon still holds.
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
const MANIFEST = "/manifest.webmanifest";
const KEPT = new Set(__GT_PRECACHE__);
/** What the platform answers while the server restarts, and what the server answers without its database. */
const AWAY = new Set([502, 503, 504]);

/**
 * How installing asks for a kept file.
 *   - Vite names everything under /assets/ for its content, and the server calls those immutable: the copy the page
 *     has just loaded is the file, so the browser's cache answers and nothing is downloaded a second time.
 *   - The shell and the manifest keep their names from build to build and say which files a build has: always from
 *     the server, whatever the browser holds.
 *   - Fonts, brand files, and icons keep their names too: the server is asked whether the browser's copy still
 *     holds, and sends the file only when it doesn't.
 */
function installMode(url: string): RequestCache {
  if (url.startsWith("/assets/")) return "default";
  return url === SHELL || url === MANIFEST ? "reload" : "no-cache";
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) =>
        cache.addAll([...KEPT].map((url) => new Request(url, { cache: installMode(url), credentials: "same-origin" }))),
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

/** Requests this worker never answers: the API, the realtime socket, and the server's health checks. */
function untouched(url: URL): boolean {
  return url.origin !== self.location.origin || /^\/(?:api|collab|healthz|readyz|servingz)(?:\/|$)/.test(url.pathname);
}

async function keptShell(): Promise<Response | undefined> {
  const cache = await caches.open(CACHE);
  return cache.match(SHELL);
}

async function networkFirst(request: Request): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(request);
  } catch (err) {
    const shell = await keptShell();
    if (shell) return shell;
    throw err;
  }
  // The server is away, not the network: the page opens from what the device keeps, as it does with no network,
  // and syncs once the server answers again. Any other answer, an error included, is the server's own.
  if (AWAY.has(response.status)) return (await keptShell()) ?? response;
  return response;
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
