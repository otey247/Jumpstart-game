// The People page on a desktop and on a 320-pixel phone: nothing reaches past the card that shows it, and the page
// doesn't scroll sideways. Once with everyday values, and once with values as long as the workshop allows: a code
// label and a table name of 120 characters with no space to break a line at. Expired and revoked codes are hidden,
// then shown.

import type { Page } from "@playwright/test";
import { expect, test, type Room } from "../support/room.ts";
import { LONG_LABEL, LONG_PLAYER, LONG_TABLE, fits } from "../support/layout.ts";
import { openCompanion } from "../support/views.ts";

/** A workshop with a room code and a scribe code for its second table, and three revoked codes; People open on it. */
async function people(room: Room, second: string, label?: string): Promise<Page> {
  const { wid, tables, fac, facilitator } = await room.workshop(["Front desk", second]);
  await fac.createCode(wid, { kind: "room", ...(label ? { label } : {}) });
  await fac.createCode(wid, { kind: "scribe", tableId: tables[1]!.id, ...(label ? { label } : {}) });
  for (let i = 0; i < 3; i += 1) {
    const old = await fac.createCode(wid, { kind: "room", ...(label ? { label } : {}) });
    await fac.revokeCode(wid, old.id);
  }
  const page = (await room.signedIn("facilitator", facilitator)).page;
  await page.goto(`/w/${wid}/people`);
  await expect(page.locator(".code-row:not(.is-off) .code-kind", { hasText: "Scribe code" })).toContainText(
    `Scribe code · ${second}`,
  );
  await expect(page.locator(".code-more")).toHaveText("Show expired and revoked codes (3)");
  return page;
}

/** The page fits a 320-pixel phone, with the old codes hidden and then shown. */
async function fitsPhone(page: Page): Promise<void> {
  await page.setViewportSize({ width: 320, height: 640 });
  await fits(page, "People at 320");
  await page.click(".code-more");
  await expect(page.locator(".code-row.is-off")).toHaveCount(3);
  await fits(page, "People at 320 with the old codes shown");
}

test("People fits a 320-pixel phone", async ({ room }) => {
  const page = await people(room, "Billing");
  await fitsPhone(page);
});

test("People keeps a long code label and a long table name inside their cards, on a desktop and a phone", async ({
  room,
}) => {
  const page = await people(room, LONG_TABLE, LONG_LABEL);
  await expect(page.locator(".code-row:not(.is-off) .code-label")).toHaveText([LONG_LABEL, LONG_LABEL]);
  await test.step("on a desktop", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await fits(page, "People at 1440");
  });
  await test.step("on a 320-pixel phone", async () => {
    await fitsPhone(page);
  });
});

// The banner names who posted the message. A name can be as long as a table's, with no space to break a line at.
test("a message from someone with a long name stays inside the page, with the name under the message on a phone", async ({
  room,
}) => {
  const poster = room.person("max", LONG_PLAYER);
  const api = await room.staffApi(poster);
  const workshop = await api.createWorkshop(room.text("Northwind"), ["Front desk"]);
  const page = (await room.signedIn("facilitator", poster)).page;
  await page.goto(`/w/${workshop.id}/room`);
  await page.fill("#bc-text", "Back in the main room in five minutes");
  await page.click("#bc-post");
  await openCompanion(page, workshop.id, "log");
  await expect(page.locator("#banner .banner-by")).toHaveText(LONG_PLAYER);
  for (const width of [1440, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await fits(page, `the Log at ${width}`);
  }
  // On the phone the name takes lines of its own, and the message keeps the line it is on.
  const text = (await page.locator("#banner .banner-text").boundingBox())!;
  const by = (await page.locator("#banner .banner-by").boundingBox())!;
  expect(by.y, "the name starts under the message").toBeGreaterThanOrEqual(text.y + text.height - 1);
  expect(text.height, "the message is on one line").toBeLessThan(40);
});
