// A phone's first visit, through the join page, on the venue's network: the service worker keeps every file of
// the app as it installs, and nothing the page has just loaded is downloaded a second time. Counted on the far side
// of the connection, by a proxy in front of the server, because a file the browser's cache answered never gets
// there.

import { expect, test } from "@playwright/test";
import { countingProxy, type CountingProxy } from "../support/proxy.ts";

let proxy: CountingProxy;

test.beforeEach(async ({ baseURL }) => {
  proxy = await countingProxy(baseURL ?? "http://localhost:18181");
});

test.afterEach(async () => {
  await proxy.close();
});

test("a first visit downloads each file once, the service worker's included", async ({ browser }) => {
  const context = await browser.newContext({
    baseURL: proxy.origin,
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const problems: string[] = [];
  context.on("console", (m) => {
    if (m.type() === "error") problems.push(m.text());
  });
  try {
    const page = await context.newPage();
    await page.goto("/join");
    await expect(page.getByRole("heading", { level: 1, name: "Join a workshop" })).toBeVisible();
    // The worker is active once everything it keeps is in its cache.
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
    const kept = await page.evaluate(async () => {
      const paths: string[] = [];
      for (const name of await caches.keys()) {
        for (const req of await (await caches.open(name)).keys()) paths.push(new URL(req.url).pathname);
      }
      return paths;
    });

    const downloads = new Map<string, number>();
    for (const hit of proxy.hits) {
      if (hit.status === 200 && hit.bytes > 0) downloads.set(hit.path, (downloads.get(hit.path) ?? 0) + 1);
    }
    // The server may hold compressed copies of these files; the worker keeps the files, never a copy by name.
    expect(
      kept.filter((p) => /\.(?:br|gz)$/i.test(p)),
      "compressed copies among the kept files",
    ).toEqual([]);
    const hashed = kept.filter((p) => p.startsWith("/assets/"));
    expect(hashed.length, "the worker keeps every page's code").toBeGreaterThan(20);
    // Every kept file reached the device, and each file named for its content crossed the wire once: the worker
    // took the ones the join page had loaded from the browser's cache.
    for (const path of kept) expect(downloads.get(path) ?? 0, `${path} was downloaded`).toBeGreaterThan(0);
    const twice = hashed.filter((p) => (downloads.get(p) ?? 0) > 1);
    expect(twice, "files named for their content, downloaded more than once").toEqual([]);
    // A font keeps its name from build to build, so the worker asks the server about the copy the page loaded, and
    // the server answers that it still holds (304) without sending it again.
    const fonts = kept.filter((p) => p.startsWith("/fonts/"));
    expect(fonts.length).toBeGreaterThan(0);
    expect(
      fonts.filter((p) => (downloads.get(p) ?? 0) > 1),
      "fonts downloaded more than once",
    ).toEqual([]);
    const loadedByThePage = fonts.filter((p) => proxy.hits.filter((h) => h.path === p).length > 1);
    expect(loadedByThePage.length, "the join page shows text in the app's font").toBeGreaterThan(0);
    for (const path of loadedByThePage) {
      const answers = proxy.hits.filter((h) => h.path === path).map((h) => h.status);
      expect(answers, `${path}: one download, then "not modified"`).toEqual([200, 304]);
    }
    expect(problems, "console errors").toEqual([]);
  } finally {
    await context.close();
  }
});
