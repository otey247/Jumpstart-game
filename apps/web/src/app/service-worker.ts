// Registers the service worker that keeps every file of the app, so any page opens without a connection after one
// visit (src/sw.ts; the build lists the files). Kept apart from offline.ts so the entry script stays small.

/**
 * Register the service worker. Production builds only, and never on the development workshop at /dev/local.
 */
export function registerServiceWorker(): void {
  if (!import.meta.env.PROD || typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  if (location.pathname.startsWith("/dev/")) return;
  const register = (): void => {
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {
      // The app works without it; it only opens offline less often.
    });
  };
  if (document.readyState === "complete") register();
  else window.addEventListener("load", register, { once: true });
}
