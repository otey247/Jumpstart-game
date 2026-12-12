// End-to-end tests in Chromium, in two projects:
//   - local: the companion steps against the Vite dev server, whose /dev/local route opens an in-memory workshop
//     with no server behind it. The dev server sends the production Content-Security-Policy.
//   - hosted: the production web build served by the real server, with development sign-in, on its own database.
//     Build first (npm run build). The server runs with NODE_ENV=development because AUTH_MODE=dev refuses to
//     start in production; the session cookie is then gt_sid. It trusts X-Forwarded-For as it trusts the
//     platform ingress (TRUST_PROXY=true): each multi-user test sends one address of its own, so rate limits count
//     each test as its own venue (e2e/support/room.ts).
// A project's server starts only when that project runs (every project runs when no --project is given).
// A run ends only once its servers have exited: each gets SIGTERM and is waited for. The dev server runs as Vite
// itself, not through npm, so the signal reaches it: Vite closes and removes its lock file (node_modules/.vite/lock),
// and the next run, started at once, doesn't find another Vite dev process still exiting.

import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.GT_WEB_PORT ?? 5173);
const BASE_URL = `http://localhost:${PORT}`;
const HOSTED_PORT = Number(process.env.GT_HOSTED_PORT ?? 18181);
const HOSTED_URL = `http://localhost:${HOSTED_PORT}`;
const HOSTED_DATABASE_URL = process.env.GT_HOSTED_DATABASE_URL ?? "postgres://gt:gt@localhost:5432/gt_c1";
const WEB_DIST = fileURLToPath(new URL("../apps/web/dist", import.meta.url));
const WEB_DIR = fileURLToPath(new URL("../apps/web", import.meta.url));
/** Vite's command line, found from the web app as `npm run dev -w @gt/web` finds it. */
const VITE_BIN = join(
  dirname(createRequire(join(WEB_DIR, "package.json")).resolve("vite/package.json")),
  "bin/vite.js",
);

/** The projects named with --project on the command line; empty means every project. */
function requestedProjects(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--project" && i + 1 < argv.length) out.push(argv[(i += 1)]!);
    else if (arg.startsWith("--project=")) out.push(arg.slice("--project=".length));
  }
  return out;
}

const requested = requestedProjects(process.argv);
const runs = (project: string): boolean => requested.length === 0 || requested.includes(project);
const desktop = { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 };

/** Stop a server with SIGTERM and wait for it to exit; SIGKILL only if it hasn't within the timeout. */
const shutDown = (timeout: number) => ({ signal: "SIGTERM" as const, timeout });

const localServer = {
  // exec: the shell becomes Vite, so the signal and the wait are Vite's own.
  command: `exec "${process.execPath}" "${VITE_BIN}" --port ${PORT} --strictPort`,
  cwd: WEB_DIR,
  url: `${BASE_URL}/dev/local`,
  reuseExistingServer: !process.env.CI,
  timeout: 120_000,
  gracefulShutdown: shutDown(15_000),
  stdout: "ignore" as const,
  stderr: "pipe" as const,
};

const hostedServer = {
  command: [
    "if [ ! -f apps/server/dist/server.js ] || [ ! -f apps/web/dist/index.html ]; then",
    "echo 'The hosted project serves the production build: run npm run build first.' >&2; exit 1; fi;",
    "exec node apps/server/dist/server.js",
  ].join(" "),
  cwd: "..",
  url: `${HOSTED_URL}/readyz`,
  reuseExistingServer: !process.env.CI,
  timeout: 120_000,
  // The server closes realtime connections, flushes their documents, and closes its pool within 25 seconds.
  gracefulShutdown: shutDown(30_000),
  stdout: "ignore" as const,
  stderr: "pipe" as const,
  env: {
    NODE_ENV: "development",
    AUTH_MODE: "dev",
    HOST: "127.0.0.1",
    PORT: String(HOSTED_PORT),
    APP_ORIGIN: HOSTED_URL,
    DATABASE_URL: HOSTED_DATABASE_URL,
    DATABASE_SSL: "disable",
    // A throwaway secret unless one is given: sessions last as long as this server does.
    APP_SECRET: process.env.APP_SECRET ?? randomBytes(32).toString("base64"),
    WEB_DIST,
    TRUST_PROXY: "true",
    LOG_LEVEL: "warn",
  },
};

export default defineConfig({
  testDir: "tests",
  outputDir: "test-results",
  timeout: 180_000,
  expect: { timeout: 5_000 },
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]] : "list",
  use: {
    baseURL: BASE_URL,
    locale: "en-US",
    timezoneId: "UTC",
    acceptDownloads: true,
    trace: "off",
    // Every page of every device, when a test fails: the multi-user specs open several browser contexts.
    screenshot: "only-on-failure",
  },
  projects: [
    {
      // Single-device specs against the Vite dev server's in-memory /dev/local workshop. Name files *-local.spec.ts.
      name: "local",
      testMatch: /.*-local\.spec\.ts$/,
      use: desktop,
    },
    {
      // Specs against the production build on the real server. Name files hosted-*.spec.ts.
      name: "hosted",
      testMatch: /(^|[\\/])hosted-[^\\/]*\.spec\.ts$/,
      use: { ...desktop, baseURL: HOSTED_URL },
    },
  ],
  webServer: [...(runs("local") ? [localServer] : []), ...(runs("hosted") ? [hostedServer] : [])],
});
