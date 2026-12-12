// Fails the production build when a page's first load grows past its budget: the JavaScript a phone downloads
// and parses before the page shows anything (the entry, the page's own chunk, and every chunk those import, plus
// the hosted workshop store on pages that open a workshop). Budgets are in kB (1000 bytes), raw and gzip, and leave
// some headroom over what each page loads today (docs/architecture.md, "Web client"). A page the router loads
// without a budget fails the build too, so a new page gets one.

import zlib from "node:zlib";
import type { Plugin } from "vite";

/** One page's budget: the modules that start its chunks, relative to apps/web, and its limits in kB. */
export interface RouteBudget {
  route: string;
  modules: readonly string[];
  rawKb: number;
  gzipKb: number;
}

/** The hosted workshop store: loaded with the first workshop a page opens. */
const STORE = "src/app/session.ts";

export const ROUTE_BUDGETS: readonly RouteBudget[] = [
  { route: "/", modules: ["src/pages/home/index.ts"], rawKb: 150, gzipKb: 58 },
  { route: "/join", modules: ["src/pages/join/index.ts"], rawKb: 140, gzipKb: 54 },
  { route: "/signed-out", modules: ["src/pages/signed-out/index.ts"], rawKb: 110, gzipKb: 41 },
  { route: "/w/:id/p", modules: ["src/pages/participant/index.ts", STORE], rawKb: 550, gzipKb: 134 },
  { route: "/w/:id/:view", modules: ["src/app/companion-page.ts", STORE], rawKb: 660, gzipKb: 168 },
  { route: "/w/:id/room", modules: ["src/pages/room/index.ts", STORE], rawKb: 575, gzipKb: 143 },
  { route: "/w/:id/people", modules: ["src/pages/people/index.ts", STORE], rawKb: 370, gzipKb: 124 },
];

/** What the check needs of a built chunk. */
export interface BuiltChunk {
  fileName: string;
  code: string;
  isEntry: boolean;
  isDynamicEntry: boolean;
  facadeModuleId: string | null;
  /** The modules the chunk holds (absolute paths). */
  moduleIds: readonly string[];
  /** Files this chunk imports statically: they load with it. */
  imports: readonly string[];
}

/** Whether a dynamically loaded chunk is a page the router opens. */
export const isPageModule = (rel: string): boolean =>
  /^src\/pages\/[a-z-]+\/index\.ts$/.test(rel) || rel === "src/app/companion-page.ts";

const relative = (root: string, id: string | null): string =>
  id && id.startsWith(`${root}/`) ? id.slice(root.length + 1) : "";

/**
 * The files a route loads first: the entry, the chunks that hold its modules, and what any of them imports
 * statically.
 */
export function routeFiles(chunks: readonly BuiltChunk[], root: string, modules: readonly string[]): string[] | null {
  const byFile = new Map(chunks.map((c) => [c.fileName, c]));
  const start = chunks.filter((c) => c.isEntry).map((c) => c.fileName);
  for (const m of modules) {
    const chunk = chunks.find((c) => c.moduleIds.some((id) => relative(root, id) === m));
    if (!chunk) return null;
    start.push(chunk.fileName);
  }
  const seen = new Set<string>();
  const visit = (file: string): void => {
    const c = byFile.get(file);
    if (!c || seen.has(file)) return;
    seen.add(file);
    for (const f of c.imports) visit(f);
  };
  for (const f of start) visit(f);
  return [...seen].sort();
}

export interface RouteSize {
  route: string;
  rawKb: number;
  gzipKb: number;
  files: string[];
}

const kb = (bytes: number): number => Math.round(bytes / 100) / 10;

/** Each route's first-load JavaScript, and what is wrong: a route past its budget, a page with none, a page gone. */
export function checkBudgets(
  chunks: readonly BuiltChunk[],
  root: string,
  budgets: readonly RouteBudget[] = ROUTE_BUDGETS,
): { sizes: RouteSize[]; problems: string[] } {
  const byFile = new Map(chunks.map((c) => [c.fileName, c]));
  const problems: string[] = [];
  const sizes: RouteSize[] = [];
  for (const b of budgets) {
    const files = routeFiles(chunks, root, b.modules);
    if (!files) {
      problems.push(`${b.route}: no chunk holds ${b.modules.join(" or ")}; update ROUTE_BUDGETS`);
      continue;
    }
    let raw = 0;
    let gzip = 0;
    for (const f of files) {
      const code = Buffer.from(byFile.get(f)?.code ?? "");
      raw += code.length;
      gzip += zlib.gzipSync(code).length;
    }
    const size = { route: b.route, rawKb: kb(raw), gzipKb: kb(gzip), files };
    sizes.push(size);
    if (size.rawKb > b.rawKb || size.gzipKb > b.gzipKb) {
      problems.push(
        `${b.route} loads ${size.rawKb} kB (${size.gzipKb} kB gzip) of JavaScript first; ` +
          `its budget is ${b.rawKb} kB (${b.gzipKb} kB gzip)`,
      );
    }
  }
  const budgeted = new Set(budgets.flatMap((b) => b.modules));
  for (const c of chunks) {
    const rel = relative(root, c.facadeModuleId);
    if (c.isDynamicEntry && isPageModule(rel) && !budgeted.has(rel)) {
      problems.push(`${rel} is a page without a budget; add it to ROUTE_BUDGETS`);
    }
  }
  return { sizes, problems };
}

/** One line per route: what it loads first, against its budget. */
export function budgetTable(sizes: readonly RouteSize[], budgets: readonly RouteBudget[] = ROUTE_BUDGETS): string {
  const width = Math.max(...budgets.map((b) => b.route.length));
  return sizes
    .map((s) => {
      const b = budgets.find((x) => x.route === s.route);
      const limit = b ? ` (budget ${b.rawKb} kB, ${b.gzipKb} kB gzip)` : "";
      return `  ${s.route.padEnd(width)}  ${s.rawKb} kB, ${s.gzipKb} kB gzip${limit}`;
    })
    .join("\n");
}

/** The build check: logs each page's first load against its budget, and fails the build past one. */
export function gtBudget(budgets: readonly RouteBudget[] = ROUTE_BUDGETS): Plugin {
  let root = "";
  let info: (msg: string) => void = () => undefined;
  return {
    name: "gt-budget",
    apply: "build",
    configResolved(config) {
      root = config.root.replaceAll("\\", "/");
      info = (msg) => config.logger.info(msg);
    },
    writeBundle(_options, bundle) {
      const chunks: BuiltChunk[] = [];
      for (const out of Object.values(bundle)) {
        if (out.type !== "chunk") continue;
        chunks.push({
          fileName: out.fileName,
          code: out.code,
          isEntry: out.isEntry,
          isDynamicEntry: out.isDynamicEntry,
          facadeModuleId: out.facadeModuleId ? out.facadeModuleId.replaceAll("\\", "/") : null,
          moduleIds: out.moduleIds.map((id) => id.replaceAll("\\", "/")),
          imports: out.imports,
        });
      }
      const { sizes, problems } = checkBudgets(chunks, root, budgets);
      info(`First-load JavaScript per page:\n${budgetTable(sizes, budgets)}`);
      if (problems.length > 0) this.error(`Page size budget:\n  ${problems.join("\n  ")}`);
    },
  };
}
