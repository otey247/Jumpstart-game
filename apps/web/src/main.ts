// The web client's entry: styles, the router, and the pages it knows.

import "@gt/content/generated/fonts.css";
import "@gt/content/generated/card.css";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/components.css";
import "./styles/views.css";
import "./styles/print.css";

import { registerRoutes } from "./app/pages.ts";
import { Router } from "./app/router.ts";

const root = document.getElementById("app");

if (root) {
  const router = registerRoutes(new Router(root));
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
  }
}
