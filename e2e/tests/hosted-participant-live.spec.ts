// A participant follows their table's Spotlight on a phone (390 by 844). When the scribe draws, the card comes into
// view above the tab bar without the participant scrolling, and its words are there for a screen reader: the card
// face itself is a picture, hidden from assistive technology.

import type { Page } from "@playwright/test";
import { expect, test, type Room } from "../support/room.ts";
import { openCompanion, openParticipant } from "../support/views.ts";

/** Where the card on the participant's stage sits against the window's top and the tab bar's top. */
const stageAgainstTheBar = (page: Page) =>
  page.evaluate(() => {
    const stage = document.querySelector(".pv-stage:not(.pv-stage--idle)");
    const bar = document.getElementById("pv-tabs");
    if (!stage || !bar) return null;
    const r = stage.getBoundingClientRect();
    return {
      top: Math.round(r.top),
      bottom: Math.round(r.bottom),
      barTop: Math.round(bar.getBoundingClientRect().top),
    };
  });

/** A scribe with the table's Spotlight open and its players set, and a participant's phone on Live. */
async function following(room: Room): Promise<{ scribe: Page; page: Page }> {
  const { wid, tables, fac } = await room.workshop(["Front desk"]);
  const front = tables[0]!;
  const scribeCode = await fac.createCode(wid, { kind: "scribe", tableId: front.id });
  const roomCode = await fac.createCode(wid, { kind: "room" });
  const scribe = (await room.joined("scribe", scribeCode.code, "Ana Scribe")).page;
  const phone = await room.joined("participant", roomCode.code, "Pat Participant", front.id, { phone: true });
  await openCompanion(scribe, wid, "spotlight");
  await scribe.fill("#sp-players", "Ana, Ben, Cy");
  await scribe.click('[data-act="sp-set-players"]');
  await expect(scribe.locator("#sp-draw")).toBeEnabled();
  await openParticipant(phone.page, wid, "live");
  await expect(phone.page.locator(".pv-stage--idle")).toContainText("Ana draws next.");
  return { scribe, page: phone.page };
}

/** The scribe draws; the phone shows the same card. */
async function draw(scribe: Page, page: Page): Promise<void> {
  await scribe.click("#sp-draw");
  const drawn = scribe.locator("#sp-stage [data-card]");
  await expect(drawn).not.toHaveAttribute("data-card", "back");
  await expect(page.locator(".pv-stage [data-card]")).toHaveAttribute(
    "data-card",
    (await drawn.getAttribute("data-card"))!,
  );
}

const inView = (at: Awaited<ReturnType<typeof stageAgainstTheBar>>): boolean =>
  !!at && at.top >= 0 && at.bottom <= at.barTop;

test("a card drawn while a participant follows Live comes into view, with its words for a screen reader", async ({
  room,
}) => {
  const { scribe, page } = await following(room);
  const scrolled = await page.evaluate(() => window.scrollY);
  await draw(scribe, page);

  await test.step("the card comes into view, whole, above the tab bar", async () => {
    await expect
      .poll(async () => inView(await stageAgainstTheBar(page)), {
        message: "the card sits between the window's top and the tab bar",
      })
      .toBe(true);
    expect(await page.evaluate(() => window.scrollY), "the page scrolled to it by itself").toBeGreaterThan(scrolled);
  });

  await test.step("its words are there for a screen reader, beside the picture of them", async () => {
    await expect(page.locator(".pv-stage")).toHaveAttribute("aria-hidden", "true");
    const words = (await page.locator("#pv-live-card").textContent()) ?? "";
    expect(words.length).toBeGreaterThan(20);
    expect(await page.locator("#main").ariaSnapshot()).toContain(words.slice(0, 20));
    await expect(page.locator("#sr-timer")).toContainText("Ana ");
  });
});

test("for someone who asks for less motion, the card is in view the moment it shows", async ({ room }) => {
  const { scribe, page } = await following(room);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await draw(scribe, page);
  expect(inView(await stageAgainstTheBar(page)), "in view at once, with no smooth scroll to wait for").toBe(true);
});
