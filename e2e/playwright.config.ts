// End-to-end tests in Chromium. The companion steps run against the Vite dev server, whose /dev/local route opens
// an in-memory workshop with no server behind it. The dev server sends the production Content-Security-Policy.

import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.GT_WEB_PORT ?? 5173);
const BASE_URL = `http://localhost:${PORT}`;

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
  },
  projects: [
    {
      // Single-device specs against the Vite dev server's in-memory /dev/local workshop. Name files *-local.spec.ts.
      name: "local",
      testMatch: /.*-local\.spec\.ts$/,
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
    },
  ],
  webServer: {
    command: `npm run dev -w @gt/web -- --port ${PORT} --strictPort`,
    cwd: "..",
    url: `${BASE_URL}/dev/local`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    stdout: "ignore",
    stderr: "pipe",
  },
});
