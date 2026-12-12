// The app installs: Chromium reads the web app manifest without errors and finds nothing in the way of installing
// the app (asked through the DevTools protocol), every icon the manifest and the page name loads at the size it
// states, and the service worker keeps them all, so they show offline too.

import { expect, test } from "@playwright/test";

/** A PNG's width and height, from its header. */
function pngSize(body: Buffer): string | null {
  if (body.subarray(1, 4).toString("latin1") !== "PNG") return null;
  return `${body.readUInt32BE(16)}x${body.readUInt32BE(20)}`;
}

test("the app installs, and every icon it names loads at its size", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  const cdp = await page.context().newCDPSession(page);

  const manifest = await cdp.send("Page.getAppManifest");
  expect(manifest.errors).toEqual([]);
  expect((await cdp.send("Page.getInstallabilityErrors")).installabilityErrors).toEqual([]);
  const icons = (
    JSON.parse(manifest.data ?? "{}") as { icons?: Array<{ src: string; sizes: string; purpose: string }> }
  ).icons;
  expect(icons?.map((i) => [i.sizes, i.purpose])).toEqual([
    ["192x192", "any"],
    ["512x512", "any"],
    ["512x512", "maskable"],
  ]);

  const links = await page
    .locator('link[rel="icon"], link[rel="apple-touch-icon"]')
    .evaluateAll((list) =>
      list.map((l) => ({ rel: l.getAttribute("rel"), href: l.getAttribute("href"), sizes: l.getAttribute("sizes") })),
    );
  expect(links.map((l) => l.rel)).toEqual(["icon", "icon", "apple-touch-icon"]);

  const expected = new Map<string, string | null>([
    ...(icons ?? []).map((i): [string, string] => [i.src, i.sizes]),
    ...links.map((l): [string, string | null] => [
      l.href ?? "",
      l.sizes ?? (l.rel === "apple-touch-icon" ? "180x180" : null),
    ]),
  ]);
  for (const [src, size] of expected) {
    const res = await page.request.get(src);
    expect(res.status(), src).toBe(200);
    const body = await res.body();
    if (src.endsWith(".svg")) {
      expect(res.headers()["content-type"], src).toBe("image/svg+xml");
      expect(body.toString("utf8"), src).toContain("<svg");
    } else {
      expect(res.headers()["content-type"], src).toBe("image/png");
      expect(pngSize(body), src).toBe(size);
    }
  }

  const kept = await page.evaluate(async () => {
    const paths: string[] = [];
    for (const name of await caches.keys()) {
      for (const req of await (await caches.open(name)).keys()) paths.push(new URL(req.url).pathname);
    }
    return paths;
  });
  for (const src of expected.keys()) expect(kept, `the service worker keeps ${src}`).toContain(src);
});
