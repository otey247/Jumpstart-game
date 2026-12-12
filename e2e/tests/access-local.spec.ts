// What a keyboard and a screen reader get on /dev/local: the whole focus ring on a control that is also selected,
// shortcut hints that stay out of a control's name and off a touch phone, a card back that is not read out as
// text, and a status line that says the notes stay on this device at every width. Every test fails on a console
// error, an uncaught page error, a native dialog, or a request that leaves the page's own origin.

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

// ---------------------------------------------------------------- helpers

async function open(page: Page, role: "facilitator" | "scribe", view: string): Promise<void> {
  await page.goto(`/dev/local?role=${role}&seed=sample&fresh=1&view=${view}`);
  await page.waitForSelector(view === "room" ? "#rtiles" : `#view-${view}:not([hidden])`);
}

async function show(page: Page, view: string): Promise<void> {
  await page.click(`.tabs [data-view="${view}"]`);
  await page.waitForSelector(`#view-${view}:not([hidden])`);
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

/** Press Tab (or Shift+Tab) until the focus is on a control that matches. */
async function tabTo(page: Page, selector: string, back = false): Promise<void> {
  const hit = (): Promise<boolean> => page.evaluate((sel) => !!document.activeElement?.matches(sel), selector);
  for (let i = 0; i < 150; i++) {
    if (await hit()) return;
    await page.keyboard.press(back ? "Shift+Tab" : "Tab");
  }
  throw new Error(`Tab never reached ${selector}`);
}

/** The focus ring's two parts: the Light Blue outline, and the thin Dark Blue ring that shows on light surfaces. */
const INK_RING = /rgb\(18, 26, 56\) 0px 0px 0px 2px(?! inset)/;
const LIGHT_OUTLINE = "rgb(29, 184, 242) solid 3px";

const focusRing = (page: Page) =>
  page.evaluate(() => {
    const el = document.activeElement as HTMLElement;
    const cs = getComputedStyle(el);
    return {
      seen: el.matches(":focus-visible"),
      shadow: cs.boxShadow,
      outline: `${cs.outlineColor} ${cs.outlineStyle} ${cs.outlineWidth}`,
    };
  });

async function expectWholeRing(page: Page, what: string): Promise<void> {
  const ring = await focusRing(page);
  expect(ring.seen, `${what}: focused from the keyboard`).toBe(true);
  expect(ring.outline, `${what}: the Light Blue outline`).toBe(LIGHT_OUTLINE);
  expect(ring.shadow, `${what}: the Dark Blue ring around it, not only the selection's inner border`).toMatch(INK_RING);
}

/**
 * Every control on screen that is selected, pressed or current, focused in turn as the keyboard would: the ones
 * whose focus ring lacks the Dark Blue ring, named by tag, classes and state.
 */
const selectedWithoutRing = (page: Page) =>
  page.evaluate(() => {
    const out: string[] = [];
    const before = document.activeElement as HTMLElement | null;
    const selected =
      '[aria-checked="true"], [aria-pressed="true"], [aria-selected="true"], [aria-current]:not([aria-current="false"])';
    for (const el of document.querySelectorAll<HTMLElement>(selected)) {
      if (!el.matches("button, a[href], [tabindex]") || el.matches(":disabled")) continue;
      if (el.closest("[hidden], dialog:not([open])") || !el.getClientRects().length) continue;
      el.focus({ preventScroll: true });
      if (document.activeElement !== el || !el.matches(":focus-visible")) continue;
      const shadow = getComputedStyle(el).boxShadow;
      if (!/rgb\(18, 26, 56\) 0px 0px 0px 2px(?! inset)/.test(shadow))
        out.push(`${el.tagName.toLowerCase()}.${[...el.classList].join(".")} (${shadow})`);
    }
    before?.focus({ preventScroll: true });
    return out;
  });

// ---------------------------------------------------------------- the focus ring on a selected control

test("a selected control keeps the whole focus ring when the keyboard reaches it", async ({ page }) => {
  await test.step("Setup: the session deck in use", async () => {
    await open(page, "facilitator", "setup");
    await tabTo(page, '.deck[aria-checked="true"]');
    await expectWholeRing(page, "the selected session deck");
    expect(await selectedWithoutRing(page), "Setup").toEqual([]);
  });

  await test.step("Log: the lens, the action card, and the view's tab", async () => {
    await show(page, "log");
    await page.locator("#main").focus();
    await tabTo(page, '.lens-btn[aria-checked="true"]');
    await expectWholeRing(page, "the selected lens");
    await tabTo(page, '.act-btn[data-id="park-it"]');
    await page.keyboard.press("Enter");
    await expect(page.locator('.act-btn[data-id="park-it"]')).toHaveAttribute("aria-pressed", "true");
    await tabTo(page, '.act-btn[aria-pressed="true"]', true);
    await expectWholeRing(page, "the selected action card");
    await tabTo(page, '.tab[aria-current="page"]', true);
    await expectWholeRing(page, "the open view's tab");
    expect(await selectedWithoutRing(page), "Log").toEqual([]);
  });

  await test.step("every other view, the control room, and the participant's phone view", async () => {
    for (const view of ["spotlight", "board", "harvest"]) {
      await show(page, view);
      await page.keyboard.press("Tab");
      expect(await selectedWithoutRing(page), view).toEqual([]);
    }
    await goInApp(page, "/w/ws_dev_sample/room");
    await page.waitForSelector("#rtiles");
    await tabTo(page, '.tab-link[aria-current="page"]');
    await expectWholeRing(page, "the control room's own tab");
    expect(await selectedWithoutRing(page), "control room").toEqual([]);
    await page.goto("/dev/local?role=participant&seed=sample&fresh=1&view=p");
    await page.waitForSelector("#pv-challenge:not([hidden])");
    await page.keyboard.press("Tab");
    expect(await selectedWithoutRing(page), "participant view").toEqual([]);
  });
});

// ---------------------------------------------------------------- shortcut hints

test("a shortcut hint is not part of its control's name", async ({ page }) => {
  /** Hints inside controls that a screen reader would read as part of the name, or whose control names no shortcut. */
  const spokenHints = () =>
    page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("button kbd, [role] kbd, a kbd")]
        .filter((k) => !k.closest("[hidden], dialog:not([open])"))
        .filter(
          (k) =>
            k.getAttribute("aria-hidden") !== "true" ||
            !k.closest("button, a, [role]")?.hasAttribute("aria-keyshortcuts"),
        )
        .map((k) => `${k.closest("button, a, [role]")?.id || k.closest("button, a, [role]")?.textContent?.trim()}`),
    );

  await test.step("the Log: Save, Clear, and the outcomes", async () => {
    await open(page, "scribe", "log");
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeVisible();
    await expect(page.locator("#f-save")).toHaveAttribute("aria-keyshortcuts", "Enter");
    await expect(page.locator("#f-save kbd"), "the hint still shows beside a keyboard").toBeVisible();
    await page.fill("#card-q", "W1");
    await page.press("#card-q", "Enter");
    await expect(page.getByRole("button", { name: "Clear", exact: true })).toBeVisible();
    const outcomes = await page.locator("#f-outcome [role=radio]").evaluateAll((els) =>
      els.map((el) => ({
        text: [...el.childNodes]
          .filter((n) => n.nodeType === Node.TEXT_NODE)
          .map((n) => n.textContent)
          .join("")
          .trim(),
        keys: el.getAttribute("aria-keyshortcuts"),
      })),
    );
    expect(outcomes.length).toBeGreaterThan(1);
    for (const o of outcomes) {
      await expect(page.locator("#f-outcome").getByRole("radio", { name: o.text, exact: true })).toHaveCount(1);
      expect(o.keys).toMatch(/^Alt\+\d$/);
    }
    expect(await spokenHints(), "Log").toEqual([]);
  });

  await test.step("Spotlight: Draw, Pause, and Answer now", async () => {
    await show(page, "spotlight");
    await expect(page.locator("#sp-draw")).toBeEnabled();
    const draw = ((await page.locator("#sp-draw").textContent()) ?? "").replace(/\s*Space\s*$/, "").trim();
    await expect(page.getByRole("button", { name: draw, exact: true })).toBeVisible();
    expect(await spokenHints(), "Spotlight, before a card").toEqual([]);
    await page.evaluate(() =>
      (window as unknown as { groundTruth: { stackSpotlight(k: string[]): string[] } }).groundTruth.stackSpotlight([
        "F2",
      ]),
    );
    await page.click("#sp-draw");
    await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Answer now", exact: true })).toBeVisible();
    await page.click("#sp-pause");
    await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
    expect(await spokenHints(), "Spotlight, with a card out").toEqual([]);
  });
});

test.describe("a touch phone, which has no keyboard", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("shows no shortcut hints on its buttons", async ({ page }) => {
    await open(page, "scribe", "log");
    await expect(page.locator("#f-save")).toBeVisible();
    await expect(page.locator("#f-save kbd")).toBeHidden();
    await expect(page.locator("#f-outcome kbd").first()).toBeHidden();
    await show(page, "spotlight");
    await expect(page.locator("#sp-draw")).toBeVisible();
    await expect(page.locator("#sp-draw kbd")).toBeHidden();
  });
});

// ---------------------------------------------------------------- the card back in the Log

test("the Log opens on what to do, not on the card back's words", async ({ page }) => {
  await open(page, "scribe", "log");
  const compose = page.getByRole("region", { name: "Log an entry" });
  await expect(compose.locator(".compose-cap")).toHaveText("Pick a card, or type its code.");
  const snapshot = await compose.ariaSnapshot();
  expect(snapshot).toContain("Pick a card, or type its code.");
  expect(snapshot, "the card back is a picture").not.toContain("A card game played");
  // A picked card is content: its words are read.
  await page.fill("#card-q", "W1");
  await page.press("#card-q", "Enter");
  const title = (await compose.locator("#compose-title .ttl").textContent()) ?? "";
  expect(title.length).toBeGreaterThan(3);
  expect(await compose.locator("#compose-card").ariaSnapshot()).toContain(title);
});

// ---------------------------------------------------------------- the status line

test("the status says the notes stay on this device, at every width", async ({ page }) => {
  for (const width of [1440, 768, 390]) {
    await test.step(`${width} px wide`, async () => {
      await page.setViewportSize({ width, height: 844 });
      await open(page, "scribe", "log");
      const status = page.locator("#save-status");
      await expect(status).toHaveText("This device only");
      const banner = await page.getByRole("banner").ariaSnapshot();
      expect.soft(banner, `${width}: for a screen reader`).toContain("This device only");
      await expect.soft(status.locator("svg"), `${width}: an icon shows where the words don't fit`).toBeVisible();
      expect.soft(await status.getAttribute("aria-label"), "a plain span takes no aria-label").toBeNull();
    });
  }
});
