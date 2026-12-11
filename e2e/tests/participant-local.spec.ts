// The participant view on /dev/local, on a phone (390 by 844): the four tabs with the room clock and the banner,
// Ask with its confirmation and its limit, changing and picking a table, the redirect from a companion address,
// and Live following the table's Spotlight. No page scrolls sideways and every control is at least 44 pixels
// each way. Every test fails on a console error, an uncaught page error, a native dialog, or a request that
// leaves the page's own origin.

import { expect, test, type Page } from "@playwright/test";

const WID = "ws_dev_sample";
const TABS = ["challenge", "live", "board", "ask"] as const;

test.use({ viewport: { width: 390, height: 844 } });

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

/** Open a fresh sample workshop as a participant at the first table (or at none). */
async function openParticipant(page: Page, { table = true } = {}): Promise<void> {
  await page.goto(`/dev/local?role=participant&seed=sample&fresh=1&view=p${table ? "" : "&table=none"}`);
  await page.waitForSelector(table ? "#pv-challenge:not([hidden])" : "#pv-pick:not([hidden])");
}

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

async function showTab(page: Page, tab: (typeof TABS)[number]): Promise<void> {
  await page.click(`#pv-tab-${tab}`);
  await page.waitForSelector(`#pv-${tab}:not([hidden])`);
  await expect(page.locator(`#pv-tab-${tab}`)).toHaveAttribute("aria-current", "page");
}

/** How far the page reaches past the window's right edge. */
const sideways = (page: Page) =>
  page.evaluate(() => {
    const se = document.scrollingElement;
    return se ? se.scrollWidth - se.clientWidth : 0;
  });

/**
 * Controls smaller than 44 by 44 pixels, or reaching past the window's edges. A radio button or checkbox counts
 * by its label, which takes the tap.
 */
const badTargets = (page: Page) =>
  page.evaluate(() => {
    const out: string[] = [];
    const vw = document.documentElement.clientWidth;
    const seen = new Set<Element>();
    const controls = document.querySelectorAll<HTMLElement>(
      'button, a[href], input, select, textarea, [role="radio"], [tabindex="0"]',
    );
    for (const el of controls) {
      if (el.closest("[hidden], .sr-only") || el.matches("a.skip")) continue;
      const target = el.matches('input[type="radio"], input[type="checkbox"]') ? (el.closest("label") ?? el) : el;
      if (seen.has(target)) continue;
      seen.add(target);
      const r = target.getBoundingClientRect();
      if (!r.width && !r.height) continue;
      const name = `${target.tagName.toLowerCase()}${target.id ? `#${target.id}` : ""} "${(target.getAttribute("aria-label") || target.textContent || "").trim().slice(0, 30)}"`;
      if (r.width < 43.5 || r.height < 43.5) out.push(`${name} is ${Math.round(r.width)} by ${Math.round(r.height)}`);
      if (r.left < -0.5 || r.right > vw + 0.5)
        out.push(`${name} spans ${Math.round(r.left)} to ${Math.round(r.right)}`);
    }
    return out;
  });

async function fitsThePhone(page: Page, where: string): Promise<void> {
  expect(await sideways(page), `${where}: no sideways scrolling`).toBeLessThanOrEqual(0);
  expect(await badTargets(page), `${where}: every control at least 44 pixels, on screen`).toEqual([]);
}

// ---------------------------------------------------------------- the four tabs

test("a participant's phone: four tabs, each with the room clock, no sideways scrolling, and large targets", async ({
  page,
}) => {
  await openParticipant(page);
  await expect(page).toHaveTitle("Your view · Ground Truth");
  await expect(page).toHaveURL(new RegExp(`/w/${WID}/p\\?tab=challenge$`));

  await test.step("the top: the workshop, your table, and the room clock", async () => {
    await expect(page.locator(".pv-client")).toContainText("Northwind Health");
    await expect(page.locator(".pv-table b")).toHaveText("Front desk");
    await expect(page.locator("#pv-change")).toHaveText("Change table");
    await expect(page.locator("#pv-clock")).toHaveAttribute("data-state", "idle");
    await expect(page.locator("#pv-clock-time")).toHaveText("25:00");
    await expect(page.locator("#pv-clock-phase")).toHaveText("Not started");
    await expect(page.locator("#banner")).toBeHidden();
    await expect(page.locator("#pv-tabs button")).toHaveText(["Challenge", "Live", "Board", "Ask"]);
  });

  await test.step("Challenge: the card, front and back", async () => {
    await expect(page.locator("#pv-tab-challenge")).toHaveAttribute("aria-current", "page");
    await expect(page.locator('[data-side="front"]')).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("#pv-card")).toBeVisible();
    await expect(page.locator("#pv-card-text")).toContainText("a referral waits about a week");
    await fitsThePhone(page, "Challenge");
    await page.click('[data-side="back"]');
    await expect(page.locator('[data-side="back"]')).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("#pv-card-text")).toContainText("sorting referrals as they arrive");
    await fitsThePhone(page, "Challenge, the back");
  });

  await test.step("Live: no card on the stage yet", async () => {
    await showTab(page, "live");
    await expect(page.locator("#pv-live-h")).toBeFocused();
    await expect(page).toHaveURL(new RegExp(`/w/${WID}/p\\?tab=live$`));
    await expect(page.locator("#pv-live-h")).toHaveText("Spotlight at Front desk");
    await expect(page.locator(".pv-calm-t")).toHaveText("No card on the stage right now.");
    await expect(page.locator(".pv-calm-s")).toHaveText("Ana draws next.");
    await expect(page.locator("#pv-sp-timer")).toHaveCount(0);
    await fitsThePhone(page, "Live");
  });

  await test.step("Board: this session's notes by lens, never a confidential one", async () => {
    await showTab(page, "board");
    await expect(page.locator("#pv-board-h")).toBeFocused();
    await expect(page.locator("#pv-board-table")).toHaveValue("mine");
    await expect(page.locator("#pv-board")).toContainText("Referrals arrive by fax");
    await expect(page.locator("#pv-board")).not.toContainText("Claims are checked by hand");
    await expect(page.locator("#pv-board")).not.toContainText("Two schedulers are covering a vacant role");
    await fitsThePhone(page, "Board");
    await page.selectOption("#pv-board-table", "all");
    await expect(page.locator("#pv-board")).toContainText("Claims are checked by hand");
    await expect(page.locator("#pv-board")).not.toContainText("One payer rejects about a third");
    await fitsThePhone(page, "Board, all tables");
  });

  await test.step("Ask: a question, an idea, and what happens to each", async () => {
    await showTab(page, "ask");
    await expect(page.locator("#pv-ask-h")).toBeFocused();
    await expect(page.locator("#ask-send")).toHaveText("Send to Front desk");
    await fitsThePhone(page, "Ask");
    await page.click("#ask-send");
    await expect(page.locator("#ask-error")).toHaveText("Type your question first.");
    await expect(page.locator("#ask-text")).toBeFocused();
    await page.fill("#ask-text", "Who signs off on new referral sources?");
    await expect(page.locator("#ask-error")).toHaveText("");
    await page.click("#ask-send");
    await expect(page.locator("#ask-sent")).toHaveText("Sent to Front desk. Its scribe sees it now.");
    await expect(page.locator("#ask-text")).toHaveValue("");
    await expect(page.locator("#ask-sent")).toBeInViewport();
    await page.locator(".pv-kind", { hasText: "For the parking lot" }).click();
    await expect(page.locator('input[name="ask-kind"][value="parked"]')).toBeChecked();
    await expect(page.locator('label[for="ask-text"]')).toHaveText("Your idea");
    await page.click("#ask-send");
    await expect(page.locator("#ask-error")).toHaveText("Type your idea first.");
    await page.fill("#ask-text", "A shared inbox for the clinics' faxes.");
    await page.click("#ask-send");
    await expect(page.locator("#ask-sent")).toHaveText("Sent to Front desk. Its scribe sees it now.");
    await fitsThePhone(page, "Ask, sent");
  });

  await test.step("your account: who you are, and leaving the workshop", async () => {
    await page.click("#acct-btn");
    await expect(page.locator("#acct-panel")).toBeVisible();
    await expect(page.locator("#acct-btn")).toHaveAttribute("aria-label", "You: Participant, Participant");
    await expect(page.locator("#acct-panel .acct-role")).toHaveText("Participant · Front desk");
    await expect(page.locator('#acct-panel [data-act="sign-out"]')).toHaveText("Leave the workshop");
    await fitsThePhone(page, "account");
    await page.keyboard.press("Escape");
    await expect(page.locator("#acct-panel")).toBeHidden();
    await expect(page.locator("#acct-btn")).toBeFocused();
  });

  await test.step("the tabs come back in the address and the bar stays at the bottom", async () => {
    await showTab(page, "challenge");
    const bar = await page.locator("#pv-tabs").boundingBox();
    expect(bar, "the tab bar is on screen").not.toBeNull();
    expect(Math.round((bar?.y ?? 0) + (bar?.height ?? 0)), "the tab bar sits at the bottom").toBe(844);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    const after = await page.locator("#pv-tabs").boundingBox();
    expect(Math.round((after?.y ?? 0) + (after?.height ?? 0)), "and stays there").toBe(844);
  });
});

// ---------------------------------------------------------------- tables

test("changing table, picking one first, and sending too many questions", async ({ page }) => {
  await test.step("change table: questions and Live go to the new one", async () => {
    await openParticipant(page);
    await page.click("#pv-change");
    await expect(page.locator("#pick-h")).toBeFocused();
    await expect(page.locator("#pick-h")).toHaveText("Change your table");
    await expect(page.locator("[data-pick] .pv-choice-t")).toHaveText(["Front desk", "Billing", "Care team"]);
    await expect(page.locator('[data-pick="t_dev_1"]')).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator('[data-pick="t_dev_1"]')).toContainText("Your table now");
    await fitsThePhone(page, "change table");
    await page.click("#pick-cancel");
    await expect(page.locator("#pv-change")).toBeFocused();
    await page.click("#pv-change");
    await page.click('[data-pick="t_dev_2"]');
    await expect(page.locator(".pv-table b")).toHaveText("Billing");
    await expect(page.locator("#sr-status")).toHaveText("You're at Billing.");
    await showTab(page, "ask");
    await expect(page.locator("#ask-send")).toHaveText("Send to Billing");
    await showTab(page, "live");
    await expect(page.locator("#pv-live-h")).toHaveText("Spotlight at Billing");
  });

  await test.step("ten questions a minute, then a plain request to wait", async () => {
    await showTab(page, "ask");
    for (let i = 1; i <= 10; i++) {
      await page.fill("#ask-text", `Question number ${i} about claims.`);
      await page.click("#ask-send");
      await expect(page.locator("#ask-sent")).toHaveText("Sent to Billing. Its scribe sees it now.");
    }
    await page.fill("#ask-text", "One question too many.");
    await page.click("#ask-send");
    await expect(page.locator("#ask-error")).toHaveText(
      "You've sent a lot in the last minute. Wait a minute and try again.",
    );
    await expect(page.locator("#ask-text"), "the question waits in the box").toHaveValue("One question too many.");
    await expect(page.locator("#ask-sent")).toHaveText("");
  });

  await test.step("a participant without a table picks one before anything else", async () => {
    await openParticipant(page, { table: false });
    await expect(page.locator("#pick-h")).toHaveText("Which table are you at?");
    await expect(page.locator(".pv-table")).toHaveText("No table yet");
    await expect(page.locator("#pick-cancel")).toHaveCount(0);
    for (const tab of TABS) await expect(page.locator(`#pv-tab-${tab}`)).toBeDisabled();
    await fitsThePhone(page, "pick a table");
    await page.click('[data-pick="t_dev_3"]');
    await page.waitForSelector("#pv-challenge:not([hidden])");
    await expect(page.locator(".pv-table b")).toHaveText("Care team");
    for (const tab of TABS) await expect(page.locator(`#pv-tab-${tab}`)).toBeEnabled();
    await expect(page.locator("#pv-challenge-h")).toBeFocused();
  });
});

// ---------------------------------------------------------------- the companion address, and Live

test("a companion address opens the participant view in its place, and Live follows the table's Spotlight", async ({
  page,
}) => {
  await test.step("a scribe draws a card at the first table", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/dev/local?role=scribe&seed=sample&fresh=1&view=spotlight");
    await page.waitForSelector("#view-spotlight:not([hidden])");
    await page.evaluate(() =>
      (window as unknown as { groundTruth: { stackSpotlight(k: string[]): string[] } }).groundTruth.stackSpotlight([
        "F2",
      ]),
    );
    await page.click("#sp-draw");
    await expect(page.locator("#sp-text")).toBeVisible();
  });

  await test.step("the participant's companion address is replaced by their own view", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await goInApp(page, "/dev/local");
    await page.waitForSelector("#dev-form");
    await page.check('#dev-form input[name="role"][value="participant"]');
    await page.check('#dev-form input[name="seed"][value="sample"]');
    const before = await page.evaluate(() => history.length);
    await page.click('#dev-form button[type="submit"]');
    await page.waitForSelector("#pv-challenge:not([hidden])");
    await expect(page).toHaveURL(new RegExp(`/w/${WID}/p\\?tab=challenge$`));
    expect(
      await page.evaluate(() => history.length),
      "one address for the whole step: the view, not the companion",
    ).toBe(before + 1);
    await goInApp(page, `/w/${WID}/board`);
    await expect(page).toHaveURL(new RegExp(`/w/${WID}/p\\?tab=challenge$`));
    await expect(page.locator("#view-board")).toHaveCount(0);
  });

  await test.step("Live: the card on the stage, whose turn, and the turn's timer", async () => {
    await showTab(page, "live");
    await expect(page.locator("#pv-who")).toHaveText("Ana's turn");
    await expect(page.locator(".pv-stage:not(.pv-stage--idle)")).toBeVisible();
    await expect(page.locator("#pv-sp-timer")).toHaveAttribute("data-state", "running");
    await expect(page.locator("#pv-sp-phase")).toHaveText(/^(Read|Answer)$/);
    await expect(page.locator('.pv-steps [aria-current="step"]')).toHaveText(/^(Read|Answer)$/);
    const time = page.locator("#pv-sp-time");
    await expect(time).toHaveText(/^\d+:\d\d$/);
    const first = await time.textContent();
    await expect.poll(() => time.textContent(), { timeout: 3_000 }).not.toBe(first);
    await expect(page.locator("#pv-sp-timer")).toBeInViewport();
    await expect(page.locator(".pv-left")).toHaveText(/cards? left in the deck$/);
    await fitsThePhone(page, "Live, with a card");
  });
});
