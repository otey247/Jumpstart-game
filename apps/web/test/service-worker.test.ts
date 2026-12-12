// The service worker (src/sw.ts), run here against a stand-in for the worker's globals: what it downloads when it
// installs, and what it answers a page that reloads while the server is away.

import { afterEach, describe, expect, it, vi } from "vitest";
import { precacheList } from "../sw-precache.ts";

const ORIGIN = "https://gt.test";
const KEPT = [
  "/",
  "/manifest.webmanifest",
  "/assets/index-BE99bv19.js",
  "/assets/index-hUjVzBbc.css",
  "/assets/join-BQWrhq6m.js",
  "/fonts/Ubuntu-500.woff2",
  "/brand/sogeti-logo.svg",
  "/icons/icon-192.png",
];

type Handler = (event: unknown) => void;

interface FetchEvent {
  request: Request;
  answer: Promise<Response> | null;
  respondWith(r: Promise<Response>): void;
}

/** A Request as the browser builds it inside the worker: a path is an address on the worker's own origin. */
class WorkerRequest extends Request {
  constructor(input: string | URL | Request, init?: RequestInit) {
    super(typeof input === "string" ? new URL(input, ORIGIN) : input, init);
  }
}

interface Worker {
  /** What the worker downloaded as it installed: each request, as the Cache API would send it. */
  installed: Request[];
  /** Asks the worker for a request. Null when it leaves the request to the browser. */
  ask(path: string, opts?: { navigate?: boolean; method?: string }): Promise<Response> | null;
  /** What the network answers from now on: a status, or nothing at all. */
  network: { status: number | "down" };
  /** The addresses the worker asked the network for. */
  asked: string[];
  /** Forget what the worker keeps, as on a device whose install never finished. */
  empty(): void;
}

async function startWorker(): Promise<Worker> {
  const handlers = new Map<string, Handler>();
  const store = new Map<string, Map<string, Response>>();
  const installed: Request[] = [];
  const asked: string[] = [];
  const network: Worker["network"] = { status: 200 };
  const pathOf = (r: Request | string): string => new URL(typeof r === "string" ? r : r.url, ORIGIN).pathname;
  const cacheOf = (name: string) => {
    let entries = store.get(name);
    if (!entries) store.set(name, (entries = new Map()));
    const kept = entries;
    return {
      addAll: async (requests: Request[]) => {
        for (const r of requests) {
          installed.push(r);
          kept.set(pathOf(r), new Response(`kept ${pathOf(r)}`));
        }
      },
      match: async (r: Request | string) => kept.get(pathOf(r))?.clone(),
      put: async (r: Request | string, res: Response) => void kept.set(pathOf(r), res),
    };
  };
  vi.stubGlobal("__GT_PRECACHE__", KEPT);
  vi.stubGlobal("__GT_VERSION__", "test");
  vi.stubGlobal("Request", WorkerRequest);
  vi.stubGlobal("self", {
    location: new URL(`${ORIGIN}/sw.js`),
    addEventListener: (type: string, fn: Handler) => handlers.set(type, fn),
    clients: { claim: async () => undefined },
  });
  vi.stubGlobal("caches", {
    open: async (name: string) => cacheOf(name),
    keys: async () => [...store.keys()],
    delete: async (name: string) => store.delete(name),
    match: async (r: Request | string) => {
      for (const entries of store.values()) {
        const hit = entries.get(pathOf(r));
        if (hit) return hit.clone();
      }
      return undefined;
    },
  });
  vi.stubGlobal("fetch", async (r: Request) => {
    asked.push(pathOf(r));
    if (network.status === "down") throw new TypeError("Failed to fetch");
    return new Response(`network ${network.status}`, { status: network.status });
  });
  vi.resetModules();
  await import("../src/sw.ts");

  let done: Promise<unknown> = Promise.resolve();
  handlers.get("install")!({ waitUntil: (p: Promise<unknown>) => (done = p) });
  await done;

  return {
    installed,
    network,
    asked,
    empty: () => store.clear(),
    ask(path, { navigate = false, method = "GET" } = {}) {
      // A navigation can't be built with the Request constructor: the worker reads only these fields.
      const request = { method, url: `${ORIGIN}${path}`, mode: navigate ? "navigate" : "cors" } as Request;
      const event: FetchEvent = {
        request,
        answer: null,
        respondWith(r) {
          this.answer = r;
        },
      };
      handlers.get("fetch")!(event);
      return event.answer;
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("what the service worker downloads when it installs", () => {
  it("takes a file named for its content from what the browser already has, and asks the server about the rest", async () => {
    const worker = await startWorker();
    const mode = new Map(worker.installed.map((r) => [new URL(r.url).pathname, r.cache]));
    expect([...mode.keys()]).toEqual(KEPT);
    // The join page has just loaded these, and their names change whenever they do: no second download.
    expect(mode.get("/assets/index-BE99bv19.js")).toBe("default");
    expect(mode.get("/assets/index-hUjVzBbc.css")).toBe("default");
    expect(mode.get("/assets/join-BQWrhq6m.js")).toBe("default");
    // The shell and the manifest keep their names from build to build: always from the server.
    expect(mode.get("/")).toBe("reload");
    expect(mode.get("/manifest.webmanifest")).toBe("reload");
    // Fonts, brand files, and icons keep their names too: the server says whether the browser's copy still holds.
    expect(mode.get("/fonts/Ubuntu-500.woff2")).toBe("no-cache");
    expect(mode.get("/brand/sogeti-logo.svg")).toBe("no-cache");
    expect(mode.get("/icons/icon-192.png")).toBe("no-cache");
    for (const r of worker.installed) expect(r.credentials).toBe("same-origin");
  });
});

describe("a page that reloads", () => {
  it("opens from the kept shell when the network can't answer", async () => {
    const worker = await startWorker();
    worker.network.status = "down";
    const res = await worker.ask("/w/ws_1/log", { navigate: true })!;
    expect(await res.text()).toBe("kept /");
  });

  it.each([502, 503, 504])(
    "opens from the kept shell when the answer is %i: the server is restarting, or can't reach its database",
    async (status) => {
      const worker = await startWorker();
      worker.network.status = status;
      const res = await worker.ask("/w/ws_1/log", { navigate: true })!;
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("kept /");
      expect(worker.asked).toEqual(["/w/ws_1/log"]);
    },
  );

  it.each([200, 404, 500])("shows the server's own answer when it is %i", async (status) => {
    const worker = await startWorker();
    worker.network.status = status;
    const res = await worker.ask("/w/ws_1/log", { navigate: true })!;
    expect(res.status).toBe(status);
    expect(await res.text()).toBe(`network ${status}`);
  });

  it("shows a 503 as it is on a device that keeps no shell", async () => {
    const worker = await startWorker();
    worker.empty();
    worker.network.status = 503;
    const res = await worker.ask("/join", { navigate: true })!;
    expect(res.status).toBe(503);
  });

  it("leaves the server's own addresses alone, so a health check shows what the server said", async () => {
    const worker = await startWorker();
    worker.network.status = 503;
    for (const path of ["/readyz", "/healthz", "/servingz", "/api/me", "/api", "/collab", "/collab/x"]) {
      expect(worker.ask(path, { navigate: true }), path).toBeNull();
    }
    expect(worker.ask("/join", { navigate: true, method: "POST" })).toBeNull();
    // An address that only starts like one of them is a page of the app.
    expect(worker.ask("/readyzz", { navigate: true })).not.toBeNull();
  });

  it("answers a kept file from its copy, and leaves other requests to the browser", async () => {
    const worker = await startWorker();
    worker.network.status = "down";
    expect(await (await worker.ask("/assets/join-BQWrhq6m.js")!).text()).toBe("kept /assets/join-BQWrhq6m.js");
    expect(await (await worker.ask("/fonts/Ubuntu-500.woff2")!).text()).toBe("kept /fonts/Ubuntu-500.woff2");
    expect(worker.ask("/sw.js")).toBeNull();
    expect(worker.asked).toEqual([]);
  });
});

describe("the files the service worker keeps", () => {
  const manifest = {
    "index.html": {
      file: "assets/index-BE99bv19.js",
      css: ["assets/index-hUjVzBbc.css"],
      assets: ["assets/card-D4ko1xPq.svg"],
    },
    "src/pages/join/index.ts": { file: "assets/join-BQWrhq6m.js" },
  };
  const bundle = [
    "index.html",
    "assets/index-BE99bv19.js",
    "fonts/Ubuntu-500.woff2",
    "brand/sogeti-logo.svg",
    "brand/notes.txt",
    "fonts/deep/Ubuntu-700.woff2",
  ];
  const icons = ["icon-192.png", "icon-512.png", "ground-truth.svg", "README.md"];

  it("is the shell, the manifest, every built file, the fonts, the brand files and the icons, in a fixed order", () => {
    expect(precacheList(manifest, bundle, icons)).toEqual([
      "/",
      "/manifest.webmanifest",
      "/assets/card-D4ko1xPq.svg",
      "/assets/index-BE99bv19.js",
      "/assets/index-hUjVzBbc.css",
      "/assets/join-BQWrhq6m.js",
      "/brand/sogeti-logo.svg",
      "/fonts/Ubuntu-500.woff2",
      "/icons/ground-truth.svg",
      "/icons/icon-192.png",
      "/icons/icon-512.png",
    ]);
  });

  it("never holds a compressed copy of a file, wherever the build lists one", () => {
    const plain = precacheList(manifest, bundle, icons);
    const withCopies = precacheList(
      {
        ...manifest,
        "index.html": {
          file: "assets/index-BE99bv19.js",
          css: ["assets/index-hUjVzBbc.css", "assets/index-hUjVzBbc.css.br", "assets/index-hUjVzBbc.css.gz"],
          assets: ["assets/card-D4ko1xPq.svg", "assets/card-D4ko1xPq.svg.br", "assets/card-D4ko1xPq.svg.GZ"],
        },
        "copy.br": { file: "assets/join-BQWrhq6m.js.br" },
        "copy.gz": { file: "assets/join-BQWrhq6m.js.gz" },
      },
      [
        ...bundle,
        "fonts/Ubuntu-500.woff2.br",
        "fonts/Ubuntu-500.woff2.gz",
        "brand/sogeti-logo.svg.br",
        "index.html.br",
      ],
      [...icons, "icon-192.png.br", "icon-192.png.gz", "ground-truth.svg.gz"],
    );
    expect(withCopies).toEqual(plain);
    expect(withCopies.filter((p) => /\.(?:br|gz)$/i.test(p))).toEqual([]);
  });
});
