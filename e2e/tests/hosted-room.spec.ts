// The multi-user specs' own checks (support/room.ts), each shown finding what it looks for. Most of what the specs
// prove is that something never happens: a frame never carried a note, a device never kept it, no page logged an
// error. A check that could not find the thing would pass those specs whatever the product did.

import { expect, test } from "../support/room.ts";
import { boardNote, logNote, openCompanion } from "../support/views.ts";

test("a device's console errors, page errors, dialogs, and failed or other-origin requests are caught, its service worker's too", async ({
  room,
}) => {
  const d = await room.device("device");
  const page = d.page;
  const marker = room.text("Shown on purpose");
  // The same server under another name: another origin to the page.
  const elsewhere = room.origin.replace("localhost", "127.0.0.1");
  await page.goto("/join");
  await expect(page.locator("#join-code")).toBeFocused();
  const worker = d.context.serviceWorkers()[0] ?? (await d.context.waitForEvent("serviceworker"));
  // Installed: the service worker has kept the files the page opens offline with, and fetches nothing more.
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  expect(d.problems(), "the join page loads cleanly").toEqual([]);

  await page.route("**/e2e-refused", (r) => r.abort("failed"));
  await page.evaluate((m) => console.error(m), marker);
  await page.evaluate((m) => {
    setTimeout(() => {
      throw new Error(m);
    });
  }, marker);
  await page.evaluate((m) => alert(m), marker);
  await page.evaluate(() => fetch("/e2e-refused").catch(() => undefined));
  await worker.evaluate((m) => console.error(m), marker);
  await d.setOffline(true);
  await worker.evaluate(() => fetch("/readyz?from=worker").catch(() => undefined));
  await d.setOffline(false);
  await page.goto(`${elsewhere}/readyz`);
  await expect
    .poll(() => d.problems())
    .toEqual(
      expect.arrayContaining([
        expect.stringMatching(new RegExp(`^device console: ${marker}`)),
        `device pageerror: ${marker}`,
        "device unexpected native dialog: alert",
        `device failed request: ${room.origin}/e2e-refused net::ERR_FAILED`,
        `device (service worker) console: ${marker}`,
        `device (service worker) failed request: ${room.origin}/readyz?from=worker net::ERR_INTERNET_DISCONNECTED`,
        `device request: ${elsewhere}/readyz`,
      ]),
    );
  d.allow(
    new RegExp(marker),
    /unexpected native dialog: alert$/,
    /\/e2e-refused/,
    /\/readyz\?from=worker/,
    /request: http:\/\/127\.0\.0\.1:/,
  );
  expect(d.problems(), "a device can expect them").toEqual([]);
});

test("a text is found in a device's frames and storage when it is there, and only then", async ({ room }) => {
  const { wid, facilitator } = await room.workshop(["Front desk"]);
  const laptop = await room.signedIn("laptop", facilitator);
  const tablet = await room.signedIn("tablet", facilitator);
  await openCompanion(laptop.page, wid, "log");
  await openCompanion(tablet.page, wid, "board");
  const note = room.text("Refunds wait for the regional manager");
  const never = room.text("Never written anywhere");

  await test.step("frames", async () => {
    await logNote(laptop.page, { text: note, card: "W1" });
    await expect(boardNote(tablet.page, note)).toBeVisible();
    expect(laptop.sent(note), "the laptop sent it").toBe(true);
    expect(tablet.received(note), "the tablet received it").toBe(true);
    expect(tablet.sent(note), "the tablet only received it").toBe(false);
    for (const d of [laptop, tablet]) {
      expect(d.received(never), `${d.label} received no such text`).toBe(false);
      expect(d.sent(never), `${d.label} sent no such text`).toBe(false);
    }
  });

  await test.step("storage: IndexedDB, localStorage, sessionStorage, and Cache Storage", async () => {
    await expect.poll(() => laptop.stores(note), "the laptop keeps its workshop in IndexedDB").toBe(true);
    expect(await laptop.stores(never)).toBe(false);
    const page = laptop.page;
    for (const where of ["localStorage", "sessionStorage", "caches"] as const) {
      const kept = room.text(`Kept in ${where}`);
      await page.evaluate(
        async ({ where, kept }) => {
          if (where === "caches") await (await caches.open("e2e-check")).put("/e2e-check", new Response(kept));
          else window[where].setItem("e2e-check", kept);
        },
        { where, kept },
      );
      expect(await laptop.stores(kept), where).toBe(true);
      await page.evaluate(async (where) => {
        if (where === "caches") await caches.delete("e2e-check");
        else window[where].removeItem("e2e-check");
      }, where);
      expect(await laptop.stores(kept), `${where}, once removed`).toBe(false);
    }
  });
});
