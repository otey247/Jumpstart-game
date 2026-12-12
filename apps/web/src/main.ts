// The web client's entry: styles, the router, the pages it knows, and the hosted workshop store.

import "@gt/content/generated/fonts.css";
import "@gt/content/generated/card.css";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/components.css";
import "./styles/views.css";
import "./styles/pages.css";
import "./styles/print.css";

import { registerRoutes } from "./app/pages.ts";
import { Router } from "./app/router.ts";
import { registerServiceWorker } from "./app/service-worker.ts";
import { registerStoreProvider } from "./app/store-factory.ts";

const root = document.getElementById("app");

if (root) {
  const router = registerRoutes(new Router(root));
  // Workshops on the live server. Registered first, so the development workshops below are asked before it. Its
  // code (realtime sync, and what the device keeps) loads with the first workshop a page opens.
  registerStoreProvider({
    acquire: async (workshopId) => (await import("./app/session.ts")).hostedStores(router).acquire(workshopId),
  });
  if (import.meta.env.DEV) {
    // Development only: the in-memory workshop at /dev/local. Never part of the production build.
    import("./app/dev-local.ts").then(
      (m) => {
        m.installDevLocal(router);
        router.start();
      },
      () => router.start(),
    );
  } else {
    router.start();
    registerServiceWorker();
  }
}
