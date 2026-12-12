// The page size budget the production build checks (vite-plugin-gt-budget.ts): what counts as a page's first
// load, and what fails the build.

import { describe, expect, it } from "vitest";
import {
  ROUTE_BUDGETS,
  budgetTable,
  checkBudgets,
  gtBudget,
  isPageModule,
  routeFiles,
  type BuiltChunk,
  type RouteBudget,
} from "../vite-plugin-gt-budget.ts";

const ROOT = "/repo/apps/web";

/** Text gzip can't shrink much (a fixed pseudo-random sequence), so a gzip budget means something. */
function noise(size: number): string {
  let x = size;
  let out = "";
  for (let i = 0; i < size; i++) {
    x = (x * 1103515245 + 12345) % 2147483648;
    out += String.fromCharCode(33 + (x % 90));
  }
  return out;
}

const chunk = (fileName: string, size: number, over: Partial<BuiltChunk> = {}): BuiltChunk => ({
  fileName,
  code: noise(size),
  isEntry: false,
  isDynamicEntry: false,
  facadeModuleId: null,
  imports: [],
  ...over,
  moduleIds: over.moduleIds ?? (over.facadeModuleId ? [over.facadeModuleId] : []),
});

/** An entry, two pages, the workshop store, and the shared chunks they import. */
function app(): BuiltChunk[] {
  return [
    chunk("assets/index.js", 1000, {
      isEntry: true,
      facadeModuleId: `${ROOT}/index.html`,
      imports: ["assets/basics.js"],
    }),
    chunk("assets/basics.js", 500),
    chunk("assets/join.js", 800, {
      isDynamicEntry: true,
      facadeModuleId: `${ROOT}/src/pages/join/index.ts`,
      imports: ["assets/basics.js", "assets/auth.js"],
    }),
    chunk("assets/auth.js", 300),
    chunk("assets/room.js", 2000, {
      isDynamicEntry: true,
      facadeModuleId: `${ROOT}/src/pages/room/index.ts`,
      imports: ["assets/auth.js", "assets/cards.js"],
    }),
    chunk("assets/cards.js", 4000),
    chunk("assets/session.js", 3000, {
      isDynamicEntry: true,
      facadeModuleId: `${ROOT}/src/app/session.ts`,
      imports: ["assets/sync.js"],
    }),
    chunk("assets/sync.js", 5000),
  ];
}

const budgets = (over: Partial<Record<string, Partial<RouteBudget>>> = {}): RouteBudget[] => [
  { route: "/join", modules: ["src/pages/join/index.ts"], rawKb: 10, gzipKb: 10, ...over["/join"] },
  {
    route: "/w/:id/room",
    modules: ["src/pages/room/index.ts", "src/app/session.ts"],
    rawKb: 100,
    gzipKb: 100,
    ...over["/w/:id/room"],
  },
];

describe("page size budget", () => {
  it("counts the entry, the page, the store it opens, and what they import, and nothing else", () => {
    expect(routeFiles(app(), ROOT, ["src/pages/join/index.ts"])).toEqual([
      "assets/auth.js",
      "assets/basics.js",
      "assets/index.js",
      "assets/join.js",
    ]);
    expect(routeFiles(app(), ROOT, ["src/pages/room/index.ts", "src/app/session.ts"])).toEqual([
      "assets/auth.js",
      "assets/basics.js",
      "assets/cards.js",
      "assets/index.js",
      "assets/room.js",
      "assets/session.js",
      "assets/sync.js",
    ]);
  });

  it("finds a module the bundler merged into a shared chunk", () => {
    const merged = app().map((c) =>
      c.fileName === "assets/session.js"
        ? {
            ...c,
            isDynamicEntry: false,
            facadeModuleId: null,
            moduleIds: [`${ROOT}/src/app/session.ts`, `${ROOT}/src/x.ts`],
          }
        : c,
    );
    expect(routeFiles(merged, ROOT, ["src/pages/room/index.ts", "src/app/session.ts"])).toContain("assets/session.js");
  });

  it("passes pages within their budget and reports their sizes", () => {
    const { sizes, problems } = checkBudgets(app(), ROOT, budgets());
    expect(problems).toEqual([]);
    expect(sizes.map((s) => [s.route, s.rawKb])).toEqual([
      ["/join", 2.6],
      ["/w/:id/room", 15.8],
    ]);
    for (const s of sizes) expect(s.gzipKb).toBeLessThan(s.rawKb);
  });

  it("lists each page's size against its budget for the build log", () => {
    const { sizes } = checkBudgets(app(), ROOT, budgets());
    expect(budgetTable(sizes, budgets()).split("\n")).toEqual([
      expect.stringMatching(/^ {2}\/join {8}2\.6 kB, [\d.]+ kB gzip \(budget 10 kB, 10 kB gzip\)$/),
      expect.stringMatching(/^ {2}\/w\/:id\/room {2}15\.8 kB, [\d.]+ kB gzip \(budget 100 kB, 100 kB gzip\)$/),
    ]);
  });

  it("fails a page that grows past its budget, raw or gzip", () => {
    const raw = checkBudgets(app(), ROOT, budgets({ "/join": { rawKb: 2.5 } })).problems;
    expect(raw).toEqual([expect.stringMatching(/^\/join loads 2\.6 kB \([\d.]+ kB gzip\) .* budget is 2\.5 kB/)]);
    const gzip = checkBudgets(app(), ROOT, budgets({ "/w/:id/room": { gzipKb: 1 } })).problems;
    expect(gzip).toEqual([expect.stringMatching(/^\/w\/:id\/room loads 15\.8 kB .* \(1 kB gzip\)$/)]);
  });

  it("fails a page the router loads without a budget, and a budget whose page is gone", () => {
    const extra = [
      ...app(),
      chunk("assets/people.js", 100, { isDynamicEntry: true, facadeModuleId: `${ROOT}/src/pages/people/index.ts` }),
    ];
    expect(checkBudgets(extra, ROOT, budgets()).problems).toEqual([
      "src/pages/people/index.ts is a page without a budget; add it to ROUTE_BUDGETS",
    ]);
    const gone = app().filter((c) => c.fileName !== "assets/join.js");
    expect(checkBudgets(gone, ROOT, budgets()).problems).toEqual([
      "/join: no chunk holds src/pages/join/index.ts; update ROUTE_BUDGETS",
    ]);
  });

  it("has a budget for every page the router loads", () => {
    const pages = ROUTE_BUDGETS.flatMap((b) => b.modules).filter(isPageModule);
    expect(new Set(pages)).toEqual(
      new Set([
        "src/pages/home/index.ts",
        "src/pages/join/index.ts",
        "src/pages/signed-out/index.ts",
        "src/pages/participant/index.ts",
        "src/app/companion-page.ts",
        "src/pages/room/index.ts",
        "src/pages/people/index.ts",
      ]),
    );
    expect(isPageModule("src/app/session.ts")).toBe(false);
  });
});

describe("the build check", () => {
  /** Run the plugin as the build does, on these chunks as the bundler hands them over: the message that stops it. */
  function build(chunks: readonly BuiltChunk[], list: readonly RouteBudget[]): { logged: string[]; stopped: string } {
    const plugin = gtBudget(list);
    const logged: string[] = [];
    const configResolved = plugin.configResolved as (config: unknown) => void;
    configResolved({ root: ROOT, logger: { info: (msg: string) => logged.push(msg) } });
    const bundle: Record<string, unknown> = { "assets/app.css": { type: "asset", fileName: "assets/app.css" } };
    for (const c of chunks) bundle[c.fileName] = { type: "chunk", ...c };
    let stopped = "";
    const context = {
      error(msg: string): never {
        stopped = msg;
        throw new Error(msg);
      },
    };
    const writeBundle = plugin.writeBundle as (this: typeof context, options: unknown, b: unknown) => void;
    try {
      writeBundle.call(context, {}, bundle);
    } catch {
      // The build stops here.
    }
    return { logged, stopped };
  }

  it("logs each page's first load and lets the build finish within the budgets", () => {
    const { logged, stopped } = build(app(), budgets());
    expect(stopped).toBe("");
    expect(logged).toEqual([expect.stringMatching(/^First-load JavaScript per page:\n {2}\/join {8}2\.6 kB/)]);
  });

  it("stops the build when what a page imports takes it past its budget", () => {
    // The entry and the page come to 1.8 kB; the chunks they import take it to 2.6 kB.
    const { stopped } = build(app(), budgets({ "/join": { rawKb: 2 } }));
    expect(stopped).toMatch(/^Page size budget:\n {2}\/join loads 2\.6 kB \([\d.]+ kB gzip\) of JavaScript first/);
  });
});
