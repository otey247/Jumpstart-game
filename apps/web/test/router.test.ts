// @vitest-environment happy-dom
// The route table: plain states for addresses with nothing to show yet, and the companion views on a store from
// the store factory, switching views in place as the address changes.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setApiHttp } from "../src/app/api.ts";
import { forgetWhoAmI } from "../src/app/auth.ts";
import { companionMatcher, registerRoutes } from "../src/app/pages.ts";
import { Router } from "../src/app/router.ts";
import { registerStoreProvider } from "../src/app/store-factory.ts";
import { currentCompanion } from "../src/companion/index.ts";
import type { LocalStore } from "../src/store/local-store.ts";
import { $, $maybe, WID, click, harness, settle, text, type Harness } from "./helpers.ts";

let h: Harness | null = null;
let router: Router | null = null;
const cleanups: Array<() => void> = [];

afterEach(() => {
  router?.stop();
  router = null;
  cleanups.splice(0).forEach((fn) => fn());
  h?.destroy();
  h = null;
  document.body.innerHTML = "";
  document.title = "";
  history.replaceState(null, "", "/");
});

// The hosted pages ask the server who is signed in: here, nobody, without a network.
beforeEach(() => {
  forgetWhoAmI();
  setApiHttp({
    origin: "http://gt.test",
    fetch: () => Promise.resolve(new Response(JSON.stringify({ principal: null, authMode: "dev" }), { status: 200 })),
  });
});
afterEach(() => {
  setApiHttp(null);
  forgetWhoAmI();
});

/** Start the router at an address, in the page's #app root. */
function start(path: string): Router {
  history.replaceState(null, "", path);
  let root = document.getElementById("app");
  if (!root) {
    root = document.createElement("div");
    root.id = "app";
    document.body.appendChild(root);
  }
  router = registerRoutes(new Router(root));
  router.start();
  return router;
}

/** Serve the test workshop to the companion page, as a hosted store provider would. */
function serve(open: () => LocalStore): { released: number } {
  const counts = { released: 0 };
  cleanups.push(
    registerStoreProvider({
      acquire: (wid) => {
        if (wid !== WID) return null;
        const store = open();
        return {
          store,
          release: () => {
            counts.released += 1;
            store.destroy();
          },
        };
      },
    }),
  );
  return counts;
}

describe("addresses with nothing to show", () => {
  it("shows a plain state with a way home for an address that doesn't exist", () => {
    const r = start("/nowhere/at/all");
    expect(r.match?.name).toBe("unknown");
    expect(text("h1")).toBe("This page isn't available");
    expect($('a[href="/"]').textContent).toBe("Go to the start page");
    expect(document.title).toBe("This page isn't available · Ground Truth");
  });

  it.each([
    ["/", "home", "Welcome to Ground Truth"],
    ["/join", "join", "Join a workshop"],
    ["/signed-out", "signed-out", "You're signed out"],
  ])("opens %s on its own page", async (path, name, heading) => {
    const r = start(path);
    expect(r.match?.name).toBe(name);
    expect(r.knows(path)).toBe(true);
    await vi.waitFor(() => expect($maybe("h1")?.textContent).toBe(heading));
  });

  it("sends a signed-out visitor from people and codes to sign in first", async () => {
    const r = start(`/w/${WID}/people`);
    expect(r.match?.name).toBe("people");
    await vi.waitFor(() => expect(router?.match?.name).toBe("home"));
    expect(location.search).toBe(`?next=${encodeURIComponent(`/w/${WID}/people`)}`);
  });

  it("follows the link home without leaving the page", () => {
    start("/nowhere");
    click('a[href="/"]');
    expect(location.pathname).toBe("/");
    expect(router?.match?.name).toBe("home");
  });

  it("matches only workshop ids the model accepts", () => {
    expect(companionMatcher("/w/ws_test/log")).toEqual({ wid: "ws_test", view: "log" });
    expect(companionMatcher("/w/ws_test")).toEqual({ wid: "ws_test", view: "" });
    expect(companionMatcher("/w/__proto__/board")).toEqual({ wid: "__proto__", view: "board" });
    expect(companionMatcher("/w/bad%20id/log")).toBeNull();
    expect(companionMatcher(`/w/${"x".repeat(65)}/log`)).toBeNull();
    expect(companionMatcher("/w/ws_test/elsewhere")).toBeNull();
    const r = start("/w/ws_test/elsewhere");
    expect(r.match?.name).toBe("unknown");
  });
});

describe("the companion pages", () => {
  it("opens a workshop from the store factory and switches views in place", async () => {
    h = harness();
    const harnessed = h;
    const counts = serve(() => harnessed.device("facilitator"));
    start(`/w/${WID}/board`);
    expect(text('[role="status"]')).toBe("Opening the workshop");
    await settle();
    const handle = currentCompanion();
    expect(handle?.view).toBe("board");
    expect($('.tab[data-view="board"]').getAttribute("aria-current")).toBe("page");

    click('.tab[data-view="harvest"]');
    expect(location.pathname).toBe(`/w/${WID}/harvest`);
    expect(currentCompanion()).toBe(handle);
    expect($maybe('.view[data-view="harvest"]')?.hidden).toBe(false);

    // Back in the browser: the address changes and the same companion shows the earlier view.
    history.replaceState(null, "", `/w/${WID}/board`);
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(currentCompanion()).toBe(handle);
    expect(handle?.view).toBe("board");

    // Another workshop is another page: the store goes back to its provider.
    router?.navigate("/nowhere");
    expect(currentCompanion()).toBeNull();
    expect(counts.released).toBe(1);
  });

  it("records the view that opened when the address names none", async () => {
    h = harness();
    const harnessed = h;
    serve(() => harnessed.device("scribe"));
    start(`/w/${WID}`);
    await settle();
    expect(currentCompanion()?.view).toBe("log");
    expect(location.pathname).toBe(`/w/${WID}/log`);
  });

  it("says so when no store serves the workshop", async () => {
    start("/w/ws_elsewhere/log");
    await settle();
    expect(text("h1")).toBe("This page isn't available");
    expect(text("main p")).toBe("This workshop can't be opened here. Check the address.");
    expect(currentCompanion()).toBeNull();
  });

  it("gives the store back when the page closes before the store arrives", async () => {
    h = harness();
    const harnessed = h;
    const counts = serve(() => harnessed.device("scribe"));
    start(`/w/${WID}/log`);
    router?.navigate("/join");
    await settle();
    expect(currentCompanion()).toBeNull();
    expect(counts.released).toBe(1);
    expect(router?.match?.name).toBe("join");
  });
});
