// Long values on /dev/local: a table name and a player name as long as the workshop allows, written as one word with
// no space to break at. Every view keeps them inside the panel that shows them, and no page scrolls sideways, on a
// desktop and on a 320-pixel phone. Every test fails on a console error, an uncaught page error, a native dialog, or
// a request that leaves the page's own origin.

import { expect, test, type Page } from "@playwright/test";
import { LONG_PLAYER, LONG_TABLE, fits } from "../support/layout.ts";

const WID = "ws_dev_sample";
const BILLING = "t_dev_2";

// ---------------------------------------------------------------- problems: console errors, page errors, outside requests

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

// ---------------------------------------------------------------- helpers

/** Follow a link inside the app, as a click on one would, so the in-memory workshop stays. */
async function goInApp(page: Page, href: string): Promise<void> {
  await page.evaluate((h) => {
    const a = document.createElement("a");
    a.href = h;
    document.body.append(a);
    a.click();
    a.remove();
  }, href);
}

async function view(page: Page, name: string): Promise<void> {
  await page.click(`.tabs [data-view="${name}"]`);
  await page.waitForSelector(`#view-${name}:not([hidden])`);
}

/** A fresh sample workshop whose second table has the long name, and a long player name at both tables. */
async function openLong(page: Page): Promise<void> {
  await page.goto("/dev/local?role=facilitator&seed=sample&fresh=1&view=setup");
  await page.waitForSelector("#view-setup:not([hidden])");
  await page.fill(`#tn-${BILLING}`, LONG_TABLE);
  await page.locator(`#tn-${BILLING}`).blur();
  for (const input of await page.locator('[data-bind="table-players"]').all()) {
    await input.fill(`Ana, ${LONG_PLAYER}, Cy`);
    await input.blur();
  }
  await expect(page.locator(`#tn-${BILLING}`)).toHaveValue(LONG_TABLE);
}

// ---------------------------------------------------------------- tests

test("the Log keeps a long table name inside its picker and its latest notes, with Undo last beside it", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openLong(page);
  await view(page, "log");
  const pick = page.locator("#log-tables").getByRole("radio", { name: LONG_TABLE });
  // A button the panel beside it covers can't be clicked: the click waits for it no longer than a person would.
  await pick.click({ timeout: 5_000 });
  await expect(pick).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("#recent-h")).toHaveText(`${LONG_TABLE}: latest`);
  await expect(page.locator('[data-act="undo"]')).toBeVisible();
  await fits(page, "Log at 1440");
});

test("a scribe's Log keeps the long name of their one table inside its panel, on a desktop and a phone", async ({
  page,
}) => {
  const FRONT = "t_dev_1";
  const longFront = `Front${LONG_TABLE}`.slice(0, 120);
  await page.setViewportSize({ width: 1440, height: 900 });
  await openLong(page);
  await page.fill(`#tn-${FRONT}`, longFront);
  await page.locator(`#tn-${FRONT}`).blur();
  await expect(page.locator(`#tn-${FRONT}`)).toHaveValue(longFront);
  // The same workshop as the first table's scribe: with one table to write to, its name stands where the picker would.
  await goInApp(page, "/dev/local");
  await page.waitForSelector("#dev-form");
  await page.check('#dev-form input[name="role"][value="scribe"]');
  await page.check('#dev-form input[name="seed"][value="sample"]');
  await page.click('#dev-form button[type="submit"]');
  await view(page, "log");
  await expect(page.locator("#log-tables .log-table-name")).toHaveText(longFront);
  await fits(page, "a scribe's Log at 1440");
  await page.setViewportSize({ width: 320, height: 640 });
  await fits(page, "a scribe's Log at 320");
});

test("Spotlight keeps a long player name inside the turn panel, and a long table name inside its tally", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openLong(page);
  await view(page, "log");
  await page.locator("#log-tables").getByRole("radio", { name: LONG_TABLE }).focus();
  await page.keyboard.press("Space");
  await view(page, "spotlight");
  await expect(page.locator(".sp-next")).toContainText(LONG_PLAYER);
  await expect(page.locator(".sp-order li")).toHaveCount(3);
  await expect(page.locator("#tally-h + .muted")).toHaveText(LONG_TABLE);
  await fits(page, "Spotlight at 1440");
});

test("Setup, Board, Harvest and the control room keep long names inside their panels", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openLong(page);
  await fits(page, "Setup at 1440");
  for (const name of ["board", "harvest"]) {
    await view(page, name);
    await fits(page, `${name} at 1440`);
  }
  await goInApp(page, `/w/${WID}/room`);
  await page.waitForSelector("#rc-face");
  await expect(page.locator(`.rtile[data-table="${BILLING}"]`)).toContainText(LONG_TABLE);
  await fits(page, "the control room at 1440");
});

test("every view fits a 320-pixel phone, long names and all", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await openLong(page);
  await fits(page, "Setup at 320");
  await view(page, "log");
  await page.locator("#log-tables").getByRole("radio", { name: LONG_TABLE }).click({ timeout: 5_000 });
  await fits(page, "Log at 320");
  for (const name of ["spotlight", "board", "harvest"]) {
    await view(page, name);
    await fits(page, `${name} at 320`);
  }
  await goInApp(page, `/w/${WID}/room`);
  await page.waitForSelector("#rc-face");
  await fits(page, "the control room at 320");
});
