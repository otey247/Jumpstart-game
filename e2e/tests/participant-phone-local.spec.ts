// The participant view on small and turning phones, on /dev/local: a control reached from the keyboard is never
// hidden under the tab bar (360 by 740, a touch screen, the tab bar giving way to the on-screen keyboard), and the
// Challenge card fits the screen again when the phone turns from landscape to portrait. Every test fails on a
// console error, an uncaught page error, a native dialog, or a request that leaves the page's own origin.

import { expect, test, type Page } from "@playwright/test";

let problems: string[] = [];

test.beforeEach(async ({ page, baseURL }) => {
  problems = [];
  const origin = new URL(baseURL ?? "http://localhost:5173").origin;
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(`console: ${m.text()}`);
  });
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
  page.on("dialog", (d) => {
    problems.push(`unexpected native dialog: ${d.type()}`);
    void d.dismiss();
  });
  page.on("request", (r) => {
    const url = r.url();
    if (!/^(data|blob|about):/.test(url) && new URL(url).origin !== origin) problems.push(`request: ${url}`);
  });
  page.on("requestfailed", (r) => problems.push(`failed request: ${r.url()}`));
});

test.afterEach(() => {
  expect(problems, "console errors, page errors, and requests to other origins").toEqual([]);
});

async function openParticipant(page: Page): Promise<void> {
  await page.goto("/dev/local?role=participant&seed=sample&fresh=1&view=p");
  await page.waitForSelector("#pv-challenge:not([hidden])");
}

/** How far the page reaches past the window's right edge. */
const sideways = (page: Page) =>
  page.evaluate(() => {
    const se = document.scrollingElement;
    return se ? se.scrollWidth - se.clientWidth : 0;
  });

/**
 * Where the focused control sits against the tab bar: the part of it above the bar, and its whole height. A radio
 * button counts by its label. Null once focus has left the page's main column.
 */
const focusedAgainstTheBar = (page: Page) =>
  page.evaluate(() => {
    const a = document.activeElement;
    if (!(a instanceof HTMLElement) || !a.closest(".pv-main")) return null;
    const el = a.matches('input[type="radio"]') ? (a.closest("label") ?? a) : a;
    const box = el.getBoundingClientRect();
    const bar = document.getElementById("pv-tabs");
    const barTop =
      bar && getComputedStyle(bar).display !== "none" ? bar.getBoundingClientRect().top : window.innerHeight;
    return {
      name: a.id || `${a.tagName.toLowerCase()}[value=${a.getAttribute("value") ?? ""}]`,
      shown: Math.max(0, Math.min(box.bottom, barTop) - Math.max(box.top, 0)),
      height: box.height,
      textField: a.matches("textarea"),
    };
  });

test.describe("a 360 by 740 phone with a touch screen", () => {
  test.use({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true });

  test("every control on Ask reached from the keyboard shows above the tab bar", async ({ page }) => {
    await openParticipant(page);
    await page.click("#pv-tab-ask");
    await expect(page.locator("#pv-ask-h")).toBeFocused();
    const seen: string[] = [];
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press("Tab");
      const at = await focusedAgainstTheBar(page);
      if (!at) break;
      seen.push(at.name);
      if (at.textField) {
        // Typing: the tab bar gives the room to the keyboard, and the box shows where the caret is.
        await expect(page.locator("#pv-tabs")).toBeHidden();
        expect(at.shown, `${at.name} shows`).toBeGreaterThan(0);
      } else expect(at.shown, `${at.name} shows whole, clear of the tab bar`).toBeGreaterThanOrEqual(at.height - 0.5);
    }
    expect(seen).toEqual(expect.arrayContaining(["ask-text", "ask-send"]));
    // Away from the box, the tabs come back.
    await page.locator("#pv-ask-h").focus();
    await expect(page.locator("#pv-tabs")).toBeVisible();
  });
});

test.describe("a phone turned from landscape to portrait", () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });

  test("the Challenge card fits the screen again", async ({ page }) => {
    await openParticipant(page);
    await expect(page.locator("#pv-card .cardzoom")).toBeVisible();
    expect(await sideways(page), "landscape: no sideways scrolling").toBeLessThanOrEqual(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect
      .poll(async () => (await page.locator("#pv-card .cardzoom").boundingBox())?.width ?? Infinity)
      .toBeLessThanOrEqual(390 - 28 + 0.5);
    expect(await sideways(page), "portrait: no sideways scrolling").toBeLessThanOrEqual(0);
  });
});
