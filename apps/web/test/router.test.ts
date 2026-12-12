// @vitest-environment happy-dom
// The route table: plain states for addresses with nothing to show yet, and the companion views on a store from
// the store factory, switching views in place as the address changes.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setApiHttp } from "../src/app/api.ts";
import { forgetWhoAmI } from "../src/app/auth.ts";
import { companionMatcher, registerRoutes } from "../src/app/pages.ts";
import { Router, lazyPage, pagesLoaded, pattern, type PageFactory } from "../src/app/router.ts";
import { registerStoreProvider } from "../src/app/store-factory.ts";
import { currentCompanion } from "../src/companion/index.ts";
import type { LocalStore } from "../src/store/local-store.ts";
import { StoreError } from "../src/store/types.ts";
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
async function start(path: string): Promise<Router> {
  history.replaceState(null, "", path);
  let root = document.getElementById("app");
  if (!root) {
    root = document.createElement("div");
    root.id = "app";
    document.body.appendChild(root);
  }
  router = registerRoutes(new Router(root));
  router.start();
  await pagesLoaded();
  return router;
}

/** A promise and the function that resolves it. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/**
 * Serve the test workshop to the companion page, as a hosted store provider would; with `held`, the store arrives
 * only once that promise resolves.
 */
function serve(open: () => LocalStore, held?: Promise<void>): { released: number } {
  const counts = { released: 0 };
  const lease = () => {
    const store = open();
    return {
      store,
      release: () => {
        counts.released += 1;
        store.destroy();
      },
    };
  };
  cleanups.push(
    registerStoreProvider({
      acquire: (wid) => {
        if (wid !== WID) return null;
        return held ? held.then(lease) : lease();
      },
    }),
  );
  return counts;
}

describe("addresses with nothing to show", () => {
  it("shows a plain state with a way home for an address that doesn't exist", async () => {
    const r = await start("/nowhere/at/all");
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
    const r = await start(path);
    expect(r.match?.name).toBe(name);
    expect(r.knows(path)).toBe(true);
    await vi.waitFor(() => expect($maybe("h1")?.textContent).toBe(heading));
  });

  it("sends a signed-out visitor from people and codes to sign in first", async () => {
    const r = await start(`/w/${WID}/people`);
    expect(r.match?.name).toBe("people");
    await vi.waitFor(() => expect(router?.match?.name).toBe("home"));
    expect(location.search).toBe(`?next=${encodeURIComponent(`/w/${WID}/people`)}`);
    await settle();
    expect(text("h1")).toBe("Welcome to Ground Truth");
  });

  it("follows the link home without leaving the page", async () => {
    await start("/nowhere");
    click('a[href="/"]');
    expect(location.pathname).toBe("/");
    expect(router?.match?.name).toBe("home");
    // The start page's code loads, and the page asks who is signed in, before the test ends.
    await settle();
    expect(text("h1")).toBe("Welcome to Ground Truth");
  });

  it("matches only workshop ids the model accepts", async () => {
    expect(companionMatcher("/w/ws_test/log")).toEqual({ wid: "ws_test", view: "log" });
    expect(companionMatcher("/w/ws_test")).toEqual({ wid: "ws_test", view: "" });
    expect(companionMatcher("/w/__proto__/board")).toEqual({ wid: "__proto__", view: "board" });
    expect(companionMatcher("/w/bad%20id/log")).toBeNull();
    expect(companionMatcher(`/w/${"x".repeat(65)}/log`)).toBeNull();
    expect(companionMatcher("/w/ws_test/elsewhere")).toBeNull();
    const r = await start("/w/ws_test/elsewhere");
    expect(r.match?.name).toBe("unknown");
  });
});

describe("the companion pages", () => {
  it("opens a workshop from the store factory and switches views in place", async () => {
    h = harness();
    const harnessed = h;
    const arrive = deferred();
    const counts = serve(() => harnessed.device("facilitator"), arrive.promise);
    await start(`/w/${WID}/board`);
    expect(text('[role="status"]')).toBe("Opening the workshop");
    arrive.resolve();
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
    await start(`/w/${WID}`);
    await settle();
    expect(currentCompanion()?.view).toBe("log");
    expect(location.pathname).toBe(`/w/${WID}/log`);
  });

  it("says so when no store serves the workshop", async () => {
    await start("/w/ws_elsewhere/log");
    await settle();
    expect(text("h1")).toBe("This page isn't available");
    expect(text("main p")).toBe("This workshop can't be opened here. Check the address.");
    expect(currentCompanion()).toBeNull();
  });

  it("gives the store back when the page closes before the store arrives", async () => {
    h = harness();
    const harnessed = h;
    const arrive = deferred();
    const counts = serve(() => harnessed.device("scribe"), arrive.promise);
    await start(`/w/${WID}/log`);
    router?.navigate("/join");
    arrive.resolve();
    await settle();
    expect(currentCompanion()).toBeNull();
    expect(counts.released).toBe(1);
    expect(router?.match?.name).toBe("join");
  });
});

describe("a workshop this device hasn't kept, opened offline", () => {
  const WHY = "This workshop isn't saved on this device yet. Connect to open it.";
  /** The browser says it is offline, and the store can't open the workshop without a connection. */
  function offline(): void {
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false });
    cleanups.push(() => {
      delete (navigator as unknown as Record<string, unknown>).onLine;
    });
    cleanups.push(registerStoreProvider({ acquire: () => Promise.reject(new StoreError("unavailable", WHY)) }));
  }

  it("says the person is offline and what to do, on every page of the workshop", async () => {
    offline();
    for (const path of [`/w/${WID}/log`, `/w/${WID}/room`, `/w/${WID}/p`]) {
      router?.stop();
      document.body.innerHTML = "";
      await start(path);
      await settle();
      expect(text("h1"), path).toBe("You're offline");
      expect(text("main p"), path).toBe(WHY);
      expect(document.title, path).toBe("You're offline · Ground Truth");
    }
  });

  it("says the workshop can't be opened right now when the browser is online", async () => {
    cleanups.push(registerStoreProvider({ acquire: () => Promise.reject(new StoreError("unavailable", WHY)) }));
    await start(`/w/${WID}/log`);
    await settle();
    expect(text("h1")).toBe("This page isn't available");
    expect(text("main p")).toBe("This workshop can't be opened right now. Try again.");
  });
});

describe("pages that load their code when first shown", () => {
  /** A router with one lazily loaded page at /a, whose code arrives when the test says, and a plain page at /b. */
  function lazyRouter(made: string[], load: () => Promise<PageFactory>): void {
    document.body.innerHTML = `<div id="app"></div>`;
    const plain: PageFactory = ({ root }) => {
      made.push("b");
      root.innerHTML = "<h1>B</h1>";
      return { destroy: () => made.push("b gone") };
    };
    router = new Router(document.getElementById("app")!)
      .add("a", pattern("/a"), lazyPage(load))
      .add("b", pattern("/b"), plain);
  }

  const pageA =
    (made: string[]): PageFactory =>
    ({ root: r }) => {
      made.push("a");
      r.innerHTML = "<h1>A</h1>";
      return { destroy: () => made.push("a gone") };
    };

  it("shows the page once its code has loaded, and opens it at once after that", async () => {
    const code = deferred();
    const made: string[] = [];
    lazyRouter(made, () => code.promise.then(() => pageA(made)));
    history.replaceState(null, "", "/a");
    router?.start();
    expect(made).toEqual([]);
    code.resolve();
    await pagesLoaded();
    expect(text("h1")).toBe("A");
    router?.navigate("/b");
    router?.navigate("/a");
    // The code is loaded: the page opens without waiting.
    expect(text("h1")).toBe("A");
    expect(made).toEqual(["a", "a gone", "b", "b gone", "a"]);
  });

  it("never shows a page whose address was left while its code loaded", async () => {
    const code = deferred();
    const made: string[] = [];
    lazyRouter(made, () => code.promise.then(() => pageA(made)));
    history.replaceState(null, "", "/a");
    router?.start();
    router?.navigate("/b");
    code.resolve();
    await pagesLoaded();
    expect(made).toEqual(["b"]);
    expect(text("h1")).toBe("B");
  });

  it("says the page couldn't open when its code can't be loaded", async () => {
    lazyRouter([], () => Promise.reject(new Error("offline")));
    history.replaceState(null, "", "/a");
    router?.start();
    await pagesLoaded();
    expect(text("h1")).toBe("This page couldn't open");
    expect(text("main p")).toBe("Check your connection, then reload the page.");
    expect(document.title).toBe("This page couldn't open · Ground Truth");
  });
});
